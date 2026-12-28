import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repositoryDir = resolve(import.meta.dir, "../..");
const outputDir = join(repositoryDir, "dist/desktop/icon");
const appIconOutDir = join(outputDir, "app");
const trayIconOutDir = join(outputDir, "tray");
mkdirSync(appIconOutDir, { recursive: true });
mkdirSync(trayIconOutDir, { recursive: true });

function renderTauriIcon(sourceSvg: string, targetDir: string) {
  const child = Bun.spawnSync([process.execPath, "run", "tauri", "icon", sourceSvg, "--output", targetDir], {
    cwd: join(repositoryDir, "web-ui"),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (child.exitCode !== 0) {
    throw new Error(`Tauri icon generation failed for ${sourceSvg} with exit code ${child.exitCode}`);
  }
}

// 1. macOS App icon (.icns): inset the N2 512px squircle to match Apple's 824/1024 HIG icon grid.
const appInner = readFileSync(join(repositoryDir, "web-ui/src-tauri/icons/app-icon.svg"), "utf8")
  .replace("<svg ", '<svg x="52" y="52" width="920" height="920" ');
const appSource = join(outputDir, "icon-macos.svg");
writeFileSync(
  appSource,
  `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${appInner}</svg>\n`,
);
renderTauriIcon(appSource, appIconOutDir);
const icnsTarget = join(repositoryDir, "web-ui/src-tauri/icons/icon.icns");
copyFileSync(join(appIconOutDir, "icon.icns"), icnsTarget);
console.log(`macOS app icon: ${icnsTarget}`);

// 2. macOS menu bar template icon (tray-template.png): pure monochrome N2 silhouette on transparent canvas.
const markInner = readFileSync(join(repositoryDir, "icons/rikkahub.svg"), "utf8")
  .replace("<svg ", '<svg x="48" y="48" width="416" height="416" color="#000" ');
const traySource = join(outputDir, "tray-template.svg");
writeFileSync(
  traySource,
  `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">${markInner}</svg>\n`,
);
renderTauriIcon(traySource, trayIconOutDir);
const trayTarget = join(repositoryDir, "web-ui/src-tauri/icons/tray-template.png");
copyFileSync(join(trayIconOutDir, "128x128.png"), trayTarget);
console.log(`macOS tray template icon: ${trayTarget}`);
