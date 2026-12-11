import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, readlink, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface DbHolder {
  pid: number;
  kind: "agy-acp" | "other";
  exe: string;
}

export interface SplitBrainStorageInfo {
  dbPath: string;
  pbPath: string;
  pbBytes: number;
  dbStepCount: 0;
}

export class SplitBrainStorageError extends Error {
  readonly info: SplitBrainStorageInfo;

  constructor(info: SplitBrainStorageInfo) {
    super(
      `Antigravity split-brain storage detected: ${basename(info.pbPath)} (${info.pbBytes} bytes) exists alongside a 0-step SQLite DB (${basename(info.dbPath)})`,
    );
    this.name = "SplitBrainStorageError";
    this.info = info;
  }
}

const DEFAULT_SQLITE_PAGE_SIZE = 32_768;

export async function unlinkIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

export function openReadOnlyDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/**
 * Returns the row count of the `steps` table, or `null` if the table is absent.
 * Does not touch WAL/SHM sidecars.
 */
export function readSqliteStepCount(dbPath: string): number | null {
  const db = openReadOnlyDb(dbPath);
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1")
      .get();
    if (!table) return null;
    const row = db.prepare("SELECT COUNT(*) AS count FROM steps").get() as
      | { count?: unknown }
      | undefined;
    const count = Number(row?.count);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  } finally {
    db.close();
  }
}

export function detectSplitBrainForStepCount(
  dbPath: string,
  pbPath: string | null,
  dbStepCount: number | null,
): SplitBrainStorageInfo | null {
  if (dbStepCount !== 0 || !pbPath) return null;
  try {
    const pbStat = statSync(pbPath);
    if (!pbStat.isFile() || pbStat.size <= 0) return null;
    return {
      dbPath,
      pbPath,
      pbBytes: pbStat.size,
      dbStepCount: 0,
    };
  } catch {
    return null;
  }
}

/**
 * Detects Antigravity's split-brain creation failure where a non-empty `.pb`
 * trajectory file exists alongside a hollow 0-step `.db` file.
 * Fast-paths without opening SQLite unless a non-empty sibling `.pb` exists.
 */
export async function inspectSplitBrainStorage(
  dbPath: string,
  pbPath: string | null,
): Promise<SplitBrainStorageInfo | null> {
  if (!pbPath || !existsSync(pbPath) || !existsSync(dbPath)) return null;
  let pbBytes = 0;
  try {
    const pbStat = await stat(pbPath);
    if (!pbStat.isFile() || pbStat.size <= 0) return null;
    pbBytes = pbStat.size;
  } catch {
    return null;
  }

  try {
    const stepCount = readSqliteStepCount(dbPath);
    if (stepCount !== 0) return null;
    return {
      dbPath,
      pbPath,
      pbBytes,
      dbStepCount: 0,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a plugin-owned temporary or staging SQLite file. Never invoke this on
 * live conversation DBs because opening a WAL-mode DB read-only creates empty sidecars on close.
 */
export async function verifyDbIntegrity(
  dbPath: string,
  mode: "quick" | "full" = "quick",
): Promise<void> {
  const db = openReadOnlyDb(dbPath);
  try {
    const pragma = mode === "full" ? "PRAGMA integrity_check" : "PRAGMA quick_check";
    const rows = db.prepare(pragma).all() as Array<Record<string, unknown>>;
    const status = rows.length === 1 && rows[0] ? Object.values(rows[0])[0] : undefined;
    if (rows.length !== 1 || status !== "ok") {
      const first = rows[0] ? String(Object.values(rows[0])[0]) : "empty";
      throw new Error(`SQLite ${mode} integrity check failed: ${first}`);
    }
  } finally {
    db.close();
    await unlinkIfExists(`${dbPath}-wal`).catch(() => undefined);
    await unlinkIfExists(`${dbPath}-shm`).catch(() => undefined);
  }
}

export function readSqlitePageSize(headerBuf: Buffer): number {
  if (headerBuf.length < 18) return DEFAULT_SQLITE_PAGE_SIZE;
  if (headerBuf.subarray(0, 16).toString("utf8") !== "SQLite format 3\0") {
    return DEFAULT_SQLITE_PAGE_SIZE;
  }
  const raw = headerBuf.readUInt16BE(16);
  const pageSize = raw === 1 ? 65_536 : raw;
  if (pageSize >= 512 && pageSize <= 65_536 && (pageSize & (pageSize - 1)) === 0) {
    return pageSize;
  }
  return DEFAULT_SQLITE_PAGE_SIZE;
}

function classifyHolderArgv(argv: string[]): { kind: "agy-acp" | "other"; exe: string } {
  const exe = argv[0] ?? "";
  const base = basename(exe);
  if (base === "agy" && argv.includes("acp")) {
    return { kind: "agy-acp", exe };
  }
  return { kind: "other", exe };
}

export async function inspectDbHolders(dbPath: string, procRoot = "/proc"): Promise<DbHolder[]> {
  if (process.platform !== "linux") return [];

  const watched = new Set([dbPath, `${dbPath}-wal`, `${dbPath}-shm`]);
  if (existsSync(dbPath)) {
    try {
      const real = realpathSync(dbPath);
      if (real !== dbPath) {
        watched.add(real);
        watched.add(`${real}-wal`);
        watched.add(`${real}-shm`);
      }
    } catch {
      // Ignore realpath failure; keep literal paths.
    }
  }

  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return [];
  }

  const holders: DbHolder[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid === process.pid) continue;

    const fdDir = join(procRoot, entry, "fd");
    let fds: string[];
    try {
      fds = await readdir(fdDir);
    } catch {
      continue;
    }

    let matched = false;
    for (const fd of fds) {
      try {
        const target = await readlink(join(fdDir, fd));
        if (watched.has(target)) {
          matched = true;
          break;
        }
      } catch {
        // FD may close concurrently or belong to another user.
      }
    }
    if (!matched) continue;

    let argv: string[] = [];
    try {
      const raw = await readFile(join(procRoot, entry, "cmdline"), "utf8");
      argv = raw.split("\0").filter((part) => part.length > 0);
    } catch {
      argv = [];
    }
    const { kind, exe } = classifyHolderArgv(argv);
    holders.push({ pid, kind, exe });
  }
  return holders;
}

export async function assertSafeDbHolders(dbPath: string, procRoot = "/proc"): Promise<void> {
  const holders = await inspectDbHolders(dbPath, procRoot);
  const unexpected = holders.filter((holder) => holder.kind !== "agy-acp");
  if (unexpected.length > 0) {
    throw new Error(
      `Refusing restore while non-ACP process holds conversation DB (pid ${unexpected[0].pid}: ${unexpected[0].exe || "unknown"})`,
    );
  }
  if (holders.length > 1) {
    throw new Error(
      `Refusing restore while ${holders.length} processes hold the conversation DB open`,
    );
  }
}
