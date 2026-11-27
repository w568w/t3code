import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  formatDuration,
  formatWholeSecondsDuration,
} from "@t3tools/shared/orchestrationTimingCopy";
import { type M, mSource, msg } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
): string {
  const startedAtMs = Date.parse(startIso);
  return formatWholeSecondsDuration(toServerClock(environmentId, Date.now()) - startedAtMs, m);
}

export function formatWaitCountdownNow(
  wakeAtIso: string,
  environmentId: EnvironmentId,
  nowMs = Date.now(),
  m: M = mSource,
): string {
  const remainingSeconds = Math.ceil(
    (Date.parse(wakeAtIso) - toServerClock(environmentId, nowMs)) / 1000,
  );
  if (!Number.isFinite(remainingSeconds) || remainingSeconds <= 0) {
    return m(msg({ context: "scheduled timer countdown" })`due now`);
  }
  return m(msg`in ${{ duration: formatDuration(remainingSeconds * 1_000, m) }}`);
}
