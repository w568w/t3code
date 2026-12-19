import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

export const SWARM_PANEL_BASE_PATH = "/api/swarm-panel";

export type SwarmPanelSubTab = "overview" | "feed" | "members" | "graph" | "raw";

export interface ThreadSwarmInfo {
  readonly available: boolean;
  readonly swarmId: string | null;
  readonly conversationId: string | null;
  readonly memberThreads: Readonly<Record<string, string>>;
}

export interface PendingSwarmTab {
  readonly tab: SwarmPanelSubTab;
  readonly requestId: number;
}

const EMPTY_SWARM_INFO: ThreadSwarmInfo = {
  available: false,
  swarmId: null,
  conversationId: null,
  memberThreads: {},
};

const VALID_SWARM_SUBTABS: Readonly<Record<string, SwarmPanelSubTab>> = {
  overview: "overview",
  feed: "feed",
  board: "feed",
  members: "members",
  graph: "graph",
  raw: "raw",
};

/** Parses Antigravity `sidecar://swarm_board/...` or `sidecar://swarm/swarm_board/...` links. */
export function parseSwarmSidecarHref(
  href: string,
): { readonly tab: SwarmPanelSubTab | null } | null {
  const trimmed = href.trim();
  if (!/^sidecar:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .split("/")
    .map((segment) => segment.trim().toLowerCase())
    .filter((segment) => segment.length > 0);
  const isSwarmBoard =
    host === "swarm_board" ||
    (host === "swarm" && (segments.length === 0 || segments[0] === "swarm_board"));
  if (!isSwarmBoard) return null;
  const rawTab = parsed.searchParams.get("tab")?.trim().toLowerCase() ?? "";
  return { tab: VALID_SWARM_SUBTABS[rawTab] ?? null };
}

/** Converts a `file://` URI or absolute path (POSIX or Windows) into a workspace-relative path. */
export function parseFileUriToWorkspaceRelativePath(
  uri: string,
  workspaceRoot: string | undefined,
): string | null {
  if (!workspaceRoot) return null;
  let filePath = uri.trim();
  if (filePath.startsWith("file://")) {
    try {
      filePath = decodeURIComponent(new URL(filePath).pathname);
    } catch {
      return null;
    }
    // `new URL("file:///C:/dir/file").pathname` starts with `/C:/` on Windows.
    if (/^\/[A-Za-z]:\//.test(filePath)) {
      filePath = filePath.slice(1);
    }
  }
  const normalizedFile = filePath.replaceAll("\\", "/");
  const normalizedRoot = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const isWindowsDrive = /^[A-Za-z]:\//.test(normalizedRoot);
  const fileCmp = isWindowsDrive ? normalizedFile.toLowerCase() : normalizedFile;
  const rootCmp = isWindowsDrive ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (fileCmp === rootCmp || !fileCmp.startsWith(`${rootCmp}/`)) {
    return null;
  }
  return normalizedFile.slice(normalizedRoot.length + 1);
}

const THREAD_SWARM_CACHE_IDLE_TTL_MS = 5 * 60_000;
// Covers the delay between clicking a sidecar:// link and ThreadSwarmPanel mounting to subscribe.
const PENDING_SWARM_TAB_IDLE_TTL_MS = 60_000;

const NULL_ACCESS_ATOM = Atom.make<null>(null);

const swarmPanelAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: SWARM_PANEL_BASE_PATH });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`swarm-panel-access:${environmentId}`)),
);

const threadSwarmInfoAtom = Atom.family((_threadKey: string) =>
  Atom.make<ThreadSwarmInfo | null>(null).pipe(Atom.setIdleTTL(THREAD_SWARM_CACHE_IDLE_TTL_MS)),
);

const pendingSwarmTabAtom = Atom.family((_threadKey: string) =>
  Atom.make<PendingSwarmTab | null>(null).pipe(Atom.setIdleTTL(PENDING_SWARM_TAB_IDLE_TTL_MS)),
);

export function useSwarmPanelAccess(environmentId: EnvironmentId | null): DeviceHubAccess | null {
  const result = useAtomValue(
    environmentId === null ? NULL_ACCESS_ATOM : swarmPanelAccessAtom(environmentId),
  );
  return result !== null && AsyncResult.isSuccess(result) ? result.value : null;
}

export function readSwarmPanelAccess(
  environmentId: EnvironmentId,
  refresh: boolean,
): Promise<DeviceHubAccess | null> {
  const atom = swarmPanelAccessAtom(environmentId);
  if (refresh) appAtomRegistry.refresh(atom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}

export function useThreadSwarmInfoValue(threadRef: ScopedThreadRef): ThreadSwarmInfo | null {
  return useAtomValue(threadSwarmInfoAtom(scopedThreadKey(threadRef)));
}

export function usePendingSwarmTab(threadRef: ScopedThreadRef): PendingSwarmTab | null {
  return useAtomValue(pendingSwarmTabAtom(scopedThreadKey(threadRef)));
}

export function readPendingSwarmTab(threadRef: ScopedThreadRef): PendingSwarmTab | null {
  return appAtomRegistry.get(pendingSwarmTabAtom(scopedThreadKey(threadRef)));
}

export function openSwarmPanel(ref: ScopedThreadRef, tab?: SwarmPanelSubTab | null): void {
  if (tab != null) {
    const atom = pendingSwarmTabAtom(scopedThreadKey(ref));
    const current = appAtomRegistry.get(atom);
    appAtomRegistry.set(atom, { tab, requestId: (current?.requestId ?? 0) + 1 });
  }
  useRightPanelStore.getState().open(ref, "swarm");
}

export function buildSwarmPanelIframeUrl(
  access: DeviceHubAccess,
  threadId: string,
  tab?: SwarmPanelSubTab | null,
): string {
  const base = `${access.httpBase.replace(/\/+$/, "")}/threads/${encodeURIComponent(threadId)}/`;
  const url = new URL(withDeviceHubQuery(base, access));
  if (tab) url.searchParams.set("tab", tab);
  return url.toString();
}

async function fetchInfo(
  access: DeviceHubAccess,
  threadId: string,
  signal?: AbortSignal,
): Promise<ThreadSwarmInfo | number> {
  const url = withDeviceHubQuery(
    `${access.httpBase.replace(/\/+$/, "")}/threads/${encodeURIComponent(threadId)}/info`,
    access,
  );
  try {
    const response = await fetch(url, {
      credentials: access.credentials ? "include" : "omit",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) return response.status;
    return (await response.json()) as ThreadSwarmInfo;
  } catch {
    return 0;
  }
}

export async function refreshThreadSwarmInfo(
  threadRef: ScopedThreadRef,
  signal?: AbortSignal,
): Promise<ThreadSwarmInfo | null> {
  const resolved = await readSwarmPanelAccess(threadRef.environmentId, false);
  if (!resolved || signal?.aborted) return null;
  let result = await fetchInfo(resolved, threadRef.threadId, signal);
  if (result === 401 && !signal?.aborted) {
    const fresh = await readSwarmPanelAccess(threadRef.environmentId, true);
    if (fresh && !signal?.aborted) {
      result = await fetchInfo(fresh, threadRef.threadId, signal);
    }
  }
  if (typeof result === "object" && !signal?.aborted) {
    appAtomRegistry.set(threadSwarmInfoAtom(scopedThreadKey(threadRef)), result);
    return result;
  }
  return null;
}

/**
 * Probes Antigravity swarm state for a server thread on mount and whenever subagent/run activity
 * changes, storing the latest snapshot in a shared per-thread atom read by ChatView and ThreadSwarmPanel.
 */
export function useThreadSwarm(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly isServerThread: boolean;
  readonly selectedDriverKind: string | undefined;
  readonly providerThreads: ReadonlyArray<{ readonly driver: string }> | undefined;
  readonly refreshKey: string;
}): ThreadSwarmInfo {
  const isAntigravity =
    input.isServerThread &&
    input.threadRef !== null &&
    (input.selectedDriverKind === "antigravity" ||
      (input.providerThreads?.some((providerThread) => providerThread.driver === "antigravity") ??
        false));
  const targetEnvId = isAntigravity ? input.threadRef.environmentId : null;
  const targetThreadId = isAntigravity ? input.threadRef.threadId : null;
  const targetKey =
    targetEnvId !== null && targetThreadId !== null
      ? scopedThreadKey({ environmentId: targetEnvId, threadId: targetThreadId })
      : null;
  const accessHttpBase = useSwarmPanelAccess(targetEnvId)?.httpBase ?? null;
  const info = useAtomValue(
    targetKey === null ? NULL_SWARM_INFO_ATOM : threadSwarmInfoAtom(targetKey),
  );
  const refreshKey = input.refreshKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes server-side Antigravity swarm existence on mount and when subagent/run activity changes
  useEffect(() => {
    if (targetEnvId === null || targetThreadId === null || accessHttpBase === null) return;
    const controller = new AbortController();
    void refreshThreadSwarmInfo(
      { environmentId: targetEnvId, threadId: targetThreadId },
      controller.signal,
    );
    return () => controller.abort();
  }, [
    targetEnvId,
    targetThreadId,
    accessHttpBase,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- refreshKey triggers re-probing when subagent or run activity changes
    refreshKey,
  ]);

  return targetKey === null || info === null ? EMPTY_SWARM_INFO : info;
}

const NULL_SWARM_INFO_ATOM = Atom.make<ThreadSwarmInfo | null>(null);
