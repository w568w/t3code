import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { getMessages, T, useGT } from "gt-react";
import { useState } from "react";

import type { EnvironmentPresentation } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSearchableSetting } from "./settingsSearch";

export function PlainHttpPeerLinksSettings({
  hosts,
}: {
  readonly hosts: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const writable = useEnvironmentsWithScope(hosts, AuthAccessWriteScope);

  if (hosts.length === 0) return null;

  const { id, title } = searchableSetting("allow-plain-http-peer-links");
  const enabledHosts = hosts.filter(
    (environment) => environment.serverConfig?.settings.allowPlainHttpPeerLinks === true,
  );
  const summary =
    enabledHosts.length === 0
      ? gt({ context: "plain HTTP peer links" })`Off`
      : hosts.length === 1
        ? gt({ context: "plain HTTP peer links" })`Allowed`
        : enabledHosts.map((environment) => environment.label).join(", ");

  return (
    <FoldedSettingsSection id={id} title={title} summary={summary}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Allow linking and reaching peers over any plain HTTP address they report without HTTPS or
          Tailscale. Enable only on trusted encrypted overlay networks such as EasyTier or
          WireGuard. Turning this off stops existing links from using plain HTTP addresses.
        </T>
      </p>
      {hosts.map((environment) => (
        <PlainHttpPeerLinkRow
          key={environment.environmentId}
          environment={environment}
          canManage={writable.has(environment.environmentId)}
        />
      ))}
    </FoldedSettingsSection>
  );
}

function PlainHttpPeerLinkRow({
  environment,
  canManage,
}: {
  readonly environment: EnvironmentPresentation;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);

  const policy = environment.serverConfig?.managedPolicy;
  const lockedByPolicy =
    policy !== undefined && isManagedSettingPath(policy, "allowPlainHttpPeerLinks");
  const checked = environment.serverConfig?.settings.allowPlainHttpPeerLinks === true;

  return (
    <EnvironmentRow
      kind={resolveEnvironmentMachineKind(environment.serverConfig)}
      label={environment.label}
      subtitle={
        lockedByPolicy ? (
          gt`Managed by ${{ organization: policy.organization }}.`
        ) : (
          <EnvironmentTransportLabel environment={environment} />
        )
      }
    >
      <Switch
        aria-label={gt`Allow plain HTTP peer links on ${{ label: environment.label }}`}
        checked={checked}
        disabled={!canManage || lockedByPolicy || saving}
        onCheckedChange={(next) => {
          setSaving(true);
          void updateSettings({
            environmentId: environment.environmentId,
            input: { patch: { allowPlainHttpPeerLinks: next } },
          }).then(async (result) => {
            setSaving(false);
            if (result._tag === "Failure") {
              if (!isAtomCommandInterrupted(result)) {
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not save plain HTTP peer link setting`,
                    description: atomCommandFailureMessage(result, await getMessages()),
                  }),
                );
              }
              return;
            }
            if (result.value.allowPlainHttpPeerLinks !== next) {
              toastManager.add(
                stackedThreadToast({
                  type: "warning",
                  title: gt`Plain HTTP peer links not supported`,
                  description: gt`${{ label: environment.label }} runs a server version that does not support this setting.`,
                }),
              );
            }
          });
        }}
      />
    </EnvironmentRow>
  );
}
