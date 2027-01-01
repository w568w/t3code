// oxlint-disable effecttsgo/node-builtin-import -- node:fs/promises reads the native background task log.
import * as NodeFSP from "node:fs/promises";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { protoFields } from "./AntigravityConfig.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import { readAntigravitySteps } from "./AntigravityTurnOutcome.ts";

/**
 * `agy acp` withholds stdout until settlement; tail SQLite and background task logs for live output.
 * The private Antigravity layout can change; failures omit live output and retain the final result.
 */

const DEFAULT_POLL_MS = 250;
const MAX_LOCATE_ATTEMPTS = 40;
const LOCATE_ROW_LIMIT = 32;
// Match AntigravityTurnOutcome's limits: run_command metadata can pass 512 KiB.
const MAX_STEP_BYTES = 4 * 1024 * 1024;
const MAX_LOCATE_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_LOG_READ_BYTES = 256 * 1024;
// Tail anchor used to diff agy's ~46 KiB rolling SQLite output buffer without resending it.
const ROLLING_ANCHOR_CHARS = 512;
const MIN_ROLLING_ANCHOR_CHARS = 64;

// Trajectory proto paths (exa.cortex_pb): metadata.{35, 4.1} and run_command combined output.
const METADATA_ACP_TOOL_CALL_ID_PATH = [35] as const;
const METADATA_NATIVE_TOOL_CALL_ID_PATH = [4, 1] as const;
const LIVE_OUTPUT_FIELD_PATH = [140, 2, 3, 10, 3, 4] as const;

// Match AntigravityChildWork's NATIVE_ID so `.` and `..` cannot traverse out of the profile.
const NATIVE_SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function protoPathText(bytes: unknown, path: ReadonlyArray<number>): string | undefined {
  if (!(bytes instanceof Uint8Array)) return undefined;
  try {
    let current: Uint8Array | undefined = bytes;
    for (const field of path) {
      current = protoFields(current).find(([number]) => number === field)?.[1];
      if (current === undefined) return undefined;
    }
    return textDecoder.decode(current);
  } catch {
    return undefined;
  }
}

function diffSqlOutput(
  previous: string,
  next: string,
): { readonly chunk: string; readonly replace: boolean } | undefined {
  if (next === previous) return undefined;
  if (previous.length === 0) return { chunk: next, replace: true };
  if (next.startsWith(previous)) return { chunk: next.slice(previous.length), replace: false };
  if (previous.length >= MIN_ROLLING_ANCHOR_CHARS * 2) {
    const anchor = previous.slice(-Math.min(ROLLING_ANCHOR_CHARS, Math.floor(previous.length / 2)));
    const anchorIndex = next.lastIndexOf(anchor);
    if (anchorIndex !== -1) {
      const suffix = next.slice(anchorIndex + anchor.length);
      return suffix.length > 0 ? { chunk: suffix, replace: false } : undefined;
    }
  }
  return { chunk: next, replace: true };
}

interface LocatedStep {
  readonly idx: number;
  readonly hasFormat: boolean;
}

const locateStep = (dbPath: string, toolCallId: string): Effect.Effect<LocatedStep | undefined> =>
  readAntigravitySteps(dbPath, (database) => {
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    if (!columns.has("metadata") || !columns.has("step_payload")) return undefined;
    const hasFormat = columns.has("step_format");
    const stmt = database.prepare(
      `SELECT idx, CASE WHEN length(metadata) <= ? THEN metadata END AS metadata
       FROM steps ${hasFormat ? "WHERE step_format = 0" : ""} ORDER BY idx DESC LIMIT ?`,
    );
    let inspectedBytes = 0;
    for (const row of stmt.iterate(MAX_STEP_BYTES, LOCATE_ROW_LIMIT)) {
      if (typeof row.idx !== "number" || !(row.metadata instanceof Uint8Array)) continue;
      inspectedBytes += row.metadata.byteLength;
      if (inspectedBytes > MAX_LOCATE_METADATA_BYTES) break;
      if (
        protoPathText(row.metadata, METADATA_ACP_TOOL_CALL_ID_PATH) === toolCallId ||
        protoPathText(row.metadata, METADATA_NATIVE_TOOL_CALL_ID_PATH) === toolCallId
      ) {
        return { idx: row.idx, hasFormat };
      }
    }
    return undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

const readStepOutput = (dbPath: string, step: LocatedStep): Effect.Effect<string | undefined> =>
  readAntigravitySteps(dbPath, (database) => {
    const row = database
      .prepare(
        `SELECT CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload
         FROM steps WHERE idx = ?${step.hasFormat ? " AND step_format = 0" : ""}`,
      )
      .get(MAX_STEP_BYTES, step.idx);
    return protoPathText(row?.payload, LIVE_OUTPUT_FIELD_PATH);
  }).pipe(Effect.orElseSucceed(() => undefined));

export const tailAntigravityCommandOutput = Effect.fn("AntigravityCommandOutputTail.tail")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly stop: Deferred.Deferred<void>;
    readonly onChunk: (
      chunk: string,
      options?: { readonly replace?: boolean },
    ) => Effect.Effect<void>;
    readonly pollMs?: number;
  }) {
    if (!NATIVE_SESSION_ID.test(input.sessionId) || input.toolCallId.length === 0) return;
    const pause = Deferred.await(input.stop).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({
        duration: Math.max(10, input.pollMs ?? DEFAULT_POLL_MS),
        orElse: () => Effect.succeed(false),
      }),
    );

    const profileRoot = yield* Effect.promise(() => antigravityProfileRoot(input.profileDirectory));
    if (profileRoot === undefined) return;

    let dbPath: string | undefined;
    let step: LocatedStep | undefined;
    for (let attempt = 0; attempt < MAX_LOCATE_ATTEMPTS; attempt += 1) {
      if (yield* Deferred.isDone(input.stop)) return;
      dbPath ??= (yield* Effect.promise(() =>
        antigravityManagedPath(
          profileRoot,
          ["antigravity-acp", "conversations", `${input.sessionId}.db`],
          "file",
        ),
      ))?.path;
      if (dbPath !== undefined) {
        step = yield* locateStep(dbPath, input.toolCallId);
        if (step !== undefined) break;
      }
      if (yield* pause) return;
    }
    if (dbPath === undefined || step === undefined) return;

    let emittedSqlText = "";
    let taskLogPath: string | undefined;
    let logOffset = 0;
    let logDecoder = new TextDecoder("utf-8", { fatal: false });
    let pendingLogReplace = true;

    while (true) {
      // Switch to the append-only background task log only once it has caught up with SQLite.
      if (taskLogPath === undefined) {
        const managedLog = yield* Effect.promise(() =>
          antigravityManagedPath(
            profileRoot,
            [
              "antigravity-acp",
              "brain",
              input.sessionId,
              ".system_generated",
              "tasks",
              `task-${step.idx}.log`,
            ],
            "file",
          ),
        );
        if (
          managedLog !== undefined &&
          managedLog.info.size > 0 &&
          managedLog.info.size >= Buffer.byteLength(emittedSqlText)
        ) {
          taskLogPath = managedLog.path;
          emittedSqlText = "";
        }
      }

      if (taskLogPath !== undefined) {
        const logPath = taskLogPath;
        const text = yield* Effect.tryPromise({
          try: async () => {
            const size = Number((await NodeFSP.stat(logPath)).size);
            if (size < logOffset) {
              logOffset = 0;
              logDecoder = new TextDecoder("utf-8", { fatal: false });
              pendingLogReplace = true;
            }
            if (size === logOffset) return undefined;
            const start = Math.max(logOffset, size - MAX_LOG_READ_BYTES);
            const skipped = start > logOffset;
            if (skipped) {
              logDecoder = new TextDecoder("utf-8", { fatal: false });
              pendingLogReplace = true;
            }
            const handle = await NodeFSP.open(logPath, "r");
            try {
              const buffer = Buffer.allocUnsafe(size - start);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
              if (bytesRead <= 0) return undefined;
              let first = 0;
              // Skip leading UTF-8 continuation bytes if the cut landed mid-codepoint.
              if (skipped)
                while (first < bytesRead && ((buffer[first] ?? 0) & 0xc0) === 0x80) first += 1;
              logOffset = start + bytesRead;
              return logDecoder.decode(buffer.subarray(first, bytesRead), { stream: true });
            } finally {
              await handle.close();
            }
          },
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined));

        if (text !== undefined && text.length > 0) {
          const replace = pendingLogReplace;
          pendingLogReplace = false;
          yield* input.onChunk(text, replace ? { replace: true } : undefined);
        }
      } else {
        const text = yield* readStepOutput(dbPath, step);
        if (text !== undefined) {
          const diff = diffSqlOutput(emittedSqlText, text);
          if (diff !== undefined && diff.chunk.length > 0) {
            yield* input.onChunk(diff.chunk, diff.replace ? { replace: true } : undefined);
          }
          emittedSqlText = text;
        }
      }

      if (yield* pause) return;
    }
  },
);
