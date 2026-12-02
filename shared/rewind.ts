import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const REWIND_DEFAULTS = {
  enabled: true,
  captureGitCheckpoints: false,
  maxCheckpointsPerSession: 25,
  maxTotalSizeMb: 500,
  retentionDays: 14,
} as const;

export const MAX_CHECKPOINTS_MIN = 1;
export const MAX_CHECKPOINTS_MAX = 200;
export const MAX_TOTAL_SIZE_MB_MIN = 50;
export const MAX_TOTAL_SIZE_MB_MAX = 10000;
export const RETENTION_DAYS_MIN = 1;
export const RETENTION_DAYS_MAX = 365;

export const rewindSettingsSchema = z.object({
  enabled: z.boolean().default(REWIND_DEFAULTS.enabled),
  captureGitCheckpoints: z.boolean().default(REWIND_DEFAULTS.captureGitCheckpoints),
  maxCheckpointsPerSession: z
    .number()
    .int()
    .min(MAX_CHECKPOINTS_MIN)
    .max(MAX_CHECKPOINTS_MAX)
    .default(REWIND_DEFAULTS.maxCheckpointsPerSession),
  maxTotalSizeMb: z
    .number()
    .int()
    .min(MAX_TOTAL_SIZE_MB_MIN)
    .max(MAX_TOTAL_SIZE_MB_MAX)
    .default(REWIND_DEFAULTS.maxTotalSizeMb),
  retentionDays: z
    .number()
    .int()
    .min(RETENTION_DAYS_MIN)
    .max(RETENTION_DAYS_MAX)
    .default(REWIND_DEFAULTS.retentionDays),
});

export type RewindSettings = z.output<typeof rewindSettingsSchema>;

export const rewindSettings = defineSettings({
  id: "native-rewind",
  scope: "host",
  version: 1,
  schema: rewindSettingsSchema,
});

export const RewindRevertTokenSchema = z.object({
  kind: z.literal("antigravity-rewind"),
  conversationId: z.string().min(1),
  checkpointId: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
});

export const RewindMissingTokenSchema = z.object({
  kind: z.literal("antigravity-rewind-missing"),
  turnIndex: z.number().int().nonnegative(),
});

export const RewindTokenSchema = z.discriminatedUnion("kind", [
  RewindRevertTokenSchema,
  RewindMissingTokenSchema,
]);

export type RewindRevertToken = z.output<typeof RewindRevertTokenSchema>;
export type RewindMissingToken = z.output<typeof RewindMissingTokenSchema>;
export type RewindToken = z.output<typeof RewindTokenSchema>;

export const rewindStorageStatsRpc = defineRpc({
  name: "rewind.storage-stats",
  input: z.object({}),
  output: z.object({
    sessionCount: z.number().int().nonnegative(),
    checkpointCount: z.number().int().nonnegative(),
    backupCount: z.number().int().nonnegative(),
    chunkCount: z.number().int().nonnegative(),
    diskBytes: z.number().int().nonnegative(),
    logicalBytes: z.number().int().nonnegative(),
    dedupRatio: z.number().nonnegative(),
  }),
});

export const rewindPruneStorageRpc = defineRpc({
  name: "rewind.prune-storage",
  input: z.object({
    mode: z.enum(["expired", "all"]),
  }),
  output: z.object({
    removedCheckpoints: z.number().int().nonnegative(),
    removedBackups: z.number().int().nonnegative(),
    removedChunks: z.number().int().nonnegative(),
    freedBytes: z.number().int().nonnegative(),
  }),
});

export const StagedRewindItemSchema = z.object({
  agentId: z.string().min(1),
  workspaceId: z.string().min(1).nullable(),
  conversationId: z.string().min(1),
  checkpointId: z.string().min(1),
  targetTurnIndex: z.number().int().nonnegative(),
  rewoundText: z.string().nullable(),
  stagedAt: z.string(),
});

export type StagedRewindItem = z.output<typeof StagedRewindItemSchema>;

export const rewindStagedStateSubscription = defineSubscription({
  name: "rewind.staged-state",
  input: z.object({}),
  event: z.object({
    items: z.array(StagedRewindItemSchema),
  }),
});

export const rewindCancelStagedRpc = defineRpc({
  name: "rewind.cancel-staged",
  input: z.object({
    agentId: z.string().min(1).optional(),
    conversationId: z.string().min(1).optional(),
  }),
  output: z.object({
    canceled: z.boolean(),
    rewoundText: z.string().nullable(),
  }),
});

export function shouldClearComposerOnCancel(
  currentPrompt: string,
  rewoundText: string | null,
): boolean {
  return rewoundText !== null && currentPrompt === rewoundText;
}

export type ParseIntResult =
  | { ok: true; value: number }
  | { ok: false; reason: "required" | "integer" | "range" };

export function parseStrictInt(raw: string, min: number, max: number): ParseIntResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "required" };
  if (!/^-?\d+$/.test(trimmed)) return { ok: false, reason: "integer" };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, reason: "range" };
  }
  return { ok: true, value };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
