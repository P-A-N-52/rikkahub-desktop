import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fixture from "./fork-upgrade";

const entry = join(import.meta.dir, "fork-upgrade.ts");
const v3 = "00cff1d72436efbe42c98992c403c3ad22e548612d8d1b2e2b6596cbc6702c0a";
const v6Source = "6".repeat(40);
const v6Digest = "6".repeat(64);

function fails(args: string[], message: string) {
  const result = Bun.spawnSync([process.execPath, entry, ...args], { stderr: "pipe", stdout: "pipe" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(message);
  expect(result.stdout.toString()).not.toContain("v6-upgrade-passed");
}

test("requires all candidate pins unless explicitly running only the v3 control", () => {
  fails([], "Expected 'baseline' or 'upgrade'");
  fails(["upgrade", "/not/a/v3.zip"], "upgrade requires v3 ZIP, candidate app, manifest, source SHA and sidecar SHA256");
  fails(["baseline", "/not/a/v3.zip", "/unexpected.app"], "baseline requires only the v3 ZIP");
});

test("rejects non-release bytes before extraction and pins the fork-v3 digest", () => {
  const dir = mkdtempSync(join(tmpdir(), "fork-upgrade-test-"));
  try {
    const archive = join(dir, "Rikkahub_2.0.0-preview-v3_mac_arm64.app.zip");
    writeFileSync(archive, "not the release");
    fails(["baseline", archive], `v3 ZIP SHA256 mismatch: expected ${v3}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rejects wrong source, old version, missing app and unpinned sidecar bytes before launch", () => {
  const dir = mkdtempSync(join(tmpdir(), "fork-upgrade-test-"));
  try {
    const app = join(dir, "Rikkahub.app");
    const manifest = join(dir, "candidate.manifest.json");
    const sidecar = "Contents/MacOS/rikkahub-server";
    const args = ["upgrade", "/not/a/v3.zip", app, manifest, v6Source, v6Digest];
    function record(version: string, sha: string) {
      writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, version, target: "aarch64-apple-darwin",
        source: { sha, dirty: false }, app: { files: [{ path: sidecar, sha256: v6Digest }] } }));
    }
    record("2.0.0-preview-v3", v6Source);
    fails(args, "candidate manifest must describe macOS ARM64 v6");
    record("2.0.0-preview-v6", "3".repeat(40));
    fails(args, "candidate source SHA mismatch");
    record("2.0.0-preview-v6", v6Source);
    fails(args, "candidate app is unavailable");
    mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(app, sidecar), "not the candidate", { mode: 0o700 });
    fails(args, "candidate sidecar SHA256 mismatch");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

if (process.platform === "darwin") {
  test("Seatbelt blocks other data trees and permits only the seeding mock as an outbound target", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fork-upgrade-sandbox-test-")));
    const [data, home, tmp, resources] = ["data", "home", "tmp", "resources"].map((name) => join(root, name));
    for (const dir of [data!, home!, tmp!, resources!]) mkdirSync(dir);
    const canary = join(root, "outside-live-data");
    writeFileSync(canary, "outside cloned data\n");
    const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture only") });
    try {
      expect(typeof fixture.sandboxProfile).toBe("function");
      const run = async (exe: string, args: string[], allowedPort?: number) => {
        const child = Bun.spawn([
          "/usr/bin/sandbox-exec", "-p", fixture.sandboxProfile({ exe, resources: resources!, version: "probe" }, data!, home!, tmp!, mock.port!, allowedPort),
          exe, ...args,
        ], { cwd: data, env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "pipe" });
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        return { code, stderr };
      };
      const inside = join(data!, "allowed");
      writeFileSync(inside, "synthetic live data\n");
      expect(await run("/bin/cat", [inside])).toEqual({ code: 0, stderr: "" });
      expect((await run("/bin/cat", [canary])).code).not.toBe(0);
      const connect = ["-z", "-G", "1", "127.0.0.1", String(mock.port)];
      expect((await run("/usr/bin/nc", connect)).code).not.toBe(0);
      expect(await run("/usr/bin/nc", connect, mock.port!)).toMatchObject({ code: 0 });
    } finally {
      await mock.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
