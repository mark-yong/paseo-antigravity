import type { PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "./client/messages";
import { registerRewindClient } from "./client/rewind-settings";
import { PluginSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "stall-recovery",
    title: messages.message("screenTitle"),
    icon: "SlidersHorizontal",
    Component: PluginSettingsScreen,
  });
  const removeRewindSettings = registerRewindClient(client);

  return () => {
    removeRewindSettings();
    removeSettings();
  };
}
