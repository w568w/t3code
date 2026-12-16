import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import {
  buildAgentInstructions,
  buildRuntimeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
  /** Its brief comes with its messages, so it gets none of the general sections. */
  readonly captain?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const captain = availability.captain === true;
  const tools = captain ? "" : toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      (captain
        ? []
        : t3CodeOrchestrationSections(availability.nativeSubagents, {
            themeRouting: true,
            widgetRouting: availability.homeWidgets === true,
          })
      ).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({
        harness: "Codex",
        ...runtime,
        pullRequestLinking: !captain,
      }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}

// Leave room inside CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES for XML wrapper tags.
const CODEX_AGENT_INSTRUCTIONS_CHUNK_MAX_BYTES = 3_600;

function splitUtf8Chunks(text: string, maxBytes: number): ReadonlyArray<string> {
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  const push = (piece: string) => {
    const bytes = Buffer.byteLength(piece, "utf8");
    if (currentBytes + bytes > maxBytes && current !== "") {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    if (bytes <= maxBytes) {
      current += piece;
      currentBytes += bytes;
    } else {
      for (const char of piece) push(char);
    }
  };
  for (const segment of text.split(/(?=\n)/)) push(segment);
  if (current !== "") chunks.push(current);
  return chunks;
}

/** Splits long agent instructions so every additionalContext entry stays below Codex's 4 KB cap. */
export function buildCodexAgentInstructionsContext(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "agentInstructions">,
): Record<string, V2AdditionalContextEntry> | undefined {
  const instructions = runtimePolicy.agentInstructions?.trim() ?? "";
  if (instructions === "") return undefined;
  const wrapped = buildAgentInstructions({ agentInstructions: instructions });
  if (Buffer.byteLength(wrapped, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
    return { t3_code_agent_instructions: { kind: "application", value: wrapped } };
  }
  const parts = splitUtf8Chunks(instructions, CODEX_AGENT_INSTRUCTIONS_CHUNK_MAX_BYTES);
  return Object.fromEntries(
    parts.map((part, index) => [
      `t3_code_agent_instructions_${String(index + 1).padStart(2, "0")}`,
      {
        kind: "application" as const,
        value: `<agent_instructions part="${index + 1}/${parts.length}">\n${part}\n</agent_instructions>`,
      },
    ]),
  );
}
