import { extractReaderContent, renderReaderInto } from "@/utils/extract";
import { extractHostAccent, extractPageAccent, type AccentScope } from "@/utils/pageAccent";
import {
  WINDOW_THEMES,
  clampSettings,
  putHostGeom,
  recordHistory,
  updateHistoryMeta,
  windowGeomItem,
  type HostWindowGeom,
  type PrelookSettings,
  type WindowThemePreset,
} from "@/utils/storage";
import type { TranslateReply } from "@/utils/translate";
import { parseVideoLink, type VideoSource } from "@/utils/video";
import {
  AUTO_CLOSE_GRACE_MS,
  EXIT_MS,
  FADE_SLACK_MS,
  IFRAME_LOAD_TIMEOUT_MS,
  MAX_BLUR_PX,
  MAX_DIM,
  MIN_RESIZE_H,
  MIN_RESIZE_W,
} from "./constants";
import { CLOSE_ICON, OPEN_ICON, PIN_ICON, PIP_ICON, RELOAD_ICON } from "./icons";
import type { AnchorInfo, FetchReply, PreviewDeps, PreviewSystem, WindowInstance } from "./types";
import { createHighlight, createNotice, createProgress } from "./widgets";
// `?raw` inlines the stylesheet as a string at build time. It has to be a
// string: shadow DOM does not inherit page styles, so a plain CSS import would
// be extracted into the manifest's content_scripts.css — invisible to the
// shadow root and leaking into the host page.
import PREVIEW_STYLE from "./style.css?raw";

export type { AnchorInfo, PreviewDeps, PreviewSystem } from "./types";
export { PREVIEW_STYLE };

/** Extra CSS for the Document Picture-in-Picture document.
 *
 *  PREVIEW_STYLE is written for the shadow root, so its token block lives on
 *  `:host` — which matches nothing once the same sheet is injected into a PiP
 *  document. The PiP body therefore re-declares those tokens and turns the
 *  window into a full-bleed surface. The inline geometry saved by place() is
 *  replaced while the root lives here (see enterDocPip), so this block only
 *  needs to cover what survives that. */
const PIP_DOC_STYLE = `
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #0b0d10; }
  body.tp-pip-doc {
    --tp-base: #fff;
    --tp-ink: #1f2328;
    --tp-surface: #fff;
    --tp-head-height: 30px;
    --tp-line: color-mix(in srgb, var(--tp-ink) 12%, transparent);
    --tp-soft: color-mix(in srgb, var(--tp-ink) 7%, var(--tp-surface));
    color-scheme: light;
  }
  body.tp-pip-doc[data-tp-theme='dark'] {
    --tp-base: #1e2126;
    --tp-ink: #e6e8eb;
    --tp-surface: #1e2126;
    color-scheme: dark;
  }
  body.tp-pip-doc .tp-win {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    border-radius: 0;
    box-shadow: none;
    transform: none;
    opacity: 1;
  }
  body.tp-pip-doc .tp-win .tp-resize { display: none; }
  body.tp-pip-doc .tp-head-info { cursor: default !important; }
`;

/** Chrome/Edge expose this on `window`; Firefox does not (yet). */
interface DocumentPipApi {
  requestWindow?: (options?: {
    width?: number;
    height?: number;
    disallowReturnToOpener?: boolean;
  }) => Promise<Window>;
}

function documentPipApi(): DocumentPipApi | undefined {
  return (window as unknown as { documentPictureInPicture?: DocumentPipApi })
    .documentPictureInPicture;
}

/** Whether the browser can float a plain `<video>` with the native PiP API. */
function nativePipAvailable(): boolean {
  return (
    typeof HTMLVideoElement !== "undefined" &&
    ("requestPictureInPicture" in HTMLVideoElement.prototype ||
      ("pictureInPictureEnabled" in document && document.pictureInPictureEnabled === true))
  );
}

/** Whether this window can enter picture-in-picture for the given source. A
 *  direct file uses the native video API on every browser that has it; an
 *  embedded cross-origin player can only be floated by moving the whole preview
 *  into a Document PiP window, which is Chromium-only. A same-origin watch page
 *  (isolateSelector) exposes its own `<video>`, so native video PiP can float
 *  that too — no iframe reload, no playback pause. */
function pipSupported(video: VideoSource): boolean {
  if (video.kind === "file") return nativePipAvailable();
  if (video.isolateSelector) {
    return nativePipAvailable() || typeof documentPipApi()?.requestWindow === "function";
  }
  return typeof documentPipApi()?.requestWindow === "function";
}

/**
 * Builds the window content root (with overlay + windows) inside a container
 * managed by `createShadowRootUi`. Returns the imperative controller plus the
 * overlay element so the caller can include it in the shadow UI.
 */
export function createPreviewSystem(deps: PreviewDeps, shadow: ShadowRoot): PreviewSystem {
  const overlay = document.createElement("div");
  overlay.className = "tp-overlay";
  shadow.appendChild(overlay);
  // The three pointer-anchored chrome pieces own their DOM and timers; they
  // are appended in the same order the old inline code did (progress and
  // notice share the top z-band, the highlight sits under the windows).
  const progress = createProgress(shadow, {
    getAccent: () => windowAccent(settings()),
    reduceMotion: () => deps.getPower().reduceMotion,
  });
  const noticeBar = createNotice(shadow, deps.i18n);
  const highlight = createHighlight(shadow);
  const windows: WindowInstance[] = [];
  /** Videos whose PiP enter/leave listeners are already bound (a same-origin
   *  frame's player can be adopted across several PiP toggles). */
  const boundVideos = new WeakSet<HTMLVideoElement>();
  let nextId = 1;
  // Window stacking lives in a fixed band under the focused/mini-bar layer
  // (2147483646) and the progress/notice toasts (2147483647). Re-rank the open
  // windows instead of incrementing one counter forever: maxWindows is 6, so
  // the band never has to grow.
  const Z_BASE = 2147483640;
  // Per-site window geometry, mirrored from storage at startup. The read is
  // fire-and-forget: by the time a hover opens a window it has landed, and a
  // miss only means the first window follows the plain settings.
  let hostGeoms: Record<string, HostWindowGeom> = {};
  void windowGeomItem.getValue().then((m) => {
    if (m) hostGeoms = m;
  });

  /** The window whose shadow tree currently owns focus (chrome, reader or an
   *  iframe). `document.activeElement` retargets to the shadow host, so the
   *  shadow root's own activeElement is the one that names the window. */
  function focusedWindow(): WindowInstance | undefined {
    const active = shadow.activeElement;
    if (!active) return undefined;
    return windows.find((w) => !w.closed && (w.root === active || w.root.contains(active)));
  }

  /** Move `win` to the top of the open-window stack and re-rank the rest into
   *  the fixed band. Called when a window takes focus, is clicked or (re)opens. */
  function restack(win: WindowInstance) {
    if (win.closed) return;
    const live = windows.filter((w) => !w.closed && w !== win);
    live.push(win);
    live.forEach((w, i) => {
      w.root.style.zIndex = String(Z_BASE + i);
    });
  }

  function settings(): PrelookSettings {
    return clampSettings(deps.getSettings());
  }

  /** 0 while power is being saved — the CSS transition is off as well (the
   *  `data-tp-motion` host attribute), so the element goes straight to its
   *  final opacity and only the teardown delay is left. */
  function exitMs(): number {
    return deps.getPower().reduceMotion ? 0 : EXIT_MS;
  }

  /** Backdrop strength after the power state has had its say: blurring the page
   *  is a GPU cost, so saving power drops it without touching the setting. */
  function blurStrength(): number {
    return deps.getPower().level === "off" ? settings().blurStrength : 0;
  }

  /** The title bar is translucent glass over the preview content, so power
   *  saving still flips it opaque — text should not sit on raw content when
   *  the user asked to save GPU work (the blur is exactly that cost). */
  function frostDisabled(): boolean {
    return deps.getPower().level !== "off";
  }

  /** Configured size, resolved against the viewport for layout maths. */
  function windowSize(): { w: number; h: number } {
    const s = settings();
    if (s.sizeUnit === "px") return { w: s.widthPx, h: s.heightPx };
    return {
      w: Math.round((innerWidth * s.width) / 100),
      h: Math.round((innerHeight * s.height) / 100),
    };
  }

  /** The size as a CSS value: `%` follows the viewport, `px` is fixed. */
  function cssSize(s: PrelookSettings, v: number): string {
    return `${v}${s.sizeUnit === "px" ? "px" : "%"}`;
  }

  /** Actual size of a window: a corner-dragged one keeps its pixels. */
  function sizeFor(win: WindowInstance): { w: number; h: number } {
    return win.manualSize ?? windowSize();
  }

  /** A window's effective position: its sidebar override wins over settings. */
  function positionOf(win: WindowInstance): PrelookSettings["position"] {
    const configured = settings().position;
    if (win.sidebar === true) return "sidebar";
    if (win.sidebar === false && configured === "sidebar") return "center";
    return configured;
  }

  /** The key remembered geometry is stored under: the site being browsed,
   *  not the site being previewed (the previewed URL changes link to link). */
  function geomHost(): string {
    return location.hostname;
  }

  /** Re-apply a remembered hand-placed box for this site, if any. Called
   *  before place() in open(): setting manualPosition is exactly what a live
   *  drag does, so place() then defers to the inline geometry. The box is
   *  clamped against the *current* viewport — one remembered from a bigger
   *  window (or a since-maximised browser) must not sit off-screen. */
  function applyRememberedGeom(win: WindowInstance) {
    const g = hostGeoms[geomHost()];
    if (!g) return;
    const w = Math.max(MIN_RESIZE_W, Math.min(g.w, innerWidth - 16));
    const h = Math.max(MIN_RESIZE_H, Math.min(g.h, innerHeight - 16));
    const x = Math.min(Math.max(0, g.x), Math.max(0, innerWidth - w));
    const y = Math.min(Math.max(0, g.y), Math.max(0, innerHeight - h));
    win.manualSize = { w, h };
    win.manualPosition = true;
    // place() defers to manualPosition and would skip its sidebar-class
    // toggle; a remembered box is by definition floating, so clear the dock.
    win.root.classList.remove("tp-sidebar");
    win.root.style.left = `${x}px`;
    win.root.style.top = `${y}px`;
    win.root.style.right = "auto";
    win.root.style.width = `${w}px`;
    win.root.style.height = `${h}px`;
    // place() would normally set this, but it defers to manualPosition — so
    // the entrance zoom still grows toward the link rather than blindly from
    // the centre.
    const { x: px, y: py } = win.lastPointer;
    win.root.style.transformOrigin = `${originPercent(px - x, w)}% ${originPercent(py - y, h)}%`;
  }

  /** Persist where this window now sits, keyed by the site — called when a
   *  drag or resize gesture ends. The stored map is re-read at write time
   *  rather than trusting the local mirror, so a second tab remembering a
   *  different host cannot be clobbered. Best-effort like the history store. */
  function saveHostGeom(win: WindowInstance) {
    if (!settings().rememberWindowGeom || positionOf(win) === "sidebar") return;
    const root = win.root;
    const geom: HostWindowGeom = {
      // offset* are layout values (immune to the entrance transform) and, for
      // a fixed element, viewport-relative — exactly what apply consumes.
      x: Math.round(root.offsetLeft),
      y: Math.round(root.offsetTop),
      w: win.manualSize?.w ?? root.offsetWidth,
      h: win.manualSize?.h ?? root.offsetHeight,
    };
    void (async () => {
      const next = putHostGeom(await windowGeomItem.getValue(), geomHost(), geom);
      hostGeoms = next;
      await windowGeomItem.setValue(next);
    })().catch(() => {
      /* geometry memory is disposable */
    });
  }

  /** The selected preset, falling back to the first one if the id is unknown. */
  function windowPreset(s: PrelookSettings): WindowThemePreset {
    return WINDOW_THEMES.find((w) => w.id === s.windowTheme) ?? WINDOW_THEMES[0]!;
  }

  /** The accent that paints the preview window chrome — shared with
   *  the link highlight outline and the hover progress bar so they all read as
   *  one visual family regardless of whether the user picked a preset, a custom
   *  `windowColor`, or let the page decide ("auto").
   *
   *  `win` is optional because the highlight frame and the countdown bar are not
   *  windows: they sit on the hovered link, so under "auto" they take the host
   *  page's colour rather than the colour of some other page being previewed. */
  function windowAccent(s: PrelookSettings, win?: WindowInstance): string {
    const preset = windowPreset(s);
    if (preset.id === "auto") return win?.autoAccent ?? autoAccentFor(s, win);
    return preset.id === "custom" ? s.windowColor : preset.accent;
  }

  /** A window's own content once it has arrived: an iframe document when the
   *  target turned out to be embeddable (so the real page, styles included), or
   *  the fetched HTML parsed without running it when the window shows reader
   *  mode / an error card instead. `null` while neither is available. */
  function autoSource(win: WindowInstance): AccentScope | null {
    if (win.closed) return null;
    const frame = win.iframe;
    // Cross-origin frames throw out of `contentDocument`; caught below.
    if (frame) {
      try {
        const doc = frame.contentDocument;
        if (doc?.body) return doc;
      } catch {
        /* opaque origin — use the fetched markup instead */
      }
    }
    const html = win.fetchResult?.html;
    if (!html) return null;
    try {
      return new DOMParser().parseFromString(html, "text/html");
    } catch {
      return null;
    }
  }

  /**
   * Work out (and remember, for a window) the accent used by "auto": the page's
   * own colour first, then the page Prelook is standing on, then `windowColor`
   * as the honest last resort. Cached per window because reading computed styles
   * costs a style flush, and the answer must not wobble every time an unrelated
   * setting is tweaked.
   */
  function autoAccentFor(s: PrelookSettings, win?: WindowInstance): string {
    if (!win) return extractHostAccent() ?? s.windowColor;
    if (win.autoAccent === undefined) {
      const source = autoSource(win);
      win.autoAccent = (source ? extractPageAccent(source) : null) ?? extractHostAccent();
    }
    return win.autoAccent ?? s.windowColor;
  }

  /** "tint" presets mix the accent into the app theme's base surface (so dark
   *  mode still works); "dark" presets bring their own surface and ink. */
  function applyWindowTheme(root: HTMLElement, preset: WindowThemePreset, accent: string) {
    root.style.setProperty("--tp-accent", accent);
    if (preset.kind === "dark") {
      root.style.setProperty("--tp-surface", preset.surface ?? "#1e2432");
      root.style.setProperty("--tp-ink", preset.ink ?? "#e7eaf0");
      return;
    }
    root.style.setProperty(
      "--tp-surface",
      "color-mix(in srgb, var(--tp-accent) 7%, var(--tp-base))",
    );
    root.style.removeProperty("--tp-ink");
  }

  /** Paint the picture-in-picture mini bar: the window preset still drives its
   *  chrome tokens, while `pipBarColor` owns the highlight fill and a matching
   *  ink colour keeps the vertical label readable on light picks. */
  function applyMiniBarVisual(bar: HTMLButtonElement, s: PrelookSettings, win: WindowInstance) {
    applyWindowTheme(bar, windowPreset(s), windowAccent(s, win));
    const color = s.pipBarColor || "#4f6bf6";
    bar.style.setProperty("--tp-pip-color", color);
    bar.style.setProperty("--tp-pip-ink", contrastInk(color));
  }

  function applyVisualVars() {
    const s = settings();
    const strength = Math.min(100, Math.max(0, blurStrength())) / 100;
    overlay.style.setProperty("--tp-blur", `${(strength * MAX_BLUR_PX).toFixed(2)}px`);
    overlay.style.setProperty("--tp-dim", `${(strength * MAX_DIM).toFixed(3)}`);
    overlay.style.setProperty("--tp-accent", s.themeColor);
    // The highlight frame and the countdown bar hug the hovered link on the host
    // page, so they use that page's colour — never one another window's.
    const chromeAccent = windowAccent(s);
    highlight.applyVisual(chromeAccent, s.highlightStyle, s.highlightWidth, s.highlightRadius);
    progress.setAccent(chromeAccent);
    for (const win of windows) {
      applyWindowTheme(win.root, windowPreset(s), windowAccent(s, win));
      win.root.style.setProperty("--tp-w", cssSize(s, s.sizeUnit === "px" ? s.widthPx : s.width));
      win.root.style.setProperty("--tp-h", cssSize(s, s.sizeUnit === "px" ? s.heightPx : s.height));
      win.root.classList.toggle("tp-nofrost", frostDisabled());
      if (win.pipMiniEl) applyMiniBarVisual(win.pipMiniEl, s, win);
    }
  }

  function openOrderIndex(win: WindowInstance): number {
    return windows.filter((w) => !w.closed).indexOf(win);
  }

  function place(win: WindowInstance) {
    // The root is living in the PiP document: host-viewport coordinates mean
    // nothing there, and place() runs on resize / settings changes. The PiP
    // document lays the window out itself; restoring calls place() again.
    if (win.manualPosition || win.docPipWindow) return;
    const s = settings();
    const vw = innerWidth;
    const vh = innerHeight;
    const order = openOrderIndex(win);

    const pos = positionOf(win);
    win.root.classList.toggle("tp-sidebar", pos === "sidebar");

    if (pos === "sidebar") {
      // A docked sidebar always uses the configured width/height.
      win.manualSize = undefined;
      win.root.style.removeProperty("width");
      win.root.style.removeProperty("height");
      const offset = order * windowSize().w;
      // Height comes from the .tp-sidebar class: an inline height would survive
      // a later switch back to a floating window.
      win.root.style.top = "0px";
      win.root.style.left = "auto";
      if (s.sidebarSide === "right") {
        win.root.style.right = `${offset}px`;
        win.root.style.transformOrigin = "100% 50%";
      } else {
        win.root.style.right = "auto";
        win.root.style.left = `${offset}px`;
        win.root.style.transformOrigin = "0% 50%";
      }
      return;
    }

    const stack = order * 26;
    const { w, h } = sizeFor(win);
    let x: number;
    let y: number;
    switch (pos) {
      case "top-left":
        x = 16;
        y = 16;
        break;
      case "top-right":
        x = vw - w - 16;
        y = 16;
        break;
      case "bottom-left":
        x = 16;
        y = vh - h - 16;
        break;
      case "center":
        x = (vw - w) / 2;
        y = (vh - h) / 2;
        break;
      // Horizontally centred like `center`, but flush against the top /
      // bottom edge of the viewport.
      case "top":
        x = (vw - w) / 2;
        y = 0 + 8;
        break;
      case "bottom":
        x = (vw - w) / 2;
        y = vh - h - 8;
        break;
      // Vertically centred, docked to the left / right edge.
      case "left":
        x = 16;
        y = (vh - h) / 2;
        break;
      case "right":
        x = vw - w - 16;
        y = (vh - h) / 2;
        break;
      case "bottom-right":
      default:
        x = vw - w - 16;
        y = vh - h - 16;
        break;
    }
    x += stack;
    y += stack;
    x = Math.min(Math.max(8, x), Math.max(8, vw - w - 8));
    // 0 (not 8) so `top` / `bottom` windows can sit flush with the edge.
    y = Math.min(Math.max(0, y), Math.max(0, vh - h));
    // Size comes from the --tp-w/--tp-h custom properties: a percentage follows
    // the viewport, px stays fixed on resize (place() re-runs either way).
    win.root.style.left = `${x}px`;
    win.root.style.top = `${y}px`;
    win.root.style.right = "auto";
    // The zoom plays out of the link rather than the window's own centre, so a
    // preview appears to come from where the pointer is. Percentages, because
    // the window's pixel size changes with the viewport.
    const { x: px, y: py } = win.lastPointer;
    win.root.style.transformOrigin = `${originPercent(px - x, w)}% ${originPercent(py - y, h)}%`;
  }

  function find(url: string): WindowInstance | undefined {
    return windows.find((w) => !w.closed && w.url === url);
  }

  function clearClose(win: WindowInstance | undefined) {
    if (win?.closeTimer) {
      clearTimeout(win.closeTimer);
      win.closeTimer = undefined;
    }
  }

  function keep(url: string) {
    clearClose(find(url));
  }

  /** Pin/unpin a window; pinning also cancels an auto-close already pending. */
  function setPinned(win: WindowInstance, pinned: boolean) {
    win.pinned = pinned;
    if (pinned) clearClose(win);
    syncHeaderButtons(win);
  }

  /** Header tooltips follow both the pin state and the current UI language. */
  function syncHeaderButtons(win: WindowInstance) {
    win.pinBtnEl.classList.toggle("tp-on", win.pinned);
    win.pinBtnEl.setAttribute("aria-pressed", String(win.pinned));
    win.pinBtnEl.title = deps.i18n.t(win.pinned ? "preview.unpin" : "preview.pin");
    win.reloadBtnEl.title = deps.i18n.t("preview.reload");
    win.openBtnEl.title = deps.i18n.t("preview.openTab");
    if (win.pipBtnEl) {
      const active = pipActive(win);
      win.pipBtnEl.classList.toggle("tp-on", active);
      win.pipBtnEl.setAttribute("aria-pressed", String(active));
      win.pipBtnEl.title = deps.i18n.t(active ? "preview.pipExit" : "preview.pip");
    }
    // The Esc hint follows the setting: hidden from the tooltip once the user
    // turns the shortcut off.
    win.closeBtnEl.title = deps.i18n.t(
      settings().closeOnEscape ? "preview.closeEsc" : "preview.close",
    );
    if (win.readerBadge.classList.contains("tp-show")) {
      win.readerBadge.textContent = deps.i18n.t("preview.readerBadge");
    }
    if (win.risk) {
      const label = `⚠ ${deps.i18n.t(`risk.${win.risk}`)}`;
      win.riskBadge.textContent = label;
      win.riskBadge.title = label;
      win.riskBadge.classList.add("tp-show");
    }
    updateMiniBarText(win);
  }

  function releaseExcept(url: string | null) {
    // "Close when the pointer leaves" is the switch for the whole auto-close
    // path: with it off, windows stay until something else closes them.
    if (!settings().closeOnMouseLeave) return;
    for (const win of windows) {
      // A window that lives in picture-in-picture is being watched, not
      // hovered: the pointer is outside the page (or inside the floating
      // window), so the pointer-leave rule must not tear it down.
      if (win.closed || win.url === url || win.pinned || pipActive(win)) continue;
      clearClose(win);
      win.closeTimer = setTimeout(() => closeWindow(win), AUTO_CLOSE_GRACE_MS);
    }
  }

  /** Immediate (but still animated) close of every window the pointer does not
   *  hold; pinned and picture-in-picture windows are the user's explicit keep. */
  function dismissUnpinned() {
    for (const win of [...windows]) {
      if (!win.closed && !win.pinned && !pipActive(win)) closeWindow(win);
    }
  }

  /** Topmost open window that a close trigger may dismiss; pinned windows are
   *  the user's explicit keep and are skipped (they return `undefined` when
   *  every window is pinned). */
  function closableTopWindow(): WindowInstance | undefined {
    let top: WindowInstance | undefined;
    // The focused window is painted on top regardless of the inline ranks
    // (`.tp-win:focus-within`), so it is the one Escape should close.
    const focused = focusedWindow();
    if (focused && !focused.pinned && !pipActive(focused)) return focused;
    for (const win of windows) {
      if (win.closed || win.pinned || pipActive(win)) continue;
      if (!top || Number(win.root.style.zIndex || 0) >= Number(top.root.style.zIndex || 0)) {
        top = win;
      }
    }
    return top;
  }

  /** `win.closed` flips immediately (so it stops counting as open, stops being
   *  positioned and ignores clicks); the element itself lingers only long enough
   *  to animate out, then is removed. */
  function closeWindow(win: WindowInstance, animate = true) {
    if (win.closed) return;
    win.closed = true;
    clearClose(win);
    removeMiniBar(win);
    if (win.loadTimer) clearTimeout(win.loadTimer);
    // Leaving the media element in the document while its PiP window is open
    // would keep a frame-less video alive; exiting first lets the browser
    // close the floating window the same way it does for a normal video.
    if (win.videoPipActive) {
      win.videoPipActive = false;
      // The video may live in a same-origin preview frame, whose document owns
      // the PiP session — exit through its ownerDocument, not ours.
      void (win.videoEl?.ownerDocument ?? document).exitPictureInPicture().catch(() => undefined);
    }
    // A Document PiP window owns the root node at this moment. Closing it fires
    // `pagehide`, whose handler sees `win.closed` and drops the node instead of
    // moving it back into the shadow root.
    const pip = win.docPipWindow;
    if (pip) {
      win.docPipWindow = null;
      pip.close();
    }
    const i = windows.indexOf(win);
    if (i >= 0) windows.splice(i, 1);
    for (const other of windows) if (!other.manualPosition) place(other);
    syncOverlay();
    if (!animate) {
      win.iframe?.setAttribute("src", "about:blank");
      win.root.remove();
      return;
    }
    win.root.classList.remove("tp-in");
    win.root.classList.add("tp-out");
    win.fadeTimer = setTimeout(() => {
      // Release the frame only once it is invisible, so the exit never shows a
      // blank iframe.
      win.iframe?.setAttribute("src", "about:blank");
      win.root.remove();
    }, exitMs() + FADE_SLACK_MS);
  }

  /** The backdrop is a focus effect: it only appears while the pointer is on a
   *  preview window (and a strength is configured), so the page stays readable
   *  the moment you look away. */
  function syncOverlay() {
    const wanted = blurStrength() > 0 && windows.some((w) => !w.closed && w.hovered);
    overlay.classList.toggle("tp-on", wanted);
  }

  function skeletonEl(): HTMLElement {
    const skeleton = document.createElement("div");
    skeleton.className = "tp-skeleton";
    skeleton.append(...[0, 1, 2, 3].map(() => document.createElement("i")));
    return skeleton;
  }

  function setBodyContent(win: WindowInstance, el: HTMLElement) {
    win.body.innerHTML = "";
    win.body.appendChild(el);
  }

  /** Return the previewed content to its top. Only the panes we render are
   *  reachable — a cross-origin iframe cannot be scrolled from this document. */
  function scrollToTop(win: WindowInstance) {
    const pane = win.body.querySelector<HTMLElement>(".tp-reader, .tp-trans");
    if (!pane) return;
    pane.scrollTo({ top: 0, behavior: deps.getPower().reduceMotion ? "auto" : "smooth" });
  }

  function renderIframe(win: WindowInstance) {
    const frame = document.createElement("iframe");
    frame.src = win.url;
    // `unload` alone: every other feature keeps its default allowlist. It lets
    // the framed page run its unload handlers instead of logging Chrome's
    // deprecation violation into the host page's console.
    frame.allow = "unload";
    frame.referrerPolicy = "no-referrer-when-downgrade";
    win.iframe = frame;
    frame.addEventListener("focus", () => restack(win));
    setBodyContent(win, frame);
    win.loadTimer = setTimeout(() => {
      win.loadTimer = undefined;
      fallbackToReader(win);
    }, IFRAME_LOAD_TIMEOUT_MS);
    frame.addEventListener("load", () => {
      if (win.loadTimer) {
        clearTimeout(win.loadTimer);
        win.loadTimer = undefined;
      }
      // The real page is in now, styles and all — the best source there is for
      // "auto". Re-solve unconditionally: the window may have been painted from
      // the host page or from fetched markup until this moment.
      refreshAutoAccent(win);
    });
  }

  /** True while this window is being watched somewhere other than the page:
   *  a native video PiP or a whole-window Document PiP. All automatic close
   *  triggers treat it like a pinned window. */
  function pipActive(win: WindowInstance): boolean {
    return !!win.docPipWindow || win.videoPipActive === true;
  }

  /** Viewport point a window occupies when PiP begins; the mini bar docks to
   *  that side. Call before the window is hidden or moved into a PiP document. */
  function anchorOf(win: WindowInstance): { x: number; y: number } {
    const r = win.root.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function updateMiniBarText(win: WindowInstance) {
    const bar = win.pipMiniEl;
    if (!bar) return;
    const title = win.titleEl.textContent || safeHostname(win.url);
    const titleEl = bar.querySelector<HTMLElement>(".tp-mini-title");
    if (titleEl) titleEl.textContent = title;
    const tag = bar.querySelector<HTMLElement>(".tp-mini-tag");
    if (tag) tag.textContent = deps.i18n.t("preview.pip");
    bar.title = deps.i18n.t("preview.pipExit");
    bar.setAttribute("aria-label", `${title} — ${deps.i18n.t("preview.pipExit")}`);
  }

  function ensureMiniBar(win: WindowInstance): HTMLButtonElement {
    let bar = win.pipMiniEl;
    if (!bar) {
      bar = document.createElement("button");
      bar.type = "button";
      bar.className = "tp-mini";
      const icon = document.createElement("span");
      icon.className = "tp-mini-icon";
      icon.innerHTML = PIP_ICON;
      const title = document.createElement("span");
      title.className = "tp-mini-title";
      const tag = document.createElement("span");
      tag.className = "tp-mini-tag";
      bar.append(icon, title, tag);
      // The collapsed stand-in is the way back: clicking it leaves PiP, which
      // removes the bar and restores the window.
      bar.addEventListener("click", () => {
        if (win.closed) return;
        if (win.docPipWindow) void toggleDocPip(win);
        else if (win.videoPipActive) void toggleNativePip(win);
      });
      win.pipMiniEl = bar;
    }
    updateMiniBarText(win);
    applyMiniBarVisual(bar, settings(), win);
    return bar;
  }

  /** Re-position every visible mini bar at the viewport edge nearest the window
   *  it replaced, stacking bars on the same edge so they never overlap. */
  function placePipMiniBars() {
    const visible = windows.filter((w) => !w.closed && w.pipMiniEl?.isConnected);
    if (!visible.length) return;
    const vw = innerWidth;
    const vh = innerHeight;
    const sides: Record<"left" | "right", { bar: HTMLButtonElement; y: number }[]> = {
      left: [],
      right: [],
    };
    for (const win of visible) {
      const bar = win.pipMiniEl!;
      const anchor = win.pipMiniAnchor ?? { x: vw / 2, y: vh / 2 };
      const side = anchor.x < vw / 2 ? "left" : "right";
      const h = bar.offsetHeight || MINI_BAR_FALLBACK_H;
      const desired = Math.min(Math.max(8, anchor.y - h / 2), Math.max(8, vh - h - 8));
      sides[side].push({ bar, y: desired });
    }
    for (const side of ["left", "right"] as const) {
      const list = sides[side].sort((a, b) => a.y - b.y);
      let cursor = 8;
      for (const item of list) {
        const h = item.bar.offsetHeight || MINI_BAR_FALLBACK_H;
        let y = Math.max(item.y, cursor);
        y = Math.min(y, Math.max(8, vh - h - 8));
        item.bar.dataset.side = side;
        item.bar.style.top = `${y}px`;
        cursor = y + h + 8;
      }
    }
  }

  /** Drop the stand-in and let the window paint again after PiP ends. */
  function removeMiniBar(win: WindowInstance) {
    win.pipMiniEl?.remove();
    win.pipMiniEl = undefined;
    win.pipMiniAnchor = undefined;
    // The hidden class is cleared by syncPipMini (not here): a window closing
    // while pinned in native PiP should stay collapsed through its fade-out.
    placePipMiniBars();
  }

  /** Collapse a preview while its media floats, and bring it back when PiP
   *  ends. Native video PiP leaves the window in the page, so it is hidden;
   *  Document PiP has already moved the window into the PiP document, so only
   *  the side bar is shown there. */
  function syncPipMini(win: WindowInstance) {
    if (win.closed) {
      removeMiniBar(win);
      return;
    }
    const native = win.videoPipActive === true && !win.docPipWindow;
    win.root.classList.toggle("tp-pip-hidden", native);
    if (native) {
      // A hidden window must not keep keyboard focus (and with it the
      // focus-within lift); otherwise later previews open behind an invisible
      // window and keep receiving keystrokes.
      const focused = shadow.activeElement as HTMLElement | null;
      if (focused && win.root.contains(focused)) focused.blur();
      win.hovered = false;
      syncOverlay();
    }
    if (!pipActive(win)) {
      removeMiniBar(win);
      return;
    }
    const bar = ensureMiniBar(win);
    if (!bar.isConnected) shadow.appendChild(bar);
    placePipMiniBars();
  }

  /** Render a video link instead of the page: our own `<video>` for direct
   *  media files, the site's embeddable player for the known hosts. No fetch and
   *  no reader fallback — a player UI would only produce garbage there. */
  function renderVideo(win: WindowInstance, video: VideoSource) {
    if (video.kind === "file") {
      const el = document.createElement("video");
      el.className = "tp-video";
      el.src = video.src;
      el.controls = true;
      el.autoplay = true;
      el.playsInline = true;
      el.preload = "metadata";
      el.addEventListener("error", () => {
        if (win.closed) return;
        // The header still carries a PiP control aimed at this element; drop
        // both before the body turns into the error card, so a later click
        // cannot try to float a detached video.
        win.videoEl = undefined;
        win.pipBtnEl?.remove();
        win.pipBtnEl = undefined;
        showError(win, "preview.videoFailed");
      });
      // The header's PiP control follows the element's own state, which the
      // user can also change from the browser's native PiP UI.
      el.addEventListener("enterpictureinpicture", () => {
        win.videoPipActive = true;
        win.pipMiniAnchor ??= anchorOf(win);
        syncPipMini(win);
        syncHeaderButtons(win);
      });
      el.addEventListener("leavepictureinpicture", () => {
        win.videoPipActive = false;
        syncPipMini(win);
        restack(win);
        syncHeaderButtons(win);
      });
      win.videoEl = el;
      win.iframe = undefined;
      setBodyContent(win, el);
      // A hover has no user activation, so autoplay with sound is usually
      // rejected; the controls are the fallback, so a rejection is not an error.
      void el.play().catch(() => undefined);
      refreshAutoAccent(win);
      return;
    }
    const frame = document.createElement("iframe");
    frame.className = "tp-video-embed";
    // Autoplay is requested in the URL; these permissions let a player that is
    // allowed to start also use fullscreen / PiP from its own controls.
    // `unload` opts the framed page back out of Chrome's unload deprecation
    // (default allowlist is now `()`), so its cleanup handlers run and the
    // console stays free of "[Violation] unload is not allowed" noise.
    frame.allow =
      "autoplay; fullscreen; picture-in-picture; encrypted-media; clipboard-write; unload";
    frame.allowFullscreen = true;
    frame.referrerPolicy = "no-referrer-when-downgrade";
    // A same-origin watch page (bilibili on bilibili.com) arrives with the
    // full site chrome around the player; crop the frame down to the player
    // once it exists, so the window is just the video.
    //
    // The clipping box must be built BEFORE the frame loads and the frame must
    // never move afterwards: reparenting an iframe reloads it. Moving it into
    // the crop box after the player mounted meant every load fired `load`
    // again, which mounted another crop box — an endless reload loop that
    // eventually left the crop box at 0×0, i.e. the black preview window.
    let cropBox: HTMLDivElement | undefined;
    if (video.isolateSelector) {
      cropBox = document.createElement("div");
      cropBox.className = "tp-crop";
      cropBox.style.position = "absolute";
      cropBox.style.overflow = "hidden";
      frame.style.position = "absolute";
      frame.style.border = "0";
      frame.style.display = "block";
      frame.style.width = `${CROP_LAYOUT_W}px`;
      frame.style.height = `${CROP_LAYOUT_H}px`;
      frame.style.transformOrigin = "0 0";
      cropBox.appendChild(frame);
      // Black surround: the letterbox around a 16:9 player should read as
      // video, not as page background (same choice as the direct-file player).
      win.body.style.background = "#000";
    }
    win.videoEl = undefined;
    win.iframe = frame;
    frame.addEventListener("focus", () => restack(win));
    if (cropBox) {
      const box = cropBox;
      const selector = video.isolateSelector!;
      setBodyContent(win, box);
      // A navigation (reload, in-page link) produces a fresh document, so the
      // previous poll/crop must become stale; the generation token does that.
      let generation = 0;
      frame.addEventListener("load", () => {
        const gen = ++generation;
        isolateFrameContent(frame, win.body, box, selector, () => gen === generation);
      });
    } else {
      setBodyContent(win, frame);
    }
    // Set the URL last: the frame is already styled, mounted and listening for
    // its load event before the first navigation starts.
    frame.src = video.src;
    refreshAutoAccent(win);
  }

  /** Layout size a cropped frame renders at: desktop territory, so the site
   *  keeps its normal layout with the player fully visible (a small viewport
   *  is what trips bilibili's floating mini-player). */
  const CROP_LAYOUT_W = 1600;
  const CROP_LAYOUT_H = 900;

  /** Crop a same-origin watch page down to its player WITHOUT touching the
   *  framed DOM: the frame renders at a fixed desktop layout size, then a
   *  CSS transform scales and shifts it until the player's rect fills the
   *  window's content box. Two earlier attempts mutated the framed page
   *  instead (hide the player's siblings; reparent the player onto <body>)
   *  and both fought bilibili's layout JS — the scroll-triggered mini-player
   *  fired and the video shrank to a small floating box. Transforms hit-test
   *  correctly, so the player's controls stay clickable. */
  function isolateFrameContent(
    frame: HTMLIFrameElement,
    body: HTMLElement,
    box: HTMLElement,
    selector: string,
    isCurrent: () => boolean,
  ) {
    // The framed page is a SPA, so the player mounts after the load event —
    // poll briefly and give up quietly (leaving the full page) if it never
    // does.
    const deadline = Date.now() + 15_000;
    const timer = setInterval(() => {
      if (!frame.isConnected || !isCurrent() || Date.now() > deadline) {
        clearInterval(timer);
        return;
      }
      let doc: Document | null = null;
      try {
        doc = frame.contentDocument;
      } catch {
        // Cross-origin frames refuse DOM access — keep the full page.
        clearInterval(timer);
        return;
      }
      if (!doc?.querySelector(selector)) return;
      clearInterval(timer);
      startCrop(frame, body, box, doc!, selector);
    }, 300);
  }

  function startCrop(
    frame: HTMLIFrameElement,
    body: HTMLElement,
    box: HTMLElement,
    doc: Document,
    selector: string,
  ) {
    const view = doc.defaultView;
    // The box and frame were assembled in renderVideo before the first load.
    // Do NOT move the frame here: reparenting an iframe reloads it, which
    // restarted the framed site and left this crop measuring a dead document
    // (the "video reloads to a black screen" bug). Sizing the frame is safe —
    // it only changes layout.
    frame.style.position = "absolute";
    frame.style.border = "0";
    frame.style.display = "block";
    frame.style.width = `${CROP_LAYOUT_W}px`;
    frame.style.height = `${CROP_LAYOUT_H}px`;
    frame.style.transformOrigin = "0 0";
    // Black surround: the letterbox around a 16:9 player should read as
    // video, not as page background (same choice as the direct-file player).
    body.style.background = "#000";
    // The frame is a lens, not a scrollable page: kill the inner scrollbars so
    // a wheel/trackpad over the video cannot scroll the watch page. The scroll
    // pin below would yank it back on every tick, and the crop visibly
    // shuddered while scrolling because the measured player rect changed
    // between scroll and the reset.
    const innerStyle = doc.createElement("style");
    innerStyle.textContent = "html, body { overflow: hidden !important; }";
    doc.head.append(innerStyle);

    // Walk open shadow roots too in case a player puts its <video> in one.
    const scanVideo = (root: Document | ShadowRoot): HTMLVideoElement | null => {
      const found = root.querySelector<HTMLVideoElement>("video");
      if (found) return found;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const nested = scanVideo(el.shadowRoot);
          if (nested) return nested;
        }
      }
      return null;
    };

    /** The picture area: the actual <video> once mounted (the #bilibili-player
     *  wrapper also holds the danmaku send bar below the picture, which is not
     *  the "just the video" window), falling back to the wrapper. */
    function targetRect(): DOMRect | null {
      const el = scanVideo(doc) ?? doc.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width >= 50 && r.height >= 50 ? r : null;
    }

    let watchedVideo: HTMLVideoElement | null = null;

    function currentDocument(): Document | null {
      try {
        return frame.contentDocument;
      } catch {
        return null;
      }
    }

    function apply() {
      // A navigation replaces contentDocument. The old ResizeObserver and
      // settle timers would otherwise keep measuring the detached document and
      // leave the crop stuck at 0×0.
      if (!frame.isConnected || currentDocument() !== doc) {
        observer.disconnect();
        attrObserver.disconnect();
        return;
      }
      const rect = targetRect();
      if (!view || !rect) return;
      // The box is absolutely positioned against the body's padding box; the
      // crop target is the content box, below the title strip.
      const head = parseFloat(getComputedStyle(body).paddingTop) || 0;
      const bw = body.clientWidth;
      const bh = body.clientHeight - head;
      if (bw <= 0 || bh <= 0) return;
      const scale = Math.min(bw / rect.width, bh / rect.height);
      const w = rect.width * scale;
      const h = rect.height * scale;
      box.style.left = `${(bw - w) / 2}px`;
      box.style.top = `${head + (bh - h) / 2}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
      frame.style.transform = `scale(${scale})`;
      frame.style.left = `${-rect.left * scale}px`;
      frame.style.top = `${-rect.top * scale}px`;
      // Follow the video's own box once it mounts (metadata can change the
      // aspect); the wrapper's observer alone never sees the video resizing.
      const vid = scanVideo(doc);
      if (vid && vid !== watchedVideo) {
        watchedVideo = vid;
        attrObserver.observe(vid, { attributes: true, attributeFilter: ["style"] });
      }
    }

    const observer = new ResizeObserver(apply);
    observer.observe(body);
    // The player's own JS re-sizes its box (inline style) as metadata arrives;
    // watch that attribute so the crop follows the new aspect instead of
    // waiting for a settle timer.
    const attrObserver = new MutationObserver(apply);
    const playerEl = doc.querySelector(selector);
    if (playerEl) attrObserver.observe(playerEl, { attributes: true, attributeFilter: ["style"] });
    if (view) {
      // The window's wheel events are already swallowed by the preview chrome,
      // but keep the framed page pinned to its top in case a key scrolls it —
      // the crop math assumes the player sits at its unscrolled offset. The
      // reset changes the player's rect, so re-apply the crop right after.
      view.addEventListener(
        "scroll",
        () => {
          if (view.scrollX !== 0 || view.scrollY !== 0) {
            view.scrollTo(0, 0);
            apply();
          }
        },
        { passive: true },
      );
      view.addEventListener("resize", apply);
    }
    // The player re-sizes asynchronously as metadata arrives (a portrait clip
    // flips the aspect), so re-measure a few times while it settles.
    for (const ms of [200, 800, 2000, 5000]) {
      setTimeout(() => {
        if (frame.isConnected && currentDocument() === doc) apply();
      }, ms);
    }
    apply();
  }

  function noticePipFailure(win: WindowInstance) {
    noticeBar.show("preview.pipFailed", win.lastPointer.x, win.lastPointer.y);
  }

  /** Native video PiP: the floating window is the browser's. The in-page
   *  preview collapses into the side bar while that PiP window is open (see
   *  syncPipMini) and is restored when the user leaves PiP. */
  async function toggleNativePip(win: WindowInstance) {
    const el = win.videoEl;
    if (!el) return;
    try {
      if (win.videoPipActive) {
        // The video may be inside a same-origin preview frame: its own
        // document owns the PiP session, so exit there.
        await (el.ownerDocument ?? document).exitPictureInPicture();
      } else {
        clearClose(win);
        await el.requestPictureInPicture();
      }
    } catch {
      noticePipFailure(win);
    }
    syncHeaderButtons(win);
  }

  /** Whole-window Document PiP, for cross-origin players.
   *
   *  We cannot call PiP on a `<video>` inside another origin's iframe, but
   *  Chromium lets us move the preview window itself into an always-on-top
   *  document. Moving a frame across documents reloads it, so an embedded
   *  player restarts once on the way out (and again on the way back); that is
   *  the price of floating a player we do not own.
   */
  async function toggleDocPip(win: WindowInstance) {
    if (win.docPipWindow) {
      // Exiting through our own toggle puts the window back on the page
      // (see restoreFromDocPip). Closing the floating PiP window any other
      // way is the user dismissing it — that ends the preview instead.
      win.docPipReturning = true;
      win.docPipWindow.close();
      return;
    }
    const api = documentPipApi();
    if (!api?.requestWindow) {
      noticePipFailure(win);
      return;
    }
    try {
      // Chrome's built-in "back to tab" button closes the PiP window exactly
      // like its close control (same pagehide, no way to tell them apart), so
      // hide it: our own PiP toggle is the explicit way back to the page.
      const pip = await api.requestWindow({
        width: 520,
        height: 320,
        disallowReturnToOpener: true,
      });
      if (win.closed) {
        pip.close();
        return;
      }
      win.docPipWindow = pip;
      clearClose(win);
      win.pipMiniAnchor = anchorOf(win);
      const doc = pip.document;
      doc.title = win.titleEl.textContent || "Prelook";
      const style = doc.createElement("style");
      style.textContent = `${PREVIEW_STYLE}\n${PIP_DOC_STYLE}`;
      doc.head.append(style);
      doc.body.className = "tp-pip-doc";
      doc.body.dataset.tpTheme = themeIsDark() ? "dark" : "light";
      // Escape is a close trigger in the main document, but the PiP document is
      // a separate window whose key events never reach the host page.
      doc.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !settings().closeOnEscape) return;
        event.preventDefault();
        closeWindow(win);
      });
      // Replace the host-viewport geometry with a full-bleed box. Only the
      // geometry properties are touched: the window's inline custom properties
      // (accent, surface, size tokens written by applyVisualVars) must survive,
      // or the PiP window would lose the user's chosen theme.
      const inline = win.root.style;
      win.pipSavedStyle = {
        left: inline.left,
        top: inline.top,
        right: inline.right,
        width: inline.width,
        height: inline.height,
        transform: inline.transform,
        opacity: inline.opacity,
      };
      inline.left = "0px";
      inline.top = "0px";
      inline.right = "auto";
      inline.width = "100%";
      inline.height = "100%";
      inline.transform = "none";
      inline.opacity = "1";
      win.root.classList.add("tp-in-pip");
      doc.body.append(win.root);
      win.hovered = false;
      syncOverlay();
      pip.addEventListener("pagehide", () => restoreFromDocPip(win));
      syncPipMini(win);
      syncHeaderButtons(win);
    } catch {
      win.docPipWindow = null;
      noticePipFailure(win);
    }
  }

  /** Move the preview back into the page once its PiP window is gone — but
   *  only when our own toggle button closed it. A PiP window the user closed
   *  directly (its own close control) ends the preview: resurrecting a page
   *  window after closing the floating one reads as the window "coming back". */
  function restoreFromDocPip(win: WindowInstance) {
    if (!win.docPipWindow) return;
    const returning = win.docPipReturning === true;
    win.docPipReturning = false;
    win.docPipWindow = null;
    win.root.classList.remove("tp-in-pip");
    removeMiniBar(win);
    if (win.closed || !returning) {
      // Closed while floating: the close path had no element to animate in the
      // host page. The PiP document is gone, so dropping the node is all that
      // is left to do. Same for a dismissed PiP window — tear the preview down.
      win.root.remove();
      if (!win.closed) closeWindow(win, false);
      return;
    }
    shadow.appendChild(win.root);
    const saved = win.pipSavedStyle;
    if (saved) {
      const style = win.root.style;
      style.left = saved.left;
      style.top = saved.top;
      style.right = saved.right;
      style.width = saved.width;
      style.height = saved.height;
      style.transform = saved.transform;
      style.opacity = saved.opacity;
      win.pipSavedStyle = undefined;
    }
    place(win);
    restack(win);
    syncOverlay();
    syncHeaderButtons(win);
  }

  function innerVideo(win: WindowInstance): HTMLVideoElement | null {
    let doc: Document | null = null;
    try {
      doc = win.iframe?.contentDocument ?? null;
    } catch {
      return null;
    }
    if (!doc) return null;
    // Bilibili's player is regular DOM behind #bilibili-player, but walk open
    // shadow roots too in case a player puts its <video> in one.
    const scan = (root: Document | ShadowRoot): HTMLVideoElement | null => {
      const found = root.querySelector<HTMLVideoElement>("video");
      if (found) return found;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          const nested = scan(el.shadowRoot);
          if (nested) return nested;
        }
      }
      return null;
    };
    return scan(doc);
  }

  /** Track a `<video>` (direct file or a same-origin frame's player) for the
   *  header's PiP state, binding the enter/leave listeners once per element. */
  function bindVideoPip(win: WindowInstance, el: HTMLVideoElement) {
    win.videoEl = el;
    if (boundVideos.has(el)) return;
    boundVideos.add(el);
    el.addEventListener("enterpictureinpicture", () => {
      if (win.videoEl !== el) return;
      win.videoPipActive = true;
      win.pipMiniAnchor ??= anchorOf(win);
      syncPipMini(win);
      syncHeaderButtons(win);
    });
    el.addEventListener("leavepictureinpicture", () => {
      if (win.videoEl !== el) return;
      win.videoPipActive = false;
      syncPipMini(win);
      restack(win);
      syncHeaderButtons(win);
    });
  }

  function togglePip(win: WindowInstance) {
    const video = win.video;
    if (!video || win.closed) return;
    if (video.kind === "file") {
      void toggleNativePip(win);
      return;
    }
    // A same-origin watch page (bilibili on bilibili.com) exposes a real
    // <video>: float THAT with the native video PiP. Moving the window into a
    // Document PiP window makes the browser reload the frame (it is a
    // cross-document move), which restarts and pauses the video — the native
    // path never touches the iframe, so playback continues.
    if (video.isolateSelector) {
      const inner = innerVideo(win);
      if (inner) {
        bindVideoPip(win, inner);
        void toggleNativePip(win);
        return;
      }
    }
    void toggleDocPip(win);
  }

  /** The resolved theme, for the standalone PiP document which has no
   *  `data-tp-theme` host attribute to inherit. */
  function themeIsDark(): boolean {
    const theme = settings().theme;
    if (theme === "light") return false;
    if (theme === "dark") return true;
    try {
      return matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
      return false;
    }
  }

  /** Recompute a window's cached "auto" accent and repaint with it. A no-op under
   *  every manual theme, so nothing here costs a user who never picked auto. */
  function refreshAutoAccent(win: WindowInstance) {
    const s = settings();
    if (windowPreset(s).id !== "auto") return;
    const source = autoSource(win);
    win.autoAccent = (source ? extractPageAccent(source) : null) ?? extractHostAccent() ?? null;
    applyWindowTheme(win.root, windowPreset(s), windowAccent(s, win));
  }

  function fallbackToReader(win: WindowInstance) {
    // A translation site is an app, not an article: reader mode would render the
    // app's own chrome as the "content", so those windows fail honestly instead.
    if (win.translate) return showError(win);
    const result = win.fetchResult;
    if (!result?.html) return showError(win);
    const reader = extractReaderContent(result.html, result.finalUrl ?? win.url);
    if (!reader) return showError(win);
    setBodyContent(win, renderReaderInto(reader, deps.i18n, win.url));
    win.readerBadge.textContent = deps.i18n.t("preview.readerBadge");
    win.readerBadge.classList.add("tp-show");
    win.iframe = undefined;
    // Reader mode has no frame to read, so the accent comes from the markup.
    refreshAutoAccent(win);
  }

  /** `messageKey` lets a window explain *why* nothing rendered; the action is
   *  always the same hand-off to a real tab. */
  function showError(win: WindowInstance, messageKey = "preview.failed") {
    const box = document.createElement("div");
    box.className = "tp-error";
    const span = document.createElement("span");
    span.textContent = deps.i18n.t(messageKey);
    const btn = document.createElement("button");
    btn.textContent = deps.i18n.t("preview.openTab");
    btn.addEventListener("click", () => {
      void browser.runtime.sendMessage({ type: "prelook:openTab", url: win.url });
      closeWindow(win);
    });
    box.append(span, btn);
    setBodyContent(win, box);
  }

  /** A language code as the user would read it ("英语"), falling back to the raw
   *  code when the platform cannot name it. */
  function langLabel(code: string): string {
    try {
      const ui = browser.i18n.getUILanguage();
      const name = new Intl.DisplayNames([ui], { type: "language" }).of(code);
      if (name && name.toLowerCase() !== code.toLowerCase()) return name;
    } catch {
      /* no DisplayNames / unknown code — show what we got */
    }
    return code;
  }

  /** Render an inline translation as our own card: source on top, result below,
   *  then the detected language and the escape hatch to the real site. */
  function renderTranslation(win: WindowInstance, source: string, result: string, detected?: string) {
    const box = document.createElement("div");
    box.className = "tp-trans";
    const src = document.createElement("div");
    src.className = "tp-trans-src";
    src.textContent = source;
    const dst = document.createElement("div");
    dst.className = "tp-trans-dst";
    dst.textContent = result;
    const meta = document.createElement("div");
    meta.className = "tp-trans-meta";
    if (detected) {
      const lang = document.createElement("span");
      lang.textContent = deps.i18n.t("translate.detected", { lang: langLabel(detected) });
      meta.append(lang);
    }
    const btn = document.createElement("button");
    btn.textContent = deps.i18n.t("preview.openTab");
    btn.addEventListener("click", () => {
      void browser.runtime.sendMessage({ type: "prelook:openTab", url: win.url });
    });
    meta.append(btn);
    box.append(src, dst, meta);
    setBodyContent(win, box);
    win.iframe = undefined;
    // No frame and no fetched markup to sample, so "auto" falls back to the
    // host page's colour — the same path the error card is on.
    refreshAutoAccent(win);
  }

  /** The inline path: ask the background for the translation and render it. The
   *  request is a small JSON GET, so it is not dropped by power saving the way
   *  the page preflight is — without it this window would have nothing to show. */
  async function loadTranslation(win: WindowInstance, req: { text: string; to: string }) {
    let reply: TranslateReply | undefined;
    try {
      reply = (await browser.runtime.sendMessage({
        type: "prelook:translate",
        text: req.text,
        to: req.to,
      })) as TranslateReply | undefined;
    } catch {
      reply = undefined;
    }
    if (win.closed) return;
    if (!reply?.ok || !reply.translated) {
      // The engine's page cannot be framed, so there is no iframe to fall back
      // to: say so and hand off to a real tab.
      showError(win, "translate.failed");
      return;
    }
    renderTranslation(win, req.text, reply.translated, reply.sourceLang);
  }

  async function loadFlow(win: WindowInstance) {
    // A video link is rendered from its URL alone: no fetch, no embed probe and
    // no reader fallback (a player page read as an article is meaningless).
    if (win.video) {
      renderVideo(win, win.video);
      return;
    }
    // An inline translation has no page to embed at all — it renders the API
    // result, so it skips the whole fetch/embed decision tree.
    if (win.inlineTranslate) {
      await loadTranslation(win, win.inlineTranslate);
      return;
    }
    // Maximum power saving drops the preflight: nothing is fetched in the
    // background, so no title/favicon and no reader fallback — the iframe is
    // embedded blind, and a site that refuses to be framed just fails.
    if (deps.getPower().level === "max") {
      renderIframe(win);
      return;
    }
    let reply: FetchReply | undefined;
    try {
      reply = (await browser.runtime.sendMessage({
        type: "prelook:fetch",
        url: win.url,
      })) as FetchReply | undefined;
    } catch {
      reply = undefined;
    }
    if (win.closed) return;
    win.fetchResult = reply;
    if (reply?.title) win.titleEl.textContent = reply.title;
    updateMiniBarText(win);
    if (reply?.favicon) {
      win.faviconEl.src = reply.favicon;
      win.faviconEl.classList.remove("tp-hide");
      win.faviconEl.onerror = () => win.faviconEl.classList.add("tp-hide");
    }
    // The history entry was written when the window opened with just the
    // hostname; upgrade it now that the real title/icon are known. Skipped with
    // history off: there is no entry to upgrade.
    if ((reply?.title || reply?.favicon) && settings().historyEnabled) {
      void updateHistoryMeta(win.url, reply.title, reply.favicon);
    }
    // Under "auto", tint the window from the fetched markup right away: the
    // skeleton is on screen for a second or two and reading it as the target's
    // colour costs nothing extra now that the HTML is in hand.
    if (reply?.html) refreshAutoAccent(win);
    if (reply && !reply.canEmbed) {
      // Google Translate answers with `X-Frame-Options: SAMEORIGIN`, so a
      // translation window has to say "this site refuses to be framed" and offer
      // the real tab — extracting the page instead would show a translator UI's
      // own chrome as if it were an article.
      if (win.translate) showError(win, "preview.embedBlocked");
      else if (reply.html) fallbackToReader(win);
      else showError(win);
      return;
    }
    // Embeddable — or probe failed and the iframe attempt is the better guess.
    renderIframe(win);
  }

  function refreshTitlesAndBadges() {
    for (const win of windows) syncHeaderButtons(win);
  }

  function open(info: AnchorInfo) {
    const existing = find(info.url);
    if (existing) {
      if (info.sidebar !== undefined) existing.sidebar = info.sidebar;
      existing.manualPosition = false;
      existing.lastPointer = info.pointer;
      // Same as the creation path: a remembered box wins over the default
      // corner, so re-focusing does not teleport the window away from where
      // the site's user left it. A window floating in PiP owns its own geometry.
      if (
        !existing.docPipWindow &&
        settings().rememberWindowGeom &&
        positionOf(existing) !== "sidebar"
      ) {
        applyRememberedGeom(existing);
      }
      place(existing);
      restack(existing);
      keep(info.url);
      return;
    }
    const max = Math.max(1, deps.getMaxWindows());
    while (windows.filter((w) => !w.closed).length >= max) {
      // Pinned windows are never evicted, and neither is one the user is
      // watching in picture-in-picture; if every slot is one of those, the new
      // preview is skipped rather than dropping something the user asked to keep.
      const victim = windows.find((w) => !w.closed && !w.pinned && !pipActive(w));
      if (!victim) {
        noticeBar.show("preview.pinLimit", info.pointer.x, info.pointer.y, { max });
        return;
      }
      closeWindow(victim);
    }

    const s = settings();
    // Decide the media layout before any DOM exists: a video link never goes
    // through the fetch / embed / reader decision tree (see loadFlow). The
    // host page's hostname lets bilibili links on bilibili.com itself resolve
    // to the real watch page, so the preview carries the login session (see
    // parseVideoLink).
    const video = s.videoPreview ? parseVideoLink(info.url, window.location.hostname) : null;
    const root = document.createElement("div");
    root.className = "tp-win";
    // Allows pulling keyboard focus off an embedded iframe and onto the window
    // chrome (see the mousedown handler below).
    root.tabIndex = -1;
    applyWindowTheme(root, windowPreset(s), windowAccent(s));
    root.style.setProperty("--tp-w", cssSize(s, s.sizeUnit === "px" ? s.widthPx : s.width));
    root.style.setProperty("--tp-h", cssSize(s, s.sizeUnit === "px" ? s.heightPx : s.height));
    root.classList.toggle("tp-nofrost", frostDisabled());

    const head = document.createElement("div");
    head.className = "tp-head";
    // One liquid-glass title bar: the title group on the left doubles as the
    // drag handle, the pin and the action buttons sit flush right (see
    // .tp-head in CSS).
    const headInfo = document.createElement("div");
    headInfo.className = "tp-head-info";
    const headPin = document.createElement("div");
    headPin.className = "tp-head-pin";
    const headActions = document.createElement("div");
    headActions.className = "tp-head-actions";
    const favicon = document.createElement("img");
    favicon.className = "tp-favicon tp-hide";
    favicon.alt = "";
    const titleEl = document.createElement("span");
    titleEl.className = "tp-title";
    // A known player gets its brand name ("YouTube") rather than the bare host;
    // direct media files keep the hostname like every other preview.
    titleEl.textContent =
      video?.kind === "embed" ? video.site : safeHostname(info.url);
    const riskBadge = document.createElement("span");
    riskBadge.className = "tp-badge tp-risk";
    const readerBadge = document.createElement("span");
    readerBadge.className = "tp-badge";
    const pinBtn = document.createElement("button");
    pinBtn.className = "tp-btn tp-pin";
    pinBtn.dataset.act = "pin";
    pinBtn.type = "button";
    pinBtn.innerHTML = PIN_ICON;
    const reloadBtn = document.createElement("button");
    reloadBtn.className = "tp-btn";
    reloadBtn.dataset.act = "reload";
    reloadBtn.type = "button";
    reloadBtn.innerHTML = RELOAD_ICON;
    const openBtn = document.createElement("button");
    openBtn.className = "tp-btn";
    openBtn.dataset.act = "open";
    openBtn.type = "button";
    openBtn.innerHTML = OPEN_ICON;
    const closeBtn = document.createElement("button");
    closeBtn.className = "tp-btn";
    closeBtn.dataset.act = "close";
    closeBtn.type = "button";
    closeBtn.innerHTML = CLOSE_ICON;
    // The PiP control exists only for video windows whose browser can actually
    // float them — a permanently failing button would be worse than no button.
    let pipBtn: HTMLButtonElement | undefined;
    if (video && pipSupported(video)) {
      pipBtn = document.createElement("button");
      pipBtn.className = "tp-btn tp-pip-btn";
      pipBtn.dataset.act = "pip";
      pipBtn.type = "button";
      pipBtn.innerHTML = PIP_ICON;
    }
    headInfo.append(favicon, titleEl, riskBadge, readerBadge);
    headPin.append(pinBtn);
    headActions.append(...(pipBtn ? [pipBtn] : []), reloadBtn, openBtn, closeBtn);
    head.append(headInfo, headPin, headActions);

    const grip = document.createElement("div");
    grip.className = "tp-resize";
    const body = document.createElement("div");
    body.className = "tp-body";
    body.appendChild(skeletonEl());
    root.append(head, body, grip);

    const win: WindowInstance = {
      id: nextId++,
      url: info.url,
      root,
      body,
      titleEl,
      faviconEl: favicon,
      readerBadge,
      riskBadge,
      headEl: head,
      closed: false,
      manualPosition: false,
      sidebar: info.sidebar,
      translate: info.translate === true,
      inlineTranslate: info.inlineTranslate,
      video: video ?? undefined,
      pipBtnEl: pipBtn,
      hovered: false,
      // Auto-pin is applied when a window is created, not to windows that are
      // already open: pinning everything on a settings change could hit the
      // window cap and stop new previews from opening.
      risk: info.risk,
      // `undefined` = "not worked out yet"; left unset so the first paint of the
      // window (skeleton) uses the host page's colour and the real content can
      // still refine it once the frame or the fetched HTML has arrived.
      autoAccent: undefined,
      pinned: settings().autoPin,
      pinBtnEl: pinBtn,
      reloadBtnEl: reloadBtn,
      openBtnEl: openBtn,
      closeBtnEl: closeBtn,
      lastPointer: info.pointer,
    };
    syncHeaderButtons(win);

    // Scrolling inside a preview must not disturb the host page: the wheel
    // default would scroll the document under the window (and with
    // closeOnScroll, dismiss the very window being read). The reader pane is
    // the only scrollable part we own and contains its own bounds via
    // `overscroll-behavior`; everywhere else in the window the gesture is
    // swallowed. Wheel events over the iframe go to the framed document itself
    // and never reach this listener.
    root.addEventListener(
      "wheel",
      (e) => {
        const target = e.target as Element | null;
        if (target?.closest?.(".tp-reader")) return;
        e.preventDefault();
      },
      { passive: false },
    );
    // Focus (chrome, reader pane or a focused iframe) is the stacking order:
    // the CSS also lifts `.tp-win:focus-within` above its siblings, so even a
    // click inside an already-focused iframe wins over a newer window.
    root.addEventListener("focusin", () => restack(win));
    root.addEventListener("mousedown", () => {
      restack(win);
      // Key events from a focused cross-origin iframe never reach the host
      // document, so Escape couldn't close it. Clicking the window chrome pulls
      // focus back to the root (the iframe itself never receives this event).
      root.focus();
    });
    root.addEventListener("mouseover", () => {
      win.hovered = true;
      syncOverlay();
      keep(info.url);
    });
    root.addEventListener("mouseout", (e) => {
      // releasing happens on the page side; only cancel while inside the window
      const related = e.relatedTarget as Node | null;
      if (!related || !root.contains(related)) {
        win.hovered = false;
        syncOverlay();
        releaseExcept(null);
      }
    });
    head.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest?.("[data-act]") as HTMLElement | null;
      if (!btn) return;
      if (btn.dataset.act === "close") closeWindow(win);
      else if (btn.dataset.act === "pin") setPinned(win, !win.pinned);
      else if (btn.dataset.act === "pip") togglePip(win);
      else if (btn.dataset.act === "reload") {
        // Re-runs fetch + render for this window: a fresh iframe navigation, or
        // a re-extract when the window is in reader mode.
        if (win.loadTimer) {
          clearTimeout(win.loadTimer);
          win.loadTimer = undefined;
        }
        // The old player may be in native PiP; removing it and forgetting the
        // references lets the browser exit PiP before the new frame mounts.
        win.videoEl = undefined;
        win.videoPipActive = false;
        win.iframe = undefined;
        setBodyContent(win, skeletonEl());
        void loadFlow(win);
      } else if (btn.dataset.act === "open") {
        // Handing off to a real tab ends this preview: the user asked for the
        // page itself, so the window has done its job. Pinned or not — this is
        // an explicit click on this window, not one of the automatic closes
        // that `pinned` exists to survive.
        void browser.runtime.sendMessage({ type: "prelook:openTab", url: win.url });
        closeWindow(win);
      }
    });
    // Double-click anywhere on the bar (the title group is also the drag
    // handle, but a drag that never moved leaves the click pair intact) to jump
    // back to the top of a long reader/translation pane.
    head.addEventListener("dblclick", (e) => {
      if ((e.target as HTMLElement).closest?.("[data-act]")) return;
      scrollToTop(win);
    });

    if (positionOf(win) !== "sidebar") {
      let startX = 0;
      let startY = 0;
      let origX = 0;
      let origY = 0;
      let dragging = false;
      // The title group is the handle: it flex-grows to fill the bar's left
      // side, so grabbing any empty stretch of the title bar moves the window,
      // while the pin/action groups stay free for their buttons.
      headInfo.style.cursor = "grab";
      headInfo.addEventListener("pointerdown", (e) => {
        // The PiP document already owns the window geometry; dragging the bar
        // there would write host-viewport pixels that make no sense on return.
        if (win.docPipWindow) return;
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        const rect = root.getBoundingClientRect();
        origX = rect.left;
        origY = rect.top;
        headInfo.setPointerCapture(e.pointerId);
      });
      headInfo.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        win.manualPosition = true;
        root.style.left = `${Math.max(0, origX + e.clientX - startX)}px`;
        root.style.top = `${Math.max(0, origY + e.clientY - startY)}px`;
        root.style.right = "auto";
      });
      headInfo.addEventListener("pointerup", () => {
        if (!dragging) return;
        dragging = false;
        // manualPosition is only set once the pointer actually moved, so a
        // plain click on the title bar does not rewrite (or LRU-bump) memory.
        if (win.manualPosition) saveHostGeom(win);
      });

      // Corner grip: resizes this window only; the size is kept per window so a
      // later `place()` (settings change, viewport resize) still fits it on screen.
      let rzX = 0;
      let rzY = 0;
      let rzW = 0;
      let rzH = 0;
      let resizing = false;
      grip.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        resizing = true;
        rzX = e.clientX;
        rzY = e.clientY;
        // Layout size, not the visual rect: while the entrance zoom is still
        // running a transform makes getBoundingClientRect report a smaller box.
        rzW = root.offsetWidth;
        rzH = root.offsetHeight;
        root.classList.add("tp-resizing");
        grip.setPointerCapture?.(e.pointerId);
      });
      grip.addEventListener("pointermove", (e) => {
        if (!resizing) return;
        const w = Math.round(
          Math.min(Math.max(MIN_RESIZE_W, rzW + e.clientX - rzX), innerWidth - 16),
        );
        const h = Math.round(
          Math.min(Math.max(MIN_RESIZE_H, rzH + e.clientY - rzY), innerHeight - 16),
        );
        win.manualSize = { w, h };
        root.style.width = `${w}px`;
        root.style.height = `${h}px`;
      });
      const endResize = (e: PointerEvent) => {
        if (!resizing) return;
        resizing = false;
        root.classList.remove("tp-resizing");
        grip.releasePointerCapture?.(e.pointerId);
        saveHostGeom(win);
      };
      grip.addEventListener("pointerup", endResize);
      grip.addEventListener("pointercancel", endResize);
    }

    shadow.appendChild(root);
    windows.push(win);
    restack(win);
    // A hand-placed box from an earlier visit to this site beats the generic
    // position/size settings — that is the whole point of remembering it.
    if (s.rememberWindowGeom && positionOf(win) !== "sidebar") applyRememberedGeom(win);
    place(win);
    syncOverlay();
    // Remember the opening for the panel's history tab (newest first, deduped
    // by URL). Re-focusing an existing window is not a new preview, so only
    // this creation path records — and nothing records at all once the user
    // turned history off.
    if (s.historyEnabled) {
      // A known player has a recognisable name ("YouTube"); direct files only
      // have their host, like any other preview.
      void recordHistory({
        url: info.url,
        title: video?.kind === "embed" ? video.site : safeHostname(info.url),
        time: Date.now(),
      });
    }
    // Two frames: let the transparent state land before arming the fade.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => root.classList.add("tp-in"));
    });
    void loadFlow(win);
  }

  function applySettings(s: PrelookSettings) {
    applyVisualVars();
    syncOverlay();
    if (!s.highlightLinks) highlight.link(null);
    for (const win of windows) {
      // A window in a PiP document is laid out by that document; re-applying
      // remembered host geometry here would fight its full-bleed box.
      if (win.docPipWindow) continue;
      // A settings change re-places every window (the size/position settings may
      // have just changed), which would drop a hand-placed box. Re-apply the
      // remembered one so tweaking an unrelated setting does not disturb a
      // window the site's user positioned on purpose.
      win.manualPosition = false;
      if (s.rememberWindowGeom && positionOf(win) !== "sidebar") applyRememberedGeom(win);
      place(win);
    }
    refreshTitlesAndBadges();
    placePipMiniBars();
  }

  /** Power state changed (setting, battery or the OS preference): the two effects
   *  it gates are the backdrop and the link frame. Windows stay where they are —
   *  a battery event must not re-place a window the user dragged. */
  function applyPower() {
    applyVisualVars();
    syncOverlay();
    if (deps.getPower().level === "max") highlight.link(null);
  }

  /** Percentage sizes change with the viewport, so re-run the layout on resize
   *  (positions are computed in pixels and would otherwise drift off-screen). */
  function onViewportResize() {
    for (const win of windows) if (!win.manualPosition) place(win);
    placePipMiniBars();
    highlight.place();
  }
  /** Clicking into an iframe does not bubble pointer events into this document.
   *  The frame's own focus event normally lifts its window; re-check after the
   *  window blur as a fallback for focus changes the event order can hide. */
  function onWindowBlur() {
    setTimeout(() => {
      const win = focusedWindow();
      if (win) restack(win);
    }, 0);
  }
  /** Scrolling moves the link under a still pointer: follow it. Windows stay
   *  where they were — a preview you are reading must not scroll away. */
  function onScroll() {
    highlight.place();
    if (settings().closeOnScroll) dismissUnpinned();
  }
  window.addEventListener("resize", onViewportResize);
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("blur", onWindowBlur);

  /** Escape is one of the configurable close triggers (see "Close triggers"
   *  in settings): capture phase so the page's own handlers do not swallow it
   *  first, and it stays a no-op while disabled or when every window is pinned.
   *  `repeat` is ignored so a held key closes one window per press. */
  function onKeydown(e: KeyboardEvent) {
    if (e.key !== "Escape" || e.repeat) return;
    if (!settings().closeOnEscape) return;
    const win = closableTopWindow();
    if (!win) return;
    e.preventDefault();
    closeWindow(win);
  }
  window.addEventListener("keydown", onKeydown, true);

  function destroy() {
    window.removeEventListener("resize", onViewportResize);
    window.removeEventListener("scroll", onScroll, { capture: true });
    window.removeEventListener("keydown", onKeydown, true);
    window.removeEventListener("blur", onWindowBlur);
    noticeBar.clear();
    for (const win of [...windows]) {
      if (win.fadeTimer) clearTimeout(win.fadeTimer);
      closeWindow(win, false);
    }
  }

  /** Frame the hovered link. Called on every link hover; the setting decides
   *  whether anything is drawn. */
  function highlightLink(anchor: Element | null) {
    highlight.link(anchor && settings().highlightLinks ? anchor : null);
  }

  applyVisualVars();

  return {
    open,
    keep,
    releaseExcept,
    startProgress: (x, y, durationMs) => progress.start(x, y, durationMs),
    cancelProgress: () => progress.cancel(),
    highlightLink,
    dismissUnpinned,
    notice: (key, x, y, params) => noticeBar.show(key, x, y, params),
    applySettings,
    applyPower,
    destroy,
  };
}

/** A point inside a box, as a transform-origin percentage (clamped, so a pointer
 *  outside the window still yields a usable corner). */
function originPercent(offset: number, size: number): number {
  return Math.min(100, Math.max(0, (offset / size) * 100));
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Vertical mini bar height used for stacking until layout reports the real one. */
const MINI_BAR_FALLBACK_H = 180;

/** Black or white ink for a coloured surface, picked by WCAG relative
 *  luminance so a light custom bar colour still keeps its label readable. */
function contrastInk(color: string): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match?.[1]) return "#fff";
  const value = parseInt(match[1], 16);
  const channel = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const r = channel((value >> 16) & 255);
  const g = channel((value >> 8) & 255);
  const b = channel(value & 255);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.52 ? "#10203a" : "#fff";
}
