import type { PluginSettings } from "@getpaseo/plugin/server";
import { REWIND_DEFAULTS, type RewindSettings, type rewindSettingsSchema } from "../../shared/rewind";

export type RewindSettingsHandle = PluginSettings<typeof rewindSettingsSchema>;

export interface RewindSettingsStore {
  get(): RewindSettings;
  ready(): Promise<RewindSettings>;
  onChange(listener: (values: RewindSettings) => void): () => void;
  dispose(): void;
}

function sameSettings(a: RewindSettings, b: RewindSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.captureGitCheckpoints === b.captureGitCheckpoints &&
    a.maxCheckpointsPerSession === b.maxCheckpointsPerSession &&
    a.maxTotalSizeMb === b.maxTotalSizeMb &&
    a.retentionDays === b.retentionDays
  );
}

export function createRewindSettingsStore(handle: RewindSettingsHandle): RewindSettingsStore {
  let current: RewindSettings = { ...REWIND_DEFAULTS };
  let disposed = false;
  let receivedUpdate = false;
  const listeners = new Set<(values: RewindSettings) => void>();

  const notify = (next: RewindSettings) => {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber failures.
      }
    }
  };

  const apply = (next: RewindSettings) => {
    const copy: RewindSettings = { ...next };
    if (sameSettings(current, copy)) return;
    current = copy;
    notify(current);
  };

  const unsubscribe = handle.subscribe((state) => {
    if (disposed || state.status !== "ready") return;
    receivedUpdate = true;
    apply(state.values);
  });

  const initialRead = Promise.resolve()
    .then(() => handle.read())
    .then((state) => {
      if (!disposed && !receivedUpdate && state.status === "ready") {
        apply(state.values);
      }
      return current;
    })
    .catch(() => current);

  return {
    get() {
      return current;
    },
    ready() {
      return initialRead;
    },
    onChange(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      try {
        void unsubscribe();
      } catch {
        // Ignore teardown errors.
      }
    },
  };
}
