import type { ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const CUSTOM_DIR_FLAG_RE = /^(--app[-_]data[-_]dir|--gemini[-_]dir|--cli_dir_name)(=|$)/;

export function hasCustomDirectoryArgs(args: readonly string[]): boolean {
  return args.some((arg) => CUSTOM_DIR_FLAG_RE.test(arg));
}

export function paseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PASEO_HOME?.trim();
  return override && isAbsolute(override) ? override : join(homedir(), ".paseo");
}

export function rewindStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(paseoHome(env), "plugin-data", "better-paseo-antigravity", "rewind");
}

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function assertSafeId(value: string, label: string): string {
  if (!SAFE_ID_RE.test(value) || value === "." || value === "..") {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function assertValidConversationId(value: string): string {
  if (!isValidUuid(value)) {
    throw new Error("Invalid Antigravity conversation ID");
  }
  return value;
}

export function assertValidSha256(value: string): string {
  if (!SHA256_RE.test(value)) {
    throw new Error("Invalid SHA-256 digest");
  }
  return value;
}

export function safeJoin(baseDir: string, ...segments: string[]): string {
  const base = resolve(baseDir);
  const target = resolve(base, ...segments);
  if (target !== base && !target.startsWith(`${base}${sep}`)) {
    throw new Error("Path escapes base directory");
  }
  return target;
}

export function extractConversationId(persistence: ProviderPersistence | undefined): string | null {
  if (
    !persistence ||
    typeof persistence.data !== "object" ||
    persistence.data === null ||
    Array.isArray(persistence.data)
  ) {
    return null;
  }
  const data = persistence.data as Record<string, unknown>;
  const raw =
    typeof data.sessionId === "string"
      ? data.sessionId
      : typeof data.conversationId === "string"
        ? data.conversationId
        : null;
  if (!raw || !isValidUuid(raw)) return null;
  return raw;
}

export function resolveConversationsDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const antigravityHome = env.ANTIGRAVITY_HOME?.trim();
  if (antigravityHome) {
    return isAbsolute(antigravityHome) ? join(antigravityHome, "conversations") : null;
  }

  const geminiHome = env.GEMINI_HOME?.trim();
  if (geminiHome) {
    return isAbsolute(geminiHome) ? join(geminiHome, "antigravity-cli", "conversations") : null;
  }

  const home = env.HOME?.trim();
  if (home) {
    return isAbsolute(home) ? join(home, ".gemini", "antigravity-cli", "conversations") : null;
  }

  return join(homedir(), ".gemini", "antigravity-cli", "conversations");
}

export function resolveConversationDbPath(
  conversationId: string,
  options: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): string | null {
  if (!isValidUuid(conversationId)) return null;
  if (options.args && hasCustomDirectoryArgs(options.args)) return null;
  const dir = resolveConversationsDir(options.env ?? process.env);
  if (!dir) return null;
  return safeJoin(dir, `${conversationId}.db`);
}

export function resolveConversationPbPath(
  conversationId: string,
  options: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): string | null {
  if (!isValidUuid(conversationId)) return null;
  if (options.args && hasCustomDirectoryArgs(options.args)) return null;
  const dir = resolveConversationsDir(options.env ?? process.env);
  if (!dir) return null;
  return safeJoin(dir, `${conversationId}.pb`);
}

export function siblingPbPathForDb(dbPath: string): string | null {
  if (!dbPath.endsWith(".db")) return null;
  return `${dbPath.slice(0, -3)}.pb`;
}
