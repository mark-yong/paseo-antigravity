import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import type {
  PluginServerContext,
  PluginSettings,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import type { SettingsDefinition } from "@getpaseo/plugin";
import contribute from "../index.server.ts";
import { REWIND_DEFAULTS } from "../shared/rewind.ts";
import {
  MCP_LAZY_PROXY_DEFAULTS,
  STALL_RECOVERY_DEFAULTS,
  USAGE_QUOTA_DEFAULTS,
  type usageQuotaSettingsSchema,
} from "../shared/settings.ts";

test("registers configured providers with shared settings and owner-scoped usage", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "antigravity-home-"));
  const previous = process.env.PASEO_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.PASEO_HOME = home;
  const names = ["alpha", "build-bot", "demo-1", "lab", "qa", "research", "work-42"];
  const ids = names.map(name => "better-paseo-antigravity-" + name);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { providers: Object.fromEntries(ids.map(id => [id, { label: "Host override" }])) },
  }));
  const providers: ProviderRegistration[] = [];
  const usageSources: UsageSourceRegistration[] = [];
  const registeredSettings: SettingsDefinition[] = [];
  let unsubscribed = 0;
  let emitUsageState:
    | ((state: PluginSettingsState<typeof usageQuotaSettingsSchema>) => void)
    | undefined;

  const server = new Proxy(
    {
      registerSettings(definition: SettingsDefinition) {
        registeredSettings.push(definition);
        const defaults =
          definition.id === "usage-quota"
            ? { ...USAGE_QUOTA_DEFAULTS }
            : definition.id === "mcp-lazy-proxy"
              ? { ...MCP_LAZY_PROXY_DEFAULTS }
              : definition.id === "native-rewind"
                ? { ...REWIND_DEFAULTS }
                : { ...STALL_RECOVERY_DEFAULTS };
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev-1",
            values: defaults,
          }),
          subscribe: (listener: (state: unknown) => void) => {
            if (definition.id === "usage-quota") {
              emitUsageState = listener as typeof emitUsageState;
            }
            return () => {
              unsubscribed++;
            };
          },
        } as unknown as PluginSettings<typeof definition.schema>;
      },
      registerProvider(registration: ProviderRegistration) {
        providers.push(registration);
      },
      registerUsageSource(registration: UsageSourceRegistration) {
        usageSources.push(registration);
      },
      handle() {},
    },
    {
      get(target, key) {
        assert.ok(
          key === "registerProvider" ||
            key === "registerSettings" ||
            key === "registerUsageSource" ||
            key === "handle",
          `unexpected plugin contribution: ${String(key)}`,
        );
        return Reflect.get(target, key);
      },
    },
  ) as unknown as PluginServerContext;

  const cleanup = contribute(server);
  assert.deepEqual(
    registeredSettings.map((s) => ({ id: s.id, scope: s.scope, version: s.version })),
    [
      { id: "stall-recovery", scope: "host", version: 1 },
      { id: "usage-quota", scope: "host", version: 1 },
      { id: "mcp-lazy-proxy", scope: "host", version: 1 },
      { id: "native-rewind", scope: "host", version: 1 },
    ],
  );

  assert.equal(providers.length, 1 + ids.length);
  const registration = providers[0]!;
  assert.equal(registration.id, "better-paseo-antigravity");
  assert.equal(registration.label, "Better Paseo Antigravity");
  assert.deepEqual(registration.command, ["agy", "acp", "--disable-telemetry"]);
  assert.equal(typeof registration.connect, "function");
  assert.equal(typeof registration.status, "function");
  assert.equal(typeof registration.getCatalogCacheKey, "function");
  assert.equal("requiresConfiguration" in registration, false);
  for (const [index, expectedId] of ids.entries()) {
    const custom = providers[index + 1]!;
    assert.equal(custom.id, expectedId);
    assert.equal(custom.label, `Better Paseo Antigravity (${names[index]})`);
    assert.equal(custom.requiresConfiguration, true);
    assert.deepEqual(custom.command, registration.command);
    assert.equal(typeof custom.connect, "function");
    assert.equal(typeof custom.status, "function");
    assert.equal(typeof custom.getCatalogCacheKey, "function");
  }

  assert.equal(usageSources.length, providers.length);
  const usageSource = usageSources[0]!;
  const fixture = fileURLToPath(new URL("./fixture.mjs", import.meta.url));
  const launch = { command: process.execPath, args: [fixture, "acp"], env: {} };
  const initialAccounts = await usageSource.discover({ kind: "global", launch });
  assert.equal(initialAccounts.length, 1);
  for (const [index, source] of usageSources.entries()) {
    const { id, label } = providers[index]!;
    assert.equal(source.id, id);
    assert.equal(source.label, label);
    assert.equal(source.provider, id);
    assert.deepEqual(source.providers, [id]);
    assert.deepEqual(await source.discover({ kind: "global", launch }), index ? [] : initialAccounts);
    assert.deepEqual(await source.discover({ kind: "session", provider: "other", env: {}, launch }), []);
  }

  // Reproduce Paseo's publishUsageSources boundary, not direct discovery with
  // a launch handed to every source. Exactly one source must own each session.
  for (const { id } of providers) {
    const reports = await Promise.all(usageSources.map(async source => {
      const accounts = await source.discover({
        kind: "session", provider: id, env: {},
        ...(source.provider === id ? { launch } : {}),
      });
      return accounts.map(account => ({ source, account }));
    }));
    const matches = reports.flat();
    assert.equal(matches.length, 1);
    const { source, account } = matches[0]!;
    assert.equal(source.id, id);
    assert.equal((await source.fetch(account.input)).status, "available");
  }
  const other = usageSources[1]!;
  const [custom] = await other.discover({
    kind: "session", provider: other.provider!, env: { ANTIGRAVITY_HOME: home }, launch,
  });
  await assert.rejects(usageSource.fetch(custom!.input), /launch no longer exists/);
  emitUsageState!({ status: "ready", revision: "rev-2", values: { enabled: false } });
  assert.deepEqual(await usageSource.discover({ kind: "global", launch }), []);
  for (const source of usageSources) {
    assert.equal((await source.fetch(initialAccounts[0]!.input)).status, "unavailable");
    assert.deepEqual(
      await source.discover({ kind: "session", provider: source.provider!, env: {}, launch }),
      [],
    );
  }
  // Re-enabling advances input generation so host caches do not reuse disabled-state entries.
  emitUsageState!({ status: "ready", revision: "rev-3", values: { enabled: true } });
  const reenabledAccounts = await usageSource.discover({ kind: "global", launch });
  assert.equal(reenabledAccounts.length, 1);
  assert.notDeepEqual(reenabledAccounts[0]!.input, initialAccounts[0]!.input);

  assert.equal(typeof cleanup, "function");
  assert.equal(unsubscribed, 0);
  await cleanup();
  assert.equal(unsubscribed, 4);
  // Disposed usage source never discovers or fetches.
  assert.deepEqual(await usageSource.discover({ kind: "global", launch }), []);
  for (const source of usageSources) {
    assert.deepEqual(await source.discover({ kind: "session", provider: source.provider!, env: {}, launch }), []);
  }
});
