import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  buildCodexAgentInstructionsContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("buildCodexAgentInstructionsContext", () => {
  it("omits empty instructions and wraps short instructions in one entry", () => {
    NodeAssert.equal(
      buildCodexAgentInstructionsContext({ agentInstructions: undefined }),
      undefined,
    );
    NodeAssert.equal(buildCodexAgentInstructionsContext({ agentInstructions: "  \n " }), undefined);
    NodeAssert.deepEqual(
      buildCodexAgentInstructionsContext({ agentInstructions: "Prefer small diffs." }),
      {
        t3_code_agent_instructions: {
          kind: "application",
          value: "<agent_instructions>\nPrefer small diffs.\n</agent_instructions>",
        },
      },
    );
  });

  it("splits long multi-byte agent instructions so every entry fits Codex's 4 KB cap", () => {
    const longPrompt = Array.from(
      { length: 220 },
      (_, index) => `规则 ${index + 1}：回答保持简洁，修改前先读源码并给出验证结果。`,
    ).join("\n");
    const context = buildCodexAgentInstructionsContext({ agentInstructions: longPrompt });
    NodeAssert.ok(context !== undefined);
    const entries = Object.entries(context);
    NodeAssert.ok(entries.length > 1, "expected multi-part split for >4 KB prompt");
    for (const [key, entry] of entries) {
      const bytes = Buffer.byteLength(entry.value, "utf8");
      NodeAssert.ok(
        bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key}: ${bytes} bytes exceeded ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}`,
      );
      NodeAssert.equal(entry.kind, "application");
    }
    const reassembled = entries
      .map(([, entry]) =>
        entry.value
          .replace(/^<agent_instructions part="\d+\/\d+">\n/, "")
          .replace(/\n<\/agent_instructions>$/, ""),
      )
      .join("");
    NodeAssert.equal(reassembled, longPrompt);
  });
});
