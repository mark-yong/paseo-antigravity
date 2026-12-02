import type {
  PluginButton,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  type StagedRewindItem,
  rewindCancelStagedRpc,
  rewindStagedStateSubscription,
  shouldClearComposerOnCancel,
} from "../shared/rewind";

interface ActivePillEntry {
  registration: PluginButtonRegistration<string>;
  item: StagedRewindItem;
  canceling: boolean;
}

export function registerStagedRewindPill(client: PluginClientContext): () => void {
  const pills = new Map<string, ActivePillEntry>();
  let disposed = false;

  const buildButton = (item: StagedRewindItem, canceling: boolean): PluginButton<string> => {
    const turnLabel = `turn #${item.targetTurnIndex + 1}`;
    return {
      title: `Cancel rewind (${turnLabel})`,
      label: canceling ? "Canceling…" : `Cancel rewind (${turnLabel})`,
      icon: "RotateCcw",
      disabled: canceling,
      behavior: {
        kind: "action",
        onPress: () => {
          void cancelForAgent(item.agentId);
        },
      },
    };
  };

  const cancelForAgent = async (agentId: string): Promise<void> => {
    if (disposed) return;
    const entry = pills.get(agentId);
    if (entry?.canceling) return;

    if (entry) {
      entry.canceling = true;
      entry.registration.update(buildButton(entry.item, true));
    }

    try {
      const res = await client.rpc(rewindCancelStagedRpc, { agentId });
      if (disposed) return;
      if (!res.canceled) {
        const stale = pills.get(agentId);
        if (stale) {
          stale.registration.remove();
          pills.delete(agentId);
        }
        return;
      }

      for (const composer of client.composers({ agentId })) {
        if (shouldClearComposerOnCancel(composer.prompt, res.rewoundText)) {
          composer.setPrompt("");
        }
      }

      await client.paseo.agents.ref(agentId).reload();
    } catch (error) {
      if (!disposed) {
        const current = pills.get(agentId);
        if (current) {
          current.canceling = false;
          current.registration.update(buildButton(current.item, false));
        }
        console.warn("[antigravity-rewind] failed to cancel staged rewind:", error);
      }
    }
  };

  const syncPills = (items: readonly StagedRewindItem[]) => {
    if (disposed) return;

    const nextByAgent = new Map<string, StagedRewindItem>();
    for (const item of items) {
      if (!item.workspaceId) continue;
      nextByAgent.set(item.agentId, item);
    }

    for (const [agentId, entry] of [...pills.entries()]) {
      const next = nextByAgent.get(agentId);
      if (!next || next.workspaceId !== entry.item.workspaceId) {
        entry.registration.remove();
        pills.delete(agentId);
      }
    }

    for (const [agentId, item] of nextByAgent) {
      const workspaceId = item.workspaceId;
      if (!workspaceId) continue;
      const existing = pills.get(agentId);
      if (!existing) {
        const registration = client.addComposerPill({
          id: `staged-rewind-${agentId}`,
          workspaceId,
          agentId,
          button: buildButton(item, false),
        });
        pills.set(agentId, { registration, item, canceling: false });
      } else {
        const turnChanged =
          existing.item.targetTurnIndex !== item.targetTurnIndex ||
          existing.item.checkpointId !== item.checkpointId;
        existing.item = item;
        if (turnChanged && !existing.canceling) {
          existing.registration.update(buildButton(item, false));
        }
      }
    }
  };

  const sub = client.subscribe(
    rewindStagedStateSubscription,
    {},
    (event) => {
      syncPills(event.items);
    },
  );

  const removeSlashCommand = client.addSlashCommand({
    name: "cancel-rewind",
    description: "Cancel a staged Antigravity conversation rewind",
    argumentHint: "",
    context: "agent",
    onSubmit: ({ agent }) => cancelForAgent(agent.id),
  });

  return () => {
    disposed = true;
    sub();
    removeSlashCommand();
    for (const entry of pills.values()) {
      entry.registration.remove();
    }
    pills.clear();
  };
}
