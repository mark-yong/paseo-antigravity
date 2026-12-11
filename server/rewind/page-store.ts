import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { backup } from "node:sqlite";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { z } from "zod";
import type { RewindSettings } from "../../shared/rewind";
import { captureGitTree } from "./git-checkpoint";
import {
  assertSafeId,
  assertValidConversationId,
  assertValidSha256,
  rewindStoreRoot,
  safeJoin,
  siblingPbPathForDb,
} from "./paths";
import {
  assertSafeDbHolders,
  detectSplitBrainForStepCount,
  inspectSplitBrainStorage,
  openReadOnlyDb,
  readSqlitePageSize,
  readSqliteStepCount,
  SplitBrainStorageError,
  unlinkIfExists,
  verifyDbIntegrity,
} from "./sqlite-helpers";

const PageManifestSchema = z.object({
  chunkSize: z.number().int().min(512).max(1_048_576),
  logicalBytes: z.number().int().nonnegative(),
  dbSha256: z.string().regex(/^[0-9a-f]{64}$/),
  pages: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
});

export type PageManifest = z.output<typeof PageManifestSchema>;

const CheckpointRecordSchema = z.object({
  id: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
  promptHash: z.string().regex(/^[0-9a-f]{64}$/),
  promptPreview: z.string(),
  createdAt: z.string(),
  gitTreeOid: z.string().nullable(),
  gitHeadOid: z.string().nullable(),
  manifest: PageManifestSchema,
});

export type CheckpointRecord = z.output<typeof CheckpointRecordSchema>;

const BackupRecordSchema = z.object({
  id: z.string().min(1),
  createdAt: z.string(),
  reason: z.string(),
  gitTreeOid: z.string().nullable(),
  gitHeadOid: z.string().nullable(),
  manifest: PageManifestSchema,
});

export type BackupRecord = z.output<typeof BackupRecordSchema>;

const SessionIndexSchema = z.object({
  version: z.literal(1),
  conversationId: z.string().min(1),
  lastKnownTurnCount: z.number().int().nonnegative(),
  activeCheckpoints: z.array(CheckpointRecordSchema),
  backups: z.array(BackupRecordSchema),
});

export type SessionIndex = z.output<typeof SessionIndexSchema>;

export interface PageRewindStoreOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  procRoot?: string;
  now?: () => number;
  getProtectedCheckpointIds?: () => ReadonlySet<string>;
}

export interface StorageStats {
  sessionCount: number;
  checkpointCount: number;
  backupCount: number;
  chunkCount: number;
  diskBytes: number;
  logicalBytes: number;
  dedupRatio: number;
}

export interface PruneResult {
  removedCheckpoints: number;
  removedBackups: number;
  removedChunks: number;
  freedBytes: number;
}

const MAX_BACKUPS_PER_SESSION = 10;

export function hashPromptText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function previewPromptText(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > 80 ? `${singleLine.slice(0, 77)}...` : singleLine;
}

async function writeFileAtomic(destPath: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${destPath}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(tmpPath, "w", 0o600);
  try {
    await handle.writeFile(data);
    await handle.chmod(0o600);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlinkIfExists(tmpPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await rename(tmpPath, destPath);
}

export class PageRewindStore {
  readonly rootDir: string;
  private readonly chunksDir: string;
  private readonly sessionsDir: string;
  private readonly tmpDir: string;
  private readonly procRoot: string | undefined;
  private readonly now: () => number;
  private readonly getProtectedCheckpointIds: (() => ReadonlySet<string>) | undefined;
  private readonly sessionsCache = new Map<string, SessionIndex>();
  private readonly pinnedManifests = new Map<string, PageManifest>();
  private lockQueue: Promise<void> = Promise.resolve();

  constructor(options: PageRewindStoreOptions = {}) {
    const env = options.env ?? process.env;
    this.rootDir = options.rootDir ?? rewindStoreRoot(env);
    this.chunksDir = join(this.rootDir, "chunks");
    this.sessionsDir = join(this.rootDir, "sessions");
    this.tmpDir = join(this.rootDir, "tmp");
    this.procRoot = options.procRoot;
    this.now = options.now ?? (() => Date.now());
    this.getProtectedCheckpointIds = options.getProtectedCheckpointIds;
  }

  nowMs(): number {
    return this.now();
  }

  withExclusiveLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockQueue.catch(() => undefined).then(fn);
    this.lockQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async waitForIdle(): Promise<void> {
    await this.lockQueue.catch(() => undefined);
  }

  pinManifest(manifest: PageManifest): string {
    const pinId = randomUUID();
    this.pinnedManifests.set(pinId, manifest);
    return pinId;
  }

  releasePinnedManifest(pinId: string): void {
    this.pinnedManifests.delete(pinId);
  }

  private sessionDirPath(conversationId: string): string {
    const safeId = assertValidConversationId(conversationId);
    return safeJoin(this.sessionsDir, safeId);
  }

  private sessionIndexPath(conversationId: string): string {
    return safeJoin(this.sessionDirPath(conversationId), "index.json");
  }

  private chunkPath(hash: string): string {
    const safeHash = assertValidSha256(hash);
    return safeJoin(this.chunksDir, safeHash.slice(0, 2), `${safeHash}.z`);
  }

  loadSessionIndexSync(conversationId: string): SessionIndex {
    const safeId = assertValidConversationId(conversationId);
    const cached = this.sessionsCache.get(safeId);
    if (cached) return cached;

    const idxPath = this.sessionIndexPath(safeId);
    let parsed: SessionIndex | null = null;
    try {
      const raw = readFileSync(idxPath, "utf8");
      const result = SessionIndexSchema.safeParse(JSON.parse(raw));
      if (result.success && result.data.conversationId === safeId) {
        parsed = result.data;
      }
    } catch {
      // Missing or invalid index initializes cleanly below.
    }

    const index: SessionIndex = parsed ?? {
      version: 1,
      conversationId: safeId,
      lastKnownTurnCount: 0,
      activeCheckpoints: [],
      backups: [],
    };
    this.sessionsCache.set(safeId, index);
    return index;
  }

  private async loadAllSessionIndexesUnlocked(): Promise<SessionIndex[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.sessionsDir);
    } catch {
      entries = [];
    }
    const result = new Map<string, SessionIndex>();
    for (const entry of entries) {
      try {
        const safeId = assertValidConversationId(entry);
        result.set(safeId, this.loadSessionIndexSync(safeId));
      } catch {
        // Ignore unexpected directory entries.
      }
    }
    for (const [id, session] of this.sessionsCache) {
      if (!result.has(id)) {
        result.set(id, session);
      }
    }
    return [...result.values()];
  }

  private async writeSessionIndexUnlocked(session: SessionIndex): Promise<void> {
    if (
      session.activeCheckpoints.length === 0 &&
      session.backups.length === 0 &&
      session.lastKnownTurnCount === 0
    ) {
      await rm(this.sessionDirPath(session.conversationId), { recursive: true, force: true }).catch(
        () => undefined,
      );
      return;
    }
    const idxPath = this.sessionIndexPath(session.conversationId);
    await writeFileAtomic(idxPath, JSON.stringify(session, null, 2));
  }

  private async writeChunkIfMissingUnlocked(pageHash: string, pageBuf: Buffer): Promise<void> {
    const destPath = this.chunkPath(pageHash);
    if (existsSync(destPath)) return;
    const compressed = deflateRawSync(pageBuf, { level: 6 });
    try {
      await writeFileAtomic(destPath, compressed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }

  private async captureDbSnapshotUnlocked(
    liveDbPath: string,
    options: { rejectSplitBrain?: boolean } = {},
  ): Promise<PageManifest> {
    if (!existsSync(liveDbPath)) {
      throw new Error("Antigravity conversation database does not exist on disk");
    }
    await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.chunksDir, { recursive: true, mode: 0o700 });

    const tmpSnap = join(this.tmpDir, `snap-${process.pid}-${randomUUID()}.db`);
    let db: ReturnType<typeof openReadOnlyDb> | null = null;
    try {
      db = openReadOnlyDb(liveDbPath);
      await backup(db, tmpSnap);
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures.
      }
    }

    try {
      await verifyDbIntegrity(tmpSnap, "quick");
      if (options.rejectSplitBrain) {
        const stepCount = readSqliteStepCount(tmpSnap);
        const splitBrain = detectSplitBrainForStepCount(
          liveDbPath,
          siblingPbPathForDb(liveDbPath),
          stepCount,
        );
        if (splitBrain) {
          throw new SplitBrainStorageError(splitBrain);
        }
      }
      const handle = await open(tmpSnap, "r");
      try {
        const header = Buffer.alloc(18);
        const headerRead = await handle.read(header, 0, 18, 0);
        if (headerRead.bytesRead === 0) {
          throw new Error("Captured SQLite snapshot is empty");
        }
        const chunkSize = readSqlitePageSize(header.subarray(0, headerRead.bytesRead));
        const fullFileHash = createHash("sha256");
        const pages: string[] = [];
        let logicalBytes = 0;
        let position = 0;
        const buffer = Buffer.allocUnsafe(chunkSize);

        while (true) {
          const { bytesRead } = await handle.read(buffer, 0, chunkSize, position);
          if (bytesRead === 0) break;
          const slice = bytesRead === chunkSize ? buffer : buffer.subarray(0, bytesRead);
          fullFileHash.update(slice);
          logicalBytes += bytesRead;
          position += bytesRead;

          const pageHash = createHash("sha256").update(slice).digest("hex");
          pages.push(pageHash);
          await this.writeChunkIfMissingUnlocked(pageHash, slice);
        }

        if (logicalBytes === 0) {
          throw new Error("Captured SQLite snapshot has zero bytes");
        }

        return {
          chunkSize,
          logicalBytes,
          dbSha256: fullFileHash.digest("hex"),
          pages,
        };
      } finally {
        await handle.close();
      }
    } finally {
      await unlinkIfExists(tmpSnap).catch(() => undefined);
      await unlinkIfExists(`${tmpSnap}-wal`).catch(() => undefined);
      await unlinkIfExists(`${tmpSnap}-shm`).catch(() => undefined);
    }
  }

  async capturePreTurnSnapshot(liveDbPath: string): Promise<{ pinId: string; manifest: PageManifest }> {
    return this.withExclusiveLock(async () => {
      const manifest = await this.captureDbSnapshotUnlocked(liveDbPath, {
        rejectSplitBrain: true,
      });
      const pinId = randomUUID();
      this.pinnedManifests.set(pinId, manifest);
      return { pinId, manifest };
    });
  }

  bindActiveCheckpointSync(
    conversationId: string,
    input: {
      turnIndex: number;
      promptText: string;
      createdAt: string;
      gitTreeOid: string | null;
      gitHeadOid: string | null;
      manifest: PageManifest;
    },
    pinId: string,
    settings: RewindSettings,
  ): CheckpointRecord {
    const session = this.loadSessionIndexSync(conversationId);
    const record: CheckpointRecord = {
      id: randomUUID(),
      turnIndex: input.turnIndex,
      promptHash: hashPromptText(input.promptText),
      promptPreview: previewPromptText(input.promptText),
      createdAt: input.createdAt,
      gitTreeOid: input.gitTreeOid,
      gitHeadOid: input.gitHeadOid,
      manifest: input.manifest,
    };

    session.activeCheckpoints = session.activeCheckpoints.filter(
      (cp) => cp.turnIndex < input.turnIndex,
    );
    session.activeCheckpoints.push(record);
    session.activeCheckpoints.sort((a, b) => a.turnIndex - b.turnIndex);
    session.lastKnownTurnCount = Math.max(session.lastKnownTurnCount, input.turnIndex + 1);

    // Keep manifest pinned until async persistence & retention write complete.
    void this.withExclusiveLock(async () => {
      try {
        await this.writeSessionIndexUnlocked(session);
        await this.enforceRetentionUnlocked(settings, new Set([record.id]));
      } finally {
        this.pinnedManifests.delete(pinId);
      }
    }).catch((error) => {
      console.error("[antigravity-rewind] failed to persist checkpoint:", error);
    });

    return record;
  }

  updateLastKnownTurnCount(
    conversationId: string,
    turnCount: number,
    settings?: RewindSettings,
  ): void {
    const session = this.loadSessionIndexSync(conversationId);
    if (session.lastKnownTurnCount === turnCount) return;
    session.lastKnownTurnCount = turnCount;
    if (
      session.activeCheckpoints.length === 0 &&
      session.backups.length === 0 &&
      turnCount === 0
    ) {
      return;
    }
    void this.withExclusiveLock(async () => {
      await this.writeSessionIndexUnlocked(session);
      if (settings) {
        await this.enforceRetentionUnlocked(settings, new Set());
      }
    }).catch((error) => {
      console.error("[antigravity-rewind] failed to persist turn count:", error);
    });
  }

  findActiveCheckpoint(
    conversationId: string,
    turnIndex: number,
    _text?: string,
  ): CheckpointRecord | null {
    const session = this.loadSessionIndexSync(conversationId);
    return session.activeCheckpoints.find((cp) => cp.turnIndex === turnIndex) ?? null;
  }

  findCheckpointById(conversationId: string, checkpointId: string): CheckpointRecord | null {
    assertSafeId(checkpointId, "checkpointId");
    const session = this.loadSessionIndexSync(conversationId);
    return session.activeCheckpoints.find((cp) => cp.id === checkpointId) ?? null;
  }

  private async stageAndVerifyRestoreUnlocked(
    manifest: PageManifest,
    liveDbPath: string,
  ): Promise<string> {
    const targetDir = dirname(liveDbPath);
    if (!existsSync(targetDir)) {
      throw new Error("Antigravity conversations directory does not exist");
    }

    const stagingPath = safeJoin(
      targetDir,
      `.${basename(liveDbPath)}.rewind-stage-${process.pid}-${randomUUID()}`,
    );
    const fullHash = createHash("sha256");
    let writtenBytes = 0;

    const out = await open(stagingPath, "w", 0o600);
    try {
      for (let i = 0; i < manifest.pages.length; i += 1) {
        const expectedHash = manifest.pages[i]!;
        const cPath = this.chunkPath(expectedHash);
        let compressed: Buffer;
        try {
          const handle = await open(cPath, "r");
          try {
            compressed = await handle.readFile();
          } finally {
            await handle.close();
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(`Missing snapshot chunk ${expectedHash.slice(0, 12)}`);
          }
          throw error;
        }

        let pageBuf: Buffer;
        try {
          pageBuf = inflateRawSync(compressed);
        } catch {
          throw new Error(`Corrupt compressed chunk ${expectedHash.slice(0, 12)}`);
        }

        const actualPageHash = createHash("sha256").update(pageBuf).digest("hex");
        if (actualPageHash !== expectedHash) {
          throw new Error(
            `Chunk hash mismatch at page ${i}: expected ${expectedHash.slice(0, 12)}, got ${actualPageHash.slice(0, 12)}`,
          );
        }

        fullHash.update(pageBuf);
        writtenBytes += pageBuf.length;
        await out.writeFile(pageBuf);
      }

      if (writtenBytes !== manifest.logicalBytes) {
        throw new Error(
          `Reassembled database size mismatch: expected ${manifest.logicalBytes}, got ${writtenBytes}`,
        );
      }
      const actualDbHash = fullHash.digest("hex");
      if (actualDbHash !== manifest.dbSha256) {
        throw new Error(
          `Reassembled database checksum mismatch: expected ${manifest.dbSha256.slice(0, 12)}, got ${actualDbHash.slice(0, 12)}`,
        );
      }

      await out.chmod(0o600);
      await out.sync();
      await out.close();

      await verifyDbIntegrity(stagingPath, "full");
      return stagingPath;
    } catch (error) {
      await out.close().catch(() => undefined);
      await unlinkIfExists(stagingPath).catch(() => undefined);
      await unlinkIfExists(`${stagingPath}-wal`).catch(() => undefined);
      await unlinkIfExists(`${stagingPath}-shm`).catch(() => undefined);
      throw error;
    }
  }

  async commitConversationRestore(input: {
    conversationId: string;
    checkpointId: string;
    liveDbPath: string;
    cwd: string;
    captureBackupGit?: boolean;
    settings: RewindSettings;
    beforeAtomicSwap?: () => Promise<void>;
  }): Promise<{ restored: CheckpointRecord; backupId: string }> {
    const safeConvId = assertValidConversationId(input.conversationId);
    assertSafeId(input.checkpointId, "checkpointId");

    return this.withExclusiveLock(async () => {
      const session = this.loadSessionIndexSync(safeConvId);
      const target = session.activeCheckpoints.find((cp) => cp.id === input.checkpointId);
      if (!target) {
        throw new Error("Checkpoint not found for this Antigravity session");
      }

      await assertSafeDbHolders(input.liveDbPath, this.procRoot);

      const stagingPath = await this.stageAndVerifyRestoreUnlocked(target.manifest, input.liveDbPath);
      try {
        const pbPath = siblingPbPathForDb(input.liveDbPath);
        const stagedSplitBrain = detectSplitBrainForStepCount(
          input.liveDbPath,
          pbPath,
          readSqliteStepCount(stagingPath),
        );
        if (stagedSplitBrain) {
          throw new SplitBrainStorageError(stagedSplitBrain);
        }
        const liveSplitBrain = await inspectSplitBrainStorage(input.liveDbPath, pbPath);
        if (liveSplitBrain) {
          throw new SplitBrainStorageError(liveSplitBrain);
        }

        // Capture pre-revert safety backup before mutating disk files or DB.
        const backupManifest = await this.captureDbSnapshotUnlocked(input.liveDbPath);
        const backupGit =
          input.captureBackupGit && input.cwd ? await captureGitTree(input.cwd) : null;
        const backupRecord: BackupRecord = {
          id: randomUUID(),
          createdAt: new Date(this.now()).toISOString(),
          reason: `Before revert to turn #${target.turnIndex + 1}`,
          gitTreeOid: backupGit?.gitTreeOid ?? null,
          gitHeadOid: backupGit?.gitHeadOid ?? null,
          manifest: backupManifest,
        };

        if (input.beforeAtomicSwap) {
          await input.beforeAtomicSwap();
        }

        await assertSafeDbHolders(input.liveDbPath, this.procRoot);
        await unlinkIfExists(`${input.liveDbPath}-wal`);
        await unlinkIfExists(`${input.liveDbPath}-shm`);
        await rename(stagingPath, input.liveDbPath);

        session.backups.push(backupRecord);
        session.activeCheckpoints = session.activeCheckpoints.filter(
          (cp) => cp.turnIndex < target.turnIndex,
        );
        session.lastKnownTurnCount = target.turnIndex;

        await this.writeSessionIndexUnlocked(session);
        await this.enforceRetentionUnlocked(input.settings, new Set([backupRecord.id]));

        return { restored: target, backupId: backupRecord.id };
      } catch (error) {
        await unlinkIfExists(stagingPath).catch(() => undefined);
        await unlinkIfExists(`${stagingPath}-wal`).catch(() => undefined);
        await unlinkIfExists(`${stagingPath}-shm`).catch(() => undefined);
        throw error;
      }
    });
  }

  private async scanChunkDiskSizesUnlocked(): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    let buckets: string[] = [];
    try {
      buckets = await readdir(this.chunksDir);
    } catch {
      return sizes;
    }
    for (const bucket of buckets) {
      if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
      const bucketDir = safeJoin(this.chunksDir, bucket);
      let files: string[] = [];
      try {
        files = await readdir(bucketDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".z")) continue;
        const hash = file.slice(0, -2);
        if (!/^[0-9a-f]{64}$/.test(hash)) continue;
        try {
          const info = await stat(safeJoin(bucketDir, file));
          sizes.set(hash, info.size);
        } catch {
          // Concurrent removal ignored.
        }
      }
    }
    return sizes;
  }

  private collectReferencedHashesUnlocked(sessions: readonly SessionIndex[]): Map<string, number> {
    const refCounts = new Map<string, number>();
    const addManifest = (manifest: PageManifest) => {
      for (const hash of manifest.pages) {
        refCounts.set(hash, (refCounts.get(hash) ?? 0) + 1);
      }
    };
    for (const session of sessions) {
      for (const cp of session.activeCheckpoints) addManifest(cp.manifest);
      for (const bkp of session.backups) addManifest(bkp.manifest);
    }
    for (const manifest of this.pinnedManifests.values()) {
      addManifest(manifest);
    }
    return refCounts;
  }

  private async gcUnreferencedChunksUnlocked(
    sessions?: readonly SessionIndex[],
  ): Promise<{
    removedChunks: number;
    freedBytes: number;
    keptChunkCount: number;
    keptDiskBytes: number;
  }> {
    const allSessions = sessions ?? (await this.loadAllSessionIndexesUnlocked());
    const refCounts = this.collectReferencedHashesUnlocked(allSessions);
    let removedChunks = 0;
    let freedBytes = 0;
    let keptChunkCount = 0;
    let keptDiskBytes = 0;

    let buckets: string[] = [];
    try {
      buckets = await readdir(this.chunksDir);
    } catch {
      return { removedChunks: 0, freedBytes: 0, keptChunkCount: 0, keptDiskBytes: 0 };
    }

    for (const bucket of buckets) {
      if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
      const bucketDir = safeJoin(this.chunksDir, bucket);
      let files: string[] = [];
      try {
        files = await readdir(bucketDir);
      } catch {
        continue;
      }
      let remaining = files.length;
      for (const file of files) {
        if (!file.endsWith(".z")) continue;
        const hash = file.slice(0, -2);
        const fullPath = safeJoin(bucketDir, file);
        let size = 0;
        try {
          size = (await stat(fullPath)).size;
        } catch {
          remaining -= 1;
          continue;
        }
        if ((refCounts.get(hash) ?? 0) === 0) {
          await unlinkIfExists(fullPath).catch(() => undefined);
          removedChunks += 1;
          freedBytes += size;
          remaining -= 1;
        } else {
          keptChunkCount += 1;
          keptDiskBytes += size;
        }
      }
      if (remaining <= 0) {
        await rm(bucketDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    return { removedChunks, freedBytes, keptChunkCount, keptDiskBytes };
  }

  private async enforceRetentionUnlocked(
    settings: RewindSettings,
    protectedIds: ReadonlySet<string>,
  ): Promise<PruneResult> {
    const mergedProtected = new Set<string>(protectedIds);
    const extraProtected = this.getProtectedCheckpointIds?.();
    if (extraProtected) {
      for (const id of extraProtected) mergedProtected.add(id);
    }

    const sessions = await this.loadAllSessionIndexesUnlocked();
    const dirtySessions = new Set<SessionIndex>();
    const cutoffMs = this.now() - settings.retentionDays * 86_400_000;
    let removedCheckpoints = 0;
    let removedBackups = 0;

    // 1. Expire entries older than retentionDays (except protected IDs).
    for (const session of sessions) {
      const nextCps: CheckpointRecord[] = [];
      for (const cp of session.activeCheckpoints) {
        const ts = Date.parse(cp.createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs && !mergedProtected.has(cp.id)) {
          removedCheckpoints += 1;
          dirtySessions.add(session);
        } else {
          nextCps.push(cp);
        }
      }
      session.activeCheckpoints = nextCps;

      const nextBackups: BackupRecord[] = [];
      for (const bkp of session.backups) {
        const ts = Date.parse(bkp.createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs && !mergedProtected.has(bkp.id)) {
          removedBackups += 1;
          dirtySessions.add(session);
        } else {
          nextBackups.push(bkp);
        }
      }
      session.backups = nextBackups;
    }

    // 2. Enforce per-session checkpoint count and bounded backup count.
    for (const session of sessions) {
      if (session.activeCheckpoints.length > settings.maxCheckpointsPerSession) {
        session.activeCheckpoints.sort((a, b) => a.turnIndex - b.turnIndex);
        let remaining = session.activeCheckpoints.length;
        const dropIds = new Set<string>();
        for (const cp of session.activeCheckpoints) {
          if (remaining <= settings.maxCheckpointsPerSession) break;
          if (mergedProtected.has(cp.id)) continue;
          dropIds.add(cp.id);
          remaining -= 1;
          removedCheckpoints += 1;
        }
        if (dropIds.size > 0) {
          session.activeCheckpoints = session.activeCheckpoints.filter((cp) => !dropIds.has(cp.id));
          dirtySessions.add(session);
        }
      }

      const maxBackups = Math.min(MAX_BACKUPS_PER_SESSION, Math.max(1, settings.maxCheckpointsPerSession));
      if (session.backups.length > maxBackups) {
        session.backups.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        let remaining = session.backups.length;
        const dropIds = new Set<string>();
        for (const bkp of session.backups) {
          if (remaining <= maxBackups) break;
          if (mergedProtected.has(bkp.id)) continue;
          dropIds.add(bkp.id);
          remaining -= 1;
          removedBackups += 1;
        }
        if (dropIds.size > 0) {
          session.backups = session.backups.filter((bkp) => !dropIds.has(bkp.id));
          dirtySessions.add(session);
        }
      }
    }

    // 3. Enforce global maxTotalSizeMb against actual deduplicated chunk bytes on disk.
    const maxBytes = settings.maxTotalSizeMb * 1024 * 1024;
    const diskSizes = await this.scanChunkDiskSizesUnlocked();
    const refCounts = this.collectReferencedHashesUnlocked(sessions);
    let estimatedDiskBytes = 0;
    for (const [hash, count] of refCounts) {
      if (count > 0) estimatedDiskBytes += diskSizes.get(hash) ?? 0;
    }

    if (estimatedDiskBytes > maxBytes) {
      type Evictable = {
        session: SessionIndex;
        kind: "checkpoint" | "backup";
        id: string;
        createdMs: number;
        turnIndex: number;
        manifest: PageManifest;
      };
      const queue: Evictable[] = [];
      for (const session of sessions) {
        for (const bkp of session.backups) {
          if (mergedProtected.has(bkp.id)) continue;
          const ts = Date.parse(bkp.createdAt);
          queue.push({
            session,
            kind: "backup",
            id: bkp.id,
            createdMs: Number.isFinite(ts) ? ts : 0,
            turnIndex: -1,
            manifest: bkp.manifest,
          });
        }
        for (const cp of session.activeCheckpoints) {
          if (mergedProtected.has(cp.id)) continue;
          const ts = Date.parse(cp.createdAt);
          queue.push({
            session,
            kind: "checkpoint",
            id: cp.id,
            createdMs: Number.isFinite(ts) ? ts : 0,
            turnIndex: cp.turnIndex,
            manifest: cp.manifest,
          });
        }
      }
      queue.sort((a, b) => a.createdMs - b.createdMs || a.turnIndex - b.turnIndex);

      const droppedCpsBySession = new Map<SessionIndex, Set<string>>();
      const droppedBkpsBySession = new Map<SessionIndex, Set<string>>();
      for (const item of queue) {
        if (estimatedDiskBytes <= maxBytes) break;
        for (const hash of item.manifest.pages) {
          const nextCount = (refCounts.get(hash) ?? 0) - 1;
          refCounts.set(hash, nextCount);
          if (nextCount === 0) {
            estimatedDiskBytes -= diskSizes.get(hash) ?? 0;
          }
        }
        const targetMap = item.kind === "checkpoint" ? droppedCpsBySession : droppedBkpsBySession;
        let set = targetMap.get(item.session);
        if (!set) {
          set = new Set();
          targetMap.set(item.session, set);
        }
        set.add(item.id);
        dirtySessions.add(item.session);
        if (item.kind === "checkpoint") removedCheckpoints += 1;
        else removedBackups += 1;
      }

      for (const [session, ids] of droppedCpsBySession) {
        session.activeCheckpoints = session.activeCheckpoints.filter((cp) => !ids.has(cp.id));
      }
      for (const [session, ids] of droppedBkpsBySession) {
        session.backups = session.backups.filter((bkp) => !ids.has(bkp.id));
      }
    }

    for (const session of dirtySessions) {
      await this.writeSessionIndexUnlocked(session);
    }

    const gc = await this.gcUnreferencedChunksUnlocked(sessions);
    return {
      removedCheckpoints,
      removedBackups,
      removedChunks: gc.removedChunks,
      freedBytes: gc.freedBytes,
    };
  }

  async gcUnreferencedChunks(): Promise<{ removedChunks: number; freedBytes: number }> {
    return this.withExclusiveLock(async () => {
      const gc = await this.gcUnreferencedChunksUnlocked();
      return { removedChunks: gc.removedChunks, freedBytes: gc.freedBytes };
    });
  }

  async getStorageStats(): Promise<StorageStats> {
    return this.withExclusiveLock(async () => {
      const sessions = await this.loadAllSessionIndexesUnlocked();
      const nonEmptySessions = sessions.filter(
        (s) => s.activeCheckpoints.length > 0 || s.backups.length > 0,
      );
      let checkpointCount = 0;
      let backupCount = 0;
      let logicalBytes = 0;
      for (const session of nonEmptySessions) {
        checkpointCount += session.activeCheckpoints.length;
        backupCount += session.backups.length;
        for (const cp of session.activeCheckpoints) logicalBytes += cp.manifest.logicalBytes;
        for (const bkp of session.backups) logicalBytes += bkp.manifest.logicalBytes;
      }

      const diskSizes = await this.scanChunkDiskSizesUnlocked();
      let diskBytes = 0;
      for (const size of diskSizes.values()) diskBytes += size;
      const dedupRatio = diskBytes > 0 ? Number((logicalBytes / diskBytes).toFixed(2)) : 1;

      return {
        sessionCount: nonEmptySessions.length,
        checkpointCount,
        backupCount,
        chunkCount: diskSizes.size,
        diskBytes,
        logicalBytes,
        dedupRatio,
      };
    });
  }

  async pruneStorage(mode: "expired" | "all", settings: RewindSettings): Promise<PruneResult> {
    return this.withExclusiveLock(async () => {
      if (mode === "all") {
        const sessions = await this.loadAllSessionIndexesUnlocked();
        let removedCheckpoints = 0;
        let removedBackups = 0;
        for (const session of sessions) {
          removedCheckpoints += session.activeCheckpoints.length;
          removedBackups += session.backups.length;
          session.activeCheckpoints = [];
          session.backups = [];
          session.lastKnownTurnCount = 0;
        }
        const gc = await this.gcUnreferencedChunksUnlocked(sessions);
        this.sessionsCache.clear();
        await rm(this.sessionsDir, { recursive: true, force: true }).catch(() => undefined);
        return {
          removedCheckpoints,
          removedBackups,
          removedChunks: gc.removedChunks,
          freedBytes: gc.freedBytes,
        };
      }

      return this.enforceRetentionUnlocked(settings, new Set());
    });
  }
}
