import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { type M, mSource, msg } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
): string {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs)) {
    return m(msg`${{ seconds: 0 }}s`);
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((toServerClock(environmentId, Date.now()) - startedAtMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return m(msg`${{ seconds: elapsedSeconds }}s`);
  }

  return formatDuration(elapsedSeconds * 1_000, m);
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
