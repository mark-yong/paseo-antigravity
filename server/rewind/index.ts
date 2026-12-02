import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import {
  rewindPruneStorageRpc,
  rewindSettings,
  rewindStorageStatsRpc,
} from "../../shared/rewind";
import { PageRewindStore, type PageRewindStoreOptions } from "./page-store";
import { wrapProviderWithRewind } from "./provider-wrapper";
import { createRewindSettingsStore } from "./settings-store";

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
  const store = new PageRewindStore(options);

  server.handle(rewindStorageStatsRpc, async () => {
    return store.getStorageStats();
  });

  server.handle(rewindPruneStorageRpc, async ({ mode }) => {
    const currentSettings = await settingsStore.ready();
    return store.pruneStorage(mode, currentSettings);
  });

  return {
    wrapProvider(inner) {
      return wrapProviderWithRewind(inner, { store, settingsStore });
    },
    dispose() {
      settingsStore.dispose();
    },
  };
}
