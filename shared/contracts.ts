import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const quotaBucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  window: z.string(),
  remainingFraction: z.number().min(0).max(1).nullable(),
  resetTime: z.string().nullable(),
  disabled: z.boolean(),
});

export type QuotaBucket = z.infer<typeof quotaBucketSchema>;

export const quotaGroupSchema = z.object({
  name: z.string(),
  buckets: z.array(quotaBucketSchema),
});

export type QuotaGroup = z.infer<typeof quotaGroupSchema>;

export const usageSnapshotSchema = z.object({
  status: z.enum(["signed-in", "signed-out", "error"]),
  groups: z.array(quotaGroupSchema),
  checkedAt: z.string(),
  error: z.string().nullable(),
});

export type UsageSnapshot = z.infer<typeof usageSnapshotSchema>;

export const autoSwitchQuotaGroupSchema = z.enum(["any", "active", "gemini", "claude"]);
export type AutoSwitchQuotaGroup = z.infer<typeof autoSwitchQuotaGroupSchema>;

export const autoSwitchConfigSchema = z.object({
  enabled: z.boolean(),
  quotaGroup: autoSwitchQuotaGroupSchema,
  countdownSeconds: z.number().int().min(0).max(30),
  reloadIdleSessions: z.boolean(),
  /** 切号并重载成功后，是否自动续跑刚刚因配额耗尽中断的单轮对话（默认关闭，严格限频防风控） */
  autoResumeFailedTurn: z.boolean().default(false),
});

export type AutoSwitchConfig = z.infer<typeof autoSwitchConfigSchema>;

export const DEFAULT_AUTO_SWITCH_CONFIG: AutoSwitchConfig = {
  enabled: false,
  quotaGroup: "any",
  countdownSeconds: 6,
  reloadIdleSessions: true,
  autoResumeFailedTurn: false,
};

export const savedAccountSchema = z.object({
  id: z.string(),
  alias: z.string(),
  email: z.string().nullable(),
  savedAt: z.string(),
  disabled: z.boolean().default(false),
  groups: z.array(quotaGroupSchema).default([]),
  quotaSyncedAt: z.string().nullable().default(null),
  lastUsedAt: z.string().nullable().default(null),
});

export type SavedAccount = z.infer<typeof savedAccountSchema>;

export const autoSwitchCandidateSummarySchema = z.object({
  id: z.string(),
  alias: z.string(),
  email: z.string().nullable(),
  score5h: z.number().min(0).max(1),
  scoreWeekly: z.number().min(0).max(1),
  activeWeeklyReady: z.boolean(),
  isReset: z.boolean(),
});

export type AutoSwitchCandidateSummary = z.infer<typeof autoSwitchCandidateSummarySchema>;

export const autoSwitchBlockerSchema = z.object({
  kind: z.enum([
    "running_turn",
    "background_work",
    "pending_permission",
    "external_process",
    "process_probe_failed",
    "cooldown",
  ]),
  label: z.string(),
  detail: z.string(),
});

export type AutoSwitchBlocker = z.infer<typeof autoSwitchBlockerSchema>;

export const autoSwitchRuntimeSchema = z.object({
  status: z.enum(["idle", "countdown", "deferred", "switching"]),
  reason: z.string().nullable(),
  depletedGroupKey: z.string().nullable(),
  targetAccountId: z.string().nullable(),
  targetAlias: z.string().nullable(),
  candidates: z.array(autoSwitchCandidateSummarySchema),
  remainingSeconds: z.number().int().min(0).nullable(),
  paused: z.boolean(),
  deferredReason: z.string().nullable(),
  blockers: z.array(autoSwitchBlockerSchema),
  cooldownUntil: z.string().nullable(),
  snoozed: z.boolean(),
  lastSwitchedAt: z.string().nullable(),
  lastSwitchedToAlias: z.string().nullable(),
  lastResumedAt: z.string().nullable(),
  lastError: z.string().nullable(),
});

export type AutoSwitchRuntime = z.infer<typeof autoSwitchRuntimeSchema>;

export const IDLE_AUTO_SWITCH_RUNTIME: AutoSwitchRuntime = {
  status: "idle",
  reason: null,
  depletedGroupKey: null,
  targetAccountId: null,
  targetAlias: null,
  candidates: [],
  remainingSeconds: null,
  paused: false,
  deferredReason: null,
  blockers: [],
  cooldownUntil: null,
  snoozed: false,
  lastSwitchedAt: null,
  lastSwitchedToAlias: null,
  lastResumedAt: null,
  lastError: null,
};

export const switcherStateSchema = z.object({
  activeAccountId: z.string().nullable(),
  currentEmail: z.string().nullable(),
  accounts: z.array(savedAccountSchema),
  usage: usageSnapshotSchema.nullable(),
  storageKind: z.enum(["macos-keychain", "file"]),
  autoSwitchConfig: autoSwitchConfigSchema,
  autoSwitch: autoSwitchRuntimeSchema,
});

export type SwitcherState = z.infer<typeof switcherStateSchema>;

export const stateEventNoticeSchema = z.object({
  variant: z.enum(["info", "success", "warning", "error"]),
  message: z.string(),
});

export type StateEventNotice = z.infer<typeof stateEventNoticeSchema>;

export const switcherStateEventSchema = z.object({
  state: switcherStateSchema,
  notice: stateEventNoticeSchema.nullable().optional(),
});

export type SwitcherStateEvent = z.infer<typeof switcherStateEventSchema>;

export const getStateRpc = defineRpc({
  name: "agy_switch.get_state",
  input: z.object({ refreshUsage: z.boolean().optional() }),
  output: switcherStateSchema,
});

export const saveAccountRpc = defineRpc({
  name: "agy_switch.save_account",
  input: z.object({ alias: z.string().trim().min(1).max(40) }),
  output: switcherStateSchema,
});

export const switchAccountRpc = defineRpc({
  name: "agy_switch.switch_account",
  input: z.object({
    accountId: z.string().min(1),
    reloadIdleSessions: z.boolean().optional(),
  }),
  output: switcherStateSchema,
});

export const deleteAccountRpc = defineRpc({
  name: "agy_switch.delete_account",
  input: z.object({ accountId: z.string().min(1) }),
  output: switcherStateSchema,
});

export const setAccountDisabledRpc = defineRpc({
  name: "agy_switch.set_account_disabled",
  input: z.object({
    accountId: z.string().min(1),
    disabled: z.boolean(),
  }),
  output: switcherStateSchema,
});

export const updateAutoSwitchConfigRpc = defineRpc({
  name: "agy_switch.update_auto_switch",
  input: z.object({
    enabled: z.boolean().optional(),
    quotaGroup: autoSwitchQuotaGroupSchema.optional(),
    countdownSeconds: z.number().int().min(0).max(30).optional(),
    reloadIdleSessions: z.boolean().optional(),
    autoResumeFailedTurn: z.boolean().optional(),
  }),
  output: switcherStateSchema,
});

export const controlAutoSwitchRpc = defineRpc({
  name: "agy_switch.control_auto_switch",
  input: z.object({
    action: z.enum(["now", "pause", "resume", "cancel", "select_target"]),
    targetAccountId: z.string().min(1).optional(),
  }),
  output: switcherStateSchema,
});

export const startAddAccountRpc = defineRpc({
  name: "agy_switch.start_add_account",
  input: z.object({}),
  output: z.object({
    loginId: z.string(),
    url: z.string(),
    expiresAt: z.string(),
  }),
});

export const completeAddAccountRpc = defineRpc({
  name: "agy_switch.complete_add_account",
  input: z.object({
    loginId: z.string().min(1),
    code: z.string().min(1),
    alias: z.string().trim().max(40).optional(),
  }),
  output: z.object({
    added: savedAccountSchema,
    state: switcherStateSchema,
  }),
});

export const cancelAddAccountRpc = defineRpc({
  name: "agy_switch.cancel_add_account",
  input: z.object({ loginId: z.string().min(1) }),
  output: z.object({ ok: z.literal(true) }),
});

export const stateEventsSub = defineSubscription({
  name: "agy_switch.state_events",
  input: z.object({}),
  event: switcherStateEventSchema,
});
