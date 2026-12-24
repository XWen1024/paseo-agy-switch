import type {
  AutoSwitchCandidateSummary,
  AutoSwitchQuotaGroup,
  QuotaBucket,
  QuotaGroup,
  SavedAccount,
} from "../shared/contracts";

/**
 * 服务端偶发在剩余额度略高于 0%（如 1%~4%）时即拒绝新请求；
 * 当刚结束的 agy 轮次因配额错误失败且剩余额度 <= 5% 时，视同耗尽。
 */
export const QUOTA_REACHED_PATTERN =
  /quota[\s_]+(?:reached|exceeded|exhausted)|exhausted your (?:capacity|quota)|(?:weekly|5[\s-]*hour|five[\s-]*hour)\s+(?:quota|limit)\s+(?:reached|exceeded|exhausted)|resource_exhausted/i;

export const NEAR_DEPLETED_FRACTION = 0.05;
export const DEFAULT_MIN_CANDIDATE_FRACTION = 0.05;
export const AUTO_SWITCH_COOLDOWN_MS = 120 * 1000;
export const AUTO_SWITCH_FORCE_COOLDOWN_MS = 300 * 1000;
export const QUOTA_ERROR_FORCE_COOLDOWN_MS = 30 * 1000;
export const TURN_FINISH_MIN_GAP_MS = 15 * 1000;
export const DEFERRED_RETRY_INTERVAL_MS = 15 * 1000;
export const QUOTA_ERROR_WINDOW_MS = 5 * 60 * 1000;

export interface QuotaGroupMeta {
  key: string;
  shortName: string;
}

export interface EvaluatedBucket {
  id: string;
  window: "5h" | "weekly";
  rawFraction: number | null;
  effectiveFraction: number | null;
  resetTimeMs: number | null;
  resetTime: string | null;
  isReset: boolean;
}

export interface EvaluatedGroup {
  key: string;
  name: string;
  shortName: string;
  buckets: EvaluatedBucket[];
}

export interface EvaluatedAccountQuota {
  groups: EvaluatedGroup[];
  lowestBucket: EvaluatedBucket | null;
  hasResetBucket: boolean;
}

export interface RankedCandidate {
  account: SavedAccount;
  score5h: number;
  scoreWeekly: number;
  activeWeeklyReady: boolean;
  isReset: boolean;
  lastUsedAtMs: number;
}

export interface DepletionMatch {
  groupKey: string;
  groupName: string;
  bucket: QuotaBucket;
  window: "5h" | "weekly";
  reason: string;
  snoozeKey: string;
  viaQuotaError: boolean;
}

export interface RecentQuotaError {
  accountId: string | null;
  email: string | null;
  model: string | null;
  atMs: number;
}

/** 将 agy usage 返回的分组名称与 bucket id 归一化为逻辑分组键 */
export function quotaGroupMeta(group: Pick<QuotaGroup, "name" | "buckets">, index = 0): QuotaGroupMeta {
  const displayName = String(group.name || "").trim();
  const bucketIds = (Array.isArray(group.buckets) ? group.buckets : [])
    .map((b) => String(b?.id || ""))
    .join(" ");
  const combined = `${displayName} ${bucketIds}`;
  if (/argon/i.test(combined)) {
    return { key: "argon", shortName: "Argon" };
  }
  if (/claude|gpt|openai|\b3p\b/i.test(combined)) {
    return { key: "claude", shortName: "Claude / GPT" };
  }
  if (/gemini/i.test(combined)) {
    return { key: "gemini", shortName: "Gemini" };
  }
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const label = displayName || `Group ${index + 1}`;
  return { key: slug || `group-${index}`, shortName: label };
}

/** 将模型名称/ID 映射到对应的配额分组键 */
export function resolveModelQuotaGroup(
  modelLabel = "",
  groups: readonly Pick<QuotaGroup, "name" | "buckets">[] = [],
): string {
  let raw = String(modelLabel || "").trim();
  if (!raw) return "";
  // 去掉 Paseo `provider/model` 前缀（如 `antigravity/gemini-2.5-pro`）
  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0 && !raw.startsWith("Orchestrator")) {
    raw = raw.slice(slashIdx + 1).trim();
  }
  const isOrchestrator = /^orchestrator\b/i.test(raw);
  if (isOrchestrator) {
    const inner = raw.match(/\(([^)]+)\)/);
    if (inner?.[1]) raw = inner[1].trim();
  }
  const list = Array.isArray(groups) ? groups : [];
  const hasGroups = list.length > 0;
  const groupKeys = hasGroups ? list.map((g, i) => quotaGroupMeta(g, i).key) : [];
  const hasArgon = !hasGroups || groupKeys.includes("argon");
  if (hasArgon && /argon/i.test(raw)) return "argon";
  if (/claude|gpt|openai|\b3p\b/i.test(raw)) return "claude";
  if (isOrchestrator || /gemini|argon/i.test(raw)) return "gemini";
  return "";
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso || iso.startsWith("1970-01-01")) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeWindow(bucket: Pick<QuotaBucket, "id" | "window">): "5h" | "weekly" {
  const win = String(bucket.window || "").trim().toLowerCase();
  if (win === "weekly" || /weekly/i.test(bucket.id || "")) return "weekly";
  return "5h";
}

/**
 * 评估单个配额桶的当前有效剩余比例（离线重算逻辑，不探测闲置账号）。
 * 对非活跃账号：若重置时间已过且快照采样于重置时间之前，视为该周期已恢复至 100%。
 */
export function evaluateBucketStatus(
  bucket: QuotaBucket,
  nowMs = Date.now(),
  opts: { isActive?: boolean; syncedAtMs?: number | null } = {},
): EvaluatedBucket {
  const isActive = Boolean(opts.isActive);
  const syncedAtMs =
    typeof opts.syncedAtMs === "number" && Number.isFinite(opts.syncedAtMs) ? opts.syncedAtMs : null;
  const rawFraction =
    typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)
      ? Math.max(0, Math.min(1, bucket.remainingFraction))
      : null;
  const resetTimeMs = parseTimestampMs(bucket.resetTime);
  const window = normalizeWindow(bucket);
  const snapshotAfterReset = syncedAtMs !== null && resetTimeMs !== null && syncedAtMs >= resetTimeMs;
  const isReset = Boolean(
    !isActive &&
      !snapshotAfterReset &&
      resetTimeMs !== null &&
      nowMs >= resetTimeMs &&
      rawFraction !== null &&
      rawFraction < 1,
  );
  const effectiveFraction = isReset ? 1 : rawFraction;
  return {
    id: bucket.id,
    window,
    rawFraction,
    effectiveFraction,
    resetTimeMs,
    resetTime: bucket.resetTime,
    isReset,
  };
}

/** 汇总单个账户的全部配额分组状态（过滤 disabled 桶，并按时间推进自动识别已重置桶） */
export function summarizeAccountQuota(
  account: Pick<SavedAccount, "groups" | "quotaSyncedAt">,
  nowMs = Date.now(),
  opts: { isActive?: boolean } = {},
): EvaluatedAccountQuota {
  const syncedAtMs = parseTimestampMs(account.quotaSyncedAt);
  const bucketOpts = { isActive: Boolean(opts.isActive), syncedAtMs };
  const seenKeys = new Set<string>();

  const groups: EvaluatedGroup[] = (Array.isArray(account.groups) ? account.groups : []).map((g, index) => {
    const meta = quotaGroupMeta(g, index);
    let key = meta.key;
    if (seenKeys.has(key)) key = `${key}-${index}`;
    seenKeys.add(key);
    return {
      key,
      name: g.name || meta.shortName,
      shortName: meta.shortName,
      buckets: (Array.isArray(g.buckets) ? g.buckets : [])
        .filter((b) => b && !b.disabled)
        .map((b) => evaluateBucketStatus(b, nowMs, bucketOpts)),
    };
  });

  const allBuckets = groups.flatMap((g) => g.buckets);
  let lowestBucket: EvaluatedBucket | null = null;
  for (const b of allBuckets) {
    if (b.effectiveFraction === null) continue;
    if (
      !lowestBucket ||
      b.effectiveFraction < (lowestBucket.effectiveFraction ?? 1) ||
      (b.effectiveFraction === lowestBucket.effectiveFraction &&
        b.window === "5h" &&
        lowestBucket.window !== "5h")
    ) {
      lowestBucket = b;
    }
  }

  return {
    groups,
    lowestBucket,
    hasResetBucket: allBuckets.some((b) => b.isReset),
  };
}

/** 按自动切号分组模式过滤需要监控的配额分组 */
export function filterAutoSwitchGroups(
  groups: readonly QuotaGroup[],
  mode: AutoSwitchQuotaGroup,
  activeModel?: string | null,
): QuotaGroup[] {
  const list = Array.isArray(groups) ? [...groups] : [];
  if (mode === "any") return list;
  let targetKey: string = mode;
  if (mode === "active") {
    const model = String(activeModel || "").trim();
    if (!model) {
      // 未观察到当前模型时：单分组直接返回；多分组回退为所有分组，避免 agy-cli 独立模式下静默失效
      return list;
    }
    targetKey = resolveModelQuotaGroup(model, list);
    if (!targetKey) return [];
  }
  return list.filter((group, index) => quotaGroupMeta(group, index).key === targetKey);
}

/** 判断单个配额桶是否严格耗尽（<= 0%） */
export function isBucketHardDepleted(bucket: QuotaBucket | null | undefined): boolean {
  if (!bucket || bucket.disabled || bucket.remainingFraction === null) return false;
  return bucket.remainingFraction <= 0;
}

/** 判断错误信息是否表明配额已用尽 */
export function isQuotaExhaustedError(message: string | null | undefined): boolean {
  if (!message) return false;
  return QUOTA_REACHED_PATTERN.test(message);
}

function buildDepletionReason(groupMeta: QuotaGroupMeta, window: "5h" | "weekly", viaQuotaError: boolean): string {
  const prefix = groupMeta.key === "gemini" ? "" : `${groupMeta.shortName} `;
  const winLabel = window === "5h" ? "5h" : "周额";
  return viaQuotaError ? `${prefix}${winLabel}已触发上限` : `${prefix}${winLabel}用完`;
}

/**
 * 检测当前活跃账号是否已耗尽配额：
 * 1) 目标分组中任意未禁用桶的 remainingFraction <= 0；
 * 2) 或最近刚在当前账号上发生过配额拒绝错误，且对应分组存在 remainingFraction <= 5% 的桶。
 */
export function detectDepletedGroup(params: {
  groups: readonly QuotaGroup[];
  mode: AutoSwitchQuotaGroup;
  activeAccountId: string | null;
  currentEmail: string | null;
  activeModel?: string | null;
  recentQuotaError?: RecentQuotaError | null;
  preferredGroupKey?: string | null;
  nowMs?: number;
}): DepletionMatch | null {
  const nowMs = params.nowMs ?? Date.now();
  const scoped = filterAutoSwitchGroups(params.groups, params.mode, params.activeModel);
  if (scoped.length === 0) return null;

  const recentErr = params.recentQuotaError;
  const recentErrMatchesAccount = Boolean(
    recentErr &&
      nowMs - recentErr.atMs <= QUOTA_ERROR_WINDOW_MS &&
      ((params.activeAccountId && recentErr.accountId === params.activeAccountId) ||
        (params.currentEmail &&
          recentErr.email &&
          recentErr.email.toLowerCase() === params.currentEmail.toLowerCase()) ||
        (!params.activeAccountId && !recentErr.accountId)),
  );
  const recentErrGroupKey =
    recentErrMatchesAccount && recentErr?.model
      ? resolveModelQuotaGroup(recentErr.model, params.groups)
      : "";

  const matches: DepletionMatch[] = [];

  for (let i = 0; i < scoped.length; i += 1) {
    const group = scoped[i]!;
    const meta = quotaGroupMeta(group, i);
    const activeBuckets = group.buckets.filter((b) => !b.disabled);

    // 优先检查严格 0% 耗尽桶（5h 优先于 weekly 以便提示更精准）
    const hardDepleted =
      activeBuckets.find((b) => normalizeWindow(b) === "5h" && isBucketHardDepleted(b)) ??
      activeBuckets.find((b) => isBucketHardDepleted(b));

    if (hardDepleted) {
      const window = normalizeWindow(hardDepleted);
      matches.push({
        groupKey: meta.key,
        groupName: group.name,
        bucket: hardDepleted,
        window,
        reason: buildDepletionReason(meta, window, false),
        snoozeKey: `${params.activeAccountId ?? params.currentEmail ?? "active"}:${meta.key}:${window}:${hardDepleted.resetTime ?? ""}`,
        viaQuotaError: false,
      });
      continue;
    }

    // 近零错误确认：刚遭遇配额拒绝且剩余 <= 5%
    if (recentErrMatchesAccount && (!recentErrGroupKey || recentErrGroupKey === meta.key)) {
      const nearDepleted = activeBuckets
        .filter((b) => b.remainingFraction !== null && b.remainingFraction <= NEAR_DEPLETED_FRACTION)
        .sort((a, b) => (a.remainingFraction ?? 1) - (b.remainingFraction ?? 1))[0];
      if (nearDepleted) {
        const window = normalizeWindow(nearDepleted);
        matches.push({
          groupKey: meta.key,
          groupName: group.name,
          bucket: nearDepleted,
          window,
          reason: buildDepletionReason(meta, window, true),
          snoozeKey: `${params.activeAccountId ?? params.currentEmail ?? "active"}:${meta.key}:${window}:${nearDepleted.resetTime ?? ""}`,
          viaQuotaError: true,
        });
      }
    }
  }

  if (matches.length === 0) return null;
  if (params.preferredGroupKey) {
    const preferred = matches.find((m) => m.groupKey === params.preferredGroupKey);
    if (preferred) return preferred;
  }
  return matches[0]!;
}

/**
 * 判断账号是否处于“低额度警戒状态”（任意受监控分组存在 <= 5% 的桶），
 * 用于在轮次完成后决定是否立即执行一次强制额度核验。
 */
export function hasNearDepletedBucket(
  groups: readonly QuotaGroup[],
  mode: AutoSwitchQuotaGroup,
  activeModel?: string | null,
): boolean {
  const scoped = filterAutoSwitchGroups(groups, mode, activeModel);
  return scoped.some((group) =>
    group.buckets.some(
      (b) => !b.disabled && b.remainingFraction !== null && b.remainingFraction <= NEAR_DEPLETED_FRACTION,
    ),
  );
}

/**
 * 候选账号排序引擎：
 * 1. 排除当前活跃账号与已禁用账号；
 * 2. 严格按目标配额分组匹配（有本地分组记录但缺失目标分组的账号直接跳过，未同步过的新账号按中性分参与）；
 * 3. 过滤 5h 或周额有效剩余 <= minFraction (默认 5%) 的账号（离线自动重算已过重置时间的桶）；
 * 4. 优先用完“周周期已在计时且 5h/周额均 >= 15%”的账号，避免过早激活全新 100% 账号的 7 天周期；
 * 5. 其次按 5h 剩余高 -> 周额剩余高 -> 最近使用时间更早（LRU）排序。
 */
export function rankAutoSwitchCandidates(
  accounts: readonly SavedAccount[],
  activeAccountId: string | null,
  depletedGroupKey = "",
  nowMs = Date.now(),
  minFraction = DEFAULT_MIN_CANDIDATE_FRACTION,
  options: {
    activeModel?: string | null;
    quotaGroup?: AutoSwitchQuotaGroup;
  } = {},
): RankedCandidate[] {
  const mode: AutoSwitchQuotaGroup = options.quotaGroup ?? "any";
  const resolvedActiveGroup = options.activeModel ? resolveModelQuotaGroup(options.activeModel) : "";
  const targetGroupKey =
    mode === "gemini" || mode === "claude"
      ? mode
      : mode === "active"
        ? depletedGroupKey === "gemini" && resolvedActiveGroup === "argon"
          ? "gemini"
          : resolvedActiveGroup || depletedGroupKey
        : depletedGroupKey;

  const eligible: RankedCandidate[] = [];

  for (const acct of accounts) {
    if (!acct || acct.id === activeAccountId || acct.disabled) continue;

    const summary = summarizeAccountQuota(acct, nowMs, { isActive: false });
    let targetGroup: EvaluatedGroup | null = null;
    if (targetGroupKey) {
      const matching = summary.groups.find((g) => g.key === targetGroupKey) ?? null;
      // 若账号已有历史配额分组记录但不包含目标分组，绝不静默回退到 groups[0]
      if (!matching && summary.groups.length > 0) continue;
      targetGroup = matching;
    } else {
      targetGroup = summary.groups[0] ?? null;
    }

    const buckets = targetGroup ? targetGroup.buckets : summary.groups.flatMap((g) => g.buckets);
    const b5 = buckets.find((b) => b.window === "5h");
    const bw = buckets.find((b) => b.window === "weekly");

    if (b5 && b5.effectiveFraction !== null && b5.effectiveFraction <= minFraction) continue;
    if (bw && bw.effectiveFraction !== null && bw.effectiveFraction <= minFraction) continue;

    const score5h = b5?.effectiveFraction ?? bw?.effectiveFraction ?? 0.5;
    const scoreWeekly = bw?.effectiveFraction ?? 1;

    // 优先用完 7 天周周期已启动且剩余充裕 (>= 15%) 的账号，避免提前消耗全新 100% 账号的周计时器
    const activeWeeklyReady = Boolean(
      bw &&
        bw.resetTimeMs !== null &&
        bw.resetTimeMs > nowMs &&
        !bw.isReset &&
        bw.effectiveFraction !== null &&
        bw.effectiveFraction < 1 &&
        bw.effectiveFraction >= 0.15 &&
        score5h >= 0.15,
    );

    const lastUsedAtMs = acct.lastUsedAt ? Date.parse(acct.lastUsedAt) || 0 : 0;
    const isReset = Boolean(b5?.isReset || bw?.isReset);

    eligible.push({
      account: acct,
      score5h,
      scoreWeekly,
      activeWeeklyReady,
      isReset,
      lastUsedAtMs,
    });
  }

  eligible.sort((a, b) => {
    if (a.activeWeeklyReady !== b.activeWeeklyReady) return a.activeWeeklyReady ? -1 : 1;
    if (b.score5h !== a.score5h) return b.score5h - a.score5h;
    if (b.scoreWeekly !== a.scoreWeekly) return b.scoreWeekly - a.scoreWeekly;
    return a.lastUsedAtMs - b.lastUsedAtMs;
  });

  return eligible;
}

export function toCandidateSummary(candidate: RankedCandidate): AutoSwitchCandidateSummary {
  return {
    id: candidate.account.id,
    alias: candidate.account.alias,
    email: candidate.account.email,
    score5h: candidate.score5h,
    scoreWeekly: candidate.scoreWeekly,
    activeWeeklyReady: candidate.activeWeeklyReady,
    isReset: candidate.isReset,
  };
}
