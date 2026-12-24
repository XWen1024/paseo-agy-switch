import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractEmailFromCredential, type CredentialSnapshot } from "./credentials";

const GOOGLE_AUTH_URL_PATTERN = /(https:\/\/accounts\.google\.com\/[^\s"'<>]+)(?=[\s"'<>])/;
const GOOGLE_AUTH_URL_FINAL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;
const CALLBACK_ORIGIN = "https://antigravity.google";
const FILE_STORAGE_CONFIRM_PATTERN =
  /Using file-based token storage because (?:AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set|SSH session detected)/;
const EMAIL_LOG_PATTERN = /authenticated successfully as (\S+@\S+)/g;

/** 低于 Paseo 30s RPC 超时，确保慢启动时返回清晰提示 */
const URL_WAIT_MS = 24_000;
const SUBMIT_WAIT_MS = 24_000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const FAKE_SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

/** 前端识别可重试输入错误（不销毁正在等待授权码的子进程） */
export const RETRYABLE_INPUT_PREFIX = "输入格式有误：";

interface PendingSession {
  loginId: string;
  tmpHome: string;
  logFile: string;
  child: ChildProcessWithoutNullStreams;
  state: string | null;
  output: string;
  exited: Promise<number | null>;
  expiryTimer: NodeJS.Timeout;
  submitting: boolean;
}

function redactOutput(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\b[\w./~-]{40,}\b/g, "<redacted>")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-4)
    .join(" ");
}

/**
 * 校验用户粘贴的 Google 授权码或 antigravity.google 回调 URL。
 * 拒绝换行符或非预期域名，防止向 agy stdin 注入任意内容。
 */
export function normalizeSignInCode(expectedState: string | null, raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new Error(`${RETRYABLE_INPUT_PREFIX}请粘贴 Google 登录后的授权码或回调链接。`);
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`${RETRYABLE_INPUT_PREFIX}仅支持单行授权码或完整回调链接。`);
  }

  // 直接粘贴纯授权码（兼容百分号编码的 %2F 等字符）
  if (/^[\w./~+%=-]{1,2048}$/.test(value) && !/^https?:/i.test(value)) {
    if (value.includes("%")) {
      try {
        const decoded = decodeURIComponent(value);
        if (!/[\r\n]/.test(decoded) && /^[\w./~+=-]{1,2048}$/.test(decoded)) {
          return decoded;
        }
      } catch {
        // 非法百分号编码时保留原串
      }
    }
    return value;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(value);
  } catch {
    throw new Error(`${RETRYABLE_INPUT_PREFIX}不是有效的授权码或 Antigravity 回调链接。`);
  }
  if (parsedUrl.origin !== CALLBACK_ORIGIN) {
    throw new Error(`${RETRYABLE_INPUT_PREFIX}请粘贴 https://antigravity.google 页面的回调链接。`);
  }
  if (!parsedUrl.searchParams.get("code")) {
    throw new Error(`${RETRYABLE_INPUT_PREFIX}该回调链接中缺少 code 参数。`);
  }
  const returnedState = parsedUrl.searchParams.get("state");
  if (expectedState && returnedState && returnedState !== expectedState) {
    throw new Error("该回调链接与当前登录会话不匹配，请重新发起添加。");
  }
  return value;
}

async function waitForFileStorageConfirmation(logFile: string): Promise<boolean> {
  const deadline = Date.now() + 1500;
  while (true) {
    const content = await fs.readFile(logFile, "utf8").catch(() => "");
    if (FILE_STORAGE_CONFIRM_PATTERN.test(content)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

async function extractEmailFromLog(logFile: string): Promise<string | null> {
  const content = await fs.readFile(logFile, "utf8").catch(() => "");
  let last: string | null = null;
  for (const match of content.matchAll(EMAIL_LOG_PATTERN)) {
    last = match[1] ?? null;
  }
  return last ? last.replace(/[.,;)]+$/, "") : null;
}

function stopChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  timer.unref();
}

/**
 * 基于官方 `agy acp --disable-telemetry --login` 的隔离式登录会话管理器。
 * 每次登录使用独立临时 HOME + 强制文件存储，绝不触碰系统当前活跃钥匙串，完成后立刻销毁临时目录。
 */
export class SignInManager {
  private readonly sessions = new Map<string, PendingSession>();
  private readonly startingCancels = new Set<() => void>();
  private readonly tempRootDir: string;

  constructor(tempRootDir: string) {
    this.tempRootDir = tempRootDir;
  }

  private cancelAllStarting(): void {
    for (const cancel of [...this.startingCancels]) {
      cancel();
    }
    this.startingCancels.clear();
  }

  private async cleanupSession(loginId: string): Promise<void> {
    const entry = this.sessions.get(loginId);
    if (!entry) return;
    this.sessions.delete(loginId);
    clearTimeout(entry.expiryTimer);
    stopChild(entry.child);
    await fs.rm(entry.tmpHome, { recursive: true, force: true }).catch(() => undefined);
  }

  /** 启动一次新的官方 Google OAuth 登录，返回待打开的登录链接 */
  async start(agyBinary: string): Promise<{ loginId: string; url: string; expiresAt: string }> {
    // 同一时刻仅保留一个未完成的添加会话，避免快速开关弹窗产生孤儿进程
    this.cancelAllStarting();
    for (const existingId of [...this.sessions.keys()]) {
      await this.cleanupSession(existingId);
    }

    const loginId = randomUUID();
    const tmpHome = path.join(this.tempRootDir, loginId);
    const cliDir = path.join(tmpHome, ".gemini", "antigravity-cli");
    const logDir = path.join(cliDir, "log");
    await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
    const logFile = path.join(logDir, "acp-login.log");

    const child = spawn(
      agyBinary,
      ["acp", "--disable-telemetry", "--login", "--log-file", logFile],
      {
        cwd: tmpHome,
        env: {
          ...process.env,
          HOME: tmpHome,
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          SSH_CONNECTION: process.env.SSH_CONNECTION || FAKE_SSH_CONNECTION,
          BROWSER: process.platform === "win32" ? "" : "/usr/bin/false",
          AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    child.stdin.on("error", () => stopChild(child));

    let output = "";
    const exited = new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code));
      child.on("error", () => resolve(null));
    });

    let url: string;
    try {
      url = await new Promise<string>((resolve, reject) => {
        let settled = false;
        const cancelStarting = () => {
          finish(() => reject(new Error("添加账户流程已取消。")));
        };
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.startingCancels.delete(cancelStarting);
          child.stdout.off("data", onData);
          child.stderr.off("data", onData);
          child.off("error", onError);
          cb();
        };

        const onData = (chunk: Buffer) => {
          output += chunk.toString("utf8");
          if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
          const match = GOOGLE_AUTH_URL_PATTERN.exec(output);
          if (match?.[1]) {
            finish(() => resolve(match[1]!));
          }
        };

        const onError = (err: Error) => {
          const errno = (err as NodeJS.ErrnoException).code;
          const msg =
            errno === "ENOENT"
              ? "未检测到本机 agy CLI，请先安装 Antigravity CLI。"
              : `启动 agy 登录失败：${err.message}`;
          finish(() => reject(new Error(msg)));
        };

        const timer = setTimeout(() => {
          finish(() =>
            reject(new Error(`等待 agy 生成登录链接超时，请重试。${redactOutput(output)}`)),
          );
        }, URL_WAIT_MS);

        this.startingCancels.add(cancelStarting);
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.on("error", onError);

        void exited.then((code) => {
          const finalMatch = GOOGLE_AUTH_URL_FINAL_PATTERN.exec(output);
          if (finalMatch?.[0] && !settled) {
            finish(() => resolve(finalMatch[0]));
            return;
          }
          finish(() =>
            reject(new Error(`agy 在生成登录链接前已退出（退出码 ${String(code)}）。${redactOutput(output)}`)),
          );
        });
      });
    } catch (error) {
      stopChild(child);
      await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    // 强制确认 agy 走临时文件存储，绝不污染系统当前活跃钥匙串
    const fileStorageConfirmed = await waitForFileStorageConfirmation(logFile);
    if (!fileStorageConfirmed) {
      stopChild(child);
      await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("安全校验失败：agy 未确认使用隔离文件存储，已中止本次登录以保护当前账号。");
    }

    let state: string | null = null;
    try {
      state = new URL(url).searchParams.get("state");
    } catch {
      state = null;
    }

    const expiresAtMs = Date.now() + PENDING_TTL_MS;
    const expiryTimer = setTimeout(() => {
      void this.cleanupSession(loginId);
    }, PENDING_TTL_MS);
    expiryTimer.unref();

    const session: PendingSession = {
      loginId,
      tmpHome,
      logFile,
      child,
      state,
      output,
      exited,
      expiryTimer,
      submitting: false,
    };

    const appendOutput = (chunk: Buffer) => {
      session.output += chunk.toString("utf8");
      if (session.output.length > 64 * 1024) session.output = session.output.slice(-32 * 1024);
    };
    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);

    void exited.then(() => {
      if (!session.submitting) {
        void this.cleanupSession(loginId);
      }
    });

    this.sessions.set(loginId, session);
    return { loginId, url, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** 提交授权码并提取新登录账号的凭据快照与邮箱，完成后立即销毁临时目录 */
  async complete(
    loginId: string,
    rawCode: string,
  ): Promise<{ credential: CredentialSnapshot; email: string | null }> {
    const session = this.sessions.get(loginId);
    if (!session) {
      throw new Error("登录会话已过期或已取消，请重新发起添加。");
    }
    if (session.submitting) {
      throw new Error("正在验证授权码，请稍候。");
    }

    // 本地格式校验失败时直接抛错，保留当前会话供用户重新粘贴
    const normalized = normalizeSignInCode(session.state, rawCode);
    session.submitting = true;
    const outputBefore = session.output.length;

    let timer: NodeJS.Timeout | undefined;
    try {
      session.child.stdin.write(`${normalized}\n`);
      const exitCode = await Promise.race([
        session.exited,
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), SUBMIT_WAIT_MS);
        }),
      ]);

      if (exitCode === "timeout") {
        stopChild(session.child);
        throw new Error("等待 Google 授权验证超时，请重新发起添加。");
      }
      if (exitCode !== 0) {
        const detail = redactOutput(session.output.slice(outputBefore));
        throw new Error(`授权失败（退出码 ${String(exitCode)}）${detail ? `：${detail}` : ""}`);
      }

      const tokenPath = path.join(
        session.tmpHome,
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
      );
      let rawBytes: Buffer;
      try {
        rawBytes = await fs.readFile(tokenPath);
      } catch {
        throw new Error("登录似乎已完成，但未找到生成的凭据文件，请重试。");
      }
      if (rawBytes.length === 0) {
        throw new Error("生成的凭据文件为空，请重试。");
      }

      const credential: CredentialSnapshot = {
        storage: "file",
        encoding: "base64",
        payload: rawBytes.toString("base64"),
      };
      const email =
        extractEmailFromCredential(credential) ?? (await extractEmailFromLog(session.logFile));
      return { credential, email };
    } finally {
      if (timer) clearTimeout(timer);
      await this.cleanupSession(loginId);
    }
  }

  async cancel(loginId: string): Promise<void> {
    await this.cleanupSession(loginId);
  }

  async dispose(): Promise<void> {
    this.cancelAllStarting();
    for (const loginId of [...this.sessions.keys()]) {
      await this.cleanupSession(loginId);
    }
    await fs.rm(this.tempRootDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
