// Update versions, release discovery and completed installer cache.
import { readFileSync, writeFileSync } from "node:fs";
import { skipVersionPath } from "../foundation/paths";

export * from "./releases";
export * from "./download";

export function readSkippedVersion(): string {
  try { return readFileSync(skipVersionPath, "utf-8").trim(); } catch { return ""; }
}
export function writeSkippedVersion(version: string) {
  try { writeFileSync(skipVersionPath, version.trim()); } catch { /* best-effort */ }
}

// 版本号唯一修改入口：`bun run version:bump <x.y.z>`（scripts/bump-version.ts），
// 一次同步本处 + tauri.conf.json + Cargo.toml 三处；请勿手改单处（CI 的
// check-version-sync.ts 会红灯）。更新检查用本值对比 GitHub release tag，
// 关于页也原样展示。
export const APP_VERSION = "2.0.0-preview-v6";
