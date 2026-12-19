import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  buildSwarmPanelIframeUrl,
  parseFileUriToWorkspaceRelativePath,
  readPendingSwarmTab,
  readSwarmPanelAccess,
  refreshThreadSwarmInfo,
  usePendingSwarmTab,
  useSwarmPanelAccess,
  useThreadSwarmInfoValue,
} from "~/state/swarmPanel";

import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const HOST_THEME_TOKEN_MAP: ReadonlyArray<readonly [sourceVar: string, targetVar: string]> = [
  ["--background", "--background"],
  ["--foreground", "--foreground"],
  ["--card", "--card"],
  ["--secondary", "--secondary"],
  ["--secondary-foreground", "--secondary-foreground"],
  ["--muted", "--muted"],
  ["--muted-foreground", "--muted-foreground"],
  ["--border", "--border"],
  ["--border", "--card-border"],
  ["--primary", "--primary"],
  ["--primary-foreground", "--primary-foreground"],
  ["--destructive", "--error"],
  ["--muted-foreground", "--placeholder"],
  ["--font-sans", "--font-family"],
  ["--font-mono", "--editor-font-family"],
];

function collectSwarmThemeTokens(): Record<string, string> {
  const styles = window.getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};
  for (const [sourceVar, targetVar] of HOST_THEME_TOKEN_MAP) {
    const value = styles.getPropertyValue(sourceVar).trim();
    if (value.length > 0) tokens[targetVar] = value;
  }
  return tokens;
}

export function ThreadSwarmPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
}) {
  const { threadRef, workspaceRoot } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const accessReady = useSwarmPanelAccess(environmentId) !== null;
  const info = useThreadSwarmInfoValue(threadRef);
  const pendingTab = usePendingSwarmTab(threadRef);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeReady, setIframeReady] = useState(false);

  // Resolve a fresh media ticket once on mount and freeze the iframe URL so later refreshes never reload the board.
  const [frozenSrc, setFrozenSrc] = useState<string | null>(null);
  const [initialTabRequestId, setInitialTabRequestId] = useState<number>(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a fresh ticket once on mount so an expired cached ticket cannot 401 the iframe load
  useEffect(() => {
    if (frozenSrc !== null || !accessReady) return;
    let cancelled = false;
    void (async () => {
      const fresh = await readSwarmPanelAccess(environmentId, true);
      if (cancelled || fresh === null) return;
      const latestPending = readPendingSwarmTab({ environmentId, threadId });
      setFrozenSrc(buildSwarmPanelIframeUrl(fresh, threadId, latestPending?.tab ?? null));
      setInitialTabRequestId(latestPending?.requestId ?? 0);
    })();
    return () => {
      cancelled = true;
    };
  }, [accessReady, environmentId, frozenSrc, threadId]);
  const iframeOrigin = frozenSrc ? new URL(frozenSrc).origin : null;

  const postTheme = useStableCallback(() => {
    const target = iframeRef.current?.contentWindow;
    if (!target || !iframeOrigin) return;
    target.postMessage({ type: "t3:swarm:theme", tokens: collectSwarmThemeTokens() }, iframeOrigin);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards live theme and custom palette mutations into the swarm_board iframe
  useEffect(() => {
    if (!iframeReady) return;
    postTheme();
    const observer = new MutationObserver(() => postTheme());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => observer.disconnect();
  }, [iframeReady, postTheme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switches the mounted swarm_board sub-tab when a sidecar:// link requests a new tab
  useEffect(() => {
    if (
      !iframeReady ||
      !iframeOrigin ||
      !pendingTab ||
      pendingTab.requestId <= initialTabRequestId
    ) {
      return;
    }
    iframeRef.current?.contentWindow?.postMessage(
      { type: "t3:swarm:select-tab", tab: pendingTab.tab },
      iframeOrigin,
    );
  }, [iframeOrigin, iframeReady, initialTabRequestId, pendingTab]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bridges postMessage navigation and auth refresh requests from the swarm_board preload script
  useEffect(() => {
    if (!iframeOrigin) return;
    const onMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow || event.origin !== iframeOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || typeof data.type !== "string") return;

      if (data.type === "t3:swarm:ready") {
        setIframeReady(true);
        postTheme();
        return;
      }

      if (data.type === "t3:swarm:refresh-auth") {
        void readSwarmPanelAccess(threadRef.environmentId, true).then((fresh) => {
          frameWindow.postMessage(
            { type: "t3:swarm:auth", wsTicket: fresh?.query.wsTicket ?? "" },
            iframeOrigin,
          );
        });
        return;
      }

      if (data.type === "t3:swarm:open-conversation") {
        const conversationId =
          typeof data.conversationId === "string" ? data.conversationId.trim() : "";
        if (!conversationId) return;
        const openByConversationId = async () => {
          let targetThreadId = info?.memberThreads[conversationId];
          if (!targetThreadId) {
            const refreshed = await refreshThreadSwarmInfo(threadRef);
            targetThreadId = refreshed?.memberThreads[conversationId];
          }
          if (!targetThreadId) {
            toastManager.add({
              type: "info",
              title: gt`No T3 Code thread linked to this swarm member yet`,
            });
            return;
          }
          if (targetThreadId === threadRef.threadId) {
            requestWorkspaceFocus({ area: "composer" });
            return;
          }
          useRightPanelStore.getState().openThread(threadRef, ThreadId.make(targetThreadId));
        };
        void openByConversationId();
        return;
      }

      if (data.type === "t3:swarm:open-file") {
        const payload = data.payload as { readonly uri?: unknown } | null;
        const uri = typeof payload?.uri === "string" ? payload.uri : "";
        const relativePath = parseFileUriToWorkspaceRelativePath(uri, workspaceRoot);
        if (relativePath) {
          useRightPanelStore.getState().openFile(threadRef, relativePath);
        } else if (uri) {
          toastManager.add({
            type: "info",
            title: gt`File is outside the current workspace`,
            description: uri.replace(/^file:\/\//, ""),
          });
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [gt, iframeOrigin, info, postTheme, threadRef, workspaceRoot]);

  if (!frozenSrc) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Spinner size="sm" />
        <p className="text-xs text-muted-foreground">
          <T>Loading swarm panel…</T>
        </p>
      </div>
    );
  }

  if (info !== null && !info.available) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <NetworkIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>No swarm in this thread</T>
        </p>
      </div>
    );
  }

  return (
    <div data-testid="thread-swarm-panel" className="flex h-full min-h-0 flex-1 flex-col">
      {/* oxlint-disable-next-line react/iframe-missing-sandbox -- serves local authenticated swarm_board same-origin so session cookies and board localStorage work; untrusted narrator HTML runs in swarm_board's own nested sandbox="allow-scripts" iframe */}
      <iframe
        ref={iframeRef}
        title={gt`Swarm`}
        src={frozenSrc}
        className="h-full min-h-0 w-full flex-1 border-0 bg-background"
      />
    </div>
  );
}
