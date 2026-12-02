import { existsSync } from "node:fs";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderPrompt,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { RewindTokenSchema, type RewindToken } from "../../shared/rewind";
import { captureGitTree, isGitRepo, restoreGitTree } from "./git-checkpoint";
import type { PageManifest, PageRewindStore } from "./page-store";
import { extractConversationId, resolveConversationDbPath } from "./paths";
import type { RewindSettingsStore } from "./settings-store";

const REVERT_CAPABILITIES = [
  "session.revert.conversation",
  "session.revert.files",
  "session.revert.both",
] as const;

interface PendingPreTurn {
  clientMessageId: string;
  pinId: string;
  manifest: PageManifest;
  promptText: string;
  gitTreeOid: string | null;
  gitHeadOid: string | null;
  createdAt: string;
}

interface SeenUserMessage {
  turnIndex: number;
  token: RewindToken;
}

interface SessionState {
  sessionId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  conversationId: string | null;
  dbPath: string | null;
  gitAvailable: boolean;
  isReplayingHistory: boolean;
  nextTurnIndex: number;
  activeTurnIds: Set<string>;
  pendingPreTurns: Map<string, PendingPreTurn>;
  seenUserMessageIds: Map<string, SeenUserMessage>;
}

export interface WrapProviderDeps {
  store: PageRewindStore;
  settingsStore: RewindSettingsStore;
  checkGitRepo?: (cwd: string) => Promise<boolean>;
}

function promptToText(prompt: ProviderPrompt): string {
  if (prompt.input.type === "command") {
    return prompt.input.arguments
      ? `/${prompt.input.name} ${prompt.input.arguments}`
      : `/${prompt.input.name}`;
  }
  return prompt.input.content
    .filter(
      (part): part is { type: "text"; text: string } =>
        part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

function sanitizeErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || !error.message) return fallback;
  return error.message.slice(0, 300);
}

export function wrapProviderWithRewind(
  inner: ProviderRegistration,
  deps: WrapProviderDeps,
): ProviderRegistration {
  const checkGit = deps.checkGitRepo ?? isGitRepo;

  return {
    ...inner,
    async connect(request): Promise<ProviderConnection> {
      await deps.settingsStore.ready();
      const launch = request.launch;
      const launchArgs = launch?.args ?? [];
      const core = await inner.connect(request);

      const requestedCaps = new Set(request.capabilities);
      const connectionCaps = [...core.capabilities];
      for (const cap of REVERT_CAPABILITIES) {
        if (requestedCaps.has(cap) && !connectionCaps.includes(cap)) {
          connectionCaps.push(cap);
        }
      }
      const advertisedCapSet = new Set(connectionCaps);

      const listeners = new Set<(event: ProviderEvent) => void>();
      const sessions = new Map<string, SessionState>();
      const activeReverts = new Set<Promise<void>>();
      let closed = false;

      const emit = (event: ProviderEvent) => {
        if (closed) return;
        for (const listener of [...listeners]) {
          listener(event);
        }
      };

      const releasePending = (session: SessionState, clientMessageId: string) => {
        const pending = session.pendingPreTurns.get(clientMessageId);
        if (!pending) return;
        session.pendingPreTurns.delete(clientMessageId);
        deps.store.releasePinnedManifest(pending.pinId);
      };

      const releaseAllPending = (session: SessionState) => {
        for (const pending of session.pendingPreTurns.values()) {
          deps.store.releasePinnedManifest(pending.pinId);
        }
        session.pendingPreTurns.clear();
      };

      const sessionRevertCapabilities = (session: SessionState): string[] => {
        const settings = deps.settingsStore.get();
        if (!settings.enabled || !session.dbPath) return [];
        const caps: string[] = [];
        if (advertisedCapSet.has("session.revert.conversation")) {
          caps.push("session.revert.conversation");
        }
        if (settings.captureGitCheckpoints && session.gitAvailable) {
          if (advertisedCapSet.has("session.revert.files")) {
            caps.push("session.revert.files");
          }
          if (advertisedCapSet.has("session.revert.both")) {
            caps.push("session.revert.both");
          }
        }
        return caps;
      };

      const handleEvent = (rawEvent: ProviderEvent): ProviderEvent => {
        if (rawEvent.type === "session.opened") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            if (!session.conversationId && rawEvent.persistence) {
              const cid = extractConversationId(rawEvent.persistence);
              if (cid) {
                session.conversationId = cid;
                session.dbPath = resolveConversationDbPath(cid, {
                  args: launchArgs,
                  env: session.env,
                });
                const idx = deps.store.loadSessionIndexSync(cid);
                if (
                  !session.isReplayingHistory &&
                  session.nextTurnIndex === 0 &&
                  idx.lastKnownTurnCount > 0
                ) {
                  session.nextTurnIndex = idx.lastKnownTurnCount;
                }
              }
            }

            const baseCaps = rawEvent.capabilities.filter(
              (cap) => !cap.startsWith("session.revert."),
            );
            const revertCaps = sessionRevertCapabilities(session);
            return {
              ...rawEvent,
              capabilities: [...baseCaps, ...revertCaps],
            };
          }
          return rawEvent;
        }

        if (rawEvent.type === "session.persistence") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            const cid = extractConversationId(rawEvent.persistence);
            if (cid) {
              session.conversationId = cid;
              session.dbPath = resolveConversationDbPath(cid, {
                args: launchArgs,
                env: session.env,
              });
              deps.store.loadSessionIndexSync(cid);
            }
          }
          return rawEvent;
        }

        if (rawEvent.type === "session.ready") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            session.isReplayingHistory = false;
            if (session.conversationId) {
              deps.store.updateLastKnownTurnCount(
                session.conversationId,
                session.nextTurnIndex,
                deps.settingsStore.get(),
              );
            }
          }
          return rawEvent;
        }

        if (rawEvent.type === "session.turn") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            if (rawEvent.state === "started") {
              session.activeTurnIds.add(rawEvent.turnId);
            } else {
              session.activeTurnIds.delete(rawEvent.turnId);
            }
          }
          return rawEvent;
        }

        if (rawEvent.type === "session.prompt_result") {
          if (rawEvent.result.type === "failed") {
            const session = sessions.get(rawEvent.sessionId);
            if (session) {
              releasePending(session, rawEvent.clientMessageId);
            }
          }
          return rawEvent;
        }

        if (rawEvent.type === "timeline.item" && rawEvent.item.type === "user_message") {
          const session = sessions.get(rawEvent.sessionId);
          if (!session) return rawEvent;

          const existing = session.seenUserMessageIds.get(rawEvent.item.id);
          if (existing) {
            return {
              ...rawEvent,
              item: {
                ...rawEvent.item,
                revertToken: existing.token,
              },
            };
          }

          const turnIndex = session.nextTurnIndex;
          session.nextTurnIndex += 1;

          const msgKey = rawEvent.item.clientMessageId ?? rawEvent.item.id;
          const pending = !session.isReplayingHistory
            ? session.pendingPreTurns.get(msgKey)
            : undefined;
          let token: RewindToken = {
            kind: "antigravity-rewind-missing",
            turnIndex,
          };

          if (pending && session.conversationId) {
            session.pendingPreTurns.delete(msgKey);
            const record = deps.store.bindActiveCheckpointSync(
              session.conversationId,
              {
                turnIndex,
                promptText: pending.promptText || rawEvent.item.text,
                createdAt: pending.createdAt,
                gitTreeOid: pending.gitTreeOid,
                gitHeadOid: pending.gitHeadOid,
                manifest: pending.manifest,
              },
              pending.pinId,
              deps.settingsStore.get(),
            );
            token = {
              kind: "antigravity-rewind",
              conversationId: session.conversationId,
              checkpointId: record.id,
              turnIndex,
            };
          } else if (session.isReplayingHistory && session.conversationId) {
            const found = deps.store.findActiveCheckpoint(
              session.conversationId,
              turnIndex,
              rawEvent.item.text,
            );
            if (found) {
              token = {
                kind: "antigravity-rewind",
                conversationId: session.conversationId,
                checkpointId: found.id,
                turnIndex,
              };
            }
          } else if (pending) {
            releasePending(session, msgKey);
          }

          session.seenUserMessageIds.set(rawEvent.item.id, { turnIndex, token });
          return {
            ...rawEvent,
            item: {
              ...rawEvent.item,
              revertToken: token,
            },
          };
        }

        if (rawEvent.type === "session.closed") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            releaseAllPending(session);
            sessions.delete(rawEvent.sessionId);
          }
          return rawEvent;
        }

        return rawEvent;
      };

      const off = core.onEvent((event) => {
        emit(handleEvent(event));
      });

      const executeRevert = async (input: Extract<ProviderInput, { type: "session.revert" }>) => {
        try {
          const settings = await deps.settingsStore.ready();
          const session = sessions.get(input.sessionId);
          if (!session) {
            throw new Error("Antigravity session is not open");
          }
          if (session.activeTurnIds.size > 0) {
            throw new Error("Stop the active turn before rewinding");
          }

          const parsedToken = RewindTokenSchema.safeParse(input.token);
          if (!parsedToken.success) {
            throw new Error("Invalid Antigravity rewind token for this message");
          }
          if (parsedToken.data.kind === "antigravity-rewind-missing") {
            throw new Error(
              "No snapshot is available for this turn (recorded before rewind was enabled or by automatic continuation)",
            );
          }
          const { conversationId, checkpointId } = parsedToken.data;
          if (!session.conversationId || session.conversationId !== conversationId) {
            throw new Error("Rewind token does not match the active Antigravity conversation");
          }
          if (!session.dbPath) {
            throw new Error("Antigravity conversation database path is unavailable");
          }

          // Ensure any queued asynchronous checkpoint persistence from previous turns has completed.
          await deps.store.waitForIdle();

          const checkpoint = deps.store.findCheckpointById(conversationId, checkpointId);
          if (!checkpoint) {
            throw new Error("Snapshot for this turn is no longer available on disk");
          }

          if (input.scope === "files" || input.scope === "both") {
            if (!checkpoint.gitTreeOid) {
              throw new Error(
                "This checkpoint has no git file tree snapshot (enable Git checkpoints in Settings first)",
              );
            }
          }

          if (input.scope === "files") {
            const gitTreeOid = checkpoint.gitTreeOid!;
            const gitHeadOid = checkpoint.gitHeadOid;
            await deps.store.withExclusiveLock(() =>
              restoreGitTree(session.cwd, gitTreeOid, gitHeadOid),
            );
          } else if (input.scope === "conversation") {
            await deps.store.commitConversationRestore({
              conversationId,
              checkpointId,
              liveDbPath: session.dbPath,
              cwd: session.cwd,
              captureBackupGit: false,
              settings,
            });
          } else {
            const gitTreeOid = checkpoint.gitTreeOid!;
            const gitHeadOid = checkpoint.gitHeadOid;
            await deps.store.commitConversationRestore({
              conversationId,
              checkpointId,
              liveDbPath: session.dbPath,
              cwd: session.cwd,
              captureBackupGit: true,
              settings,
              beforeAtomicSwap: () => restoreGitTree(session.cwd, gitTreeOid, gitHeadOid),
            });
          }

          emit({
            type: "request.completed",
            requestId: input.requestId,
          });
        } catch (error) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: sanitizeErrorMessage(error, "Antigravity rewind failed") },
          });
        }
      };

      const wrappedConnection: ProviderConnection = {
        version: core.version,
        capabilities: connectionCaps,
        onEvent(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async send(input) {
          if (closed) throw new Error("Provider is closed.");

          if (input.type === "session.revert") {
            const task = executeRevert(input);
            activeReverts.add(task);
            void task.finally(() => {
              activeReverts.delete(task);
            });
            return;
          }

          if (input.type === "session.open") {
            const mergedEnv: NodeJS.ProcessEnv = {
              ...launch?.env,
              ...input.config.env,
            };
            const conversationId = extractConversationId(input.persistence);
            const dbPath = conversationId
              ? resolveConversationDbPath(conversationId, { args: launchArgs, env: mergedEnv })
              : null;
            const index = conversationId ? deps.store.loadSessionIndexSync(conversationId) : null;
            const isReplayingHistory = Boolean(conversationId && input.history === "replay");
            const nextTurnIndex = !isReplayingHistory && index ? index.lastKnownTurnCount : 0;
            const gitAvailable = await checkGit(input.config.cwd);
            if (closed) throw new Error("Provider is closed.");

            const state: SessionState = {
              sessionId: input.sessionId,
              cwd: input.config.cwd,
              env: mergedEnv,
              conversationId,
              dbPath,
              gitAvailable,
              isReplayingHistory,
              nextTurnIndex,
              activeTurnIds: new Set(),
              pendingPreTurns: new Map(),
              seenUserMessageIds: new Map(),
            };
            sessions.set(input.sessionId, state);
            try {
              await core.send(input);
            } catch (error) {
              releaseAllPending(state);
              sessions.delete(input.sessionId);
              throw error;
            }
            return;
          }

          if (input.type === "session.prompt") {
            const session = sessions.get(input.sessionId);
            const settings = await deps.settingsStore.ready();
            if (
              session &&
              settings.enabled &&
              session.conversationId &&
              session.dbPath &&
              existsSync(session.dbPath)
            ) {
              const promptText = promptToText(input.prompt);
              try {
                const captured = await deps.store.capturePreTurnSnapshot(session.dbPath);
                const gitSnap =
                  settings.captureGitCheckpoints && session.gitAvailable
                    ? await captureGitTree(session.cwd)
                    : null;
                if (closed) {
                  deps.store.releasePinnedManifest(captured.pinId);
                  throw new Error("Provider is closed.");
                }
                session.pendingPreTurns.set(input.prompt.clientMessageId, {
                  clientMessageId: input.prompt.clientMessageId,
                  pinId: captured.pinId,
                  manifest: captured.manifest,
                  promptText,
                  gitTreeOid: gitSnap?.gitTreeOid ?? null,
                  gitHeadOid: gitSnap?.gitHeadOid ?? null,
                  createdAt: new Date(deps.store.nowMs()).toISOString(),
                });
              } catch (error) {
                if (closed) throw error;
                console.warn(
                  "[antigravity-rewind] pre-turn snapshot failed; continuing turn without checkpoint:",
                  sanitizeErrorMessage(error, "unknown error"),
                );
              }
            }

            try {
              await core.send(input);
            } catch (error) {
              if (session) releasePending(session, input.prompt.clientMessageId);
              throw error;
            }
            return;
          }

          await core.send(input);
        },
        async close() {
          if (!closed) {
            closed = true;
            await Promise.allSettled([...activeReverts]);
            off();
            listeners.clear();
            for (const session of sessions.values()) {
              releaseAllPending(session);
            }
            sessions.clear();
          }
          await core.close();
        },
      };

      return wrappedConnection;
    },
  };
}
