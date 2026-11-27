import * as React from "react";
import { useNavigate, type NavigateFunction } from "react-router";
import { openSettings } from "~/components/settings/settings-link";
import { isTauriEnvironment } from "~/lib/system-info";

type DesktopSettingsEvents = {
  listen(event: "desktop://settings", onSettings: () => void): Promise<() => void>;
};

export function subscribeToDesktopSettings(
  navigate: NavigateFunction,
  loadEvents: () => Promise<DesktopSettingsEvents> = () => import("@tauri-apps/api/event"),
): () => void {
  let cancelled = false;
  let dispose: (() => void) | undefined;
  void (async () => {
    const { listen } = await loadEvents();
    if (cancelled) return;
    const unlisten = await listen("desktop://settings", () => {
      if (!cancelled) openSettings(navigate);
    });
    if (cancelled) unlisten();
    else dispose = unlisten;
  })().catch((error) => {
    console.warn("[desktop-menu] failed to register settings listener", error);
  });
  return () => {
    if (cancelled) return;
    cancelled = true;
    dispose?.();
  };
}

/** 将原生菜单的设置入口接到现有路由,始终保留当前 WebView 和前端状态。 */
export function DesktopMenuListener() {
  const navigate = useNavigate();
  React.useEffect(() => {
    if (isTauriEnvironment()) return subscribeToDesktopSettings(navigate);
  }, [navigate]);
  return null;
}
