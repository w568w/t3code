// oxlint-disable effecttsgo/node-builtin-import -- spawns read-only swarm_board sidecars with explicit loopback env.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readDiskSwarmMembersByConversationId } from "../provider/acp/AntigravityChildWork.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../provider/acp/AntigravityProfilePaths.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { requestUrl } from "../requestUrl.ts";

export const SWARM_PANEL_ROUTE_PREFIX = "/api/swarm-panel";

const NATIVE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
// Bounds sidecar cold start (Node ESM boot + initial board dir scan) and idle process retention.
const SIDECAR_START_TIMEOUT = Duration.seconds(10);
const SIDECAR_IDLE_TTL = Duration.minutes(10);

export interface SwarmPanelInfo {
  readonly available: boolean;
  readonly swarmId: string | null;
  readonly conversationId: string | null;
  readonly memberThreads: Readonly<Record<string, string>>;
}

interface ResolvedThreadSwarm {
  readonly rootSessionId: string;
  readonly conversationId: string;
  readonly appDataDir: string;
  readonly sidecarEntryPath: string;
  readonly memberThreads: Readonly<Record<string, string>>;
}

interface RunningSidecar {
  readonly port: number;
  readonly token: string;
  readonly child: NodeChildProcess.ChildProcess;
}

const SIDECAR_SDK_LAUNCHER = `
import * as module from "node:module";
import { pathToFileURL } from "node:url";

const SHIM_URL = "t3-sidecar-sdk:///index.mjs";
const SHIM_SOURCE = \`
import http from "node:http";

export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.contentType = init.contentType;
    this.headers = init.headers ?? {};
  }
}

export class SidecarApp {
  constructor() {
    this.config = { conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "" };
    this._pages = new Map();
    this._apis = new Map();
  }
  page(route, handler) { this._pages.set(route, handler); }
  api(route, handler, method = "GET") { this._apis.set(method.toUpperCase() + " " + route, handler); }
  run() {
    const token = process.env.T3_SWARM_INTERNAL_TOKEN;
    const server = http.createServer(async (req, res) => {
      if (req.headers["x-t3-swarm-token"] !== token) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const method = (req.method || "GET").toUpperCase();
      try {
        const apiHandler = this._apis.get(method + " " + u.pathname);
        if (apiHandler) {
          const out = await apiHandler(Object.fromEntries(u.searchParams.entries()));
          if (out instanceof Response) {
            const headers = { ...out.headers };
            if (out.contentType) headers["content-type"] = out.contentType;
            res.writeHead(out.status, headers);
            res.end(out.body);
            return;
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
          return;
        }
        const pageHandler = method === "GET" ? this._pages.get(u.pathname) : undefined;
        if (pageHandler) {
          const html = await pageHandler(Object.fromEntries(u.searchParams.entries()));
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(html);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(String(err));
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      process.stdout.write("T3_SWARM_READY " + JSON.stringify({ port: addr.port }) + "\\\\n");
    });
  }
}
\`;

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "sidecar_sdk") return { url: SHIM_URL, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === SHIM_URL) return { format: "module", source: SHIM_SOURCE, shortCircuit: true };
    return nextLoad(url, context);
  },
});

await import(pathToFileURL(process.env.T3_SWARM_ENTRY).href);
`;

function extractMemberNamesFromSubagentTitle(title: string | null): ReadonlyArray<string> {
  if (!title) return [];
  const names: Array<string> = [];
  for (const part of title.split(",")) {
    const trimmed = part
      .trim()
      .replace(/\s*\([^)]*\)\s*$/, "")
      .trim();
    if (!trimmed) continue;
    const normalized = trimmed.startsWith("@")
      ? trimmed.slice(1).trim().toLowerCase()
      : trimmed.toLowerCase();
    if (normalized.length > 0) names.push(normalized);
  }
  return names;
}

/** Builds the inline host bridge script that replaces Antigravity's desktop `/preload.js`. */
function buildSwarmPreloadScript(conversationId: string): string {
  return `(function () {
  var params = new URLSearchParams(window.location.search);
  var authTicket = params.get("wsTicket") || "";
  window.__T3_SWARM_AUTH_TICKET__ = authTicket;
  var pathname = window.location.pathname;
  var basePath = pathname.endsWith("/") ? pathname : pathname.slice(0, pathname.lastIndexOf("/") + 1);
  var pendingRefresh = null;

  function applyTheme(tokens) {
    if (!tokens || typeof tokens !== "object") return;
    var root = document.documentElement;
    var keys = Object.keys(tokens);
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      var value = tokens[key];
      if (key.startsWith("--") && typeof value === "string" && value.length > 0) {
        root.style.setProperty(key, value);
      }
    }
  }

  function requestAuthRefresh() {
    if (pendingRefresh) return pendingRefresh;
    pendingRefresh = new Promise(function (resolve) {
      var done = false;
      var finish = function (ticket) {
        if (done) return;
        done = true;
        pendingRefresh = null;
        window.removeEventListener("message", onMessage);
        clearTimeout(timer);
        if (typeof ticket === "string") {
          authTicket = ticket;
          window.__T3_SWARM_AUTH_TICKET__ = authTicket;
        }
        resolve(authTicket);
      };
      var onMessage = function (event) {
        if (event.source !== window.parent || !event.data || event.data.type !== "t3:swarm:auth") return;
        finish(typeof event.data.wsTicket === "string" ? event.data.wsTicket : "");
      };
      // Matches client-runtime TICKET_TIMEOUT_MS (8s).
      var timer = setTimeout(function () { finish(null); }, 8000);
      window.addEventListener("message", onMessage);
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "t3:swarm:refresh-auth" }, "*");
      } else {
        finish(null);
      }
    });
    return pendingRefresh;
  }

  function resolveUrl(input) {
    var raw = typeof input === "string" ? input : String(input);
    var rel = raw.startsWith("/") ? raw.slice(1) : raw;
    var url = new URL(rel, window.location.origin + basePath);
    if (authTicket) {
      url.searchParams.set("wsTicket", authTicket);
    }
    return url.toString();
  }

  async function sidecarFetch(input, init) {
    var opts = Object.assign({}, init || {}, {
      credentials: authTicket ? "omit" : "include",
    });
    var response = await window.fetch(resolveUrl(input), opts);
    if (response.status === 401 && window.parent && window.parent !== window) {
      var nextTicket = await requestAuthRefresh();
      if (nextTicket) {
        response = await window.fetch(resolveUrl(input), Object.assign({}, init || {}, { credentials: "omit" }));
      }
    }
    return response;
  }

  window.sidecar = {
    conversationId: ${JSON.stringify(conversationId)},
    fetch: sidecarFetch,
    ui: {
      toggleConversation: function (convId) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "t3:swarm:open-conversation", conversationId: String(convId || "") }, "*");
        }
      },
      toggleAuxPane: function (payload) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "t3:swarm:open-file", payload: payload || null }, "*");
        }
      },
    },
  };

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent || !event.data || typeof event.data !== "object") return;
    if (event.data.type === "t3:swarm:theme") {
      applyTheme(event.data.tokens);
    } else if (event.data.type === "t3:swarm:auth" && typeof event.data.wsTicket === "string") {
      authTicket = event.data.wsTicket;
      window.__T3_SWARM_AUTH_TICKET__ = authTicket;
    } else if (event.data.type === "t3:swarm:select-tab" && typeof event.data.tab === "string") {
      var button = document.getElementById("tabbtn-" + event.data.tab);
      if (button && !button.classList.contains("hidden")) {
        button.click();
      }
    }
  });

  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: "t3:swarm:ready" }, "*");
  }
})();`;
}

/** Inlines the T3 preload bridge and rewrites root-relative asset URLs in `swarm_board/index.html`. */
export function rewriteSwarmBoardIndexHtml(
  html: string,
  conversationId: string,
  wsTicket: string | null,
): string {
  const suffix = wsTicket ? `?wsTicket=${encodeURIComponent(wsTicket)}` : "";
  // Escape closing script tags defensively before embedding inline JS into HTML.
  const safeInlineScript = buildSwarmPreloadScript(conversationId).replaceAll("</", "<\\/");
  return html
    .replace('<script src="/preload.js"></script>', `<script>${safeInlineScript}</script>`)
    .replace(
      /(src|href)="\/(?!\/)([^"]+)"/g,
      (_match, attr: string, assetPath: string) => `${attr}="./${assetPath}${suffix}"`,
    );
}

/**
 * Rewrites `hive.js`'s hardcoded `/api/frame?` image URLs to thread-scoped relative URLs
 * authenticated with `wsTicket`. Returns `matched: false` if agy changed `hive.js` so callers can log loudly.
 */
export function rewriteSwarmBoardHiveJs(js: string): {
  readonly js: string;
  readonly matched: boolean;
} {
  let count = 0;
  const replaceCounted = (source: string, search: string, replacement: string) => {
    if (!source.includes(search)) return source;
    count += 1;
    return source.replaceAll(search, replacement);
  };
  let next = replaceCounted(
    js,
    "const tok=new URLSearchParams(location.search).get('token')||'';",
    "const tok=window.__T3_SWARM_AUTH_TICKET__||new URLSearchParams(location.search).get('wsTicket')||'';",
  );
  next = replaceCounted(next, "src:`/api/frame?", "src:`./api/frame?");
  next = replaceCounted(
    next,
    "&token=${encodeURIComponent(tok)}",
    "&wsTicket=${encodeURIComponent(tok)}",
  );
  return { js: next, matched: count === 3 };
}

function buildSidecarEnv(input: {
  readonly appDataDir: string;
  readonly sidecarEntryPath: string;
  readonly token: string;
}): NodeJS.ProcessEnv {
  // Explicit allowlist so T3 server credentials never leak into the sidecar or its spawned CLIs.
  const env: NodeJS.ProcessEnv = {
    ELECTRON_RUN_AS_NODE: "1",
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: input.appDataDir,
    ANTIGRAVITY_AGENTAPI_EXE: NodePath.join(
      input.appDataDir,
      "bin",
      NodePath.sep === "\\" ? "agentapi.exe" : "agentapi",
    ),
    SWARM_OVERVIEW: "true",
    SWARM_GRAPH_TAB: "true",
    SWARM_RAW_TAB: "true",
    T3_SWARM_ENTRY: input.sidecarEntryPath,
    T3_SWARM_INTERNAL_TOKEN: input.token,
  };
  for (const key of ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export class SwarmSidecarStartError extends Schema.TaggedError<SwarmSidecarStartError>()(
  "SwarmSidecarStartError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const isSwarmSidecarStartError = Schema.is(SwarmSidecarStartError);

export class AntigravitySwarmSidecarPool extends Context.Service<
  AntigravitySwarmSidecarPool,
  {
    readonly withSidecar: <A, E, R>(
      input: { readonly appDataDir: string; readonly sidecarEntryPath: string },
      use: (sidecar: { readonly port: number; readonly token: string }) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SwarmSidecarStartError, R>;
  }
>()("t3/swarm/AntigravitySwarmPanel/AntigravitySwarmSidecarPool") {}

const acquireSwarmSidecar = (input: {
  readonly appDataDir: string;
  readonly sidecarEntryPath: string;
  readonly onExit: () => void;
}) =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      const token = NodeCrypto.randomBytes(24).toString("hex");
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", SIDECAR_SDK_LAUNCHER],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: buildSidecarEnv({ ...input, token }),
        },
      );
      child.once("exit", input.onExit);

      const ready = Effect.tryPromise({
        try: () =>
          new Promise<RunningSidecar>((resolve, reject) => {
            let settled = false;
            let stdoutBuffer = "";
            let stderrTail = "";
            const fail = (message: string, cause?: unknown) => {
              if (settled) return;
              settled = true;
              reject(new SwarmSidecarStartError({ message, cause }));
            };
            child.stdout?.on("data", (chunk: Buffer) => {
              if (settled) return;
              stdoutBuffer += chunk.toString("utf8");
              const lines = stdoutBuffer.split("\n");
              stdoutBuffer = lines.pop() ?? "";
              for (const line of lines) {
                if (!line.startsWith("T3_SWARM_READY ")) continue;
                try {
                  const parsed = JSON.parse(line.slice("T3_SWARM_READY ".length)) as {
                    port?: unknown;
                  };
                  if (typeof parsed.port === "number" && parsed.port > 0) {
                    settled = true;
                    resolve({ port: parsed.port, token, child });
                    return;
                  }
                } catch (cause) {
                  fail("Invalid readiness payload from swarm_board sidecar", cause);
                  return;
                }
              }
            });
            child.stderr?.on("data", (chunk: Buffer) => {
              stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
            });
            child.once("error", (cause) => fail("Failed to spawn swarm_board sidecar", cause));
            child.once("exit", (code, signal) =>
              fail(
                `swarm_board sidecar exited before becoming ready (code=${String(code)}, signal=${String(signal)}): ${stderrTail.trim()}`,
              ),
            );
          }),
        catch: (cause) =>
          isSwarmSidecarStartError(cause)
            ? cause
            : new SwarmSidecarStartError({ message: "Failed to start swarm_board sidecar", cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: SIDECAR_START_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new SwarmSidecarStartError({ message: "Timed out starting swarm_board sidecar" }),
            ),
        }),
        Effect.onError(() =>
          Effect.sync(() => {
            if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
          }),
        ),
      );
      return ready;
    }),
    (entry) =>
      Effect.sync(() => {
        if (!entry.child.killed && entry.child.exitCode === null) {
          entry.child.kill("SIGTERM");
        }
      }),
  );

export const poolLayer = Layer.effect(
  AntigravitySwarmSidecarPool,
  Effect.gen(function* () {
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const entries = new Map<string, string>();
    const sidecars = yield* RcMap.make({
      lookup: (appDataDir: string) => {
        const sidecarEntryPath = entries.get(appDataDir);
        if (sidecarEntryPath === undefined) {
          return Effect.fail(
            new SwarmSidecarStartError({ message: "Missing swarm_board entry path" }),
          );
        }
        return acquireSwarmSidecar({
          appDataDir,
          sidecarEntryPath,
          onExit: () => {
            runFork(RcMap.invalidate(sidecars, appDataDir));
          },
        });
      },
      idleTimeToLive: SIDECAR_IDLE_TTL,
    });

    return AntigravitySwarmSidecarPool.of({
      withSidecar: Effect.fn("AntigravitySwarmSidecarPool.withSidecar")(function* <A, E, R>(
        input: { readonly appDataDir: string; readonly sidecarEntryPath: string },
        use: (sidecar: { readonly port: number; readonly token: string }) => Effect.Effect<A, E, R>,
      ) {
        entries.set(input.appDataDir, input.sidecarEntryPath);
        return yield* RcMap.get(sidecars, input.appDataDir).pipe(
          Effect.flatMap((sidecar) => use({ port: sidecar.port, token: sidecar.token })),
          Effect.scoped,
          Effect.onError(() => RcMap.invalidate(sidecars, input.appDataDir)),
        );
      }),
    });
  }),
);

export const resolveThreadSwarm = Effect.fn("AntigravitySwarmPanel.resolveThreadSwarm")(function* (
  threadId: ThreadId,
  options: { readonly includeMemberThreads: boolean },
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const initial = yield* threads
    .getThreadRecords(threadId, [])
    .pipe(Effect.orElseSucceed(() => undefined));
  if (initial === undefined) return undefined;

  const requestedIsChild =
    isProviderNativeSubagentThread(initial.thread) &&
    initial.thread.lineage.parentThreadId !== null;
  const coordinatorThreadId = requestedIsChild ? initial.thread.lineage.parentThreadId! : threadId;

  const fields =
    options.includeMemberThreads || requestedIsChild
      ? (["providerThreads", "runs", "attempts", "subagents"] as const)
      : (["providerThreads", "runs", "attempts"] as const);
  const records = yield* threads
    .getThreadRecords(coordinatorThreadId, [...fields])
    .pipe(Effect.orElseSucceed(() => undefined));
  if (records === undefined) return undefined;

  const antigravityProviderThreads = records.providerThreads.filter(
    (candidate) => candidate.driver === "antigravity",
  );
  if (antigravityProviderThreads.length === 0) return undefined;

  // A thread can switch providers across runs; resolve the session from the latest Antigravity run.
  const latestAntigravityRun = [...records.runs]
    .reverse()
    .find((run) =>
      antigravityProviderThreads.some((candidate) => candidate.id === run.providerThreadId),
    );
  const providerThread =
    (latestAntigravityRun
      ? antigravityProviderThreads.find(
          (candidate) => candidate.id === latestAntigravityRun.providerThreadId,
        )
      : undefined) ?? antigravityProviderThreads.at(-1);
  if (providerThread === undefined) return undefined;

  const activeAttempt =
    latestAntigravityRun?.activeAttemptId != null
      ? records.attempts.find((attempt) => attempt.id === latestAntigravityRun.activeAttemptId)
      : undefined;
  const rootSessionId = activeAttempt?.nativeThreadId ?? providerThread.nativeThreadRef?.nativeId;
  if (!rootSessionId || !NATIVE_ID_RE.test(rootSessionId)) return undefined;

  const directories = yield* resolveAntigravityInstanceDirectories(
    stateDir,
    providerThread.providerInstanceId,
  ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));

  const resolvedDisk = yield* Effect.promise(async () => {
    const profileRoot = await antigravityProfileRoot(directories.profile);
    if (profileRoot === undefined) return undefined;
    const [sidecarEntry, membersFile, anchorFile] = await Promise.all([
      antigravityManagedPath(
        profileRoot,
        ["antigravity-acp", "builtin", "plugins", "swarm", "sidecars", "swarm_board", "main.mjs"],
        "file",
      ),
      antigravityManagedPath(
        profileRoot,
        ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
        "file",
      ),
      antigravityManagedPath(
        profileRoot,
        ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "swarm.json"],
        "file",
      ),
    ]);
    if (sidecarEntry === undefined || (membersFile === undefined && anchorFile === undefined)) {
      return undefined;
    }
    const membersByConversation =
      options.includeMemberThreads || requestedIsChild
        ? await readDiskSwarmMembersByConversationId(profileRoot, rootSessionId)
        : new Map();
    return {
      appDataDir: NodePath.join(profileRoot, "antigravity-acp"),
      sidecarEntryPath: sidecarEntry.path,
      membersByConversation,
    };
  });

  if (resolvedDisk === undefined) return undefined;

  const memberThreads: Record<string, string> = {
    [rootSessionId]: coordinatorThreadId,
  };
  let conversationId = rootSessionId;

  if (options.includeMemberThreads || requestedIsChild) {
    const memberConvByName = new Map<string, string>();
    for (const [convId, member] of resolvedDisk.membersByConversation) {
      memberConvByName.set(member.name.trim().toLowerCase(), convId);
    }
    for (const subagent of records.subagents) {
      if (
        subagent.driver !== "antigravity" ||
        subagent.origin !== "provider_native" ||
        subagent.childThreadId === null
      ) {
        continue;
      }
      for (const memberName of extractMemberNamesFromSubagentTitle(subagent.title)) {
        const convId = memberConvByName.get(memberName);
        if (convId !== undefined) {
          memberThreads[convId] = subagent.childThreadId;
          if (requestedIsChild && subagent.childThreadId === threadId) {
            conversationId = convId;
          }
        }
      }
    }
  }

  return {
    rootSessionId,
    conversationId,
    appDataDir: resolvedDisk.appDataDir,
    sidecarEntryPath: resolvedDisk.sidecarEntryPath,
    memberThreads,
  } satisfies ResolvedThreadSwarm;
});

function parseSwarmPanelSubpath(pathname: string): {
  readonly threadId: ThreadId;
  readonly subpath: string;
} | null {
  const prefix = `${SWARM_PANEL_ROUTE_PREFIX}/threads/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) return null;
  let decodedThreadId: string;
  try {
    decodedThreadId = decodeURIComponent(rest.slice(0, slashIndex));
  } catch {
    return null;
  }
  if (!decodedThreadId || decodedThreadId.includes("/")) return null;
  return {
    threadId: ThreadId.make(decodedThreadId),
    subpath: rest.slice(slashIndex + 1),
  };
}

export const makeSwarmPanelHandler = Effect.fn("AntigravitySwarmPanel.handleRequest")(
  function* (pool: AntigravitySwarmSidecarPool["Service"]) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const parsed = parseSwarmPanelSubpath(url.value.pathname);
    if (parsed === null) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    yield* authenticateMediaRequest(AuthOrchestrationReadScope);

    const isInfo = parsed.subpath === "info";
    const swarm = yield* resolveThreadSwarm(parsed.threadId, { includeMemberThreads: isInfo });
    if (isInfo) {
      const info: SwarmPanelInfo =
        swarm === undefined
          ? { available: false, swarmId: null, conversationId: null, memberThreads: {} }
          : {
              available: true,
              swarmId: swarm.rootSessionId,
              conversationId: swarm.conversationId,
              memberThreads: swarm.memberThreads,
            };
      return HttpServerResponse.jsonUnsafe(info, {
        headers: {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (swarm === undefined) {
      return HttpServerResponse.text("Swarm not found for thread", { status: 404 });
    }

    const isIndex = parsed.subpath === "" || parsed.subpath === "index.html";
    const wsTicket = url.value.searchParams.get("wsTicket");
    const upstreamPath = isIndex ? "/" : `/${parsed.subpath}`;
    const upstreamSearch = new URLSearchParams(url.value.search);
    upstreamSearch.delete("wsTicket");
    if (!isIndex) {
      // Bind every sidecar request to this thread's conversationId; static routes ignore it.
      upstreamSearch.set("conversationId", swarm.conversationId);
    }
    const query = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";

    const httpClient = yield* HttpClient.HttpClient;
    return yield* pool.withSidecar(
      { appDataDir: swarm.appDataDir, sidecarEntryPath: swarm.sidecarEntryPath },
      Effect.fn("AntigravitySwarmPanel.proxyToSidecar")(function* (sidecar) {
        const upstreamRequest = HttpClientRequest.get(
          `http://127.0.0.1:${sidecar.port}${upstreamPath}${query}`,
        ).pipe(HttpClientRequest.setHeader("x-t3-swarm-token", sidecar.token));
        const upstreamResponse = yield* httpClient.execute(upstreamRequest);
        const status = upstreamResponse.status;
        const contentType = upstreamResponse.headers["content-type"] ?? "application/octet-stream";

        if (isIndex && status === 200) {
          const html = yield* upstreamResponse.text;
          return HttpServerResponse.text(
            rewriteSwarmBoardIndexHtml(html, swarm.conversationId, wsTicket),
            {
              status,
              contentType: "text/html; charset=utf-8",
              headers: {
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              },
            },
          );
        }

        if (parsed.subpath === "hive.js" && status === 200) {
          const rewritten = rewriteSwarmBoardHiveJs(yield* upstreamResponse.text);
          if (!rewritten.matched) {
            yield* Effect.logWarning(
              "AntigravitySwarmPanel hive.js rewrite pattern did not fully match; Progress Reel frames may fail to load",
            );
          }
          return HttpServerResponse.text(rewritten.js, {
            status,
            contentType: "application/javascript; charset=utf-8",
            headers: {
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          });
        }

        const bytes = new Uint8Array(yield* upstreamResponse.arrayBuffer);
        return HttpServerResponse.uint8Array(bytes, {
          status,
          contentType,
          headers: {
            "cache-control": parsed.subpath.startsWith("api/")
              ? "no-store"
              : "private, max-age=300",
            "x-content-type-options": "nosniff",
          },
        });
      }),
    );
  },
  (effect) =>
    effect.pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
        SwarmSidecarStartError: (error) =>
          Effect.succeed(
            HttpServerResponse.text(error.message, {
              status: 503,
              headers: { "cache-control": "no-store" },
            }),
          ),
      }),
      Effect.catch((error) =>
        Effect.logWarning("AntigravitySwarmPanel proxy request failed", { cause: error }).pipe(
          Effect.as(
            HttpServerResponse.text("Swarm panel upstream error", {
              status: 502,
              headers: { "cache-control": "no-store" },
            }),
          ),
        ),
      ),
    ),
);

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const pool = yield* AntigravitySwarmSidecarPool;
    return HttpRouter.add("GET", `${SWARM_PANEL_ROUTE_PREFIX}/*`, makeSwarmPanelHandler(pool));
  }),
).pipe(Layer.provide(poolLayer));
