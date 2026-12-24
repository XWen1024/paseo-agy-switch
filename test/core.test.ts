import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hasGeminiQuota, parseAgyUsageOutput } from "../server/agy";
import {
  credentialToFileBytes,
  credentialToKeychainHex,
  extractEmailFromCredential,
  keychainOutputToHex,
  parseRunningAgyPids,
  parseRunningAgyProcesses,
  parseWindowsAgyProcesses,
  verifyCredentialMatch,
} from "../server/credentials";
import { normalizeSignInCode } from "../server/signin";
import { AccountStore, buildAccountId } from "../server/store";
import { buildUsageWindows } from "../server/usage";

test("parseAgyUsageOutput parses official agy usage --json output", () => {
  const sample = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.7,
                reset_time: "2026-12-08T08:08:26Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.5,
                reset_time: "2026-12-02T10:45:05Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });

  const result = parseAgyUsageOutput({
    stdout: sample,
    stderr: "",
    code: 0,
    timedOut: false,
    stoppedForSignIn: false,
    checkedAt: "2026-12-02T10:00:00Z",
  });

  assert.equal(result.status, "signed-in");
  assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0]?.buckets[0]?.remainingFraction, 0.7);
  assert.equal(result.groups[0]?.buckets[1]?.window, "5h");
  // Unix 零点重置时间应被归一化为 null
  assert.equal(result.groups[1]?.buckets[0]?.resetTime, null);
});

test("parseAgyUsageOutput detects signed-out, expired, outdated CLI, and network errors clearly", () => {
  const signedOut = parseAgyUsageOutput({
    stdout: "",
    stderr: "Authentication required. Please sign in.",
    code: 1,
    timedOut: false,
    stoppedForSignIn: true,
  });
  assert.equal(signedOut.status, "signed-out");
  assert.match(signedOut.error ?? "", /未登录/);

  const expired = parseAgyUsageOutput({
    stdout: "",
    stderr: "OAuth token expired: invalid_grant",
    code: 1,
    timedOut: false,
    stoppedForSignIn: false,
  });
  assert.equal(expired.status, "signed-out");
  assert.match(expired.error ?? "", /过期|失效/);

  const outdated = parseAgyUsageOutput({
    stdout: "",
    stderr: "unknown command \"usage\" for \"agy\"",
    code: 2,
    timedOut: false,
    stoppedForSignIn: false,
  });
  assert.equal(outdated.status, "error");
  assert.match(outdated.error ?? "", /版本过低/);

  const network = parseAgyUsageOutput({
    stdout: "",
    stderr: "dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host",
    code: 1,
    timedOut: false,
    stoppedForSignIn: false,
  });
  assert.equal(network.status, "error");
  assert.match(network.error ?? "", /网络|代理/);
});

test("keychainOutputToHex preserves raw hex and encodes plain UTF-8", () => {
  const plain = '{"access_token":"abc"}';
  const encoded = keychainOutputToHex(plain);
  assert.equal(Buffer.from(encoded, "hex").toString("utf8"), plain);

  const multilineHex = Buffer.from('{\n  "token": "xyz"\n}', "utf8").toString("hex");
  assert.equal(keychainOutputToHex(multilineHex), multilineHex);
});

test("parseRunningAgyPids detects active sessions and ignores usage probes and --login", () => {
  const psOutput = [
    "  100 /usr/bin/zsh -zsh",
    "  201 /Users/test/.local/bin/agy /Users/test/.local/bin/agy acp --disable-telemetry",
    "  202 agy agy usage --json",
    "  203 agy agy --version",
    "  204 /Users/test/.local/bin/agy agy",
    "  205 /usr/bin/node /path/to/paseo-agy-switch/index.js",
    "  206 /Users/test/.local/bin/agy /Users/test/.local/bin/agy acp --disable-telemetry --login --log-file /tmp/a.log",
  ].join("\n");

  assert.deepEqual(parseRunningAgyPids(psOutput), [201, 204]);
});

test("AccountStore saves, reads, switches, and deletes snapshots with strict permissions", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-switch-test-"));
  try {
    const store = new AccountStore(tmpDir);
    const { saved } = await store.saveAccountSnapshot({
      alias: "工作账号",
      email: "work@example.com",
      credential: { storage: "file", encoding: "base64", payload: Buffer.from("secret").toString("base64") },
    });

    assert.equal(saved.alias, "工作账号");
    assert.equal(saved.email, "work@example.com");

    const tokenStat = await fs.stat(path.join(tmpDir, "tokens", `${saved.id}.json`));
    if (process.platform !== "win32") {
      assert.equal(tokenStat.mode & 0o777, 0o600);
    }

    const cred = await store.readAccountCredential(saved.id);
    assert.equal(Buffer.from(cred.payload, "base64").toString("utf8"), "secret");

    // 覆盖同名别名不产生重复记录
    await store.saveAccountSnapshot({
      alias: "工作账号",
      email: "work2@example.com",
      credential: { storage: "file", encoding: "base64", payload: Buffer.from("secret2").toString("base64") },
    });
    const config = await store.readConfig();
    assert.equal(config.accounts.length, 1);
    assert.equal(config.accounts[0]?.email, "work2@example.com");

    const afterDelete = await store.deleteAccount(saved.id);
    assert.equal(afterDelete.accounts.length, 0);
    assert.equal(afterDelete.activeAccountId, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("buildUsageWindows maps 5h and weekly windows with summary disabled", () => {
  const windows = buildUsageWindows([
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: 0.5,
          resetTime: "2026-12-02T10:45:05Z",
          disabled: false,
        },
        {
          id: "gemini-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remainingFraction: 0.7,
          resetTime: "2026-12-08T08:08:26Z",
          disabled: false,
        },
      ],
    },
  ]);

  assert.equal(windows.length, 2);
  assert.notEqual(windows[0]?.summary, true);
  assert.equal(windows[0]?.shortLabel, "5h");
  assert.equal(windows[0]?.remainingPct, 50);
  assert.equal(windows[0]?.durationSeconds, 18_000);
  assert.notEqual(windows[1]?.summary, true);
  assert.equal(windows[1]?.shortLabel, "wk");
  assert.equal(windows[1]?.remainingPct, 70);
  assert.equal(windows[1]?.durationSeconds, 604_800);
});

test("buildAccountId avoids collisions", () => {
  const existing = new Set(["work", "work-2"]);
  assert.equal(buildAccountId("Work", existing), "work-3");
});

test("hasGeminiQuota rejects partial responses missing Gemini Models", () => {
  const only3p = parseAgyUsageOutput({
    stdout: JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    }),
    stderr: "",
    code: 0,
    timedOut: false,
    stoppedForSignIn: false,
  });
  assert.equal(hasGeminiQuota(only3p), false);
});

test("AccountStore persists and clears usage cache", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-usage-cache-"));
  try {
    const store = new AccountStore(tmpDir);
    await store.writeUsageCache({
      activeAccountId: "work",
      cachedAtMs: 123456,
      snapshot: {
        status: "signed-in",
        checkedAt: "2026-12-02T10:00:00Z",
        error: null,
        groups: [],
      },
    });
    const loaded = await store.readUsageCache();
    assert.equal(loaded?.activeAccountId, "work");
    assert.equal(loaded?.cachedAtMs, 123456);

    await store.clearUsageCache();
    assert.equal(await store.readUsageCache(), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("credential envelope round-trips between file base64 and go-keyring-base64", () => {
  const json = JSON.stringify({
    token: { access_token: "dummy" },
    auth_method: "oauth-personal",
    id_token_email: "alice@example.com",
  });
  const fileSnapshot = {
    storage: "file" as const,
    encoding: "base64" as const,
    payload: Buffer.from(json, "utf8").toString("base64"),
  };

  assert.equal(extractEmailFromCredential(fileSnapshot), "alice@example.com");

  const keychainHex = credentialToKeychainHex(fileSnapshot);
  const keychainRaw = Buffer.from(keychainHex, "hex").toString("utf8");
  assert.ok(keychainRaw.startsWith("go-keyring-base64:"));

  const keychainSnapshot = {
    storage: "macos-keychain" as const,
    encoding: "keychain-w" as const,
    payload: keychainRaw,
  };
  assert.equal(credentialToFileBytes(keychainSnapshot).toString("utf8"), json);
  assert.equal(extractEmailFromCredential(keychainSnapshot), "alice@example.com");
});

test("normalizeSignInCode validates codes and callback URLs strictly", () => {
  assert.equal(normalizeSignInCode("st1", "4%2F0AbCdEf"), "4/0AbCdEf");
  assert.equal(
    normalizeSignInCode("st1", "https://antigravity.google/callback?code=abc123&state=st1"),
    "https://antigravity.google/callback?code=abc123&state=st1",
  );
  assert.throws(() => normalizeSignInCode("st1", "line1\nline2"), /仅支持单行/);
  assert.throws(() => normalizeSignInCode("st1", "https://evil.example/cb?code=1"), /antigravity\.google/);
  assert.throws(
    () => normalizeSignInCode("st1", "https://antigravity.google/callback?code=1&state=other"),
    /不匹配/,
  );
});

test("AccountStore saveAccountSnapshot with markActive=false preserves activeAccountId", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-mark-active-"));
  try {
    const store = new AccountStore(tmpDir);
    const first = await store.saveAccountSnapshot({
      alias: "main",
      email: "main@example.com",
      credential: { storage: "file", encoding: "base64", payload: Buffer.from("{}").toString("base64") },
      markActive: true,
    });
    const second = await store.saveAccountSnapshot({
      alias: "extra",
      email: "extra@example.com",
      credential: { storage: "file", encoding: "base64", payload: Buffer.from("{}").toString("base64") },
      markActive: false,
    });
    assert.equal(second.config.activeAccountId, first.saved.id);
    assert.equal(second.config.accounts.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseRunningAgyProcesses distinguishes Paseo-owned agy acp from external terminal agy", () => {
  const psOutput = [
    "  100    1 /usr/local/bin/paseo paseo daemon",
    "  201  100 /Users/test/.local/bin/agy /Users/test/.local/bin/agy acp --disable-telemetry",
    "  202  100 /Users/test/.local/bin/agy agy usage --json",
    "  305  100 /bin/sh -c agy acp",
    "  306  305 /Users/test/.local/bin/agy /Users/test/.local/bin/agy acp --disable-telemetry",
    "  401  999 /Users/test/.local/bin/agy agy",
    "  402  999 /Users/test/.local/bin/agy /Users/test/.local/bin/agy acp --disable-telemetry",
  ].join("\n");

  const procs = parseRunningAgyProcesses(psOutput, { selfPid: 555, paseoDaemonPid: 100 });
  assert.deepEqual(
    procs.map((p) => ({ pid: p.pid, isAcp: p.isAcp, ownedByPaseo: p.ownedByPaseo })),
    [
      { pid: 201, isAcp: true, ownedByPaseo: true },
      { pid: 306, isAcp: true, ownedByPaseo: true },
      { pid: 401, isAcp: false, ownedByPaseo: false },
      { pid: 402, isAcp: true, ownedByPaseo: false },
    ],
  );
});

test("parseWindowsAgyProcesses detects active Windows agy.exe sessions and ignores usage/--login", () => {
  const json = JSON.stringify([
    {
      ProcessId: 1010,
      ParentProcessId: 500,
      Name: "agy.exe",
      CommandLine: '"C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe" acp --disable-telemetry',
    },
    {
      ProcessId: 1011,
      ParentProcessId: 500,
      Name: "agy.exe",
      CommandLine: '"C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe" usage --json',
    },
    {
      ProcessId: 1012,
      ParentProcessId: 900,
      Name: "agy.exe",
      CommandLine: '"C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe"',
    },
  ]);

  const procs = parseWindowsAgyProcesses(json, { selfPid: 9999, paseoDaemonPid: 500 });
  assert.deepEqual(
    procs.map((p) => ({ pid: p.pid, isAcp: p.isAcp, ownedByPaseo: p.ownedByPaseo })),
    [
      { pid: 1010, isAcp: true, ownedByPaseo: true },
      { pid: 1012, isAcp: false, ownedByPaseo: false },
    ],
  );
});

test("AccountStore upgrades legacy v1 config.json cleanly with default autoSwitch fields", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-legacy-"));
  try {
    await fs.writeFile(
      path.join(tmpDir, "config.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "main",
        accounts: [
          {
            id: "main",
            alias: "主号",
            email: "main@example.com",
            savedAt: "2026-12-01T00:00:00Z",
          },
        ],
      }),
    );

    const store = new AccountStore(tmpDir);
    const config = await store.readConfig();
    assert.equal(config.autoSwitch.enabled, false);
    assert.equal(config.autoSwitch.quotaGroup, "any");
    assert.equal(config.autoSwitch.countdownSeconds, 6);
    assert.equal(config.autoSwitch.reloadIdleSessions, true);
    assert.equal(config.autoSwitch.autoResumeFailedTurn, false);
    assert.equal(config.lastAutoSwitchAtMs, 0);
    assert.equal(config.accounts[0]?.disabled, false);
    assert.deepEqual(config.accounts[0]?.groups, []);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseRunningAgyProcesses resolves Paseo ancestor through plugin-host and detects antigravity-cli language_server", () => {
  const psOutput = [
    "  100    1 /usr/local/bin/paseo paseo daemon",
    "  150  100 /usr/bin/node /usr/local/lib/paseo/plugin-host.js",
    "  555  150 /usr/bin/node /plugins/paseo-agy-switch/index.server.js",
    "  201  100 /Users/test/.local/bin/agy /Users/test/.local/bin/agy acp --disable-telemetry",
    "  310  999 /Users/test/.gemini/bin/language_server_macos /Users/test/.gemini/bin/language_server_macos --app_data_dir /Users/test/.gemini/antigravity-cli",
  ].join("\n");

  // 插件的直接父进程是 plugin-host(150)，而非 paseo daemon(100)，依然应正确识别 201 归属于同一 Paseo 树
  const procs = parseRunningAgyProcesses(psOutput, { selfPid: 555, paseoDaemonPid: 150 });
  assert.deepEqual(
    procs.map((p) => ({ pid: p.pid, kind: p.kind, ownedByPaseo: p.ownedByPaseo })),
    [
      { pid: 201, kind: "agy-acp", ownedByPaseo: true },
      { pid: 310, kind: "language-server", ownedByPaseo: false },
    ],
  );
});

test("verifyCredentialMatch detects readback mismatch cleanly", () => {
  const credA = {
    storage: "file" as const,
    encoding: "base64" as const,
    payload: Buffer.from(JSON.stringify({ id_token_email: "a@example.com", token: { access_token: "1" } })).toString("base64"),
  };
  const credB = {
    storage: "file" as const,
    encoding: "base64" as const,
    payload: Buffer.from(JSON.stringify({ id_token_email: "b@example.com", token: { access_token: "2" } })).toString("base64"),
  };

  assert.equal(verifyCredentialMatch(credA, credA).ok, true);
  const mismatch = verifyCredentialMatch(credA, credB);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason ?? "", /b@example\.com/);
});
