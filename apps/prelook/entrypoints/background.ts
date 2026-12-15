import { translate } from "@/utils/i18n";
import {
  addSiteRule,
  isSiteAllowed,
  mergeSettings,
  removeRulesCovering,
  settingsItem,
  type PrelookSettings,
} from "@/utils/storage";
import { stripTracking } from "@/utils/tracking";
import { translateText } from "@/utils/translate";

interface FetchPreviewResult {
  ok: boolean;
  /** Whether the target may be embedded by the requesting page's origin */
  canEmbed: boolean;
  finalUrl?: string;
  title?: string;
  description?: string;
  favicon?: string;
  html?: string;
  error?: string;
}

const FETCH_TIMEOUT_MS = 12_000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;

/**
 * Decide whether `target` allows being framed by `hostOrigin` based on the
 * response headers, mirroring what the browser would do for an <iframe>.
 */
function embedAllowed(headers: Headers, hostOrigin: string): boolean {
  const xfo = headers.get("x-frame-options")?.toUpperCase();
  if (xfo) {
    if (xfo === "DENY" || xfo === "SAMEORIGIN") {
      const targetOrigin = headers.get("x-prelook-origin");
      if (!targetOrigin || targetOrigin !== hostOrigin) return false;
    } else if (xfo.startsWith("ALLOW-FROM")) {
      const from = xfo.slice("ALLOW-FROM".length).trim();
      if (from !== hostOrigin) return false;
    }
  }
  const csp = headers.get("content-security-policy") ?? "";
  for (const directive of csp.split(";")) {
    const parts = directive.trim().split(/\s+/);
    if (parts[0]?.toLowerCase() !== "frame-ancestors") continue;
    const sources = parts.slice(1);
    if (sources.includes("*")) return true;
    if (sources.includes("'none'")) return false;
    const hostHost = hostOrigin.replace(/^\w+:\/\//, "");
    const matches = sources.some((s) => {
      if (s === "'self'") return false; // 'self' is the target itself, not the host page
      if (s.startsWith("*.")) return hostHost.endsWith(s.slice(2)) || hostHost === s.slice(2);
      if (s.includes("://")) return s.replace(/\/.*$/, "") === hostOrigin;
      return hostHost === s.replace(/\/.*$/, "");
    });
    return matches;
  }
  return true;
}

function matchRe(html: string, re: RegExp): string | undefined {
  return re.exec(html)?.[1]?.trim() || undefined;
}

function extractMeta(html: string, finalUrl: string) {
  const title =
    matchRe(html, /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ??
    matchRe(html, /<title[^>]*>([^<]*)<\/title>/i);
  const description =
    matchRe(html, /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ??
    matchRe(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
  let favicon = matchRe(
    html,
    /<link[^>]+rel=["'](?:shortcut )?icon["'][^>]+href=["']([^"']+)["']/i,
  );
  if (favicon) {
    try {
      favicon = new URL(favicon, finalUrl).href;
    } catch {
      favicon = undefined;
    }
  }
  favicon ??= new URL("/favicon.ico", finalUrl).href;
  return { title, description, favicon };
}

async function fetchPreview(url: string, hostOrigin: string): Promise<FetchPreviewResult> {
  if (!/^https?:/i.test(url)) return { ok: false, canEmbed: false, error: "unsupported-url" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      credentials: "omit",
      redirect: "follow",
    });
    // Reconstruct the pre-request embed decision. XFO/SAMEORIGIN compares
    // against the final origin after redirects; res.url gives us that.
    const headers = new Headers(res.headers);
    if (headers.get("x-frame-options")?.toUpperCase() === "SAMEORIGIN") {
      try {
        headers.set("x-prelook-origin", new URL(res.url).origin);
      } catch {
        /* ignore */
      }
    }
    const canEmbed = embedAllowed(headers, hostOrigin);

    const contentType = res.headers.get("content-type") ?? "";
    let html: string | undefined;
    if (contentType.includes("text/html")) {
      const text = await res.text();
      html = text.length > MAX_HTML_BYTES ? text.slice(0, MAX_HTML_BYTES) : text;
    }
    const meta = html ? extractMeta(html, res.url) : {};
    return {
      ok: res.ok,
      canEmbed,
      finalUrl: res.url,
      html,
      error: res.ok ? undefined : `http-${res.status}`,
      ...meta,
    };
  } catch (error) {
    // Network failure: still attempt an iframe, the page may block bots.
    return { ok: false, canEmbed: true, error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

const MENU_ROOT = "prelook-root";
const MENU_POPUP = "prelook-open-popup";
const MENU_SIDEBAR = "prelook-open-sidebar";
const MENU_TOGGLE_SITE = "prelook-toggle-site";

/** Rebuilds must never overlap: startup and onInstalled can fire in the same
 *  install tick, and two interleaved removeAll/create sequences make the second
 *  create collide on the same ids ("Cannot create item with duplicate id"). */
let menuQueue: Promise<void> = Promise.resolve();

/** Chrome does not localise context-menu titles on its own, so they are read
 *  from `browser.i18n` here. The native API follows the browser UI language and
 *  cannot change within a session, so nothing needs to trigger a rebuild on a
 *  settings change — only install/update does. */
async function setupContextMenus() {
  const t = (key: string) => translate(key);
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: MENU_ROOT,
    title: t("menu.root"),
    contexts: ["link"],
  });
  browser.contextMenus.create({
    id: MENU_POPUP,
    parentId: MENU_ROOT,
    title: t("menu.popup"),
    contexts: ["link"],
  });
  browser.contextMenus.create({
    id: MENU_SIDEBAR,
    parentId: MENU_ROOT,
    title: t("menu.sidebar"),
    contexts: ["link"],
  });
  // Top-level item so it shows on any right-click — on links (`link`) and on
  // the page itself (`page`).
  browser.contextMenus.create({
    id: MENU_TOGGLE_SITE,
    title: t("menu.disableSite"),
    contexts: ["page", "link"],
  });
}

function rebuildContextMenus(): Promise<void> {
  menuQueue = menuQueue.then(setupContextMenus, setupContextMenus);
  return menuQueue;
}

/**
 * One click on the context menu's site item.
 *
 * "Disable" is not always "add a rule": with the panel in allowlist mode a site
 * is off precisely when it is *not* listed, so disabling removes the rules that
 * cover it, and enabling adds its host. With rules off, disabling first enters
 * blocklist mode — otherwise the click would do nothing at all.
 */
function toggleSiteRule(
  rules: Pick<PrelookSettings, "siteRuleMode" | "siteList">,
  hostname: string,
  path: string,
): Pick<PrelookSettings, "siteRuleMode" | "siteList"> {
  const mode = rules.siteRuleMode === "off" ? "blocklist" : rules.siteRuleMode;
  const allowed = isSiteAllowed(rules, hostname, path);
  // blocklist + allowed = disable (add); blocklist + blocked = enable (remove);
  // allowlist + allowed = disable (remove); allowlist + blocked = enable (add).
  const add = allowed === (mode === "blocklist");
  const siteList = add
    ? addSiteRule(rules.siteList, hostname)
    : removeRulesCovering(rules.siteList, hostname, path);
  return { siteRuleMode: mode, siteList };
}

/**
 * Clicking the toolbar icon must open the settings panel. Chrome/Edge declare
 * that as a behaviour rather than a handler — while it is set, `action.onClicked`
 * never fires. Firefox knows nothing about `sidePanel`: there the click is ours
 * to handle, and in MV2 it arrives on `browserAction` instead of `action`.
 */
function bindIconToPanel() {
  // `sidebarAction` is Firefox-only and absent from the shared type surface, so
  // every API here is read off a widened view and probed at runtime.
  const apis = browser as unknown as {
    browserAction?: typeof browser.action;
    sidePanel?: typeof browser.sidePanel;
    sidebarAction?: { open: () => Promise<void> };
  };
  void apis.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
  const sidebarAction = apis.sidebarAction;
  if (!sidebarAction) return;
  (apis.browserAction ?? browser.action).onClicked.addListener(() => {
    void sidebarAction.open().catch(() => undefined);
  });
}

export default defineBackground(() => {
  bindIconToPanel();
  void rebuildContextMenus();
  browser.runtime.onInstalled.addListener(() => void rebuildContextMenus());

  // Keep a synchronous copy of the site rule settings so onShown (Chrome) can
  // decide the menu title *before* the popup renders — that event does not wait
  // for promises, so awaiting settingsItem.getValue() would always be one tick
  // late. Only the two rule fields are cached: this is read on every menu open,
  // and copying the whole settings blob would be wasted work.
  let cachedSiteRules: Pick<PrelookSettings, "siteRuleMode" | "siteList"> = {
    siteRuleMode: "off",
    siteList: [],
  };
  const syncCache = (stored: Partial<PrelookSettings> | undefined) => {
    const s = mergeSettings(stored);
    cachedSiteRules = { siteRuleMode: s.siteRuleMode, siteList: s.siteList };
  };
  void settingsItem.getValue().then(syncCache);
  void settingsItem.watch(syncCache);

  browser.contextMenus.onClicked.addListener((info, tab) => {
    // Toggle-site works on both page and link contexts; everything below is link-only.
    if (info.menuItemId === MENU_TOGGLE_SITE) {
      const url = tab?.url;
      if (!url || !/^https?:/i.test(url)) return;
      let page: URL;
      try {
        page = new URL(url);
      } catch {
        return;
      }
      const hostname = page.hostname;
      const path = page.pathname + page.search;
      const wasAllowed = isSiteAllowed(cachedSiteRules, hostname, path);
      const next = toggleSiteRule(cachedSiteRules, hostname, path);
      // Update the local cache immediately so a fast second click / onShown
      // sees the new state before the storage write resolves.
      cachedSiteRules = next;
      // Read the full settings blob first so only the two rule fields change.
      void settingsItem
        .getValue()
        .then((stored) => settingsItem.setValue({ ...mergeSettings(stored), ...next }))
        .then(() =>
          browser.contextMenus
            .update(MENU_TOGGLE_SITE, {
              title: translate(wasAllowed ? "menu.disableSite" : "menu.enableSite"),
            })
            .catch(() => undefined),
        );
      return;
    }
    const sidebar = info.menuItemId === MENU_SIDEBAR;
    if (!sidebar && info.menuItemId !== MENU_POPUP) return;
    const url = info.linkUrl;
    if (!url || tab?.id == null) return;
    // The content script owns the preview UI; it resolves the anchor itself.
    void browser.tabs
      .sendMessage(tab.id, { type: "prelook:preview", url, sidebar })
      .catch(() => undefined);
  });

  // Chrome-only: refresh the menu item title every time the context menu opens,
  // so it reads "Enable" vs. "Disable" based on the *current* tab. Firefox has
  // no onShown event — it keeps whatever title setupContextMenus() last wrote.
  // cachedSiteRules is read synchronously on purpose: onShown does not wait
  // for async handlers, so an awaited storage read would land one tick too late.
  // update() alone only takes effect on the *next* menu open; refresh() makes
  // Chrome repaint the menu that is currently open.
  type ContextMenusWithOnShown = typeof browser.contextMenus & {
    onShown?: {
      addListener: (
        fn: (
          info: { menuIds: Array<string | number> },
          tab?: { id?: number; url?: string },
        ) => void,
      ) => void;
    };
    refresh?: () => Promise<void>;
  };
  const menus = browser.contextMenus as ContextMenusWithOnShown;
  menus.onShown?.addListener((_info, tab) => {
    if (!tab?.url) return;
    let page: URL;
    try {
      page = new URL(tab.url);
    } catch {
      return;
    }
    const allowed = isSiteAllowed(
      cachedSiteRules,
      page.hostname,
      page.pathname + page.search,
    );
    void menus
      .update(MENU_TOGGLE_SITE, {
        title: translate(allowed ? "menu.disableSite" : "menu.enableSite"),
      })
      .then(() => menus.refresh?.())
      .catch(() => undefined);
  });

  browser.runtime.onMessage.addListener(
    (message: unknown, sender): Promise<unknown> | undefined => {
      if (typeof message !== "object" || message === null || !("type" in message)) {
        return undefined;
      }
      const msg = message as Record<string, unknown>;

      if (msg.type === "prelook:fetch") {
        const hostOrigin = sender.tab?.url ? new URL(sender.tab.url).origin : "";
        return fetchPreview(String(msg.url ?? ""), hostOrigin);
      }

      if (msg.type === "prelook:translate") {
        return translateText(String(msg.text ?? ""), String(msg.to ?? "en"));
      }

      if (msg.type === "prelook:openTab") {
        const raw = String(msg.url ?? "");
        if (!/^https?:/i.test(raw)) return Promise.resolve({ ok: false });
        // Safety net: the content script already cleans preview URLs, but every tab
        // this extension opens should go out without tracking parameters anyway.
        return settingsItem
          .getValue()
          .then((stored) => {
            return mergeSettings(stored).stripTracking === false ? raw : stripTracking(raw);
          })
          .catch(() => stripTracking(raw))
          .then((url) =>
            browser.tabs
              .create({ url, active: msg.background !== true })
              .then(() => ({ ok: true })),
          );
      }

      return undefined;
    },
  );
});
