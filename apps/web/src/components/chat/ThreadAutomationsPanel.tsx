import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useNavigate } from "@tanstack/react-router";
import * as Predicate from "effect/Predicate";
import { T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { CalendarClockIcon, ClockIcon, PencilIcon, PlayIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";
import { textDirection } from "~/textDirection";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScheduledTask, reportedScheduledRunStatus } from "@t3tools/contracts/scheduledTask";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { tickTextContent } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import {
  extractActiveTimerWaits,
  formatNextScheduledRunLabel,
  sortActiveScheduledTasks,
  type ActiveThreadTimerWait,
} from "./threadAutomations.logic";
import { formatWaitCountdownNow } from "./TimelineWorkGroupRows.logic";
import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

import { readEnvironmentScope } from "../../state/session";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const STATUS_DOT_CLASS: Record<ReturnType<typeof reportedScheduledRunStatus>, string> = {
  never: "bg-muted-foreground/40",
  running: "bg-sky-500",
  queued: "bg-amber-500",
  succeeded: "bg-emerald-500",
  failed: "bg-destructive",
};

export function NextScheduledRunLabel(props: { readonly value: string }) {
  const messages = useMessages();
  const nowMinute = useNowMinute();
  return formatNextScheduledRunLabel(props.value, Date.parse(`${nowMinute}:00.000Z`), messages);
}

export function TimerWaitCountdown(props: {
  readonly wakeAt: string;
  readonly environmentId: EnvironmentId;
}) {
  return (
    <span
      ref={tickTextContent(() => formatWaitCountdownNow(props.wakeAt, props.environmentId), true)}
      className="tabular-nums"
    />
  );
}

export function TimerWaitDetails(props: {
  readonly wait: ActiveThreadTimerWait;
  readonly environmentId: EnvironmentId;
}) {
  const { wait, environmentId } = props;
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className={cn("font-medium text-foreground", wait.isCron && "font-mono text-2xs")}>
          {wait.title}
        </span>
        {wait.wakeAt ? (
          <span className="text-muted-foreground">
            <TimerWaitCountdown wakeAt={wait.wakeAt} environmentId={environmentId} />
          </span>
        ) : null}
      </div>
      {wait.meta ? <p className="m-0 text-2xs text-muted-foreground">{wait.meta}</p> : null}
      {wait.prompt ? (
        <p className="m-0 max-h-36 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-foreground/85">
          {wait.prompt}
        </p>
      ) : null}
    </div>
  );
}

function taskScheduleLine(
  task: ScheduledTask,
  timestampFormat: TimestampFormat,
  timeZone: string | undefined,
  resolve: MessageResolver,
) {
  return (
    <>
      {scheduleLabel(task.schedule, timestampFormat, timeZone, task.nextRunAt, resolve)}
      {task.blockedByPolicy !== undefined ? (
        ` · ${task.blockedByPolicy}`
      ) : task.enabled && task.nextRunAt !== null ? (
        <>
          {" · "}
          <T>
            next <NextScheduledRunLabel value={task.nextRunAt} />
          </T>
        </>
      ) : task.enabled ? (
        ""
      ) : (
        <>
          {" · "}
          <T context="automation state">paused</T>
        </>
      )}
    </>
  );
}

export function useThreadAutomations(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const canOperate = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(props.environmentId),
  );
  const tasksQuery = useEnvironmentQuery(
    props.threadId === null
      ? null
      : serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    useMessages(),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "thread automation toggle",
  });
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "thread automation run now",
  });
  const gt = useGT();
  const m = useMessages();
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const boundTasks =
    props.threadId === null
      ? []
      : (tasksQuery.data?.tasks ?? []).filter((task) => task.threadId === props.threadId);
  const activeScheduledTasks = sortActiveScheduledTasks(boundTasks);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const toggleEnabled = async (task: ScheduledTask, enabled: boolean) => {
    if (
      busyTaskId !== null ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: task.id, enabled },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not update automation`, squashAtomCommandFailure(result));
    }
  };

  const runNow = async (task: ScheduledTask) => {
    if (
      busyTaskId !== null ||
      task.lastRunStatus === "running" ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusyTaskId(task.id);
    const result = await runTaskNow({
      environmentId: props.environmentId,
      input: { id: task.id },
    });
    setBusyTaskId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not run automation`, squashAtomCommandFailure(result));
    }
  };

  return {
    tasksQuery,
    boundTasks,
    activeScheduledTasks,
    canOperate,
    busyTaskId,
    toggleEnabled,
    runNow,
  };
}

export function ThreadAutomationsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { tasksQuery, boundTasks, canOperate, busyTaskId, toggleEnabled, runNow } =
    useThreadAutomations(props);
  const quietThread = useQuietThreadProjection(scopeThreadRef(props.environmentId, props.threadId));
  const projection = Predicate.isObject(quietThread) ? quietThread.projection : undefined;
  const activeRunId = projection?.runs.findLast((run) => run.status === "running")?.id ?? null;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const activeTimerWaits = extractActiveTimerWaits(projection?.turnItems, activeRunId, m);

  if (tasksQuery.error === null && boundTasks.length === 0 && activeTimerWaits.length === 0) {
    return null;
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-automations-heading"
      title={gt`Automations`}
      data-thread-automations-panel
      actions={
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Manage scheduled tasks`}
              onClick={() =>
                void navigate({
                  to: "/settings/scheduled-tasks",
                  search: { environmentId: props.environmentId },
                })
              }
            >
              <Settings2Icon className="size-3.5" />
            </ThreadDetailsControl>
          }
          label={
            <>
              <T>Manage scheduled tasks</T>
            </>
          }
        />
      }
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
        {activeTimerWaits.map((wait) => (
          <li
            key={`timer:${wait.id}`}
            className={cn(
              "flex items-start rounded-lg py-1.5",
              THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
            )}
          >
            <span className="relative mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
              <ClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span
                className="absolute -right-1 -top-1 size-1.5 rounded-full bg-info"
                aria-hidden
              />
            </span>
            <div className="min-w-0 flex-1">
              <TimerWaitDetails wait={wait} environmentId={props.environmentId} />
            </div>
          </li>
        ))}
        {boundTasks.map((task) => (
          <li
            key={task.id}
            className={cn(
              "group flex items-center rounded-lg py-1.5",
              THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
            )}
          >
            <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
              <CalendarClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span
                className={cn(
                  "absolute -right-1 -top-1 size-1.5 rounded-full",
                  STATUS_DOT_CLASS[reportedScheduledRunStatus(task)],
                )}
                aria-hidden
              />
            </span>
            <SharedTooltipTrigger
              render={<div className="min-w-0 flex-1" />}
              label={
                <>
                  <p className="font-medium" dir={textDirection(task.title)}>
                    {task.title}
                  </p>
                  <p className="text-muted-foreground">
                    {taskScheduleLine(task, timestampFormat, tasksQuery.data?.timeZone, m)}
                  </p>
                </>
              }
              side="left"
            >
              <span
                className="block truncate text-sm font-medium text-foreground/80"
                dir={textDirection(task.title)}
              >
                {task.title}
              </span>
              <p className="truncate text-2xs text-muted-foreground">
                {taskScheduleLine(task, timestampFormat, tasksQuery.data?.timeZone, m)}
              </p>
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt`Edit ${{ title: task.title }}`}
                  onClick={() =>
                    void navigate({
                      to: "/settings/scheduled-tasks",
                      search: { environmentId: props.environmentId, taskId: task.id },
                    })
                  }
                >
                  <PencilIcon className="size-3.5" />
                </ThreadDetailsControl>
              }
              label={
                <>
                  <T>Edit automation</T>
                </>
              }
            />
            {/* Webhook tasks need a request from their URL. */}
            {task.schedule.type === "webhook" ? null : (
              <SharedTooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt`Run ${{ title: task.title }} now`}
                    disabled={
                      !canOperate || busyTaskId !== null || task.lastRunStatus === "running"
                    }
                    onClick={() => void runNow(task)}
                  >
                    <PlayIcon className="size-3.5" />
                  </ThreadDetailsControl>
                }
                label={
                  <>
                    <T>Run now</T>
                  </>
                }
              />
            )}
            <Switch
              checked={task.enabled}
              disabled={!canOperate || busyTaskId !== null}
              aria-label={
                task.enabled
                  ? gt`Pause ${{ title: task.title }}`
                  : gt`Resume ${{ title: task.title }}`
              }
              onCheckedChange={(enabled) => void toggleEnabled(task, enabled)}
            />
          </li>
        ))}
      </ul>
      {/* Kept last: the details card treats a section whose last child is empty as empty. */}
      {tasksQuery.error !== null ? (
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          <T>
            Could not load automations: <Var>{tasksQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
