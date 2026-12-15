/**
 * Site access rules behind the panel's blocklist / allowlist switch.
 *
 * This module is deliberately pure (no `browser`, no DOM): the rules are
 * strings, and matching them must be cheap enough to run on every link hover.
 * The preview system, the selection toolbar, the context menu and the panel all
 * read the same two settings — `siteRuleMode` and `siteList` — so "does Prelook
 * run here?" can never answer differently in two places.
 *
 * A rule is one of:
 *
 *   example.com        that host and every subdomain
 *   *.example.com      subdomains (and the apex, which users almost always
 *                      mean when they type the wildcard form)
 *   example.com/docs   the host plus a path prefix; `*` is a wildcard, so
 *                      `example.com/watch*` also covers `/watch/123`
 *
 * Rules are lower-cased and IDN hosts are converted to punycode (what
 * `location.hostname` reports), so entering `中文.com` matches the page even
 * though the browser hands us `xn--fiq228c.com`.
 */

export type SiteRuleMode = "off" | "blocklist" | "allowlist";

/** The two settings the rule engine needs; `PrelookSettings` satisfies it. */
export interface SiteRuleSettings {
  siteRuleMode: SiteRuleMode;
  siteList: string[];
}

export const SITE_RULE_MODES: SiteRuleMode[] = ["off", "blocklist", "allowlist"];

/** A runaway paste must not turn every hover into a scan of thousands of rules. */
export const SITE_RULES_MAX = 500;

/** Escape a path fragment for building the glob regexp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Canonical form of one user rule, or `null` when it cannot be a rule at all.
 * Accepts what people actually type: a full URL, a leading dot, a trailing
 * slash, a port. The result is what gets stored and matched.
 */
export function normalizeSiteRule(rawValue: string): string | null {
  let s = rawValue.trim().toLowerCase();
  if (!s) return null;
  // A pasted URL keeps only its host + path; the scheme is never part of a rule.
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.replace(/^\/+/, "");
  // Query/hash cannot be matched meaningfully across sites.
  const cut = s.search(/[?#]/);
  if (cut >= 0) s = s.slice(0, cut);
  if (!s) return null;

  const slash = s.indexOf("/");
  let hostPart = (slash >= 0 ? s.slice(0, slash) : s).replace(/\/+$/, "");
  const pathPart = slash >= 0 ? s.slice(slash).replace(/\/+$/, "") : "";
  if (!hostPart) return null;
  // `location.hostname` never carries a port, so a rule must not either.
  hostPart = hostPart.replace(/:\d+$/, "");

  const wildcard = hostPart.startsWith("*.");
  const base = wildcard ? hostPart.slice(2) : hostPart;
  if (!base || base === "*") return null;

  let hostname: string;
  try {
    // URL parsing gives us punycode + host validation in one step.
    hostname = new URL(`http://${base}`).hostname;
  } catch {
    return null;
  }
  if (!hostname || (!hostname.includes(".") && hostname !== "localhost" && !hostname.includes(":"))) {
    // Single-label intranet hosts are legitimate; random words with no dot are
    // almost always typos and would never match a real hostname.
    return null;
  }
  if (hostname.startsWith(".") || hostname.endsWith(".")) return null;

  // Path wildcards survive; anything else must already be URL-safe. A path we
  // would have to rewrite (spaces, raw non-ASCII) is rejected rather than
  // silently broadened into a host-wide rule.
  const path = pathPart.replace(/[^\w\-./~*%]/g, "");
  if (path !== pathPart) return null;
  return `${wildcard ? "*." : ""}${hostname}${path === "/" ? "" : path}`;
}

/** Normalise, drop duplicates and cap a stored list. */
export function normalizeSiteRules(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const rules: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const rule = normalizeSiteRule(item);
    if (rule && !rules.includes(rule)) rules.push(rule);
    if (rules.length >= SITE_RULES_MAX) break;
  }
  return rules;
}

/** Does a rule's host part cover `hostname`? A plain host covers subdomains. */
function hostMatches(ruleHost: string, hostname: string): boolean {
  if (ruleHost.startsWith("*.")) {
    const base = ruleHost.slice(2);
    return hostname === base || hostname.endsWith(`.${base}`);
  }
  return hostname === ruleHost || hostname.endsWith(`.${ruleHost}`);
}

/** Match one already-normalised rule against a page. */
export function siteRuleMatches(rule: string, hostname: string, path = "/"): boolean {
  const slash = rule.indexOf("/");
  const ruleHost = slash >= 0 ? rule.slice(0, slash) : rule;
  const rulePath = slash >= 0 ? rule.slice(slash) : "";
  const host = hostname.toLowerCase();
  if (!hostMatches(ruleHost, host)) return false;
  if (!rulePath) return true;
  const target = (path || "/").toLowerCase();
  const pattern = `^${escapeRegExp(rulePath).replace(/\*/g, ".*")}`;
  return new RegExp(pattern).test(target);
}

export function siteMatchesRules(rules: string[], hostname: string, path = "/"): boolean {
  return rules.some((rule) => siteRuleMatches(rule, hostname, path));
}

/**
 * The single source of truth for "is Prelook active on this page?".
 *
 * - `off`: everywhere (the list is kept but ignored, so switching modes back
 *   does not lose rules).
 * - `blocklist`: everywhere except a matching rule.
 * - `allowlist`: nowhere except a matching rule.
 */
export function isSiteAllowed(
  settings: SiteRuleSettings,
  hostname: string,
  path = "/",
): boolean {
  if (settings.siteRuleMode === "off") return true;
  const listed = siteMatchesRules(settings.siteList, hostname, path);
  return settings.siteRuleMode === "allowlist" ? listed : !listed;
}

/** Append a rule unless it is already there (or invalid). */
export function addSiteRule(rules: string[], rawValue: string): string[] {
  const rule = normalizeSiteRule(rawValue);
  if (!rule || rules.includes(rule)) return rules;
  return [...rules, rule].slice(0, SITE_RULES_MAX);
}

export function removeSiteRule(rules: string[], rawValue: string): string[] {
  const rule = normalizeSiteRule(rawValue) ?? rawValue.trim().toLowerCase();
  return rules.filter((r) => r !== rule);
}

/**
 * Remove every rule that covers this page.
 *
 * Needed by the context menu's "disable on this site" while the panel is in
 * allowlist mode: there the *absence* of a rule is what disables a site, and a
 * broader rule (`*.example.com`) can keep a narrower page allowed. Removing the
 * covering rules is the only way one click can mean "off here".
 */
export function removeRulesCovering(
  rules: string[],
  hostname: string,
  path = "/",
): string[] {
  return rules.filter((rule) => !siteRuleMatches(rule, hostname, path));
}