import { useGT } from "gt-react";
import { useRef } from "react";

import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function AgentInstructionsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const { scope, targets } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const edited = useRef(false);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["agentInstructions"]);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["agentInstructions"]}
      {...searchableSetting("agent-instructions")}
      description={
        isProjectScope
          ? gt`Applied to every agent backend in this project alongside T3 Code and repository instructions. Leave empty to disable.`
          : gt`Default instructions for every agent backend alongside T3 Code and repository instructions. Projects can override them.`
      }
      resetAction={
        mixed || settings.agentInstructions !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset agent instructions to default`}
            onClick={() => updateSettings({ agentInstructions: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${scopeKey}:${mixed}:${settings.agentInstructions}`}
          dir="auto"
          aria-label={gt`Agent instructions`}
          onChange={() => {
            edited.current = true;
          }}
          rows={5}
          defaultValue={mixed ? "" : settings.agentInstructions}
          placeholder={
            mixed
              ? gt`Mixed. Enter instructions to apply to all selected targets.`
              : gt`Shared instructions for all agent backends (e.g. response language, coding conventions, or safety rules).`
          }
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.agentInstructions))
              updateSettings({ agentInstructions: value });
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}
