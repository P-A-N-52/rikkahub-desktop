// engines/plugin-installer.ts — 引擎插件的安装与卸载(P5.8,方案 §5.9;原型 X3)
//
// 用应用自带的运行时装包:子进程跑本程序自己(process.execPath),环境里带 BUN_BE_BUN=1 让编译出的 exe 以 bun
// 身份执行 `bun add / remove`(开发时 execPath 就是 bun,这个变量无影响)。用户机器上不需要 npm,git 来源也不需要
// git(bun 直接取仓库压缩包)。BUN_BE_BUN 只进子进程的环境,不写本进程的 process.env——别处以 execPath 起的子进程
// (文件提取等)会继承它而变成 bun。
// 没复用 pi 的包管理实现:它按命令的文件名认包管理器(本程序的 exe 名认不出是 bun,会拿到 npm 的参数),
// 子进程环境也只能取全局 process.env。安装目录的布局与它相同(<引擎数据目录>/npm 下一个私有 package.json)。
// 代理:子进程按应用当前生效的代理设 HTTPS_PROXY / HTTP_PROXY(bun 只认环境变量)。
// 下载缓存:子进程的 BUN_INSTALL_CACHE_DIR 指到数据目录里(engines/plugins 的 enginePluginCacheDir),不用 bun 在用户主目录下的
// 默认缓存——那里删数据目录、卸载应用都清不掉,又是本机所有 bun 共用的,应用不能替用户删。
// 同一引擎的安装与卸载串行(同一个 package.json 与 node_modules)。装失败时 bun 可能已把依赖和包目录写入安装根,
// 所以失败回滚清单与锁文件,并且只移除本次可确认归属且安装前目标路径不存在的直接包入口。

import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CodedError } from "../foundation/errors";
import { serverWork } from "../foundation/lifecycle";
import { assertProcessSpawningAllowed, trackOwnedBunProcess } from "../foundation/owned-processes";
import { reportError } from "../observability/app-errors";
import { type BunInstallProgress, createBunProgressReader } from "./bun-install-progress";
import { enginePluginCacheDir, enginePluginInstallRoot } from "./plugins";

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_TAIL_CHARS = 2000;

export interface PluginInstallOptions {
  /** 应用当前生效的代理地址;不给 = 子进程沿用本进程的环境。 */
  proxyUrl?: string;
}

const queues = new Map<string, Promise<unknown>>();
let shutdownRollbackFailure: AggregateError | undefined;

export function assertPluginRollbackSucceeded(): void {
  if (shutdownRollbackFailure) throw shutdownRollbackFailure;
}

function assertInstallRunning(): void {
  serverWork.signal.throwIfAborted();
  assertProcessSpawningAllowed();
}

function serialized<T>(engine: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(engine) ?? Promise.resolve();
  const next = previous.then(() => {
    assertInstallRunning();
    return task();
  });
  // 队尾只用来排队,失败由调用方处理。
  queues.set(engine, next.catch(() => undefined));
  return next;
}

function ensureInstallRoot(root: string): void {
  mkdirSync(root, { recursive: true });
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) writeFileSync(manifest, JSON.stringify({ name: "rikkahub-engine-plugins", private: true }, null, 2), "utf8");
  const ignore = join(root, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n!.gitignore\n", "utf8");
}

const MANIFEST_FILES = ["package.json", "bun.lock"];

function snapshotManifests(root: string): Map<string, string | null> {
  return new Map(MANIFEST_FILES.map((name) => {
    const file = join(root, name);
    return [file, existsSync(file) ? readFileSync(file, "utf8") : null];
  }));
}

function restoreManifests(snapshot: Map<string, string | null>): void {
  for (const [file, content] of snapshot) {
    if (content === null) rmSync(file, { force: true });
    else writeFileSync(file, content, "utf8");
  }
}

async function withManifestRollback<T>(root: string, change: () => Promise<T>, rollbackPackage?: () => void): Promise<T> {
  const snapshot = snapshotManifests(root);
  try {
    return await change();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try { rollbackPackage?.(); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    try { restoreManifests(snapshot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    if (rollbackErrors.length > 0) {
      const failure = new AggregateError([error, ...rollbackErrors], "Could not restore plugin package files");
      if (serverWork.stopping) shutdownRollbackFailure = failure;
      throw failure;
    }
    throw error;
  }
}

function dependenciesOf(root: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    return parsed.dependencies ?? {};
  } catch {
    return {}; // 清单还没建或被手动改坏:当作没有依赖,bun 会按需重写
  }
}

type PackageEntry = { path: string; exists: boolean };

function lstatIfPresent(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function ownedPackageEntry(root: string, name: string): PackageEntry | null {
  const parts = name.split("/");
  const validName = (parts.length === 1 && !parts[0]!.startsWith("@"))
    || (parts.length === 2 && parts[0]!.startsWith("@") && parts[0]!.length > 1 && !parts[1]!.startsWith("@"));
  if (!validName || parts.some((part) => !part || part === "." || part === ".." || /[<>:"|?*\\\\\u0000-\u001f]/.test(part))) return null;

  const modules = resolve(root, "node_modules");
  const path = resolve(modules, ...parts);
  const withinModules = relative(modules, path);
  if (!withinModules || withinModules === ".." || withinModules.startsWith(`..${sep}`) || isAbsolute(withinModules)) return null;
  const parents = [modules, ...(parts.length === 2 ? [join(modules, parts[0]!)] : [])];
  for (const parent of parents) {
    const entry = lstatIfPresent(parent);
    if (!entry) return { path, exists: false };
    if (entry.isSymbolicLink() || !entry.isDirectory()) return null;
  }
  return { path, exists: lstatIfPresent(path) !== null };
}

function rollbackNewPackage(root: string, before: Record<string, string>, preferredName: string | null, beforeEntry: PackageEntry | null): void {
  const after = dependenciesOf(root);
  const additions = Object.keys(after).filter((name) => !Object.hasOwn(before, name));
  const name = preferredName && (!Object.hasOwn(before, preferredName) || beforeEntry?.exists === false)
    ? preferredName
    : additions.length === 1 ? additions[0]! : undefined;
  if (!name) {
    if (serverWork.stopping && (!preferredName || additions.length > 1)) {
      throw new Error("Could not safely identify the newly added plugin package");
    }
    return;
  }

  const currentEntry = ownedPackageEntry(root, name);
  if (!currentEntry) throw new Error(`Refusing unsafe plugin package rollback: ${name}`);
  if (!currentEntry.exists) return;
  const wasPresent = name === preferredName ? beforeEntry : null;
  if (wasPresent?.exists) return;
  if (!wasPresent) throw new Error(`Could not establish plugin package ownership before rollback: ${name}`);
  rmSync(currentEntry.path, { recursive: true, force: false });
  if (lstatIfPresent(currentEntry.path)) throw new Error(`Plugin package rollback left files behind: ${name}`);
}

export function isEnginePluginPackageInstalled(engine: string, name: string): boolean {
  const root = enginePluginInstallRoot(engine);
  return Object.hasOwn(dependenciesOf(root), name) && ownedPackageEntry(root, name)?.exists === true;
}

export function installedPackageVersion(engine: string, name: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(enginePluginInstallRoot(engine), "node_modules", ...name.split("/"), "package.json"), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null; // 包不在或清单坏了:版本未知
  }
}

/** npm 包规格里的包名(@scope/name@1.2.3 → @scope/name);认不出时为 null。 */
export function npmSpecName(spec: string): string | null {
  const match = /^(@[^/@\s]+\/[^/@\s]+|[^/@\s:]+)(?:@.*)?$/.exec(spec.trim());
  return match ? match[1]! : null;
}

/** git 来源的规范写法:裸 https 仓库地址补 git+(否则 bun 当压缩包地址下载)。 */
export function normalizeGitSpec(spec: string): string {
  const trimmed = spec.trim();
  return /^https?:\/\//.test(trimmed) && !/\.(tgz|tar\.gz)$/i.test(trimmed) ? `git+${trimmed}` : trimmed;
}

async function runBun(args: string[], root: string, options: PluginInstallOptions, onProgress?: (progress: BunInstallProgress) => void): Promise<void> {
  assertInstallRunning();
  const env: Record<string, string | undefined> = { ...process.env, BUN_BE_BUN: "1", BUN_INSTALL_CACHE_DIR: enginePluginCacheDir() };
  if (options.proxyUrl) {
    env.HTTPS_PROXY = options.proxyUrl;
    env.HTTP_PROXY = options.proxyUrl;
  }
  const command = [process.execPath, ...args, "--cwd", root];
  if (onProgress) {
    try {
      return await runBunInTerminal(command, root, env, onProgress);
    } catch (err) {
      if (!(err instanceof TerminalUnavailable)) throw err;
      reportError("internal", "info", "插件安装拿不到进度(伪终端不可用),改为不带进度安装", err.cause);
    }
  }
  assertInstallRunning();
  const proc = Bun.spawn(command, {
    cwd: root,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    timeout: INSTALL_TIMEOUT_MS,
  });
  trackOwnedBunProcess(proc);
  const [exit, stderr, stdout] = await Promise.allSettled([proc.exited, new Response(proc.stderr).text(), new Response(proc.stdout).text()]);
  // 即使包管理器收到 TERM 后返回 0，也不能把中止的安装当成成功。
  serverWork.signal.throwIfAborted();
  if (exit.status === "rejected") throw exit.reason;
  if (exit.value !== 0) {
    const output = [stderr, stdout].flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    failed(proc, output.join("\n").trim().slice(-OUTPUT_TAIL_CHARS));
  }
  if (stderr.status === "rejected") throw stderr.reason;
  if (stdout.status === "rejected") throw stdout.reason;
}

class TerminalUnavailable extends Error {}

/** bun 只在终端里画进度条,所以要进度时经伪终端跑;输出(含报错)都从终端读。 */
async function runBunInTerminal(
  command: string[],
  root: string,
  env: Record<string, string | undefined>,
  onProgress: (progress: BunInstallProgress) => void,
): Promise<void> {
  // CI 环境变量会让 bun 关掉进度条;NO_COLOR 下它不画下载段的计数。
  const terminalEnv: Record<string, string | undefined> = { ...env, BUN_INSTALL_PROGRESS: "1" };
  delete terminalEnv.NO_COLOR;
  const reader = createBunProgressReader(onProgress);
  const decoder = new TextDecoder();
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn(command, {
      cwd: root,
      env: terminalEnv,
      windowsHide: true,
      timeout: INSTALL_TIMEOUT_MS,
      // 列数要放得下最长的包名,否则一帧折成两行就认不出计数。
      terminal: { cols: 512, rows: 24, data: (_terminal, data) => reader.push(decoder.decode(data, { stream: true })) },
    });
  } catch (err) {
    throw new TerminalUnavailable("terminal spawn failed", { cause: err });
  }
  trackOwnedBunProcess(proc);
  let code: number;
  try { code = await proc.exited; }
  finally { proc.terminal?.close(); }
  reader.push(`${decoder.decode()}\n`);
  serverWork.signal.throwIfAborted();
  if (code === 0) return;
  failed(proc, reader.outputTail(OUTPUT_TAIL_CHARS));
}

function failed(proc: Bun.Subprocess, output: string): never {
  if (proc.signalCode) throw new CodedError(`安装超时或被中止(${proc.signalCode}):${output}`, "plugin_install_failed");
  throw new CodedError(`包管理器退出码 ${proc.exitCode}:${output}`, "plugin_install_failed");
}

/** 装一个 npm / git 来源的包,返回装上的包名与版本。knownName = 重装已有记录时的包名(依赖表没有变化时据此认领);
 *  registry = 从非默认 registry 的市场源装时的地址(只影响这次安装,不写进安装根的配置);
 *  onProgress = 要安装进度时给(经伪终端跑包管理器)。 */
export function installEnginePluginPackage(
  engine: string,
  spec: string,
  options: PluginInstallOptions & { knownName?: string; registry?: string; onProgress?: (progress: BunInstallProgress) => void } = {},
): Promise<{ name: string; version: string | null }> {
  return serialized(engine, async () => {
    const root = enginePluginInstallRoot(engine);
    ensureInstallRoot(root);
    const before = dependenciesOf(root);
    const preferredName = options.knownName ?? npmSpecName(spec);
    const packageEntryBefore = preferredName ? ownedPackageEntry(root, preferredName) : null;
    return withManifestRollback(root, async () => {
      await runBun(["add", spec, "--omit=peer", ...(options.registry ? [`--registry=${options.registry}`] : [])], root, options, options.onProgress);
      const after = dependenciesOf(root);
      const changed = Object.keys(after).filter((name) => before[name] !== after[name]);
      const name = changed.length === 1 ? changed[0]! : (options.knownName ?? npmSpecName(spec));
      if (!name || !(name in after)) throw new CodedError(`装好了但认不出装上的是哪个包(${spec})`, "plugin_install_failed");
      return { name, version: installedPackageVersion(engine, name) };
    }, () => rollbackNewPackage(root, before, preferredName, packageEntryBefore));
  });
}

/** 卸掉一个已装的包;包已经不在时无事。 */
export function uninstallEnginePluginPackage(engine: string, name: string, options: PluginInstallOptions = {}): Promise<void> {
  return serialized(engine, async () => {
    const root = enginePluginInstallRoot(engine);
    if (!(name in dependenciesOf(root))) return;
    await withManifestRollback(root, () => runBun(["remove", name], root, options));
  });
}
