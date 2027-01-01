// oxlint-disable effecttsgo/node-builtin-import -- test fixtures create temporary SQLite files and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import { tailAntigravityCommandOutput } from "./AntigravityCommandOutputTail.ts";

const encodeVarint = (value: number): Buffer => {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
};

const protoBytes = (field: number, value: Uint8Array | string): Buffer => {
  const payload = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
};

const encodeMetadata = (input: {
  readonly acpToolCallId?: string;
  readonly nativeCallId?: string;
  readonly paddingBytes?: number;
}): Buffer =>
  Buffer.concat([
    ...(input.nativeCallId === undefined && input.paddingBytes === undefined
      ? []
      : [
          protoBytes(
            4,
            Buffer.concat([
              ...(input.nativeCallId === undefined ? [] : [protoBytes(1, input.nativeCallId)]),
              ...(input.paddingBytes === undefined
                ? []
                : [protoBytes(3, "x".repeat(input.paddingBytes))]),
            ]),
          ),
        ]),
    ...(input.acpToolCallId === undefined ? [] : [protoBytes(35, input.acpToolCallId)]),
  ]);

const encodePayload = (output: string): Buffer =>
  protoBytes(
    140,
    protoBytes(2, protoBytes(3, protoBytes(10, protoBytes(3, protoBytes(4, output))))),
  );

const makeTempProfile = () =>
  Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "agy-cmd-tail-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

const createStepsDb = async (profileDir: string, sessionId: string): Promise<string> => {
  const dir = NodePath.join(profileDir, "antigravity-acp", "conversations");
  await NodeFSP.mkdir(dir, { recursive: true });
  const dbPath = NodePath.join(dir, `${sessionId}.db`);
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER DEFAULT 0, metadata BLOB, step_payload BLOB)",
    );
  } finally {
    db.close();
  }
  return dbPath;
};

const upsertStep = (dbPath: string, idx: number, metadata: Uint8Array, payload: Uint8Array) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO steps (idx, step_type, status, step_format, metadata, step_payload) VALUES (?, 132, 2, 0, ?, ?)
       ON CONFLICT(idx) DO UPDATE SET metadata = excluded.metadata, step_payload = excluded.step_payload`,
    ).run(idx, metadata, payload);
  } finally {
    db.close();
  }
};

// TestClock cannot interleave with real filesystem/SQLite I/O; poll tests use the live clock + Queue.
describe("AntigravityCommandOutputTail", () => {
  it.live("streams SQLite deltas, rolling-window suffixes, and disjoint replacements", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const profileDir = yield* makeTempProfile();
        const sessionId = "session-live-1";
        const toolCallId = "8ed65e11b2c947de887ac99f08c227c3";
        const dbPath = yield* Effect.promise(() => createStepsDb(profileDir, sessionId));
        // Exercise >64 KiB metadata and a newer malformed row above our target step.
        const metadata = encodeMetadata({
          acpToolCallId: toolCallId,
          nativeCallId: "call_1",
          paddingBytes: 128 * 1024,
        });

        const initial = `${"A".repeat(40)}-${"B".repeat(80)}\n`;
        upsertStep(dbPath, 10, metadata, encodePayload(initial));
        upsertStep(dbPath, 11, Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]), Buffer.from([0xff]));

        const chunks = yield* Queue.unbounded<{
          readonly chunk: string;
          readonly replace?: boolean;
        }>();
        const stop = yield* Deferred.make<void>();
        const fiber = yield* tailAntigravityCommandOutput({
          profileDirectory: profileDir,
          sessionId,
          toolCallId,
          stop,
          pollMs: 15,
          onChunk: (chunk, options) =>
            Queue.offer(chunks, { chunk, ...(options?.replace ? { replace: true } : {}) }),
        }).pipe(Effect.forkChild);

        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: initial, replace: true });

        const appended = `${initial}world\n`;
        upsertStep(dbPath, 10, metadata, encodePayload(appended));
        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: "world\n" });

        // Rolling drop from the front (~46 KiB SQLite cap) emits only the new suffix via anchor.
        upsertStep(dbPath, 10, metadata, encodePayload(`${appended.slice(25)}rolled-line\n`));
        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: "rolled-line\n" });

        upsertStep(dbPath, 10, metadata, encodePayload("fresh-output\n"));
        assert.deepStrictEqual(yield* Queue.take(chunks), {
          chunk: "fresh-output\n",
          replace: true,
        });

        yield* Deferred.succeed(stop, undefined);
        yield* Fiber.await(fiber);
      }),
    ),
  );

  it.live("waits for task-<idx>.log to catch up, then tails it across split UTF-8 characters", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const profileDir = yield* makeTempProfile();
        const sessionId = "session-bg-2";
        const nativeCallId = "call_998877";
        const dbPath = yield* Effect.promise(() => createStepsDb(profileDir, sessionId));
        const metadata = encodeMetadata({ nativeCallId });
        upsertStep(dbPath, 42, metadata, encodePayload("step-1\n"));

        const chunks = yield* Queue.unbounded<{
          readonly chunk: string;
          readonly replace?: boolean;
        }>();
        const stop = yield* Deferred.make<void>();
        const fiber = yield* tailAntigravityCommandOutput({
          profileDirectory: profileDir,
          sessionId,
          toolCallId: nativeCallId,
          stop,
          pollMs: 15,
          onChunk: (chunk, options) =>
            Queue.offer(chunks, { chunk, ...(options?.replace ? { replace: true } : {}) }),
        }).pipe(Effect.forkChild);

        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: "step-1\n", replace: true });

        // An empty task log must not stall SQLite updates or shrink displayed output.
        const tasksDir = NodePath.join(
          profileDir,
          "antigravity-acp",
          "brain",
          sessionId,
          ".system_generated",
          "tasks",
        );
        const logPath = NodePath.join(tasksDir, "task-42.log");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(tasksDir, { recursive: true });
          await NodeFSP.writeFile(logPath, "", "utf8");
        });
        upsertStep(dbPath, 42, metadata, encodePayload("step-1\nstep-2\n"));
        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: "step-2\n" });

        // Once the log catches up, switch to it with replace: true.
        yield* Effect.promise(() => NodeFSP.writeFile(logPath, "step-1\nstep-2\nstep-3\n", "utf8"));
        assert.deepStrictEqual(yield* Queue.take(chunks), {
          chunk: "step-1\nstep-2\nstep-3\n",
          replace: true,
        });

        // Truncate log and split a 3-byte UTF-8 character ("中") across writes.
        const encoded = Buffer.from("ok中\n", "utf8");
        yield* Effect.promise(() => NodeFSP.writeFile(logPath, encoded.subarray(0, 4)));
        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: "ok", replace: true });

        yield* Effect.promise(() => NodeFSP.appendFile(logPath, encoded.subarray(4)));
        assert.deepStrictEqual(yield* Queue.take(chunks), { chunk: "中\n" });

        yield* Deferred.succeed(stop, undefined);
        yield* Fiber.await(fiber);
      }),
    ),
  );

  it.live("rejects unsafe session ids and symlinked databases during live discovery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const profileDir = yield* makeTempProfile();
        const chunks: string[] = [];

        for (const badId of ["..", ".", "../escape", "nested/id"]) {
          yield* tailAntigravityCommandOutput({
            profileDirectory: profileDir,
            sessionId: badId,
            toolCallId: "abc",
            stop: yield* Deferred.make<void>(),
            pollMs: 10,
            onChunk: (chunk) => Effect.sync(() => void chunks.push(chunk)),
          });
        }

        const realDb = yield* Effect.promise(() => createStepsDb(profileDir, "real-session"));
        upsertStep(
          realDb,
          1,
          encodeMetadata({ acpToolCallId: "symlink-call" }),
          encodePayload("should-not-leak\n"),
        );
        const linkPath = NodePath.join(
          profileDir,
          "antigravity-acp",
          "conversations",
          "link-session.db",
        );
        yield* Effect.promise(() => NodeFSP.symlink(realDb, linkPath));

        // Leave stop unresolved so discovery runs all attempts and exits without leaking.
        yield* tailAntigravityCommandOutput({
          profileDirectory: profileDir,
          sessionId: "link-session",
          toolCallId: "symlink-call",
          stop: yield* Deferred.make<void>(),
          pollMs: 10,
          onChunk: (chunk) => Effect.sync(() => void chunks.push(chunk)),
        });

        assert.deepStrictEqual(chunks, []);
      }),
    ),
  );
});
