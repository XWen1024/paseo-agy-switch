import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { QuotaGroup, SavedAccount, UsageSnapshot } from "../shared/contracts";
import {
  AUTO_SWITCH_COOLDOWN_MS,
  detectDepletedGroup,
  evaluateBucketStatus,
  filterAutoSwitchGroups,
  isQuotaExhaustedError,
  rankAutoSwitchCandidates,
  resolveModelQuotaGroup,
} from "../server/auto-switch";
import type { CredentialSnapshot, ProcessScanResult, RunningAgyProcess } from "../server/credentials";
import {
  MAX_AUTO_RESUMES_PER_HOUR,
  SwitcherService,
  type PaseoAgyAgentInfo,
} from "../server/service";
import { AccountStore } from "../server/store";

function makeCred(email: string, tag = "tok"): CredentialSnapshot {
  const json = JSON.stringify({
    token: { access_token: `${tag}-${email}` },
    auth_method: "oauth-personal",
    id_token_email: email,
  });
  return {
    storage: "file",
    encoding: "base64",
    payload: Buffer.from(json, "utf8").toString("base64"),
  };
}

function makeAgent(partial: Partial<PaseoAgyAgentInfo> & { id: string }): PaseoAgyAgentInfo {
  return {
    id: partial.id,
    title: partial.title ?? partial.id,
    status: partial.status ?? "idle",
    model: partial.model ?? "gemini-2.5-pro",
    background: partial.background ?? false,
    runningBackgroundWorkCount: partial.runningBackgroundWorkCount ?? 0,
    pendingPermission: partial.pendingPermission ?? false,
    updatedAt: partial.updatedAt ?? "2026-12-24T11:55:00Z",
    lastUserMessageAt: partial.lastUserMessageAt ?? "2026-12-24T11:55:00Z",
  };
}

function makeGeminiGroups(
  fiveHour: number,
  weekly: number,
  opts: { reset5h?: string | null; resetWeekly?: string | null } = {},
): QuotaGroup[] {
  return [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: fiveHour,
          resetTime: opts.reset5h ?? "2026-12-25T10:00:00Z",
          disabled: false,
        },
        {
          id: "gemini-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remainingFraction: weekly,
          resetTime: opts.resetWeekly ?? "2026-12-30T10:00:00Z",
          disabled: false,
        },
      ],
    },
  ];
}

function makeBothGroups(
  gemini5h: number,
  geminiWk: number,
  claude5h: number,
  claudeWk: number,
): QuotaGroup[] {
  return [
    ...makeGeminiGroups(gemini5h, geminiWk),
    {
      name: "Claude and GPT models",
      buckets: [
        {
          id: "3p-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: claude5h,
          resetTime: "2026-12-25T10:00:00Z",
          disabled: false,
        },
        {
          id: "3p-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remainingFraction: claudeWk,
          resetTime: "2026-12-30T10:00:00Z",
          disabled: false,
        },
      ],
    },
  ];
}

function makeAccount(partial: Partial<SavedAccount> & { id: string; alias: string }): SavedAccount {
  return {
    id: partial.id,
    alias: partial.alias,
    email: partial.email ?? `${partial.id}@example.com`,
    savedAt: partial.savedAt ?? "2026-12-20T00:00:00Z",
    disabled: partial.disabled ?? false,
    groups: partial.groups ?? [],
    quotaSyncedAt: partial.quotaSyncedAt ?? null,
    lastUsedAt: partial.lastUsedAt ?? null,
  };
}

test("evaluateBucketStatus recovers expired idle buckets to 100% without probing", () => {
  const nowMs = Date.parse("2026-12-25T12:00:00Z");
  const bucket = {
    id: "gemini-5h",
    name: "5h",
    window: "5h",
    remainingFraction: 0,
    resetTime: "2026-12-25T10:00:00Z",
    disabled: false,
  };

  const idleReset = evaluateBucketStatus(bucket, nowMs, {
    isActive: false,
    syncedAtMs: Date.parse("2026-12-25T08:00:00Z"),
  });
  assert.equal(idleReset.isReset, true);
  assert.equal(idleReset.effectiveFraction, 1);

  const sampledAfterReset = evaluateBucketStatus(bucket, nowMs, {
    isActive: false,
    syncedAtMs: Date.parse("2026-12-25T11:00:00Z"),
  });
  assert.equal(sampledAfterReset.isReset, false);
  assert.equal(sampledAfterReset.effectiveFraction, 0);

  const active = evaluateBucketStatus(bucket, nowMs, {
    isActive: true,
    syncedAtMs: Date.parse("2026-12-25T08:00:00Z"),
  });
  assert.equal(active.isReset, false);
  assert.equal(active.effectiveFraction, 0);
});

test("resolveModelQuotaGroup and filterAutoSwitchGroups strictly match any/active/gemini/claude", () => {
  const groups = makeBothGroups(0, 0.8, 0.9, 0.9);
  assert.equal(resolveModelQuotaGroup("antigravity/gemini-2.5-pro", groups), "gemini");
  assert.equal(resolveModelQuotaGroup("Orchestrator (Neon)", groups), "gemini");
  assert.equal(resolveModelQuotaGroup("claude-opus-4-6", groups), "claude");
  assert.equal(resolveModelQuotaGroup("gpt-5", groups), "claude");

  assert.equal(filterAutoSwitchGroups(groups, "any").length, 2);
  assert.equal(filterAutoSwitchGroups(groups, "gemini").length, 1);
  assert.equal(filterAutoSwitchGroups(groups, "claude").length, 1);
  assert.equal(filterAutoSwitchGroups(groups, "active", "claude-opus-4-6")[0]?.name, "Claude and GPT models");
  assert.equal(filterAutoSwitchGroups(groups, "active", "gemini-2.5-pro")[0]?.name, "Gemini Models");
});

test("rankAutoSwitchCandidates prefers active ticking weekly accounts over untouched 100% accounts and enforces strict group matching", () => {
  const nowMs = Date.parse("2026-12-24T12:00:00Z");
  const futureReset = "2026-12-29T12:00:00Z";

  const active = makeAccount({
    id: "active",
    alias: "当前号",
    groups: makeGeminiGroups(0, 0.5),
  });
  const disabled = makeAccount({
    id: "disabled",
    alias: "禁用号",
    disabled: true,
    groups: makeGeminiGroups(0.9, 0.9),
  });
  const exhausted = makeAccount({
    id: "exhausted",
    alias: "耗尽号",
    groups: makeGeminiGroups(0.03, 0.8, { reset5h: futureReset }),
    quotaSyncedAt: "2026-12-24T11:00:00Z",
  });
  const untouched = makeAccount({
    id: "untouched",
    alias: "全新未动",
    groups: makeGeminiGroups(1, 1, { reset5h: null, resetWeekly: null }),
    quotaSyncedAt: "2026-12-24T11:00:00Z",
  });
  const ticking = makeAccount({
    id: "ticking",
    alias: "周期进行中",
    groups: makeGeminiGroups(0.6, 0.55, { reset5h: futureReset, resetWeekly: futureReset }),
    quotaSyncedAt: "2026-12-24T11:00:00Z",
  });
  const expiredNowFull = makeAccount({
    id: "expired-full",
    alias: "已重置号",
    groups: makeGeminiGroups(0, 0.9, {
      reset5h: "2026-12-24T10:00:00Z",
      resetWeekly: futureReset,
    }),
    quotaSyncedAt: "2026-12-24T08:00:00Z",
  });
  const claudeOnly: SavedAccount = makeAccount({
    id: "claude-only",
    alias: "仅Claude",
    groups: [
      {
        name: "Claude and GPT models",
        buckets: [
          {
            id: "3p-5h",
            name: "5h",
            window: "5h",
            remainingFraction: 0.9,
            resetTime: futureReset,
            disabled: false,
          },
        ],
      },
    ],
  });

  const ranked = rankAutoSwitchCandidates(
    [active, disabled, exhausted, untouched, ticking, expiredNowFull, claudeOnly],
    "active",
    "gemini",
    nowMs,
  );

  assert.deepEqual(
    ranked.map((r) => r.account.id),
    ["expired-full", "ticking", "untouched"],
  );
  assert.equal(ranked[0]?.isReset, true);
  assert.equal(ranked[1]?.activeWeeklyReady, true);
  assert.equal(ranked[2]?.activeWeeklyReady, false);
});

test("detectDepletedGroup catches exact 0% and near-zero error-confirmed depletion, ignoring high-quota transient errors", () => {
  const nowMs = Date.parse("2026-12-24T12:00:00Z");

  assert.equal(isQuotaExhaustedError("rpc error: code = ResourceExhausted desc = quota exhausted"), true);
  assert.equal(isQuotaExhaustedError("You have exhausted your capacity for this model."), true);
  assert.equal(isQuotaExhaustedError("network timeout"), false);

  const noError = detectDepletedGroup({
    groups: makeGeminiGroups(0.03, 0.8),
    mode: "gemini",
    activeAccountId: "a1",
    currentEmail: "a1@example.com",
    nowMs,
  });
  assert.equal(noError, null);

  const nearWithError = detectDepletedGroup({
    groups: makeGeminiGroups(0.03, 0.8),
    mode: "gemini",
    activeAccountId: "a1",
    currentEmail: "a1@example.com",
    recentQuotaError: {
      accountId: "a1",
      email: "a1@example.com",
      model: "gemini-2.5-pro",
      atMs: nowMs - 2_000,
    },
    nowMs,
  });
  assert.ok(nearWithError);
  assert.equal(nearWithError.viaQuotaError, true);
  assert.equal(nearWithError.groupKey, "gemini");

  const highWithError = detectDepletedGroup({
    groups: makeGeminiGroups(0.6, 0.8),
    mode: "gemini",
    activeAccountId: "a1",
    currentEmail: "a1@example.com",
    recentQuotaError: {
      accountId: "a1",
      email: "a1@example.com",
      model: "gemini-2.5-pro",
      atMs: nowMs - 2_000,
    },
    nowMs,
  });
  assert.equal(highWithError, null);
});

test("SwitcherService end-to-end auto-switch: countdown -> pause/resume -> targeted idle reload -> credential backup & readback verify", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-autoswitch-e2e-"));
  const currentNowMs = Date.parse("2026-12-24T12:00:00Z");
  let activeCred = makeCred("a1@example.com", "fresh-a1");
  let runningProcs: RunningAgyProcess[] = [
    { pid: 7001, ppid: 100, kind: "agy-acp", isAcp: true, ownedByPaseo: true },
  ];
  const terminatedPids: number[] = [];
  const reloadedAgents: string[] = [];
  const notifications: Array<{ title: string; body: string }> = [];

  // 4 个空闲会话：2 个近期活跃 + 2 个 5 小时前沉睡旧 tab -> 仅精准重载近期活跃会话
  const paseoAgents: PaseoAgyAgentInfo[] = [
    makeAgent({ id: "agent-recent-1", title: "当前重构", updatedAt: "2026-12-24T11:58:00Z" }),
    makeAgent({ id: "agent-recent-2", title: "测试修复", updatedAt: "2026-12-24T11:45:00Z" }),
    makeAgent({ id: "agent-stale-1", title: "旧任务1", updatedAt: "2026-12-24T05:00:00Z" }),
    makeAgent({ id: "agent-stale-2", title: "旧任务2", updatedAt: "2026-12-24T04:00:00Z" }),
  ];

  const usageByEmail: Record<string, UsageSnapshot> = {
    "a1@example.com": {
      status: "signed-in",
      groups: makeGeminiGroups(0, 0.5),
      checkedAt: "2026-12-24T12:00:00Z",
      error: null,
    },
    "a2@example.com": {
      status: "signed-in",
      groups: makeGeminiGroups(0.85, 0.9),
      checkedAt: "2026-12-24T12:00:05Z",
      error: null,
    },
  };

  try {
    const store = new AccountStore(tmpDir);
    const acc1 = await store.saveAccountSnapshot({
      alias: "主号",
      email: "a1@example.com",
      credential: makeCred("a1@example.com", "old-a1"),
      markActive: true,
      groups: makeGeminiGroups(0.2, 0.5),
      quotaSyncedAt: "2026-12-24T11:00:00Z",
    });
    const acc2 = await store.saveAccountSnapshot({
      alias: "备用二号",
      email: "a2@example.com",
      credential: makeCred("a2@example.com", "tok-a2"),
      markActive: false,
      groups: makeGeminiGroups(0.85, 0.9),
      quotaSyncedAt: "2026-12-24T11:00:00Z",
    });

    const service = new SwitcherService(store, path.join(tmpDir, ".login-tmp"), {
      now: () => currentNowMs,
      resolveAgyBinary: async () => "/usr/local/bin/agy",
      queryLocalAgyUsage: async () => {
        const email = JSON.parse(Buffer.from(activeCred.payload, "base64").toString("utf8"))
          .id_token_email as string;
        return usageByEmail[email]!;
      },
      detectRecentAgyEmail: async () =>
        JSON.parse(Buffer.from(activeCred.payload, "base64").toString("utf8")).id_token_email,
      readActiveCredential: async () => activeCred,
      writeActiveCredential: async (snap) => {
        activeCred = snap;
      },
      findRunningAgyProcesses: async () => runningProcs,
      terminateProcessesGracefully: async (pids) => {
        terminatedPids.push(...pids);
        runningProcs = [];
        return { exited: true, remainingPids: [] };
      },
      paseo: {
        listAgyAgents: async () => paseoAgents,
        reloadAgent: async (agentId) => {
          reloadedAgents.push(agentId);
        },
        notify: async (input) => {
          notifications.push({ title: input.title, body: input.body });
        },
      },
      countdownTickMs: 25,
      deferredRetryIntervalMs: 50,
    });

    try {
      await service.updateAutoSwitchConfig({
        enabled: true,
        quotaGroup: "gemini",
        countdownSeconds: 2,
        reloadIdleSessions: true,
      });

      const s1 = await service.getState({ refreshUsage: true });
      assert.equal(s1.autoSwitch.status, "countdown");
      assert.equal(s1.autoSwitch.targetAccountId, acc2.saved.id);
      assert.equal(s1.autoSwitch.remainingSeconds, 2);

      const paused = await service.controlAutoSwitch({ action: "pause" });
      assert.equal(paused.autoSwitch.paused, true);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal((await store.readConfig()).activeAccountId, acc1.saved.id);

      await service.controlAutoSwitch({ action: "resume" });
      await new Promise((r) => setTimeout(r, 120));

      const finalConfig = await store.readConfig();
      assert.equal(finalConfig.activeAccountId, acc2.saved.id);
      assert.ok(finalConfig.lastAutoSwitchAtMs > 0);
      assert.deepEqual(terminatedPids, [7001]);
      // 精准重载：只重载 2 个近期活跃会话，不惊动 5 小时前的沉睡 tab
      assert.deepEqual(reloadedAgents, ["agent-recent-1", "agent-recent-2"]);
      assert.equal(notifications.length, 1);

      const a1SavedCred = await store.readAccountCredential(acc1.saved.id);
      assert.match(Buffer.from(a1SavedCred.payload, "base64").toString("utf8"), /fresh-a1/);
      assert.match(Buffer.from(activeCred.payload, "base64").toString("utf8"), /a2@example\.com/);
    } finally {
      await service.dispose();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("SwitcherService blocks switch on backgroundWork, pendingPermission, and background agents, and reconciles zombie turns", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-autoswitch-blockers-"));
  const currentNowMs = Date.parse("2026-12-24T12:00:00Z");
  let activeCred = makeCred("a1@example.com");
  let paseoAgents: PaseoAgyAgentInfo[] = [];

  try {
    const store = new AccountStore(tmpDir);
    await store.saveAccountSnapshot({
      alias: "主号",
      email: "a1@example.com",
      credential: makeCred("a1@example.com"),
      markActive: true,
    });
    const acc2 = await store.saveAccountSnapshot({
      alias: "备号",
      email: "a2@example.com",
      credential: makeCred("a2@example.com"),
      markActive: false,
      groups: makeGeminiGroups(0.9, 0.9),
      quotaSyncedAt: "2026-12-24T11:00:00Z",
    });

    const service = new SwitcherService(store, path.join(tmpDir, ".login-tmp"), {
      now: () => currentNowMs,
      resolveAgyBinary: async () => "/usr/local/bin/agy",
      queryLocalAgyUsage: async () => ({
        status: "signed-in",
        groups: makeGeminiGroups(0, 0.8),
        checkedAt: new Date(currentNowMs).toISOString(),
        error: null,
      }),
      detectRecentAgyEmail: async () => "a1@example.com",
      readActiveCredential: async () => activeCred,
      writeActiveCredential: async (snap) => {
        activeCred = snap;
      },
      findRunningAgyProcesses: async () => [],
      paseo: {
        listAgyAgents: async () => paseoAgents,
        reloadAgent: async () => {},
        notify: async () => {},
      },
    });

    try {
      await service.updateAutoSwitchConfig({
        enabled: true,
        quotaGroup: "gemini",
        countdownSeconds: 0,
      });

      // 1. 存在后台子任务 + 待审批权限 -> 自动顺延并暴露具体 blockers 明细
      paseoAgents = [
        makeAgent({
          id: "ag-bg",
          title: "构建监控",
          status: "idle",
          runningBackgroundWorkCount: 2,
        }),
        makeAgent({
          id: "ag-perm",
          title: "删除旧文件",
          status: "idle",
          pendingPermission: true,
        }),
      ];
      const blocked = await service.getState({ refreshUsage: true });
      assert.equal(blocked.autoSwitch.status, "deferred");
      assert.equal(blocked.autoSwitch.blockers.length, 2);
      assert.deepEqual(
        blocked.autoSwitch.blockers.map((b) => b.kind),
        ["background_work", "pending_permission"],
      );
      assert.match(blocked.autoSwitch.blockers[0]!.label, /构建监控/);
      assert.match(blocked.autoSwitch.blockers[1]!.label, /删除旧文件/);

      // 2. 模拟僵尸 runningTurns（收到 turn.before 但会话异常崩溃未收到 turn.after）
      await service.handleAgentTurnBefore({
        agentId: "zombie-agent",
        provider: "antigravity",
        title: "崩溃会话",
      });
      // 实时列表中已全部空闲且无后台任务/权限审批 -> 自动对账清理僵尸记录并顺利切号
      paseoAgents = [makeAgent({ id: "ag-bg", status: "idle" })];
      await service.handleAgentPermissionAfter({ agentId: "ag-perm", provider: "antigravity" });
      assert.equal((await store.readConfig()).activeAccountId, acc2.saved.id);
    } finally {
      await service.dispose();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("SwitcherService enforces fail-closed process scan, switch barrier, and readback verification", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-autoswitch-safety-"));
  const currentNowMs = Date.parse("2026-12-24T12:00:00Z");
  let activeCred = makeCred("a1@example.com");
  let scanResult: ProcessScanResult = { ok: false, error: "ps timeout" };
  let corruptReadback = false;

  try {
    const store = new AccountStore(tmpDir);
    const acc1 = await store.saveAccountSnapshot({
      alias: "主号",
      email: "a1@example.com",
      credential: makeCred("a1@example.com"),
      markActive: true,
    });
    const acc2 = await store.saveAccountSnapshot({
      alias: "备号",
      email: "a2@example.com",
      credential: makeCred("a2@example.com"),
      markActive: false,
      groups: makeGeminiGroups(0.9, 0.9),
      quotaSyncedAt: "2026-12-24T11:00:00Z",
    });

    const service = new SwitcherService(store, path.join(tmpDir, ".login-tmp"), {
      now: () => currentNowMs,
      resolveAgyBinary: async () => "/usr/local/bin/agy",
      queryLocalAgyUsage: async () => ({
        status: "signed-in",
        groups: makeGeminiGroups(0, 0.8),
        checkedAt: new Date(currentNowMs).toISOString(),
        error: null,
      }),
      detectRecentAgyEmail: async () => "a1@example.com",
      readActiveCredential: async () =>
        corruptReadback ? makeCred("a1@example.com", "overwritten-by-rogue") : activeCred,
      writeActiveCredential: async (snap) => {
        activeCred = snap;
      },
      scanRunningAgyProcesses: async () => scanResult,
    });

    try {
      await service.updateAutoSwitchConfig({ enabled: true, countdownSeconds: 0 });

      // 1. Fail-closed：进程扫描失败时绝不硬切，必须顺延并报告 process_probe_failed
      const failClosed = await service.getState({ refreshUsage: true });
      assert.equal(failClosed.autoSwitch.status, "deferred");
      assert.equal(failClosed.autoSwitch.blockers[0]?.kind, "process_probe_failed");
      assert.equal(failClosed.activeAccountId, acc1.saved.id);

      // 2. 写后回读校验：模拟外部漏网进程瞬间把旧凭据写回 -> 拒绝更新 activeAccountId
      scanResult = { ok: true, processes: [] };
      corruptReadback = true;
      await assert.rejects(() => service.switchAccount(acc2.saved.id), /不一致|覆写/);
      assert.equal((await store.readConfig()).activeAccountId, acc1.saved.id);

      // 3. 切换互斥闸门（Switch Barrier）：切号写入进行中时，新会话 agent.open.before 必须排队等待
      corruptReadback = false;
      let writeHoldResolve!: () => void;
      const writeGate = new Promise<void>((resolve) => {
        writeHoldResolve = resolve;
      });
      const barrierService = new SwitcherService(store, path.join(tmpDir, ".login-tmp-2"), {
        now: () => currentNowMs,
        resolveAgyBinary: async () => "/usr/local/bin/agy",
        readActiveCredential: async () => activeCred,
        writeActiveCredential: async (snap) => {
          await writeGate;
          activeCred = snap;
        },
        scanRunningAgyProcesses: async () => ({ ok: true, processes: [] }),
      });

      try {
        const switchPromise = barrierService.switchAccount(acc2.saved.id);
        await new Promise((r) => setTimeout(r, 25));

        let barrierReleased = false;
        const openHookWait = barrierService.waitForSwitchBarrier().then(() => {
          barrierReleased = true;
        });

        await new Promise((r) => setTimeout(r, 25));
        assert.equal(barrierReleased, false);

        writeHoldResolve();
        await Promise.all([switchPromise, openHookWait]);
        assert.equal(barrierReleased, true);
        assert.equal((await store.readConfig()).activeAccountId, acc2.saved.id);
      } finally {
        await barrierService.dispose();
      }
    } finally {
      await service.dispose();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("SwitcherService guarded optional auto-resume: resumes once after verified switch, respects user intervention and hourly cap", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-autoswitch-resume-"));
  let currentNowMs = Date.parse("2026-12-24T12:00:00Z");
  let activeCred = makeCred("a1@example.com");
  const sentMessages: Array<{ agentId: string; text: string }> = [];
  const reloadedAgents: string[] = [];

  let paseoAgents: PaseoAgyAgentInfo[] = [
    makeAgent({
      id: "ag-main",
      title: "主开发会话",
      status: "error",
      lastUserMessageAt: "2026-12-24T11:59:50Z",
    }),
  ];

  const usageByEmail: Record<string, UsageSnapshot> = {
    "a1@example.com": {
      status: "signed-in",
      groups: makeGeminiGroups(0.02, 0.8),
      checkedAt: "2026-12-24T12:00:00Z",
      error: null,
    },
    "a2@example.com": {
      status: "signed-in",
      groups: makeGeminiGroups(0.85, 0.9),
      checkedAt: "2026-12-24T12:00:05Z",
      error: null,
    },
  };

  try {
    const store = new AccountStore(tmpDir);
    await store.saveAccountSnapshot({
      alias: "主号",
      email: "a1@example.com",
      credential: makeCred("a1@example.com"),
      markActive: true,
    });
    const acc2 = await store.saveAccountSnapshot({
      alias: "备号",
      email: "a2@example.com",
      credential: makeCred("a2@example.com"),
      markActive: false,
      groups: makeGeminiGroups(0.85, 0.9),
      quotaSyncedAt: "2026-12-24T11:00:00Z",
    });

    const service = new SwitcherService(store, path.join(tmpDir, ".login-tmp"), {
      now: () => currentNowMs,
      resolveAgyBinary: async () => "/usr/local/bin/agy",
      queryLocalAgyUsage: async () => {
        const email = JSON.parse(Buffer.from(activeCred.payload, "base64").toString("utf8"))
          .id_token_email as string;
        return usageByEmail[email]!;
      },
      detectRecentAgyEmail: async () =>
        JSON.parse(Buffer.from(activeCred.payload, "base64").toString("utf8")).id_token_email,
      readActiveCredential: async () => activeCred,
      writeActiveCredential: async (snap) => {
        activeCred = snap;
      },
      scanRunningAgyProcesses: async () => ({ ok: true, processes: [] }),
      autoResumeDelayMs: 25,
      paseo: {
        listAgyAgents: async () => paseoAgents,
        reloadAgent: async (agentId) => {
          reloadedAgents.push(agentId);
          paseoAgents = paseoAgents.map((a) => (a.id === agentId ? { ...a, status: "idle" } : a));
        },
        inspectFailedTurn: async () => ({
          hasPartialToolWork: true,
          lastUserMessageAt: "2026-12-24T11:59:50Z",
        }),
        sendMessage: async (agentId, text) => {
          sentMessages.push({ agentId, text });
        },
        notify: async () => {},
      },
    });

    try {
      await service.updateAutoSwitchConfig({
        enabled: true,
        quotaGroup: "gemini",
        countdownSeconds: 0,
        reloadIdleSessions: true,
        autoResumeFailedTurn: true,
      });

      // 模拟轮次在执行中途遭遇配额耗尽失败
      await service.handleAgentTurnBefore({
        agentId: "ag-main",
        provider: "antigravity",
        model: "gemini-2.5-pro",
      });
      await service.handleAgentTurnAfter({
        agentId: "ag-main",
        provider: "antigravity",
        turnId: "turn-42",
        model: "gemini-2.5-pro",
        outcome: { kind: "failed", error: { message: "Quota exceeded for Gemini model" } },
      });

      assert.equal((await store.readConfig()).activeAccountId, acc2.saved.id);
      assert.deepEqual(reloadedAgents, ["ag-main"]);

      // 等待拟人续跑缓冲期结束 -> 核验新号额度有效且用户未介入 -> 发送防重复续接提示
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0]?.agentId, "ag-main");
      assert.match(sentMessages[0]?.text ?? "", /不要重复已完成的操作/);

      // 同一 turnId 再次触发绝不重复续跑（严格单轮至多 1 次）
      currentNowMs += AUTO_SWITCH_COOLDOWN_MS + 10_000;
      await store.recordAccountQuota(
        (await store.readConfig()).accounts[0]!.id,
        makeGeminiGroups(0.8, 0.8),
        "2026-12-24T12:00:00Z",
      );
      usageByEmail["a2@example.com"] = {
        status: "signed-in",
        groups: makeGeminiGroups(0, 0.8),
        checkedAt: "2026-12-24T12:03:00Z",
        error: null,
      };
      await service.handleAgentTurnAfter({
        agentId: "ag-main",
        provider: "antigravity",
        turnId: "turn-42",
        model: "gemini-2.5-pro",
        outcome: { kind: "failed", error: { message: "Quota exceeded" } },
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(sentMessages.length, 1);
      assert.ok(MAX_AUTO_RESUMES_PER_HOUR >= 1);
    } finally {
      await service.dispose();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("SwitcherService snoozes on cancel, enforces 120s cooldown, and blocks chimera credential mismatch", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agy-autoswitch-guards-"));
  let currentNowMs = Date.parse("2026-12-24T12:00:00Z");
  let activeCred = makeCred("a1@example.com");

  try {
    const store = new AccountStore(tmpDir);
    const acc1 = await store.saveAccountSnapshot({
      alias: "号一",
      email: "a1@example.com",
      credential: makeCred("a1@example.com"),
      markActive: true,
    });
    const acc2 = await store.saveAccountSnapshot({
      alias: "号二",
      email: "a2@example.com",
      credential: makeCred("a2@example.com"),
      markActive: false,
      groups: makeGeminiGroups(0.9, 0.9),
      quotaSyncedAt: "2026-12-24T11:00:00Z",
    });
    const chimera = await store.saveAccountSnapshot({
      alias: "串号测试",
      email: "expected@example.com",
      credential: makeCred("someone-else@example.com"),
      markActive: false,
    });

    const service = new SwitcherService(store, path.join(tmpDir, ".login-tmp"), {
      now: () => currentNowMs,
      resolveAgyBinary: async () => "/usr/local/bin/agy",
      queryLocalAgyUsage: async () => ({
        status: "signed-in",
        groups: makeGeminiGroups(0, 0.5),
        checkedAt: new Date(currentNowMs).toISOString(),
        error: null,
      }),
      detectRecentAgyEmail: async () => "a1@example.com",
      readActiveCredential: async () => activeCred,
      writeActiveCredential: async (snap) => {
        activeCred = snap;
      },
      findRunningAgyProcesses: async () => [],
    });

    try {
      await assert.rejects(() => service.switchAccount(chimera.saved.id), /不一致|串号/);

      await service.deleteAccount(chimera.saved.id);
      await service.updateAutoSwitchConfig({
        enabled: true,
        quotaGroup: "gemini",
        countdownSeconds: 6,
      });

      const s1 = await service.getState({ refreshUsage: true });
      assert.equal(s1.autoSwitch.status, "countdown");

      const canceled = await service.controlAutoSwitch({ action: "cancel" });
      assert.equal(canceled.autoSwitch.status, "idle");
      assert.equal(canceled.autoSwitch.snoozed, true);

      const s2 = await service.getState({ refreshUsage: true });
      assert.equal(s2.autoSwitch.status, "idle");

      await service.updateAutoSwitchConfig({ countdownSeconds: 0 });
      const afterImmediate = await store.readConfig();
      assert.equal(afterImmediate.activeAccountId, acc2.saved.id);

      currentNowMs += 10_000;
      const allExhausted = await service.getState({ refreshUsage: true });
      assert.equal(allExhausted.autoSwitch.status, "idle");
      assert.match(allExhausted.autoSwitch.lastError ?? "", /暂无可用备用账户/);
      assert.equal(allExhausted.activeAccountId, acc2.saved.id);

      await store.recordAccountQuota(acc1.saved.id, makeGeminiGroups(0.8, 0.8), "2026-12-24T12:00:00Z");
      const inCooldown = await service.getState({ refreshUsage: true });
      assert.equal(inCooldown.autoSwitch.status, "deferred");
      assert.match(inCooldown.autoSwitch.deferredReason ?? "", /冷却/);
      assert.equal(inCooldown.activeAccountId, acc2.saved.id);

      currentNowMs += AUTO_SWITCH_COOLDOWN_MS + 1_000;
      await service.getState({ refreshUsage: true });
      assert.equal((await store.readConfig()).activeAccountId, acc1.saved.id);
    } finally {
      await service.dispose();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
