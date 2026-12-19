import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  buildSwarmPanelIframeUrl,
  openSwarmPanel,
  parseFileUriToWorkspaceRelativePath,
  parseSwarmSidecarHref,
  readPendingSwarmTab,
} from "./swarmPanel";

const refA = scopeThreadRef(EnvironmentId.make("env-a"), ThreadId.make("thread-a"));

describe("parseSwarmSidecarHref", () => {
  it("parses swarm_board sidecar URLs and optional tab query", () => {
    expect(parseSwarmSidecarHref("sidecar://swarm_board/")).toEqual({ tab: null });
    expect(parseSwarmSidecarHref("sidecar://swarm_board/?tab=graph")).toEqual({ tab: "graph" });
    expect(parseSwarmSidecarHref("sidecar://swarm_board/?tab=board")).toEqual({ tab: "feed" });
    expect(parseSwarmSidecarHref("sidecar://swarm/swarm_board?tab=members")).toEqual({
      tab: "members",
    });
    expect(parseSwarmSidecarHref("sidecar://swarm_board/?tab=raw")).toEqual({ tab: "raw" });
    expect(parseSwarmSidecarHref("sidecar://swarm_board/?tab=unknown")).toEqual({ tab: null });
  });

  it("ignores unrelated sidecar and web URLs", () => {
    expect(parseSwarmSidecarHref("sidecar://dashboard")).toBeNull();
    expect(parseSwarmSidecarHref("https://example.com/swarm_board")).toBeNull();
    expect(parseSwarmSidecarHref("t3-thread://v2/env/thread")).toBeNull();
  });
});

describe("parseFileUriToWorkspaceRelativePath", () => {
  it("resolves POSIX and Windows file URIs inside the workspace and rejects outside paths", () => {
    expect(parseFileUriToWorkspaceRelativePath("file:///repo/src/a%20b.ts", "/repo")).toBe(
      "src/a b.ts",
    );
    expect(
      parseFileUriToWorkspaceRelativePath(
        "file:///C:/Users/dev/app/src/a.ts",
        "C:\\Users\\dev\\app",
      ),
    ).toBe("src/a.ts");
    expect(parseFileUriToWorkspaceRelativePath("file:///etc/passwd", "/repo")).toBeNull();
    expect(parseFileUriToWorkspaceRelativePath("file:///repo-other/a.ts", "/repo")).toBeNull();
  });
});

describe("buildSwarmPanelIframeUrl", () => {
  it("includes wsTicket and optional tab parameter", () => {
    const url = buildSwarmPanelIframeUrl(
      {
        httpBase: "http://127.0.0.1:3773/api/swarm-panel",
        wsBase: "ws://127.0.0.1:3773/api/swarm-panel",
        query: { wsTicket: "tok-123" },
        credentials: false,
      },
      "thread-a",
      "graph",
    );
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/swarm-panel/threads/thread-a/");
    expect(parsed.searchParams.get("wsTicket")).toBe("tok-123");
    expect(parsed.searchParams.get("tab")).toBe("graph");
  });
});

describe("rightPanelStore swarm surface", () => {
  beforeEach(() => {
    useRightPanelStore.setState({
      byThreadKey: {},
      userActionRevisionByThreadKey: {},
      closeRevisionByThreadKey: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens swarm surface without persisting ephemeral tab request fields in rightPanelStore", () => {
    openSwarmPanel(refA, "graph");
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.isOpen).toBe(true);
    expect(state.activeSurfaceId).toBe("swarm");
    expect(state.surfaces).toEqual([{ id: "swarm", kind: "swarm" }]);
  });

  it("proactively opens swarm once per swarm key and respects user action revision", () => {
    const store = useRightPanelStore.getState();
    const initialRev = store.getUserActionRevision(refA);

    expect(store.openProactive(refA, { kind: "swarm", key: "swarm-1" }, initialRev)).toBe(true);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("swarm");

    store.close(refA);
    const revAfterClose = store.getUserActionRevision(refA);
    expect(store.openProactive(refA, { kind: "swarm", key: "swarm-1" }, revAfterClose)).toBe(false);

    expect(store.openProactive(refA, { kind: "swarm", key: "swarm-2" }, initialRev)).toBe(false);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).isOpen,
    ).toBe(false);
  });

  it("retains pendingSwarmTab across scheduled ticks before ThreadSwarmPanel subscribes", () => {
    appAtomRegistry.reset();
    vi.useFakeTimers();
    openSwarmPanel(refA, "graph");
    vi.advanceTimersByTime(1_000);
    expect(readPendingSwarmTab(refA)).toEqual({ tab: "graph", requestId: 1 });
  });
});
