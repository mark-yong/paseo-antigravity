import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/staged-state.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/page-store.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/provider-wrapper.ts"))};
export * from ${JSON.stringify(join(pluginRoot, "server/rewind/index.ts"))};
`;
const clientBundlePath = join(bundleDir, "client-pill-bundle.mjs");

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

esbuild.buildSync({
  entryPoints: [join(pluginRoot, "client/rewind-staged-pill.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: clientBundlePath,
  nodePaths: [nodeModulesAlias],
});

symlinkSync(join(pluginRoot, "tests/fixture.mjs"), join(bundleDir, "fixture.mjs"));

const mod = await import(serverBundlePath);
const clientPillMod = await import(clientBundlePath);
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
    assert.ok(handlers.has("rewind.staged-state"));
    assert.ok(handlers.has("rewind.cancel-staged"));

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

test("staged conversation rewind defers DB mutation until prompt, supports cancel & reload, and cleans composer pill", async () => {
  const fx = createEnvFixture();
  try {
    const convId = "44444444-5555-4666-8777-888888888888";
    const agentId = "agent-staged-1";
    const workspaceId = "wks_staged_1";
    const dbPath = join(fx.convDir, `${convId}.db`);
    let db = new DatabaseSync(dbPath);
    db.exec("PRAGMA page_size = 32768;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, val TEXT NOT NULL);");
    db.prepare("INSERT INTO steps (idx, val) VALUES (0, 'initial-session')").run();

    execFileSync("git", ["init"], { cwd: fx.cwdDir });
    execFileSync("git", ["config", "user.email", "mark-yong@users.noreply.github.com"], { cwd: fx.cwdDir });
    execFileSync("git", ["config", "user.name", "mark-yong"], { cwd: fx.cwdDir });
    writeFileSync(join(fx.cwdDir, "code.txt"), "file-v0\n");
    execFileSync("git", ["add", "code.txt"], { cwd: fx.cwdDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: fx.cwdDir });

    let nowMs = 1_765_000_000_000;
    const settingsState = { ...mod.REWIND_DEFAULTS, captureGitCheckpoints: true, retentionDays: 7 };
    const stagedRewinds = new mod.StagedRewindRegistry();
    const handlers = new Map();
    const serverMod = mod.registerRewind(
      {
        registerSettings() {
          return {
            read: async () => ({ status: "ready", revision: "r1", values: settingsState }),
            subscribe: () => () => {},
          };
        },
        handle(contract, handler) {
          handlers.set(contract.name, handler);
        },
      },
      { env: fx.env, now: () => nowMs },
    );

    const store = new mod.PageRewindStore({
      env: fx.env,
      now: () => nowMs,
      getProtectedCheckpointIds: () => stagedRewinds.protectedCheckpointIds(),
    });
    const settingsStore = {
      get: () => settingsState,
      ready: async () => settingsState,
      onChange: () => () => {},
      dispose: () => {},
    };

    const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

    const forwardedInputs = [];
    const innerSessions = new Map();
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
              innerSessions.set(input.sessionId, { config: input.config, dbOpen: true });
              if (!db) {
                db = new DatabaseSync(dbPath);
              }
              if (input.history === "replay") {
                const replayItems = [];
                const rows = db.prepare("SELECT idx, val FROM steps ORDER BY idx ASC").all();
                for (const row of rows) {
                  if (row.idx === 0) continue;
                  replayItems.push({ idx: row.idx, val: row.val });
                }
                for (const r of replayItems) {
                  const turnIdx = r.idx - 1;
                  const text = `Turn ${turnIdx}`;
                  if (turnIdx === 0) {
                    emitInner({
                      type: "timeline.item",
                      sessionId: input.sessionId,
                      item: {
                        type: "user_message",
                        id: `replay-u-${turnIdx}`,
                        messageId: `m-${turnIdx}`,
                        text: "Turn ",
                      },
                    });
                  }
                  emitInner({
                    type: "timeline.item",
                    sessionId: input.sessionId,
                    item: {
                      type: "user_message",
                      id: `replay-u-${turnIdx}`,
                      messageId: `m-${turnIdx}`,
                      text,
                    },
                  });
                  emitInner({
                    type: "timeline.item",
                    sessionId: input.sessionId,
                    item: {
                      type: "assistant_message",
                      id: `replay-a-${turnIdx}`,
                      text: `Reply ${turnIdx}`,
                    },
                  });
                  emitInner({
                    type: "session.usage",
                    sessionId: input.sessionId,
                    usage: { inputTokens: 100 + turnIdx, outputTokens: 10 },
                  });
                }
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
                type: "session.config",
                sessionId: input.sessionId,
                config: {
                  model: input.config.model,
                  mode: input.config.mode,
                  models: [],
                  modes: [],
                  thinkingOptions: [],
                },
              });
              emitInner({
                type: "session.ready",
                requestId: input.requestId,
                sessionId: input.sessionId,
              });
              return;
            }

            if (input.type === "session.close") {
              innerSessions.delete(input.sessionId);
              if (db) {
                db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
                db.close();
                db = null;
              }
              emitInner({ type: "session.closed", sessionId: input.sessionId });
              emitInner({ type: "request.completed", requestId: input.requestId });
              return;
            }

            if (input.type === "session.configure") {
              emitInner({ type: "request.completed", requestId: input.requestId });
              return;
            }

            if (input.type === "session.interrupt" || input.type === "session.can_stop_runtime") {
              if (input.type === "session.can_stop_runtime") {
                emitInner({
                  type: "session.can_stop_runtime",
                  requestId: input.requestId,
                  sessionId: input.sessionId,
                  canStop: true,
                });
              } else {
                emitInner({ type: "request.completed", requestId: input.requestId });
              }
              return;
            }

            if (input.type === "session.prompt") {
              turnCounter += 1;
              const promptText = input.prompt.input.content[0].text;
              const stepIdx =
                promptText === "Turn 0"
                  ? 1
                  : promptText === "Turn 1"
                    ? 2
                    : promptText === "Turn 2"
                      ? 3
                      : 2;
              db.prepare("INSERT OR REPLACE INTO steps (idx, val) VALUES (?, ?)").run(
                stepIdx,
                `db-${input.prompt.clientMessageId}`,
              );
              const myTurn = `turn-${turnCounter}`;
              emitInner({
                type: "timeline.item",
                sessionId: input.sessionId,
                item: {
                  type: "user_message",
                  id: input.prompt.clientMessageId,
                  clientMessageId: input.prompt.clientMessageId,
                  text: promptText,
                },
              });
              emitInner({
                type: "timeline.item",
                sessionId: input.sessionId,
                item: {
                  type: "assistant_message",
                  id: `a-${input.prompt.clientMessageId}`,
                  text: `Reply ${promptText}`,
                },
              });
              emitInner({
                type: "session.prompt_result",
                sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId,
                result: { type: "turn", turnId: myTurn },
              });
              emitInner({ type: "session.turn", sessionId: input.sessionId, turnId: myTurn, state: "started" });
              emitInner({ type: "session.turn", sessionId: input.sessionId, turnId: myTurn, state: "completed" });
            }
          },
          async close() {
            if (db) {
              db.close();
              db = null;
            }
          },
        };
      },
    };

    const wrapped = mod.wrapProviderWithRewind(fakeInner, {
      store,
      settingsStore,
      stagedRewinds,
    });

    const events = [];
    const waitForRequestReply = async (requestId, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find((e) => e.requestId === requestId);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      return undefined;
    };

    const conn = await wrapped.connect({
      launch: { command: "/bin/true", args: ["acp"], env: fx.env },
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.persistence",
        "session.configure",
        "session.revert.conversation",
        "session.revert.files",
        "session.revert.both",
      ],
    });
    conn.onEvent((e) => events.push(e));

    // Open session with Paseo agent & workspace identity in env
    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "sess-live-1",
      config: {
        cwd: fx.cwdDir,
        env: { PASEO_AGENT_ID: agentId, PASEO_WORKSPACE_ID: workspaceId },
        model: "model-initial",
        mode: "default",
      },
      history: "skip",
    });

    for (let i = 0; i < 3; i += 1) {
      nowMs += 5_000;
      writeFileSync(join(fx.cwdDir, "code.txt"), `file-turn-${i}\n`);
      await conn.send({
        type: "session.prompt",
        sessionId: "sess-live-1",
        prompt: {
          clientMessageId: `c-${i}`,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: `Turn ${i}` }] },
        },
      });
    }
    await store.waitForIdle();

    const liveUserItems = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    assert.equal(liveUserItems.length, 3);
    assert.equal(store.loadSessionIndexSync(convId).lastKnownTurnCount, 3);

    // Flush WAL so raw .db SHA-256 reflects all committed rows, then record hash before staging.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const dbHashBeforeStage = sha256File(dbPath);
    const forwardedBeforeStage = forwardedInputs.length;

    // 1. Stage conversation rewind at Turn 2 (no DB write!)
    const stagedUpdates = [];
    const unsubStaged = stagedRewinds.subscribe((items) => stagedUpdates.push(items));

    await conn.send({
      type: "session.revert",
      requestId: "stage-t2",
      sessionId: "sess-live-1",
      token: liveUserItems[2].item.revertToken,
      scope: "conversation",
    });
    const stageReply = await waitForRequestReply("stage-t2");
    assert.equal(stageReply?.type, "request.completed");
    assert.equal(forwardedInputs.length, forwardedBeforeStage, "staging must not touch core");
    assert.equal(sha256File(dbPath), dbHashBeforeStage, "staging must leave live DB byte-identical");
    assert.equal(stagedUpdates.length, 1);
    assert.equal(stagedUpdates[0][0].agentId, agentId);
    assert.equal(stagedUpdates[0][0].workspaceId, workspaceId);
    assert.equal(stagedUpdates[0][0].targetTurnIndex, 2);
    assert.equal(stagedUpdates[0][0].rewoundText, "Turn 2");
    assert.equal((await store.getStorageStats()).backupCount, 0);

    // Simulate Paseo reopen with history: "replay" -> must filter out Turn 2+!
    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "reopen-staged-t2",
      sessionId: "sess-replay-t2",
      config: {
        cwd: fx.cwdDir,
        env: { PASEO_AGENT_ID: agentId, PASEO_WORKSPACE_ID: workspaceId },
      },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });

    const replayUsersT2 = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    const replayAssistantsT2 = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message",
    );
    const replayUsagesT2 = events.filter((e) => e.type === "session.usage");
    assert.deepEqual(
      replayUsersT2.map((e) => e.item.text),
      ["Turn ", "Turn 0", "Turn 1"],
      "Turn 2 user message must be suppressed",
    );
    assert.deepEqual(
      replayAssistantsT2.map((e) => e.item.text),
      ["Reply 0", "Reply 1"],
      "Turn 2 assistant reply must be suppressed",
    );
    assert.equal(replayUsagesT2.length, 2, "Turn 2 usage must be suppressed");
    assert.equal(
      store.loadSessionIndexSync(convId).lastKnownTurnCount,
      3,
      "session.ready during staged replay must not clobber lastKnownTurnCount",
    );

    // 2. Re-stage earlier to Turn 1 while Turn 2 was staged
    await conn.send({
      type: "session.revert",
      requestId: "stage-t1",
      sessionId: "sess-replay-t2",
      token: replayUsersT2[2].item.revertToken,
      scope: "conversation",
    });
    assert.equal((await waitForRequestReply("stage-t1"))?.type, "request.completed");
    assert.equal(stagedRewinds.get(convId)?.targetTurnIndex, 1);

    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "reopen-staged-t1",
      sessionId: "sess-replay-t1",
      config: {
        cwd: fx.cwdDir,
        env: { PASEO_AGENT_ID: agentId, PASEO_WORKSPACE_ID: workspaceId },
      },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });
    const replayUsersT1 = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    assert.deepEqual(
      replayUsersT1.map((e) => e.item.text),
      ["Turn ", "Turn 0"],
    );

    // 3. Test retention protection for staged checkpoint, then Cancel & full reload
    nowMs += 10 * 86_400_000;
    await store.pruneStorage("expired", settingsState);
    assert.ok(
      store.findActiveCheckpoint(convId, 1),
      "staged checkpoint must be protected from expired retention pruning",
    );

    // Cancel staged rewind and verify full history replays back
    const canceled = stagedRewinds.delete(convId);
    assert.ok(canceled);
    assert.equal(canceled.rewoundText, "Turn 1");
    store.releasePinnedManifest(canceled.pinId);

    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "reopen-canceled",
      sessionId: "sess-replay-full",
      config: {
        cwd: fx.cwdDir,
        env: { PASEO_AGENT_ID: agentId, PASEO_WORKSPACE_ID: workspaceId },
      },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });
    const fullUsersAfterCancel = events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    assert.deepEqual(
      fullUsersAfterCancel.map((e) => e.item.text),
      ["Turn ", "Turn 0", "Turn 1", "Turn 2"],
    );
    assert.equal(sha256File(dbPath), dbHashBeforeStage, "canceled rewind never modified DB");

    // 4. Test pure helper + client pill controller + server RPC cancel wiring
    assert.equal(mod.shouldClearComposerOnCancel("Turn 1", "Turn 1"), true);
    assert.equal(mod.shouldClearComposerOnCancel("Turn 1 edited", "Turn 1"), false);
    assert.equal(mod.shouldClearComposerOnCancel("prior draft", "Turn 1"), false);
    assert.equal(mod.shouldClearComposerOnCancel("anything", null), false);

    let subCb;
    const pillCalls = [];
    const pillUpdates = [];
    const pillRemovals = [];
    const reloadedAgents = [];
    let composerPrompt = "Turn 1";
    let registeredSlash;
    const mockClient = {
      paseo: {
        agents: {
          ref(id) {
            return {
              async reload() {
                reloadedAgents.push(id);
                return null;
              },
            };
          },
        },
      },
      subscribe(_contract, _input, onEvent) {
        subCb = onEvent;
        return () => {};
      },
      addComposerPill(contrib) {
        pillCalls.push(contrib);
        return {
          update(patch) {
            pillUpdates.push(patch);
          },
          remove() {
            pillRemovals.push(contrib.id);
          },
        };
      },
      addSlashCommand(cmd) {
        registeredSlash = cmd;
        return () => {};
      },
      composers() {
        return [
          {
            prompt: composerPrompt,
            setPrompt(next) {
              composerPrompt = next;
            },
          },
        ];
      },
      async rpc(_contract, input) {
        assert.equal(input.agentId, agentId);
        return { canceled: true, rewoundText: "Turn 1" };
      },
    };
    const cleanupPill = clientPillMod.registerStagedRewindPill(mockClient);
    subCb({
      items: [
        {
          agentId,
          workspaceId,
          conversationId: convId,
          checkpointId: "cp-1",
          targetTurnIndex: 1,
          rewoundText: "Turn 1",
          stagedAt: new Date(nowMs).toISOString(),
        },
      ],
    });
    assert.equal(pillCalls.length, 1);
    assert.equal(pillCalls[0].button.label, "Cancel rewind (turn #2)");
    await pillCalls[0].button.behavior.onPress();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(composerPrompt, "", "unedited rewound text cleared on cancel");
    assert.deepEqual(reloadedAgents, [agentId]);

    // Edited composer prompt stays untouched when /cancel-rewind runs
    composerPrompt = "my custom draft";
    await registeredSlash.onSubmit({ agent: { id: agentId } });
    assert.equal(composerPrompt, "my custom draft");
    subCb({ items: [] });
    assert.deepEqual(pillRemovals, [`staged-rewind-${agentId}`]);
    cleanupPill();

    // Verify server RPC & subscription handler wiring via registerRewind
    const pushedEvents = [];
    const abortCtrl = new AbortController();
    const subReturn = handlers.get("rewind.staged-state")(
      {},
      {
        signal: abortCtrl.signal,
        push: async (ev) => pushedEvents.push(ev),
      },
    );
    assert.equal(subReturn, undefined, "subscription handler must be synchronous returning void");
    assert.deepEqual(pushedEvents, [{ items: [] }]);
    abortCtrl.abort();
    assert.deepEqual(await handlers.get("rewind.cancel-staged")({ agentId }), {
      canceled: false,
      rewoundText: null,
    });

    // 5. Stage Turn 1 on fresh reopened session, configure model/mode, test failing-first commit-on-send, then real commit-on-send
    const cpAfterPrune = store.findActiveCheckpoint(convId, 0);
    assert.equal(cpAfterPrune, null, "expired prune removed old unstaged Turn 0/2 while preserving Turn 1");
    const cp1Kept = store.findActiveCheckpoint(convId, 1);
    assert.ok(cp1Kept, "Turn 1 stayed protected and restorable");

    const tok1 = {
      kind: "antigravity-rewind",
      conversationId: convId,
      checkpointId: cp1Kept.id,
      turnIndex: 1,
    };
    await conn.send({
      type: "session.revert",
      requestId: "stage-for-commit",
      sessionId: "sess-replay-full",
      token: tok1,
      scope: "conversation",
    });
    assert.equal((await waitForRequestReply("stage-for-commit"))?.type, "request.completed");

    // Reopen session staged at Turn 1
    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "reopen-before-commit",
      sessionId: "sess-commit",
      config: {
        cwd: fx.cwdDir,
        env: { PASEO_AGENT_ID: agentId, PASEO_WORKSPACE_ID: workspaceId },
        model: "model-before",
        mode: "default",
      },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });

    // Change model & mode while staged -> must carry across internal history: "skip" reopen!
    await conn.send({
      type: "session.configure",
      requestId: "cfg-while-staged",
      sessionId: "sess-commit",
      changes: { model: "model-updated", mode: "plan" },
    });

    // 5a. Failing-first commit-on-send: corrupt a chunk in cp1Kept before sending prompt!
    const badHash = cp1Kept.manifest.pages[cp1Kept.manifest.pages.length - 1];
    const badPath = join(store.rootDir, "chunks", badHash.slice(0, 2), `${badHash}.z`);
    const savedBadChunk = readFileSync(badPath);
    writeFileSync(badPath, Buffer.from("bad-chunk"));
    const inputsBeforeFailedPrompt = forwardedInputs.length;

    await assert.rejects(
      () =>
        conn.send({
          type: "session.prompt",
          sessionId: "sess-commit",
          prompt: {
            clientMessageId: "c-should-fail",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Should fail" }] },
          },
        }),
      /Corrupt compressed chunk|hash mismatch/i,
    );
    assert.equal(
      forwardedInputs.length,
      inputsBeforeFailedPrompt,
      "corrupt chunk fails BEFORE closing inner session or forwarding prompt",
    );
    assert.ok(stagedRewinds.get(convId), "failed commit keeps staged rewind intact");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM steps").get().c, 4, "DB untouched on failed commit");

    // Restore chunk and verify real commit-on-send!
    writeFileSync(badPath, savedBadChunk);
    events.length = 0;
    forwardedInputs.length = 0;

    nowMs += 1000;
    await conn.send({
      type: "session.prompt",
      sessionId: "sess-commit",
      prompt: {
        clientMessageId: "c-replacement-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Replacement 1" }] },
      },
    });
    await store.waitForIdle();

    // Verify exact inner lifecycle: close("sess-commit") -> open(newInnerId, history:"skip", updated model/mode) -> prompt(newInnerId)
    assert.equal(forwardedInputs.length, 3);
    assert.equal(forwardedInputs[0].type, "session.close");
    assert.equal(forwardedInputs[0].sessionId, "sess-commit");
    assert.equal(forwardedInputs[1].type, "session.open");
    assert.notEqual(forwardedInputs[1].sessionId, "sess-commit");
    assert.equal(forwardedInputs[1].history, "skip");
    assert.equal(forwardedInputs[1].config.model, "model-updated");
    assert.equal(forwardedInputs[1].config.mode, "plan");
    assert.equal(forwardedInputs[2].type, "session.prompt");
    assert.equal(forwardedInputs[2].sessionId, forwardedInputs[1].sessionId);

    const newInnerId = forwardedInputs[1].sessionId;
    assert.equal(
      events.some((e) => e.sessionId === newInnerId),
      false,
      "innerSessionId must never leak to outer events",
    );
    assert.equal(
      events.filter((e) => e.type === "session.opened" || e.type === "session.ready").length,
      0,
      "internal reopen events must be hidden from Paseo",
    );

    const replacementUser = events.find(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    assert.equal(replacementUser?.sessionId, "sess-commit");
    assert.equal(replacementUser?.item.revertToken.turnIndex, 1);

    // Verify DB now has initial-session (idx 0), Turn 0 (idx 1), Replacement 1 (idx 2) - NO Turn 1 old / Turn 2!
    const finalRows = db.prepare("SELECT idx, val FROM steps ORDER BY idx ASC").all();
    assert.deepEqual(
      finalRows.map((r) => r.val),
      ["initial-session", "db-c-0", "db-c-replacement-1"],
    );
    assert.equal((await store.getStorageStats()).backupCount, 1);
    assert.equal(stagedRewinds.get(convId), undefined);

    // 6. Verify files leaves staged rewind intact & both clears it
    await conn.send({
      type: "session.revert",
      requestId: "stage-rep-1",
      sessionId: "sess-commit",
      token: replacementUser.item.revertToken,
      scope: "conversation",
    });
    assert.equal((await waitForRequestReply("stage-rep-1"))?.type, "request.completed");
    assert.ok(stagedRewinds.get(convId));

    // Modify file on disk and revert files-only to Replacement 1's snapshot (reverts file while keeping staged rewind!)
    const repCp = store.findCheckpointById(convId, replacementUser.item.revertToken.checkpointId);
    assert.ok(repCp?.gitTreeOid);
    writeFileSync(join(fx.cwdDir, "code.txt"), "dirty-v2\n");
    await conn.send({
      type: "session.revert",
      requestId: "rev-files-only",
      sessionId: "sess-commit",
      token: replacementUser.item.revertToken,
      scope: "files",
    });
    assert.equal((await waitForRequestReply("rev-files-only"))?.type, "request.completed");
    assert.equal(readFileSync(join(fx.cwdDir, "code.txt"), "utf8"), "file-turn-2\n");
    assert.ok(stagedRewinds.get(convId), "scope: files must keep staged conversation rewind");

    // Immediate scope: "both" clears prior staged conversation rewind and restores DB + files
    writeFileSync(join(fx.cwdDir, "code.txt"), "dirty-before-both\n");
    await conn.send({
      type: "session.revert",
      requestId: "rev-both-clears-staged",
      sessionId: "sess-commit",
      token: replacementUser.item.revertToken,
      scope: "both",
    });
    assert.equal((await waitForRequestReply("rev-both-clears-staged"))?.type, "request.completed");
    assert.equal(stagedRewinds.get(convId), undefined, "scope: both clears staged rewind");
    assert.equal(readFileSync(join(fx.cwdDir, "code.txt"), "utf8"), "file-turn-2\n");

    // Also verify registerRewind pruneStorage("all") clears any active staged rewind cleanly via RPC handler
    const regEvents = [];
    const regAbort = new AbortController();
    handlers.get("rewind.staged-state")(
      {},
      {
        signal: regAbort.signal,
        push: async (ev) => regEvents.push(ev),
      },
    );
    await handlers.get("rewind.prune-storage")({ mode: "all" });
    regAbort.abort();
    assert.equal(regEvents[0].items.length, 0);

    // Verify subsequent session.can_stop_runtime and session.close forward to newInnerId and remap back to sess-commit
    forwardedInputs.length = 0;
    await conn.send({
      type: "session.can_stop_runtime",
      requestId: "can-stop-1",
      sessionId: "sess-commit",
    });
    assert.equal(forwardedInputs[0].sessionId, newInnerId);
    assert.equal(events.find((e) => e.requestId === "can-stop-1")?.sessionId, "sess-commit");

    forwardedInputs.length = 0;
    await conn.send({
      type: "session.close",
      requestId: "close-outer",
      sessionId: "sess-commit",
    });
    assert.equal(forwardedInputs[0].sessionId, newInnerId);
    assert.equal(
      events.some((e) => e.type === "session.closed" && e.sessionId === "sess-commit"),
      true,
    );

    unsubStaged();
    serverMod.dispose();
    await conn.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("split-brain guard detects non-empty .pb alongside 0-step .db on live prompt, resume, and restore", async () => {
  const fx = createEnvFixture();
  try {
    const convId = "55555555-6666-4777-8888-999999999999";
    const dbPath = join(fx.convDir, `${convId}.db`);
    const pbPath = join(fx.convDir, `${convId}.pb`);
    assert.equal(mod.resolveConversationPbPath(convId, { env: fx.env }), pbPath);

    // Create a hollow 0-step SQLite DB (exactly like agy after schema-init lock failure).
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA page_size = 32768;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, data TEXT NOT NULL);");

    let nowMs = 1_765_000_000_000;
    const settingsState = { ...mod.REWIND_DEFAULTS, captureGitCheckpoints: false };
    const settingsStore = {
      get: () => settingsState,
      ready: async () => settingsState,
      onChange: () => () => {},
      dispose: () => {},
    };
    const store = new mod.PageRewindStore({ env: fx.env, now: () => nowMs });

    let emitInner = () => {};
    let turnNum = 0;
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
            if (input.type === "session.open") {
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
              turnNum += 1;
              // Simulate agy falling back to .pb on Turn 0 while leaving .db at 0 steps.
              writeFileSync(pbPath, Buffer.from(`proto-payload-turn-${turnNum}`));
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
                result: { type: "turn", turnId: `t-${turnNum}` },
              });
              emitInner({ type: "session.turn", sessionId: input.sessionId, turnId: `t-${turnNum}`, state: "started" });
              emitInner({ type: "session.turn", sessionId: input.sessionId, turnId: `t-${turnNum}`, state: "completed" });
            }
          },
          async close() {},
        };
      },
    };

    const wrapped = mod.wrapProviderWithRewind(fakeInner, { store, settingsStore });
    const events = [];
    const waitForRequestReply = async (requestId, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find((e) => e.requestId === requestId);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 15));
      }
      return undefined;
    };

    const conn = await wrapped.connect({
      launch: { command: "/bin/true", args: ["acp"], env: fx.env },
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.persistence",
        "session.revert.conversation",
        "session.revert.both",
      ],
    });
    conn.onEvent((e) => events.push(e));

    // 1. Fresh session: .pb does not exist yet on Turn 0 -> Turn 0 captures 0-step DB, then writes .pb.
    await conn.send({
      type: "session.open",
      requestId: "sb-open-1",
      sessionId: "sb-sess-1",
      config: { cwd: fx.cwdDir, env: {} },
      history: "skip",
    });
    await conn.send({
      type: "session.prompt",
      sessionId: "sb-sess-1",
      prompt: {
        clientMessageId: "sb-c0",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Turn 0 in pb" }] },
      },
    });
    await store.waitForIdle();
    const cp0 = store.findActiveCheckpoint(convId, 0);
    assert.ok(cp0, "Turn 0 captured before .pb existed");

    // 2. Turn 1: .pb now exists while .db STILL has 0 steps -> guard skips checkpoint & emits warning notice!
    events.length = 0;
    await conn.send({
      type: "session.prompt",
      sessionId: "sb-sess-1",
      prompt: {
        clientMessageId: "sb-c1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Turn 1 in pb" }] },
      },
    });
    await store.waitForIdle();
    const t1User = events.find((e) => e.type === "timeline.item" && e.item.type === "user_message");
    assert.equal(t1User?.item.revertToken?.kind, "antigravity-rewind-missing");
    assert.equal(store.findActiveCheckpoint(convId, 1), null, "must not bind hollow Turn 1 checkpoint");
    const sbNotice = events.find((e) => e.type === "session.notice" && e.notice.severity === "warning");
    assert.ok(sbNotice, "expected split-brain warning session.notice");
    assert.match(sbNotice.notice.title, /split-brain/i);

    // Attempting session.revert on the split-brain session fails cleanly.
    await conn.send({
      type: "session.revert",
      requestId: "sb-rev-1",
      sessionId: "sb-sess-1",
      token: { kind: "antigravity-rewind", conversationId: convId, checkpointId: cp0.id, turnIndex: 0 },
      scope: "conversation",
    });
    const revFail = await waitForRequestReply("sb-rev-1");
    assert.equal(revFail?.type, "request.failed");
    assert.match(revFail.error.message, /split-brain/i);

    // 3. Resume session with persistence: detects split-brain on open, omits revert caps, preserves lastKnownTurnCount, emits notice.
    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "sb-open-resume",
      sessionId: "sb-sess-resume",
      config: { cwd: fx.cwdDir, env: {} },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });
    const resumedOpened = events.find((e) => e.type === "session.opened");
    assert.equal(
      resumedOpened.capabilities.includes("session.revert.conversation"),
      false,
      "split-brain resumed session must not advertise conversation revert",
    );
    const resumeNotice = events.find((e) => e.type === "session.notice" && e.notice.severity === "warning");
    assert.ok(resumeNotice, "expected split-brain warning notice on resume");
    assert.equal(
      store.loadSessionIndexSync(convId).lastKnownTurnCount,
      1,
      "resume into hollow DB must not zero out lastKnownTurnCount",
    );

    // 4. Direct commitConversationRestore also refuses restoring a 0-step checkpoint while .pb exists.
    db.close();
    await assert.rejects(
      () =>
        store.commitConversationRestore({
          conversationId: convId,
          checkpointId: cp0.id,
          liveDbPath: dbPath,
          cwd: fx.cwdDir,
          settings: settingsState,
        }),
      /split-brain/i,
    );

    // 5. Once .db has real steps (>0) even with stale .pb present, snapshots & restores work normally.
    const dbRecovered = new DatabaseSync(dbPath);
    dbRecovered.prepare("INSERT INTO steps (idx, data) VALUES (0, 'post-reset-0')").run();
    const capRecovered = await store.capturePreTurnSnapshot(dbPath);
    const cpRecovered = store.bindActiveCheckpointSync(
      convId,
      {
        turnIndex: 1,
        promptText: "Post-reset turn",
        createdAt: new Date(nowMs + 5000).toISOString(),
        gitTreeOid: null,
        gitHeadOid: null,
        manifest: capRecovered.manifest,
      },
      capRecovered.pinId,
      settingsState,
    );
    dbRecovered.prepare("INSERT INTO steps (idx, data) VALUES (1, 'post-reset-1')").run();
    dbRecovered.close();
    await store.waitForIdle();

    const restored = await store.commitConversationRestore({
      conversationId: convId,
      checkpointId: cpRecovered.id,
      liveDbPath: dbPath,
      cwd: fx.cwdDir,
      settings: settingsState,
    });
    assert.equal(restored.restored.id, cpRecovered.id);
    assert.equal(readStepCountAndLast(dbPath).count, 1);

    await conn.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("replay turn-count drop guard preserves lastKnownTurnCount and prior checkpoints when unstaged replay returns fewer turns", async () => {
  const fx = createEnvFixture();
  try {
    const convId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const dbPath = join(fx.convDir, `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA page_size = 32768;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, val TEXT NOT NULL);");
    db.prepare("INSERT INTO steps (idx, val) VALUES (0, 'step-0')").run();

    const settingsState = { ...mod.REWIND_DEFAULTS, captureGitCheckpoints: false };
    const settingsStore = {
      get: () => settingsState,
      ready: async () => settingsState,
      onChange: () => () => {},
      dispose: () => {},
    };
    const store = new mod.PageRewindStore({ env: fx.env });

    let emitInner = () => {};
    let turnNum = 0;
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
            if (input.type === "session.open") {
              // On replay, emit ZERO user_message items (simulating an unexpected empty replay).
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
              turnNum += 1;
              db.prepare("INSERT OR REPLACE INTO steps (idx, val) VALUES (?, ?)").run(turnNum, `val-${turnNum}`);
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
                result: { type: "turn", turnId: `rt-${turnNum}` },
              });
              emitInner({ type: "session.turn", sessionId: input.sessionId, turnId: `rt-${turnNum}`, state: "started" });
              emitInner({ type: "session.turn", sessionId: input.sessionId, turnId: `rt-${turnNum}`, state: "completed" });
            }
          },
          async close() {},
        };
      },
    };

    const wrapped = mod.wrapProviderWithRewind(fakeInner, { store, settingsStore });
    const events = [];
    const conn = await wrapped.connect({
      launch: { command: "/bin/true", args: ["acp"], env: fx.env },
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.revert.conversation"],
    });
    conn.onEvent((e) => events.push(e));

    // Record 2 live turns -> lastKnownTurnCount = 2, active checkpoints 0 and 1.
    await conn.send({
      type: "session.open",
      requestId: "rd-open-1",
      sessionId: "rd-sess-1",
      config: { cwd: fx.cwdDir, env: {} },
      history: "skip",
    });
    for (let i = 0; i < 2; i += 1) {
      await conn.send({
        type: "session.prompt",
        sessionId: "rd-sess-1",
        prompt: {
          clientMessageId: `rd-c-${i}`,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: `Live turn ${i}` }] },
        },
      });
    }
    await store.waitForIdle();
    const cp0Before = store.findActiveCheckpoint(convId, 0);
    const cp1Before = store.findActiveCheckpoint(convId, 1);
    assert.ok(cp0Before && cp1Before);
    assert.equal(store.loadSessionIndexSync(convId).lastKnownTurnCount, 2);

    // Reopen with history: "replay" where inner replays 0 turns -> guard must preserve index & checkpoints!
    events.length = 0;
    await conn.send({
      type: "session.open",
      requestId: "rd-open-replay",
      sessionId: "rd-sess-replay",
      config: { cwd: fx.cwdDir, env: {} },
      persistence: { version: 1, data: { sessionId: convId } },
      history: "replay",
    });
    await store.waitForIdle();

    assert.equal(
      store.loadSessionIndexSync(convId).lastKnownTurnCount,
      2,
      "empty unstaged replay must not clobber lastKnownTurnCount to 0",
    );
    const dropNotice = events.find((e) => e.type === "session.notice" && e.notice.severity === "warning");
    assert.ok(dropNotice, "expected warning notice on unexpected replay turn-count drop");

    // Sending a prompt in the degraded session must NOT clobber cp0/cp1 at turnIndex 0!
    events.length = 0;
    await conn.send({
      type: "session.prompt",
      sessionId: "rd-sess-replay",
      prompt: {
        clientMessageId: "rd-c-after-drop",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Prompt after empty replay" }] },
      },
    });
    await store.waitForIdle();

    const afterUser = events.find((e) => e.type === "timeline.item" && e.item.type === "user_message");
    assert.equal(afterUser?.item.revertToken?.kind, "antigravity-rewind-missing");
    assert.equal(store.findActiveCheckpoint(convId, 0)?.id, cp0Before.id, "cp0 must remain intact");
    assert.equal(store.findActiveCheckpoint(convId, 1)?.id, cp1Before.id, "cp1 must remain intact");
    assert.equal(store.loadSessionIndexSync(convId).lastKnownTurnCount, 2);

    db.close();
    await conn.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

