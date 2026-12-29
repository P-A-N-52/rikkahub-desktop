// components/github-star-prompt.tsx — 低打扰、一键原地完成的 GitHub Star 邀请机制
// 核心契约：
// 1. 价值验证门槛：主对话成功发送满 5 次后（第 6 次起）才进入候选；
// 2. 预检静默消解：弹窗前先查本机 GitHub 凭据是否已点亮 Star，已点亮则静默写入永久关闭；
// 3. 心流保护：等待窗口聚焦且连续 30 秒无任何键鼠滚轮输入（典型为等待 AI 回复的空档）才弹出；
// 4. 最短步长：点击主按钮优先经本地后端直调 PUT /user/starred 原地一键完成并炸出礼花致谢，
//    无凭据或失败时零报错无缝降级打开系统默认浏览器的仓库主页；
// 5. 三处双向持久化：localStorage 独立键 + 前端 settings store + 后端 displaySetting，跨重装/换端口永不复弹。

import * as React from "react";
import { CircleCheckIcon, ExternalLinkIcon, Loader2Icon, StarIcon, XIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import i18n from "~/i18n";
import { isDesktopShell, openExternal } from "~/lib/external-link";
import { saveDisplayPatch } from "~/lib/settings-patch";
import { isMacPlatform } from "~/lib/system-info";
import api from "~/services/api";
import { onAppEvent } from "~/services/app-events";
import { useSettingsStore } from "~/stores/app-store";
import type { Settings } from "~/types";

export const GITHUB_STAR_SENT_KEY = "rikkahub:github-star-prompt:sent";
export const GITHUB_STAR_DISMISSED_KEY = "rikkahub:github-star-prompt:dismissed";
export const RIKKAHUB_UPSTREAM_REPO = "yuh-G/rikkahub-desktop";
export const RIKKAHUB_MACOS_REPO = "P-A-N-52/rikkahub-desktop";
export const RIKKAHUB_GITHUB_URL = `https://github.com/${RIKKAHUB_UPSTREAM_REPO}`;
export const PROMPTS_BEFORE_STAR_ASK = 5;
export const STAR_IDLE_WAIT_MS = 30_000;
const STAR_THANKS_TIMEOUT_MS = 5_000;
const STAR_TOAST_ID = "rikkahub-github-star-prompt";

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const;

export type StarToastPhase = "ask" | "starring" | "open_github" | "thanks";

export interface GitHubStarRepoLink {
  readonly repo: string;
  readonly url: string;
  readonly label: string;
}

export interface GitHubStarStatusDetails {
  readonly starred: boolean;
  readonly repos: Record<string, boolean>;
  readonly upstreamRepo: string;
  readonly releaseRepo: string;
}

export interface GitHubStarToastCardProps {
  readonly phase: StarToastPhase;
  readonly onPrimaryAction: () => void;
  readonly onDismiss: () => void;
  readonly repoLinks?: readonly GitHubStarRepoLink[];
  readonly onOpenRepo?: (url: string) => void;
}

export function GitHubStarToastCard({
  phase,
  onPrimaryAction,
  onDismiss,
  repoLinks,
  onOpenRepo,
}: GitHubStarToastCardProps) {
  const isThanks = phase === "thanks";
  const isStarring = phase === "starring";
  const isOpenGitHub = phase === "open_github";
  const isDualRepo = (repoLinks?.length ?? 0) > 1;

  const title = isThanks
    ? i18n.t("common:github_star_prompt.thanks_title")
    : i18n.t("common:github_star_prompt.title");
  const description = isThanks
    ? i18n.t("common:github_star_prompt.thanks_description")
    : isDualRepo
      ? i18n.t("common:github_star_prompt.description_dual")
      : i18n.t("common:github_star_prompt.description");

  const ambientGlow = isThanks
    ? "radial-gradient(160px circle at 26px 24px, color-mix(in srgb, var(--ds-success) 13%, transparent), transparent 74%)"
    : "radial-gradient(150px circle at 26px 24px, color-mix(in srgb, var(--ds-warning) 12%, transparent), transparent 72%)";

  return (
    <div
      data-github-star-toast=""
      data-phase={phase}
      style={{ fontFamily: "var(--rikkahub-ui-font, var(--font-sans))" }}
      className="ds-menu ds-inset-overlay pointer-events-auto relative flex w-[356px] max-w-[calc(100vw-2rem)] flex-col gap-3.5 overflow-hidden rounded-[var(--ds-radius-lg)] bg-[var(--ds-menu-bg)] p-4 text-[var(--ds-text-primary)] shadow-[var(--ds-menu-shadow)]"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{ backgroundImage: ambientGlow }}
      />

      <button
        type="button"
        aria-label={i18n.t("common:github_star_prompt.close")}
        onClick={onDismiss}
        className="absolute top-3 right-3 z-10 inline-flex size-6 items-center justify-center rounded-full text-[var(--ds-text-tertiary)] transition-colors hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] focus-visible:ring-2 focus-visible:ring-ring/40 outline-none"
      >
        <XIcon className="size-3.5" />
      </button>

      <div className="relative z-[1] flex min-w-0 items-start gap-3 pr-6">
        <div
          aria-hidden="true"
          className={
            isThanks
              ? "flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--ds-success-bg)] text-success shadow-[inset_0_0.5px_0_rgba(255,255,255,0.24)]"
              : "flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--ds-warning-bg)] text-warning shadow-[inset_0_0.5px_0_rgba(255,255,255,0.24)]"
          }
        >
          {isThanks ? (
            <CircleCheckIcon className="size-4" />
          ) : (
            <StarIcon className="size-4 fill-current" />
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
          <div className="min-w-0 truncate text-sm leading-snug font-medium tracking-[-0.01em] text-[var(--ds-text-primary)]">
            {title}
          </div>
          <p className="text-xs leading-[1.58] text-[var(--ds-text-secondary)]">
            {description}
          </p>
        </div>
      </div>

      {!isThanks && (
        <div className="relative z-[1] flex flex-wrap items-center justify-end gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="compact"
            onClick={onDismiss}
            className="px-3 text-[var(--ds-text-tertiary)] hover:text-[var(--ds-text-primary)]"
          >
            {i18n.t("common:github_star_prompt.dismiss")}
          </Button>
          {isOpenGitHub && isDualRepo && repoLinks ? (
            repoLinks.map((link, index) => (
              <Button
                key={link.repo}
                type="button"
                variant={index === repoLinks.length - 1 ? "default" : "secondary"}
                size="compact"
                onClick={() => onOpenRepo?.(link.url)}
                className="px-3 shadow-xs"
              >
                <ExternalLinkIcon className="size-3.5" />
                {link.label}
              </Button>
            ))
          ) : (
            <Button
              type="button"
              variant="default"
              size="compact"
              disabled={isStarring}
              onClick={onPrimaryAction}
              className="px-3.5 shadow-xs"
            >
              {isStarring ? (
                <>
                  <Loader2Icon className="size-3.5 animate-spin" />
                  {i18n.t("common:github_star_prompt.starring")}
                </>
              ) : isOpenGitHub ? (
                <>
                  <ExternalLinkIcon className="size-3.5" />
                  {i18n.t("common:github_star_prompt.open_github")}
                </>
              ) : (
                <>
                  <StarIcon className="size-3 fill-current" />
                  {i18n.t("common:github_star_prompt.star")}
                </>
              )}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export interface StarToastHandleOptions {
  readonly phase: StarToastPhase;
  readonly duration: number;
  readonly onPrimaryAction: () => void;
  readonly onClose: () => void;
  readonly repoLinks?: readonly GitHubStarRepoLink[];
  readonly onOpenRepo?: (url: string) => void;
}

export interface GitHubStarPromptDeps {
  readonly storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
  readonly getServerDismissed: () => boolean;
  readonly isServerSettingsReady: () => boolean;
  readonly waitForServerSettings: () => Promise<boolean>;
  readonly persistServerDismissed: () => Promise<void>;
  readonly subscribeChanges: (listener: () => void) => () => void;
  readonly checkStarred: () => Promise<boolean | undefined>;
  readonly starRepository: (repo?: string) => Promise<boolean>;
  readonly getFallbackRepos?: () => readonly GitHubStarRepoLink[];
  readonly isWindowFocused: () => boolean;
  readonly isEmbeddedFrameFocused: () => boolean;
  readonly addActivityListener: (type: (typeof ACTIVITY_EVENTS)[number], handler: () => void) => void;
  readonly removeActivityListener: (type: (typeof ACTIVITY_EVENTS)[number], handler: () => void) => void;
  readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer: (id: ReturnType<typeof setTimeout> | undefined) => void;
  readonly isDesktop: () => boolean;
  readonly isUserActivationActive: () => boolean;
  readonly openGitHubPage: (url: string) => void;
  readonly renderToast: (options: StarToastHandleOptions) => void;
  readonly closeToast: () => void;
  readonly celebrate: () => void;
}

export interface GitHubStarPromptController {
  readonly startSync: () => () => void;
  readonly recordPromptSent: () => Promise<void>;
  readonly triggerDirectStar: (repo?: string) => Promise<"starred" | "opened_browser">;
  readonly previewPrompt: () => void;
  readonly isDismissed: () => boolean;
}

export function createGitHubStarPromptController(
  deps: GitHubStarPromptDeps,
): GitHubStarPromptController {
  let shownThisSession = false;
  let promptCheckInFlight = false;
  let dismissedThisSession = false;
  let toastActive = false;
  let serverWriteInFlight = false;
  let serverStamped = false;
  const dismissalListeners = new Set<() => void>();

  function readStorageDismissed(): boolean {
    try {
      return deps.storage.getItem(GITHUB_STAR_DISMISSED_KEY) === "true";
    } catch {
      return false;
    }
  }

  function isDismissedAnywhere(): boolean {
    return dismissedThisSession || readStorageDismissed() || deps.getServerDismissed();
  }

  function notifyDismissalListeners(): void {
    for (const listener of [...dismissalListeners]) {
      listener();
    }
  }

  function syncDismissal(): void {
    if (deps.getServerDismissed()) {
      serverStamped = true;
    }
    if (!isDismissedAnywhere()) return;

    dismissedThisSession = true;
    notifyDismissalListeners();

    if (!readStorageDismissed()) {
      try {
        deps.storage.setItem(GITHUB_STAR_DISMISSED_KEY, "true");
      } catch {
        /* 存储不可写时由内存态与服务端设置兜底 */
      }
    }

    if (
      deps.isServerSettingsReady() &&
      !deps.getServerDismissed() &&
      !serverWriteInFlight &&
      !serverStamped
    ) {
      serverWriteInFlight = true;
      serverStamped = true;
      void deps
        .persistServerDismissed()
        .catch(() => {
          serverStamped = false;
        })
        .finally(() => {
          serverWriteInFlight = false;
        });
    }

    if (toastActive) {
      toastActive = false;
      deps.closeToast();
    }
  }

  function dismiss(): void {
    dismissedThisSession = true;
    syncDismissal();
  }

  function startSync(): () => void {
    const unsubscribe = deps.subscribeChanges(syncDismissal);
    syncDismissal();
    return unsubscribe;
  }

  function waitForIdle(): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;

      const cleanup = () => {
        if (finished) return;
        finished = true;
        deps.clearTimer(timer);
        for (const type of ACTIVITY_EVENTS) {
          deps.removeActivityListener(type, restart);
        }
        dismissalListeners.delete(onDismissedDuringWait);
      };

      const onDismissedDuringWait = () => {
        cleanup();
        resolve();
      };

      const restart = () => {
        if (finished) return;
        deps.clearTimer(timer);
        timer = deps.setTimer(() => {
          if (finished) return;
          if (!deps.isWindowFocused() || deps.isEmbeddedFrameFocused()) return;
          cleanup();
          resolve();
        }, STAR_IDLE_WAIT_MS);
      };

      dismissalListeners.add(onDismissedDuringWait);
      for (const type of ACTIVITY_EVENTS) {
        deps.addActivityListener(type, restart);
      }
      restart();
    });
  }

  function showStarPrompt(): void {
    let closed = false;
    const repoLinks = deps.getFallbackRepos?.() ?? [];
    const isDualRepo = repoLinks.length > 1;

    const handleUserClose = () => {
      if (closed) return;
      closed = true;
      toastActive = false;
      dismiss();
    };

    const closeAndOpenBrowser = () => {
      closed = true;
      toastActive = false;
      deps.closeToast();
      dismiss();
      deps.openGitHubPage(repoLinks[0]?.url ?? RIKKAHUB_GITHUB_URL);
    };

    const openRepoInBrowser = (url: string) => {
      // 双仓降级态点击其中一个仓库时持久化关闭标记，但保留浮卡以便顺手点开另一仓库，直到用户点关闭/不再提示。
      toastActive = false;
      dismiss();
      deps.openGitHubPage(url);
    };

    const mountPhase = (
      phase: StarToastPhase,
      duration: number,
      onPrimaryAction: () => void,
    ) => {
      deps.renderToast({
        phase,
        duration,
        onPrimaryAction,
        onClose: handleUserClose,
        ...(repoLinks.length > 0 ? { repoLinks, onOpenRepo: openRepoInBrowser } : {}),
      });
    };

    const starInPlace = async () => {
      mountPhase("starring", Infinity, () => {});
      const ok = await deps.starRepository().catch(() => false);
      if (closed) return;

      if (ok) {
        // 先卸下 active 标记再调 dismiss()，让致谢态留在原位播完礼花与 5 秒倒计时，而非被立即关掉
        toastActive = false;
        dismiss();
        mountPhase("thanks", STAR_THANKS_TIMEOUT_MS, () => {});
        deps.celebrate();
        return;
      }

      if (isDualRepo) {
        // 双仓构建无本地凭据时原地展开「上游仓库 / macOS 仓库」两个入口，不强行一次弹两个标签页
        mountPhase("open_github", Infinity, () => {});
        return;
      }

      if (deps.isDesktop() || deps.isUserActivationActive()) {
        closeAndOpenBrowser();
        return;
      }

      // 纯浏览器环境下若异步请求耗时导致点击手势激活过期，弹窗会被拦截；按钮改为「前往 GitHub」让用户补点一次
      mountPhase("open_github", Infinity, closeAndOpenBrowser);
    };

    toastActive = true;
    mountPhase("ask", Infinity, () => {
      void starInPlace();
    });
  }

  async function recordPromptSent(): Promise<void> {
    if (shownThisSession || promptCheckInFlight || isDismissedAnywhere()) return;

    try {
      const raw = deps.storage.getItem(GITHUB_STAR_SENT_KEY);
      const prev = raw !== null ? Number(raw) : 0;
      const sent = (Number.isFinite(prev) && prev >= 0 ? Math.trunc(prev) : 0) + 1;
      deps.storage.setItem(GITHUB_STAR_SENT_KEY, String(sent));
      if (sent <= PROMPTS_BEFORE_STAR_ASK) return;
    } catch {
      // 存储不可读写时无法可靠保存计数与未来的关闭状态，宁可永远不弹也不做牛皮癣
      return;
    }

    promptCheckInFlight = true;
    try {
      const canAsk = () => !isDismissedAnywhere() && deps.isServerSettingsReady();
      const ready = await deps.waitForServerSettings();
      if (!ready || !canAsk()) return;

      const starred = await deps.checkStarred();
      if (starred === undefined) return;
      if (starred) {
        dismiss();
        return;
      }

      await waitForIdle();
      if (!canAsk()) return;

      shownThisSession = true;
      showStarPrompt();
    } finally {
      promptCheckInFlight = false;
    }
  }

  async function triggerDirectStar(repo?: string): Promise<"starred" | "opened_browser"> {
    const ok = await deps.starRepository(repo).catch(() => false);
    if (ok) {
      toastActive = false;
      dismiss();
      deps.renderToast({
        phase: "thanks",
        duration: STAR_THANKS_TIMEOUT_MS,
        onPrimaryAction: () => {},
        onClose: () => {
          dismiss();
        },
      });
      deps.celebrate();
      return "starred";
    }

    toastActive = false;
    deps.closeToast();
    dismiss();
    deps.openGitHubPage(repo ? `https://github.com/${repo}` : RIKKAHUB_GITHUB_URL);
    return "opened_browser";
  }

  function previewPrompt(): void {
    showStarPrompt();
  }

  return {
    startSync,
    recordPromptSent,
    triggerDirectStar,
    previewPrompt,
    isDismissed: isDismissedAnywhere,
  };
}

// ── 生产环境单例绑定 ──────────────────────────────────────────────────────────

let latestServerSettings: Settings | null = null;
const serverSettingsWaiters = new Set<() => void>();

function markServerSettingsArrived(incoming: Settings): void {
  latestServerSettings = incoming;
  for (const resolve of [...serverSettingsWaiters]) {
    resolve();
  }
  serverSettingsWaiters.clear();
}

let latestStarMeta: { upstreamRepo: string; releaseRepo: string } | null = null;

function rememberStarMeta(res: { upstreamRepo?: unknown; releaseRepo?: unknown } | null | undefined): void {
  if (typeof res?.upstreamRepo === "string" && typeof res?.releaseRepo === "string") {
    latestStarMeta = { upstreamRepo: res.upstreamRepo, releaseRepo: res.releaseRepo };
  }
}

export function resolveFallbackStarRepoLinks(
  meta = latestStarMeta,
): readonly GitHubStarRepoLink[] {
  const upstreamRepo = meta?.upstreamRepo ?? RIKKAHUB_UPSTREAM_REPO;
  const releaseRepo = meta?.releaseRepo ?? (isMacPlatform() ? RIKKAHUB_MACOS_REPO : RIKKAHUB_UPSTREAM_REPO);
  if (releaseRepo.toLowerCase() === upstreamRepo.toLowerCase()) {
    return [
      {
        repo: upstreamRepo,
        url: `https://github.com/${upstreamRepo}`,
        label: i18n.t("common:github_star_prompt.open_github"),
      },
    ];
  }
  return [
    {
      repo: upstreamRepo,
      url: `https://github.com/${upstreamRepo}`,
      label: i18n.t("common:github_star_prompt.open_upstream"),
    },
    {
      repo: releaseRepo,
      url: `https://github.com/${releaseRepo}`,
      label: i18n.t("common:github_star_prompt.open_macos"),
    },
  ];
}

const defaultController = createGitHubStarPromptController({
  storage: {
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
  },
  getServerDismissed: () =>
    latestServerSettings?.displaySetting?.githubStarPromptDismissed === true ||
    useSettingsStore.getState().settings?.displaySetting?.githubStarPromptDismissed === true,
  isServerSettingsReady: () => latestServerSettings !== null,
  waitForServerSettings: () => {
    if (latestServerSettings !== null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const onReady = () => {
        clearTimeout(timeout);
        serverSettingsWaiters.delete(onReady);
        resolve(latestServerSettings !== null);
      };
      const timeout = setTimeout(() => {
        serverSettingsWaiters.delete(onReady);
        resolve(latestServerSettings !== null);
      }, 15_000);
      serverSettingsWaiters.add(onReady);
    });
  },
  persistServerDismissed: async () => {
    await saveDisplayPatch({ githubStarPromptDismissed: true });
  },
  subscribeChanges: (listener) => {
    if (typeof window === "undefined") return () => {};
    const unsubEvent = onAppEvent("settings", (incoming) => {
      markServerSettingsArrived(incoming);
      listener();
    });
    const unsubStore = useSettingsStore.subscribe((state, prevState) => {
      if (
        state.settings?.displaySetting?.githubStarPromptDismissed !==
        prevState.settings?.displaySetting?.githubStarPromptDismissed
      ) {
        listener();
      }
    });
    const onStorage = (event: StorageEvent) => {
      if (event.key === GITHUB_STAR_DISMISSED_KEY || event.key === null) {
        listener();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      unsubEvent();
      unsubStore();
      window.removeEventListener("storage", onStorage);
    };
  },
  checkStarred: async () => {
    try {
      const res = await api.get<Partial<GitHubStarStatusDetails>>("github-star/status");
      rememberStarMeta(res);
      return typeof res?.starred === "boolean" ? res.starred : undefined;
    } catch {
      return undefined;
    }
  },
  starRepository: async (repo) => {
    try {
      const res = await api.post<{ starred?: boolean }>("github-star", repo ? { repo } : {});
      return res?.starred === true;
    } catch {
      return false;
    }
  },
  getFallbackRepos: () => resolveFallbackStarRepoLinks(),
  isWindowFocused: () => typeof document !== "undefined" && document.hasFocus(),
  isEmbeddedFrameFocused: () =>
    typeof document !== "undefined" &&
    Boolean(document.activeElement?.matches?.("iframe, webview")),
  addActivityListener: (type, handler) => {
    window.addEventListener(type, handler, { capture: true, passive: true });
  },
  removeActivityListener: (type, handler) => {
    window.removeEventListener(type, handler, { capture: true });
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    if (id !== undefined) clearTimeout(id);
  },
  isDesktop: () => isDesktopShell(),
  isUserActivationActive: () =>
    typeof navigator === "undefined" || navigator.userActivation?.isActive !== false,
  openGitHubPage: (url) => {
    void openExternal(url);
  },
  renderToast: ({ phase, duration, onPrimaryAction, onClose, repoLinks, onOpenRepo }) => {
    toast.custom(
      (toastId) => (
        <GitHubStarToastCard
          phase={phase}
          onPrimaryAction={onPrimaryAction}
          repoLinks={repoLinks}
          onOpenRepo={onOpenRepo}
          onDismiss={() => {
            onClose();
            toast.dismiss(toastId);
          }}
        />
      ),
      {
        id: STAR_TOAST_ID,
        position: "bottom-right",
        duration,
        unstyled: true,
        classNames: {
          toast: "pointer-events-auto !bg-transparent !border-0 !shadow-none !p-0",
        },
        onDismiss: () => {
          onClose();
        },
      },
    );
  },
  closeToast: () => {
    toast.dismiss(STAR_TOAST_ID);
  },
  celebrate: () => {
    void import("~/lib/star-confetti")
      .then(({ celebrateStarConfetti }) => celebrateStarConfetti())
      .catch(() => undefined);
  },
});

export function startGitHubStarPromptSync(): () => void {
  if (typeof window === "undefined") return () => {};
  return defaultController.startSync();
}

export function recordPromptSent(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  return defaultController.recordPromptSent();
}

export async function fetchGitHubStarDetails(options?: {
  fresh?: boolean;
}): Promise<GitHubStarStatusDetails | undefined> {
  try {
    const endpoint = options?.fresh ? "github-star/status?fresh=1" : "github-star/status";
    const res = await api.get<Partial<GitHubStarStatusDetails>>(endpoint);
    if (typeof res?.starred !== "boolean") return undefined;
    rememberStarMeta(res);
    const upstreamRepo = typeof res.upstreamRepo === "string" ? res.upstreamRepo : RIKKAHUB_UPSTREAM_REPO;
    const releaseRepo = typeof res.releaseRepo === "string" ? res.releaseRepo : upstreamRepo;
    const repos =
      res.repos && typeof res.repos === "object"
        ? (res.repos as Record<string, boolean>)
        : { [upstreamRepo]: res.starred };
    return { starred: res.starred, repos, upstreamRepo, releaseRepo };
  } catch {
    return undefined;
  }
}

export async function fetchGitHubStarStatus(options?: {
  fresh?: boolean;
}): Promise<boolean | undefined> {
  const details = await fetchGitHubStarDetails(options);
  return details?.starred;
}

export function triggerDirectGitHubStar(repo?: string): Promise<"starred" | "opened_browser"> {
  if (typeof window === "undefined") return Promise.resolve("opened_browser");
  return defaultController.triggerDirectStar(repo);
}

export function previewGitHubStarPrompt(): void {
  if (typeof window === "undefined") return;
  defaultController.previewPrompt();
}
