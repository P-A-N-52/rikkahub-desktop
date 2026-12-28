import * as React from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  getSystemInfo,
  isLinuxPlatform,
  isTauriEnvironment,
  usesCustomWindowControls,
  usesMacOverlayTitlebar,
} from "~/lib/system-info";
import { cn } from "~/lib/utils";

export type ResizeDirection =
  | "East"
  | "North"
  | "NorthEast"
  | "NorthWest"
  | "South"
  | "SouthEast"
  | "SouthWest"
  | "West";

// I1(无边框窗口回归,按参考项目框架结构):顶部与侧边栏同色的窗控条,文档流内布局
// (不是 fixed 覆盖层——G 轮教训:fixed 拖拽层 + isolate 层叠上下文会盖住标签行)。
// macOS 使用原生标题栏;浏览器开发预览下整条不渲染。

type WindowApi = {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  startDragging: () => Promise<void>;
  startResizeDragging: (direction: ResizeDirection) => Promise<void>;
  isMaximized: () => Promise<boolean>;
  onResized: (handler: () => void) => Promise<() => void>;
};

async function loadWindowApi(): Promise<WindowApi | null> {
  if (!usesCustomWindowControls()) return null;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    return {
      minimize: () => win.minimize(),
      toggleMaximize: () => win.toggleMaximize(),
      close: () => win.close(),
      startDragging: () => win.startDragging(),
      startResizeDragging: (direction) => win.startResizeDragging(direction),
      isMaximized: () => win.isMaximized(),
      onResized: (handler) => win.onResized(handler).then((unlisten) => () => unlisten()),
    };
  } catch (err) {
    console.warn("[window-controls] failed to load Tauri window API", err);
    return null;
  }
}

// API 模块级缓存:窗控条与各拖拽区共享一次动态 import。
let cachedApi: Promise<WindowApi | null> | null = null;
function windowApi(): Promise<WindowApi | null> {
  cachedApi ??= loadWindowApi();
  return cachedApi;
}

function runWindowAction(fn: (api: WindowApi) => Promise<void>) {
  void windowApi().then((api) => {
    if (!api) return;
    fn(api).catch((err) => console.warn("[window-controls] window action failed", err));
  });
}

// WebView2 对 data-tauri-drag-region 的声明式识别偶发失效(光标下无绘制内容时),
// mousedown 里直接 startDragging() 跨版本可靠。
// 关键闸门:点击拖拽区内交互元素时事件会冒泡到这里,若不跳过会立即进入原生拖拽、OS 捕获
// 鼠标,click 永远不触发("点不动"假死)。放行必须覆盖全部交互形态:shadcn 的
// <Button asChild><Link>> 渲染成 <a>(设置页/图像页返回键正是它——曾因只放行 button
// 而假死,问题7回访),外加 input/label/role=button 等潜在形态,一次收口。
const INTERACTIVE_SELECTOR = "button, a, input, select, textarea, label, [role='button']";
function handleDragMouseDown(event: React.MouseEvent<HTMLElement>) {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest(INTERACTIVE_SELECTOR)) return;
  runWindowAction((api) => api.startDragging());
}
function handleDragDoubleClick(event: React.MouseEvent<HTMLElement>) {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest(INTERACTIVE_SELECTOR)) return;
  event.preventDefault();
  runWindowAction((api) => api.toggleMaximize());
}

/** 自绘窗控模式(Windows/Linux)提供声明式 + mousedown 拖拽和双击最大化;
    macOS 原生叠放标题栏使用 Tauri 内置 data-tauri-drag-region="deep"(自动放行交互控件,
    并按 macOS 习惯在 mouseup 双击缩放);浏览器预览保留页面原有鼠标行为。 */
export function windowDragRegionProps() {
  if (usesCustomWindowControls()) {
    return {
      "data-tauri-drag-region": true,
      onMouseDown: handleDragMouseDown,
      onDoubleClick: handleDragDoubleClick,
    } as const;
  }
  if (usesMacOverlayTitlebar()) {
    return {
      "data-tauri-drag-region": "deep",
    } as const;
  }
  return {};
}

/** 摊到「顶带替身」里的窗口拖拽区上:替身本体是 invisible(见 titlebar-overlay.tsx
    头注),拖拽区借 visibility:visible 豁免遮罩;替身自身始终 pointer-events:none,
    故此处不需要 pointer-events 恢复。 */
export function titlebarOverlayDragRegionProps() {
  return {
    ...windowDragRegionProps(),
    "data-titlebar-overlay": true,
  } as const;
}

export function WindowControlsBar({
  className,
  alwaysVisible = false,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & {
  className?: string;
  /** 强制渲染(即使不在 Tauri 壳内):为「设置模态顶带替身」服务——替身始终要画出清晰
      的 [-口×],只是非壳内时点击静默为空(浏览器预览下没有原生窗口可控)。默认 false,
      行为与旧版完全一致:浏览器预览不渲染。 */
  alwaysVisible?: boolean;
}) {
  const { t } = useTranslation("page");
  const [maximized, setMaximized] = React.useState(false);
  const [ready, setReady] = React.useState(false);
  const customControls = usesCustomWindowControls();

  React.useEffect(() => {
    if (!customControls) return;
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      const api = await windowApi();
      if (!api || cancelled) return;
      setReady(true);
      const refreshMaximized = async () => {
        try {
          const maximized = await api.isMaximized();
          if (!cancelled) setMaximized(maximized);
        } catch {
          // 取不到时保留上次窗口状态。
        }
      };
      await refreshMaximized();
      if (cancelled) return;
      try {
        const unlisten = await api.onResized(() => void refreshMaximized());
        if (cancelled) unlisten();
        else dispose = unlisten;
      } catch {
        // 监听注册尽力而为。
      }
    })();
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [customControls]);

  const browserPreview = alwaysVisible && !isTauriEnvironment();
  if (!customControls && !browserPreview) return null;

  return (
    <div
      data-titlebar-chrome=""
      {...windowDragRegionProps()}
      {...props}
      className={cn(
        "flex h-[22px] shrink-0 select-none items-center justify-end",
        className,
      )}
    >
      {(ready || browserPreview) ? (
        <div className="flex h-full items-center">
          <WindowControlButton
            variant="default"
            ariaLabel={t("window_controls.minimize")}
            onClick={() => runWindowAction((api) => api.minimize())}
          >
            <Minus className="size-3.5" strokeWidth={1.5} />
          </WindowControlButton>
          <WindowControlButton
            variant="default"
            ariaLabel={maximized ? t("window_controls.restore") : t("window_controls.maximize")}
            onClick={() => runWindowAction((api) => api.toggleMaximize())}
          >
            {maximized ? (
              <Copy className="size-3 -scale-x-100" strokeWidth={1.5} />
            ) : (
              <Square className="size-3" strokeWidth={1.5} />
            )}
          </WindowControlButton>
          <WindowControlButton
            variant="danger"
            ariaLabel={t("window_controls.close")}
            onClick={() => runWindowAction((api) => api.close())}
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </WindowControlButton>
        </div>
      ) : null}
    </div>
  );
}

function WindowControlButton({
  children,
  onClick,
  ariaLabel,
  variant,
}: {
  children: React.ReactNode;
  onClick: () => void;
  ariaLabel: string;
  variant: "default" | "danger";
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        "flex h-5 w-10 items-center justify-center rounded-md text-[color:color-mix(in_srgb,var(--ds-window-controls-text)_68%,transparent)] transition-[color,background-color,opacity] active:opacity-70 active:duration-0",
        variant === "default" &&
          "hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-window-controls-text)] active:bg-[var(--ds-on-surface-active)]",
        variant === "danger" &&
          "hover:bg-destructive hover:text-destructive-foreground active:bg-destructive/80",
      )}
    >
      {children}
    </button>
  );
}

// Linux GTK3 无边框窗口(decorations: false)在 Wayland 下缺少系统 CSD 缩放边缘(Windows 由 WS_THICKFRAME 原生提供)。
// 仅在 Linux Tauri 非最大化态挂载极薄透明 8 方向边缘热区,按下主键即交由 Tauri/tao 原生 startResizeDragging 驱动合成器缩放。
export const LINUX_RESIZE_HANDLES: ReadonlyArray<{
  direction: ResizeDirection;
  className: string;
}> = [
  { direction: "North", className: "top-0 left-1.5 right-1.5 h-[3px] cursor-ns-resize" },
  { direction: "South", className: "bottom-0 left-1.5 right-1.5 h-[3px] cursor-ns-resize" },
  { direction: "West", className: "left-0 top-1.5 bottom-1.5 w-[3px] cursor-ew-resize" },
  { direction: "East", className: "right-0 top-1.5 bottom-1.5 w-[3px] cursor-ew-resize" },
  { direction: "NorthWest", className: "top-0 left-0 size-1.5 cursor-nwse-resize" },
  { direction: "NorthEast", className: "top-0 right-0 size-1.5 cursor-nesw-resize" },
  { direction: "SouthWest", className: "bottom-0 left-0 size-1.5 cursor-nesw-resize" },
  { direction: "SouthEast", className: "bottom-0 right-0 size-1.5 cursor-nwse-resize" },
];

export function MacTitlebarSpacer({ className }: { className?: string }) {
  if (!usesMacOverlayTitlebar()) return null;
  return (
    <div
      data-app-titlebar=""
      {...windowDragRegionProps()}
      className={cn("h-[var(--app-band-h)] shrink-0 select-none", className)}
    />
  );
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/** macOS 原生叠放标题栏状态同步:首帧前在 <html> 挂上 data-macos-titlebar="overlay"
    为左上角红黄绿按钮留出固定物理像素净空,进入 macOS 原生全屏时自动收回净空、退出恢复。 */
export function MacOverlayTitlebarSync() {
  useIsomorphicLayoutEffect(() => {
    if (!usesMacOverlayTitlebar() || typeof document === "undefined") return undefined;
    const root = document.documentElement;
    root.dataset.macosTitlebar = "overlay";

    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        if (cancelled) return;
        const win = getCurrentWindow();
        const syncFullscreen = async () => {
          try {
            const fullscreen = await win.isFullscreen();
            if (!cancelled) {
              if (fullscreen) root.dataset.macosFullscreen = "true";
              else delete root.dataset.macosFullscreen;
            }
          } catch {
            // 读取全屏状态失败时保持当前净空。
          }
        };
        await syncFullscreen();
        if (cancelled) return;
        const dispose = await win.onResized(() => void syncFullscreen());
        if (cancelled) dispose();
        else unlisten = dispose;
      } catch (err) {
        console.warn("[window-controls] failed to sync macOS fullscreen state", err);
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
      delete root.dataset.macosTitlebar;
      delete root.dataset.macosFullscreen;
    };
  }, []);

  return null;
}

export function LinuxWindowResizeHandles() {
  const [tauri, setTauri] = React.useState(false);
  const [isLinux, setIsLinux] = React.useState(() => isLinuxPlatform());
  const [maximized, setMaximized] = React.useState(false);

  React.useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      const [api] = await Promise.all([windowApi(), getSystemInfo()]);
      if (cancelled) return;
      const linux = isLinuxPlatform();
      setIsLinux(linux);
      setTauri(api != null);
      if (!api || !linux) return;
      try {
        setMaximized(await api.isMaximized());
      } catch {
        // 初始态获取失败按非最大化处理
      }
      try {
        dispose = await api.onResized(async () => {
          try {
            setMaximized(await api.isMaximized());
          } catch {
            // ignore
          }
        });
      } catch {
        // 监听注册尽力而为
      }
    })();
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  if (!tauri || !isLinux || maximized) return null;

  return (
    <>
      {LINUX_RESIZE_HANDLES.map(({ direction, className }) => (
        <div
          key={direction}
          aria-hidden="true"
          data-linux-resize-handle={direction}
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            runWindowAction((api) => api.startResizeDragging(direction));
          }}
          className={cn("fixed z-[9999] select-none", className)}
        />
      ))}
    </>
  );
}
