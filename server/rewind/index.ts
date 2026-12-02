import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import {
  rewindCancelStagedRpc,
  rewindPruneStorageRpc,
  rewindSettings,
  rewindStagedStateSubscription,
  rewindStorageStatsRpc,
} from "../../shared/rewind";
import { PageRewindStore, type PageRewindStoreOptions } from "./page-store";
import { wrapProviderWithRewind } from "./provider-wrapper";
import { createRewindSettingsStore } from "./settings-store";
import { StagedRewindRegistry } from "./staged-state";

export interface RewindModule {
  wrapProvider(inner: ProviderRegistration): ProviderRegistration;
  dispose(): void;
}

export function registerRewind(
  server: PluginServerContext,
  options: PageRewindStoreOptions = {},
): RewindModule {
  const settingsHandle = server.registerSettings(rewindSettings);
  const settingsStore = createRewindSettingsStore(settingsHandle);
  const stagedRewinds = new StagedRewindRegistry();
  const store = new PageRewindStore({
    ...options,
    getProtectedCheckpointIds: () => {
      const merged = stagedRewinds.protectedCheckpointIds();
      if (options.getProtectedCheckpointIds) {
        for (const id of options.getProtectedCheckpointIds()) {
          merged.add(id);
        }
      }
      return merged;
    },
  });

  const clearStagedRewinds = () => {
    for (const entry of stagedRewinds.clearAll()) {
      store.releasePinnedManifest(entry.pinId);
    }
  };

  server.handle(rewindStorageStatsRpc, async () => {
    return store.getStorageStats();
  });

  server.handle(rewindPruneStorageRpc, async ({ mode }) => {
    if (mode === "all") {
      clearStagedRewinds();
    }
    const currentSettings = await settingsStore.ready();
    return store.pruneStorage(mode, currentSettings);
  });

  // Must stay synchronous (returning void); an async handler would close the subscription when its Promise resolves.
  server.handle(rewindStagedStateSubscription, (_input, context) => {
    if (context.signal.aborted) return;

    void context.push({ items: stagedRewinds.listPublicItems() }).catch(() => undefined);
    const unsub = stagedRewinds.subscribe((items) => {
      void context.push({ items }).catch(() => undefined);
    });
    context.signal.addEventListener("abort", unsub, { once: true });
  });

  server.handle(rewindCancelStagedRpc, async ({ agentId, conversationId }) => {
    const target = conversationId
      ? stagedRewinds.get(conversationId)
      : agentId
        ? stagedRewinds.getByAgentId(agentId)
        : undefined;
    if (!target) {
      return { canceled: false, rewoundText: null };
    }
    const deleted = stagedRewinds.delete(target.conversationId);
    if (!deleted) {
      return { canceled: false, rewoundText: null };
    }
    store.releasePinnedManifest(deleted.pinId);
    return { canceled: true, rewoundText: deleted.rewoundText };
  });

  return {
    wrapProvider(inner) {
      return wrapProviderWithRewind(inner, { store, settingsStore, stagedRewinds });
    },
    dispose() {
      clearStagedRewinds();
      settingsStore.dispose();
    },
  };
}
