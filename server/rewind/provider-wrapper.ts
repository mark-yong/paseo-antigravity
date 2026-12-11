import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type {
  ProviderConfigChanges,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
  ProviderPrompt,
  ProviderRegistration,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { RewindTokenSchema, type RewindToken } from "../../shared/rewind";
import { captureGitTree, isGitRepo, restoreGitTree } from "./git-checkpoint";
import type { PageManifest, PageRewindStore } from "./page-store";
import {
  extractConversationId,
  resolveConversationDbPath,
  resolveConversationPbPath,
} from "./paths";
import type { RewindSettingsStore } from "./settings-store";
import {
  inspectSplitBrainStorage,
  SplitBrainStorageError,
  type SplitBrainStorageInfo,
} from "./sqlite-helpers";
import { StagedRewindRegistry } from "./staged-state";

const REVERT_CAPABILITIES = [
  "session.revert.conversation",
  "session.revert.files",
  "session.revert.both",
] as const;

const INTERNAL_CLOSE_TIMEOUT_MS = 15_000;
const INTERNAL_OPEN_TIMEOUT_MS = 95_000;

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
  innerSessionId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  agentId: string | null;
  workspaceId: string | null;
  lastOpenConfig: ProviderSessionConfig;
  lastPersistence: ProviderPersistence | undefined;
  conversationId: string | null;
  dbPath: string | null;
  pbPath: string | null;
  gitAvailable: boolean;
  isReplayingHistory: boolean;
  expectedTurnCountBeforeReplay: number;
  splitBrainInfo: SplitBrainStorageInfo | null;
  replayDropGuard: { expectedTurns: number; replayedTurns: number } | null;
  guardNoticeEmitted: boolean;
  stagedCutoffTurnIndex: number | null;
  suppressingStagedReplay: boolean;
  nextTurnIndex: number;
  activeTurnIds: Set<string>;
  pendingPreTurns: Map<string, PendingPreTurn>;
  seenUserMessageIds: Map<string, SeenUserMessage>;
  userMessageTextByTurnIndex: Map<number, string>;
  commitInFlight: Promise<void> | null;
  innerClosed: boolean;
}

interface PendingInternalOpen {
  session: SessionState;
  requestId: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface InternalRequestWaiter {
  innerSessionId?: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface WrapProviderDeps {
  store: PageRewindStore;
  settingsStore: RewindSettingsStore;
  stagedRewinds?: StagedRewindRegistry;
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

function applyConfigChanges(
  config: ProviderSessionConfig,
  changes: ProviderConfigChanges,
): ProviderSessionConfig {
  const next: ProviderSessionConfig = { ...config };
  if (changes.model !== undefined) {
    next.model = changes.model ?? undefined;
  }
  if (changes.mode !== undefined) {
    next.mode = changes.mode ?? undefined;
  }
  if (changes.thinkingOption !== undefined) {
    next.thinkingOption = changes.thinkingOption ?? undefined;
  }
  if (changes.providerOptions !== undefined) {
    next.providerOptions = { ...changes.providerOptions };
  }
  if (changes.settings !== undefined) {
    next.settings = { ...changes.settings };
  }
  return next;
}

function readOptionalEnvId(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key]?.trim();
  return value && value.length > 0 ? value : null;
}

export function wrapProviderWithRewind(
  inner: ProviderRegistration,
  deps: WrapProviderDeps,
): ProviderRegistration {
  const checkGit = deps.checkGitRepo ?? isGitRepo;
  const stagedRewinds = deps.stagedRewinds ?? new StagedRewindRegistry();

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
      const outerByInner = new Map<string, string>();
      const suppressedInnerSessions = new Set<string>();
      const pendingInternalOpens = new Map<string, PendingInternalOpen>();
      const internalRequestWaiters = new Map<string, InternalRequestWaiter>();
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

      const emitGuardNoticeIfNeeded = (session: SessionState) => {
        if (session.guardNoticeEmitted) return;
        if (session.splitBrainInfo) {
          session.guardNoticeEmitted = true;
          emit({
            type: "session.notice",
            sessionId: session.sessionId,
            notice: {
              id: "antigravity-rewind-split-brain",
              severity: "warning",
              title: `Antigravity split-brain storage detected (${session.splitBrainInfo.pbBytes} B .pb alongside a 0-step .db file); this session may have resumed without earlier context. Native rewind checkpoints are paused to protect existing history.`,
            },
          });
          return;
        }
        if (session.replayDropGuard) {
          session.guardNoticeEmitted = true;
          const { replayedTurns, expectedTurns } = session.replayDropGuard;
          emit({
            type: "session.notice",
            sessionId: session.sessionId,
            notice: {
              id: "antigravity-rewind-replay-drop",
              severity: "warning",
              title: `Antigravity replayed ${replayedTurns} turn(s), fewer than the ${expectedTurns} previously recorded. Native rewind checkpoints are paused to preserve earlier checkpoints.`,
            },
          });
        }
      };

      const sessionRevertCapabilities = (session: SessionState): string[] => {
        const settings = deps.settingsStore.get();
        if (!settings.enabled || !session.dbPath || session.splitBrainInfo) return [];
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

      const bindConversationIdentity = (
        session: SessionState,
        persistence: ProviderPersistence,
        syncTurnCountFromIndex: boolean,
      ) => {
        session.lastPersistence = persistence;
        const cid = extractConversationId(persistence);
        if (!cid) return;

        if (!session.conversationId) {
          session.conversationId = cid;
          session.dbPath = resolveConversationDbPath(cid, {
            args: launchArgs,
            env: session.env,
          });
          session.pbPath = resolveConversationPbPath(cid, {
            args: launchArgs,
            env: session.env,
          });
          const idx = deps.store.loadSessionIndexSync(cid);
          if (
            syncTurnCountFromIndex &&
            !session.isReplayingHistory &&
            session.nextTurnIndex === 0 &&
            idx.lastKnownTurnCount > 0
          ) {
            session.nextTurnIndex = idx.lastKnownTurnCount;
          }
        }
        stagedRewinds.updateAgentContext(cid, session.agentId, session.workspaceId);
      };

      const remapInboundEvent = (rawEvent: ProviderEvent): ProviderEvent | null => {
        if (
          (rawEvent.type === "request.completed" || rawEvent.type === "request.failed") &&
          internalRequestWaiters.has(rawEvent.requestId)
        ) {
          const waiter = internalRequestWaiters.get(rawEvent.requestId)!;
          internalRequestWaiters.delete(rawEvent.requestId);
          if (waiter.innerSessionId) {
            pendingInternalOpens.delete(waiter.innerSessionId);
          }
          if (rawEvent.type === "request.completed") {
            waiter.resolve();
          } else {
            waiter.reject(
              new Error(rawEvent.error?.message || "Internal Antigravity request failed"),
            );
          }
          return null;
        }

        if ("sessionId" in rawEvent) {
          if (suppressedInnerSessions.has(rawEvent.sessionId)) {
            if (rawEvent.type === "session.closed") {
              suppressedInnerSessions.delete(rawEvent.sessionId);
            }
            return null;
          }

          const pendingOpen = pendingInternalOpens.get(rawEvent.sessionId);
          if (pendingOpen) {
            if (rawEvent.type === "session.opened" && rawEvent.persistence) {
              pendingOpen.session.lastPersistence = rawEvent.persistence;
            } else if (rawEvent.type === "session.persistence") {
              pendingOpen.session.lastPersistence = rawEvent.persistence;
            } else if (rawEvent.type === "session.ready") {
              pendingInternalOpens.delete(rawEvent.sessionId);
              internalRequestWaiters.delete(pendingOpen.requestId);
              pendingOpen.resolve();
            } else if (
              rawEvent.type === "session.runtime_failed" ||
              rawEvent.type === "session.closed"
            ) {
              pendingInternalOpens.delete(rawEvent.sessionId);
              internalRequestWaiters.delete(pendingOpen.requestId);
              if (rawEvent.type === "session.runtime_failed") {
                suppressedInnerSessions.add(rawEvent.sessionId);
              }
              pendingOpen.reject(
                new Error(
                  rawEvent.error?.message || "Failed to reopen Antigravity session after rewind",
                ),
              );
            }
            return null;
          }

          const mappedSessionId = outerByInner.get(rawEvent.sessionId);
          const mappedParentSessionId =
            rawEvent.type === "session.opened" && rawEvent.parentSessionId
              ? (outerByInner.get(rawEvent.parentSessionId) ?? rawEvent.parentSessionId)
              : undefined;
          if (
            (mappedSessionId && mappedSessionId !== rawEvent.sessionId) ||
            (rawEvent.type === "session.opened" &&
              rawEvent.parentSessionId &&
              mappedParentSessionId !== rawEvent.parentSessionId)
          ) {
            if (rawEvent.type === "session.opened") {
              return {
                ...rawEvent,
                sessionId: mappedSessionId ?? rawEvent.sessionId,
                ...(rawEvent.parentSessionId ? { parentSessionId: mappedParentSessionId } : {}),
              };
            }
            return {
              ...rawEvent,
              sessionId: mappedSessionId ?? rawEvent.sessionId,
            };
          }
        }

        return rawEvent;
      };

      const handleEvent = (rawEvent: ProviderEvent): ProviderEvent | null => {
        if (rawEvent.type === "session.opened") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            if (rawEvent.persistence) {
              bindConversationIdentity(session, rawEvent.persistence, true);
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
            bindConversationIdentity(session, rawEvent.persistence, false);
          }
          return rawEvent;
        }

        if (rawEvent.type === "session.ready") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            const wasReplaying = session.isReplayingHistory;
            const expectedTurns = session.expectedTurnCountBeforeReplay;
            session.isReplayingHistory = false;
            session.expectedTurnCountBeforeReplay = 0;
            session.stagedCutoffTurnIndex = null;
            session.suppressingStagedReplay = false;
            const hasStaged = session.conversationId
              ? Boolean(stagedRewinds.get(session.conversationId))
              : false;
            if (
              wasReplaying &&
              !hasStaged &&
              expectedTurns > 0 &&
              session.nextTurnIndex < expectedTurns
            ) {
              session.replayDropGuard = {
                expectedTurns,
                replayedTurns: session.nextTurnIndex,
              };
              console.warn(
                "[antigravity-rewind] history replay returned fewer turns than recorded; preserving existing checkpoints:",
                {
                  conversationId: session.conversationId,
                  expectedTurns,
                  replayedTurns: session.nextTurnIndex,
                  splitBrain: Boolean(session.splitBrainInfo),
                },
              );
            } else if (session.conversationId && !hasStaged && !session.splitBrainInfo) {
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

        if (rawEvent.type === "session.usage" || rawEvent.type === "session.metrics") {
          const session = sessions.get(rawEvent.sessionId);
          if (session && session.isReplayingHistory && session.suppressingStagedReplay) {
            return null;
          }
          return rawEvent;
        }

        if (rawEvent.type === "timeline.item") {
          const session = sessions.get(rawEvent.sessionId);
          if (session && session.isReplayingHistory && session.suppressingStagedReplay) {
            return null;
          }

          if (rawEvent.item.type === "user_message") {
            if (!session) return rawEvent;

            const existing = session.seenUserMessageIds.get(rawEvent.item.id);
            if (existing) {
              session.userMessageTextByTurnIndex.set(existing.turnIndex, rawEvent.item.text);
              return {
                ...rawEvent,
                item: {
                  ...rawEvent.item,
                  revertToken: existing.token,
                },
              };
            }

            if (
              session.isReplayingHistory &&
              session.stagedCutoffTurnIndex !== null &&
              session.nextTurnIndex >= session.stagedCutoffTurnIndex
            ) {
              session.suppressingStagedReplay = true;
              return null;
            }

            const turnIndex = session.nextTurnIndex;
            session.nextTurnIndex += 1;
            session.userMessageTextByTurnIndex.set(turnIndex, rawEvent.item.text);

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
          return rawEvent;
        }

        if (rawEvent.type === "session.closed") {
          const session = sessions.get(rawEvent.sessionId);
          if (session) {
            outerByInner.delete(session.innerSessionId);
            releaseAllPending(session);
            sessions.delete(rawEvent.sessionId);
          }
          return rawEvent;
        }

        return rawEvent;
      };

      const off = core.onEvent((rawEvent) => {
        const remapped = remapInboundEvent(rawEvent);
        if (!remapped) return;
        const processed = handleEvent(remapped);
        if (processed) {
          emit(processed);
          if (processed.type === "session.ready") {
            const session = sessions.get(processed.sessionId);
            if (session && (session.splitBrainInfo || session.replayDropGuard)) {
              emitGuardNoticeIfNeeded(session);
            }
          }
        }
      });

      const closeInnerSession = async (session: SessionState): Promise<void> => {
        if (session.innerClosed) return;
        const oldInnerId = session.innerSessionId;
        const requestId = `internal-rewind-close-${randomUUID()}`;
        session.innerClosed = true;
        suppressedInnerSessions.add(oldInnerId);
        outerByInner.delete(oldInnerId);

        let timer: ReturnType<typeof setTimeout> | undefined;
        const waitClosed = new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => {
            internalRequestWaiters.delete(requestId);
            reject(new Error("Timed out closing Antigravity session before rewind"));
          }, INTERNAL_CLOSE_TIMEOUT_MS);
          timer.unref?.();
          internalRequestWaiters.set(requestId, {
            resolve: () => {
              if (timer) clearTimeout(timer);
              resolve();
            },
            reject: (err) => {
              if (timer) clearTimeout(timer);
              reject(err);
            },
          });
        });
        void waitClosed.catch(() => {});

        try {
          await core.send({
            type: "session.close",
            requestId,
            sessionId: oldInnerId,
          });
          await waitClosed;
        } catch (error) {
          if (timer) clearTimeout(timer);
          internalRequestWaiters.delete(requestId);
          suppressedInnerSessions.delete(oldInnerId);
          throw error;
        }
      };

      const reopenInnerSessionSkip = async (session: SessionState): Promise<void> => {
        const newInnerId = randomUUID();
        const requestId = `internal-rewind-open-${randomUUID()}`;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finishOpen = (err?: Error) => {
          if (timer) clearTimeout(timer);
          if (err) suppressedInnerSessions.add(newInnerId);
          const pending = pendingInternalOpens.get(newInnerId);
          pendingInternalOpens.delete(newInnerId);
          internalRequestWaiters.delete(requestId);
          if (pending) {
            if (err) pending.reject(err);
            else pending.resolve();
          }
        };

        const waitReady = new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => {
            finishOpen(new Error("Timed out reopening Antigravity session after rewind"));
          }, INTERNAL_OPEN_TIMEOUT_MS);
          timer.unref?.();
          pendingInternalOpens.set(newInnerId, {
            session,
            requestId,
            resolve: () => {
              if (timer) clearTimeout(timer);
              resolve();
            },
            reject: (err) => {
              if (timer) clearTimeout(timer);
              reject(err);
            },
          });
          internalRequestWaiters.set(requestId, {
            innerSessionId: newInnerId,
            resolve: () => {
              if (timer) clearTimeout(timer);
              resolve();
            },
            reject: (err) => {
              if (timer) clearTimeout(timer);
              reject(err);
            },
          });
        });
        void waitReady.catch(() => {});

        try {
          await core.send({
            type: "session.open",
            requestId,
            sessionId: newInnerId,
            config: session.lastOpenConfig,
            persistence: session.lastPersistence,
            history: "skip",
          });
          await waitReady;
          if (closed) {
            throw new Error("Provider is closed.");
          }
          session.innerSessionId = newInnerId;
          session.innerClosed = false;
          outerByInner.set(newInnerId, session.sessionId);
        } catch (error) {
          finishOpen(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
      };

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
          } else {
            const splitBrain =
              session.splitBrainInfo ??
              (await inspectSplitBrainStorage(session.dbPath, session.pbPath));
            if (splitBrain) {
              session.splitBrainInfo = splitBrain;
              emitGuardNoticeIfNeeded(session);
              throw new SplitBrainStorageError(splitBrain);
            }
            if (input.scope === "conversation") {
              if (!existsSync(session.dbPath)) {
                throw new Error("Antigravity conversation database does not exist on disk");
              }
              const pinId = deps.store.pinManifest(checkpoint.manifest);
              const rewoundText =
                session.userMessageTextByTurnIndex.get(checkpoint.turnIndex) ?? null;
              const replaced = stagedRewinds.set({
                conversationId,
                agentId: session.agentId,
                workspaceId: session.workspaceId,
                checkpointId: checkpoint.id,
                targetTurnIndex: checkpoint.turnIndex,
                pinId,
                rewoundText,
                stagedAt: new Date(deps.store.nowMs()).toISOString(),
              });
              if (replaced) {
                deps.store.releasePinnedManifest(replaced.pinId);
              }
            } else {
              const existingStaged = stagedRewinds.delete(conversationId);
              if (existingStaged) {
                deps.store.releasePinnedManifest(existingStaged.pinId);
              }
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

      const forwardSessionInput = (
        input: Exclude<ProviderInput, { type: "catalog" | "sessions" | "session.archive" | "session.unarchive" | "request.cancel" | "session.open" | "session.revert" }>,
        session: SessionState | undefined,
      ) => {
        if (!session) return input;
        return {
          ...input,
          sessionId: session.innerSessionId,
        };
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
            const agentId = readOptionalEnvId(mergedEnv, "PASEO_AGENT_ID");
            const workspaceId = readOptionalEnvId(mergedEnv, "PASEO_WORKSPACE_ID");
            const conversationId = extractConversationId(input.persistence);
            const dbPath = conversationId
              ? resolveConversationDbPath(conversationId, { args: launchArgs, env: mergedEnv })
              : null;
            const pbPath = conversationId
              ? resolveConversationPbPath(conversationId, { args: launchArgs, env: mergedEnv })
              : null;
            const index = conversationId ? deps.store.loadSessionIndexSync(conversationId) : null;
            const isReplayingHistory = Boolean(conversationId && input.history === "replay");
            const staged = conversationId ? stagedRewinds.get(conversationId) : undefined;
            const stagedCutoffTurnIndex =
              isReplayingHistory && staged ? staged.targetTurnIndex : null;
            const expectedTurnCountBeforeReplay =
              isReplayingHistory && !staged && index ? index.lastKnownTurnCount : 0;
            const nextTurnIndex = !isReplayingHistory && index ? index.lastKnownTurnCount : 0;
            const [gitAvailable, splitBrainInfo] = await Promise.all([
              checkGit(input.config.cwd),
              dbPath && pbPath ? inspectSplitBrainStorage(dbPath, pbPath) : Promise.resolve(null),
            ]);
            if (closed) throw new Error("Provider is closed.");

            if (splitBrainInfo) {
              console.warn(
                "[antigravity-rewind] split-brain storage detected on session open; disabling rewind for session:",
                {
                  conversationId,
                  dbPath: splitBrainInfo.dbPath,
                  pbPath: splitBrainInfo.pbPath,
                  pbBytes: splitBrainInfo.pbBytes,
                },
              );
            }

            if (conversationId && staged) {
              stagedRewinds.updateAgentContext(conversationId, agentId, workspaceId);
            }

            const state: SessionState = {
              sessionId: input.sessionId,
              innerSessionId: input.sessionId,
              cwd: input.config.cwd,
              env: mergedEnv,
              agentId,
              workspaceId,
              lastOpenConfig: { ...input.config },
              lastPersistence: input.persistence,
              conversationId,
              dbPath,
              pbPath,
              gitAvailable,
              isReplayingHistory,
              expectedTurnCountBeforeReplay,
              splitBrainInfo,
              replayDropGuard: null,
              guardNoticeEmitted: false,
              stagedCutoffTurnIndex,
              suppressingStagedReplay: false,
              nextTurnIndex,
              activeTurnIds: new Set(),
              pendingPreTurns: new Map(),
              seenUserMessageIds: new Map(),
              userMessageTextByTurnIndex: new Map(),
              commitInFlight: null,
              innerClosed: false,
            };
            sessions.set(input.sessionId, state);
            outerByInner.set(input.sessionId, input.sessionId);
            try {
              await core.send(input);
            } catch (error) {
              outerByInner.delete(state.innerSessionId);
              releaseAllPending(state);
              sessions.delete(input.sessionId);
              throw error;
            }
            return;
          }

          if (input.type === "session.prompt") {
            const session = sessions.get(input.sessionId);
            if (session?.commitInFlight) {
              await session.commitInFlight;
            }
            const settings = await deps.settingsStore.ready();

            if (session && session.conversationId) {
              const staged = stagedRewinds.get(session.conversationId);
              if (staged) {
                const commitTask = (async () => {
                  await deps.store.waitForIdle();
                  if (!session.dbPath) {
                    throw new Error("Antigravity conversation database path is unavailable");
                  }
                  let innerClosedDuringCommit = false;
                  let dbSwapped = false;
                  try {
                    await deps.store.commitConversationRestore({
                      conversationId: session.conversationId!,
                      checkpointId: staged.checkpointId,
                      liveDbPath: session.dbPath,
                      cwd: session.cwd,
                      captureBackupGit: false,
                      settings,
                      beforeAtomicSwap: async () => {
                        await closeInnerSession(session);
                        innerClosedDuringCommit = true;
                      },
                    });
                    dbSwapped = true;
                  } catch (error) {
                    if (innerClosedDuringCommit && !dbSwapped && !closed) {
                      await reopenInnerSessionSkip(session).catch(() => undefined);
                    }
                    throw error;
                  }

                  stagedRewinds.delete(session.conversationId!);
                  deps.store.releasePinnedManifest(staged.pinId);
                  session.nextTurnIndex = staged.targetTurnIndex;
                  for (const key of [...session.userMessageTextByTurnIndex.keys()]) {
                    if (key >= staged.targetTurnIndex) {
                      session.userMessageTextByTurnIndex.delete(key);
                    }
                  }
                  await reopenInnerSessionSkip(session);
                })();
                session.commitInFlight = commitTask;
                try {
                  await commitTask;
                } finally {
                  if (session.commitInFlight === commitTask) {
                    session.commitInFlight = null;
                  }
                }
              }
            }

            if (
              session &&
              settings.enabled &&
              !session.splitBrainInfo &&
              !session.replayDropGuard &&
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
                if (error instanceof SplitBrainStorageError) {
                  session.splitBrainInfo = error.info;
                  console.warn(
                    "[antigravity-rewind] split-brain storage detected before turn; pausing checkpoints:",
                    error.message,
                  );
                  emitGuardNoticeIfNeeded(session);
                } else {
                  console.warn(
                    "[antigravity-rewind] pre-turn snapshot failed; continuing turn without checkpoint:",
                    sanitizeErrorMessage(error, "unknown error"),
                  );
                }
              }
            }

            try {
              await core.send(forwardSessionInput(input, session));
            } catch (error) {
              if (session) releasePending(session, input.prompt.clientMessageId);
              throw error;
            }
            return;
          }

          if (input.type === "session.configure") {
            const session = sessions.get(input.sessionId);
            if (session?.commitInFlight) {
              await session.commitInFlight;
            }
            if (session) {
              session.lastOpenConfig = applyConfigChanges(session.lastOpenConfig, input.changes);
            }
            await core.send(forwardSessionInput(input, session));
            return;
          }

          if (input.type === "session.close") {
            const session = sessions.get(input.sessionId);
            if (session?.commitInFlight) {
              await session.commitInFlight.catch(() => undefined);
            }
            if (session?.innerClosed) {
              outerByInner.delete(session.innerSessionId);
              releaseAllPending(session);
              sessions.delete(session.sessionId);
              emit({ type: "session.closed", sessionId: session.sessionId });
              emit({ type: "request.completed", requestId: input.requestId });
              return;
            }
            await core.send(forwardSessionInput(input, session));
            return;
          }

          if (
            input.type === "session.interrupt" ||
            input.type === "session.permission" ||
            input.type === "session.can_stop_runtime"
          ) {
            const session = sessions.get(input.sessionId);
            if (session?.commitInFlight) {
              await session.commitInFlight.catch(() => undefined);
            }
            await core.send(forwardSessionInput(input, session));
            return;
          }

          await core.send(input);
        },
        async close() {
          if (!closed) {
            closed = true;
            await Promise.allSettled([
              ...activeReverts,
              ...[...sessions.values()]
                .map((s) => s.commitInFlight)
                .filter((p): p is Promise<void> => p !== null),
            ]);
            for (const waiter of internalRequestWaiters.values()) {
              waiter.reject(new Error("Provider is closed."));
            }
            internalRequestWaiters.clear();
            for (const pending of pendingInternalOpens.values()) {
              pending.reject(new Error("Provider is closed."));
            }
            pendingInternalOpens.clear();
            suppressedInnerSessions.clear();
            outerByInner.clear();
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
