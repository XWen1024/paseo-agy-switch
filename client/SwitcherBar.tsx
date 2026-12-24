import {
  useRpc,
  useSubscription,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  useIsFetching,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  controlAutoSwitchRpc,
  deleteAccountRpc,
  getStateRpc,
  saveAccountRpc,
  setAccountDisabledRpc,
  stateEventsSub,
  switchAccountRpc,
  updateAutoSwitchConfigRpc,
  type AutoSwitchQuotaGroup,
  type QuotaBucket,
  type SavedAccount,
  type SwitcherState,
} from "../shared/contracts";
import { AddAccountModal } from "./AddAccountModal";

const STATE_QUERY_KEY = ["paseo-agy-switch", "state"] as const;
const SWITCH_MUTATION_KEY = ["paseo-agy-switch", "switch"] as const;
const REFRESH_MUTATION_KEY = ["paseo-agy-switch", "refresh"] as const;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

const ANTIGRAVITY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
  <path transform="translate(12 12) scale(0.24) translate(-55.738 -56.945)" d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"/>
</svg>`;

const BRAND_ICON = { svg: ANTIGRAVITY_SVG };

const QUOTA_GROUP_OPTIONS: ReadonlyArray<{ value: AutoSwitchQuotaGroup; label: string }> = [
  { value: "any", label: "任意分组" },
  { value: "active", label: "当前模型" },
  { value: "gemini", label: "Gemini" },
  { value: "claude", label: "Claude/GPT" },
];

const COUNTDOWN_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: "立即" },
  { value: 6, label: "6 秒" },
  { value: 10, label: "10 秒" },
];

type Colors = PluginTheme["colors"];

function useSwitcherState() {
  const getState = useRpc(getStateRpc);
  return useQuery({
    queryKey: STATE_QUERY_KEY,
    queryFn: () => getState({ refreshUsage: false }),
    staleTime: FIVE_MINUTES_MS,
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
}

/** 浮层与底栏共用的两阶段切号流程：先秒切选中态，再异步拉取新账号真实余额 */
function useSwitchAccountFlow(onSwitched?: () => void) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const switchAccount = useRpc(switchAccountRpc);
  const getState = useRpc(getStateRpc);

  return useMutation({
    mutationKey: SWITCH_MUTATION_KEY,
    mutationFn: async (target: { id: string; alias: string }) => {
      await queryClient.cancelQueries({ queryKey: STATE_QUERY_KEY });
      return switchAccount({ accountId: target.id });
    },
    onSuccess: (switched, target) => {
      queryClient.setQueryData(STATE_QUERY_KEY, switched);
      onSwitched?.();
      const hint = switched.autoSwitchConfig.reloadIdleSessions
        ? `已切换到 ${target.alias}`
        : `已切换到 ${target.alias}，请新开会话生效`;
      toast.show(hint, { variant: "success" });

      void queryClient
        .fetchQuery({
          queryKey: STATE_QUERY_KEY,
          queryFn: () => getState({ refreshUsage: true }),
          staleTime: 0,
        })
        .catch(() => undefined);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "切换账号失败");
    },
  });
}

/** 严格提取 Gemini 配额组的 5h 和 weekly 桶，绝不误用 Claude/GPT 组替代 */
function pickPrimaryBuckets(state: SwitcherState | undefined): {
  fiveHour: QuotaBucket | null;
  weekly: QuotaBucket | null;
} {
  const groups = state?.usage?.groups ?? [];
  const geminiGroup =
    groups.find(
      (group) =>
        /gemini/i.test(group.name) ||
        group.buckets.some((bucket) => bucket.id.toLowerCase().startsWith("gemini-")),
    ) ?? null;
  if (!geminiGroup) return { fiveHour: null, weekly: null };

  const fiveHour =
    geminiGroup.buckets.find((bucket) => bucket.window.trim().toLowerCase() === "5h") ?? null;
  const weekly =
    geminiGroup.buckets.find((bucket) => bucket.window.trim().toLowerCase() === "weekly") ?? null;
  return { fiveHour, weekly };
}

/** 提取非活跃账号的离线配额摘要（含重置时间到达后的本地自动恢复判定） */
function summarizeOfflineAccountQuota(account: SavedAccount, isActive: boolean): {
  fiveHourPct: number | null;
  weeklyPct: number | null;
  hasReset: boolean;
} {
  const groups = account.groups ?? [];
  const primary =
    groups.find(
      (g) =>
        /gemini/i.test(g.name) || g.buckets.some((b) => b.id.toLowerCase().startsWith("gemini-")),
    ) ??
    groups[0] ??
    null;
  if (!primary) return { fiveHourPct: null, weeklyPct: null, hasReset: false };

  const nowMs = Date.now();
  const syncedAtMs = account.quotaSyncedAt ? Date.parse(account.quotaSyncedAt) : NaN;
  let hasReset = false;

  const evalFraction = (bucket: QuotaBucket | undefined): number | null => {
    if (!bucket || bucket.disabled || bucket.remainingFraction === null) return null;
    const raw = Math.max(0, Math.min(1, bucket.remainingFraction));
    const resetMs =
      bucket.resetTime && !bucket.resetTime.startsWith("1970-01-01")
        ? Date.parse(bucket.resetTime)
        : NaN;
    const snapshotAfterReset =
      Number.isFinite(syncedAtMs) && Number.isFinite(resetMs) && syncedAtMs >= resetMs;
    if (!isActive && !snapshotAfterReset && Number.isFinite(resetMs) && nowMs >= resetMs && raw < 1) {
      hasReset = true;
      return 100;
    }
    return Math.round(raw * 100);
  };

  const b5 = primary.buckets.find((b) => b.window.trim().toLowerCase() === "5h");
  const bw = primary.buckets.find((b) => b.window.trim().toLowerCase() === "weekly");
  return {
    fiveHourPct: evalFraction(b5),
    weeklyPct: evalFraction(bw),
    hasReset,
  };
}

function isBucketExhausted(bucket: QuotaBucket | null): boolean {
  if (!bucket || bucket.disabled || bucket.remainingFraction === null) return false;
  return Math.round(Math.max(0, Math.min(1, bucket.remainingFraction)) * 100) <= 0;
}

/** 结合离线配额缓存与启用状态选出最佳手动顺切账户（优先未禁用且未耗尽账户） */
function pickNextAccount(state: SwitcherState | undefined): SavedAccount | null {
  const accounts = (state?.accounts ?? []).filter(
    (item) => !item.disabled && item.id !== state?.activeAccountId,
  );
  if (accounts.length === 0) return null;

  const scored = accounts.map((acct) => {
    const summary = summarizeOfflineAccountQuota(acct, false);
    const s5 = summary.fiveHourPct ?? summary.weeklyPct ?? 50;
    const sw = summary.weeklyPct ?? 100;
    const exhausted =
      (summary.fiveHourPct !== null && summary.fiveHourPct <= 5) ||
      (summary.weeklyPct !== null && summary.weeklyPct <= 5);
    return { acct, s5, sw, exhausted };
  });

  scored.sort((a, b) => {
    if (a.exhausted !== b.exhausted) return a.exhausted ? 1 : -1;
    if (b.s5 !== a.s5) return b.s5 - a.s5;
    return b.sw - a.sw;
  });

  return scored[0]?.acct ?? null;
}

function formatPercent(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined) return "—";
  return `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

function formatResetSummary(isoTime: string | null): string | null {
  if (!isoTime) return null;
  const targetMs = Date.parse(isoTime);
  if (Number.isNaN(targetMs)) return null;
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return "即将重置";

  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  let countdown: string;
  if (days > 0) {
    countdown = hours > 0 ? `${days}天${hours}小时` : `${days}天`;
  } else if (hours > 0) {
    countdown = minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`;
  } else {
    countdown = `${minutes}分钟`;
  }

  const d = new Date(targetMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const clock = days > 0 ? `${weekdays[d.getDay()]} ${hh}:${mm}` : `${hh}:${mm}`;
  return `将在 ${countdown}后重置 · ${clock}`;
}

function formatClockTime(isoTime: string | undefined): string | null {
  if (!isoTime) return null;
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fractionToneColor(
  fraction: number | null | undefined,
  colors: Colors,
  normalColor: string,
): string {
  if (fraction === null || fraction === undefined) return colors.foregroundMuted;
  if (fraction <= 0.1) return colors.statusDanger;
  if (fraction <= 0.2) return colors.statusWarning;
  return normalColor;
}

/** 将主题色转为带透明度的 rgba，保证浅色/深色主题下轨道与淡灰填充均贴合 Paseo 原生质感 */
function withAlpha(color: string, alpha: number): string {
  const hex = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    const r = Number.parseInt(hex[1]! + hex[1]!, 16);
    const g = Number.parseInt(hex[2]! + hex[2]!, 16);
    const b = Number.parseInt(hex[3]! + hex[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(hex);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  }
  return color;
}

/** 左下角紧凑胶囊进度条与文字（1:1 复刻 Paseo 原生 sidebar-usage 布局参数） */
function InlineWindowItems({
  colors,
  bucket,
  unit,
  isFirst,
}: {
  colors: Colors;
  bucket: QuotaBucket | null;
  unit: string;
  isFirst: boolean;
}) {
  const fraction = bucket?.disabled ? null : (bucket?.remainingFraction ?? null);
  const widthPct = fraction === null ? 0 : Math.max(0, Math.min(100, fraction * 100));
  const trackColor = withAlpha(colors.foreground, 0.065);
  const normalFill = withAlpha(colors.foreground, 0.085);
  const fillColor = fractionToneColor(fraction, colors, normalFill);
  const textColor = fractionToneColor(fraction, colors, colors.foreground);

  return (
    <>
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 0,
          minWidth: 16,
          marginLeft: isFirst ? 6 : 8,
          marginRight: 4,
        }}
      >
        <View
          style={{
            height: 6,
            borderRadius: 3,
            backgroundColor: trackColor,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${widthPct}%`,
              height: "100%",
              borderRadius: 999,
              backgroundColor: fillColor,
            }}
          />
        </View>
      </View>
      <Text
        numberOfLines={1}
        style={{
          flexShrink: 0,
          fontSize: 12,
          fontVariant: ["tabular-nums"],
          color: textColor,
        }}
      >
        {formatPercent(fraction)}
        <Text style={{ color: colors.foregroundMuted }}>{` ${unit}`}</Text>
      </Text>
    </>
  );
}

/** Popover 内的详情进度条行（对齐 Paseo 原生使用情况卡片风格） */
function DetailMeterRow({
  colors,
  label,
  bucket,
}: {
  colors: Colors;
  label: string;
  bucket: QuotaBucket | null;
}) {
  const fraction = bucket?.disabled ? null : (bucket?.remainingFraction ?? null);
  const widthPct = fraction === null ? 0 : Math.max(0, Math.min(100, fraction * 100));
  const fillColor = fractionToneColor(fraction, colors, colors.statusSuccess);
  const resetText = bucket?.disabled ? "已禁用" : formatResetSummary(bucket?.resetTime ?? null);

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>{label}</Text>
        <Text
          style={{
            fontSize: 12,
            fontVariant: ["tabular-nums"],
            color: fractionToneColor(fraction, colors, colors.foreground),
          }}
        >
          {fraction === null ? "暂无数据" : `剩余 ${formatPercent(fraction)}`}
        </Text>
      </View>
      <View
        style={{
          width: "100%",
          height: 5,
          borderRadius: 999,
          backgroundColor: withAlpha(colors.foreground, 0.08),
          overflow: "hidden",
        }}
      >
        <View
          style={{
            width: `${widthPct}%`,
            height: "100%",
            borderRadius: 999,
            backgroundColor: fillColor,
          }}
        />
      </View>
      {resetText ? (
        <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{resetText}</Text>
      ) : null}
    </View>
  );
}

/** 简洁无呼吸动画的原生风开关胶囊 */
function InlineTogglePill({
  checked,
  disabled,
  colors,
  accessibilityLabel,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  colors: Colors;
  accessibilityLabel: string;
  onToggle: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked, disabled }}
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onToggle}
      style={{
        width: 34,
        height: 18,
        borderRadius: 999,
        padding: 2,
        justifyContent: "center",
        alignItems: checked ? "flex-end" : "flex-start",
        backgroundColor: checked ? colors.accent : withAlpha(colors.foreground, 0.16),
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 999,
          backgroundColor: checked ? colors.accentForeground : colors.surface1,
        }}
      />
    </Pressable>
  );
}

/** 点击底部状态条弹出的轻量切号、余额与自动切号控制浮层 */
function SwitcherPopover({
  theme,
  layout,
  close,
  onOpenAddAccount,
}: PluginPopoverProps & { onOpenAddAccount: () => void }) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();

  const getState = useRpc(getStateRpc);
  const saveAccount = useRpc(saveAccountRpc);
  const deleteAccount = useRpc(deleteAccountRpc);
  const setAccountDisabled = useRpc(setAccountDisabledRpc);
  const updateAutoSwitch = useRpc(updateAutoSwitchConfigRpc);
  const controlAutoSwitch = useRpc(controlAutoSwitchRpc);

  const { data, isLoading, error } = useSwitcherState();
  const isFetchingState = useIsFetching({ queryKey: STATE_QUERY_KEY }) > 0;
  const isSwitchingAnywhere = useIsMutating({ mutationKey: SWITCH_MUTATION_KEY }) > 0;
  const isRefreshingAnywhere = useIsMutating({ mutationKey: REFRESH_MUTATION_KEY }) > 0;

  const [aliasInput, setAliasInput] = useState("");
  const [confirmSwitchId, setConfirmSwitchId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const refreshMutation = useMutation({
    mutationKey: REFRESH_MUTATION_KEY,
    mutationFn: async () => {
      await queryClient.cancelQueries({ queryKey: STATE_QUERY_KEY });
      return getState({ refreshUsage: true });
    },
    onSuccess: (next) => {
      queryClient.setQueryData(STATE_QUERY_KEY, next);
      if (next.usage?.status === "error" && next.usage.error) {
        toast.error(next.usage.error);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "刷新余额失败");
    },
  });

  const saveMutation = useMutation({
    mutationFn: async (alias: string) => {
      await queryClient.cancelQueries({ queryKey: STATE_QUERY_KEY });
      return saveAccount({ alias });
    },
    onSuccess: (next) => {
      queryClient.setQueryData<SwitcherState | undefined>(STATE_QUERY_KEY, (prev) => ({
        ...next,
        usage: next.usage ?? prev?.usage ?? null,
      }));
      setAliasInput("");
      toast.show("已保存当前登录凭证", { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "保存当前账号失败");
    },
  });

  const switchMutation = useSwitchAccountFlow(() => {
    setConfirmSwitchId(null);
  });

  const deleteMutation = useMutation({
    mutationFn: async (accountId: string) => {
      await queryClient.cancelQueries({ queryKey: STATE_QUERY_KEY });
      return deleteAccount({ accountId });
    },
    onSuccess: (next) => {
      queryClient.setQueryData<SwitcherState | undefined>(STATE_QUERY_KEY, (prev) => ({
        ...next,
        usage: next.usage ?? prev?.usage ?? null,
      }));
      setConfirmDeleteId(null);
      toast.show("已删除账号快照", { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "删除账号失败");
    },
  });

  const toggleDisabledMutation = useMutation({
    mutationFn: async (params: { accountId: string; disabled: boolean }) => {
      return setAccountDisabled(params);
    },
    onSuccess: (next) => {
      queryClient.setQueryData<SwitcherState | undefined>(STATE_QUERY_KEY, (prev) => ({
        ...next,
        usage: next.usage ?? prev?.usage ?? null,
      }));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "更新账户状态失败");
    },
  });

  const autoSwitchConfigMutation = useMutation({
    mutationFn: async (patch: {
      enabled?: boolean;
      quotaGroup?: AutoSwitchQuotaGroup;
      countdownSeconds?: number;
      reloadIdleSessions?: boolean;
      autoResumeFailedTurn?: boolean;
    }) => updateAutoSwitch(patch),
    onSuccess: (next) => {
      queryClient.setQueryData<SwitcherState | undefined>(STATE_QUERY_KEY, (prev) => ({
        ...next,
        usage: next.usage ?? prev?.usage ?? null,
      }));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "保存自动切号配置失败");
    },
  });

  const autoSwitchControlMutation = useMutation({
    mutationFn: async (params: {
      action: "now" | "pause" | "resume" | "cancel" | "select_target";
      targetAccountId?: string;
    }) => controlAutoSwitch(params),
    onSuccess: (next) => {
      queryClient.setQueryData<SwitcherState | undefined>(STATE_QUERY_KEY, (prev) => ({
        ...next,
        usage: next.usage ?? prev?.usage ?? null,
      }));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "操作自动切号失败");
    },
  });

  const busy =
    isRefreshingAnywhere ||
    isSwitchingAnywhere ||
    saveMutation.isPending ||
    deleteMutation.isPending ||
    toggleDisabledMutation.isPending ||
    autoSwitchConfigMutation.isPending ||
    autoSwitchControlMutation.isPending ||
    data?.autoSwitch.status === "switching";

  const isQuotaLoading =
    (isLoading && !data) ||
    isRefreshingAnywhere ||
    (data?.usage === null && isFetchingState);

  const { fiveHour, weekly } = pickPrimaryBuckets(data);
  const activeAccount = data?.accounts.find((item) => item.id === data.activeAccountId) ?? null;
  const checkedClock = formatClockTime(data?.usage?.checkedAt);
  const autoCfg = data?.autoSwitchConfig;
  const autoRuntime = data?.autoSwitch;

  const currentAccountSaved = Boolean(
    activeAccount ||
      (data?.currentEmail &&
        data.accounts.some(
          (item) => item.email?.toLowerCase() === data.currentEmail?.toLowerCase(),
        )),
  );
  const showSaveCurrentRow = Boolean(
    data && data.usage?.status === "signed-in" && !currentAccountSaved,
  );

  const handleSave = () => {
    const trimmed = aliasInput.trim();
    if (!trimmed || busy) return;
    saveMutation.mutate(trimmed);
  };

  return (
    <View style={{ width: layout.compact ? "100%" : 336, gap: 11 }}>
      {/* 顶部标题与手动刷新 */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon icon={BRAND_ICON} size={15} color={colors.foreground} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
            Antigravity{activeAccount ? ` · ${activeAccount.alias}` : ""}
          </Text>
          {data?.currentEmail ? (
            <Text numberOfLines={1} style={{ fontSize: 11, color: colors.foregroundMuted }}>
              {data.currentEmail}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新余额"
          disabled={busy}
          onPress={() => refreshMutation.mutate()}
          style={({ pressed }) => ({
            width: 28,
            height: 28,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: busy ? 0.5 : 1,
          })}
        >
          {isQuotaLoading ? (
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
          ) : (
            <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
          )}
        </Pressable>
      </View>

      {/* 自动切号进行中：倒计时 / 顺延 控制卡片 */}
      {autoRuntime && autoRuntime.status === "countdown" ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: withAlpha(colors.statusDanger, 0.35),
            backgroundColor: withAlpha(colors.statusDanger, 0.08),
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Zap" size={14} color={colors.statusDanger} />
            <Text style={{ flex: 1, fontSize: 12, fontWeight: "600", color: colors.foreground }}>
              {autoRuntime.paused
                ? `${autoRuntime.reason ?? "额度已耗尽"}，已暂停切换至 ${autoRuntime.targetAlias ?? "备用账户"}`
                : `${autoRuntime.reason ?? "额度已耗尽"}，${autoRuntime.remainingSeconds ?? 0} 秒后自动切换至 ${autoRuntime.targetAlias ?? "备用账户"}`}
            </Text>
          </View>

          {autoRuntime.candidates.length > 1 ? (
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>选择切换目标</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                {autoRuntime.candidates.map((cand) => {
                  const selected = cand.id === autoRuntime.targetAccountId;
                  return (
                    <Pressable
                      key={cand.id}
                      accessibilityRole="button"
                      disabled={autoSwitchControlMutation.isPending}
                      onPress={() =>
                        autoSwitchControlMutation.mutate({
                          action: "select_target",
                          targetAccountId: cand.id,
                        })
                      }
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: selected ? colors.accent : colors.border,
                        backgroundColor: selected
                          ? withAlpha(colors.accent, 0.14)
                          : colors.surface1,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: selected ? "600" : "400",
                          color: colors.foreground,
                        }}
                      >
                        {`${cand.alias} · 5h ${Math.round(cand.score5h * 100)}%${cand.isReset ? " (已重置)" : ""}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              disabled={autoSwitchControlMutation.isPending}
              onPress={() => autoSwitchControlMutation.mutate({ action: "cancel" })}
              style={{
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ fontSize: 11, color: colors.foreground }}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={autoSwitchControlMutation.isPending}
              onPress={() =>
                autoSwitchControlMutation.mutate({
                  action: autoRuntime.paused ? "resume" : "pause",
                })
              }
              style={{
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ fontSize: 11, color: colors.foreground }}>
                {autoRuntime.paused ? "继续" : "暂停"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={autoSwitchControlMutation.isPending}
              onPress={() => autoSwitchControlMutation.mutate({ action: "now" })}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: colors.accent,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accentForeground }}>
                立即切换
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {autoRuntime && autoRuntime.status === "deferred" ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: withAlpha(colors.statusWarning, 0.35),
            backgroundColor: withAlpha(colors.statusWarning, 0.08),
            gap: 6,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
            <Icon name="Clock" size={14} color={colors.statusWarning} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                {`${autoRuntime.reason ?? "额度已耗尽"} · 已顺延自动切号`}
              </Text>
              <Text style={{ fontSize: 11, lineHeight: 16, color: colors.foregroundMuted }}>
                {autoRuntime.deferredReason ?? "正在等待当前 agy 任务或进程结束。"}
              </Text>
            </View>
          </View>
          {autoRuntime.blockers.length > 0 ? (
            <View
              style={{
                paddingTop: 4,
                borderTopWidth: 1,
                borderTopColor: withAlpha(colors.statusWarning, 0.2),
                gap: 3,
              }}
            >
              {autoRuntime.blockers.slice(0, 4).map((blocker, idx) => (
                <Text
                  key={`${blocker.kind}-${blocker.label}-${idx}`}
                  numberOfLines={1}
                  style={{ fontSize: 10.5, color: colors.foregroundMuted }}
                >
                  {`• ${blocker.label}：${blocker.detail}`}
                </Text>
              ))}
              {autoRuntime.blockers.length > 4 ? (
                <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
                  {`… 另有 ${autoRuntime.blockers.length - 4} 项阻塞中`}
                </Text>
              ) : null}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              disabled={autoSwitchControlMutation.isPending}
              onPress={() => autoSwitchControlMutation.mutate({ action: "cancel" })}
              style={{
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ fontSize: 11, color: colors.foreground }}>取消本次</Text>
            </Pressable>
            {autoRuntime.targetAccountId ? (
              <Pressable
                accessibilityRole="button"
                disabled={autoSwitchControlMutation.isPending}
                onPress={() => autoSwitchControlMutation.mutate({ action: "now" })}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                }}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accentForeground }}>
                  立即尝试
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* 当前账号余额区 */}
      <View
        style={{
          padding: 10,
          borderRadius: 8,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          gap: 10,
        }}
      >
        {isQuotaLoading ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              正在通过本地 agy 查询余额...
            </Text>
          </View>
        ) : error ? (
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
            <Icon name="AlertCircle" size={14} color={colors.statusDanger} />
            <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: colors.statusDanger }}>
              {error instanceof Error ? error.message : "加载插件状态失败，请点击右上角刷新。"}
            </Text>
          </View>
        ) : data?.usage?.status === "signed-in" ? (
          <>
            <DetailMeterRow colors={colors} label="5 小时额度" bucket={fiveHour} />
            <DetailMeterRow colors={colors} label="每周额度" bucket={weekly} />
          </>
        ) : data?.usage?.status === "signed-out" ? (
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
            <Icon name="LogIn" size={14} color={colors.foregroundMuted} />
            <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>
              {data.usage.error ?? "当前未登录 Antigravity，请点击「+ 添加账户」或在终端运行 agy 登录。"}
            </Text>
          </View>
        ) : data?.usage?.status === "error" ? (
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
            <Icon name="AlertCircle" size={14} color={colors.statusWarning} />
            <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: colors.foreground }}>
              {data.usage.error ?? "读取额度失败，请点击右上角刷新重试。"}
            </Text>
          </View>
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            点击右上角刷新按钮查询当前账户余额。
          </Text>
        )}
      </View>

      {/* 额度用尽自动切号配置区 */}
      {autoCfg ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon
                name="Zap"
                size={13}
                color={autoCfg.enabled ? colors.accent : colors.foregroundMuted}
              />
              <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                额度用尽自动切号
              </Text>
            </View>
            <InlineTogglePill
              checked={autoCfg.enabled}
              disabled={busy}
              colors={colors}
              accessibilityLabel="开启或关闭额度用尽自动切号"
              onToggle={() => autoSwitchConfigMutation.mutate({ enabled: !autoCfg.enabled })}
            />
          </View>

          {autoCfg.enabled ? (
            <View
              style={{
                paddingTop: 8,
                borderTopWidth: 1,
                borderTopColor: colors.border,
                gap: 8,
              }}
            >
              {/* 触发配额分组 */}
              <View style={{ gap: 4 }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>触发与候选排序分组</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                  {QUOTA_GROUP_OPTIONS.map((opt) => {
                    const selected = autoCfg.quotaGroup === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => autoSwitchConfigMutation.mutate({ quotaGroup: opt.value })}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: selected ? colors.accent : colors.border,
                          backgroundColor: selected
                            ? withAlpha(colors.accent, 0.14)
                            : colors.surface2,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: selected ? "600" : "400",
                            color: selected ? colors.foreground : colors.foregroundMuted,
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {/* 倒计时 */}
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>切号前倒计时</Text>
                <View style={{ flexDirection: "row", gap: 4 }}>
                  {COUNTDOWN_OPTIONS.map((opt) => {
                    const selected = autoCfg.countdownSeconds === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() =>
                          autoSwitchConfigMutation.mutate({ countdownSeconds: opt.value })
                        }
                        style={{
                          paddingHorizontal: 7,
                          paddingVertical: 2,
                          borderRadius: 5,
                          borderWidth: 1,
                          borderColor: selected ? colors.accent : colors.border,
                          backgroundColor: selected
                            ? withAlpha(colors.accent, 0.14)
                            : colors.surface2,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: selected ? "600" : "400",
                            color: selected ? colors.foreground : colors.foregroundMuted,
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {/* 空闲会话自动重载 */}
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 11, color: colors.foreground }}>自动重载空闲 agy 会话</Text>
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>
                    仅重载最近活跃的空闲会话；运行中/后台任务或待审批权限自动顺延
                  </Text>
                </View>
                <InlineTogglePill
                  checked={autoCfg.reloadIdleSessions}
                  disabled={busy}
                  colors={colors}
                  accessibilityLabel="开启或关闭空闲 agy 会话自动重载"
                  onToggle={() =>
                    autoSwitchConfigMutation.mutate({
                      reloadIdleSessions: !autoCfg.reloadIdleSessions,
                      ...(autoCfg.reloadIdleSessions ? { autoResumeFailedTurn: false } : {}),
                    })
                  }
                />
              </View>

              {/* 切号后可选自动续跑中断轮次（默认关闭，严格限频） */}
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 11,
                      color: autoCfg.reloadIdleSessions ? colors.foreground : colors.foregroundMuted,
                    }}
                  >
                    切号后自动续跑中断轮次
                  </Text>
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>
                    仅对刚因配额失败的单轮生效（限 1 次/轮、3 次/小时，缓冲 5~7s 且核验新号余额）
                  </Text>
                </View>
                <InlineTogglePill
                  checked={autoCfg.autoResumeFailedTurn && autoCfg.reloadIdleSessions}
                  disabled={busy || !autoCfg.reloadIdleSessions}
                  colors={colors}
                  accessibilityLabel="开启或关闭切号后自动续跑中断轮次"
                  onToggle={() =>
                    autoSwitchConfigMutation.mutate({
                      autoResumeFailedTurn: !autoCfg.autoResumeFailedTurn,
                    })
                  }
                />
              </View>

              <Text style={{ fontSize: 10, lineHeight: 14, color: colors.foregroundMuted }}>
                仅管理本人合法账号；多账号轮换与自动续跑请遵守 Google 服务条款。
              </Text>

              {autoRuntime?.lastError ? (
                <Text style={{ fontSize: 11, color: colors.statusWarning }}>
                  {autoRuntime.lastError}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 已保存账号切换列表 */}
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
            {autoCfg?.enabled ? "已保存账户（自动切号池）" : "已保存账户（手动切换）"}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              close();
              onOpenAddAccount();
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: pressed ? colors.surface2 : "transparent",
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Icon name="Plus" size={12} color={colors.accent} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>添加账户</Text>
          </Pressable>
        </View>
        {data && data.accounts.length > 0 ? (
          <ScrollView style={{ maxHeight: layout.compact ? 220 : 185 }} contentContainerStyle={{ gap: 4 }}>
            {data.accounts.map((account) => {
              const isActive = account.id === data.activeAccountId;
              const isConfirmingSwitch = confirmSwitchId === account.id;
              const isConfirmingDelete = confirmDeleteId === account.id;
              const offline = summarizeOfflineAccountQuota(account, isActive);
              const quotaSummaryText =
                offline.fiveHourPct !== null || offline.weeklyPct !== null
                  ? `5h ${offline.fiveHourPct ?? "—"}% · 周 ${offline.weeklyPct ?? "—"}%${offline.hasReset ? " · 已重置" : ""}`
                  : null;

              return (
                <View
                  key={account.id}
                  style={{
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: isActive ? colors.accent : colors.border,
                    backgroundColor: isActive ? colors.surface2 : colors.surface1,
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    gap: 6,
                    opacity: account.disabled && !isActive ? 0.6 : 1,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy || isActive || account.disabled}
                      onPress={() => {
                        setConfirmDeleteId(null);
                        setConfirmSwitchId(isConfirmingSwitch ? null : account.id);
                      }}
                      style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}
                    >
                      <Icon
                        name={isActive ? "CheckCircle2" : account.disabled ? "Ban" : "Circle"}
                        size={14}
                        color={
                          isActive
                            ? colors.accent
                            : account.disabled
                              ? colors.foregroundMuted
                              : colors.foregroundMuted
                        }
                      />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}
                          >
                            {account.alias}
                          </Text>
                          {account.disabled ? (
                            <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>已禁用</Text>
                          ) : null}
                        </View>
                        {account.email ? (
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 11, color: colors.foregroundMuted }}
                          >
                            {account.email}
                          </Text>
                        ) : null}
                        {!isActive && quotaSummaryText ? (
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 10,
                              fontVariant: ["tabular-nums"],
                              color: offline.hasReset ? colors.statusSuccess : colors.foregroundMuted,
                            }}
                          >
                            {quotaSummaryText}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>

                    {isActive ? (
                      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>当前</Text>
                    ) : (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            account.disabled ? `启用 ${account.alias}` : `禁用 ${account.alias}`
                          }
                          disabled={busy}
                          onPress={() => {
                            setConfirmSwitchId(null);
                            setConfirmDeleteId(null);
                            toggleDisabledMutation.mutate({
                              accountId: account.id,
                              disabled: !account.disabled,
                            });
                          }}
                          style={{ padding: 4 }}
                        >
                          <Icon
                            name={account.disabled ? "Play" : "Ban"}
                            size={12}
                            color={account.disabled ? colors.accent : colors.foregroundMuted}
                          />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`删除 ${account.alias}`}
                          disabled={busy}
                          onPress={() => {
                            setConfirmSwitchId(null);
                            setConfirmDeleteId(isConfirmingDelete ? null : account.id);
                          }}
                          style={{ padding: 4 }}
                        >
                          <Icon name="Trash2" size={13} color={colors.foregroundMuted} />
                        </Pressable>
                      </View>
                    )}
                  </View>

                  {isConfirmingSwitch ? (
                    <View
                      style={{
                        paddingTop: 6,
                        borderTopWidth: 1,
                        borderTopColor: colors.border,
                        gap: 6,
                      }}
                    >
                      <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                        {autoCfg?.reloadIdleSessions
                          ? "切换时将自动重载空闲 Paseo agy 会话；若有运行中任务请等待结束。"
                          : "切换前请确认已结束正在运行的 agy 对话。"}
                      </Text>
                      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => setConfirmSwitchId(null)}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 4,
                            borderRadius: 6,
                            backgroundColor: colors.surface2,
                          }}
                        >
                          <Text style={{ fontSize: 11, color: colors.foreground }}>取消</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() =>
                            switchMutation.mutate({ id: account.id, alias: account.alias })
                          }
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 4,
                            borderRadius: 6,
                            backgroundColor: colors.accent,
                          }}
                        >
                          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accentForeground }}>
                            {switchMutation.isPending ? "切换中..." : "确认切换"}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}

                  {isConfirmingDelete ? (
                    <View
                      style={{
                        paddingTop: 6,
                        borderTopWidth: 1,
                        borderTopColor: colors.border,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <Text style={{ fontSize: 11, color: colors.statusDanger }}>确认删除该快照？</Text>
                      <View style={{ flexDirection: "row", gap: 6 }}>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => setConfirmDeleteId(null)}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            backgroundColor: colors.surface2,
                          }}
                        >
                          <Text style={{ fontSize: 11, color: colors.foreground }}>取消</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => deleteMutation.mutate(account.id)}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            backgroundColor: colors.statusDanger,
                          }}
                        >
                          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accentForeground }}>
                            删除
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {showSaveCurrentRow
              ? "尚未保存任何账户，可在下方输入别名保存当前登录，或点右上角添加。"
              : "尚未保存任何账户，点击右上角「+ 添加账户」即可登录并保存。"}
          </Text>
        )}
      </View>

      {/* 保存当前登录凭证（仅当当前已登录账号尚未保存时展示） */}
      {showSaveCurrentRow ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <TextInput
            value={aliasInput}
            onChangeText={setAliasInput}
            onSubmitEditing={handleSave}
            placeholder="输入别名（如 work / personal）"
            placeholderTextColor={colors.foregroundMuted}
            editable={!busy}
            style={{
              flex: 1,
              height: 30,
              paddingHorizontal: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              color: colors.foreground,
              fontSize: 12,
            }}
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy || aliasInput.trim().length === 0}
            onPress={handleSave}
            style={{
              height: 30,
              paddingHorizontal: 10,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.accent,
              opacity: busy || aliasInput.trim().length === 0 ? 0.45 : 1,
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.accentForeground }}>
              {saveMutation.isPending ? "保存中" : "保存当前"}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* 极简底部注记 */}
      <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
        {checkedClock ? `上次查询 ${checkedClock} · ` : ""}
        {autoCfg?.enabled ? "自动切号已开启（仅监测活跃账号）" : "切号后新开会话即生效"}
      </Text>
    </View>
  );
}

/** 侧边栏底部单行状态条：支持自动切号倒计时/顺延展示，以及额度归零时原地切换 */
export function AntigravityStatusBar({ theme, openPopover }: PluginSidebarItemProps) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const controlAutoSwitch = useRpc(controlAutoSwitchRpc);
  const { data } = useSwitcherState();
  const isFetchingState = useIsFetching({ queryKey: STATE_QUERY_KEY }) > 0;
  const isSwitchingAnywhere = useIsMutating({ mutationKey: SWITCH_MUTATION_KEY }) > 0;
  const [addModalOpen, setAddModalOpen] = useState(false);

  // 订阅服务端实时状态推送（倒计时秒级更新、顺延、自动切号完成通知）
  useSubscription(stateEventsSub, {}, (event) => {
    queryClient.setQueryData(STATE_QUERY_KEY, event.state);
    if (event.notice) {
      if (event.notice.variant === "error") {
        toast.error(event.notice.message);
      } else {
        toast.show(event.notice.message, { variant: event.notice.variant });
      }
    }
  });

  const quickSwitchMutation = useSwitchAccountFlow();
  const quickAutoControlMutation = useMutation({
    mutationFn: (action: "now" | "pause" | "resume" | "cancel") => controlAutoSwitch({ action }),
    onSuccess: (next) => {
      queryClient.setQueryData(STATE_QUERY_KEY, next);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "操作自动切号失败");
    },
  });

  const { fiveHour, weekly } = pickPrimaryBuckets(data);
  const activeAccount = data?.accounts.find((item) => item.id === data.activeAccountId) ?? null;
  const isSignedOut = data?.usage?.status === "signed-out";
  const isUsageError = data?.usage?.status === "error";
  const autoRuntime = data?.autoSwitch;
  const isAutoSwitching = autoRuntime?.status === "switching";
  const isRefreshingAfterSwitch = Boolean(
    isSwitchingAnywhere || isAutoSwitching || (data && data.usage === null && isFetchingState),
  );

  const fiveHourExhausted = data?.usage?.status === "signed-in" && isBucketExhausted(fiveHour);
  const weeklyExhausted = data?.usage?.status === "signed-in" && isBucketExhausted(weekly);
  const exhausted = fiveHourExhausted || weeklyExhausted;
  const nextAccount = exhausted ? pickNextAccount(data) : null;
  const exhaustedReason =
    fiveHourExhausted && weeklyExhausted
      ? "额度用完"
      : fiveHourExhausted
        ? "5h 用完"
        : "周额用完";

  const openAddAccount = useCallback(() => {
    setAddModalOpen(true);
  }, []);

  const PopoverContent = useMemo(
    () =>
      function BoundSwitcherPopover(props: PluginPopoverProps) {
        return <SwitcherPopover {...props} onOpenAddAccount={openAddAccount} />;
      },
    [openAddAccount],
  );

  const loadingTargetAlias =
    quickSwitchMutation.variables?.alias ??
    autoRuntime?.targetAlias ??
    activeAccount?.alias ??
    "下一账户";

  return (
    <>
      {isRefreshingAfterSwitch ? (
        <View
          style={{
            width: "100%",
            minHeight: 28,
            paddingVertical: 4,
            paddingHorizontal: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <ActivityIndicator size="small" color={colors.accent} />
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: colors.foreground }}>
            {isAutoSwitching
              ? `正在自动切换至 ${loadingTargetAlias}...`
              : isSwitchingAnywhere
                ? `正在切换到 ${loadingTargetAlias}...`
                : `正在刷新 ${loadingTargetAlias} 额度...`}
          </Text>
        </View>
      ) : autoRuntime?.status === "countdown" ? (
        <View
          style={{
            width: "100%",
            minHeight: 28,
            paddingVertical: 3,
            paddingHorizontal: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: withAlpha(colors.statusDanger, 0.35),
            backgroundColor: withAlpha(colors.statusDanger, 0.09),
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="查看自动切号候选账户与详情"
            onPress={() => openPopover(PopoverContent)}
            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}
          >
            <Icon name="Zap" size={13} color={colors.statusDanger} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: colors.foreground }}>
              {autoRuntime.paused ? (
                <>
                  <Text style={{ fontWeight: "600", color: colors.statusWarning }}>已暂停</Text>
                  <Text style={{ color: colors.foregroundMuted }}> · </Text>
                  <Text style={{ fontWeight: "600" }}>{autoRuntime.targetAlias ?? "下一账户"}</Text>
                </>
              ) : (
                <>
                  <Text style={{ fontWeight: "600", color: colors.statusDanger }}>
                    {`${autoRuntime.remainingSeconds ?? 0}s`}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted }}> → </Text>
                  <Text style={{ fontWeight: "600" }}>{autoRuntime.targetAlias ?? "下一账户"}</Text>
                </>
              )}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="立即切换账户"
            disabled={quickAutoControlMutation.isPending}
            onPress={() => quickAutoControlMutation.mutate("now")}
            style={({ pressed }) => ({
              width: 22,
              height: 22,
              borderRadius: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? colors.accent : withAlpha(colors.accent, 0.18),
            })}
          >
            <Icon name="ArrowRight" size={12} color={colors.accent} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={autoRuntime.paused ? "继续自动切号倒计时" : "暂停自动切号倒计时"}
            disabled={quickAutoControlMutation.isPending}
            onPress={() => quickAutoControlMutation.mutate(autoRuntime.paused ? "resume" : "pause")}
            style={({ pressed }) => ({
              width: 22,
              height: 22,
              borderRadius: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Icon
              name={autoRuntime.paused ? "Play" : "Pause"}
              size={11}
              color={colors.foregroundMuted}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消本次自动切号"
            disabled={quickAutoControlMutation.isPending}
            onPress={() => quickAutoControlMutation.mutate("cancel")}
            style={({ pressed }) => ({
              width: 22,
              height: 22,
              borderRadius: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : autoRuntime?.status === "deferred" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`自动切号已顺延：${autoRuntime.deferredReason ?? "等待任务完成"}，点击查看详情`}
          onPress={() => openPopover(PopoverContent)}
          style={(state) => ({
            width: "100%",
            minHeight: 28,
            paddingVertical: 4,
            paddingHorizontal: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: withAlpha(colors.statusWarning, 0.35),
            backgroundColor:
              (state as { hovered?: boolean }).hovered || state.pressed
                ? withAlpha(colors.statusWarning, 0.14)
                : withAlpha(colors.statusWarning, 0.08),
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          })}
        >
          <Icon name="Clock" size={13} color={colors.statusWarning} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, color: colors.foreground }}>
            <Text style={{ fontWeight: "600", color: colors.statusWarning }}>
              {autoRuntime.reason ?? "额度用完"}
            </Text>
            <Text style={{ color: colors.foregroundMuted }}> · 等待切至 </Text>
            <Text style={{ fontWeight: "600" }}>{autoRuntime.targetAlias ?? "下一账户"}</Text>
          </Text>
        </Pressable>
      ) : nextAccount ? (
        <View
          style={{
            width: "100%",
            minHeight: 28,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${exhaustedReason}，点击切换到 ${nextAccount.alias}`}
            disabled={isSwitchingAnywhere}
            onPress={() => quickSwitchMutation.mutate({ id: nextAccount.id, alias: nextAccount.alias })}
            style={(state) => ({
              flex: 1,
              minWidth: 0,
              minHeight: 28,
              paddingVertical: 4,
              paddingHorizontal: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: withAlpha(colors.statusDanger, 0.3),
              backgroundColor:
                (state as { hovered?: boolean }).hovered || state.pressed
                  ? withAlpha(colors.statusDanger, 0.14)
                  : withAlpha(colors.statusDanger, 0.08),
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            })}
          >
            <Icon icon={BRAND_ICON} size={14} color={colors.statusDanger} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, color: colors.foreground }}>
              <Text style={{ fontWeight: "600", color: colors.statusDanger }}>{exhaustedReason}</Text>
              <Text style={{ color: colors.foregroundMuted }}> · 切换到 </Text>
              <Text style={{ fontWeight: "600", color: colors.foreground }}>{nextAccount.alias}</Text>
            </Text>
            <Icon name="ArrowRight" size={13} color={colors.statusDanger} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开 Antigravity 账户与余额浮层"
            onPress={() => openPopover(PopoverContent)}
            style={(state) => ({
              width: 26,
              height: 28,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                (state as { hovered?: boolean }).hovered || state.pressed
                  ? colors.surface2
                  : "transparent",
            })}
          >
            <Icon name="MoreHorizontal" size={14} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : isSignedOut || isUsageError ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            isSignedOut ? "Antigravity 未登录，点击管理账户" : "Antigravity 余额获取异常，点击查看原因"
          }
          onPress={() => openPopover(PopoverContent)}
          style={(state) => ({
            width: "100%",
            minHeight: 28,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingVertical: 4,
            paddingHorizontal: 8,
            borderRadius: 8,
            backgroundColor:
              (state as { hovered?: boolean }).hovered || state.pressed
                ? colors.surface2
                : "transparent",
          })}
        >
          {isUsageError ? (
            <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
          ) : (
            <Icon icon={BRAND_ICON} size={14} color={colors.foregroundMuted} />
          )}
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: colors.foregroundMuted }}>
            {isSignedOut
              ? (data?.accounts.length ?? 0) > 0
                ? "未登录 · 点击切换账户"
                : "未登录 · 点击添加账户"
              : "额度获取异常 · 点击查看"}
          </Text>
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Antigravity 余额 5h ${formatPercent(fiveHour?.remainingFraction)} 周 ${formatPercent(weekly?.remainingFraction)}，点击切换账号`}
          onPress={() => openPopover(PopoverContent)}
          style={(state) => ({
            width: "100%",
            minHeight: 28,
            flexDirection: "row",
            alignItems: "center",
            overflow: "hidden",
            paddingVertical: 4,
            paddingHorizontal: 8,
            borderRadius: 8,
            backgroundColor:
              (state as { hovered?: boolean }).hovered || state.pressed
                ? colors.surface2
                : "transparent",
          })}
        >
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              overflow: "hidden",
            }}
          >
            <Icon
              icon={BRAND_ICON}
              size={14}
              color={data?.autoSwitchConfig.enabled ? colors.accent : colors.foregroundMuted}
            />
            <InlineWindowItems colors={colors} bucket={fiveHour} unit="5h" isFirst />
            <InlineWindowItems colors={colors} bucket={weekly} unit="wk" isFirst={false} />
          </View>
        </Pressable>
      )}

      <AddAccountModal
        open={addModalOpen}
        colors={colors}
        onClose={() => setAddModalOpen(false)}
        onAdded={(nextState, addedAlias) => {
          queryClient.setQueryData<SwitcherState | undefined>(STATE_QUERY_KEY, (prev) => ({
            ...nextState,
            usage: nextState.usage ?? prev?.usage ?? null,
          }));
          setAddModalOpen(false);
          toast.show(`已添加账户 ${addedAlias}`, { variant: "success" });
        }}
      />
    </>
  );
}
