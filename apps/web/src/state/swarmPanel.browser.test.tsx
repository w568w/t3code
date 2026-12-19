import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";
import { useThreadSwarm } from "./swarmPanel";

const ENV_ID = EnvironmentId.make("env-swarm");
const REF = scopeThreadRef(ENV_ID, ThreadId.make("thread-swarm"));

function SwarmProbe(props: { readonly refreshKey: string }) {
  const info = useThreadSwarm({
    threadRef: REF,
    isServerThread: true,
    selectedDriverKind: "antigravity",
    providerThreads: undefined,
    refreshKey: props.refreshKey,
  });
  return <div data-testid="swarm-available">{String(info.available)}</div>;
}

function setupSwarmTestEnv(
  onInfoRequest: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) {
  appAtomRegistry.reset();
  let ticketCounter = 0;
  const preparedAtom = Atom.make(
    Option.some({
      environmentId: ENV_ID,
      label: "Swarm test",
      httpBaseUrl: "http://127.0.0.1:3773",
      socketUrl: "ws://127.0.0.1:3773/ws",
      httpAuthorization: { _tag: "Bearer", token: "test-bearer" },
      target: {
        kind: "direct-http",
        url: "http://127.0.0.1:3773",
      },
    } as never),
  ).pipe(Atom.keepAlive);
  const spy = vi
    .spyOn(environmentSession, "preparedConnectionValueAtom")
    .mockReturnValue(preparedAtom as never);
  const originalFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    if (url.pathname.startsWith("/api/auth/websocket-ticket")) {
      return new Response(
        JSON.stringify({
          ticket: `tok-${++ticketCounter}`,
          expiresAt: "2030-01-01T00:00:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.pathname.startsWith("/api/swarm-panel/")) {
      return await onInfoRequest(url, init);
    }
    return originalFetch(input, init);
  });
  return {
    [Symbol.dispose]() {
      spy.mockRestore();
      vi.unstubAllGlobals();
      appAtomRegistry.reset();
    },
  };
}

describe("useThreadSwarm", () => {
  it("re-probes after unmount and cache eviction even with an unchanged refreshKey", async () => {
    let swarmFetches = 0;
    using _env = setupSwarmTestEnv(() => {
      swarmFetches += 1;
      return new Response(
        JSON.stringify({
          available: true,
          swarmId: "swarm-1",
          conversationId: "swarm-1",
          memberThreads: {},
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const first = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SwarmProbe refreshKey="1:run-1:0" />
      </RegistryContext.Provider>,
      { router: false, locale: false },
    );
    await expect.element(first.getByTestId("swarm-available")).toHaveTextContent("true");
    await first.unmount();

    appAtomRegistry.reset();

    await using second = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SwarmProbe refreshKey="1:run-1:0" />
      </RegistryContext.Provider>,
      { router: false, locale: false },
    );
    await expect.element(second.getByTestId("swarm-available")).toHaveTextContent("true");
    expect(swarmFetches).toBe(2);
  });

  it("completes a 401 ticket-refresh retry without aborting itself when access updates", async () => {
    const seenTickets: Array<string | null> = [];
    using _env = setupSwarmTestEnv((url, init) => {
      seenTickets.push(url.searchParams.get("wsTicket"));
      expect(init?.signal?.aborted).toBe(false);
      if (seenTickets.length === 1) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          available: true,
          swarmId: "swarm-1",
          conversationId: "swarm-1",
          memberThreads: {},
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SwarmProbe refreshKey="1:run-2:0" />
      </RegistryContext.Provider>,
      { router: false, locale: false },
    );
    await expect.element(screen.getByTestId("swarm-available")).toHaveTextContent("true");
    expect(seenTickets).toEqual(["tok-1", "tok-2"]);
  });
});
