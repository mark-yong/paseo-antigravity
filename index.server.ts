import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mcpLazyProxySettings, stallRecoverySettings, usageQuotaSettings } from "./shared/settings";
import {
  createMcpProxySettingsStore,
  createRecoverySettingsStore,
  createUsageSettingsStore,
} from "./server/settings-store";
import { provider } from "./server/provider";
import { configuredProviderIds, CUSTOM_PREFIX } from "./server/provider-config";
import { registerRewind } from "./server/rewind/index";
import { Usage } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  const settingsStore = createRecoverySettingsStore(server.registerSettings(stallRecoverySettings));
  const usageSettingsStore = createUsageSettingsStore(server.registerSettings(usageQuotaSettings));
  const mcpProxyStore = createMcpProxySettingsStore(server.registerSettings(mcpLazyProxySettings));
  const rewind = registerRewind(server);
  const usages: Usage[] = [];

  function register(id?: string) {
    const registration = rewind.wrapProvider(
      provider({
        settingsStore,
        mcpProxyStore,
        ...(id && {
          id,
          label: `Better Paseo Antigravity (${id.slice(CUSTOM_PREFIX.length)})`,
          description: "Configured Antigravity CLI wrapper, ACP proxy or profile.",
          requiresConfiguration: true,
        }),
      }),
    );
    server.registerProvider(registration);
    // Paseo strips launch from other providers' usage sources. Isolate the
    // launch cache per owner too, while sharing the host-wide kill switch.
    const usage = new Usage({ settingsStore: usageSettingsStore });
    usages.push(usage);
    server.registerUsageSource(usage.registration(registration));
  }

  register();
  for (const id of configuredProviderIds()) register(id);
  return () => {
    for (const usage of usages) usage.dispose();
    rewind.dispose();
    settingsStore.dispose();
    usageSettingsStore.dispose();
    mcpProxyStore.dispose();
  };
}
