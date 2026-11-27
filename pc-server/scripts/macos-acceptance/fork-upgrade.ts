import { deepStrictEqual, ok } from "node:assert/strict";
import {
  appendFileSync, chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { commandOutput, inventory, sha256 } from "../build-provenance";

const V3 = { version: "2.0.0-preview-v3", source: "e0be8e99548733e82059396ff258805607eed84c",
  zipSha256: "00cff1d72436efbe42c98992c403c3ad22e548612d8d1b2e2b6596cbc6702c0a" };
const V6 = "2.0.0-preview-v6";
const SIDECAR = "Contents/MacOS/rikkahub-server";
const SANDBOX = "/usr/bin/sandbox-exec";
const USAGE = `bun --no-env-file run ${import.meta.path} baseline /absolute/v3.app.zip
bun --no-env-file run ${import.meta.path} upgrade /absolute/v3.app.zip /absolute/candidate.app /absolute/candidate.manifest.json SOURCE_SHA SIDECAR_SHA256`;

function inputPath(path: string, kind: "file" | "directory", label: string): string {
  ok(isAbsolute(path), `${label} must be an absolute path`);
  try {
    const full = realpathSync(path);
    const info = lstatSync(full);
    if (kind === "file" ? info.isFile() : info.isDirectory()) return full;
  } catch { /* fail closed below */ }
  throw new Error(`${label} is unavailable`);
}

type CandidateManifest = {
  schemaVersion?: number; version?: string; target?: string;
  source?: { sha?: string; dirty?: boolean };
  app?: { files?: { path: string; sha256?: string }[] };
};

function candidateInput(appPath: string, manifestPath: string, source: string, sidecarSha256: string) {
  ok(/^[a-f0-9]{40}$/.test(source) && /^[a-f0-9]{64}$/.test(sidecarSha256), "candidate needs a full source SHA and sidecar SHA256");
  const manifest = JSON.parse(readFileSync(inputPath(manifestPath, "file", "candidate manifest"), "utf8")) as CandidateManifest;
  ok(manifest.schemaVersion === 1 && manifest.version === V6 && manifest.target === "aarch64-apple-darwin",
    "candidate manifest must describe macOS ARM64 v6");
  ok(manifest.source?.sha === source && manifest.source.dirty === false, "candidate source SHA mismatch or dirty build");
  ok(manifest.app?.files?.find((file) => file.path === SIDECAR)?.sha256 === sidecarSha256, "candidate manifest sidecar digest mismatch");
  const app = inputPath(appPath, "directory", "candidate app");
  ok(app.endsWith(".app"), "candidate must be a packaged .app directory");
  const sidecar = inputPath(join(app, SIDECAR), "file", "candidate sidecar");
  ok(sidecar === join(app, SIDECAR), "candidate sidecar may not be a bundle link");
  const bytes = readFileSync(sidecar);
  ok(sha256(bytes) === sidecarSha256, "candidate sidecar SHA256 mismatch");
  return { app, bytes, source, sidecarSha256, manifestPath };
}

function resources(app: string) {
  const dir = inputPath(join(app, "Contents/Resources"), "directory", "app resources");
  ok(dir === join(app, "Contents/Resources"), "app resources may not be a bundle link");
  return dir;
}

type Backend = { exe: string; resources: string; version: string };

// Seatbelt permits only this listener and (on v3 seed) the exact fixture mock port.
// No real HOME, invoking environment, other synthetic copies, or app shell is available.
export function sandboxProfile(backend: Backend, data: string, home: string, tmp: string, port: number, mockPort?: number) {
  const literal = (path: string) => `(literal ${JSON.stringify(path)})`;
  const subpath = (path: string) => `(subpath ${JSON.stringify(path)})`;
  return `(version 1)
    (deny default)
    (allow sysctl-read)
    (allow process-exec ${literal(backend.exe)})
    (allow file-map-executable ${literal(backend.exe)} (subpath "/usr/lib") (subpath "/System/Library"))
    (allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/usr/share/icu") (subpath "/System/Library")
      (literal "/dev/null") (literal "/dev/urandom") ${literal(backend.exe)} ${subpath(backend.resources)}
      ${subpath(data)} ${subpath(home)} ${subpath(tmp)})
    (allow file-write* ${subpath(data)} ${subpath(home)} ${subpath(tmp)})
    (allow network-bind (local ip "localhost:${port}"))
    (allow network-inbound (local ip "localhost:${port}"))
    ${mockPort ? `(allow network-outbound (remote ip "localhost:${mockPort}"))` : ""}`;
}

async function until(label: string, timeout: number, ready: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + timeout;
  do {
    if (await ready()) return;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`${label} timed out`);
}

function localFetch(port: number, path: string, init?: RequestInit) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    ...init, redirect: "error", proxy: "", signal: AbortSignal.timeout(2_000),
  });
}

function api(port: number) {
  const request = async (path: string, init?: RequestInit) => {
    const response = await localFetch(port, `/api/${path}`, init);
    ok(response.ok, `${init?.method ?? "GET"} /api/${path}: HTTP ${response.status}`);
    return response;
  };
  return {
    request,
    async json<T>(path: string, body?: object): Promise<T> {
      return await (await request(path, body === undefined ? undefined : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      })).json() as T;
    },
  };
}
type Api = ReturnType<typeof api>;

async function withBackend<T>(root: string, backend: Backend, data: string, phase: string, protectedFiles: readonly ProtectedFile[],
  action: (client: Api) => Promise<T>, mockPort?: number) {
  const home = join(root, `home-${backend.version}`);
  const tmp = join(root, `tmp-${backend.version}`);
  for (const path of [home, tmp]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 503 }) });
  const port = reservation.port!;
  await reservation.stop(true);
  ok(port >= 49152 && port !== mockPort, "expected a dedicated ephemeral port");
  const log = join(root, `${phase}.log`);
  const fd = openSync(log, "wx", 0o600);
  const child = (() => {
    try {
      return Bun.spawn([SANDBOX, "-p", sandboxProfile(backend, data, home, tmp, port, mockPort), backend.exe,
        "--port", String(port), "--strict-port", "--host", "127.0.0.1", "--no-open"], {
        cwd: data, stdin: "ignore", stdout: fd, stderr: fd,
        env: { HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
          PATH: "/usr/bin:/bin", RIKKAHUB_PC_DATA_DIR: data, RIKKAHUB_RESOURCE_DIR: backend.resources,
          RIKKAHUB_ANALYTICS: "0", RIKKAHUB_PARENT_PID: String(process.pid), RIKKAHUB_HOST: "127.0.0.1" },
      });
    } finally { closeSync(fd); }
  })();
  const lock = join(data, "pc-server.lock");
  try {
    await until("owned sidecar readiness", 20_000, async () => {
      ok(child.exitCode === null && child.signalCode === null, `sidecar exited before readiness (${child.exitCode ?? child.signalCode})`);
      const output = readFileSync(log, "utf8");
      const marker = output.match(/^RIKKAHUB_PORT:(\d+)$/m);
      if (!marker) return false;
      ok(Number(marker[1]) === port && output.includes(`Data directory: ${data}\n`) &&
        JSON.parse(readFileSync(lock, "utf8")).pid === child.pid, "sidecar did not own the dedicated port and data directory");
      const status = await api(port).json<{ ready?: boolean; failed?: boolean; error?: string }>("startup/status");
      ok(status.failed === false, `startup failed: ${status.error?.slice(0, 240)}`);
      return status.ready === true;
    });
    const client = api(port);
    const health = await client.json<{ ok?: boolean; version?: string }>("health");
    ok(health.ok === true && health.version === backend.version, `wrong running sidecar version (${health.version})`);
    const outcome = await action(client).then((value) => ({ value }), (failure: unknown) => ({ failure }));
    try {
      deepStrictEqual(await client.json("app/shutdown", {}), { ok: true }, "unclean shutdown acknowledgement");
      await until("sidecar exit", 6_000, () => child.exitCode !== null || child.signalCode !== null);
      ok(child.exitCode === 0 && !existsSync(lock), `sidecar did not exit cleanly (${child.exitCode ?? child.signalCode})`);
      assertProtectedFiles(data, protectedFiles);
    } catch (error) {
      if ("failure" in outcome) throw new Error(`${(error as Error).message}; observation: ${(outcome.failure as Error).message}`);
      throw error;
    }
    if ("failure" in outcome) throw outcome.failure;
    return outcome.value;
  } catch (error) {
    throw new Error(`${phase}: ${(error as Error).message}; sidecar log: ${log}`, { cause: error });
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await child.exited; }
  }
}

const CONVERSATION = "fork-upgrade-v3-conversation";
const TITLE = "Fork v3 upgrade fixture";
const NICKNAME = "Synthetic v3 fixture";
const QUESTION = "Keep this synthetic v3 message.";
const ANSWER = "Synthetic loopback reply from v3.";
const IMAGE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lQSCdAAAAABJRU5ErkJggg==", "base64");
const MODEL = "fixture-v3-model";
const CHAT_PATH = `conversations/${CONVERSATION}`;
const TEMP_CANARY = "state.json.fixture-stale.tmp";
const KEEP_CANARY = "unrelated-fixture.tmp";
const KEEP_CANARY_TEXT = "synthetic unrelated temp file\n";

type ProtectedFile = { path: string; sha256: string };
export function assertProtectedFiles(data: string, expected: readonly ProtectedFile[]) {
  const root = lstatSync(data, { throwIfNoEntry: false });
  for (const { path, sha256: digest } of expected) {
    ok(root?.isDirectory(), `protected fixture file missing after shutdown: ${path}`);
    let target = data;
    const parts = path.split("/");
    ok(parts.every((part) => part && part !== "." && part !== ".." && !part.includes("\\")), "invalid protected fixture path");
    for (const [index, part] of parts.entries()) {
      target = join(target, part);
      const info = lstatSync(target, { throwIfNoEntry: false });
      ok(info, `protected fixture file missing after shutdown: ${path}`);
      ok(index === parts.length - 1 ? info.isFile() : info.isDirectory(), `protected path replaced after shutdown: ${path}`);
    }
    ok(sha256(readFileSync(target)) === digest, `protected fixture file changed after shutdown: ${path}`);
  }
}

type ConversationRow = { id: string; title: string };
export function assertConversationList(rows: readonly ConversationRow[], expected: readonly ConversationRow[]) {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const actual = rows.map(({ id, title }) => ({ id, title })).sort((a, b) => compare(a.id, b.id) || compare(a.title, b.title));
  deepStrictEqual(actual, expected, "complete v3 conversation list changed");
  return actual;
}

type Settings = { assistantId: string; assistants: { id: string }[]; displaySetting: { userNickname: string } };
type Message = { id: string; role: string; parts: { type: string; text?: string; url?: string }[] };
type Conversation = { id: string; title: string; isGenerating: boolean; messages: { id: string; messages: Message[] }[] };

async function observe(client: Api, fileId: number, expectedList: readonly ConversationRow[]) {
  const settings = await client.json<Settings>("settings");
  const conversationList = assertConversationList(await client.json<ConversationRow[]>("conversations"), expectedList);
  const conversation = await client.json<Conversation>(CHAT_PATH);
  const messages = conversation.messages.flatMap((node) => node.messages.map(({ id, role, parts }) => ({
    nodeId: node.id, id, role, text: parts.filter((p) => p.type === "text").map((p) => p.text).join(""),
    images: parts.filter((p) => p.type === "image").map((p) => p.url),
  })));
  const attachment = `files/${fileId}/content`;
  deepStrictEqual(conversation.id, CONVERSATION, "conversation ID lost");
  deepStrictEqual(conversation.title, TITLE, "v3 conversation title lost");
  deepStrictEqual(settings.displaySetting.userNickname, NICKNAME, "v3 setting lost");
  deepStrictEqual(conversation.isGenerating, false, "fixture conversation is not settled");
  deepStrictEqual(messages.map(({ role, text, images }) => ({ role, text, images })), [
    { role: "USER", text: QUESTION, images: [`/api/${attachment}`] },
    { role: "ASSISTANT", text: ANSWER, images: [] },
  ], "v3 messages or attachment reference lost");
  const bytes = Buffer.from(await (await client.request(attachment)).arrayBuffer());
  deepStrictEqual(sha256(bytes), sha256(IMAGE), "v3 uploaded bytes lost or changed");
  return { id: conversation.id, title: conversation.title, userNickname: settings.displaySetting.userNickname,
    conversationList, messages, fileId, attachmentSha256: sha256(bytes) };
}

async function seed(root: string, v3: Backend, data: string) {
  const protectedFiles: ProtectedFile[] = [{ path: KEEP_CANARY, sha256: sha256(KEEP_CANARY_TEXT) }];
  let requests = 0;
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/chat/completions") return new Response(null, { status: 404 });
    requests++;
    const chunk = { id: "fixture", object: "chat.completion.chunk", model: MODEL,
      choices: [{ index: 0, delta: { role: "assistant", content: ANSWER }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const view = await withBackend(root, v3, data, "v3-seed", protectedFiles, async (client) => {
      const settings = await client.json<Settings>("settings");
      const assistant = settings.assistants.find(({ id }) => id === settings.assistantId);
      ok(assistant, "v3 default assistant missing");
      await client.json("settings/proxy", { mode: "direct" });
      await client.json("settings/display", { userNickname: NICKNAME });
      await client.json("settings/provider", { id: "fixture-v3-provider", type: "openai", name: "Local fixture", enabled: true,
        baseUrl: `http://127.0.0.1:${mock.port}`, apiKey: "", chatCompletionsPath: "/chat/completions", useResponseApi: false,
        models: [{ id: MODEL, modelId: MODEL, displayName: MODEL, type: "CHAT", inputModalities: ["TEXT", "IMAGE"],
          outputModalities: ["TEXT"], abilities: [], tools: [] }] });
      await client.json("settings/assistant/detail", { ...assistant, chatModelId: MODEL, streamOutput: true,
        enableMemory: false, useGlobalMemory: false, localTools: [], mcpServers: [] });
      await client.json("settings/default-models", { chatModelId: MODEL, titleModelId: MODEL, suggestionModelId: "" });
      const form = new FormData();
      form.append("files", new File([IMAGE], "fixture.png", { type: "image/png" }));
      const upload = await (await client.request("files/upload", { method: "POST", body: form })).json() as { files: { id: number }[] };
      const fileId = upload.files[0]?.id;
      ok(Number.isSafeInteger(fileId) && fileId! > 0, "v3 upload did not return an attachment ID");
      protectedFiles.push({ path: `files/${fileId}.png`, sha256: sha256(IMAGE) });
      await client.json(`${CHAT_PATH}/system-prompt`, { systemPrompt: "Synthetic fixture; no tools." });
      await client.json(`${CHAT_PATH}/title`, { title: TITLE });
      await client.json(`${CHAT_PATH}/messages`, { parts: [
        { type: "text", text: QUESTION }, { type: "image", url: `/api/files/${fileId}/content` },
      ] });
      await until("v3 synthetic turn", 10_000, async () => {
        const turn = await client.json<Conversation>(CHAT_PATH);
        return !turn.isGenerating && requests > 0 && turn.messages.flatMap((node) => node.messages).some((m) => m.role === "ASSISTANT");
      });
      return observe(client, fileId!, [{ id: CONVERSATION, title: TITLE }]);
    }, mock.port!);
    return { view, requests, protectedFiles };
  } finally { await mock.stop(true); }
}

function chmodTree(path: string, writable: boolean) {
  const info = lstatSync(path);
  ok(info.isDirectory() || info.isFile(), "fixture data must contain only regular files and directories");
  chmodSync(path, info.isDirectory() ? (writable ? 0o700 : 0o500) : (writable ? 0o600 : 0o400));
  if (info.isDirectory()) for (const name of readdirSync(path)) chmodTree(join(path, name), writable);
}

async function main([mode, zipPath, app, manifest, source, sidecarSha256, ...extra]: string[]) {
  ok(mode === "baseline" || mode === "upgrade", `Expected 'baseline' or 'upgrade'\n${USAGE}`);
  if (mode === "baseline") ok(zipPath && !app && !manifest && !source && !sidecarSha256 && !extra.length, "baseline requires only the v3 ZIP");
  if (mode === "upgrade") ok(zipPath && app && manifest && source && sidecarSha256 && !extra.length,
    "upgrade requires v3 ZIP, candidate app, manifest, source SHA and sidecar SHA256");
  const candidate = mode === "upgrade" ? candidateInput(app!, manifest!, source!, sidecarSha256!) : undefined;
  const zip = readFileSync(inputPath(zipPath!, "file", "v3 ZIP"));
  ok(sha256(zip) === V3.zipSha256, `v3 ZIP SHA256 mismatch: expected ${V3.zipSha256}`);
  ok(process.platform === "darwin" && process.arch === "arm64" && existsSync(SANDBOX), "requires native macOS ARM64 and sandbox-exec");

  const root = mkdtempSync("/private/tmp/rikkahub-fork-upgrade-");
  const data = join(root, "live");
  const baseline = join(root, "v3-baseline");
  const record = (event: string, details: object = {}) => {
    const line = JSON.stringify({ event, ...details });
    appendFileSync(join(root, "evidence.jsonl"), `${line}\n`, { mode: 0o600 });
    console.log(line);
  };
  record("fixture-start", { root, v3: V3, ...(candidate ? { candidate: {
    app: candidate.app, manifest: candidate.manifestPath, source: candidate.source, sidecarSha256: candidate.sidecarSha256,
  } } : {}) });
  const stagedZip = join(root, "verified-v3.zip");
  writeFileSync(stagedZip, zip, { mode: 0o400 });
  commandOutput(["/usr/bin/ditto", "-x", "-k", stagedZip, join(root, "release-v3")], root);
  unlinkSync(stagedZip);
  const oldApp = join(root, "release-v3/Rikkahub.app");
  const v3 = { exe: join(oldApp, SIDECAR), resources: resources(oldApp), version: V3.version };
  commandOutput(["/usr/bin/codesign", "--verify", v3.exe], root);
  let v6: Backend | undefined;
  if (candidate) {
    v6 = { exe: join(root, "candidate-sidecar"), resources: resources(candidate.app), version: V6 };
    writeFileSync(v6.exe, candidate.bytes, { mode: 0o500 });
  }
  for (const backend of v6 ? [v3, v6] : [v3]) {
    ok(commandOutput(["/usr/bin/lipo", "-archs", backend.exe], root) === "arm64", `wrong architecture for ${backend.version}`);
  }
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, "models-dev-cache.json"), "{}"); // same fresh cache as verify-macos-build
  writeFileSync(join(data, TEMP_CANARY), "synthetic stale temp file\n");
  writeFileSync(join(data, KEEP_CANARY), KEEP_CANARY_TEXT);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  for (const file of [TEMP_CANARY, KEEP_CANARY]) utimesSync(join(data, file), old, old);
  const { view, requests, protectedFiles } = await seed(root, v3, data).catch((error: Error) => {
    record("v3-seed-failed", { reason: error.message.slice(0, 600) });
    throw error;
  });
  ok(!existsSync(join(data, TEMP_CANARY)), "v3 did not remove the old-state temp canary");
  ok(existsSync(join(data, "state.json")) && existsSync(join(data, "rikka_hub.db")), "v3 did not persist backend state");
  renameSync(data, baseline);
  chmodTree(baseline, false);
  const original = inventory(baseline);
  const baselineSha256 = sha256(JSON.stringify(original));
  record("v3-baseline-frozen", { baselineSha256, mockRequests: requests, oldCleanup: { removed: TEMP_CANARY, retained: KEEP_CANARY },
    protectedFilesAfterShutdown: protectedFiles, view });

  // Keep the absolute data path stable: the v3 attachment ledger stores it.
  const restoreCopy = () => {
    ok(!existsSync(data), "refusing to overwrite an existing data tree");
    cpSync(baseline, data, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: true });
    chmodTree(data, true);
    deepStrictEqual(inventory(data), original, "working copy differs from immutable baseline");
  };
  const removedFromBaseline = () => original.filter(({ path }) => !existsSync(join(data, path))).map(({ path }) => path);
  const check = async (backend: Backend, phase: string) => {
    try {
      const current = await withBackend(root, backend, data, phase, protectedFiles, async (client) => {
        deepStrictEqual(await observe(client, view.fileId, view.conversationList), view, "observable v3 state changed upon readiness");
        await Bun.sleep(3_500); // v3's background hygiene pass defers 3s after readiness
        const observed = await observe(client, view.fileId, view.conversationList);
        deepStrictEqual(observed, view, "observable v3 state changed after hygiene");
        return observed;
      });
      record(phase, { version: backend.version, cleanExit: true, viewSha256: sha256(JSON.stringify(current)),
        protectedFilesAfterShutdown: protectedFiles, removedFromBaseline: removedFromBaseline() });
    } catch (error) {
      record(`${phase}-failed`, { version: backend.version, reason: (error as Error).message.slice(0, 600),
        removedFromBaseline: removedFromBaseline() });
      throw error;
    }
  };

  restoreCopy();
  await check(v3, "v3-readback");
  renameSync(data, join(root, "v3-readback-data"));
  let upgradeFailure: unknown;
  if (v6) {
    restoreCopy();
    try {
      await check(v6, "v6-first-start");
      await check(v6, "v6-second-start"); // intentionally no recopy or reseeding
    } catch (error) { upgradeFailure = error; }
    // Keep any surviving upgrade copy for diagnosis, then reopen a separate copy.
    if (lstatSync(data, { throwIfNoEntry: false })) renameSync(data, join(root, "v6-data"));
    restoreCopy();
    await check(v3, "v3-reopen-original");
  }
  deepStrictEqual(inventory(baseline), original, "immutable v3 baseline changed");
  if (upgradeFailure) throw upgradeFailure;
  record(v6 ? "v6-upgrade-passed" : "v3-baseline-only-passed", { baselineSha256, scope: "backend only (not WKWebView storage)" });
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
