import {
  type PluginClientContext,
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Loading,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { registerStagedRewindPill } from "./rewind-staged-pill";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  MAX_CHECKPOINTS_MAX,
  MAX_CHECKPOINTS_MIN,
  MAX_TOTAL_SIZE_MB_MAX,
  MAX_TOTAL_SIZE_MB_MIN,
  type ParseIntResult,
  RETENTION_DAYS_MAX,
  RETENTION_DAYS_MIN,
  type RewindSettings,
  formatBytes,
  parseStrictInt,
  rewindPruneStorageRpc,
  rewindSettings,
  rewindStorageStatsRpc,
} from "../shared/rewind";

function formatValidationError(result: ParseIntResult, min: number, max: number): string | null {
  if (result.ok) return null;
  if (result.reason === "required") return "Value is required.";
  if (result.reason === "integer") return "Enter a whole number.";
  return `Must be between ${min} and ${max}.`;
}

function ReadyRewindSettingsForm({
  theme,
  layout,
  host,
  values,
  revision,
  saving,
  saveError,
  save,
  reload,
}: PluginSurfaceProps & {
  values: RewindSettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save(values: RewindSettings, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const getStorageStats = useRpc(rewindStorageStatsRpc);
  const pruneStorage = useRpc(rewindPruneStorageRpc);

  const maxPerSessionRef = useRef<SettingsInputHandle>(null);
  const maxSizeMbRef = useRef<SettingsInputHandle>(null);
  const retentionDaysRef = useRef<SettingsInputHandle>(null);

  const [maxPerSessionDraft, setMaxPerSessionDraft] = useState(() =>
    String(values.maxCheckpointsPerSession),
  );
  const [maxSizeMbDraft, setMaxSizeMbDraft] = useState(() => String(values.maxTotalSizeMb));
  const [retentionDaysDraft, setRetentionDaysDraft] = useState(() => String(values.retentionDays));
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  useEffect(() => {
    const nextMaxPer = String(values.maxCheckpointsPerSession);
    const nextMaxMb = String(values.maxTotalSizeMb);
    const nextDays = String(values.retentionDays);
    setMaxPerSessionDraft(nextMaxPer);
    setMaxSizeMbDraft(nextMaxMb);
    setRetentionDaysDraft(nextDays);
    maxPerSessionRef.current?.replaceText(nextMaxPer);
    maxSizeMbRef.current?.replaceText(nextMaxMb);
    retentionDaysRef.current?.replaceText(nextDays);
  }, [values.maxCheckpointsPerSession, values.maxTotalSizeMb, values.retentionDays, revision]);

  const statsQueryKey = useMemo(
    () => ["better-paseo-antigravity", "rewind-stats", host.id] as const,
    [host.id],
  );
  const statsQuery = useQuery({
    queryKey: statsQueryKey,
    queryFn: () => getStorageStats({}),
  });

  const pruneMutation = useMutation({
    mutationFn: (mode: "expired" | "all") => pruneStorage({ mode }),
    onSuccess: async (res, mode) => {
      setConfirmClearAll(false);
      await queryClient.invalidateQueries({ queryKey: statsQueryKey });
      toast.show(
        mode === "all"
          ? `Cleared ${res.removedCheckpoints} checkpoints and ${res.removedBackups} backups (${formatBytes(res.freedBytes)}).`
          : `Pruned ${res.removedCheckpoints} checkpoints and ${res.removedBackups} backups (${formatBytes(res.freedBytes)}).`,
        { variant: "success" },
      );
    },
    onError: (error: Error) => {
      toast.error(`Prune failed: ${error.message}`);
    },
  });

  const maxPerParsed = useMemo(
    () => parseStrictInt(maxPerSessionDraft, MAX_CHECKPOINTS_MIN, MAX_CHECKPOINTS_MAX),
    [maxPerSessionDraft],
  );
  const maxMbParsed = useMemo(
    () => parseStrictInt(maxSizeMbDraft, MAX_TOTAL_SIZE_MB_MIN, MAX_TOTAL_SIZE_MB_MAX),
    [maxSizeMbDraft],
  );
  const daysParsed = useMemo(
    () => parseStrictInt(retentionDaysDraft, RETENTION_DAYS_MIN, RETENTION_DAYS_MAX),
    [retentionDaysDraft],
  );

  const maxPerError = formatValidationError(
    maxPerParsed,
    MAX_CHECKPOINTS_MIN,
    MAX_CHECKPOINTS_MAX,
  );
  const maxMbError = formatValidationError(
    maxMbParsed,
    MAX_TOTAL_SIZE_MB_MIN,
    MAX_TOTAL_SIZE_MB_MAX,
  );
  const daysError = formatValidationError(daysParsed, RETENTION_DAYS_MIN, RETENTION_DAYS_MAX);
  const numericValid = maxPerParsed.ok && maxMbParsed.ok && daysParsed.ok;
  const numericDirty =
    maxPerSessionDraft.trim() !== String(values.maxCheckpointsPerSession) ||
    maxSizeMbDraft.trim() !== String(values.maxTotalSizeMb) ||
    retentionDaysDraft.trim() !== String(values.retentionDays);

  const saveToggle = async (patch: Partial<RewindSettings>) => {
    const ok = await save({ ...values, ...patch }, revision);
    if (ok) {
      toast.show("Rewind settings saved.", { variant: "success" });
    }
  };

  const handleSaveNumeric = async () => {
    if (!maxPerParsed.ok || !maxMbParsed.ok || !daysParsed.ok) return;
    const ok = await save(
      {
        ...values,
        maxCheckpointsPerSession: maxPerParsed.value,
        maxTotalSizeMb: maxMbParsed.value,
        retentionDays: daysParsed.value,
      },
      revision,
    );
    if (ok) {
      toast.show("Retention limits saved.", { variant: "success" });
    }
  };

  const statsSummary = statsQuery.data
    ? `${statsQuery.data.sessionCount} sessions · ${statsQuery.data.checkpointCount} turns · ${statsQuery.data.backupCount} backups`
    : statsQuery.isPending
      ? "Loading snapshot stats…"
      : "Unavailable";

  const diskSummary = statsQuery.data
    ? `${formatBytes(statsQuery.data.diskBytes)} on disk (${statsQuery.data.chunkCount} chunks · ${formatBytes(statsQuery.data.logicalBytes)} logical · ${statsQuery.data.dedupRatio.toFixed(1)}× dedup)`
    : statsQuery.isPending
      ? "Calculating…"
      : "Unavailable";

  return (
    <View style={{ gap: layout.compact ? 12 : 16 }}>
      <SettingsSection title="Per-message Rewind">
        <SettingsCard>
          <SettingsSwitch
            label="Enable native message rewind"
            hint="Capture deduplicated 32 KB page snapshots before each turn and enable Paseo's per-message Revert button."
            value={values.enabled}
            disabled={saving}
            onValueChange={(enabled) => void saveToggle({ enabled })}
          />
          <SettingsSwitch
            label="Capture git file tree checkpoints"
            hint="Also capture working tree objects (opt-in) to enable Rewind files and Rewind conversation and files."
            value={values.captureGitCheckpoints}
            disabled={saving || !values.enabled}
            onValueChange={(captureGitCheckpoints) => void saveToggle({ captureGitCheckpoints })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Retention limits">
        <SettingsCard>
          <SettingsInput
            ref={maxPerSessionRef}
            label="Max checkpoints per session"
            hint={`Allowed: ${MAX_CHECKPOINTS_MIN}–${MAX_CHECKPOINTS_MAX} (default 25).`}
            initialValue={maxPerSessionDraft}
            error={maxPerError}
            disabled={saving}
            onChangeText={setMaxPerSessionDraft}
          />
          <SettingsInput
            ref={maxSizeMbRef}
            label="Max compressed chunk storage (MB)"
            hint={`Allowed: ${MAX_TOTAL_SIZE_MB_MIN}–${MAX_TOTAL_SIZE_MB_MAX} MB on disk (default 500).`}
            initialValue={maxSizeMbDraft}
            error={maxMbError}
            disabled={saving}
            onChangeText={setMaxSizeMbDraft}
          />
          <SettingsInput
            ref={retentionDaysRef}
            label="Retention days"
            hint={`Expire snapshots older than N days (${RETENTION_DAYS_MIN}–${RETENTION_DAYS_MAX}, default 14).`}
            initialValue={retentionDaysDraft}
            error={daysError}
            disabled={saving}
            onChangeText={setRetentionDaysDraft}
          />
          <SettingsAction
            label="Apply retention limits"
            hint={numericDirty ? "Unsaved numeric changes." : "All numeric limits are saved."}
            actionLabel={saving ? "Saving…" : "Save limits"}
            disabled={saving || !numericValid || !numericDirty}
            onPress={() => void handleSaveNumeric()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Storage">
        <SettingsCard>
          <SettingsRow label="Tracked snapshots" hint={statsSummary} />
          <SettingsRow label="Chunk store usage" hint={diskSummary} />
          <SettingsAction
            label="Prune expired snapshots"
            hint="Apply age, per-session, and compressed disk size caps now."
            actionLabel={pruneMutation.isPending ? "Pruning…" : "Prune expired"}
            disabled={pruneMutation.isPending}
            onPress={() => pruneMutation.mutate("expired")}
          />
          <SettingsAction
            label="Clear all snapshots"
            hint="Remove all saved Antigravity Rewind chunks and session indexes on this host."
            actionLabel="Clear all"
            disabled={pruneMutation.isPending}
            onPress={() => setConfirmClearAll(true)}
          />
        </SettingsCard>
      </SettingsSection>

      {saveError ? (
        <SettingsSection title="Save error">
          <SettingsCard>
            <SettingsAction
              label="Failed to save settings"
              hint={saveError}
              actionLabel="Reload"
              disabled={saving}
              onPress={() => void reload()}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        Changes to rewind capture and git checkpoints take effect when a session opens or reloads.
      </Text>

      {confirmClearAll ? (
        <Modal
          title="Clear all rewind snapshots?"
          open={confirmClearAll}
          onOpenChange={(open) => {
            if (!pruneMutation.isPending) setConfirmClearAll(open);
          }}
        >
          <Modal.Content>
            <View style={{ gap: 14 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>
                This permanently deletes all saved Antigravity Rewind chunks on this host ({diskSummary}). Live Antigravity conversations are not modified.
              </Text>
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={pruneMutation.isPending}
                  onPress={() => setConfirmClearAll(false)}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 9,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={pruneMutation.isPending}
                  onPress={() => pruneMutation.mutate("all")}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 9,
                    borderRadius: 8,
                    backgroundColor: theme.colors.statusDanger,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
                    {pruneMutation.isPending ? "Clearing…" : "Clear all"}
                  </Text>
                </Pressable>
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

export function RewindSettingsScreen(props: PluginSurfaceProps) {
  const settings = useSettings(rewindSettings);
  const toast = useToast();

  if (settings.status === "loading") {
    return (
      <SettingsSection title="Rewind">
        <Loading />
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title="Rewind">
        <SettingsCard>
          <SettingsAction
            label="Could not load settings"
            hint={settings.error}
            actionLabel="Reload"
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Rewind">
        <SettingsCard>
          <SettingsAction
            label="Settings file is invalid"
            hint={settings.error}
            actionLabel="Reset defaults"
            disabled={settings.saving}
            onPress={async () => {
              const ok = await settings.reset();
              if (ok) toast.show("Settings reset to defaults.", { variant: "success" });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <ReadyRewindSettingsForm
      {...props}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={settings.save}
      reload={settings.reload}
    />
  );
}

export function registerRewindClient(client: PluginClientContext) {
  const removeSettingsScreen = client.addSettingsScreen({
    id: "native-rewind",
    title: "Rewind",
    icon: "RotateCcw",
    Component: RewindSettingsScreen,
  });
  const removeStagedPill = registerStagedRewindPill(client);

  return () => {
    removeStagedPill();
    removeSettingsScreen();
  };
}
