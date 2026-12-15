/**
 * Video link detection for the preview window.
 *
 * Most links are ordinary documents: the preview frames them (or falls back to
 * reader mode) and does nothing special. A video link is different in two ways —
 * its page is usually a player UI that reader mode renders as garbage, and it can
 * be handed to a native or document picture-in-picture window. This module is the
 * one place that decides "is this a video, and what should the preview actually
 * load?".
 *
 * Direct files are played by our own `<video>`; the three supported sites are
 * mapped to their embeddable player URLs, because their watch pages refuse to be
 * framed (`X-Frame-Options`) while the player URLs are designed for iframes.
 * One exception: bilibili's watch page has no `X-Frame-Options`, no CSP
 * `frame-ancestors` and no frame-busting script (verified 2026-12), and a
 * same-site iframe is the only context in which the browser sends the site's
 * cookies (`SameSite=Lax` by default), so on bilibili.com itself the preview
 * frames the real watch page — login session, member quality and the full
 * player included. Cross-site the embed player remains the best available:
 * cookies never reach it, so nothing better is lost.
 * Keeping the mapping here (rather than in the preview system) means a new site
 * is one entry in `parseVideoLink`, not another branch in the renderer.
 */

export type VideoSource =
  | {
      /** A media file the browser can play directly in a `<video>` */
      kind: "file";
      src: string;
    }
  | {
      /** A player page belonging to a known video site — usually the site's
       *  cross-origin embed player, but the real watch page when the preview
       *  is same-site with it (the only context that carries login cookies) */
      kind: "embed";
      src: string;
      /** Human-readable site name, used as the window title until the page loads */
      site: string;
      /** Player element to isolate (everything around it gets hidden). Only
       *  set when the frame is same-ORIGIN with the host page — the only case
       *  where this document may touch the frame's DOM at all. */
      isolateSelector?: string;
    };

/** Extensions a browser can usually play on its own. `.m3u8` is deliberately
 *  absent: HLS needs Media Source Extensions + a library, and a bare `<video>`
 *  would just show a broken player. */
const VIDEO_FILE_RE = /\.(mp4|webm|ogv|ogg|m4v|mov)$/i;

/** YouTube ids are 11 characters; allow shorter ones because the id format has
 *  changed before and a false positive only costs one embed attempt. */
const YOUTUBE_ID_RE = /^[\w-]{6,}$/;

function embed(src: string, site: string, isolateSelector?: string): VideoSource {
  return isolateSelector
    ? { kind: "embed", src, site, isolateSelector }
    : { kind: "embed", src, site };
}

/** The sites here are fixed, so a suffix compare is enough — no eTLD+1 table. */
function sameSiteHostname(hostname: string, domain: string): boolean {
  const h = hostname.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

/**
 * Map a link to a playable source, or `null` when it is not a video link.
 *
 * The URL is never fetched here: this runs on every hover, and the whole point
 * is to decide the preview layout before any network work starts.
 *
 * `hostHostname` is the page the user is browsing; it only decides the
 * same-site bilibili exception described at the top of this file.
 */
export function parseVideoLink(rawUrl: string, hostHostname?: string): VideoSource | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, "");

  if (host === "youtube.com") {
    const fromQuery = url.searchParams.get("v");
    const fromPath = url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/)?.[1];
    const id = YOUTUBE_ID_RE.test(fromQuery ?? "") ? fromQuery : fromPath;
    if (id) {
      // `rel=0` keeps the embed from advertising unrelated videos; autoplay
      // may still be blocked without a gesture, which the player handles.
      return embed(`https://www.youtube.com/embed/${id}?autoplay=1&rel=0`, "YouTube");
    }
    return null;
  }

  if (host === "youtu.be") {
    const id = url.pathname.split("/")[1] ?? "";
    if (YOUTUBE_ID_RE.test(id)) {
      return embed(`https://www.youtube.com/embed/${id}?autoplay=1&rel=0`, "YouTube");
    }
    return null;
  }

  if (host === "bilibili.com" || host.endsWith(".bilibili.com")) {
    const id = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]+|av\d+)/i)?.[1];
    if (!id) return null;
    const page = url.searchParams.get("p");
    if (hostHostname && sameSiteHostname(hostHostname, "bilibili.com")) {
      // Same-site: frame the real watch page so the login session (and with it
      // member quality, danmaku and the full player) reaches the preview.
      // Canonical form skips the tracking params feeds tack on and the
      // trailing-slash redirect bilibili answers with otherwise.
      const watch = new URL(`https://www.bilibili.com/video/${id}/`);
      if (page) watch.searchParams.set("p", page);
      // Stripping the page down to the player needs DOM access to the frame,
      // which exists only when the host page is the same origin — i.e. the
      // user is on www.bilibili.com itself; search.bilibili.com & friends are
      // same-site but cross-origin, so they keep the full page.
      const isolate =
        hostHostname.toLowerCase() === watch.hostname ? "#bilibili-player" : undefined;
      return embed(watch.href, "Bilibili", isolate);
    }
    const params = new URLSearchParams({
      autoplay: "1",
      // Danmaku over a small preview is noise; the real tab keeps it.
      danmaku: "0",
      high_quality: "1",
    });
    if (/^bv/i.test(id)) params.set("bvid", id);
    else params.set("aid", id.slice(2));
    if (page) params.set("page", page);
    return embed(`https://player.bilibili.com/player.html?${params.toString()}`, "Bilibili");
  }

  if (host === "vimeo.com") {
    const id = url.pathname.match(/^\/(\d{6,})/)?.[1];
    if (id) return embed(`https://player.vimeo.com/video/${id}?autoplay=1`, "Vimeo");
    return null;
  }

  if (VIDEO_FILE_RE.test(url.pathname)) return { kind: "file", src: url.href };
  return null;
}