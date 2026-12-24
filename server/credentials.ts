import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** macOS 登录钥匙串中 agy 官方使用的 service / account 名称 */
const KEYCHAIN_SERVICE = "gemini";
const KEYCHAIN_ACCOUNT = "antigravity";
/** go-keyring 写入 macOS 钥匙串时使用的 base64 信封前缀 */
const GO_KEYRING_BASE64_PREFIX = "go-keyring-base64:";

/** Linux / SSH 模式下 agy 官方的 OAuth 凭据文件路径 */
export function oauthTokenFilePath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export interface CredentialSnapshot {
  storage: "macos-keychain" | "file";
  /** macOS 保存 `security -w` 原始输出（便于无损还原 hex/utf8），文件模式保存 base64 */
  encoding: "keychain-w" | "base64";
  payload: string;
}

export interface RunningAgyProcess {
  pid: number;
  ppid: number | null;
  kind: "agy-acp" | "agy-cli" | "language-server";
  isAcp: boolean;
  /** 是否明确归属于当前 Paseo 守护进程树下的 `agy acp` 会话进程 */
  ownedByPaseo: boolean;
}

/** Fail-closed 进程扫描结果：扫描命令本身失败时绝不假装没有进程在运行 */
export type ProcessScanResult =
  | { ok: true; processes: RunningAgyProcess[] }
  | { ok: false; error: string };

export function currentStorageKind(): "macos-keychain" | "file" {
  // 在 macOS 桌面环境下 agy 默认使用登录钥匙串，SSH 或显式强制文件存储时落盘文件
  if (
    process.platform === "darwin" &&
    !process.env.SSH_CONNECTION &&
    process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1"
  ) {
    return "macos-keychain";
  }
  return "file";
}

/**
 * 将 `security find-generic-password -w` 的输出无损转为供 `-X` 写入的十六进制串。
 * 当钥匙串原始字节含换行或非打印字符时，macOS `security -w` 会直接返回偶数长度的十六进制串；
 * 否则返回原 UTF-8 字符串，需手动按 UTF-8 转 hex。
 */
export function keychainOutputToHex(raw: string): string {
  const isEvenHex = raw.length >= 2 && raw.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(raw);
  if (isEvenHex) {
    const decoded = Buffer.from(raw, "hex");
    const hasNonPrintable = decoded.some((byte) => byte < 0x20 || byte > 0x7e);
    const looksLikeJson = decoded.toString("utf8").trimStart().startsWith("{");
    if (hasNonPrintable || looksLikeJson) {
      return raw.toLowerCase();
    }
  }
  return Buffer.from(raw, "utf8").toString("hex");
}

/** 将快照转为写入 macOS 钥匙串所需的十六进制串（文件快照自动套用 go-keyring-base64 信封） */
export function credentialToKeychainHex(snapshot: CredentialSnapshot): string {
  if (snapshot.encoding === "keychain-w") {
    return keychainOutputToHex(snapshot.payload);
  }
  const envelope = `${GO_KEYRING_BASE64_PREFIX}${snapshot.payload}`;
  return Buffer.from(envelope, "utf8").toString("hex");
}

/** 将快照还原为文件存储所需的原始 JSON 字节（自动解开 go-keyring-base64 信封） */
export function credentialToFileBytes(snapshot: CredentialSnapshot): Buffer {
  if (snapshot.encoding === "base64") {
    return Buffer.from(snapshot.payload, "base64");
  }
  const decoded = Buffer.from(keychainOutputToHex(snapshot.payload), "hex");
  const asText = decoded.toString("utf8");
  if (asText.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    return Buffer.from(asText.slice(GO_KEYRING_BASE64_PREFIX.length), "base64");
  }
  return decoded;
}

/** 计算凭据原始字节的短摘要用于写后回读核验（绝不暴露凭据明文） */
export function credentialFingerprint(snapshot: CredentialSnapshot): string {
  const bytes = credentialToFileBytes(snapshot);
  return crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/** 从 JWT 字符串的 payload 中安全提取 email 字段（不输出任何 Token） */
function extractEmailFromJwt(token: unknown): string | null {
  if (typeof token !== "string" || token.length > 16_384) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payloadJson = Buffer.from(parts[1]!, "base64url").toString("utf8");
    const payload = JSON.parse(payloadJson) as { email?: unknown };
    if (typeof payload.email === "string" && payload.email.includes("@")) {
      return payload.email.trim();
    }
  } catch {
    // 非有效 JWT 时静默忽略
  }
  return null;
}

/** 从凭据 JSON 的 id_token_email 或嵌套 id_token 提取邮箱（绝不输出任何 Token） */
export function extractEmailFromCredential(snapshot: CredentialSnapshot): string | null {
  try {
    const jsonText = credentialToFileBytes(snapshot).toString("utf8");
    const parsed = JSON.parse(jsonText) as {
      id_token_email?: unknown;
      email?: unknown;
      id_token?: unknown;
      token?: { id_token?: unknown } | string;
    };
    if (typeof parsed.id_token_email === "string" && parsed.id_token_email.includes("@")) {
      return parsed.id_token_email.trim();
    }
    if (typeof parsed.email === "string" && parsed.email.includes("@")) {
      return parsed.email.trim();
    }
    const jwtEmail =
      extractEmailFromJwt(parsed.id_token) ??
      (parsed.token && typeof parsed.token === "object"
        ? extractEmailFromJwt(parsed.token.id_token)
        : null);
    if (jwtEmail) return jwtEmail;
  } catch {
    // 非 JSON 或缺少该字段时返回 null，交由日志回退识别
  }
  return null;
}

/** 比对目标凭据与写后回读凭据是否一致（优先比对字节指纹，同时核对内嵌邮箱） */
export function verifyCredentialMatch(
  expected: CredentialSnapshot,
  actual: CredentialSnapshot,
): { ok: boolean; reason?: string } {
  if (credentialFingerprint(expected) === credentialFingerprint(actual)) {
    return { ok: true };
  }
  const expectedEmail = extractEmailFromCredential(expected);
  const actualEmail = extractEmailFromCredential(actual);
  if (expectedEmail && actualEmail && expectedEmail.toLowerCase() !== actualEmail.toLowerCase()) {
    return {
      ok: false,
      reason: `写后回读到的凭据属于 ${actualEmail}，与目标账号 ${expectedEmail} 不一致（可能被其他仍在运行的进程覆写）。`,
    };
  }
  return {
    ok: false,
    reason: "写后回读凭据内容与目标快照不一致，可能被外部进程同时覆写，请检查本机是否仍有其他 agy 进程运行。",
  };
}

async function runSecurityInteractive(commandLine: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`写入系统钥匙串失败（退出码 ${String(code)}）${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
      }
    });
    child.stdin.write(`${commandLine}\n`);
    child.stdin.end();
  });
}

/** 读取当前系统激活的 agy 登录凭据 */
export async function readActiveCredential(): Promise<CredentialSnapshot> {
  if (currentStorageKind() === "macos-keychain") {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
        { maxBuffer: 1024 * 1024, timeout: 10_000 },
      );
      const raw = stdout.replace(/\r?\n$/, "");
      if (!raw) {
        throw new Error("系统钥匙串中的 Antigravity 凭据为空，请先在终端完成 agy 登录。");
      }
      return { storage: "macos-keychain", encoding: "keychain-w", payload: raw };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/could not be found/i.test(message)) {
        throw new Error("未在系统钥匙串中找到 agy 登录凭据，请先在终端运行 agy 登录。");
      }
      throw new Error(`读取 macOS 钥匙串失败：${message}`);
    }
  }

  const tokenFile = oauthTokenFilePath();
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(tokenFile);
  } catch {
    throw new Error(`未找到凭据文件 ${tokenFile}，请先在终端运行 agy 登录。`);
  }
  if (bytes.length === 0) {
    throw new Error("当前 agy 凭据文件为空，请先重新登录。");
  }
  return { storage: "file", encoding: "base64", payload: bytes.toString("base64") };
}

/** 将保存的凭据快照无损写回当前系统默认位置 */
export async function writeActiveCredential(snapshot: CredentialSnapshot, agyExecutablePath?: string): Promise<void> {
  if (currentStorageKind() === "macos-keychain") {
    const hex = credentialToKeychainHex(snapshot);

    const trustArgs: string[] = ["-T", "/usr/bin/security"];
    if (agyExecutablePath) {
      const realAgy = await fs.realpath(agyExecutablePath).catch(() => agyExecutablePath);
      if (!/[\r\n"\\]/.test(realAgy)) {
        trustArgs.push("-T", `"${realAgy}"`);
      }
    }

    // 通过 `security -i` 从 stdin 写入，防止 Token 出现在进程命令行参数中
    const cmd = [
      "add-generic-password",
      "-U",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-X",
      hex,
      ...trustArgs,
    ].join(" ");
    await runSecurityInteractive(cmd);
    return;
  }

  const bytes = credentialToFileBytes(snapshot);
  const tokenFile = oauthTokenFilePath();
  await fs.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const tmpFile = `${tokenFile}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpFile, bytes, { mode: 0o600 });
  await fs.chmod(tmpFile, 0o600).catch(() => undefined);
  await fs.rename(tmpFile, tokenFile);
}

interface RawProcessRow {
  pid: number;
  ppid: number | null;
  comm: string;
  args: string;
}

function isDescendantOf(
  startPid: number | null,
  ancestorPid: number | null,
  parentByPid: ReadonlyMap<number, number>,
): boolean {
  if (!startPid || !ancestorPid || ancestorPid <= 1) return false;
  let current: number | undefined = startPid;
  const visited = new Set<number>();
  for (let depth = 0; depth < 12 && current && current > 1; depth += 1) {
    if (current === ancestorPid) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    current = parentByPid.get(current);
  }
  return false;
}

/**
 * 沿插件自身祖先链向上查找最顶层的 Paseo 守护进程 PID。
 * 兼容 Paseo 直接启动插件或经由中间 plugin-host 进程托管插件两种结构。
 */
function resolvePaseoRootPid(
  rowsByPid: ReadonlyMap<number, RawProcessRow>,
  selfPid: number,
  fallbackDaemonPid: number | null,
): number | null {
  if (fallbackDaemonPid && fallbackDaemonPid > 1) {
    // 若显式传入了守护进程 PID（测试或已知父进程），优先检验它之上是否还有更高层 paseo 进程
    let candidate = fallbackDaemonPid;
    let current = rowsByPid.get(fallbackDaemonPid)?.ppid ?? null;
    const visited = new Set<number>([fallbackDaemonPid]);
    for (let depth = 0; depth < 6 && current && current > 1; depth += 1) {
      if (visited.has(current)) break;
      visited.add(current);
      const row = rowsByPid.get(current);
      if (row && /\bpaseo\b/i.test(`${row.comm} ${row.args}`)) {
        candidate = row.pid;
      }
      current = row?.ppid ?? null;
    }
    return candidate;
  }

  let current = rowsByPid.get(selfPid)?.ppid ?? null;
  let paseoPid: number | null = null;
  const visited = new Set<number>([selfPid]);
  for (let depth = 0; depth < 8 && current && current > 1; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);
    const row = rowsByPid.get(current);
    if (!row) break;
    if (/\bpaseo\b/i.test(`${row.comm} ${row.args}`)) {
      paseoPid = row.pid;
    }
    current = row.ppid;
  }
  return paseoPid;
}

function classifyCredentialWriterCommand(
  comm: string,
  args: string,
): { kind: RunningAgyProcess["kind"]; isAcp: boolean } | null {
  const trimmedArgs = args.trim();
  const firstToken = trimmedArgs.match(/^"([^"]+)"|^(\S+)/);
  const firstArg = firstToken?.[1] ?? firstToken?.[2] ?? "";
  const baseComm = path.basename(comm).toLowerCase();
  const baseArg = path.basename(firstArg).toLowerCase();
  const isAgyBinary =
    baseComm === "agy" ||
    baseComm === "agy.exe" ||
    baseArg === "agy" ||
    baseArg === "agy.exe";

  if (isAgyBinary) {
    const restArgs = firstToken ? trimmedArgs.slice(firstToken[0].length).trim() : "";
    if (/^(usage|--version|-v|help|--help|-h)\b/i.test(restArgs)) {
      return null;
    }
    if (/(?:^|\s)--login(?:\s|$)/i.test(restArgs)) {
      return null;
    }
    const isAcp = /^acp(?:\s|$)/i.test(restArgs);
    return { kind: isAcp ? "agy-acp" : "agy-cli", isAcp };
  }

  // 同时识别 agy-cli 可能拉起的 language_server 凭据写入子进程
  const isLanguageServer =
    /^language_server/i.test(baseComm) || /^language_server/i.test(baseArg);
  if (isLanguageServer && /antigravity-cli/i.test(trimmedArgs)) {
    return { kind: "language-server", isAcp: false };
  }

  return null;
}

/**
 * 解析 POSIX `ps -axo pid=,ppid=,comm=,args=`（或兼容 3 列 `pid=,comm=,args=`）输出，
 * 识别正在运行的 agy 会话/ACP 与凭据写入进程，并判定哪些 `agy acp` 属于当前 Paseo 守护进程树。
 */
export function parseRunningAgyProcesses(
  psOutput: string,
  options?: { selfPid?: number; paseoDaemonPid?: number | null },
): RunningAgyProcess[] {
  const selfPid = options?.selfPid ?? process.pid;
  const parentByPid = new Map<number, number>();
  const rowsByPid = new Map<number, RawProcessRow>();
  const rawRows: RawProcessRow[] = [];

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 优先匹配 4 列：pid ppid comm args
    const fourCol = /^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (fourCol) {
      const pid = Number(fourCol[1]);
      const ppid = Number(fourCol[2]);
      const comm = fourCol[3] ?? "";
      const args = fourCol[4] ?? "";
      if (!Number.isInteger(pid) || pid <= 1) continue;
      const validPpid = Number.isInteger(ppid) && ppid > 0 ? ppid : null;
      if (validPpid) parentByPid.set(pid, validPpid);
      const row: RawProcessRow = { pid, ppid: validPpid, comm, args };
      rowsByPid.set(pid, row);
      rawRows.push(row);
      continue;
    }

    // 兼容旧版 3 列：pid comm args
    const threeCol = /^(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!threeCol) continue;
    const pid = Number(threeCol[1]);
    const comm = threeCol[2] ?? "";
    const args = threeCol[3] ?? "";
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const row: RawProcessRow = { pid, ppid: null, comm, args };
    rowsByPid.set(pid, row);
    rawRows.push(row);
  }

  const paseoRootPid = resolvePaseoRootPid(rowsByPid, selfPid, options?.paseoDaemonPid ?? null);
  const results: RunningAgyProcess[] = [];

  for (const row of rawRows) {
    if (row.pid === selfPid) continue;
    const classified = classifyCredentialWriterCommand(row.comm, row.args);
    if (!classified) continue;

    const ownedByPaseo =
      classified.isAcp && isDescendantOf(row.ppid, paseoRootPid, parentByPid);

    results.push({
      pid: row.pid,
      ppid: row.ppid,
      kind: classified.kind,
      isAcp: classified.isAcp,
      ownedByPaseo,
    });
  }

  return results;
}

/** 解析 Windows `Get-CimInstance Win32_Process` JSON 输出中的运行中 `agy.exe` / 凭据写入进程 */
export function parseWindowsAgyProcesses(
  jsonOutput: string,
  options?: { selfPid?: number; paseoDaemonPid?: number | null },
): RunningAgyProcess[] {
  const trimmed = jsonOutput.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const selfPid = options?.selfPid ?? process.pid;
  const parentByPid = new Map<number, number>();
  const rowsByPid = new Map<number, RawProcessRow>();
  const rawRows: RawProcessRow[] = [];

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const entry = row as {
      ProcessId?: unknown;
      ParentProcessId?: unknown;
      Name?: unknown;
      CommandLine?: unknown;
    };
    const pid = Number(entry.ProcessId);
    const ppid = Number(entry.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const validPpid = Number.isInteger(ppid) && ppid > 0 ? ppid : null;
    if (validPpid) parentByPid.set(pid, validPpid);
    const name = typeof entry.Name === "string" ? entry.Name : "agy.exe";
    const cmdLine = typeof entry.CommandLine === "string" ? entry.CommandLine : name;
    const normalized: RawProcessRow = { pid, ppid: validPpid, comm: name, args: cmdLine };
    rowsByPid.set(pid, normalized);
    rawRows.push(normalized);
  }

  const paseoRootPid = resolvePaseoRootPid(rowsByPid, selfPid, options?.paseoDaemonPid ?? null);
  const results: RunningAgyProcess[] = [];

  for (const row of rawRows) {
    if (row.pid === selfPid) continue;
    const classified = classifyCredentialWriterCommand(row.comm, row.args);
    if (!classified) continue;

    results.push({
      pid: row.pid,
      ppid: row.ppid,
      kind: classified.kind,
      isAcp: classified.isAcp,
      ownedByPaseo: classified.isAcp && isDescendantOf(row.ppid, paseoRootPid, parentByPid),
    });
  }
  return results;
}

/**
 * 解析 `ps -axo pid=,comm=,args=` 输出，识别正在运行的 agy 会话/ACP 进程。
 * 排除只读查询（`agy usage` / `--version`）以及隔离登录子进程（`--login`），避免误拦截。
 */
export function parseRunningAgyPids(psOutput: string): number[] {
  return parseRunningAgyProcesses(psOutput).map((item) => item.pid);
}

/**
 * Fail-closed 扫描宿主机运行中的 agy 会话与凭据写入进程。
 * 当进程列表命令本身不可用或超时时返回 `{ ok: false }`，避免在未知状态下硬写凭据导致串号。
 */
export async function scanRunningAgyProcesses(): Promise<ProcessScanResult> {
  const fallbackDaemonPid = process.ppid > 1 ? process.ppid : null;
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='agy.exe' OR Name LIKE 'language_server%' OR CommandLine LIKE '%paseo%'\" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress",
        ],
        { maxBuffer: 2 * 1024 * 1024, timeout: 6_000 },
      );
      return {
        ok: true,
        processes: parseWindowsAgyProcesses(stdout, {
          selfPid: process.pid,
          paseoDaemonPid: fallbackDaemonPid,
        }),
      };
    } catch (error) {
      return {
        ok: false,
        error: `无法检测本机 agy 进程状态：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,comm=,args="], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 5_000,
    });
    return {
      ok: true,
      processes: parseRunningAgyProcesses(stdout, {
        selfPid: process.pid,
        paseoDaemonPid: fallbackDaemonPid,
      }),
    };
  } catch (error) {
    return {
      ok: false,
      error: `无法检测本机 agy 进程状态：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 检查宿主机是否存在运行中的 agy 会话进程（兼容辅助接口） */
export async function findRunningAgyPids(): Promise<number[]> {
  const res = await scanRunningAgyProcesses();
  return res.ok ? res.processes.map((item) => item.pid) : [];
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** 优雅结束指定的空闲 agy acp 进程并等待退出，绝不强杀无响应进程以防损坏凭据 */
export async function terminateProcessesGracefully(
  pids: readonly number[],
  timeoutMs = 3_000,
): Promise<{ exited: boolean; remainingPids: number[] }> {
  const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid))];
  if (uniquePids.length === 0) return { exited: true, remainingPids: [] };

  for (const pid of uniquePids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 进程可能已自行退出
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = uniquePids.filter(isProcessAlive);
    if (alive.length === 0) return { exited: true, remainingPids: [] };
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  const remainingPids = uniquePids.filter(isProcessAlive);
  return { exited: remainingPids.length === 0, remainingPids };
}
