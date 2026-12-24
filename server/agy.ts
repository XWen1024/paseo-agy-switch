import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { UsageSnapshot } from "../shared/contracts";

const agyUsageResponseSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.string(),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

const SIGN_IN_REQUIRED_PATTERN =
  /(authentication required|authentication failed|not signed in|please sign in|sign.?in required|login required|paste the authorization code|you are not logged into|oauth.*(?:expired|invalid|required)|invalid_grant|token.*(?:expired|revoked|invalid))/i;

const TOKEN_EXPIRED_PATTERN = /(expired|invalid_grant|revoked|authentication failed|rejected)/i;
const UNSUPPORTED_VERSION_PATTERN =
  /(unknown (?:sub)?command|flag provided but not defined|unrecognized (?:command|option)|usage of agy:)/i;
const NETWORK_ERROR_PATTERN =
  /(no such host|dial tcp|connection refused|network is unreachable|context deadline exceeded|i\/o timeout|tls handshake|proxyconnect|unable to connect)/i;

const EMAIL_LOG_PATTERN = /authenticated successfully as (\S+@\S+)/g;

/** 解析本机 agy 可执行文件路径 */
export async function resolveAgyBinary(): Promise<string> {
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    candidates.unshift(path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe"));
  }
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.unshift(path.join(dir, process.platform === "win32" ? "agy.exe" : "agy"));
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return "agy";
}

/** 清理输出中可能携带的 URL 或长凭据片段，防止敏感信息暴露到界面 */
function sanitizeErrorText(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("https://"));
  if (!firstLine) return "";
  return firstLine
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/(Bearer\s+)\S+/gi, "$1<redacted>")
    .replace(/\b[\w./~-]{40,}\b/g, "<redacted>")
    .slice(0, 220);
}

/** 将 agy 原始输出归纳为清晰、可行动的中文提示，不把杂乱堆栈直接抛给用户 */
function classifyAgyFailure(combined: string, code: number | null, timedOut: boolean): {
  status: "signed-out" | "error";
  message: string;
} {
  if (SIGN_IN_REQUIRED_PATTERN.test(combined)) {
    const expired = TOKEN_EXPIRED_PATTERN.test(combined);
    return {
      status: "signed-out",
      message: expired
        ? "当前登录已过期或失效，请重新登录或切换其他账户。"
        : "当前未登录 Antigravity，请点击「+ 添加账户」或在终端运行 agy 登录。",
    };
  }
  if (UNSUPPORTED_VERSION_PATTERN.test(combined)) {
    return {
      status: "error",
      message: "当前 agy CLI 版本过低，不支持 usage 命令，请运行 agy update 升级。",
    };
  }
  if (timedOut) {
    return {
      status: "error",
      message: "查询余额超时，请检查网络或代理设置后点击刷新重试。",
    };
  }
  if (NETWORK_ERROR_PATTERN.test(combined)) {
    return {
      status: "error",
      message: "无法连接 Google 服务，请检查本机网络或代理设置后重试。",
    };
  }
  const cleanDetail = sanitizeErrorText(combined);
  return {
    status: "error",
    message: cleanDetail
      ? `agy 执行异常：${cleanDetail}`
      : `agy usage 执行失败（退出码 ${String(code)}），请查看插件日志排查。`,
  };
}

/** 解析 `agy usage --json` 标准输出为结构化额度快照 */
export function parseAgyUsageOutput(params: {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  stoppedForSignIn: boolean;
  checkedAt?: string;
}): UsageSnapshot {
  const checkedAt = params.checkedAt ?? new Date().toISOString();
  const combined = `${params.stdout}\n${params.stderr}`;

  if (params.stoppedForSignIn) {
    const expired = TOKEN_EXPIRED_PATTERN.test(combined);
    return {
      status: "signed-out",
      groups: [],
      checkedAt,
      error: expired
        ? "当前登录已过期或失效，请重新登录或切换其他账户。"
        : "当前未登录 Antigravity，请点击「+ 添加账户」或在终端运行 agy 登录。",
    };
  }

  const trimmed = params.stdout.trim();
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = agyUsageResponseSchema.parse(JSON.parse(trimmed.slice(jsonStart)));
      if (parsed.status === "SUCCESS" && parsed.command?.name === "usage") {
        return {
          status: "signed-in",
          checkedAt,
          error: null,
          groups: parsed.command.data.groups.map((group) => ({
            name: group.name,
            buckets: group.buckets.map((bucket) => ({
              id: bucket.id,
              name: bucket.name,
              window: bucket.window,
              remainingFraction: bucket.remaining_fraction ?? null,
              // 未消费桶会返回 Unix 零点时间，归一化为 null
              resetTime:
                bucket.reset_time && !bucket.reset_time.startsWith("1970-01-01")
                  ? bucket.reset_time
                  : null,
              disabled: bucket.disabled === true,
            })),
          })),
        };
      }
      const detail = parsed.error || parsed.response || `agy 返回状态 ${parsed.status}`;
      const classified = classifyAgyFailure(detail, params.code, false);
      return { status: classified.status, groups: [], checkedAt, error: classified.message };
    } catch {
      // JSON 解析失败后按纯文本错误信息分类识别
    }
  }

  const classified = classifyAgyFailure(combined, params.code, params.timedOut);
  return {
    status: classified.status,
    groups: [],
    checkedAt,
    error: classified.message,
  };
}

/** 判断额度快照是否包含完整的 Gemini 配额分组（agy 冷启动竞态时偶发只返回 3p 组） */
export function hasGeminiQuota(snapshot: UsageSnapshot): boolean {
  return (
    snapshot.status === "signed-in" &&
    snapshot.groups.some(
      (group) =>
        /gemini/i.test(group.name) ||
        group.buckets.some((bucket) => bucket.id.toLowerCase().startsWith("gemini-")),
    )
  );
}

/** 执行单次本地官方 `agy usage --json` 查询 */
function runSingleAgyUsage(agyBinary: string, timeoutMs: number): Promise<UsageSnapshot> {
  return new Promise((resolve) => {
    const child = spawn(agyBinary, ["usage", "--json"], {
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        // 禁止在后台查询时弹出浏览器或触发 CLI 自动更新
        BROWSER: process.platform === "win32" ? "" : "/usr/bin/false",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stoppedForSignIn = false;
    let killTimer: NodeJS.Timeout | undefined;
    const byteLimit = 2 * 1024 * 1024;

    const terminate = () => {
      child.kill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
        killTimer.unref();
      }
    };

    const checkSignInPrompt = () => {
      if (!stoppedForSignIn && SIGN_IN_REQUIRED_PATTERN.test(`${stdout}\n${stderr}`)) {
        stoppedForSignIn = true;
        terminate();
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < byteLimit) stdout += chunk.toString("utf8");
      checkSignInPrompt();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < byteLimit) stderr += chunk.toString("utf8");
      checkSignInPrompt();
    });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      const errno = (error as NodeJS.ErrnoException).code;
      const message =
        errno === "ENOENT"
          ? "未检测到本机 agy CLI，请先安装 Antigravity CLI 后重试。"
          : errno === "EACCES"
            ? "本机 agy CLI 缺少可执行权限，请检查文件权限。"
            : `无法启动 agy CLI：${error.message}`;
      resolve({
        status: "error",
        groups: [],
        checkedAt: new Date().toISOString(),
        error: message,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      const parsed = parseAgyUsageOutput({ stdout, stderr, code, timedOut, stoppedForSignIn });
      if (parsed.status === "error") {
        // 将脱敏摘要记录到插件后台日志，便于排障
        console.error(`[paseo-agy-switch] agy usage failed (code=${String(code)}): ${parsed.error}`);
      }
      resolve(parsed);
    });
  });
}

/** 调用本地官方 `agy usage --json` 查询当前活跃账号余额；若遇到上游冷启动缺 Gemini 组则最多重试 1 次 */
export async function queryLocalAgyUsage(agyBinary: string, timeoutMs = 18_000): Promise<UsageSnapshot> {
  const first = await runSingleAgyUsage(agyBinary, timeoutMs);
  if (first.status === "signed-in" && !hasGeminiQuota(first)) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const retry = await runSingleAgyUsage(agyBinary, timeoutMs);
    if (hasGeminiQuota(retry)) {
      return retry;
    }
  }
  return first;
}

/** 从 `~/.gemini/antigravity-cli/log/` 最新几份日志中识别当前 agy 登录邮箱 */
export async function detectRecentAgyEmail(cliDir = path.join(os.homedir(), ".gemini", "antigravity-cli")): Promise<string | null> {
  const logDir = path.join(cliDir, "log");
  const names = await fs.readdir(logDir).catch(() => [] as string[]);
  const recentLogs = names
    .filter((name) => name.endsWith(".log"))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, 6);

  for (const name of recentLogs) {
    const filePath = path.join(logDir, name);
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size === 0) continue;
      // 只读取文件开头 64KB，登录成功日志通常位于启动阶段
      const readLen = Math.min(stat.size, 64 * 1024);
      const handle = await fs.open(filePath, "r");
      try {
        const buf = Buffer.alloc(readLen);
        const { bytesRead } = await handle.read(buf, 0, readLen, 0);
        const content = buf.toString("utf8", 0, bytesRead);
        let latest: string | null = null;
        for (const match of content.matchAll(EMAIL_LOG_PATTERN)) {
          latest = match[1] ?? null;
        }
        if (latest) return latest.replace(/[.,;)]+$/, "");
      } finally {
        await handle.close();
      }
    } catch {
      // 忽略单文件读取异常，继续检查下一份日志
    }
  }
  return null;
}
