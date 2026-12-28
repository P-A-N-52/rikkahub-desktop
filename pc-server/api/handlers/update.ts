// Application updates: platform-specific installers share verified atomic downloads.
import { serverWork } from "../../foundation/lifecycle";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { updatesCacheDir } from "../../foundation/paths";
import { PACKAGE_MANAGED, RUNNING_IN_CONTAINER, RUNTIME_PLATFORM } from "../../foundation/platform";
import {
  APP_VERSION, RELEASE_REPOSITORY, discoverRelease, downloadInstaller, isNewerRelease,
  normalizeReleaseVersion, probeCompletedInstaller, readSkippedVersion, validateUpdateDownload,
  writeSkippedVersion, type UpdateDownload, type UpdateTarget,
} from "../../updates/index";
import { error, json, readJson, sseHeaders } from "../request";

const updateTarget: UpdateTarget = {
  platform: RUNTIME_PLATFORM,
  architecture: process.arch,
  containerized: RUNNING_IN_CONTAINER,
  packageManaged: PACKAGE_MANAGED,
};

/**
 * 从 Linux tar.gz 解压目录中定位服务端主二进制。
 * 优先匹配新版原生桌面双形态目录 `rikkahub-app/rikkahub-server`，并向下兼容历史版本 `rikkahub-pc/rikkahub-pc`。
 */
export function resolveExtractedLinuxServerBinary(extractDir: string): string | null {
  const candidates = [
    join(extractDir, "rikkahub-app", "rikkahub-server"),
    join(extractDir, "rikkahub-pc", "rikkahub-pc"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile() && statSync(candidate).size > 0) {
      return candidate;
    }
  }
  return null;
}

export type LinuxInPlaceUpdateResult =
  | {
      ok: true;
      exePath: string;
      backupPath: string | null;
      shellUpdated: boolean;
      needRestart: true;
    }
  | {
      ok: false;
      status: number;
      message: string;
    };

/**
 * 执行 Linux 原地热替换：
 *   1. staging + rename 原子替换随包资源目录（web-ui / icons / fonts）
 *   2. 同目录 staging (.new) + chmod 0755 + rename 覆盖当前运行中的服务端二进制（规避跨分区 EXDEV 与直接写 ETXTBSY）
 *   3. 同步原子替换同目录下的原生 Tauri 桌面壳 `rikkahub` 与桌面启动器脚本 `install-desktop.sh`
 *   4. 更新成功后尽力清理 updatesDir 下的 `extracted-*` 临时解压副本
 */
export function applyLinuxInPlaceUpdate(params: {
  currentExe: string;
  srcExe: string;
  updatesDir: string;
}): LinuxInPlaceUpdateResult {
  const srcExe = String(params.srcExe ?? "").trim();
  if (!srcExe) return { ok: false, status: 400, message: "缺少更新文件路径" };

  const resolvedSrcExe = resolve(srcExe);
  if (!existsSync(resolvedSrcExe)) return { ok: false, status: 404, message: "更新文件不存在" };
  if (!statSync(resolvedSrcExe).isFile() || statSync(resolvedSrcExe).size === 0) {
    return { ok: false, status: 400, message: "更新文件为空" };
  }

  // Security: srcExe 必须在受信任的 updatesDir 目录树内(download 解压到这里)。
  const updatesDir = resolve(params.updatesDir);
  const rel = relative(updatesDir, resolvedSrcExe);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, status: 400, message: "更新文件路径不在受信任目录内" };
  }

  const currentExe = resolve(params.currentExe);
  const currentAppDir = dirname(currentExe);
  if (!existsSync(currentExe)) {
    return { ok: false, status: 500, message: `当前可执行文件路径无效：${currentExe}` };
  }

  const newAppDir = dirname(resolvedSrcExe);

  // ── 1. 替换随包资源目录 (web-ui / icons / fonts) ────────────────────
  // 拷到 .<name>.new 再原子 rename 覆盖。web-ui 交换失败要中止更新(二进制换了前端没换,
  // 重启后前后端版本错位);icons/fonts 失败只降级显示,不阻塞。
  const swapAppResourceDir = (name: string): "ok" | "copy_failed" | "swap_failed" => {
    const currentDir = join(currentAppDir, name);
    const newDir = join(newAppDir, name);
    if (!existsSync(newDir)) return "ok";
    const staging = join(currentAppDir, `.${name}.new`);
    const bak = join(currentAppDir, `.${name}.bak`);
    try {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      cpSync(newDir, staging, { recursive: true });
      if (existsSync(currentDir)) {
        if (existsSync(bak)) rmSync(bak, { recursive: true, force: true });
        try {
          renameSync(currentDir, bak);
        } catch {
          /* 首次安装或并发清理下旧目录不存在时继续 */
        }
        try {
          renameSync(staging, currentDir);
          try {
            rmSync(bak, { recursive: true, force: true });
          } catch {
            /* 清理备份失败不阻塞主流程 */
          }
        } catch (swapErr) {
          console.warn(`[update/apply] ${name} swap failed, rolling back:`, swapErr);
          try {
            if (existsSync(bak)) renameSync(bak, currentDir);
          } catch {
            /* 尽力回滚 */
          }
          return "swap_failed";
        }
      } else {
        renameSync(staging, currentDir);
      }
      return "ok";
    } catch (err) {
      try {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      } catch {
        /* 尽力清理半截 staging */
      }
      console.warn(`[update/apply] ${name} update skipped:`, err);
      return "copy_failed";
    }
  };

  if (swapAppResourceDir("web-ui") === "swap_failed") {
    return { ok: false, status: 500, message: "替换前端资源失败，更新未完成" };
  }
  swapAppResourceDir("icons");
  swapAppResourceDir("fonts");

  // ── 2. 备份 + 原子替换当前服务端主二进制 ─────────────────────────────
  const backupPath = `${currentExe}.bak`;
  try {
    if (existsSync(backupPath)) unlinkSync(backupPath);
    copyFileSync(currentExe, backupPath);
  } catch (backupErr) {
    console.warn("[update/apply] binary backup skipped:", backupErr);
  }
  const stagingExe = `${currentExe}.new`;
  try {
    copyFileSync(resolvedSrcExe, stagingExe);
    try {
      chmodSync(stagingExe, 0o755);
    } catch {
      /* 非 POSIX 文件系统下忽略 chmod 失败 */
    }
    renameSync(stagingExe, currentExe);
  } catch (swapErr) {
    try {
      if (existsSync(stagingExe)) unlinkSync(stagingExe);
    } catch {
      /* 尽力清理失败的临时文件 */
    }
    console.warn("[update/apply] binary swap failed:", swapErr);
    return {
      ok: false,
      status: 500,
      message: `替换二进制失败：${swapErr instanceof Error ? swapErr.message : String(swapErr)}`,
    };
  }

  // ── 3. 同步替换同目录伴随可执行文件（Tauri 桌面壳 rikkahub 与桌面启动器脚本） ──
  const swapCompanionExecutable = (fileName: string): boolean => {
    const srcFile = join(newAppDir, fileName);
    if (!existsSync(srcFile) || !statSync(srcFile).isFile() || statSync(srcFile).size === 0) {
      return false;
    }
    const destFile = join(currentAppDir, fileName);
    if (resolve(destFile) === currentExe) return false;
    const stagingFile = join(currentAppDir, `.${fileName}.new`);
    try {
      copyFileSync(srcFile, stagingFile);
      try {
        chmodSync(stagingFile, 0o755);
      } catch {
        /* 非 POSIX 文件系统下忽略 chmod 失败 */
      }
      renameSync(stagingFile, destFile);
      return true;
    } catch (companionErr) {
      try {
        if (existsSync(stagingFile)) unlinkSync(stagingFile);
      } catch {
        /* 尽力清理伴随临时文件 */
      }
      console.warn(`[update/apply] companion ${fileName} swap skipped:`, companionErr);
      return false;
    }
  };

  const shellUpdated = swapCompanionExecutable("rikkahub");
  swapCompanionExecutable("install-desktop.sh");

  // ── 4. 清理 updatesDir/extracted-* 临时解压目录（避免每次更新残留 ~150MB 解压副本） ──
  const extractCandidate = dirname(newAppDir);
  const extractRel = relative(updatesDir, extractCandidate);
  if (/^extracted-[^/\\]+$/.test(extractRel)) {
    try {
      rmSync(extractCandidate, { recursive: true, force: true });
    } catch {
      /* 尽力清理解压临时目录 */
    }
  }

  return {
    ok: true,
    exePath: currentExe,
    backupPath: existsSync(backupPath) ? backupPath : null,
    shellUpdated,
    needRestart: true,
  };
}

export async function handleUpdateRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  if (path === "update/check" && request.method === "GET") {
    try {
      const metadata = await discoverRelease(RELEASE_REPOSITORY, updateTarget, APP_VERSION);
      const isNewer = isNewerRelease(metadata.latest, APP_VERSION);
      const isSkipped = isNewer && metadata.latest === readSkippedVersion();
      const download: UpdateDownload = {
        releaseRepo: RELEASE_REPOSITORY, version: metadata.latest, target: updateTarget,
        fileName: metadata.fileName, url: metadata.downloadUrl, expectedSize: metadata.size, sha256: metadata.sha256,
      };
      const cachedInstallerPath = isNewer && !isSkipped && !RUNNING_IN_CONTAINER && !PACKAGE_MANAGED && RUNTIME_PLATFORM !== "linux"
        ? await probeCompletedInstaller(updatesCacheDir, download) : null;
      return json({
        ...metadata, current: APP_VERSION, isNewer, isSkipped, platform: RUNTIME_PLATFORM,
        architecture: process.arch, releaseRepo: RELEASE_REPOSITORY, containerized: RUNNING_IN_CONTAINER,
        packageManaged: PACKAGE_MANAGED, cachedInstallerPath,
      });
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "检查更新失败", 502);
    }
  }
  if (path === "update/download" && request.method === "POST") {
    let download: UpdateDownload;
    try {
      const body = await readJson<{ url?: string; fileName?: string; version?: string; size?: number; sha256?: string }>(request);
      download = {
        releaseRepo: RELEASE_REPOSITORY, target: updateTarget,
        url: String(body.url ?? "").trim(), fileName: String(body.fileName ?? ""),
        version: normalizeReleaseVersion(String(body.version ?? "")), expectedSize: body.size ?? 0,
        sha256: body.sha256,
      };
      validateUpdateDownload(download);
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "Invalid download request", 400);
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, request.signal, serverWork.signal]);
    const stream = new ReadableStream({
      start: (controller) => serverWork.run(async () => {
        const encoder = new TextEncoder();
        const send = (event: Record<string, unknown>) => {
          if (signal.aborted) return;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };
        try {
          const result = await downloadInstaller(updatesCacheDir, download, {
            signal, onProgress: (progress) => send({ type: "progress", ...progress }),
          });
          signal.throwIfAborted();
          if (RUNTIME_PLATFORM !== "linux") {
            // Windows opens NSIS; macOS opens this DMG and explains the manual replacement.
            send({ type: "done", ...result });
            return;
          }
          // Existing Linux package layout and apply route remain unchanged.
          const extractBase = download.fileName.replace(/\.tar\.gz$/i, "") || "rikkahub-pc";
          const extractDir = join(updatesCacheDir, `extracted-${extractBase}`);
          rmSync(extractDir, { recursive: true, force: true });
          mkdirSync(extractDir, { recursive: true });
          const tar = Bun.spawnSync(["tar", "xzf", result.path, "-C", extractDir]);
          if (tar.exitCode !== 0) throw new Error(`解压更新包失败：${tar.stderr?.toString().trim() || `tar exited ${tar.exitCode}`}`);
          // 解压后约定结构:优先 extractDir/rikkahub-app/rikkahub-server (新版桌面+无头双形态),
          // 兼容旧版 extractDir/rikkahub-pc/rikkahub-pc。
          const innerExe = resolveExtractedLinuxServerBinary(extractDir);
          if (!innerExe) throw new Error("解压后未找到可执行文件（更新包结构异常）");
          try { chmodSync(innerExe, 0o755); } catch { /* best-effort */ }
          send({ type: "done", path: innerExe, size: result.size });
        } catch (cause) {
          if (!signal.aborted) send({ type: "error", message: cause instanceof Error ? cause.message : String(cause) });
        } finally {
          try { controller.close(); } catch { /* canceled response */ }
        }
      }),
      cancel() { abort.abort(); },
    });
    return new Response(stream, { headers: sseHeaders({ "Cache-Control": "no-store" }) });
  }
  // Linux only: 把刚下载并解压的新版本(二进制 + 前端资源)原地替换到当前应用目录。
  // download 已把 tar.gz 解压到 <tmp>/rikkahub-updates/extracted-*/rikkahub-pc/,其中含新
  // 二进制和 web-ui。这里:
  //   1. 用 staging + rename 原子替换 web-ui 目录(routeStatic 每次请求重读,换完立即生效)
  //   2. rename 新二进制覆盖正在运行的二进制(Linux 允许,旧进程继续用旧 inode 直到退出)
  // 替换成功后前端提示用户重启;systemd 配 Restart=always 的会自动拉起新版本。
  //
  // Windows 走 Tauri NSIS 安装器,macOS 暂不支持原地更新 —— 都在此拒绝。Docker 也不行
  // (容器重建即丢失替换),应 docker pull。
  if (path === "update/apply" && request.method === "POST") {
    if (RUNTIME_PLATFORM !== "linux") return error("仅 Linux 支持原地更新", 400);
    if (RUNNING_IN_CONTAINER) return error("容器化部署无法原地更新，请通过 docker pull 升级镜像", 400);
    if (PACKAGE_MANAGED) return error("当前通过系统包管理器安装，请通过系统包管理器升级", 400);
    try {
      const body = await readJson<{ path?: string }>(request);
      const result = applyLinuxInPlaceUpdate({
        currentExe: process.execPath,
        srcExe: String(body.path ?? ""),
        updatesDir: updatesCacheDir,
      });
      if (!result.ok) {
        return error(result.message, result.status);
      }
      return json({
        status: "ok",
        exePath: result.exePath,
        backupPath: result.backupPath,
        shellUpdated: result.shellUpdated,
        needRestart: result.needRestart,
      });
    } catch (err) {
      return error(`应用更新失败：${err instanceof Error ? err.message : String(err)}`, 500);
    }
  }
  if (path === "update/skip" && request.method === "POST") {
    const body = await readJson<{ version?: string }>(request);
    let version: string;
    try { version = normalizeReleaseVersion(String(body.version ?? "")); } catch { return error("Invalid release version", 400); }
    writeSkippedVersion(version);
    return json({ status: "ok", skipped: version });
  }
  return null;
}
