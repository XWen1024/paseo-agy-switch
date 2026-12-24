import path from "node:path";
import {
  IDLE_AUTO_SWITCH_RUNTIME,
  type AutoSwitchBlocker,
  type AutoSwitchCandidateSummary,
  type AutoSwitchConfig,
  type AutoSwitchRuntime,
  type SavedAccount,
  type StateEventNotice,
  type SwitcherState,
  type SwitcherStateEvent,
  type UsageSnapshot,
} from "../shared/contracts";
import { detectRecentAgyEmail, hasGeminiQuota, queryLocalAgyUsage, resolveAgyBinary } from "./agy";
import {
  AUTO_SWITCH_COOLDOWN_MS,
  DEFAULT_MIN_CANDIDATE_FRACTION,
  DEFERRED_RETRY_INTERVAL_MS,
  QUOTA_ERROR_FORCE_COOLDOWN_MS,
  TURN_FINISH_MIN_GAP_MS,
  detectDepletedGroup,
  hasNearDepletedBucket,
  isQuotaExhaustedError,
  rankAutoSwitchCandidates,
  toCandidateSummary,
  type DepletionMatch,
  type RecentQuotaError,
} from "./auto-switch";
import {
  currentStorageKind,
  extractEmailFromCredential,
  readActiveCredential,
  scanRunningAgyProcesses,
  terminateProcessesGracefully,
  verifyCredentialMatch,
  writeActiveCredential,
  type CredentialSnapshot,
  type ProcessScanResult,
  type RunningAgyProcess,
} from "./credentials";
import { SignInManager } from "./signin";
import { AccountStore, defaultDataDir, type StoreConfig } from "./store";

/** 手动模式按需额度缓存时长：5 分钟（与 Paseo 原生缓存一致，关闭自动切号时零后台轮询） */
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
/** 开启自动切号时的活跃账号额度检查周期：60 秒（仅查当前活跃账号，绝不探测闲置账号） */
const AUTO_SWITCH_POLL_MS = 60 * 1000;
/** 切号后仅自动重载最近 30 分钟内活跃的空闲会话，且单次最多重载 3 个，避免拉起一堆旧 tab */
const RECENT_SESSION_WINDOW_MS = 30 * 60 * 1000;
const MAX_AUTO_RELOAD_SESSIONS = 3;
/** 纯内存活跃记录的兜底过期时长，防止 Paseo API 不可用时残留僵尸锁 */
const MEMORY_TURN_STALE_MS = 30 * 60 * 1000;
/** 切换临界区互斥闸门最长等待时间 */
const SWITCH_BARRIER_TIMEOUT_MS = 10_000;
/** 自动续跑安全护栏：每小时上限 3 次、仅续跑 10 分钟内刚因配额失败的单轮、缓冲 5~7 秒拟人节奏 */
export const MAX_AUTO_RESUMES_PER_HOUR = 3;
const AUTO_RESUME_WINDOW_MS = 60 * 60 * 1000;
const FAILED_TURN_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_AUTO_RESUME_DELAY_MIN_MS = 5_000;
const DEFAULT_AUTO_RESUME_DELAY_JITTER_MS = 2_000;

export interface PaseoAgyAgentInfo {
  id: string;
  title: string | null;
  status: string;
  model: string | null;
  background: boolean;
  runningBackgroundWorkCount: number;
  pendingPermission: boolean;
  updatedAt: string | null;
  lastUserMessageAt: string | null;
}

export interface FailedTurnInspection {
  hasPartialToolWork: boolean;
  lastUserMessageAt: string | null;
}

export interface PaseoHostBridge {
  listAgyAgents(): Promise<PaseoAgyAgentInfo[]>;
  reloadAgent(agentId: string): Promise<void>;
  inspectFailedTurn?(agentId: string, turnId: string | null): Promise<FailedTurnInspection | null>;
  sendMessage?(agentId: string, text: string): Promise<void>;
  notify(input: { title: string; body: string; key?: string }): Promise<void>;
}

export interface SwitcherServiceDeps {
  now?: () => number;
  resolveAgyBinary?: () => Promise<string>;
  queryLocalAgyUsage?: (agyBinary: string, timeoutMs?: number) => Promise<UsageSnapshot>;
  detectRecentAgyEmail?: () => Promise<string | null>;
  readActiveCredential?: () => Promise<CredentialSnapshot>;
  writeActiveCredential?: (snapshot: CredentialSnapshot, agyExecutablePath?: string) => Promise<void>;
  /** 优先使用 fail-closed 进程扫描结果；也兼容简化测试注入数组返回 */
  scanRunningAgyProcesses?: () => Promise<ProcessScanResult>;
  findRunningAgyProcesses?: () => Promise<RunningAgyProcess[]>;
  terminateProcessesGracefully?: (
    pids: readonly number[],
    timeoutMs?: number,
  ) => Promise<{ exited: boolean; remainingPids: number[] }>;
  paseo?: PaseoHostBridge | null;
  autoSwitchPollIntervalMs?: number;
  countdownTickMs?: number;
  deferredRetryIntervalMs?: number;
  autoResumeDelayMs?: number;
}

interface PendingCountdown {
  targetAccountId: string;
  targetAlias: string;
  candidates: AutoSwitchCandidateSummary[];
  depletedGroupKey: string;
  reason: string;
  snoozeKey: string;
  remainingSeconds: number;
  paused: boolean;
  epoch: number;
  timer: NodeJS.Timeout | null;
}

interface DeferredSwitch {
  depletedGroupKey: string;
  reason: string;
  snoozeKey: string;
  deferredReason: string;
  blockers: AutoSwitchBlocker[];
  candidates: AutoSwitchCandidateSummary[];
  targetAccountId: string | null;
  targetAlias: string | null;
  timer: NodeJS.Timeout | null;
}

interface FailedTurnCandidate {
  agentId: string;
  turnId: string | null;
  turnKey: string;
  failedAtMs: number;
  hasPartialToolWork: boolean;
  lastUserMessageAt: string | null;
}

export function isAgyProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return /(?:antigravity|\bagy\b|agy[-_])/i.test(provider);
}

function shortAgentLabel(agent: Pick<PaseoAgyAgentInfo, "id" | "title">): string {
  const title = agent.title?.trim();
  if (title) return title.length > 24 ? `${title.slice(0, 24)}…` : title;
  return `会话 ${agent.id.slice(0, 8)}`;
}

export class SwitcherService {
  private readonly store: AccountStore;
  private readonly signIn: SignInManager;
  private readonly now: () => number;
  private readonly resolveAgyBinaryFn: () => Promise<string>;
  private readonly queryLocalAgyUsageFn: (agyBinary: string, timeoutMs?: number) => Promise<UsageSnapshot>;
  private readonly detectRecentAgyEmailFn: () => Promise<string | null>;
  private readonly readActiveCredentialFn: () => Promise<CredentialSnapshot>;
  private readonly writeActiveCredentialFn: (
    snapshot: CredentialSnapshot,
    agyExecutablePath?: string,
  ) => Promise<void>;
  private readonly scanRunningAgyProcessesFn: () => Promise<ProcessScanResult>;
  private readonly terminateProcessesGracefullyFn: (
    pids: readonly number[],
    timeoutMs?: number,
  ) => Promise<{ exited: boolean; remainingPids: number[] }>;
  private paseoBridge: PaseoHostBridge | null;
  private readonly autoSwitchPollIntervalMs: number;
  private readonly countdownTickMs: number;
  private readonly deferredRetryIntervalMs: number;
  private readonly autoResumeDelayMsOverride: number | null;

  private usageCache: { snapshot: UsageSnapshot; cachedAtMs: number; activeAccountId: string | null } | null = null;
  private cacheLoadedFromDisk = false;
  private inFlightUsage: { epoch: number; promise: Promise<UsageSnapshot> } | null = null;
  /** 每次切换/保存活跃账号递增，防止旧的飞行中查询结果回写污染新账号缓存 */
  private accountEpoch = 0;

  // 切换临界区互斥闸门（配合 agent.open.before 阻止新会话在半切换状态撞入）
  private switchBarrier: Promise<void> | null = null;

  // 自动切号状态机
  private disposed = false;
  private switchingInProgress = false;
  private switchingTarget: {
    id: string;
    alias: string;
    reason: string;
    depletedGroupKey: string;
    candidates: AutoSwitchCandidateSummary[];
  } | null = null;
  /** 记录本地观察到的运行中轮次（含时间戳，便于在实时对账前防僵尸锁死） */
  private readonly runningTurns = new Map<string, number>();
  /** 记录等待用户审批权限的 agy 会话 */
  private readonly pendingPermissions = new Map<string, number>();
  private lastObservedModel: string | null = null;
  private recentQuotaError: RecentQuotaError | null = null;
  private failedTurnCandidate: FailedTurnCandidate | null = null;
  private readonly resumedTurnKeys = new Set<string>();
  private autoResumeTimestamps: number[] = [];
  private autoResumeTimer: NodeJS.Timeout | null = null;
  private snoozedKey: string | null = null;
  private pendingCountdown: PendingCountdown | null = null;
  private deferredSwitch: DeferredSwitch | null = null;
  private lastAutoSwitchedAt: string | null = null;
  private lastAutoSwitchedToAlias: string | null = null;
  private lastAutoResumedAt: string | null = null;
  private lastAutoSwitchError: string | null = null;
  private lastTurnFinishCheckAtMs = 0;
  private lastQuotaErrorForceAtMs = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(event: SwitcherStateEvent) => void>();

  constructor(
    store = new AccountStore(),
    tempLoginDir = path.join(defaultDataDir(), ".login-tmp"),
    deps: SwitcherServiceDeps = {},
  ) {
    this.store = store;
    this.signIn = new SignInManager(tempLoginDir);
    this.now = deps.now ?? (() => Date.now());
    this.resolveAgyBinaryFn = deps.resolveAgyBinary ?? resolveAgyBinary;
    this.queryLocalAgyUsageFn = deps.queryLocalAgyUsage ?? queryLocalAgyUsage;
    this.detectRecentAgyEmailFn = deps.detectRecentAgyEmail ?? detectRecentAgyEmail;
    this.readActiveCredentialFn = deps.readActiveCredential ?? readActiveCredential;
    this.writeActiveCredentialFn = deps.writeActiveCredential ?? writeActiveCredential;
    if (deps.scanRunningAgyProcesses) {
      this.scanRunningAgyProcessesFn = deps.scanRunningAgyProcesses;
    } else if (deps.findRunningAgyProcesses) {
      const legacy = deps.findRunningAgyProcesses;
      this.scanRunningAgyProcessesFn = async () => ({ ok: true, processes: await legacy() });
    } else {
      this.scanRunningAgyProcessesFn = scanRunningAgyProcesses;
    }
    this.terminateProcessesGracefullyFn =
      deps.terminateProcessesGracefully ?? terminateProcessesGracefully;
    this.paseoBridge = deps.paseo ?? null;
    this.autoSwitchPollIntervalMs = deps.autoSwitchPollIntervalMs ?? AUTO_SWITCH_POLL_MS;
    this.countdownTickMs = deps.countdownTickMs ?? 1_000;
    this.deferredRetryIntervalMs = deps.deferredRetryIntervalMs ?? DEFERRED_RETRY_INTERVAL_MS;
    this.autoResumeDelayMsOverride =
      typeof deps.autoResumeDelayMs === "number" ? deps.autoResumeDelayMs : null;
  }

  /** 启动后读取持久化的自动切号配置，决定是否开启活跃账号定时监测 */
  async initialize(): Promise<void> {
    const config = await this.store.readConfig();
    this.syncBackgroundMonitor(config.autoSwitch.enabled);
  }

  setPaseoBridge(bridge: PaseoHostBridge | null): void {
    this.paseoBridge = bridge;
  }

  /** 供 `agent.open.before` 阻塞钩子调用：若当前正在执行凭据切换临界区，礼貌等待切完再放行新会话 */
  async waitForSwitchBarrier(signal?: AbortSignal): Promise<void> {
    const barrier = this.switchBarrier;
    if (!barrier || signal?.aborted) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, SWITCH_BARRIER_TIMEOUT_MS);
      timer.unref();
      signal?.addEventListener("abort", done, { once: true });
      void barrier.finally(done);
    });
  }

  private async withSwitchBarrier<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.switchBarrier = barrier;
    try {
      return await fn();
    } finally {
      if (this.switchBarrier === barrier) {
        this.switchBarrier = null;
      }
      release();
    }
  }

  subscribe(listener: (event: SwitcherStateEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(state: SwitcherState, notice?: StateEventNotice | null): void {
    if (this.listeners.size === 0) return;
    const event: SwitcherStateEvent = notice ? { state, notice } : { state };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅回调异常不影响其他订阅者
      }
    }
  }

  private async broadcastCurrentState(notice?: StateEventNotice | null): Promise<void> {
    if (this.listeners.size === 0) return;
    const config = await this.store.readConfig();
    const state = this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
    this.emitState(state, notice);
  }

  private syncBackgroundMonitor(enabled: boolean): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (!enabled || this.disposed) return;

    this.pollTimer = setInterval(() => {
      void this.runBackgroundPoll().catch(() => undefined);
    }, this.autoSwitchPollIntervalMs);
    this.pollTimer.unref();
  }

  private async runBackgroundPoll(): Promise<void> {
    if (this.disposed || this.switchingInProgress) return;
    const config = await this.store.readConfig();
    if (!config.autoSwitch.enabled) {
      this.syncBackgroundMonitor(false);
      return;
    }
    if (this.pendingCountdown) return;
    if (this.runningTurns.size > 0 || this.pendingPermissions.size > 0) return;
    if (config.accounts.length < 2) return;

    const nowMs = this.now();
    const cacheAge = this.usageCache ? nowMs - this.usageCache.cachedAtMs : Infinity;
    if (cacheAge < this.autoSwitchPollIntervalMs - 2_000) return;

    await this.getUsage(true, { allowAutoSwitch: true });
    await this.broadcastCurrentState();
  }

  private clearCountdown(): void {
    if (this.pendingCountdown?.timer) {
      clearInterval(this.pendingCountdown.timer);
    }
    this.pendingCountdown = null;
  }

  private clearDeferred(): void {
    if (this.deferredSwitch?.timer) {
      clearTimeout(this.deferredSwitch.timer);
    }
    this.deferredSwitch = null;
  }

  private clearPendingAutoResume(): void {
    if (this.autoResumeTimer) {
      clearTimeout(this.autoResumeTimer);
      this.autoResumeTimer = null;
    }
  }

  private buildAutoSwitchRuntime(config: StoreConfig): AutoSwitchRuntime {
    const nowMs = this.now();
    const cooldownEndMs =
      config.lastAutoSwitchAtMs > 0 ? config.lastAutoSwitchAtMs + AUTO_SWITCH_COOLDOWN_MS : 0;
    const cooldownUntil = cooldownEndMs > nowMs ? new Date(cooldownEndMs).toISOString() : null;

    if (this.switchingInProgress) {
      return {
        ...IDLE_AUTO_SWITCH_RUNTIME,
        status: "switching",
        reason: this.switchingTarget?.reason ?? "正在自动切换账户",
        depletedGroupKey: this.switchingTarget?.depletedGroupKey ?? null,
        targetAccountId: this.switchingTarget?.id ?? null,
        targetAlias: this.switchingTarget?.alias ?? null,
        candidates: this.switchingTarget?.candidates ?? [],
        cooldownUntil,
        lastSwitchedAt: this.lastAutoSwitchedAt,
        lastSwitchedToAlias: this.lastAutoSwitchedToAlias,
        lastResumedAt: this.lastAutoResumedAt,
        lastError: this.lastAutoSwitchError,
      };
    }

    if (this.pendingCountdown) {
      return {
        ...IDLE_AUTO_SWITCH_RUNTIME,
        status: "countdown",
        reason: this.pendingCountdown.reason,
        depletedGroupKey: this.pendingCountdown.depletedGroupKey,
        targetAccountId: this.pendingCountdown.targetAccountId,
        targetAlias: this.pendingCountdown.targetAlias,
        candidates: this.pendingCountdown.candidates,
        remainingSeconds: Math.max(0, this.pendingCountdown.remainingSeconds),
        paused: this.pendingCountdown.paused,
        cooldownUntil,
        lastSwitchedAt: this.lastAutoSwitchedAt,
        lastSwitchedToAlias: this.lastAutoSwitchedToAlias,
        lastResumedAt: this.lastAutoResumedAt,
        lastError: this.lastAutoSwitchError,
      };
    }

    if (this.deferredSwitch) {
      return {
        ...IDLE_AUTO_SWITCH_RUNTIME,
        status: "deferred",
        reason: this.deferredSwitch.reason,
        depletedGroupKey: this.deferredSwitch.depletedGroupKey,
        targetAccountId: this.deferredSwitch.targetAccountId,
        targetAlias: this.deferredSwitch.targetAlias,
        candidates: this.deferredSwitch.candidates,
        deferredReason: this.deferredSwitch.deferredReason,
        blockers: this.deferredSwitch.blockers,
        cooldownUntil,
        lastSwitchedAt: this.lastAutoSwitchedAt,
        lastSwitchedToAlias: this.lastAutoSwitchedToAlias,
        lastResumedAt: this.lastAutoResumedAt,
        lastError: this.lastAutoSwitchError,
      };
    }

    return {
      ...IDLE_AUTO_SWITCH_RUNTIME,
      cooldownUntil,
      snoozed: this.snoozedKey !== null,
      lastSwitchedAt: this.lastAutoSwitchedAt,
      lastSwitchedToAlias: this.lastAutoSwitchedToAlias,
      lastResumedAt: this.lastAutoResumedAt,
      lastError: this.lastAutoSwitchError,
    };
  }

  private buildStateFromConfig(
    config: StoreConfig,
    usage: UsageSnapshot | null,
    detectedEmail: string | null,
  ): SwitcherState {
    const configuredActive = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;

    let activeAccount = configuredActive;
    if (!activeAccount && detectedEmail) {
      activeAccount =
        config.accounts.find(
          (item) => item.email?.toLowerCase() === detectedEmail.toLowerCase(),
        ) ?? null;
    }

    const currentEmail =
      usage?.status === "signed-out"
        ? null
        : (activeAccount?.email ?? detectedEmail ?? null);

    return {
      activeAccountId: activeAccount?.id ?? null,
      currentEmail,
      accounts: config.accounts,
      usage,
      storageKind: currentStorageKind(),
      autoSwitchConfig: config.autoSwitch,
      autoSwitch: this.buildAutoSwitchRuntime(config),
    };
  }

  /** 启动后首次按需加载磁盘上保存的最近一次有效额度缓存，避免重启客户端先闪 "-" */
  private async hydrateUsageCache(activeAccountId: string | null): Promise<void> {
    if (this.cacheLoadedFromDisk) return;
    this.cacheLoadedFromDisk = true;
    const persisted = await this.store.readUsageCache();
    if (
      persisted &&
      persisted.activeAccountId === activeAccountId &&
      hasGeminiQuota(persisted.snapshot)
    ) {
      this.usageCache = persisted;
    }
  }

  /** 按需获取当前活跃账号额度（带缓存与并发去重，绝不探测闲置账号） */
  async getUsage(
    forceRefresh = false,
    options?: { allowAutoSwitch?: boolean; preferredGroupKey?: string | null },
  ): Promise<UsageSnapshot> {
    const config = await this.store.readConfig();
    await this.hydrateUsageCache(config.activeAccountId);

    const nowMs = this.now();
    const cacheTtl = config.autoSwitch.enabled
      ? Math.min(USAGE_CACHE_TTL_MS, this.autoSwitchPollIntervalMs)
      : USAGE_CACHE_TTL_MS;

    if (
      !forceRefresh &&
      this.usageCache &&
      this.usageCache.activeAccountId === config.activeAccountId &&
      nowMs - this.usageCache.cachedAtMs < cacheTtl
    ) {
      if (options?.allowAutoSwitch && config.autoSwitch.enabled) {
        await this.evaluateAutoSwitch(this.usageCache.snapshot, config, {
          preferredGroupKey: options.preferredGroupKey,
        });
      }
      return this.usageCache.snapshot;
    }

    const requestEpoch = this.accountEpoch;
    if (!forceRefresh && this.inFlightUsage && this.inFlightUsage.epoch === requestEpoch) {
      return this.inFlightUsage.promise;
    }

    const promise: Promise<UsageSnapshot> = (async (): Promise<UsageSnapshot> => {
      const agyBinary = await this.resolveAgyBinaryFn();
      const snapshot = await this.queryLocalAgyUsageFn(agyBinary);

      // 若查询期间插件已销毁或用户/自动切号已切换账号，丢弃过期结果，绝不写入缓存或磁盘
      if (this.disposed || this.accountEpoch !== requestEpoch) {
        return snapshot;
      }

      if (snapshot.status === "signed-in" && !hasGeminiQuota(snapshot)) {
        if (this.usageCache && this.usageCache.activeAccountId === config.activeAccountId) {
          return this.usageCache.snapshot;
        }
        return {
          status: "error",
          groups: [],
          checkedAt: snapshot.checkedAt,
          error: "本次未获取到 Gemini 额度分组，请点击右上角刷新重试。",
        };
      }

      let latestConfig = config;
      if (hasGeminiQuota(snapshot)) {
        const cachedAtMs = this.now();
        this.usageCache = {
          snapshot,
          cachedAtMs,
          activeAccountId: config.activeAccountId,
        };
        await this.store.writeUsageCache(this.usageCache).catch(() => undefined);

        const targetId = await this.resolveActiveAccountIdForQuota(config);
        if (targetId && this.accountEpoch === requestEpoch) {
          const updated = await this.store
            .recordAccountQuota(targetId, snapshot.groups, snapshot.checkedAt)
            .catch(() => null);
          if (updated) latestConfig = updated;
        }

        if (options?.allowAutoSwitch !== false && latestConfig.autoSwitch.enabled) {
          await this.evaluateAutoSwitch(snapshot, latestConfig, {
            preferredGroupKey: options?.preferredGroupKey,
          });
        }
      } else if (snapshot.status === "signed-out") {
        this.usageCache = null;
        this.clearCountdown();
        this.clearDeferred();
        await this.store.clearUsageCache();
      }
      return snapshot;
    })();

    this.inFlightUsage = { epoch: requestEpoch, promise };
    try {
      return await promise;
    } finally {
      if (this.inFlightUsage?.promise === promise) {
        this.inFlightUsage = null;
      }
    }
  }

  private async resolveActiveAccountIdForQuota(config: StoreConfig): Promise<string | null> {
    if (
      config.activeAccountId &&
      config.accounts.some((item) => item.id === config.activeAccountId)
    ) {
      return config.activeAccountId;
    }
    const email = await this.detectRecentAgyEmailFn().catch(() => null);
    if (!email) return null;
    return (
      config.accounts.find((item) => item.email?.toLowerCase() === email.toLowerCase())?.id ?? null
    );
  }

  async getState(options?: { refreshUsage?: boolean }): Promise<SwitcherState> {
    const usage = await this.getUsage(options?.refreshUsage === true, { allowAutoSwitch: true });
    const config = await this.store.readConfig();
    this.syncBackgroundMonitor(config.autoSwitch.enabled);

    const detectedEmail = usage.status === "signed-in" ? await this.detectRecentAgyEmailFn() : null;
    return this.buildStateFromConfig(config, usage, detectedEmail);
  }

  async saveCurrentAccount(alias: string): Promise<SwitcherState> {
    const [credential, detectedEmail] = await Promise.all([
      this.readActiveCredentialFn(),
      this.detectRecentAgyEmailFn(),
    ]);
    const email = extractEmailFromCredential(credential) ?? detectedEmail;
    const cachedSnapshot =
      this.usageCache && hasGeminiQuota(this.usageCache.snapshot) ? this.usageCache.snapshot : null;

    const { config, saved } = await this.store.saveAccountSnapshot({
      alias,
      email,
      credential,
      markActive: true,
      ...(cachedSnapshot
        ? { groups: cachedSnapshot.groups, quotaSyncedAt: cachedSnapshot.checkedAt }
        : {}),
    });

    if (this.usageCache && hasGeminiQuota(this.usageCache.snapshot)) {
      this.usageCache = { ...this.usageCache, activeAccountId: saved.id };
      await this.store.writeUsageCache(this.usageCache).catch(() => undefined);
    }

    const usage = this.usageCache?.snapshot ?? (await this.getUsage(false, { allowAutoSwitch: false }));
    const state = this.buildStateFromConfig(config, usage, saved.email);
    this.emitState(state);
    return state;
  }

  async startAddAccount(): Promise<{ loginId: string; url: string; expiresAt: string }> {
    const agyBinary = await this.resolveAgyBinaryFn();
    return this.signIn.start(agyBinary);
  }

  async completeAddAccount(params: {
    loginId: string;
    code: string;
    alias?: string;
  }): Promise<{ added: SavedAccount; state: SwitcherState }> {
    const { credential, email } = await this.signIn.complete(params.loginId, params.code);
    const fallbackAlias = email ? email.split("@")[0]! : `account-${this.now().toString(36)}`;
    const resolvedAlias = params.alias?.trim() || fallbackAlias;

    const { config, saved } = await this.store.saveAccountSnapshot({
      alias: resolvedAlias,
      email,
      credential,
      markActive: false,
    });

    const state = this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
    this.emitState(state);
    return { added: saved, state };
  }

  async cancelAddAccount(loginId: string): Promise<{ ok: true }> {
    await this.signIn.cancel(loginId);
    return { ok: true };
  }

  async setAccountDisabled(accountId: string, disabled: boolean): Promise<SwitcherState> {
    const config = await this.store.setAccountDisabled(accountId, disabled);
    if (disabled && this.pendingCountdown?.targetAccountId === accountId) {
      this.clearCountdown();
    }
    if (config.autoSwitch.enabled && this.usageCache?.snapshot.status === "signed-in") {
      await this.evaluateAutoSwitch(this.usageCache.snapshot, config);
    }
    const latestConfig = await this.store.readConfig();
    const state = this.buildStateFromConfig(latestConfig, this.usageCache?.snapshot ?? null, null);
    this.emitState(state);
    return state;
  }

  async updateAutoSwitchConfig(patch: Partial<AutoSwitchConfig>): Promise<SwitcherState> {
    const config = await this.store.updateAutoSwitchConfig(patch);
    this.syncBackgroundMonitor(config.autoSwitch.enabled);

    if (!config.autoSwitch.enabled) {
      this.clearCountdown();
      this.clearDeferred();
      this.clearPendingAutoResume();
      this.snoozedKey = null;
      this.lastAutoSwitchError = null;
    } else {
      this.snoozedKey = null;
      this.lastAutoSwitchError = null;
      if (this.usageCache?.snapshot.status === "signed-in") {
        await this.evaluateAutoSwitch(this.usageCache.snapshot, config);
      }
    }

    const latestConfig = await this.store.readConfig();
    const state = this.buildStateFromConfig(latestConfig, this.usageCache?.snapshot ?? null, null);
    this.emitState(state);
    return state;
  }

  async controlAutoSwitch(params: {
    action: "now" | "pause" | "resume" | "cancel" | "select_target";
    targetAccountId?: string;
  }): Promise<SwitcherState> {
    const config = await this.store.readConfig();

    if (params.action === "cancel") {
      const snoozeKey = this.pendingCountdown?.snoozeKey ?? this.deferredSwitch?.snoozeKey ?? null;
      this.clearCountdown();
      this.clearDeferred();
      this.clearPendingAutoResume();
      if (snoozeKey) this.snoozedKey = snoozeKey;
      const state = this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
      this.emitState(state, { variant: "info", message: "已取消本次自动切号（当前耗尽周期内不再重复提醒）" });
      return state;
    }

    if (params.action === "pause" && this.pendingCountdown) {
      this.pendingCountdown.paused = true;
      const state = this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
      this.emitState(state);
      return state;
    }

    if (params.action === "resume" && this.pendingCountdown) {
      this.pendingCountdown.paused = false;
      const state = this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
      this.emitState(state);
      return state;
    }

    if (params.action === "select_target" && params.targetAccountId && this.pendingCountdown) {
      const found = this.pendingCountdown.candidates.find((c) => c.id === params.targetAccountId);
      if (found) {
        this.pendingCountdown.targetAccountId = found.id;
        this.pendingCountdown.targetAlias = found.alias;
      }
      const state = this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
      this.emitState(state);
      return state;
    }

    if (params.action === "now") {
      const activePending = this.pendingCountdown;
      const activeDeferred = this.deferredSwitch;
      const targetId =
        params.targetAccountId ?? activePending?.targetAccountId ?? activeDeferred?.targetAccountId;
      if (targetId) {
        const depletionStub: DepletionMatch = {
          groupKey: activePending?.depletedGroupKey ?? activeDeferred?.depletedGroupKey ?? "",
          groupName: "",
          bucket: {
            id: "",
            name: "",
            window: "5h",
            remainingFraction: 0,
            resetTime: null,
            disabled: false,
          },
          window: "5h",
          reason: activePending?.reason ?? activeDeferred?.reason ?? "额度用完",
          snoozeKey: activePending?.snoozeKey ?? activeDeferred?.snoozeKey ?? "",
          viaQuotaError: false,
        };
        await this.executeAutoSwitch(targetId, depletionStub, { manualClick: true });
      }
      const latest = await this.store.readConfig();
      return this.buildStateFromConfig(latest, this.usageCache?.snapshot ?? null, null);
    }

    return this.buildStateFromConfig(config, this.usageCache?.snapshot ?? null, null);
  }

  /**
   * 手动切换账号（~50ms 秒级返回，额度刷新交由前端异步触发）。
   * 若开启 `reloadIdleSessions` 且仅有空闲的 Paseo 托管 `agy acp` 进程（无运行中任务/后台任务/待审批权限），
   * 自动优雅关闭并在切号回读校验后精准重载最近活跃会话。
   */
  async switchAccount(
    accountId: string,
    options?: { reloadIdleSessions?: boolean },
  ): Promise<SwitcherState> {
    this.clearCountdown();
    this.clearDeferred();
    this.clearPendingAutoResume();
    this.snoozedKey = null;
    this.lastAutoSwitchError = null;

    const config = await this.store.readConfig();
    const reloadIdle = options?.reloadIdleSessions ?? config.autoSwitch.reloadIdleSessions;

    const result = await this.performSwitch(accountId, {
      auto: false,
      reloadIdleSessions: reloadIdle,
    });
    if (!result) {
      throw new Error("切换账号被延迟，请稍后重试。");
    }
    this.emitState(result.state);
    return result.state;
  }

  async deleteAccount(accountId: string): Promise<SwitcherState> {
    if (this.pendingCountdown?.targetAccountId === accountId) {
      this.clearCountdown();
    }
    const nextConfig = await this.store.deleteAccount(accountId);
    const state = this.buildStateFromConfig(nextConfig, this.usageCache?.snapshot ?? null, null);
    this.emitState(state);
    return state;
  }

  async getActiveAccountDisplay(): Promise<{ key: string; label?: string }> {
    const config = await this.store.readConfig();
    const active = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;
    const email = active?.email ?? (await this.detectRecentAgyEmailFn());
    const label =
      active?.alias && email ? `${active.alias} (${email})` : (active?.alias ?? email ?? undefined);
    return {
      key: active ? `saved-${active.id}` : "system-default",
      ...(label ? { label } : {}),
    };
  }

  /** Paseo 生命周期钩子：agy 轮次开始 */
  async handleAgentTurnBefore(params: {
    agentId: string;
    provider: string;
    model?: string | null;
    title?: string | null;
  }): Promise<void> {
    if (this.disposed || !isAgyProvider(params.provider)) return;
    this.runningTurns.set(params.agentId, this.now());
    if (params.model) this.lastObservedModel = params.model;
    // 用户或会话开始跑新轮次时，取消之前排队的自动续跑，避免抢发消息
    if (this.failedTurnCandidate?.agentId === params.agentId) {
      this.clearPendingAutoResume();
    }

    if (this.pendingCountdown) {
      const { depletedGroupKey, reason, snoozeKey, candidates, targetAccountId, targetAlias } =
        this.pendingCountdown;
      this.clearCountdown();
      const label = params.title?.trim() || `会话 ${params.agentId.slice(0, 8)}`;
      this.scheduleDeferredSwitch({
        depletedGroupKey,
        reason,
        snoozeKey,
        deferredReason: `检测到「${label}」开始运行，将在全部任务完成后自动切换`,
        blockers: [{ kind: "running_turn", label, detail: "agy 对话正在生成回复" }],
        candidates,
        targetAccountId,
        targetAlias,
      });
      await this.broadcastCurrentState();
    }
  }

  /** Paseo 生命周期钩子：agy 请求权限审批 */
  async handleAgentPermissionBefore(params: {
    agentId: string;
    provider: string;
    title?: string | null;
  }): Promise<void> {
    if (this.disposed || !isAgyProvider(params.provider)) return;
    this.pendingPermissions.set(params.agentId, this.now());

    if (this.pendingCountdown) {
      const { depletedGroupKey, reason, snoozeKey, candidates, targetAccountId, targetAlias } =
        this.pendingCountdown;
      this.clearCountdown();
      const label = params.title?.trim() || `会话 ${params.agentId.slice(0, 8)}`;
      this.scheduleDeferredSwitch({
        depletedGroupKey,
        reason,
        snoozeKey,
        deferredReason: `「${label}」存在待审批权限，已顺延自动切号以避免中断操作`,
        blockers: [{ kind: "pending_permission", label, detail: "等待权限审批，暂不中断" }],
        candidates,
        targetAccountId,
        targetAlias,
      });
      await this.broadcastCurrentState();
    }
  }

  /** Paseo 生命周期钩子：agy 权限审批已解决 */
  async handleAgentPermissionAfter(params: {
    agentId: string;
    provider: string;
  }): Promise<void> {
    if (this.disposed || !isAgyProvider(params.provider)) return;
    this.pendingPermissions.delete(params.agentId);

    if (this.deferredSwitch) {
      const config = await this.store.readConfig();
      if (config.autoSwitch.enabled && this.usageCache?.snapshot.status === "signed-in") {
        await this.evaluateAutoSwitch(this.usageCache.snapshot, config, {
          preferredGroupKey: this.deferredSwitch.depletedGroupKey,
        });
        await this.broadcastCurrentState();
      }
    }
  }

  /** Paseo 生命周期钩子：agy 轮次结束（含成功、配额失败或取消） */
  async handleAgentTurnAfter(params: {
    agentId: string;
    provider: string;
    turnId?: string | null;
    outcome:
      | { kind: "completed" }
      | { kind: "failed"; error: { message: string; code?: string } }
      | { kind: "canceled"; reason: string };
    model?: string | null;
  }): Promise<void> {
    if (this.disposed || !isAgyProvider(params.provider)) return;
    this.runningTurns.delete(params.agentId);
    if (params.model) this.lastObservedModel = params.model;

    const config = await this.store.readConfig();
    if (!config.autoSwitch.enabled) return;

    const nowMs = this.now();
    const active = config.activeAccountId
      ? config.accounts.find((item) => item.id === config.activeAccountId) ?? null
      : null;

    if (params.outcome.kind === "failed" && isQuotaExhaustedError(params.outcome.error.message)) {
      this.recentQuotaError = {
        accountId: config.activeAccountId,
        email: active?.email ?? null,
        model: this.lastObservedModel,
        atMs: nowMs,
      };

      // 记录刚因配额耗尽失败的轮次（供可选自动续跑使用，严格单轮仅限 1 次）
      const turnId = params.turnId ?? null;
      const turnKey = `${params.agentId}:${turnId ?? nowMs}`;
      const inspection = await this.paseoBridge
        ?.inspectFailedTurn?.(params.agentId, turnId)
        .catch(() => null);
      this.failedTurnCandidate = {
        agentId: params.agentId,
        turnId,
        turnKey,
        failedAtMs: nowMs,
        hasPartialToolWork: inspection?.hasPartialToolWork ?? false,
        lastUserMessageAt: inspection?.lastUserMessageAt ?? null,
      };

      if (nowMs - this.lastQuotaErrorForceAtMs >= QUOTA_ERROR_FORCE_COOLDOWN_MS) {
        this.lastQuotaErrorForceAtMs = nowMs;
        await this.getUsage(true, { allowAutoSwitch: true });
        await this.broadcastCurrentState();
      } else if (this.usageCache?.snapshot.status === "signed-in") {
        await this.evaluateAutoSwitch(this.usageCache.snapshot, config);
        await this.broadcastCurrentState();
      }
      return;
    }

    // 正常完成时，如果之前记录了该会话的失败轮次则清除，避免误续跑
    if (this.failedTurnCandidate?.agentId === params.agentId) {
      this.failedTurnCandidate = null;
    }

    if (this.deferredSwitch) {
      const cacheAge = this.usageCache ? nowMs - this.usageCache.cachedAtMs : Infinity;
      if (cacheAge >= TURN_FINISH_MIN_GAP_MS) {
        this.lastTurnFinishCheckAtMs = nowMs;
        await this.getUsage(true, {
          allowAutoSwitch: true,
          preferredGroupKey: this.deferredSwitch.depletedGroupKey,
        });
      } else if (this.usageCache?.snapshot.status === "signed-in") {
        await this.evaluateAutoSwitch(this.usageCache.snapshot, config, {
          preferredGroupKey: this.deferredSwitch.depletedGroupKey,
        });
      }
      await this.broadcastCurrentState();
      return;
    }

    const nearDepleted = Boolean(
      this.usageCache?.snapshot.status === "signed-in" &&
        hasNearDepletedBucket(
          this.usageCache.snapshot.groups,
          config.autoSwitch.quotaGroup,
          this.lastObservedModel,
        ),
    );
    if (nearDepleted && nowMs - this.lastTurnFinishCheckAtMs >= TURN_FINISH_MIN_GAP_MS) {
      this.lastTurnFinishCheckAtMs = nowMs;
      await this.getUsage(true, { allowAutoSwitch: true });
      await this.broadcastCurrentState();
      return;
    }

    if (
      nowMs - this.lastTurnFinishCheckAtMs >= TURN_FINISH_MIN_GAP_MS &&
      (!this.usageCache || nowMs - this.usageCache.cachedAtMs >= this.autoSwitchPollIntervalMs)
    ) {
      this.lastTurnFinishCheckAtMs = nowMs;
      await this.getUsage(true, { allowAutoSwitch: true });
      await this.broadcastCurrentState();
    }
  }

  /** Paseo 生命周期钩子：agy 会话关闭或归档 */
  async handleAgentClosed(params: { agentId: string; provider: string }): Promise<void> {
    if (this.disposed || !isAgyProvider(params.provider)) return;
    this.runningTurns.delete(params.agentId);
    this.pendingPermissions.delete(params.agentId);
    if (this.failedTurnCandidate?.agentId === params.agentId) {
      this.failedTurnCandidate = null;
      this.clearPendingAutoResume();
    }

    if (this.deferredSwitch) {
      const config = await this.store.readConfig();
      if (config.autoSwitch.enabled && this.usageCache?.snapshot.status === "signed-in") {
        await this.evaluateAutoSwitch(this.usageCache.snapshot, config, {
          preferredGroupKey: this.deferredSwitch.depletedGroupKey,
        });
        await this.broadcastCurrentState();
      }
    }
  }

  /**
   * 汇总当前全部阻止安全切号的 Paseo 活跃项，并用实时列表对账清理内存中可能残留的僵尸记录。
   * 覆盖：运行中轮次、初始化中会话、后台 agent、运行中后台子任务（backgroundWork）、待审批权限。
   */
  private async inspectPaseoAgentsAndBlockers(): Promise<{
    agents: PaseoAgyAgentInfo[];
    blockers: AutoSwitchBlocker[];
    bridgeQueried: boolean;
  }> {
    const nowMs = this.now();
    // 清理过久的纯内存兜底记录
    for (const [id, startedAt] of this.runningTurns) {
      if (nowMs - startedAt > MEMORY_TURN_STALE_MS) this.runningTurns.delete(id);
    }
    for (const [id, requestedAt] of this.pendingPermissions) {
      if (nowMs - requestedAt > MEMORY_TURN_STALE_MS) this.pendingPermissions.delete(id);
    }

    if (this.paseoBridge) {
      try {
        const agents = await this.paseoBridge.listAgyAgents();
        const activeWithModel = agents.find((a) => a.model);
        if (activeWithModel?.model) {
          this.lastObservedModel = activeWithModel.model;
        }

        // 以 Paseo 实时快照为准对账，自动清理因会话崩溃残留的僵尸 runningTurns / pendingPermissions
        const liveById = new Map(agents.map((a) => [a.id, a]));
        for (const id of [...this.runningTurns.keys()]) {
          const live = liveById.get(id);
          if (!live || (live.status !== "running" && live.status !== "initializing")) {
            this.runningTurns.delete(id);
          }
        }
        for (const id of [...this.pendingPermissions.keys()]) {
          const live = liveById.get(id);
          if (!live || !live.pendingPermission) {
            this.pendingPermissions.delete(id);
          }
        }

        const blockers: AutoSwitchBlocker[] = [];
        for (const agent of agents) {
          const label = shortAgentLabel(agent);
          if (agent.status === "running" || agent.status === "initializing") {
            blockers.push({
              kind: "running_turn",
              label,
              detail: agent.background ? "后台 agy 会话正在运行" : "agy 对话正在生成回复",
            });
          }
          if (agent.runningBackgroundWorkCount > 0) {
            blockers.push({
              kind: "background_work",
              label,
              detail: `${agent.runningBackgroundWorkCount} 个后台子任务运行中`,
            });
          }
          if (agent.pendingPermission) {
            blockers.push({
              kind: "pending_permission",
              label,
              detail: "等待权限审批，暂不中断",
            });
          }
        }

        return { agents, blockers, bridgeQueried: true };
      } catch {
        // Paseo API 偶发查询失败时退回内存追踪记录
      }
    }

    const blockers: AutoSwitchBlocker[] = [];
    for (const id of this.runningTurns.keys()) {
      blockers.push({
        kind: "running_turn",
        label: `会话 ${id.slice(0, 8)}`,
        detail: "agy 对话正在生成回复",
      });
    }
    for (const id of this.pendingPermissions.keys()) {
      blockers.push({
        kind: "pending_permission",
        label: `会话 ${id.slice(0, 8)}`,
        detail: "等待权限审批，暂不中断",
      });
    }
    return { agents: [], blockers, bridgeQueried: false };
  }

  private summarizeBlockers(blockers: readonly AutoSwitchBlocker[]): string {
    if (blockers.length === 0) return "等待当前 agy 任务或进程结束";
    const first = blockers[0]!;
    if (blockers.length === 1) {
      return `${first.label}：${first.detail}`;
    }
    return `${first.label}（${first.detail}）等 ${blockers.length} 项阻塞中`;
  }

  private collectProcessBlockers(
    scan: ProcessScanResult,
    reloadIdleSessions: boolean,
    hasBridge: boolean,
  ): AutoSwitchBlocker[] {
    if (!scan.ok) {
      return [
        {
          kind: "process_probe_failed",
          label: "进程安全检测",
          detail: scan.error,
        },
      ];
    }
    if (scan.processes.length === 0) return [];

    const canGracefullyReload =
      reloadIdleSessions && hasBridge && scan.processes.every((p) => p.ownedByPaseo);
    if (canGracefullyReload) return [];

    const blockers: AutoSwitchBlocker[] = [];
    for (const proc of scan.processes) {
      if (proc.ownedByPaseo && !reloadIdleSessions) {
        blockers.push({
          kind: "external_process",
          label: "Paseo 空闲 agy 会话",
          detail: `PID ${proc.pid}（未开启空闲会话自动重载）`,
        });
      } else if (proc.kind === "language-server") {
        blockers.push({
          kind: "external_process",
          label: "agy language_server",
          detail: `PID ${proc.pid} 运行中`,
        });
      } else if (!proc.ownedByPaseo) {
        blockers.push({
          kind: "external_process",
          label: proc.isAcp ? "外部 agy acp 进程" : "外部终端 agy 进程",
          detail: `PID ${proc.pid} 运行中`,
        });
      }
    }
    if (blockers.length === 0 && scan.processes.length > 0) {
      blockers.push({
        kind: "external_process",
        label: "运行中 agy 进程",
        detail: `PID ${scan.processes.map((p) => p.pid).join(", ")}`,
      });
    }
    return blockers;
  }

  private scheduleDeferredSwitch(
    params: Omit<DeferredSwitch, "timer">,
    retryDelayMs = this.deferredRetryIntervalMs,
  ): void {
    this.clearDeferred();
    const timer = setTimeout(() => {
      void this.retryDeferredSwitch().catch(() => undefined);
    }, Math.max(500, retryDelayMs));
    timer.unref();
    this.deferredSwitch = { ...params, timer };
  }

  private async retryDeferredSwitch(): Promise<void> {
    if (this.disposed || this.switchingInProgress || !this.deferredSwitch) return;
    const preferredGroupKey = this.deferredSwitch.depletedGroupKey;
    const config = await this.store.readConfig();
    if (!config.autoSwitch.enabled) {
      this.clearDeferred();
      await this.broadcastCurrentState();
      return;
    }
    if (this.usageCache?.snapshot.status === "signed-in") {
      await this.evaluateAutoSwitch(this.usageCache.snapshot, config, { preferredGroupKey });
      await this.broadcastCurrentState();
    }
  }

  /** 核心自动切号评估入口：耗尽检测 -> 静默 -> 候选排序 -> 冷却 -> 全量活跃/进程守卫 -> 倒计时或即切 */
  async evaluateAutoSwitch(
    snapshot: UsageSnapshot,
    config: StoreConfig,
    options?: { preferredGroupKey?: string | null },
  ): Promise<void> {
    if (this.disposed || this.switchingInProgress) return;
    if (!config.autoSwitch.enabled) {
      this.clearCountdown();
      this.clearDeferred();
      return;
    }
    if (snapshot.status !== "signed-in" || config.accounts.length < 2) {
      this.clearCountdown();
      this.clearDeferred();
      return;
    }

    const nowMs = this.now();
    const activeAccountId = await this.resolveActiveAccountIdForQuota(config);
    const activeAccount = activeAccountId
      ? config.accounts.find((item) => item.id === activeAccountId) ?? null
      : null;

    const depletion = detectDepletedGroup({
      groups: snapshot.groups,
      mode: config.autoSwitch.quotaGroup,
      activeAccountId,
      currentEmail: activeAccount?.email ?? null,
      activeModel: this.lastObservedModel,
      recentQuotaError: this.recentQuotaError,
      preferredGroupKey: options?.preferredGroupKey,
      nowMs,
    });

    if (!depletion) {
      this.clearCountdown();
      this.clearDeferred();
      this.lastAutoSwitchError = null;
      return;
    }

    if (this.snoozedKey && this.snoozedKey === depletion.snoozeKey) {
      return;
    }

    const ranked = rankAutoSwitchCandidates(
      config.accounts,
      activeAccountId,
      depletion.groupKey,
      nowMs,
      DEFAULT_MIN_CANDIDATE_FRACTION,
      {
        activeModel: this.lastObservedModel,
        quotaGroup: config.autoSwitch.quotaGroup,
      },
    );

    if (ranked.length === 0) {
      this.clearCountdown();
      this.clearDeferred();
      this.lastAutoSwitchError = "暂无可用备用账户（其余账户额度不足或已禁用）";
      await this.paseoBridge
        ?.notify({
          title: "Antigravity 自动切号",
          body: `${depletion.reason}，但其余已保存账户均已耗尽或已禁用，请手动添加新账户或等待重置。`,
          key: `no-candidate:${depletion.snoozeKey}`,
        })
        .catch(() => undefined);
      return;
    }

    const summaries = ranked.map(toCandidateSummary);
    const first = summaries[0]!;

    // 120s 自动切号冷却
    const elapsedSinceAuto = nowMs - (config.lastAutoSwitchAtMs || 0);
    if (config.lastAutoSwitchAtMs > 0 && elapsedSinceAuto < AUTO_SWITCH_COOLDOWN_MS) {
      const remainingMs = AUTO_SWITCH_COOLDOWN_MS - elapsedSinceAuto;
      const secs = Math.ceil(remainingMs / 1000);
      this.clearCountdown();
      this.scheduleDeferredSwitch(
        {
          depletedGroupKey: depletion.groupKey,
          reason: depletion.reason,
          snoozeKey: depletion.snoozeKey,
          deferredReason: `自动切号冷却中（约 ${secs} 秒后重试）`,
          blockers: [{ kind: "cooldown", label: "切号冷却保护", detail: `约 ${secs} 秒后自动重试` }],
          candidates: summaries,
          targetAccountId: first.id,
          targetAlias: first.alias,
        },
        remainingMs + 250,
      );
      return;
    }

    // 全量活跃任务 + 后台任务 + 权限审批守卫
    const { blockers: agentBlockers } = await this.inspectPaseoAgentsAndBlockers();
    if (agentBlockers.length > 0) {
      this.clearCountdown();
      this.scheduleDeferredSwitch({
        depletedGroupKey: depletion.groupKey,
        reason: depletion.reason,
        snoozeKey: depletion.snoozeKey,
        deferredReason: this.summarizeBlockers(agentBlockers),
        blockers: agentBlockers,
        candidates: summaries,
        targetAccountId: first.id,
        targetAlias: first.alias,
      });
      return;
    }

    // Fail-closed 进程树安全守卫
    const procScan = await this.scanRunningAgyProcessesFn();
    const processBlockers = this.collectProcessBlockers(
      procScan,
      config.autoSwitch.reloadIdleSessions,
      Boolean(this.paseoBridge),
    );
    if (processBlockers.length > 0) {
      this.clearCountdown();
      this.scheduleDeferredSwitch({
        depletedGroupKey: depletion.groupKey,
        reason: depletion.reason,
        snoozeKey: depletion.snoozeKey,
        deferredReason: this.summarizeBlockers(processBlockers),
        blockers: processBlockers,
        candidates: summaries,
        targetAccountId: first.id,
        targetAlias: first.alias,
      });
      return;
    }

    this.clearDeferred();
    this.lastAutoSwitchError = null;

    if (this.pendingCountdown && this.pendingCountdown.snoozeKey === depletion.snoozeKey) {
      this.pendingCountdown.candidates = summaries;
      const stillValid = summaries.find((c) => c.id === this.pendingCountdown?.targetAccountId);
      if (!stillValid) {
        this.pendingCountdown.targetAccountId = first.id;
        this.pendingCountdown.targetAlias = first.alias;
      }
      return;
    }

    if (config.autoSwitch.countdownSeconds <= 0) {
      await this.executeAutoSwitch(first.id, depletion);
      return;
    }

    this.startCountdown(summaries, depletion, config.autoSwitch.countdownSeconds);
  }

  private startCountdown(
    candidates: AutoSwitchCandidateSummary[],
    depletion: DepletionMatch,
    seconds: number,
  ): void {
    this.clearCountdown();
    const first = candidates[0];
    if (!first) return;

    const entry: PendingCountdown = {
      targetAccountId: first.id,
      targetAlias: first.alias,
      candidates,
      depletedGroupKey: depletion.groupKey,
      reason: depletion.reason,
      snoozeKey: depletion.snoozeKey,
      remainingSeconds: Math.max(1, Math.round(seconds)),
      paused: false,
      epoch: this.accountEpoch,
      timer: null,
    };

    entry.timer = setInterval(() => {
      if (this.disposed || this.pendingCountdown !== entry) {
        if (entry.timer) clearInterval(entry.timer);
        return;
      }
      if (entry.paused) return;
      entry.remainingSeconds -= 1;
      if (entry.remainingSeconds <= 0) {
        const targetId = entry.targetAccountId;
        this.clearCountdown();
        void this.executeAutoSwitch(targetId, depletion).catch(() => undefined);
        return;
      }
      void this.broadcastCurrentState().catch(() => undefined);
    }, this.countdownTickMs);
    entry.timer.unref();

    this.pendingCountdown = entry;
  }

  private async executeAutoSwitch(
    targetAccountId: string,
    depletion: DepletionMatch,
    options?: { manualClick?: boolean },
  ): Promise<void> {
    if (this.disposed || this.switchingInProgress) return;

    const config = await this.store.readConfig();
    if (!config.autoSwitch.enabled && !options?.manualClick) {
      this.clearCountdown();
      this.clearDeferred();
      return;
    }

    // 切号前再次做全量活跃项复核（防止倒计时期间新任务或权限审批介入）
    const { blockers: agentBlockers } = await this.inspectPaseoAgentsAndBlockers();
    if (agentBlockers.length > 0) {
      const activeAccountId = await this.resolveActiveAccountIdForQuota(config);
      const ranked = rankAutoSwitchCandidates(
        config.accounts,
        activeAccountId,
        depletion.groupKey,
        this.now(),
        DEFAULT_MIN_CANDIDATE_FRACTION,
        { activeModel: this.lastObservedModel, quotaGroup: config.autoSwitch.quotaGroup },
      ).map(toCandidateSummary);
      const chosen = ranked.find((c) => c.id === targetAccountId) ?? ranked[0] ?? null;
      this.clearCountdown();
      this.scheduleDeferredSwitch({
        depletedGroupKey: depletion.groupKey,
        reason: depletion.reason,
        snoozeKey: depletion.snoozeKey,
        deferredReason: this.summarizeBlockers(agentBlockers),
        blockers: agentBlockers,
        candidates: ranked,
        targetAccountId: chosen?.id ?? targetAccountId,
        targetAlias: chosen?.alias ?? null,
      });
      await this.broadcastCurrentState(
        options?.manualClick
          ? { variant: "warning", message: `已顺延自动切号：${this.summarizeBlockers(agentBlockers)}` }
          : null,
      );
      return;
    }

    const targetAccount = config.accounts.find((a) => a.id === targetAccountId) ?? null;
    if (!targetAccount || targetAccount.disabled) {
      this.clearCountdown();
      this.clearDeferred();
      this.lastAutoSwitchError = "目标备用账户不存在或已禁用";
      await this.broadcastCurrentState({ variant: "error", message: this.lastAutoSwitchError });
      return;
    }

    const candidateSnapshot =
      this.pendingCountdown?.candidates ?? this.deferredSwitch?.candidates ?? [];
    const resumeCandidateSnapshot = this.failedTurnCandidate;

    this.clearCountdown();
    this.clearDeferred();
    this.clearPendingAutoResume();
    this.switchingInProgress = true;
    this.switchingTarget = {
      id: targetAccount.id,
      alias: targetAccount.alias,
      reason: depletion.reason,
      depletedGroupKey: depletion.groupKey,
      candidates: candidateSnapshot,
    };
    await this.broadcastCurrentState();

    try {
      const switchResult = await this.performSwitch(targetAccountId, {
        auto: true,
        reloadIdleSessions: config.autoSwitch.reloadIdleSessions,
        deferOnBusyProcesses: true,
        depletion,
        candidates: candidateSnapshot,
        priorityReloadAgentId: resumeCandidateSnapshot?.agentId ?? null,
      });

      if (!switchResult) {
        this.switchingInProgress = false;
        this.switchingTarget = null;
        await this.broadcastCurrentState();
        return;
      }

      const switchedEpoch = this.accountEpoch;
      this.lastAutoSwitchedAt = new Date(this.now()).toISOString();
      this.lastAutoSwitchedToAlias = targetAccount.alias;
      this.lastAutoSwitchError = null;
      this.switchingInProgress = false;
      this.switchingTarget = null;

      const updatedState: SwitcherState = {
        ...switchResult.state,
        autoSwitch: this.buildAutoSwitchRuntime(await this.store.readConfig()),
      };
      this.emitState(updatedState, {
        variant: "success",
        message: `${depletion.reason}，已自动切换至 ${targetAccount.alias}`,
      });

      await this.paseoBridge
        ?.notify({
          title: "Antigravity 已自动切号",
          body: `${depletion.reason}，已自动切换至账户「${targetAccount.alias}」${targetAccount.email ? `（${targetAccount.email}）` : ""}。`,
          key: `switched:${targetAccount.id}:${Math.floor(this.now() / 60_000)}`,
        })
        .catch(() => undefined);

      // 若用户开启可选自动续跑且本次确实重载了刚因配额失败的会话，按安全护栏安排单次拟人续跑
      if (
        config.autoSwitch.autoResumeFailedTurn &&
        config.autoSwitch.reloadIdleSessions &&
        resumeCandidateSnapshot &&
        switchResult.reloadedAgentIds.includes(resumeCandidateSnapshot.agentId)
      ) {
        this.scheduleSafeAutoResume(resumeCandidateSnapshot, switchedEpoch, targetAccount.alias);
      } else {
        // 仅在未排队自动续跑时立即后台刷新新账号实时额度（续跑流程内会在续跑前核验新账号额度）
        void this.getUsage(true, { allowAutoSwitch: false })
          .then(() => this.broadcastCurrentState())
          .catch(() => undefined);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "自动切换账户失败";
      this.lastAutoSwitchError = message;
      this.switchingInProgress = false;
      this.switchingTarget = null;
      await this.broadcastCurrentState({ variant: "error", message: `自动切号失败：${message}` });
      await this.paseoBridge
        ?.notify({
          title: "Antigravity 自动切号失败",
          body: message,
          key: `switch-error:${Math.floor(this.now() / 60_000)}`,
        })
        .catch(() => undefined);
    } finally {
      this.switchingInProgress = false;
      this.switchingTarget = null;
    }
  }

  /**
   * 受严格安全护栏约束的可选自动续跑：
   * - 默认关闭，仅在用户主动开启时生效；
   * - 同一失败轮次最多自动续跑 1 次，且全插件每小时最多 3 次；
   * - 缓冲 5~7 秒拟人节奏，续跑前二次确认新账号确实有可用余额、且用户未手动介入或产生待审批权限。
   */
  private scheduleSafeAutoResume(
    candidate: FailedTurnCandidate,
    switchedEpoch: number,
    targetAlias: string,
  ): void {
    if (!this.paseoBridge?.sendMessage) return;

    const nowMs = this.now();
    if (nowMs - candidate.failedAtMs > FAILED_TURN_MAX_AGE_MS) return;
    if (this.resumedTurnKeys.has(candidate.turnKey)) return;

    this.autoResumeTimestamps = this.autoResumeTimestamps.filter(
      (ts) => nowMs - ts < AUTO_RESUME_WINDOW_MS,
    );
    if (this.autoResumeTimestamps.length >= MAX_AUTO_RESUMES_PER_HOUR) {
      void this.broadcastCurrentState({
        variant: "warning",
        message: `已达本小时自动续跑安全上限（${MAX_AUTO_RESUMES_PER_HOUR} 次），请手动继续对话`,
      });
      void this.getUsage(true, { allowAutoSwitch: false })
        .then(() => this.broadcastCurrentState())
        .catch(() => undefined);
      return;
    }

    this.clearPendingAutoResume();
    const delayMs =
      this.autoResumeDelayMsOverride !== null
        ? Math.max(0, this.autoResumeDelayMsOverride)
        : DEFAULT_AUTO_RESUME_DELAY_MIN_MS +
          Math.floor(Math.random() * DEFAULT_AUTO_RESUME_DELAY_JITTER_MS);

    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = null;
      void this.runSafeAutoResume(candidate, switchedEpoch, targetAlias).catch(() => undefined);
    }, delayMs);
    this.autoResumeTimer.unref();
  }

  private async runSafeAutoResume(
    candidate: FailedTurnCandidate,
    switchedEpoch: number,
    targetAlias: string,
  ): Promise<void> {
    if (this.disposed || this.switchingInProgress || this.accountEpoch !== switchedEpoch) return;
    if (!this.paseoBridge?.sendMessage) return;
    if (this.resumedTurnKeys.has(candidate.turnKey)) return;

    const config = await this.store.readConfig();
    if (!config.autoSwitch.enabled || !config.autoSwitch.autoResumeFailedTurn) return;

    // 续跑前先核验新账号实时余额：若新号也不可用或已耗尽，绝不盲发请求撞墙
    const liveUsage = await this.getUsage(true, { allowAutoSwitch: false });
    await this.broadcastCurrentState();
    if (liveUsage.status !== "signed-in") return;

    const activeAccountId = await this.resolveActiveAccountIdForQuota(config);
    const activeAccount = activeAccountId
      ? config.accounts.find((a) => a.id === activeAccountId) ?? null
      : null;
    const stillDepleted = detectDepletedGroup({
      groups: liveUsage.groups,
      mode: config.autoSwitch.quotaGroup,
      activeAccountId,
      currentEmail: activeAccount?.email ?? null,
      activeModel: this.lastObservedModel,
      nowMs: this.now(),
    });
    if (stillDepleted) {
      await this.broadcastCurrentState({
        variant: "warning",
        message: `新账户「${targetAlias}」当前额度不足，已中止自动续跑`,
      });
      return;
    }

    // 复核目标会话状态：必须仍空闲、无后台任务、无待审批权限，且用户未在此期间手动发新消息
    const { agents } = await this.inspectPaseoAgentsAndBlockers();
    const targetAgent = agents.find((a) => a.id === candidate.agentId);
    if (!targetAgent) return;
    if (
      (targetAgent.status !== "idle" && targetAgent.status !== "error") ||
      targetAgent.runningBackgroundWorkCount > 0 ||
      targetAgent.pendingPermission
    ) {
      return;
    }
    if (
      candidate.lastUserMessageAt &&
      targetAgent.lastUserMessageAt &&
      targetAgent.lastUserMessageAt !== candidate.lastUserMessageAt
    ) {
      // 用户已自行发出新消息，自动退让
      return;
    }

    // 再次检查小时级限频
    const nowMs = this.now();
    this.autoResumeTimestamps = this.autoResumeTimestamps.filter(
      (ts) => nowMs - ts < AUTO_RESUME_WINDOW_MS,
    );
    if (this.autoResumeTimestamps.length >= MAX_AUTO_RESUMES_PER_HOUR) return;

    // 先登记防重入，确保至多发送一次
    this.resumedTurnKeys.add(candidate.turnKey);
    this.autoResumeTimestamps.push(nowMs);
    this.failedTurnCandidate = null;

    const resumePrompt = candidate.hasPartialToolWork
      ? "上一轮任务在执行中途因额度耗尽中断，账号已切换，请基于已有上下文与工作区状态继续完成剩余工作，不要重复已完成的操作。"
      : "上一条请求因额度耗尽未能执行，账号已切换，请继续处理上一条请求。";

    await this.paseoBridge.sendMessage(candidate.agentId, resumePrompt);
    this.lastAutoResumedAt = new Date(nowMs).toISOString();

    const usedCount = this.autoResumeTimestamps.length;
    await this.broadcastCurrentState({
      variant: "info",
      message: `已在「${targetAlias}」自动续跑中断对话（本小时 ${usedCount}/${MAX_AUTO_RESUMES_PER_HOUR} 次）`,
    });
    await this.paseoBridge
      .notify({
        title: "Antigravity 已自动续跑对话",
        body: `已使用账户「${targetAlias}」继续刚才因额度中断的任务（本小时 ${usedCount}/${MAX_AUTO_RESUMES_PER_HOUR} 次）。`,
        key: `resumed:${candidate.turnKey}`,
      })
      .catch(() => undefined);
  }

  /**
   * 精准筛选需要自动重载的空闲 Paseo agy 会话：
   * 优先重载刚因配额失败的会话及最近 30 分钟活跃的会话（上限 3 个），避免一次性拉起大量沉睡旧 tab。
   */
  private selectIdleAgentsToReload(
    agents: readonly PaseoAgyAgentInfo[],
    priorityAgentId: string | null,
  ): string[] {
    const candidates = agents.filter(
      (a) =>
        (a.status === "idle" || a.status === "error") &&
        !a.background &&
        a.runningBackgroundWorkCount === 0 &&
        !a.pendingPermission,
    );
    if (candidates.length === 0) return [];

    const nowMs = this.now();
    const hasTimestamps = candidates.some((a) => Boolean(a.updatedAt));
    const selected: string[] = [];

    if (priorityAgentId && candidates.some((a) => a.id === priorityAgentId)) {
      selected.push(priorityAgentId);
    }

    const recent = candidates
      .filter((a) => a.id !== priorityAgentId)
      .filter((a) => {
        if (!hasTimestamps || !a.updatedAt) return true;
        const parsed = Date.parse(a.updatedAt);
        return !Number.isFinite(parsed) || nowMs - parsed <= RECENT_SESSION_WINDOW_MS;
      })
      .sort((a, b) => {
        const ta = a.updatedAt ? Date.parse(a.updatedAt) || 0 : 0;
        const tb = b.updatedAt ? Date.parse(b.updatedAt) || 0 : 0;
        return tb - ta;
      });

    for (const item of recent) {
      if (selected.length >= MAX_AUTO_RELOAD_SESSIONS) break;
      selected.push(item.id);
    }
    return selected;
  }

  /**
   * 执行实际的凭据切换（全程受 `switchBarrier` 互斥保护）：
   * 1. 全量活跃守卫 + fail-closed 进程树检测（可选优雅关闭 Paseo 托管空闲 `agy acp`）；
   * 2. 反串号校验 + 安全回备当前活跃账号最新刷新凭据；
   * 3. 原子写入目标凭据 + 立即回读校验（Readback Verify）防漏网进程覆写；
   * 4. 精准重载受影响的空闲 Paseo 会话。
   */
  private async performSwitch(
    accountId: string,
    options: {
      auto: boolean;
      reloadIdleSessions: boolean;
      deferOnBusyProcesses?: boolean;
      depletion?: DepletionMatch;
      candidates?: AutoSwitchCandidateSummary[];
      priorityReloadAgentId?: string | null;
    },
  ): Promise<{ state: SwitcherState; reloadedAgentIds: string[] } | null> {
    const config = await this.store.readConfig();
    const targetAccount = config.accounts.find((item) => item.id === accountId);
    if (!targetAccount) {
      throw new Error("目标账号不存在。");
    }
    if (targetAccount.disabled) {
      throw new Error("目标账号已禁用，请先启用后再切换。");
    }

    if (options.auto && config.lastAutoSwitchAtMs > 0) {
      const elapsed = this.now() - config.lastAutoSwitchAtMs;
      if (elapsed < AUTO_SWITCH_COOLDOWN_MS) {
        throw new Error(
          `自动切换冷却中，请约 ${Math.ceil((AUTO_SWITCH_COOLDOWN_MS - elapsed) / 1000)} 秒后再试。`,
        );
      }
    }

    return this.withSwitchBarrier(async () => {
      const { agents, blockers: agentBlockers } = await this.inspectPaseoAgentsAndBlockers();
      if (agentBlockers.length > 0) {
        if (options.deferOnBusyProcesses && options.depletion) {
          this.scheduleDeferredSwitch({
            depletedGroupKey: options.depletion.groupKey,
            reason: options.depletion.reason,
            snoozeKey: options.depletion.snoozeKey,
            deferredReason: this.summarizeBlockers(agentBlockers),
            blockers: agentBlockers,
            candidates: options.candidates ?? [],
            targetAccountId: targetAccount.id,
            targetAlias: targetAccount.alias,
          });
          return null;
        }
        throw new Error(`暂无法切换账号：${this.summarizeBlockers(agentBlockers)}。`);
      }

      const procScan = await this.scanRunningAgyProcessesFn();
      const procBlockers = this.collectProcessBlockers(
        procScan,
        options.reloadIdleSessions,
        Boolean(this.paseoBridge),
      );
      if (procBlockers.length > 0) {
        if (options.deferOnBusyProcesses && options.depletion) {
          this.scheduleDeferredSwitch({
            depletedGroupKey: options.depletion.groupKey,
            reason: options.depletion.reason,
            snoozeKey: options.depletion.snoozeKey,
            deferredReason: this.summarizeBlockers(procBlockers),
            blockers: procBlockers,
            candidates: options.candidates ?? [],
            targetAccountId: targetAccount.id,
            targetAlias: targetAccount.alias,
          });
          return null;
        }
        throw new Error(`暂无法切换账号：${this.summarizeBlockers(procBlockers)}。`);
      }

      let idleAgentsToReload: string[] = [];
      if (procScan.ok && procScan.processes.length > 0) {
        const idleAgents = agents.filter((a) => a.status === "idle" || a.status === "error");
        if (idleAgents.length === 0) {
          const pidList = procScan.processes.map((p) => p.pid).join(", ");
          const blockers: AutoSwitchBlocker[] = [
            { kind: "external_process", label: "运行中 agy 进程", detail: `PID ${pidList}` },
          ];
          if (options.deferOnBusyProcesses && options.depletion) {
            this.scheduleDeferredSwitch({
              depletedGroupKey: options.depletion.groupKey,
              reason: options.depletion.reason,
              snoozeKey: options.depletion.snoozeKey,
              deferredReason: this.summarizeBlockers(blockers),
              blockers,
              candidates: options.candidates ?? [],
              targetAccountId: targetAccount.id,
              targetAlias: targetAccount.alias,
            });
            return null;
          }
          throw new Error(
            `检测到正在运行的 agy 进程（PID: ${pidList}），请先结束当前对话再切换账号。`,
          );
        }

        idleAgentsToReload = this.selectIdleAgentsToReload(
          agents,
          options.priorityReloadAgentId ?? null,
        );

        const termResult = await this.terminateProcessesGracefullyFn(
          procScan.processes.map((p) => p.pid),
          3_000,
        );
        const recheck = termResult.exited ? await this.scanRunningAgyProcessesFn() : procScan;
        if (!termResult.exited || !recheck.ok || recheck.processes.length > 0) {
          const detail = !recheck.ok
            ? recheck.error
            : `PID ${(termResult.remainingPids.length > 0 ? termResult.remainingPids : recheck.processes.map((p) => p.pid)).join(", ")} 仍未退出`;
          const blockers: AutoSwitchBlocker[] = [
            { kind: !recheck.ok ? "process_probe_failed" : "external_process", label: "agy 进程退出未完成", detail },
          ];
          if (options.deferOnBusyProcesses && options.depletion) {
            this.scheduleDeferredSwitch({
              depletedGroupKey: options.depletion.groupKey,
              reason: options.depletion.reason,
              snoozeKey: options.depletion.snoozeKey,
              deferredReason: this.summarizeBlockers(blockers),
              blockers,
              candidates: options.candidates ?? [],
              targetAccountId: targetAccount.id,
              targetAlias: targetAccount.alias,
            });
            return null;
          }
          throw new Error(`切换中止：${detail}。`);
        }
      } else if (options.reloadIdleSessions && options.priorityReloadAgentId) {
        // 即使没有常驻进程，若存在刚失败的会话且开启重载，也可以在写完凭据后刷新该会话
        idleAgentsToReload = this.selectIdleAgentsToReload(agents, options.priorityReloadAgentId);
      }

      const [credential, agyBinary] = await Promise.all([
        this.store.readAccountCredential(accountId),
        this.resolveAgyBinaryFn(),
      ]);

      // 反串号校验：若目标凭据内嵌邮箱与账户记录冲突，拒绝写入
      const targetCredEmail = extractEmailFromCredential(credential);
      if (
        targetAccount.email &&
        targetCredEmail &&
        targetAccount.email.toLowerCase() !== targetCredEmail.toLowerCase()
      ) {
        throw new Error(
          `目标账号凭据所属邮箱（${targetCredEmail}）与账户记录（${targetAccount.email}）不一致，已中止切换以防串号。`,
        );
      }

      // 切号前安全回备当前活跃账号的最新凭据（仅在邮箱一致时回写）
      if (config.activeAccountId && config.activeAccountId !== accountId) {
        const currentActive = config.accounts.find((item) => item.id === config.activeAccountId);
        if (currentActive) {
          const liveCredential = await this.readActiveCredentialFn().catch(() => null);
          if (liveCredential) {
            const liveEmail = extractEmailFromCredential(liveCredential);
            const safeToBackup =
              !currentActive.email ||
              (liveEmail !== null && liveEmail.toLowerCase() === currentActive.email.toLowerCase());
            if (safeToBackup) {
              await this.store
                .backupAccountCredential(currentActive.id, liveCredential)
                .catch(() => undefined);
            }
          }
        }
      }

      await this.writeActiveCredentialFn(credential, agyBinary);

      // 写后回读校验（Readback Verify）：确保刚写入的凭据未被漏网进程瞬间覆写
      const readback = await this.readActiveCredentialFn();
      const verified = verifyCredentialMatch(credential, readback);
      if (!verified.ok) {
        throw new Error(verified.reason ?? "写后回读校验失败，请确认无其他 agy 进程占用后重试。");
      }

      const nextConfig = await this.store.setActiveAccount(accountId, {
        auto: options.auto,
        nowMs: this.now(),
      });

      this.accountEpoch += 1;
      this.inFlightUsage = null;
      this.usageCache = null;
      this.recentQuotaError = null;
      this.snoozedKey = null;
      await this.store.clearUsageCache();

      const reloadedAgentIds: string[] = [];
      if (this.paseoBridge && idleAgentsToReload.length > 0) {
        for (const agentId of idleAgentsToReload) {
          try {
            await this.paseoBridge.reloadAgent(agentId);
            reloadedAgentIds.push(agentId);
          } catch {
            // 单个会话重载失败不影响已完成的新账号切换
          }
        }
      }

      return {
        state: this.buildStateFromConfig(nextConfig, null, null),
        reloadedAgentIds,
      };
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.accountEpoch += 1;
    this.clearCountdown();
    this.clearDeferred();
    this.clearPendingAutoResume();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.listeners.clear();
    const pendingUsage = this.inFlightUsage?.promise ?? null;
    this.inFlightUsage = null;
    if (pendingUsage) {
      await pendingUsage.catch(() => undefined);
    }
    await this.signIn.dispose();
  }
}
