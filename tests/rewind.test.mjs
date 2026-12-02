import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = dirname(here);
const require = createRequire(import.meta.url);
const esbuild = require("/root/.local/lib/node_modules/@getpaseo/cli/node_modules/esbuild");
const nodeModulesAlias = "/root/.local/lib/node_modules/@getpaseo/cli/node_modules";

const bundleDir = mkdtempSync(join(tmpdir(), "bpa-rewind-test-bundle-"));
const serverBundlePath = join(bundleDir, "rewind-modules.mjs");
const contributeBundlePath = join(bundleDir, "contribute-test.mjs");

const entryCode = `
export * from ${JSON.stringify(join(pluginRoot, "shared/rewind.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/paths.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/sqlite-helpers.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/git-checkpoint.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/settings-store.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/page-store.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/provider-wrapper.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/index.ts"))};
`;

esbuild.buildSync({
  stdin: { contents: entryCode, resolveDir: pluginRoot, loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: serverBundlePath,
  nodePaths: [nodeModulesAlias],
  external: ["node:*"],
});

esbuild.buildSync({
  entryPoints: [join(pluginRoot, "tests/contribute.test.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: contributeBundlePath,
  nodePaths: [nodeModulesAlias],
  external: ["node:*"],
});

const mod = await import(serverBundlePath);
await import(contributeBundlePath);

test.after(() => {
  rmSync(bundleDir, { recursive: true, force: true });
});

function createEnvFixture() {
  const root = mkdtempSync(join(tmpdir(), "bpa-rewind-fx-"));
  const paseoHomeDir = join(root, "paseo");
  const geminiHomeDir = join(root, "gemini");
  const convDir = join(geminiHomeDir, "antigravity-cli", "conversations");
  const cwdDir = join(root, "work");
  mkdirSync(convDir, { recursive: true });
  mkdirSync(cwdDir, { recursive: true });
  return {
    root,
    paseoHomeDir,
    geminiHomeDir,
    convDir,
    cwdDir,
    env: { ...process.env, PASEO_HOME: paseoHomeDir, GEMINI_HOME: geminiHomeDir },
  };
}

function createLargeWalDb(dbPath, rowsCount, prefix) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA page_size = 32768;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, data TEXT NOT NULL);");
  const insert = db.prepare("INSERT INTO steps (idx, data) VALUES (?, ?)");
  for (let i = 0; i < rowsCount; i += 1) {
    insert.run(i, `${prefix}-${i}-${"x".repeat(24_000)}`);
  }
  return db;
}

function appendRows(db, startIdx, count, prefix) {
  const insert = db.prepare("INSERT INTO steps (idx, data) VALUES (?, ?)");
  for (let i = 0; i < count; i += 1) {
    insert.run(startIdx + i, `${prefix}-${startIdx + i}-${"y".repeat(24_000)}`);
  }
}

function readStepCountAndLast(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const count = db.prepare("SELECT COUNT(*) as c FROM steps").get().c;
    const last = db.prepare("SELECT idx, data FROM steps ORDER BY idx DESC LIMIT 1").get();
    return { count, lastIdx: last?.idx ?? null, prefix: last ? String(last.data).slice(0, 12) : null };
  } finally {
    db.close();
  }
}

test("paths resolution validates UUIDs and blocks custom ACP directory flags", () => {
  const uuid = "11111111-2222-4333-8444-555555555555";
  assert.equal(
    mod.resolveConversationDbPath(uuid, {
      args: ["acp", "--disable-telemetry"],
      env: { GEMINI_HOME: "/tmp/gem" },
    }),
    "/tmp/gem/antigravity-cli/conversations/11111111-2222-4333-8444-555555555555.db",
  );
  assert.equal(
    mod.resolveConversationDbPath(uuid, {
      args: ["acp", "--app-data-dir", "/tmp/custom"],
      env: { GEMINI_HOME: "/tmp/gem" },
    }),
    null,
  );
  assert.equal(
    mod.resolveConversationDbPath(uuid, {
      args: ["acp", "--gemini_dir=/tmp/custom"],
      env: { GEMINI_HOME: "/tmp/gem" },
    }),
    null,
  );
  assert.equal(
    mod.resolveConversationDbPath("../escape", { env: { GEMINI_HOME: "/tmp/gem" } }),
    null,
  );
  assert.equal(
    mod.resolveConversationDbPath(uuid, { env: { ANTIGRAVITY_HOME: "relative/path" } }),
    null,
  );
});

test("32 KB page-dedup store deduplicates shared pages, rejects corruption cleanly, and restores bit-for-bit", async () => {
  const fx = createEnvFixture();
  try {
    const convId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const dbPath = join(fx.convDir, `${convId}.db`);
    let nowMs = 1_765_000_000_000;
    const store = new mod.PageRewindStore({
      env: fx.env,
      now: () => nowMs,
    });
    const settings = { ...mod.REWIND_DEFAULTS };

    // Turn 0 DB: ~30 rows (~960 KB, 32 KB SQLite pages)
    const db = createLargeWalDb(dbPath, 30, "turn0");
    const cap0 = await store.capturePreTurnSnapshot(dbPath);
    const cp0 = store.bindActiveCheckpointSync(
      convId,
      {
        turnIndex: 0,
        promptText: "First prompt",
        createdAt: new Date(nowMs).toISOString(),
        gitTreeOid: null,
        gitHeadOid: null,
        manifest: cap0.manifest,
      },
      cap0.pinId,
      settings,
    );

    // Turn 1: append 2 rows while WAL DB remains open
    nowMs += 10_000;
    appendRows(db, 30, 2, "turn1");
    const cap1 = await store.capturePreTurnSnapshot(dbPath);
    const cp1 = store.bindActiveCheckpointSync(
      convId,
      {
        turnIndex: 1,
        promptText: "Second prompt",
        createdAt: new Date(nowMs).toISOString(),
        gitTreeOid: null,
        gitHeadOid: null,
        manifest: cap1.manifest,
      },
      cap1.pinId,
      settings,
    );

    // Turn 2: append 2 more rows
    nowMs += 10_000;
    appendRows(db, 32, 2, "turn2");
    const cap2 = await store.capturePreTurnSnapshot(dbPath);
    const cp2 = store.bindActiveCheckpointSync(
      convId,
      {
        turnIndex: 2,
        promptText: "Third prompt",
        createdAt: new Date(nowMs).toISOString(),
        gitTreeOid: null,
        gitHeadOid: null,
        manifest: cap2.manifest,
      },
      cap2.pinId,
      settings,
    );

    // Turn 3 mutation (live latest state beyond cp2)
    appendRows(db, 34, 2, "turn3");
    db.close();
    await store.waitForIdle();

    const stats = await store.getStorageStats();
    assert.equal(stats.sessionCount, 1);
    assert.equal(stats.checkpointCount, 3);
    assert.ok(stats.logicalBytes > 2_500_000, `expected >2.5MB logical, got ${stats.logicalBytes}`);
    assert.ok(stats.dedupRatio > 2.5, `expected strong dedup ratio, got ${stats.dedupRatio}`);

    // Write a simulated orphan chunk file to verify GC cleans up unreferenced chunks too.
    const orphanHash = "f".repeat(64);
    const orphanDir = join(store.rootDir, "chunks", "ff");
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, `${orphanHash}.z`), Buffer.from("orphan"));

    // Failing-first proof: corrupt a chunk unique to cp1 and verify live DB stays at Turn 3 (36 rows).
    const cp0Set = new Set(cp0.manifest.pages);
    const cp2Set = new Set(cp2.manifest.pages);
    const uniqueToCp1 = cp1.manifest.pages.find((h) => !cp0Set.has(h) && !cp2Set.has(h));
    assert.ok(uniqueToCp1, "expected at least one page hash unique to cp1");
    const badChunkPath = join(store.rootDir, "chunks", uniqueToCp1.slice(0, 2), `${uniqueToCp1}.z`);
    const savedChunkBytes = readFileSync(badChunkPath);
    writeFileSync(badChunkPath, Buffer.from("corrupted-chunk-bytes"));

    await assert.rejects(
      () =>
        store.commitConversationRestore({
          conversationId: convId,
          checkpointId: cp1.id,
          liveDbPath: dbPath,
          cwd: fx.cwdDir,
          settings,
        }),
      /Corrupt compressed chunk|hash mismatch/i,
    );
    assert.equal(readStepCountAndLast(dbPath).count, 36, "live DB must be untouched on failed restore");

    // Restore valid chunk bytes, then perform a real restore to cp1 (32 rows).
    writeFileSync(badChunkPath, savedChunkBytes);
    const res1 = await store.commitConversationRestore({
      conversationId: convId,
      checkpointId: cp1.id,
      liveDbPath: dbPath,
      cwd: fx.cwdDir,
      settings,
    });
    assert.equal(res1.restored.id, cp1.id);
    assert.equal(readStepCountAndLast(dbPath).count, 32);

    // Verify cp2 was truncated from active checkpoints, cp0 remains, and 1 pre-revert backup exists.
    assert.equal(store.findActiveCheckpoint(convId, 0)?.id, cp0.id);
    assert.equal(store.findActiveCheckpoint(convId, 1), null);
    assert.equal(store.findActiveCheckpoint(convId, 2), null);

    // Reload store fresh from disk (cold cache) and verify persistence & backup exist.
    // commitConversationRestore already GC'd cp2's dropped chunks AND the synthetic orphan chunk!
    assert.equal(existsSync(join(orphanDir, `${orphanHash}.z`)), false, "restore GC removes unreferenced orphan chunks");
    const coldStore = new mod.PageRewindStore({ env: fx.env, now: () => nowMs });
    const coldStats = await coldStore.getStorageStats();
    assert.equal(coldStats.checkpointCount, 1);
    assert.equal(coldStats.backupCount, 1);

    // Explicitly add an unreferenced orphan after restore and verify gcUnreferencedChunks removes it while keeping cp0 chunks intact.
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, `${orphanHash}.z`), Buffer.from("orphan-2"));
    const gcRes = await coldStore.gcUnreferencedChunks();
    assert.equal(gcRes.removedChunks, 1);
    assert.equal(coldStore.findActiveCheckpoint(convId, 0)?.id, cp0.id);

    // Verify cp0 still restores cleanly after GC!
    await coldStore.commitConversationRestore({
      conversationId: convId,
      checkpointId: cp0.id,
      liveDbPath: dbPath,
      cwd: fx.cwdDir,
      settings,
    });
    assert.equal(readStepCountAndLast(dbPath).count, 30);

    // Clear all removes everything cleanly.
    const cleared = await coldStore.pruneStorage("all", settings);
    assert.equal(cleared.removedCheckpoints, 0);
    assert.equal(cleared.removedBackups, 2);
    assert.equal((await coldStore.getStorageStats()).chunkCount, 0);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("proc holder inspection permits 1 agy acp holder and blocks interactive agy or multi-holder", async () => {
  const fx = createEnvFixture();
  try {
    const dbPath = join(fx.convDir, "11111111-2222-4333-8444-555555555555.db");
    writeFileSync(dbPath, "placeholder");
    const procRoot = join(fx.root, "proc");

    // 1. One agy acp holder -> permitted
    mkdirSync(join(procRoot, "101", "fd"), { recursive: true });
    writeFileSync(join(procRoot, "101", "cmdline"), "/usr/local/bin/agy\0acp\0--disable-telemetry\0");
    symlinkSync(`${dbPath}-wal`, join(procRoot, "101", "fd", "70"));
    await mod.assertSafeDbHolders(dbPath, procRoot);

    // 2. Second agy acp holder -> rejected
    mkdirSync(join(procRoot, "102", "fd"), { recursive: true });
    writeFileSync(join(procRoot, "102", "cmdline"), "/usr/local/bin/agy\0acp\0");
    symlinkSync(dbPath, join(procRoot, "102", "fd", "71"));
    await assert.rejects(() => mod.assertSafeDbHolders(dbPath, procRoot), /2 processes/);

    // 3. Interactive agy holder -> rejected
    rmSync(join(procRoot, "102"), { recursive: true, force: true });
    rmSync(join(procRoot, "101"), { recursive: true, force: true });
    mkdirSync(join(procRoot, "201", "fd"), { recursive: true });
    writeFileSync(join(procRoot, "201", "cmdline"), "/usr/local/bin/agy\0chat\0");
    symlinkSync(dbPath, join(procRoot, "201", "fd", "5"));
    await assert.rejects(() => mod.assertSafeDbHolders(dbPath, procRoot), /non-ACP process/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("git checkpoints restore tracked edits and remove newly created untracked files without modifying real index", async () => {
  const fx = createEnvFixture();
  try {
    const git = (args) =>
      execFileSync("git", args, { cwd: fx.cwdDir, encoding: "utf8" }).trim();
    git(["init"]);
    git(["config", "user.email", "mark-yong@users.noreply.github.com"]);
    git(["config", "user.name", "mark-yong"]);
    writeFileSync(join(fx.cwdDir, ".gitignore"), "ignored.log\n");
    writeFileSync(join(fx.cwdDir, "a.txt"), "v1\n");
    writeFileSync(join(fx.cwdDir, "ignored.log"), "keep-me\n");
    writeFileSync(join(fx.cwdDir, "before_untracked.txt"), "u1\n");
    git(["add", ".gitignore", "a.txt"]);
    git(["commit", "-m", "initial"]);

    const snap = await mod.captureGitTree(fx.cwdDir);
    assert.ok(snap && snap.gitTreeOid && snap.gitHeadOid);

    // Mutate worktree AND stage a change in real .git/index
    writeFileSync(join(fx.cwdDir, "a.txt"), "v2\n");
    rmSync(join(fx.cwdDir, "before_untracked.txt"));
    writeFileSync(join(fx.cwdDir, "created_after.txt"), "junk\n");
    mkdirSync(join(fx.cwdDir, "sub"), { recursive: true });
    writeFileSync(join(fx.cwdDir, "sub", "nested.txt"), "junk2\n");
    git(["add", "a.txt"]);
    assert.equal(git(["diff", "--cached", "--name-only"]), "a.txt");

    await mod.restoreGitTree(fx.cwdDir, snap.gitTreeOid, snap.gitHeadOid);
    assert.equal(readFileSync(join(fx.cwdDir, "a.txt"), "utf8"), "v1\n");
    assert.equal(readFileSync(join(fx.cwdDir, "before_untracked.txt"), "utf8"), "u1\n");
    assert.equal(existsSync(join(fx.cwdDir, "created_after.txt")), false);
    assert.equal(existsSync(join(fx.cwdDir, "sub")), false);
    assert.equal(existsSync(join(fx.cwdDir, "ignored.log")), true);
    assert.equal(git(["diff", "--cached", "--name-only"]), "a.txt", "real index must stay untouched");

    // Moving HEAD causes restoreGitTree to refuse safely
    writeFileSync(join(fx.cwdDir, "a.txt"), "v3-committed\n");
    git(["add", "a.txt"]);
    git(["commit", "-m", "newer"]);
    await assert.rejects(
      () => mod.restoreGitTree(fx.cwdDir, snap.gitTreeOid, snap.gitHeadOid),
      /HEAD moved since checkpoint/,
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("provider wrapper handles live turns, internal continuations, multi-chunk replays before session.opened, capabilities gating, and session.revert", async () => {
  const fx = createEnvFixture();
  try {
    const convId = "22222222-3333-4444-8555-666666666666";
    const dbPath = join(fx.convDir, `${convId}.db`);
    let db = new DatabaseSync(dbPath);
    db.exec("PRAGMA page_size = 32768;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, val TEXT NOT NULL);");
    db.prepare("INSERT INTO steps (idx, val) VALUES (0, 'initial-session')").run();

    // Init git repo for optional git checkpoint test
    execFileSync("git", ["init"], { cwd: fx.cwdDir });
    execFileSync("git", ["config", "user.email", "mark-yong@users.noreply.github.com"], { cwd: fx.cwdDir });
    execFileSync("git", ["config", "user.name", "mark-yong"], { cwd: fx.cwdDir });
    writeFileSync(join(fx.cwdDir, "code.txt"), "v0\n");
    execFileSync("git", ["add", "code.txt"], { cwd: fx.cwdDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: fx.cwdDir });

    let currentSettings = { ...mod.REWIND_DEFAULTS, captureGitCheckpoints: false };
    const settingsStore = {
      get: () => currentSettings,
      ready: async () => currentSettings,
      onChange: () => () => {},
      dispose: () => {},
    };
    const store = new mod.PageRewindStore({ env: fx.env });

    const forwardedInputs = [];
    let emitInner = () => {};
    let turnCounter = 0;

    const fakeInner = {
      id: "better-paseo-antigravity",
      label: "Better Paseo Antigravity",
      async connect() {
        return {
          version: 1,
          capabilities: ["prompt.message", "session.persistence", "request.cancel"],
          onEvent(listener) {
            emitInner = listener;
            return () => {
              emitInner = () => {};
            };
          },
          async send(input) {
            forwardedInputs.push(input);
            if (input.type === "session.open") {
              if (input.history === "replay") {
                // Replays BEFORE session.opened just like agy acp session/load!
                emitInner({
                  type: "timeline.item",
                  sessionId: input.sessionId,
                  item: {
                    type: "user_message",
                    id: JSON.stringify(["user_message_chunk", "m0"]),
                    messageId: "m0",
                    text: "Turn Zero ",
                  },
                });
                emitInner({
                  type: "timeline.item",
                  sessionId: input.sessionId,
                  item: {
                    type: "user_message",
                    id: JSON.stringify(["user_message_chunk", "m0"]),
                    messageId: "m0",
                    text: "Turn Zero Full",
                  },
                });
                emitInner({
                  type: "timeline.item",
                  sessionId: input.sessionId,
                  item: {
                    type: "user_message",
                    id: "acp-cont-replay",
                    text: "[System Auto-Recovery] continue",
                  },
                });
                emitInner({
                  type: "timeline.item",
                  sessionId: input.sessionId,
                  item: {
                    type: "user_message",
                    id: JSON.stringify(["user_message_chunk", "m2"]),
                    messageId: "m2",
                    text: "Turn Two Full",
                  },
                });
              }
              emitInner({
                type: "session.opened",
                requestId: input.requestId,
                sessionId: input.sessionId,
                capabilities: ["prompt.message", "session.persistence"],
                restoration: "core",
                persistence: { version: 1, data: { sessionId: convId } },
                cwd: input.config.cwd,
              });
              emitInner({
                type: "session.ready",
                requestId: input.requestId,
                sessionId: input.sessionId,
              });
              return;
            }

            if (input.type === "session.prompt") {
              turnCounter += 1;
              const myTurn = `turn-${turnCounter}`;
              // Verify pre-turn DB snapshot has NOT captured the upcoming DB write yet!
              db.prepare("INSERT INTO steps (idx, val) VALUES (?, ?)").run(
                turnCounter,
                `db-after-${input.prompt.clientMessageId}`,
              );
              emitInner({
                type: "timeline.item",
                sessionId: input.sessionId,
                item: {
                  type: "user_message",
                  id: input.prompt.clientMessageId,
                  clientMessageId: input.prompt.clientMessageId,
                  text: input.prompt.input.content[0].text,
                },
              });
              emitInner({
                type: "session.prompt_result",
                sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId,
                result: { type: "turn", turnId: myTurn },
              });
              emitInner({
                type: "session.turn",
                sessionId: input.sessionId,
                turnId: myTurn,
                state: "started",
              });
              emitInner({
                type: "session.turn",
                sessionId: input.sessionId,
                turnId: myTurn,
                state: "completed",
              });
            }
          },
          async close() {},
        };
      },
    };

    const wrapped = mod.wrapProviderWithRewind(fakeInner, { store, settingsStore });

    // Connection with subset of host revert capabilities -> connection caps respect request.capabilities
    const probeConn = await wrapped.connect({
      launch: { command: "/bin/true", args: ["acp"], env: fx.env },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.revert.conversation"],
    });
    assert.ok(probeConn.capabilities.includes("session.revert.conversation"));
    assert.equal(probeConn.capabilities.includes("session.revert.both"), false);
    await probeConn.close();

    // Connection with custom --app-data-dir disables session revert cleanly
    const customEvents = [];
    const customConn = await wrapped.connect({
      launch: { command: "/bin/true", args: ["acp", "--app-data-dir", "/tmp/x"], env: fx.env },
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.persistence",
        "session.revert.conversation",
        "session.revert.both",
      ],
    });
    customConn.onEvent((e) => customEvents.push(e));
    await customConn.send({
      type: "session.open",
      requestId: "open-custom",
      sessionId: "sess-custom",
      config: { cwd: fx.cwdDir, env: {} },
      history: "skip",
    });
    const customOpened = customEvents.find((e) => e.type === "session.opened");
    assert.equal(customOpened.capabilities.includes("session.revert.conversation"), false);
    await customConn.close();

    // Full live + reload session test
    const events = [];
    const conn = await wrapped.connect({
      launch: { command: "/bin/true", args: ["acp", "--disable-telemetry"], env: fx.env },
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.persistence",
        "session.revert.conversation",
        "session.revert.files",
        "session.revert.both",
      ],
    });
    conn.onEvent((e) => events.push(e));

    await conn.send({
      type: "session.open",
      requestId: "req-open-1",
      sessionId: "sess-1",
      config: { cwd: fx.cwdDir, env: {} },
      history: "skip",
    });

    const openedLive = events.find((e) => e.type === "session.opened");
    assert.ok(openedLive.capabilities.includes("session.revert.conversation"));
    assert.equal(openedLive.capabilities.includes("session.revert.both"), false, "git opt-in is off");

    // Send live Turn 0
    await conn.send({
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "c-0",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Turn Zero Full" }] },
      },
    });
    // Simulate internal Recovery continuation prompt arriving between Turn 0 and Turn 2
    emitInner({
      type: "timeline.item",
      sessionId: "sess-1",
      item: {
        type: "user_message",
        id: "antigravity-continuation:1",
        clientMessageId: "antigravity-continuation:1",
        text: "[System Auto-Recovery] continue",
      },
    });
    // Now turn git checkpoints on and modify code.txt before live Turn 2
    currentSettings = { ...currentSettings, captureGitCheckpoints: true };
    writeFileSync(join(fx.cwdDir, "code.txt"), "before-turn-2\n");
    writeFileSync(join(fx.cwdDir, "untracked-before-t2.txt"), "keep\n");

    await conn.send({
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "c-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Turn Two Full" }] },
      },
    });

    // Simulate code modifications during Turn 2
    writeFileSync(join(fx.cwdDir, "code.txt"), "during-turn-2\n");
    writeFileSync(join(fx.cwdDir, "junk-after-t2.txt"), "delete-me\n");

    const liveUserItems = events.filter((e) => e.type === "timeline.item" && e.item.type === "user_message");
    assert.equal(liveUserItems.length, 3);
    assert.equal(liveUserItems[0].item.revertToken.kind, "antigravity-rewind");
    assert.equal(liveUserItems[0].item.revertToken.turnIndex, 0);
    assert.equal(liveUserItems[1].item.revertToken.kind, "antigravity-rewind-missing");
    assert.equal(liveUserItems[1].item.revertToken.turnIndex, 1);
    assert.equal(liveUserItems[2].item.revertToken.kind, "antigravity-rewind");
    assert.equal(liveUserItems[2].item.revertToken.turnIndex, 2);

    // Trigger replay session open in a new session ID ("sess-2") BEFORE session.opened!
    await store.waitForIdle();
    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "req-open-replay",
      sessionId: "sess-2",
      config: { cwd: fx.cwdDir, env: {} },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });

    const openedReplay = events.find((e) => e.type === "session.opened");
    assert.ok(openedReplay.capabilities.includes("session.revert.both"));
    const replayUsers = events.filter((e) => e.type === "timeline.item" && e.item.type === "user_message");
    assert.equal(replayUsers.length, 4, "chunk0-part1, chunk0-part2, continuation, turn2");
    assert.equal(replayUsers[0].item.revertToken.kind, "antigravity-rewind");
    assert.equal(replayUsers[0].item.revertToken.turnIndex, 0);
    assert.deepEqual(
      replayUsers[1].item.revertToken,
      replayUsers[0].item.revertToken,
      "second chunk of same message must reuse turnIndex 0 and same token",
    );
    assert.equal(replayUsers[2].item.revertToken.kind, "antigravity-rewind-missing");
    assert.equal(replayUsers[2].item.revertToken.turnIndex, 1);
    assert.equal(replayUsers[3].item.revertToken.kind, "antigravity-rewind");
    assert.equal(replayUsers[3].item.revertToken.turnIndex, 2);

    const waitForRequestReply = async (requestId, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find((e) => e.requestId === requestId);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      return undefined;
    };

    // Reverting the missing continuation token fails cleanly with request.failed
    await conn.send({
      type: "session.revert",
      requestId: "rev-missing",
      sessionId: "sess-2",
      token: replayUsers[2].item.revertToken,
      scope: "conversation",
    });
    const missingReply = await waitForRequestReply("rev-missing");
    assert.equal(missingReply?.type, "request.failed");

    // Close writable db before reverting, then revert Turn 2 (both)!
    db.close();
    const forwardedBeforeRevert = forwardedInputs.length;
    await conn.send({
      type: "session.revert",
      requestId: "rev-t2",
      sessionId: "sess-2",
      token: replayUsers[3].item.revertToken,
      scope: "both",
    });
    const revReply = await waitForRequestReply("rev-t2");
    assert.equal(revReply?.type, "request.completed", `expected completed, got ${JSON.stringify(revReply)}`);
    assert.equal(forwardedInputs.length, forwardedBeforeRevert, "session.revert must not forward to core.send");

    // Verify DB reverted to before Turn 2 (rows 0 and 1, NOT row 2) and files reverted cleanly!
    const afterDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const vals = afterDb.prepare("SELECT val FROM steps ORDER BY idx ASC").all().map((r) => r.val);
      assert.deepEqual(vals, ["initial-session", "db-after-c-0"]);
    } finally {
      afterDb.close();
    }
    assert.equal(readFileSync(join(fx.cwdDir, "code.txt"), "utf8"), "before-turn-2\n");
    assert.equal(existsSync(join(fx.cwdDir, "untracked-before-t2.txt")), true);
    assert.equal(existsSync(join(fx.cwdDir, "junk-after-t2.txt")), false);

    // Attempting revert during an active turn fails safely
    emitInner({ type: "session.turn", sessionId: "sess-2", turnId: "active-t", state: "started" });
    await conn.send({
      type: "session.revert",
      requestId: "rev-while-busy",
      sessionId: "sess-2",
      token: replayUsers[0].item.revertToken,
      scope: "conversation",
    });
    const busyReply = await waitForRequestReply("rev-while-busy");
    assert.equal(busyReply?.type, "request.failed");
    assert.match(busyReply.error.message, /Stop the active turn/i);

    await conn.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("registerRewind wires settings, storage-stats RPC, prune-storage RPC, and per-session retention", async () => {
  const fx = createEnvFixture();
  try {
    let settingsDef;
    const handlers = new Map();
    let currentSettings = { ...mod.REWIND_DEFAULTS, maxCheckpointsPerSession: 2 };
    let unsubscribed = false;

    const mockServer = {
      registerSettings(def) {
        settingsDef = def;
        return {
          read: async () => ({ status: "ready", revision: "r1", values: currentSettings }),
          subscribe: () => () => {
            unsubscribed = true;
          },
        };
      },
      handle(contract, handler) {
        handlers.set(contract.name, handler);
      },
    };

    const modHandle = mod.registerRewind(mockServer, { env: fx.env });
    assert.equal(settingsDef.id, "native-rewind");
    assert.ok(handlers.has("rewind.storage-stats"));
    assert.ok(handlers.has("rewind.prune-storage"));

    const emptyStats = await handlers.get("rewind.storage-stats")({});
    assert.deepEqual(emptyStats, {
      sessionCount: 0,
      checkpointCount: 0,
      backupCount: 0,
      chunkCount: 0,
      diskBytes: 0,
      logicalBytes: 0,
      dedupRatio: 1,
    });

    const pruneRes = await handlers.get("rewind.prune-storage")({ mode: "all" });
    assert.equal(pruneRes.removedCheckpoints, 0);
    assert.equal(pruneRes.freedBytes, 0);

    // Test per-session retention cap and TTL expiration with a fake store + timestamps.
    const convId = "33333333-4444-4555-8666-777777777777";
    const dbPath = join(fx.convDir, `${convId}.db`);
    const db = createLargeWalDb(dbPath, 4, "cap");
    let nowMs = 1_765_000_000_000;
    const capStore = new mod.PageRewindStore({ env: fx.env, now: () => nowMs });
    const capSettings = { ...mod.REWIND_DEFAULTS, maxCheckpointsPerSession: 2, retentionDays: 5 };
    for (let i = 0; i < 4; i += 1) {
      if (i > 0) appendRows(db, 4 + i, 1, `t${i}`);
      const c = await capStore.capturePreTurnSnapshot(dbPath);
      capStore.bindActiveCheckpointSync(
        convId,
        {
          turnIndex: i,
          promptText: `prompt ${i}`,
          createdAt: new Date(nowMs + i * 1000).toISOString(),
          gitTreeOid: null,
          gitHeadOid: null,
          manifest: c.manifest,
        },
        c.pinId,
        capSettings,
      );
    }
    db.close();
    await capStore.waitForIdle();
    assert.equal(capStore.findActiveCheckpoint(convId, 0), null, "turn 0 capped");
    assert.equal(capStore.findActiveCheckpoint(convId, 1), null, "turn 1 capped");
    assert.ok(capStore.findActiveCheckpoint(convId, 2), "turn 2 kept");
    assert.ok(capStore.findActiveCheckpoint(convId, 3), "turn 3 kept");

    // Advance clock past retentionDays -> expired prune clears remaining 2 checkpoints + chunks.
    nowMs += 6 * 86_400_000;
    const expRes = await capStore.pruneStorage("expired", capSettings);
    assert.equal(expRes.removedCheckpoints, 2);
    assert.equal((await capStore.getStorageStats()).chunkCount, 0);

    modHandle.dispose();
    assert.equal(unsubscribed, true);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

