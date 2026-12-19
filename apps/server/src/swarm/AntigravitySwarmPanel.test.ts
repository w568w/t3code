// oxlint-disable effecttsgo/node-builtin-import -- test fixture creates temporary directories for real sidecar subprocesses.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, describe } from "vite-plus/test";

import {
  AntigravitySwarmSidecarPool,
  poolLayer,
  rewriteSwarmBoardHiveJs,
  rewriteSwarmBoardIndexHtml,
} from "./AntigravitySwarmPanel.ts";

describe("AntigravitySwarmPanel rewrites", () => {
  it("inlines the preload bridge and rewrites local root-relative assets with optional wsTicket", () => {
    const html = [
      '<script src="/preload.js"></script>',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
      '<link rel="stylesheet" href="/styles.css">',
      '<link rel="stylesheet" href="/hive.css">',
      '<script src="/app.js"></script>',
    ].join("\n");

    const withoutTicket = rewriteSwarmBoardIndexHtml(html, "conv-1", null);
    assert.notInclude(withoutTicket, 'src="/preload.js"');
    assert.include(withoutTicket, 'conversationId: "conv-1"');
    assert.include(withoutTicket, 'href="./styles.css"');
    assert.include(withoutTicket, 'href="./hive.css"');
    assert.include(withoutTicket, 'src="./app.js"');
    assert.include(withoutTicket, 'href="https://fonts.googleapis.com/css2?family=Inter"');

    const withTicket = rewriteSwarmBoardIndexHtml(html, "conv-1", "t/k+1");
    assert.include(withTicket, 'href="./styles.css?wsTicket=t%2Fk%2B1"');
    assert.include(withTicket, 'src="./app.js?wsTicket=t%2Fk%2B1"');
  });

  it("rewrites hive.js frame URLs and reports matched=false when upstream minified code drifts", () => {
    // Matches the exact minified frame URL construction in agy's swarm_board/hive.js.
    const realPattern =
      "const conv=snap.conversationId||''; const tok=new URLSearchParams(location.search).get('token')||''; const out=fr.map(f=>({ src:`/api/frame?conversationId=${encodeURIComponent(conv)}&path=${encodeURIComponent(f.path)}&seq=${Number(f.seq)||0}${tok?`&token=${encodeURIComponent(tok)}`:''}` }));";
    const ok = rewriteSwarmBoardHiveJs(realPattern);
    assert.equal(ok.matched, true);
    assert.include(ok.js, "window.__T3_SWARM_AUTH_TICKET__");
    assert.include(ok.js, "src:`./api/frame?");
    assert.include(ok.js, "&wsTicket=${encodeURIComponent(tok)}");

    const drifted = rewriteSwarmBoardHiveJs("const src = '/api/v2/frame';");
    assert.equal(drifted.matched, false);
  });
});

describe("AntigravitySwarmSidecarPool", () => {
  beforeEach(() => {
    process.env.T3_SWARM_TEST_SECRET = "must-not-leak";
  });

  afterEach(() => {
    delete process.env.T3_SWARM_TEST_SECRET;
  });

  it.effect(
    "reuses one RcMap sidecar per appDataDir, isolates env, enforces internal token, and serves routes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempRoot = yield* Effect.acquireRelease(
            Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-swarm-pool-"))),
            (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
          );
          const entryPath = NodePath.join(tempRoot, "main.mjs");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              entryPath,
              `import { SidecarApp, Response } from "sidecar_sdk";
const app = new SidecarApp();
app.page("/", () => "<html><body>ok</body></html>");
app.api("/api/swarm", (data) => ({
  conversationId: data.conversationId || null,
  overview: process.env.SWARM_OVERVIEW === "true",
  graph: process.env.SWARM_GRAPH_TAB === "true",
  raw: process.env.SWARM_RAW_TAB === "true",
  hasAgentApiExe: Boolean(process.env.ANTIGRAVITY_AGENTAPI_EXE),
  leakedSecret: process.env.T3_SWARM_TEST_SECRET ?? null,
}), "GET");
app.api("/styles.css", () => new Response("body{}", { contentType: "text/css" }), "GET");
app.run();
`,
              "utf8",
            ),
          );

          const pool = yield* AntigravitySwarmSidecarPool;
          const httpClient = yield* HttpClient.HttpClient;
          const target = { appDataDir: tempRoot, sidecarEntryPath: entryPath };

          const firstPort = yield* pool.withSidecar(target, (sidecar) =>
            Effect.gen(function* () {
              const unauth = yield* httpClient.execute(
                HttpClientRequest.get(`http://127.0.0.1:${sidecar.port}/api/swarm`),
              );
              assert.equal(unauth.status, 401);

              const apiRes = yield* httpClient.execute(
                HttpClientRequest.get(
                  `http://127.0.0.1:${sidecar.port}/api/swarm?conversationId=c1`,
                ).pipe(HttpClientRequest.setHeader("x-t3-swarm-token", sidecar.token)),
              );
              assert.equal(apiRes.status, 200);
              assert.deepEqual(yield* apiRes.json, {
                conversationId: "c1",
                overview: true,
                graph: true,
                raw: true,
                hasAgentApiExe: true,
                leakedSecret: null,
              });

              const cssRes = yield* httpClient.execute(
                HttpClientRequest.get(`http://127.0.0.1:${sidecar.port}/styles.css`).pipe(
                  HttpClientRequest.setHeader("x-t3-swarm-token", sidecar.token),
                ),
              );
              assert.equal(cssRes.status, 200);
              assert.equal(cssRes.headers["content-type"], "text/css");
              assert.equal(yield* cssRes.text, "body{}");
              return sidecar.port;
            }),
          );

          const secondPort = yield* pool.withSidecar(target, (sidecar) =>
            Effect.succeed(sidecar.port),
          );
          assert.equal(secondPort, firstPort);
        }).pipe(Effect.provide(Layer.merge(poolLayer, FetchHttpClient.layer))),
      ),
  );
});
