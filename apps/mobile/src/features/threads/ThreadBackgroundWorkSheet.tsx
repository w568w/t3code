import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  presentPendingBackgroundWork,
  type PendingBackgroundWorkItem,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { ThreadCommandOutput, useCommandOutputStreaming } from "./thread-command-output";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const KIND_LABELS = {
  subagent: msg("Subagent"),
  command: msg({ context: "noun, a running shell command" })`Command`,
  monitor: msg({ context: "noun, a background watcher task" })`Monitor`,
  background_task: msg("Background task"),
} as const;

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const { themeAppearance } = useAppearancePreferences();
  const target = route.params;
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const detail = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const streamsOutput = useCommandOutputStreaming(target.environmentId);
  const pendingTasks = thread?.pendingBackgroundTasks ?? [];
  const turnItems = detail?.projection.turnItems ?? [];
  const presentation = presentPendingBackgroundWork(pendingTasks, m);
  const rows = (presentation?.items ?? []).map((item) => {
    const pending = pendingTasks.find((candidate) => candidate.taskId === item.taskId);
    const itemKey = pending?.nativeItemId ?? item.taskId;
    const turnItem = turnItems.findLast((candidate) =>
      pending?.itemId === undefined
        ? (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey
        : candidate.id === pending.itemId,
    );
    const command =
      pending?.command ?? (turnItem?.type === "command_execution" ? turnItem.input : undefined);
    const itemId =
      pending?.itemId ?? (turnItem?.type === "command_execution" ? turnItem.id : undefined);
    const sourceThreadId = pending?.sourceThreadId ?? turnItem?.threadId ?? target.threadId;
    const isRunning = turnItem === undefined || turnItem.status === "running";
    const remoteChild =
      item.kind === "subagent" && turnItem?.type === "subagent" ? turnItem.remoteChild : undefined;
    return {
      item,
      childThreadId: item.childThreadId ?? null,
      remoteChild,
      command,
      itemId,
      sourceThreadId,
      isRunning,
    };
  });
  const reach = useLinkedThreadReach(target.environmentId, rows);
  const openThread = (child: SubagentThreadTarget, title: string) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source: target, replace: true });
      return;
    }
    // A thread replaces the leaf sheet so workspace back navigation still works.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };
  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {presentation === null ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>Nothing running in the background.</T>
        </Text>
      ) : (
        rows.map((row) => {
          const { item } = row;
          const openTarget =
            item.kind === "subagent"
              ? subagentThreadTarget(row, target.environmentId, reach.ownConnection, reach.isLinked)
              : null;
          return (
            <BackgroundWorkRow
              key={item.taskId}
              environmentId={target.environmentId}
              item={item}
              command={row.command}
              itemId={row.itemId}
              sourceThreadId={row.sourceThreadId}
              streamsOutput={streamsOutput && row.isRunning}
              themeAppearance={themeAppearance}
              openTarget={openTarget}
              onOpen={openThread}
            />
          );
        })
      )}
    </ScrollView>
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Background work`} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function BackgroundWorkRow(props: {
  readonly environmentId: EnvironmentId;
  readonly item: PendingBackgroundWorkItem;
  readonly command: string | undefined;
  readonly itemId: TurnItemId | undefined;
  readonly sourceThreadId: ThreadId;
  readonly streamsOutput: boolean;
  readonly themeAppearance: "light" | "dark";
  readonly openTarget: SubagentThreadTarget | null;
  readonly onOpen: (child: SubagentThreadTarget, title: string) => void;
}) {
  const { item, command, itemId, sourceThreadId, streamsOutput, themeAppearance, openTarget } =
    props;
  const gt = useGT();
  const m = useMessages();
  const trimmedCommand = command?.trim();
  const showCommand = trimmedCommand !== undefined && trimmedCommand.length > 0;
  const row = (
    <View className="gap-2.5 border-b border-border py-3.5">
      <View className="flex-row items-center gap-3">
        <SymbolView
          name={
            item.kind === "subagent" ? "person.2" : item.kind === "monitor" ? "clock" : "terminal"
          }
          size={15}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <View className="min-w-0 flex-1">
          <Text className="font-t3-medium text-sm text-foreground">{item.label}</Text>
          <Text className="text-xs text-foreground-muted">{m(KIND_LABELS[item.kind])}</Text>
        </View>
        {openTarget === null ? null : (
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
        )}
      </View>
      {showCommand ? (
        <View className="rounded-lg border border-border bg-surface-subtle/60 p-3">
          <ScrollView nestedScrollEnabled className="max-h-56">
            <Text selectable className="font-mono text-2xs leading-normal text-foreground">
              {trimmedCommand}
            </Text>
          </ScrollView>
        </View>
      ) : null}
      {itemId !== undefined && streamsOutput ? (
        <ThreadCommandOutput
          environmentId={props.environmentId}
          threadId={sourceThreadId}
          itemId={itemId}
          themeAppearance={themeAppearance}
        />
      ) : null}
    </View>
  );
  return openTarget === null ? (
    <View accessible>{row}</View>
  ) : (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={gt`Open subagent ${{ label: item.label }}`}
      onPress={() => props.onOpen(openTarget, item.label)}
      className="active:opacity-70"
    >
      {row}
    </Pressable>
  );
}
