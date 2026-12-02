import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

export interface GitCheckpoint {
  gitHeadOid: string | null;
  gitTreeOid: string;
}

async function runGit(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  if (!cwd) return false;
  try {
    const inside = await runGit(["rev-parse", "--is-inside-work-tree"], cwd);
    return inside === "true";
  } catch {
    return false;
  }
}

export async function captureGitTree(cwd: string): Promise<GitCheckpoint | null> {
  if (!cwd) return null;
  let topLevel: string;
  try {
    topLevel = await runGit(["rev-parse", "--show-toplevel"], cwd);
  } catch {
    return null;
  }

  let headOid: string | null = null;
  try {
    const candidate = await runGit(["rev-parse", "--verify", "HEAD"], topLevel);
    if (GIT_OID_RE.test(candidate)) headOid = candidate;
  } catch {
    // Unborn repository with no commits yet; still capture working tree.
  }

  // Use an isolated index in tmpdir so capture never modifies the repository's real .git/index.
  const tempIndexPath = join(tmpdir(), `bpa-rewind-idx-${process.pid}-${randomUUID()}`);
  try {
    const env = { GIT_INDEX_FILE: tempIndexPath };
    if (headOid) {
      await runGit(["read-tree", headOid], topLevel, env);
    }
    await runGit(["add", "-A"], topLevel, env);
    const treeOid = await runGit(["write-tree"], topLevel, env);
    if (!GIT_OID_RE.test(treeOid)) return null;
    return { gitHeadOid: headOid, gitTreeOid: treeOid };
  } catch {
    return null;
  } finally {
    await unlink(tempIndexPath).catch(() => undefined);
  }
}

export async function restoreGitTree(
  cwd: string,
  treeOid: string,
  expectedHeadOid: string | null = null,
): Promise<void> {
  if (!cwd) {
    throw new Error("Session has no working directory for git restore");
  }
  if (!GIT_OID_RE.test(treeOid)) {
    throw new Error("Checkpoint contains an invalid git tree object ID");
  }
  if (expectedHeadOid !== null && !GIT_OID_RE.test(expectedHeadOid)) {
    throw new Error("Checkpoint contains an invalid git HEAD object ID");
  }

  const topLevel = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (expectedHeadOid !== null) {
    const currentHead = await runGit(["rev-parse", "--verify", "HEAD"], topLevel);
    if (currentHead !== expectedHeadOid) {
      throw new Error(
        `HEAD moved since checkpoint (${expectedHeadOid.slice(0, 7)} -> ${currentHead.slice(0, 7)}); refusing file restore to avoid overwriting newer commits`,
      );
    }
  }

  const objectType = await runGit(["cat-file", "-t", treeOid], topLevel);
  if (objectType !== "tree") {
    throw new Error("Saved git checkpoint tree object is no longer present in this repository");
  }

  // Seed an isolated temporary index with the current non-ignored working tree so
  // `read-tree --reset -u` removes untracked files created after the checkpoint while leaving
  // ignored files and the repository's real .git/index untouched.
  const tempIndexPath = join(tmpdir(), `bpa-rewind-restore-idx-${process.pid}-${randomUUID()}`);
  try {
    const env = { GIT_INDEX_FILE: tempIndexPath };
    await runGit(["add", "-A"], topLevel, env);
    await runGit(["read-tree", "--reset", "-u", treeOid], topLevel, env);
  } finally {
    await unlink(tempIndexPath).catch(() => undefined);
  }
}
