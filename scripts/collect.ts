#!/usr/bin/env node
/**
 * collect.ts — find problems and file them as Backlog cards.
 *
 * Commands (run from the repo root):
 *
 *   collect.ts sources                        which sources are enabled, and how each runs
 *   collect.ts check <source>                 read-only connection test
 *   collect.ts fetch <source> [--since 14d]   print candidates (and raw material) as JSON
 *   collect.ts dedupe <candidates.json>       classify each candidate against filed cards
 *   collect.ts render <card.json>             print the issue body a card would get
 *   collect.ts file <card.json>               create (or adopt) the issue and put it in Backlog
 *
 * <source> is one of:
 *   sentry        unresolved Sentry issues
 *   posthog       PostHog exceptions, clicks, slow pages, failures, surveys, gaps
 *   github        open issues in the repo that are not on the board (adopted, not copied)
 *   prs           review and QA comments on recently merged PRs (the skill clusters them)
 *   architecture  run by the skill; fetch only gathers context for the finder
 *
 * Exit codes: 0 ok, 1 bad input or a GitHub error, 2 source unavailable
 * (missing token, network, auth, API error) or bad usage, 3 source disabled
 * in config. "Unavailable" is never reported as "nothing found".
 *
 * Secrets come from the environment, or from a .env file at the repo root
 * that this script reads itself (so the agent never needs to see it):
 *   SENTRY_AUTH_TOKEN           scopes: event:read, project:read
 *   POSTHOG_PERSONAL_API_KEY    scopes: query:read
 *
 * Config lives under "collect" in .claude/factory.json; see
 * examples/factory.json. No dependencies.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Config, configPath, readConfig, repoRoot, secret } from "./lib/config.ts";
import { dropQuery, pyStr, quote, shortHash, thousands, truthy, urlencode } from "./lib/py.ts";
import { head, isRecord, len, splitLines } from "./lib/text.ts";

export const EXIT_OK = 0, EXIT_USAGE = 1, EXIT_UNAVAILABLE = 2, EXIT_DISABLED = 3;
const COLLECTED_LABEL = "factory:collected";
const TRIAGE_LABEL = "needs-triage";
export const FP_RE = /factory-fingerprint:\s*`?([a-z0-9:._-]+)`?/i;
const USER_AGENT = "factory-collect/0.2 (+https://github.com/benbooth493/factory)";

/** The source could not be read. Never to be confused with 'no problems'. */
export class Unavailable extends Error {}
/** The source is switched off or not configured. */
export class Disabled extends Error {}
/** Bad input or a failed GitHub write: say why and exit 1. */
export class Fail extends Error {}

// External payloads (Sentry, PostHog, gh, cards built by the skill) are read
// field by field with defaults, as the shapes are theirs, not ours.
// biome-ignore lint/suspicious/noExplicitAny: third-party JSON
type Json = any;
type Dict = Record<string, Json>;

// Letters and digits of any script, for the patterns written against Python's \w.
const W = "\\p{L}\\p{N}_";

// --- config -------------------------------------------------------------------

export function loadConfig(): Config {
  try {
    return readConfig();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code) throw new Fail(`collect: no config at ${configPath()}; run /factory:board onboard`);
    throw e;
  }
}

const block = (cfg: Config, name: string): Dict => ({ ...(isRecord(cfg.collect) && isRecord(cfg.collect[name]) ? cfg.collect[name] : {}) });

// --- time windows -----------------------------------------------------------

/** "2026-10-13T00:00:00+00:00": a UTC time to the second, as Python's isoformat() writes it. */
function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d+Z$/, "+00:00");
}

/** '14d' | '12h' | '2w' | 'YYYY-MM-DD' -> [whole days, ISO start]. */
export function parseSince(value: string, now: Date = new Date()): [days: number, start: string] {
  const text = value.trim();
  const m = /^(\d+)\s*([hdw])$/.exec(text.toLowerCase());
  let delta: number; // milliseconds
  if (m) {
    delta = Number(m[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as "h" | "d" | "w"];
  } else {
    const d = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
    const start = d ? Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3])) : NaN;
    if (!d || new Date(start).getUTCDate() !== Number(d[3]) || new Date(start).getUTCMonth() !== Number(d[2]) - 1) {
      throw new Fail(`collect: --since must look like 14d, 12h, 2w or 2026-09-01 (got ${JSON.stringify(value)})`);
    }
    delta = now.getTime() - start;
  }
  if (delta <= 0) throw new Fail("collect: --since is in the future");
  const days = Math.max(1, Math.ceil(Math.trunc(delta / 1000) / 86400));
  return [days, isoSeconds(now.getTime() - delta)];
}

// --- http -------------------------------------------------------------------

async function httpJson(method: string, url: string, headers: Record<string, string>, body?: unknown, timeout = 30): Promise<Json> {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    // an unusable URL fails in fetch below, with the host left blank
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Accept: "application/json", "User-Agent": USER_AGENT,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout * 1000),
    });
  } catch (e) {
    const cause = (e as { cause?: Error }).cause;
    throw new Unavailable(`cannot reach ${host}: ${cause?.message || (e as Error).message}`);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const hint = { 401: "token rejected", 403: "token lacks a needed scope", 404: "wrong org, project or host", 429: "rate limited" }[res.status] ?? "API error";
    throw new Unavailable(`HTTP ${res.status} from ${host} (${hint}): ${head(text, 300)}`);
  }
  try {
    return JSON.parse(text || "null");
  } catch {
    throw new Unavailable(`non-JSON response from ${host}`);
  }
}

/** Read-only gh call. A failure means the source is unavailable, not empty. */
function ghRead(...args: string[]): string {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.error) throw new Unavailable(`cannot run gh: ${r.error.message}`);
  if (r.status !== 0) throw new Unavailable(`gh ${args.slice(0, 2).join(" ")} failed: ${head((r.stderr ?? "").trim(), 300)}`);
  return r.stdout;
}

/** The outside world, swappable so tests can replay recorded payloads. */
export const io = {
  http: httpJson,
  gh: ghRead,
  print: (text: string): void => { process.stdout.write(text); },
};

function ghJson(...args: string[]): Json {
  const out = io.gh(...args);
  try {
    return JSON.parse(out || "null");
  } catch {
    throw new Unavailable(`gh ${args.slice(0, 2).join(" ")} returned non-JSON output`);
  }
}

export type Candidate = { source: string; kind: string; fingerprint: string; title: string } & Dict;

function candidate(source: string, kind: string, fingerprint: string, title: string, extra: Dict): Candidate {
  return { source, kind, fingerprint, title: head(title, 200), ...extra };
}

const int = (value: unknown): number => Math.trunc(Number(value)) || 0;

/** What a source's fetch returns: candidates, raw material for the skill to judge, and per-signal errors. */
export type Fetched = [candidates: Candidate[], raw: Dict, errors: Record<string, string>];

// --- Sentry -----------------------------------------------------------------

function sentrySettings(cfg: Config): Dict {
  const s = block(cfg, "sentry");
  s.host = String(s.host ?? "https://sentry.io").replace(/\/+$/, "");
  s.min_events ??= 5;
  s.min_users ??= 1;
  s.limit ??= 25;
  s.environment ??= null;
  return s;
}

function sentryReady(cfg: Config): [Dict, string] {
  const s = sentrySettings(cfg);
  if (s.enabled === false || !s.org || !s.project) throw new Disabled("sentry is not enabled (set collect.sentry.org and .project)");
  const token = secret("SENTRY_AUTH_TOKEN");
  if (!token) throw new Unavailable("SENTRY_AUTH_TOKEN is not set (environment or .env)");
  return [s, token];
}

async function sentryCheck(cfg: Config): Promise<Dict> {
  const [s, token] = sentryReady(cfg);
  const proj = await io.http("GET", `${s.host}/api/0/projects/${quote(s.org)}/${quote(s.project)}/`, { Authorization: `Bearer ${token}` });
  return { ok: true, detail: `sentry project ${pyStr(proj?.slug ?? s.project)} in ${s.org}` };
}

function inAppFrames(event: Dict, limit = 5): string[] {
  const frames: string[] = [];
  for (const entry of event.entries ?? []) {
    if (entry?.type !== "exception") continue;
    for (const value of entry.data?.values ?? []) {
      for (const fr of [...(value?.stacktrace?.frames ?? [])].reverse()) {
        if (!fr?.inApp) continue;
        const line = "lineNo" in fr ? pyStr(fr.lineNo) : "?";
        frames.push(`${fr.filename || fr.module || "?"}:${line} in ${fr.function || "?"}`);
      }
    }
  }
  return frames.slice(0, limit);
}

export async function sentryFetch(cfg: Config, days: number): Promise<Fetched> {
  const [s, token] = sentryReady(cfg);
  const auth = { Authorization: `Bearer ${token}` };
  let query = `is:unresolved lastSeen:-${days}d`;
  if (s.environment) query += ` environment:${s.environment}`;
  const params = urlencode({ query, sort: "freq", limit: s.limit, statsPeriod: days <= 1 ? "24h" : "14d" });
  const issues: Dict[] = (await io.http("GET", `${s.host}/api/0/projects/${quote(s.org)}/${quote(s.project)}/issues/?${params}`, auth)) || [];
  const out: Candidate[] = [];
  for (const it of issues) {
    const count = int(it.count), users = int(it.userCount);
    if (count < s.min_events || users < s.min_users) continue;
    let frames: string[] = [];
    try {
      frames = inAppFrames((await io.http("GET", `${s.host}/api/0/organizations/${quote(s.org)}/issues/${quote(it.id)}/events/latest/`, auth)) || {});
    } catch (e) {
      if (!(e instanceof Unavailable)) throw e; // the issue is still worth reporting without a stack
    }
    const meta: Dict = it.metadata || {};
    out.push(candidate("sentry", "bug", `sentry:${it.id}`, it.title || meta.type || "Sentry issue", {
      summary: meta.value || it.culprit || "",
      count, users, first_seen: it.firstSeen ?? null, last_seen: it.lastSeen ?? null,
      url: it.permalink ?? null, level: it.level ?? null,
      evidence: { short_id: it.shortId ?? null, culprit: it.culprit ?? null, frames },
    }));
  }
  return [out, {}, {}];
}

// --- PostHog ----------------------------------------------------------------

const SAFE_NAME = new RegExp(`^[${W} $.:/-]{1,100}\\n?$`, "u");

export function posthogSettings(cfg: Config): Dict {
  const s = block(cfg, "posthog");
  s.host = String(s.host ?? "https://us.posthog.com").replace(/\/+$/, "");
  s.min_events ??= 10;
  s.min_users ??= 2;
  s.limit ??= 25;
  s.slow_lcp_ms ??= 2500;
  s.failure_events ??= [];
  s.signals ??= ["exceptions", "rageclicks", "deadclicks", "slow_pages", "failures", "surveys", "pageview_paths"];
  return s;
}

function posthogReady(cfg: Config): [Dict, string] {
  const s = posthogSettings(cfg);
  if (s.enabled === false || !s.project_id) throw new Disabled("posthog is not enabled (set collect.posthog.project_id)");
  const key = secret("POSTHOG_PERSONAL_API_KEY");
  if (!key) throw new Unavailable("POSTHOG_PERSONAL_API_KEY is not set (environment or .env)");
  return [s, key];
}

async function hogql(s: Dict, key: string, query: string): Promise<Dict[]> {
  const resp = await io.http("POST", `${s.host}/api/projects/${quote(s.project_id)}/query/`, { Authorization: `Bearer ${key}` },
    { query: { kind: "HogQLQuery", query }, name: "factory-collect" });
  if (!isRecord(resp) || !("results" in resp)) throw new Unavailable(`unexpected PostHog response: ${head(JSON.stringify(resp) ?? "", 200)}`);
  const cols = (resp.columns as string[] | null | undefined) || [];
  return (resp.results as Json[][]).map((row) => Object.fromEntries(cols.slice(0, row.length).map((c, i) => [c, row[i]])));
}

async function posthogCheck(cfg: Config): Promise<Dict> {
  const [s, key] = posthogReady(cfg);
  const rows = await hogql(s, key, "SELECT count() AS n FROM events WHERE timestamp > now() - INTERVAL 1 DAY");
  return { ok: true, detail: `posthog project ${s.project_id}: ${rows.length ? pyStr(rows[0]!.n) : 0} events in the last day` };
}

export function phQueries(s: Dict, days: number): Record<string, string> {
  const window = `timestamp > now() - INTERVAL ${Math.trunc(days)} DAY`;
  const mn = int(s.min_events), lim = int(s.limit);
  const excType = "coalesce(toString(properties.$exception_type), JSONExtractString(toString(properties.$exception_list), 1, 'type'))";
  const excMsg = "coalesce(toString(properties.$exception_message), JSONExtractString(toString(properties.$exception_list), 1, 'value'))";
  const common = "count() AS events, uniq(distinct_id) AS users, "
    + "min(timestamp) AS first_seen, max(timestamp) AS last_seen, "
    + "any(properties.$current_url) AS url";
  const queries: Record<string, string> = {
    exceptions: `
            SELECT ifNull(coalesce(nullIf(toString(properties.$exception_issue_id), ''),
                                   nullIf(toString(properties.$exception_fingerprint), ''),
                                   concat(${excType}, ': ', substring(${excMsg}, 1, 80))), 'unknown') AS key,
                   any(${excType}) AS type, any(${excMsg}) AS message, ${common}
            FROM events WHERE event = '$exception' AND ${window}
            GROUP BY key HAVING events >= ${mn} ORDER BY events DESC LIMIT ${lim}`,
    rageclicks: `
            SELECT properties.$pathname AS path, substring(any(elements_chain), 1, 300) AS element, ${common}
            FROM events WHERE event = '$rageclick' AND ${window}
            GROUP BY path HAVING events >= ${mn} ORDER BY events DESC LIMIT ${lim}`,
    deadclicks: `
            SELECT properties.$pathname AS path, substring(any(elements_chain), 1, 300) AS element, ${common}
            FROM events WHERE event = '$dead_click' AND ${window}
            GROUP BY path HAVING events >= ${mn} ORDER BY events DESC LIMIT ${lim}`,
    slow_pages: `
            SELECT properties.$pathname AS path,
                   round(quantile(0.75)(toFloat(properties.$web_vitals_LCP_value))) AS lcp_p75, ${common}
            FROM events
            WHERE event = '$web_vitals' AND properties.$web_vitals_LCP_value IS NOT NULL AND ${window}
            GROUP BY path HAVING events >= ${mn} AND lcp_p75 > ${int(s.slow_lcp_ms)}
            ORDER BY lcp_p75 DESC LIMIT ${lim}`,
    surveys: `
            SELECT toString(properties.$survey_name) AS survey,
                   toString(properties.$survey_response) AS response, timestamp
            FROM events
            WHERE event = 'survey sent' AND length(toString(properties.$survey_response)) > 3 AND ${window}
            ORDER BY timestamp DESC LIMIT 200`,
    pageview_paths: `
            SELECT properties.$pathname AS path, count() AS views
            FROM events WHERE event = '$pageview' AND ${window}
            GROUP BY path ORDER BY views DESC LIMIT 500`,
  };
  // Event names go into the query text, so only plain names are let through.
  const names = (s.failure_events as unknown[]).filter((n): n is string => typeof n === "string" && SAFE_NAME.test(n));
  if (names.length) {
    const listed = names.map((n) => `'${n.replaceAll("'", "\\'")}'`).join(", ");
    queries.failures = `
            SELECT event, properties.$pathname AS path, ${common}
            FROM events WHERE event IN (${listed}) AND ${window}
            GROUP BY event, path HAVING events >= ${mn} ORDER BY events DESC LIMIT ${lim}`;
  }
  return Object.fromEntries(Object.entries(queries).filter(([k]) => (s.signals as unknown[]).includes(k)));
}

export async function posthogFetch(cfg: Config, days: number): Promise<Fetched> {
  const [s, key] = posthogReady(cfg);
  const minUsers = int(s.min_users);
  const out: Candidate[] = [];
  const raw: Dict = {};
  const errors: Record<string, string> = {};
  for (const [signal, query] of Object.entries(phQueries(s, days))) {
    let rows: Dict[];
    try {
      rows = await hogql(s, key, query);
    } catch (e) {
      if (!(e instanceof Unavailable)) throw e;
      errors[signal] = e.message;
      continue;
    }
    if (signal === "surveys" || signal === "pageview_paths") {
      raw[signal] = rows;
      continue;
    }
    for (const r of rows) {
      if (int(r.users) < minUsers) continue;
      const stats = {
        count: int(r.events), users: int(r.users), first_seen: r.first_seen ?? null, last_seen: r.last_seen ?? null,
        page: stripQuery(r.url),
      };
      const path = r.path ?? null;
      if (signal === "exceptions") {
        const title = `${r.type || "Exception"}: ${r.message || ""}`.replace(/^[: ]+|[: ]+$/g, "");
        out.push(candidate("posthog", "bug", `posthog:exception:${shortHash(r.key)}`, title,
          { summary: r.message || "", ...stats, evidence: { type: r.type ?? null, group: r.key ?? null } }));
      } else if (signal === "rageclicks" || signal === "deadclicks") {
        const what = signal === "rageclicks" ? "Rage clicks" : "Dead clicks";
        out.push(candidate("posthog", "ux", `posthog:${signal.slice(0, -1)}:${shortHash(r.path, r.element)}`,
          `${what} on ${r.path || "unknown page"}`,
          { summary: `${what.toLowerCase()} by ${stats.users} users`, ...stats, evidence: { path, element: r.element ?? null } }));
      } else if (signal === "slow_pages") {
        const lcp = int(r.lcp_p75);
        out.push(candidate("posthog", "perf", `posthog:slow:${shortHash(r.path)}`, `Slow page: ${pyStr(r.path)} (LCP p75 ${lcp} ms)`,
          { summary: `LCP p75 ${lcp} ms over ${s.slow_lcp_ms} ms budget`, ...stats, evidence: { path, lcp_p75_ms: r.lcp_p75 ?? null } }));
      } else if (signal === "failures") {
        out.push(candidate("posthog", "bug", `posthog:failure:${shortHash(r.event, r.path)}`,
          `${pyStr(r.event)} on ${r.path || "unknown page"}`,
          { summary: `failure event ${pyStr(r.event)}`, ...stats, evidence: { event: r.event ?? null, path } }));
      }
    }
  }
  if (Object.keys(errors).length && !out.length && !Object.keys(raw).length) {
    throw new Unavailable(Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join("; "));
  }
  return [out, raw, errors];
}

/** Keep scheme, host and path only: query strings often carry personal data. */
export function stripQuery(url: unknown): string | null {
  return truthy(url) ? dropQuery(pyStr(url)) : null;
}

// --- GitHub reads (github, prs) ---------------------------------------------

const EMAIL_RE = new RegExp(`[${W}.+-]+@[${W}-]+\\.[${W}.-]+`, "gu");
const URL_RE = /https?:\/\/[^\s)>\]]+/g;
const MENTION_RE = new RegExp(`(?<![${W}/@])@[A-Za-z0-9][A-Za-z0-9-]{0,38}(?![${W}/@-])`, "gu");

/** Drop emails and URL query strings, then trim. Comments go into cards as quotes. */
export function scrub(text: unknown, limit = 1500): string {
  const clean = (truthy(text) ? pyStr(text) : "")
    .replace(EMAIL_RE, "<email>").replace(MENTION_RE, "@someone").replace(URL_RE, (url) => dropQuery(url));
  return len(clean) <= limit ? clean : `${head(clean, limit)} …`;
}

function needRepo(cfg: Config, source: string): string {
  if (!cfg.repo) throw new Disabled(`${source} needs \`repo\` in .claude/factory.json`);
  return String(cfg.repo);
}

/** Every issue/PR URL on the board. A partial read is unavailable, never 'not on board'. */
function boardUrls(cfg: Config): Set<string> {
  const data = ghJson("project", "item-list", String(cfg.project_number), "--owner", String(cfg.owner), "--format", "json", "--limit", "1000");
  const items: Dict[] = data?.items || [];
  const total = data?.totalCount;
  if (Number.isInteger(total) && total > items.length) {
    throw new Unavailable(`board read returned ${items.length} of ${total} items; cannot tell what is on it`);
  }
  return new Set(items.map((it) => String(it?.content?.url || "").replace(/\/+$/, "")).filter(Boolean));
}

const GITHUB_KINDS: Record<string, string> = {
  bug: "bug", regression: "bug", enhancement: "feature", feature: "feature",
  performance: "perf", perf: "perf", ux: "ux", refactor: "refactor", "tech-debt": "refactor",
};

function githubReady(cfg: Config): [Dict, string] {
  const s = block(cfg, "github");
  s.limit ??= 200;
  s.skip_labels ??= ["wontfix", "question", "duplicate", "invalid"];
  if (s.enabled === false) throw new Disabled("github is disabled (collect.github.enabled is false)");
  return [s, needRepo(cfg, "github")];
}

function githubCheck(cfg: Config): Dict {
  const [, repo] = githubReady(cfg);
  return { ok: true, detail: `read ${repo} and the board (${boardUrls(cfg).size} items)` };
}

const labelNames = (labels: unknown): string[] => (Array.isArray(labels) ? labels : []).map((lb) => pyStr(isRecord(lb) ? lb.name : lb));

/** Open issues not on the board. --since is ignored: an old issue is still open work. */
export function githubFetch(cfg: Config): Fetched {
  const [s, repo] = githubReady(cfg);
  const onBoard = boardUrls(cfg);
  const limit = int(s.limit);
  const issues: Dict[] = ghJson("issue", "list", "--repo", repo, "--state", "open", "--limit", String(limit),
    "--json", "number,title,body,labels,url,createdAt,updatedAt") || [];
  const skip = new Set([...(s.skip_labels as unknown[]).map((x) => pyStr(x).toLowerCase()), COLLECTED_LABEL]);
  const out: Candidate[] = [];
  for (const it of issues) {
    const url = String(it.url || "").replace(/\/+$/, "");
    const names = labelNames(it.labels).map((n) => n.toLowerCase());
    if (url.includes("/pull/") || onBoard.has(url) || names.some((n) => skip.has(n))) continue;
    const kind = GITHUB_KINDS[names.find((n) => n in GITHUB_KINDS) ?? ""] ?? "task";
    out.push(candidate("github", kind, `github:${it.number}`, it.title || `Issue #${it.number}`, {
      number: it.number, url: it.url ?? null, adopt: true, summary: scrub(it.body, 600),
      first_seen: it.createdAt ?? null, last_seen: it.updatedAt ?? null, evidence: { labels: names },
    }));
  }
  return [out, { truncated: issues.length >= limit, open_issues_read: issues.length }, {}];
}

// --- prs: review and QA comments on merged PRs -------------------------------

const BOUNCE_LABEL = "bounce:";
const CLOSES_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi;
const REASON_RE = /^\s*Reason:\s*([a-z_]+)/im;
const TRIVIAL = /^\s*(lgtm|thanks?|thank you|done|fixed|\+1|nit:?|ok|👍)[.!]*\s*$/iu;

function prsSettings(cfg: Config): Dict {
  const s = block(cfg, "prs");
  s.limit ??= 30;          // merged PRs read per run
  s.max_comments ??= 40;   // per PR, newest kept
  s.body_chars ??= 1500;   // per comment
  s.min_prs ??= 2;         // a pattern must recur across this many PRs
  return s;
}

function prsReady(cfg: Config): [Dict, string] {
  const s = prsSettings(cfg);
  if (s.enabled === false) throw new Disabled("prs is disabled (collect.prs.enabled is false)");
  return [s, needRepo(cfg, "prs")];
}

function restBudget(): [remaining: number, reset: number] {
  const core: Dict = ghJson("api", "rate_limit")?.resources?.core ?? {};
  return [int(core.remaining), int(core.reset)];
}

function prsCheck(cfg: Config): Dict {
  const [, repo] = prsReady(cfg);
  return { ok: true, detail: `read merged PRs in ${repo}; ${restBudget()[0]} REST calls left this hour` };
}

function roleOf(body: string, state = ""): string {
  const start = body.trimStart();
  if (start.startsWith("🧪 QA FAIL")) return "qa_fail";
  if (start.startsWith("🧪 QA PASS")) return "qa_pass";
  if (start.startsWith("✅ Review")) return "review_approved";
  if (REASON_RE.test(body) || state === "CHANGES_REQUESTED") return "review_findings";
  return "comment";
}

function authorKind(user: Dict | null | undefined): "bot" | "human" {
  return user?.type === "Bot" || String(user?.login || "").endsWith("[bot]") ? "bot" : "human";
}

/** Conversation comments, review bodies and inline review comments for one PR. */
function prNotes(repo: string, n: number, s: Dict): Dict[] {
  const calls: Array<[string, string]> = [
    ["comment", `repos/${repo}/issues/${n}/comments?per_page=100`],
    ["review", `repos/${repo}/pulls/${n}/reviews?per_page=100`],
    ["inline", `repos/${repo}/pulls/${n}/comments?per_page=100`],
  ];
  const notes: Dict[] = [];
  for (const [where, path] of calls) {
    for (const c of (ghJson("api", path) || []) as Dict[]) {
      const body = String(c.body || "").trim();
      const role = roleOf(body, c.state || "");
      if (len(body) < 15 || TRIVIAL.test(body) || role === "qa_pass") continue;
      const note: Dict = {
        where, role, author: authorKind(c.user), at: c.submitted_at || c.created_at || null, body: scrub(body, int(s.body_chars)),
      };
      if (c.path) {
        note.path = c.path;
        note.line = c.line || c.original_line || null;
      }
      notes.push(note);
    }
  }
  const at = (note: Dict) => (truthy(note.at) ? pyStr(note.at) : "");
  notes.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
  const keep = int(s.max_comments);
  return keep ? notes.slice(-keep) : notes;
}

/** Raw material only: the skill clusters it into patterns that recur across PRs. */
export function prsFetch(cfg: Config, _days: number, sinceIso: string): Fetched {
  const [s, repo] = prsReady(cfg);
  const limit = int(s.limit);
  const day = sinceIso.slice(0, 10);
  let prs: Dict[] = ghJson("pr", "list", "--repo", repo, "--state", "merged", "--search", `merged:>=${day}`,
    "--limit", String(limit), "--json", "number,title,url,mergedAt,body,labels") || [];
  const [remaining, reset] = restBudget();
  const affordable = Math.max(0, Math.floor((remaining - 50) / 3)); // 3 REST calls per PR, keep a margin
  let truncated = prs.length >= limit;
  if (!prs.length) return [[], { prs: [], truncated: false, bounce_reasons: {} }, {}];
  if (affordable === 0) {
    const when = reset ? `${new Date(reset * 1000).toISOString().slice(11, 16)} UTC` : "later";
    throw new Unavailable(`GitHub REST budget too low (${remaining} left); try again after ${when}`);
  }
  if (affordable < prs.length) {
    prs = prs.slice(0, affordable);
    truncated = true;
  }
  const bounces = new Map<number, string[]>();
  try {
    const recent: Dict[] = ghJson("issue", "list", "--repo", repo, "--state", "all", "--search", `updated:>=${day}`,
      "--limit", "300", "--json", "number,labels") || [];
    for (const it of recent) bounces.set(it.number, labelNames(it.labels).filter((x) => x.startsWith(BOUNCE_LABEL)));
  } catch (e) {
    if (!(e instanceof Unavailable)) throw e; // bounce labels are a bonus; the comments still stand
  }
  const shaped: Dict[] = [];
  const errors: Record<string, string> = {};
  const reasons: Record<string, number[]> = {};
  for (const pr of prs) {
    let notes: Dict[];
    try {
      notes = prNotes(repo, pr.number, s);
    } catch (e) {
      if (!(e instanceof Unavailable)) throw e;
      errors[`pr#${pr.number}`] = e.message;
      continue;
    }
    const linked = [...new Set([...String(pr.body || "").matchAll(CLOSES_RE)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    const own = labelNames(pr.labels).filter((x) => x.startsWith(BOUNCE_LABEL));
    const blabels = [...new Set([...own, ...linked.flatMap((i) => bounces.get(i) ?? [])])].sort();
    for (const lb of blabels) (reasons[lb.slice(BOUNCE_LABEL.length)] ??= []).push(pr.number);
    shaped.push({
      number: pr.number, title: pr.title ?? null, url: pr.url ?? null, merged_at: pr.mergedAt ?? null,
      linked_issues: linked, bounce_labels: blabels, notes,
    });
  }
  if (Object.keys(errors).length && !shaped.length) {
    throw new Unavailable(Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join("; "));
  }
  const raw = {
    prs: shaped, truncated, min_prs: int(s.min_prs),
    bounce_reasons: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, [...new Set(v)].sort((a, b) => a - b)])),
  };
  return [[], raw, errors];
}

// --- architecture: run by the skill; the script only gathers context -----------

function architectureSettings(cfg: Config): Dict {
  const s = block(cfg, "architecture");
  s.max_findings ??= 5;
  return s;
}

function architectureReady(cfg: Config): Dict {
  const s = architectureSettings(cfg);
  if (s.enabled === false) throw new Disabled("architecture is disabled (collect.architecture.enabled is false)");
  return s;
}

function architectureCheck(cfg: Config): Dict {
  architectureReady(cfg);
  return { ok: true, detail: `runs as a read-only finder in ${repoRoot()}` };
}

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

export function architectureFetch(cfg: Config, _days: number, sinceIso: string): Fetched {
  const s = architectureReady(cfg);
  const root = repoRoot();
  const adrDir = join(root, "docs", "adr");
  const adrs = isDir(adrDir) ? readdirSync(adrDir).filter((f) => f.endsWith(".md")).sort() : [];
  const churn = new Map<string, number>();
  try {
    const log = execFileSync("git", ["-C", root, "log", `--since=${sinceIso}`, "--name-only", "--format="],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
    for (const line of splitLines(log)) {
      const path = line.trim();
      if (path) churn.set(path, (churn.get(path) ?? 0) + 1);
    }
  } catch {
    // not a git checkout: the finder still works, without the recency hint
  }
  const hot = [...churn].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0)).slice(0, 20);
  const raw = {
    runner: "agent", max_findings: int(s.max_findings), context_md: isFile(join(root, "CONTEXT.md")),
    adrs: adrs.map((f) => join("docs", "adr", f)), recently_changed: hot.map(([path, commits]) => ({ path, commits })),
  };
  return [[], raw, {}];
}

// --- GitHub: dedupe and filing ----------------------------------------------

/** A gh call the filing depends on: a failure stops the run with exit 1. */
function gh(args: string[], input?: string): string {
  const r = spawnSync("gh", args, { encoding: "utf8", input });
  if (r.error) throw new Fail(`collect: cannot run gh: ${r.error.message}`);
  if (r.status !== 0) throw new Fail(`collect: gh ${args.slice(0, 2).join(" ")} failed: ${head((r.stderr ?? "").trim(), 300)}`);
  return r.stdout;
}

export type FiledCard = { number: number; state: string; closedAt?: string | null; fingerprint: string } & Dict;

function filedCards(repo: string): FiledCard[] {
  const raw = gh(["issue", "list", "--repo", repo, "--label", COLLECTED_LABEL, "--state", "all", "--limit", "1000",
    "--json", "number,state,closedAt,body,url,title"]);
  const cards: FiledCard[] = [];
  for (const issue of JSON.parse(raw || "[]") as Dict[]) {
    const m = FP_RE.exec(issue.body || "");
    // An adopted issue keeps its own body; its fingerprint is its number.
    if (m) cards.push({ ...issue, fingerprint: m[1]!.toLowerCase() } as FiledCard);
    else if (issue.number) cards.push({ ...issue, fingerprint: `github:${issue.number}` } as FiledCard);
  }
  return cards;
}

// ISO 8601 as Python's datetime.fromisoformat reads it: extended or basic
// form, a "T" between date and time, any length of fraction, an offset or none.
const ISO = /^(\d{4})-?(\d\d)-?(\d\d)(?:T(\d\d)(?::?(\d\d)(?::?(\d\d)(?:[.,](\d+))?)?)?)?(?:([+-])(\d\d)(?::?(\d\d)(?::?(\d\d))?)?)?$/;

/** A timestamp as milliseconds since 1970, or null when it is not a real date. No offset means UTC. */
export function toTime(value: unknown): number | null {
  if (!truthy(value)) return null;
  const text = pyStr(value).trim().replaceAll("Z", "+00:00").replace(" ", "T");
  const m = ISO.exec(text) ?? /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4] ?? 0, m[5] ?? 0, m[6] ?? 0].map(Number) as [number, number, number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  const endOfDay = hour === 24 && minute === 0 && second === 0;
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || (hour > 23 && !endOfDay) || minute > 59 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] ?? "").padEnd(3, "0").slice(0, 3)));
  const offset = m[8] ? (m[8] === "-" ? -1 : 1) * (Number(m[9]) * 3600 + Number(m[10] ?? 0) * 60 + Number(m[11] ?? 0)) : 0;
  return ms - offset * 1000;
}

const SLUG_PREFIX: Record<string, string> = { prs: "prs:", architecture: "arch:" };
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*\n?$/;
const FILE_LINE = /^[^\s:]+:\d+/;

/** Rules the skill-built candidates must meet before they are verified or filed. */
export function problems(cand: Dict, minPrs = 2): string[] {
  const src = cand.source, ev: Dict = cand.evidence || {};
  const found: string[] = [];
  const prefix = SLUG_PREFIX[src], fp = "fingerprint" in cand ? pyStr(cand.fingerprint) : "";
  if (prefix && !(fp.startsWith(prefix) && SLUG_RE.test(fp.slice(prefix.length)))) found.push(`fingerprint must look like ${prefix}<kebab-slug>`);
  if (src === "prs") {
    if (cand.kind !== "process" && cand.kind !== "bug") found.push("prs kind must be process or bug");
    if (new Set(((ev.prs || []) as Dict[]).map((p) => p?.number ?? null)).size < minPrs) found.push(`a prs pattern must recur across ${minPrs}+ PRs`);
  }
  if (src === "architecture") {
    if (cand.kind !== "refactor") found.push("architecture kind must be refactor");
    if (!((ev.files || []) as unknown[]).some((f) => FILE_LINE.test(pyStr(f)))) found.push("architecture evidence needs at least one file:line");
  }
  return found;
}

/** new | duplicate (an open card exists) | regressed (closed card, seen again since) | resolved. */
export function classify(candidates: Dict[], cards: FiledCard[], minPrs = 2): Dict[] {
  const byFp = new Map<string, FiledCard>();
  for (const c of cards) {
    const prev = byFp.get(c.fingerprint);
    if (!prev || (prev.state !== "OPEN" && c.state === "OPEN")) byFp.set(c.fingerprint, c);
  }
  return candidates.map((cand) => {
    const match = byFp.get(String(cand.fingerprint).toLowerCase());
    const bad = problems(cand, minPrs);
    if (bad.length) return { ...cand, status: "invalid", reasons: bad };
    if (!match) return { ...cand, status: "new" };
    if (match.state === "OPEN") return { ...cand, status: "duplicate", existing: match.number };
    const seen = toTime(cand.last_seen), closed = toTime(match.closedAt);
    return { ...cand, status: seen !== null && closed !== null && seen > closed ? "regressed" : "resolved", existing: match.number };
  });
}

export const DEFAULT_CRITERIA: Record<string, string[]> = {
  bug: ["The failure no longer reproduces with the steps below",
    "A test reproduces the original failure and now passes",
    "No new errors with this fingerprint after the fix is deployed"],
  ux: ["The element responds visibly on the first click",
    "A test or recorded check covers the interaction"],
  tracking: ["The route sends a $pageview (or the named event) to PostHog",
    "A test or recorded manual check confirms the event fires once per visit"],
  perf: ["LCP p75 for this page is under budget in a production-like build",
    "The cause of the slowness is identified in the PR description"],
  process: ["The rule or check that would have caught this is written down where the lanes read it "
    + "(CLAUDE.md, a lint rule, a test helper or a skill)",
    "A test or check fails on the pattern quoted in the evidence and passes after the change",
    "The next merged PRs show no review or QA comment of this shape"],
  refactor: ["Behaviour is unchanged: no public interface, output or test expectation changes",
    "The existing test suite still passes, unchanged",
    "The simplification is measurable: the PR states the before/after count "
    + "(lines, files, modules or call sites) for the code named in the evidence"],
  feature: ["The behaviour described above works end to end",
    "A test covers it"],
  task: ["The outcome described above is done and visible",
    "A test or recorded check shows it"],
};

const SOURCE_NAMES: Record<string, string> = {
  sentry: "Sentry", posthog: "PostHog", github: "GitHub issues", prs: "merged PR reviews", architecture: "an architecture review",
};

const TRIAGE_NOTE = "\n> ⚠️ The verifier could not confirm this. It needs a human look before Ready.";
const or = (value: unknown, fallback: string): string => (truthy(value) ? pyStr(value) : fallback);
const capitalize = (text: string) => head(text, 1).toUpperCase() + [...text].slice(1).join("").toLowerCase();

/** Issue body for a verified candidate. `card` = candidate + verifier fields. */
export function render(card: Dict): string {
  const src = SOURCE_NAMES[card.source] ?? capitalize(String(card.source));
  const lines = [`**Found by factory collect** from ${src}${truthy(card.url) ? ` ([source](${card.url}))` : ""}.`];
  if (card.verdict === "unclear") lines.push(TRIAGE_NOTE);
  lines.push("", "## What is happening", "", or(card.what, or(card.summary, pyStr(card.title))), "", "## Evidence", "");
  const has = (v: unknown) => v !== null && v !== undefined;
  if (has(card.count) || has(card.users)) lines.push(`- **${thousands(card.count)}** events from **${thousands(card.users)}** users`);
  if (truthy(card.first_seen) || truthy(card.last_seen)) lines.push(`- First seen ${or(card.first_seen, "?")}, last seen ${or(card.last_seen, "?")}`);
  const ev: Dict = card.evidence || {};
  for (const pr of (ev.prs || []) as Dict[]) {
    const quoted = truthy(pr.quote) ? `: “${scrub(pr.quote, 200)}”` : "";
    lines.push(`- PR #${pyStr(pr.number)}${truthy(pr.role) ? ` (${pr.role})` : ""}${quoted}`);
  }
  for (const loc of (ev.files || []) as unknown[]) lines.push(`- \`${pyStr(loc)}\``);
  if (truthy(ev.short_id)) lines.push(`- Sentry ${ev.short_id}${truthy(ev.culprit) ? ` in \`${ev.culprit}\`` : ""}`);
  for (const frame of (ev.frames || []) as unknown[]) lines.push(`  - \`${pyStr(frame)}\``);
  if (truthy(ev.path)) lines.push(`- Page: \`${ev.path}\``);
  else if (truthy(card.page)) lines.push(`- Page: \`${card.page}\``);
  if (truthy(ev.element)) lines.push(`- Element: \`${head(pyStr(ev.element), 200)}\``);
  if (truthy(ev.lcp_p75_ms)) lines.push(`- LCP p75: ${thousands(ev.lcp_p75_ms)} ms`);
  for (const note of (card.notes || []) as unknown[]) lines.push(`- ${pyStr(note)}`);
  if (truthy(card.cause)) lines.push("", "## Likely cause", "", pyStr(card.cause));
  if (truthy(card.repro)) {
    lines.push("", "## Steps to reproduce", "");
    (card.repro as unknown[]).forEach((step, i) => lines.push(`${i + 1}. ${pyStr(step)}`));
  }
  const criteria: unknown[] = truthy(card.acceptance) ? card.acceptance : DEFAULT_CRITERIA[card.kind ?? "bug"] ?? DEFAULT_CRITERIA.bug!;
  lines.push("", "## Acceptance criteria", "", ...criteria.map((c) => `- [ ] ${pyStr(c)}`));
  lines.push("", `<sub>factory-fingerprint: \`${pyStr(card.fingerprint)}\`</sub>`);
  return `${lines.join("\n")}\n`;
}

/** Comment left on an adopted issue: the issue body stays the user's own. */
export function adoptionNote(card: Dict): string {
  const lines = ["📥 **Adopted by factory collect** into Backlog."];
  if (card.verdict === "unclear") lines.push(TRIAGE_NOTE);
  if (truthy(card.what)) lines.push("", pyStr(card.what));
  if (truthy(card.cause)) lines.push("", `**Likely cause:** ${pyStr(card.cause)}`);
  if (truthy(card.acceptance)) {
    lines.push("", "**Suggested acceptance criteria** (copy into the issue if they fit):", "");
    lines.push(...(card.acceptance as unknown[]).map((c) => `- [ ] ${pyStr(c)}`));
  }
  lines.push("", `<sub>factory-fingerprint: \`${pyStr(card.fingerprint)}\`</sub>`);
  return `${lines.join("\n")}\n`;
}

export function labelsFor(card: Dict): string[] {
  const labels = [COLLECTED_LABEL, `source:${pyStr(card.source)}`, `kind:${pyStr("kind" in card ? card.kind : "bug")}`];
  if (card.verdict === "unclear") labels.push(TRIAGE_LABEL);
  return labels;
}

function fileCard(cfg: Config, card: Dict): Dict {
  const repo = String(cfg.repo);
  const colors: Record<string, string> = { [COLLECTED_LABEL]: "0e8a16", [TRIAGE_LABEL]: "fbca04" };
  const labels = labelsFor(card);
  for (const label of labels) { // an existing label makes this fail; that is fine
    spawnSync("gh", ["label", "create", label, "--repo", repo, "--color", colors[label] ?? "c5def5", "--description", "Managed by factory collect"]);
  }
  const urlOf = (n: string): string => JSON.parse(gh(["issue", "view", n, "--repo", repo, "--json", "url"])).url;
  let url: string, number: number;
  if (truthy(card.adopt)) {
    if (!Number.isInteger(card.number)) throw new Fail(`collect: a card to adopt needs the issue's number (got ${JSON.stringify(card.number ?? null)})`);
    const n = pyStr(card.number);
    gh(["issue", "edit", n, "--repo", repo, ...labels.flatMap((lb) => ["--add-label", lb])]);
    gh(["issue", "comment", n, "--repo", repo, "--body-file", "-"], adoptionNote(card));
    url = truthy(card.url) ? card.url : urlOf(n);
    number = Number(n);
  } else if (card.status === "regressed" && truthy(card.existing)) {
    const n = pyStr(card.existing);
    gh(["issue", "reopen", n, "--repo", repo]);
    // State from the card's first life: a wave skips factory:needs-human, and
    // an old bounce count sends the first failure straight to Blocked.
    const old: Dict[] = JSON.parse(gh(["issue", "view", n, "--repo", repo, "--json", "labels"])).labels || [];
    const stale = old.map((lb) => String(lb.name)).filter((name) => name === "factory:needs-human" || name.startsWith("factory:bounce-"));
    if (stale.length) gh(["issue", "edit", n, "--repo", repo, ...stale.flatMap((lb) => ["--remove-label", lb])]);
    gh(["issue", "comment", n, "--repo", repo, "--body-file", "-"], `🔁 **Regressed**: seen again after this was closed.\n\n${render(card)}`);
    url = urlOf(n);
    number = Number(n);
  } else {
    const out = gh(["issue", "create", "--repo", repo, "--title", pyStr(card.title), "--body-file", "-", ...labels.flatMap((lb) => ["--label", lb])], render(card));
    url = splitLines(out.trim()).at(-1) ?? "";
    number = Number(url.replace(/\/+$/, "").split("/").at(-1));
    if (!Number.isInteger(number)) throw new Fail(`collect: gh issue create did not print an issue URL (got ${JSON.stringify(url)})`);
  }
  gh(["project", "item-add", String(cfg.project_number), "--owner", String(cfg.owner), "--url", url]);
  // moved false: the issue is filed and on the board, but not in Backlog.
  const moved = spawnSync("bash", [join(import.meta.dirname, "board.sh"), "move", String(number), "backlog"],
    { stdio: ["ignore", "ignore", "inherit"] }).status === 0;
  return { number, url, status: truthy(card.adopt) ? "adopted" : "status" in card ? card.status : "new", moved };
}

// --- CLI --------------------------------------------------------------------

type Source = {
  check: (cfg: Config) => Dict | Promise<Dict>;
  fetch: (cfg: Config, days: number, sinceIso: string) => Fetched | Promise<Fetched>;
};
const SOURCES: Record<string, Source> = {
  sentry: { check: sentryCheck, fetch: sentryFetch },
  posthog: { check: posthogCheck, fetch: posthogFetch },
  github: { check: githubCheck, fetch: githubFetch },
  prs: { check: prsCheck, fetch: prsFetch },
  architecture: { check: architectureCheck, fetch: architectureFetch },
};
const OPT_IN = ["github", "prs", "architecture"]; // run by default only with enabled: true

/** Sources a bare /factory:collect runs. */
export function defaultSources(cfg: Config): string[] {
  return Object.keys(SOURCES).filter((name) => {
    const b = block(cfg, name);
    if (b.enabled === false) return false;
    return OPT_IN.includes(name) ? b.enabled === true : Object.keys(b).length > 0;
  });
}

const emit = (obj: unknown): void => io.print(`${JSON.stringify(obj, null, 2)}\n`);

async function runSource(cmd: string, source: string, since: string): Promise<number> {
  const cfg = loadConfig();
  const { check, fetch: fetchSource } = SOURCES[source]!;
  try {
    if (cmd === "check") {
      emit({ source, status: "ok", ...(await check(cfg)) });
      return EXIT_OK;
    }
    const window = since || (isRecord(cfg.collect) && typeof cfg.collect.since === "string" && cfg.collect.since) || "14d";
    const [days, sinceIso] = parseSince(window);
    const [candidates, raw, errors] = await fetchSource(cfg, days, sinceIso);
    emit({ source, status: "ok", since: sinceIso, days, candidates, raw, partial_errors: errors });
    return EXIT_OK;
  } catch (e) {
    if (e instanceof Disabled) {
      emit({ source, status: "disabled", error: e.message });
      return EXIT_DISABLED;
    }
    if (e instanceof Unavailable) {
      emit({ source, status: "unavailable", error: e.message });
      return EXIT_UNAVAILABLE;
    }
    throw e;
  }
}

class Usage extends Error {}

async function run(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { since: { type: "string", default: "" } } });
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  const [cmd, arg, ...extra] = parsed.positionals;
  if (extra.length) throw new Usage(`unexpected argument: ${extra[0]}`);

  if (cmd === "sources") {
    if (arg) throw new Usage(`unexpected argument: ${arg}`);
    emit({ default: defaultSources(loadConfig()), all: Object.keys(SOURCES), agent_run: ["architecture"], adopts: ["github"], raw_only: ["prs", "architecture"] });
    return EXIT_OK;
  }
  if (cmd === "check" || cmd === "fetch") {
    if (!arg || !(arg in SOURCES)) throw new Usage(`source must be one of ${Object.keys(SOURCES).sort().join(", ")}`);
    return runSource(cmd, arg, parsed.values.since);
  }
  if (cmd !== "dedupe" && cmd !== "render" && cmd !== "file") {
    throw new Usage(`unknown command: ${cmd ?? "(none)"} (sources, check, fetch, dedupe, render, file)`);
  }
  if (!arg) throw new Usage(`${cmd} needs a JSON file, or - for stdin`);

  const data: Json = JSON.parse(readFileSync(arg === "-" ? 0 : arg, "utf8"));
  if (cmd === "render") {
    io.print(render(data));
    return EXIT_OK;
  }
  const cfg = loadConfig();
  const minPrs = int(prsSettings(cfg).min_prs);
  if (cmd === "dedupe") {
    const cands: Dict[] = isRecord(data) ? data.candidates ?? data : data;
    const limit = int(architectureSettings(cfg).max_findings);
    const out = classify(cands, filedCards(String(cfg.repo)), minPrs);
    for (const item of out.filter((o) => o.source === "architecture").slice(limit)) {
      Object.assign(item, { status: "invalid", reasons: [`over collect.architecture.max_findings (${limit})`] });
    }
    emit({ candidates: out, architecture_proposed: cands.filter((c) => c.source === "architecture").length });
    return EXIT_OK;
  }
  const cards: Dict[] = Array.isArray(data) ? data : [data];
  const invalid = Object.fromEntries(cards.map((c) => [String(c.fingerprint ?? null), problems(c, minPrs)]).filter(([, bad]) => bad!.length));
  if (Object.keys(invalid).length) {
    emit({ error: "refusing to file invalid candidates", invalid });
    return EXIT_USAGE;
  }
  emit({ filed: cards.map((c) => fileCard(cfg, c)) });
  return EXIT_OK;
}

export async function main(argv: string[]): Promise<number> {
  try {
    return await run(argv);
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`collect: ${e.message}`);
      return 2;
    }
    if (e instanceof Fail) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
