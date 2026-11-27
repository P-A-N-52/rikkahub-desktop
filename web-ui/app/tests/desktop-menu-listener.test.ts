import { afterEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { subscribeToDesktopSettings } from "~/components/desktop-menu-listener";
import { closeSettingsDialog, useSettingsDialogStore } from "~/stores/settings-dialog-store";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalSettings = useSettingsDialogStore.getState();

function setViewport(desktop: boolean) {
  closeSettingsDialog();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => ({ matches: desktop }) } });
}

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  useSettingsDialogStore.setState(originalSettings);
});

const root = readFileSync(join(import.meta.dir, "..", "root.tsx"), "utf8");

test("the native Settings listener is mounted once in the routed app content", () => {
  const appContent = root.slice(root.indexOf("function AppContent("), root.indexOf("export default function App("));
  expect(appContent).toContain("<Outlet />");
  expect(appContent.match(/<DesktopMenuListener\s*\/>/g) ?? []).toHaveLength(1);
});

for (const desktop of [true, false]) {
  test(`desktop://settings uses the existing ${desktop ? "dialog" : "settings route"} and unregisters on cleanup`, async () => {
    setViewport(desktop);
    const navigate = mock(() => {});
    const unlisten = mock(() => {});
    let emit!: () => void;
    const listen = mock(async (_event: string, handler: () => void) => { emit = handler; return unlisten; });
    const cleanup = subscribeToDesktopSettings(navigate, async () => ({ listen }));
    await Bun.sleep(0);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledWith("desktop://settings", expect.any(Function));
    emit();
    expect(useSettingsDialogStore.getState().open).toBe(desktop);
    if (desktop) expect(navigate).not.toHaveBeenCalled();
    else expect(navigate).toHaveBeenCalledWith("/settings");
    cleanup();
    cleanup();
    expect(unlisten).toHaveBeenCalledTimes(1);
    closeSettingsDialog();
    navigate.mockClear();
    emit();
    expect(useSettingsDialogStore.getState().open).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
}

test("cleanup during native registration ignores late events and releases the late subscription", async () => {
  setViewport(true);
  const navigate = mock(() => {});
  const unlisten = mock(() => {});
  let resolve!: (unlisten: () => void) => void;
  const registration = new Promise<() => void>((done) => { resolve = done; });
  let emit!: () => void;
  const listen = mock((_event: string, handler: () => void) => { emit = handler; return registration; });
  const cleanup = subscribeToDesktopSettings(navigate, async () => ({ listen }));
  await Bun.sleep(0);
  expect(listen).toHaveBeenCalledTimes(1);
  cleanup();
  emit();
  resolve(unlisten);
  await Bun.sleep(0);
  expect(useSettingsDialogStore.getState().open).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(unlisten).toHaveBeenCalledTimes(1);
});
