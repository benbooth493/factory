// Offline tests for scripts/collect.ts. Replays canned Sentry, PostHog and gh payloads. Run: npm test

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { type TestContext, test } from "node:test";
import * as collect from "../scripts/collect.ts";
import { dropQuery, pyRound, shortHash, thousands } from "../scripts/lib/py.ts";
import { FIXTURES, TESTS, run, tempDir } from "./helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: fixtures and results are loose JSON
type Json = any;
const fixture = (name: string): Json => JSON.parse(readFileSync(join(FIXTURES, "collect", name), "utf8"));

const CFG = {
  owner: "acme", project_number: 5, repo: "acme/app",
  collect: {
    sentry: { org: "acme", project: "web", min_events: 5 },
    posthog: { project_id: 42, host: "https://eu.posthog.com", min_events: 10, min_users: 2, failure_events: ["checkout_failed", "bad'; DROP"] },
  },
};

type Call = { method: string; url: string; headers: Record<string, string>; body: Json };

/** Routes requests to fixtures and records them. `failOn` makes a matching URL or query fail. */
function fakeHttp(t: TestContext, failOn: string[] = []) {
  const calls: Call[] = [];
  const state = { calls, failOn };
  const original = collect.io.http;
  t.after(() => { collect.io.http = original; });
  collect.io.http = async (method, url, headers, body: Json) => {
    calls.push({ method, url, headers, body });
    if (state.failOn.some((f) => url.includes(f) || body?.query?.query?.includes(f))) throw new collect.Unavailable("HTTP 403 (token lacks a needed scope)");
    if (url.includes("/events/latest/")) return fixture("sentry_latest_event.json");
    if (url.includes("/issues/")) return fixture("sentry_issues.json");
    if (url.includes("/api/0/projects/")) return { slug: "web" };
    if (url.includes("/query/")) {
      const q: string = body.query.query;
      for (const key of ["$exception", "$rageclick", "$dead_click", "$web_vitals", "survey sent", "$pageview", "checkout_failed", "INTERVAL 1 DAY"]) {
        if (q.includes(key)) return fixture("posthog.json")[key];
      }
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return state;
}

/** Answers read-only gh calls from fixtures. */
function fakeGh(t: TestContext, opts: { remaining?: number; failOn?: string[] } = {}) {
  const calls: string[][] = [];
  const state = { calls, remaining: opts.remaining ?? 5000, failOn: opts.failOn ?? [] };
  const notes = fixture("prs_notes.json");
  const original = collect.io.gh;
  t.after(() => { collect.io.gh = original; });
  collect.io.gh = (...args) => {
    calls.push(args);
    const joined = args.join(" ");
    if (state.failOn.some((f) => joined.includes(f))) throw new collect.Unavailable(`gh ${args[0]} failed: HTTP 403`);
    const two = args.slice(0, 2).join(" ");
    if (two === "project item-list") return JSON.stringify(fixture("github_board.json"));
    if (two === "issue list") return JSON.stringify(fixture(args.includes("open") ? "github_issues.json" : "prs_issues.json"));
    if (two === "pr list") return JSON.stringify(fixture("prs_merged.json"));
    if (joined === "api rate_limit") return JSON.stringify({ resources: { core: { remaining: state.remaining, reset: 1798000000 } } });
    if (args[0] === "api") {
      const parts = args[1]!.split("?")[0]!.split("/");
      const kind = parts.at(-1) === "reviews" ? "reviews" : parts.at(-3) === "pulls" ? "inline" : "issues";
      return JSON.stringify(notes[parts.at(-2)!][kind]);
    }
    throw new Error(`unexpected gh ${joined}`);
  };
  return state;
}

function env(t: TestContext, vars: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(vars)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

const TOKENS = { SENTRY_AUTH_TOKEN: "test-sentry", POSTHOG_PERSONAL_API_KEY: "test-posthog" };

/** Run the CLI in this process with a config file; returns [exit code, parsed stdout]. */
async function cli(t: TestContext, argv: string[], cfg: unknown = CFG): Promise<[number, Json]> {
  const file = join(tempDir(t), "factory.json");
  writeFileSync(file, JSON.stringify(cfg));
  env(t, { FACTORY_CONFIG: file });
  let out = "";
  const original = collect.io.print;
  collect.io.print = (text) => { out += text; };
  try {
    return [await collect.main(argv), JSON.parse(out)];
  } finally {
    collect.io.print = original;
  }
}

// --- --since

const NOW = new Date(Date.UTC(2026, 9, 27, 12, 0));

test("since: relative", () => {
  assert.equal(collect.parseSince("14d", NOW)[0], 14);
  assert.equal(collect.parseSince("2w", NOW)[0], 14);
  assert.equal(collect.parseSince("12h", NOW)[0], 1);
  assert.equal(collect.parseSince("14d", NOW)[1], "2026-10-13T12:00:00+00:00");
});

test("since: a date", () => {
  const [days, start] = collect.parseSince("2026-10-01", NOW);
  assert.equal(days, 27);
  assert.equal(start, "2026-10-01T00:00:00+00:00");
});

test("since: bad input and the future are refused", () => {
  assert.throws(() => collect.parseSince("soon", NOW), collect.Fail);
  assert.throws(() => collect.parseSince("2027-01-01", NOW), collect.Fail);
  assert.throws(() => collect.parseSince("2026-02-30", NOW), collect.Fail);
});

// --- Sentry

test("sentry: fetch filters and shapes", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [cands] = await collect.sentryFetch(CFG, 14);
  assert.deepEqual(cands.map((c) => c.fingerprint), ["sentry:101", "sentry:102"]);
  const first = cands[0]!;
  assert.deepEqual([first.count, first.users, first.kind], [840, 120, "bug"]);
  assert.equal(first.evidence.frames[0], "src/cart/total.ts:42 in computeTotal");
  assert.equal(first.evidence.frames.length, 2, "only in-app frames");
});

test("sentry: the query uses the window and a bearer token", async (t) => {
  const http = fakeHttp(t);
  env(t, TOKENS);
  await collect.sentryFetch(CFG, 30);
  const { url, headers } = http.calls[0]!;
  assert.ok(url.includes("lastSeen%3A-30d"));
  assert.ok(url.includes("is%3Aunresolved"));
  assert.ok(url.includes("query=is%3Aunresolved+lastSeen"), "a space is sent as +");
  assert.equal(headers.Authorization, "Bearer test-sentry");
});

test("sentry: a failed latest-event read still reports the issue", async (t) => {
  fakeHttp(t, ["/events/latest/"]);
  env(t, TOKENS);
  const [cands] = await collect.sentryFetch(CFG, 14);
  assert.equal(cands.length, 2);
  assert.deepEqual(cands[0]!.evidence.frames, []);
});

// --- PostHog

test("posthog: fetch reads every signal", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [cands, raw, errors] = await collect.posthogFetch(CFG, 14);
  assert.deepEqual([...new Set(cands.map((c) => c.fingerprint.split(":")[1]))].sort(), ["deadclick", "exception", "failure", "rageclick", "slow"]);
  assert.deepEqual(errors, {});
  assert.equal(raw.surveys.length, 2);
  assert.ok(raw.pageview_paths.some((r: Json) => r.path === "/pricing"));
});

test("posthog: rows under min_users are left out", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [cands] = await collect.posthogFetch(CFG, 14);
  assert.ok(!cands.map((c) => c.title).join(" ").includes("/lonely"));
});

test("posthog: fingerprints are stable, and the same as the Python ones", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [a] = await collect.posthogFetch(CFG, 14);
  const [b] = await collect.posthogFetch(CFG, 14);
  assert.deepEqual(a.map((c) => c.fingerprint), b.map((c) => c.fingerprint));
  // Cards filed before the port carry these: sha1 of the parts joined by \x1f, None for a missing part.
  assert.equal(shortHash("019a-issue-1"), "ca7bd721ede7");
  assert.equal(shortHash("/pricing", null), "9c314012b049");
});

test("posthog: no query strings leak", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [cands] = await collect.posthogFetch(CFG, 14);
  const pricing = cands.find((c) => c.evidence.path === "/pricing")!;
  assert.equal(pricing.page, "https://app.acme.dev/pricing");
  assert.ok(!JSON.stringify(cands).includes("email"));
  assert.ok(!collect.render(pricing).includes("email"));
});

test("posthog: failure event names are sanitised", () => {
  const queries = collect.phQueries(collect.posthogSettings(CFG), 14);
  assert.ok(queries.failures!.includes("'checkout_failed'"));
  assert.ok(!queries.failures!.includes("DROP"));
});

test("posthog: partial errors are reported", async (t) => {
  fakeHttp(t, ["$web_vitals"]);
  env(t, TOKENS);
  const [cands, , errors] = await collect.posthogFetch(CFG, 14);
  assert.ok("slow_pages" in errors);
  assert.ok(cands.length > 0);
});

test("posthog: everything failing is unavailable", async (t) => {
  fakeHttp(t, ["/query/"]);
  env(t, TOKENS);
  await assert.rejects(collect.posthogFetch(CFG, 14), collect.Unavailable);
});

// --- the command line for sources

test("cli: fetch ok", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [code, out] = await cli(t, ["fetch", "sentry", "--since", "7d"]);
  assert.deepEqual([code, out.status, out.days], [0, "ok", 7]);
  assert.deepEqual(Object.keys(out), ["source", "status", "since", "days", "candidates", "raw", "partial_errors"]);
});

test("cli: a missing token is unavailable, not empty", async (t) => {
  fakeHttp(t);
  env(t, { SENTRY_AUTH_TOKEN: undefined });
  const cwd = process.cwd();
  process.chdir(tempDir(t)); // no .env here, not a git repo
  t.after(() => process.chdir(cwd));
  const [code, out] = await cli(t, ["fetch", "sentry"]);
  assert.equal(code, collect.EXIT_UNAVAILABLE);
  assert.equal(out.status, "unavailable");
  assert.ok(!("candidates" in out));
});

test("cli: the token is read from the repo's .env", async (t) => {
  const http = fakeHttp(t);
  env(t, { SENTRY_AUTH_TOKEN: undefined });
  const dir = tempDir(t);
  writeFileSync(join(dir, ".env"), "# comment\nexport SENTRY_AUTH_TOKEN='from-dotenv'\n");
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
  const [code] = await cli(t, ["fetch", "sentry"]);
  assert.equal(code, 0);
  assert.equal(http.calls[0]!.headers.Authorization, "Bearer from-dotenv");
});

test("cli: an API error is unavailable", async (t) => {
  fakeHttp(t, ["/issues/"]);
  env(t, TOKENS);
  const [code, out] = await cli(t, ["fetch", "sentry"]);
  assert.equal(code, collect.EXIT_UNAVAILABLE);
  assert.ok(out.error.includes("403"));
});

test("cli: a disabled source", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [code, out] = await cli(t, ["fetch", "posthog"], { ...CFG, collect: { posthog: { enabled: false, project_id: 1 } } });
  assert.deepEqual([code, out.status], [collect.EXIT_DISABLED, "disabled"]);
});

test("cli: check", async (t) => {
  fakeHttp(t);
  env(t, TOKENS);
  const [code, out] = await cli(t, ["check", "posthog"]);
  assert.equal(code, 0);
  assert.ok(out.detail.includes("1234 events"));
});

test("cli: bad usage exits 2, bad input exits 1", async (t) => {
  assert.equal(run("collect.ts", ["nonsense"]).code, 2);
  assert.equal(run("collect.ts", ["fetch", "nope"]).code, 2);
  assert.equal(run("collect.ts", ["fetch"]).code, 2);
  const cfg = join(tempDir(t), "factory.json");
  writeFileSync(cfg, JSON.stringify(CFG));
  const r = run("collect.ts", ["fetch", "sentry", "--since", "soon"], { env: { FACTORY_CONFIG: cfg, ...TOKENS } });
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes("--since must look like"));
  assert.equal(run("collect.ts", ["sources"], { env: { FACTORY_CONFIG: join(tempDir(t), "absent.json") } }).code, 1);
});

// --- dedupe

const CARDS: collect.FiledCard[] = [
  { number: 1, state: "OPEN", closedAt: null, fingerprint: "sentry:101" },
  { number: 2, state: "CLOSED", closedAt: "2026-10-01T00:00:00Z", fingerprint: "sentry:102" },
  { number: 3, state: "CLOSED", closedAt: "2026-10-25T00:00:00Z", fingerprint: "sentry:103" },
];

test("dedupe: new, duplicate, regressed, resolved", () => {
  const cands = [
    { fingerprint: "sentry:101", last_seen: "2026-10-26T00:00:00Z" },
    { fingerprint: "sentry:102", last_seen: "2026-10-20T08:00:00.123+00:00" },
    { fingerprint: "sentry:103", last_seen: "2026-10-20T00:00:00Z" },
    { fingerprint: "sentry:999", last_seen: "2026-10-26T00:00:00Z" },
  ];
  const got = Object.fromEntries(collect.classify(cands, CARDS).map((c) => [c.fingerprint, [c.status, c.existing ?? null]]));
  assert.deepEqual(got, { "sentry:101": ["duplicate", 1], "sentry:102": ["regressed", 2], "sentry:103": ["resolved", 3], "sentry:999": ["new", null] });
});

test("dedupe: an open card wins over a closed one", () => {
  const cards = [...CARDS, { number: 9, state: "OPEN", closedAt: null, fingerprint: "sentry:102" }];
  const got = collect.classify([{ fingerprint: "sentry:102", last_seen: "2026-10-26" }], cards)[0]!;
  assert.deepEqual([got.status, got.existing], ["duplicate", 9]);
});

test("dedupe: timestamps in the forms the sources send", () => {
  const at = Date.UTC(2026, 9, 20, 8, 0, 0);
  for (const text of ["2026-10-20T08:00:00Z", "2026-10-20 08:00:00", "2026-10-20T08:00:00", "2026-10-20T10:00:00+02:00", "2026-10-20T03:00:00-0500", "20261020T080000Z"]) {
    assert.equal(collect.toTime(text), at, text);
  }
  assert.equal(collect.toTime("2026-10-20T08:00:00.123456Z"), at + 123);
  assert.equal(collect.toTime("2026-10-20"), Date.UTC(2026, 9, 20));
  for (const bad of [null, "", "garbage", "2026-13-01", "2026-02-30T00:00:00Z", 1798000000]) assert.equal(collect.toTime(bad), null, String(bad));
});

// --- render

const CARD = {
  source: "sentry", kind: "bug", fingerprint: "sentry:101", title: "TypeError: x is undefined",
  url: "https://sentry.io/i/101", count: 840, users: 120, first_seen: "2026-10-01", last_seen: "2026-10-26",
  evidence: { short_id: "WEB-1A", culprit: "computeTotal", frames: ["src/cart/total.ts:42 in computeTotal"] },
  verdict: "real", cause: "Empty cart has no items array.", repro: ["Open /cart with an empty basket", "Click Checkout"],
};

test("render: the issue body", () => {
  const body = collect.render(CARD);
  for (const want of ["## Acceptance criteria", "- [ ] ", "**840** events from **120** users", "1. Open /cart"]) assert.ok(body.includes(want), want);
  assert.ok(!body.includes("needs a human"));
  assert.equal(collect.FP_RE.exec(body)?.[1], "sentry:101", "fingerprint round-trips");
});

test("render: an unclear verdict gets the triage note and label", () => {
  const card = { ...CARD, verdict: "unclear" };
  assert.ok(collect.render(card).includes("needs a human look"));
  assert.ok(collect.labelsFor(card).includes("needs-triage"));
});

test("render: custom criteria replace the defaults", () => {
  const body = collect.render({ ...CARD, acceptance: ["Cart total shows £0.00 when empty"] });
  assert.ok(body.includes("- [ ] Cart total shows £0.00 when empty"));
  assert.ok(!body.includes("A test reproduces"));
});

test("render: a rendered card passes the writing check", () => {
  const body = collect.render({
    source: "sentry", kind: "bug", fingerprint: "sentry:1", title: "Checkout crashes on empty cart", what: "The page crashes.",
    count: 12, users: 3, acceptance: ["Empty cart renders"],
  });
  const r = run("check-writing.ts", ["card", "-"], { stdin: body });
  assert.deepEqual([r.code, r.stdout], [0, ""], r.stderr);
});

test("render: numbers and missing values print as they always have", () => {
  assert.equal(thousands(1234567.9), "1,234,567");
  assert.equal(thousands("1234"), "1,234");
  assert.equal(thousands(null), "?");
  assert.equal(thousands("n/a"), "n/a");
  assert.equal(pyRound(0.0625, 3), 0.062, "an exact tie goes to the even neighbour");
  assert.equal(pyRound(0.955, 2), 0.95, "0.955 is stored just below itself");
});

// --- github, prs, architecture

test("github: only open issues that are not on the board", (t) => {
  fakeGh(t);
  const [cands, raw, errors] = collect.githubFetch(CFG);
  assert.deepEqual(cands.map((c) => c.number), [12, 13, 17]);
  assert.deepEqual(errors, {});
  assert.equal(raw.truncated, false);
});

test("github: candidates are adoptions with stable fingerprints", (t) => {
  fakeGh(t);
  const [cands] = collect.githubFetch(CFG);
  const byN = Object.fromEntries(cands.map((c) => [c.number, c]));
  assert.ok(cands.every((c) => c.adopt));
  assert.equal(byN[12]!.fingerprint, "github:12");
  assert.deepEqual([byN[12]!.kind, byN[13]!.kind, byN[17]!.kind], ["bug", "feature", "task"]);
});

test("github: personal data is scrubbed", (t) => {
  fakeGh(t);
  const dumped = JSON.stringify(collect.githubFetch(CFG)[0]);
  assert.ok(!dumped.includes("jo@example.com"));
  assert.ok(!dumped.includes("token=abc123"));
  assert.ok(dumped.includes("https://app.acme.dev/export"));
});

test("scrub: emails, mentions and query strings, in any script", () => {
  assert.equal(collect.scrub("mail jo@example.com or naïve@exämple.com"), "mail <email> or <email>");
  assert.equal(collect.scrub("ping @dana, not a@b or path/@x"), "ping @someone, not a@b or path/@x");
  assert.equal(collect.scrub("see https://h/p?token=1#f) and (http://h2/?q)"), "see https://h/p) and (http://h2/)");
  assert.equal(collect.scrub("🎉".repeat(10), 4), "🎉🎉🎉🎉 …", "trimmed by characters, never mid-emoji");
  assert.equal(collect.scrub(null), "");
  assert.equal(dropQuery("HTTPS://Host:8443/a b?c"), "https://Host:8443/a b");
  assert.equal(dropQuery("app.acme.dev/no-scheme?x=1"), "app.acme.dev/no-scheme");
});

test("github: a failed board read is unavailable", (t) => {
  fakeGh(t, { failOn: ["item-list"] });
  assert.throws(() => collect.githubFetch(CFG), collect.Unavailable);
});

test("github: a partial board read is unavailable", (t) => {
  const gh = fakeGh(t);
  const inner = collect.io.gh;
  collect.io.gh = (...args) => (args[1] === "item-list" ? JSON.stringify({ ...fixture("github_board.json"), totalCount: 900 }) : inner(...args));
  assert.throws(() => collect.githubFetch(CFG), collect.Unavailable);
  assert.equal(gh.calls.length, 0, "the stand-in answered the board read");
});

test("github: disabled", () => {
  assert.throws(() => collect.githubFetch({ ...CFG, collect: { github: { enabled: false } } }), collect.Disabled);
});

test("github: an adopted issue dedupes by number", () => {
  const cards = [{ number: 12, state: "OPEN", closedAt: null, fingerprint: "github:12" }];
  assert.equal(collect.classify([{ source: "github", kind: "bug", fingerprint: "github:12" }], cards)[0]!.status, "duplicate");
});

const SINCE = "2026-10-13T00:00:00+00:00";

test("prs: raw material only", (t) => {
  fakeGh(t);
  const [cands, raw, errors] = collect.prsFetch(CFG, 14, SINCE);
  assert.deepEqual(cands, [], "the skill clusters patterns; the script never invents candidates");
  assert.deepEqual(raw.prs.map((p: Json) => p.number), [31, 34, 36]);
  assert.equal(raw.min_prs, 2);
  assert.deepEqual(errors, {});
});

test("prs: roles and noise", (t) => {
  fakeGh(t);
  const [, raw] = collect.prsFetch(CFG, 14, SINCE);
  const [pr31, pr34] = raw.prs;
  const roles = pr31.notes.map((n: Json) => n.role);
  assert.ok(roles.includes("qa_fail"));
  assert.ok(roles.includes("review_approved"));
  assert.ok(!roles.includes("qa_pass"), "passing QA reports are not problems");
  assert.ok(!pr31.notes.some((n: Json) => n.body === "LGTM"));
  const inline = pr31.notes.find((n: Json) => n.where === "inline");
  assert.deepEqual([inline.author, inline.path, inline.line], ["bot", "src/reports/monthly.ts", 42]);
  assert.equal(pr34.notes[0].role, "review_findings");
  assert.equal(pr34.notes[1].line, 18);
});

test("prs: bounce labels from the PR and its linked issue", (t) => {
  fakeGh(t);
  const [, raw] = collect.prsFetch(CFG, 14, SINCE);
  assert.deepEqual(raw.prs[0].linked_issues, [21]);
  assert.deepEqual(raw.prs[0].bounce_labels, ["bounce:logic_bug"]);
  assert.deepEqual(raw.bounce_reasons, { logic_bug: [31, 34] });
});

test("prs: personal data is scrubbed", (t) => {
  fakeGh(t);
  const dumped = JSON.stringify(collect.prsFetch(CFG, 14, SINCE)[1]);
  for (const leak of ["dana@acme.dev", "@dana", "diff=split"]) assert.ok(!dumped.includes(leak), leak);
  assert.ok(!dumped.includes("login"), "author logins are reduced to human/bot");
});

test("prs: the window and limit reach gh", (t) => {
  const gh = fakeGh(t);
  const [, raw] = collect.prsFetch({ ...CFG, collect: { prs: { limit: 3 } } }, 14, SINCE);
  const prList = gh.calls.find((c) => c[0] === "pr" && c[1] === "list")!;
  assert.ok(prList.includes("merged:>=2026-10-13"));
  assert.equal(prList[prList.indexOf("--limit") + 1], "3");
  assert.equal(raw.truncated, true, "a full page means there may be more");
});

test("prs: the rate limit caps how many PRs are read", (t) => {
  fakeGh(t, { remaining: 56 }); // (56 - 50) / 3 = 2 PRs affordable
  const [, raw] = collect.prsFetch(CFG, 14, SINCE);
  assert.equal(raw.prs.length, 2);
  assert.equal(raw.truncated, true);
});

test("prs: an exhausted budget is unavailable", (t) => {
  fakeGh(t, { remaining: 10 });
  assert.throws(() => collect.prsFetch(CFG, 14, SINCE), /budget.*after 04:26 UTC/);
});

test("prs: comment volume is capped", (t) => {
  fakeGh(t);
  const [, raw] = collect.prsFetch({ ...CFG, collect: { prs: { max_comments: 1, body_chars: 20 } } }, 14, SINCE);
  assert.equal(raw.prs[0].notes.length, 1);
  assert.ok([...raw.prs[0].notes[0].body].length <= 22);
});

test("prs: every PR failing is unavailable", (t) => {
  fakeGh(t, { failOn: ["repos/acme/app/"] });
  assert.throws(() => collect.prsFetch(CFG, 14, SINCE), collect.Unavailable);
});

test("prs: a failed PR list is unavailable", (t) => {
  fakeGh(t, { failOn: ["pr list"] });
  assert.throws(() => collect.prsFetch(CFG, 14, SINCE), collect.Unavailable);
});

test("architecture: gathers context, no candidates", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "docs", "adr"), { recursive: true });
  writeFileSync(join(dir, "docs", "adr", "0001-use-postgres.md"), "");
  writeFileSync(join(dir, "CONTEXT.md"), "");
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
  const [cands, raw] = collect.architectureFetch(CFG, 14, SINCE);
  assert.deepEqual(cands, []);
  assert.deepEqual([raw.runner, raw.context_md, raw.max_findings], ["agent", true, 5]);
  assert.deepEqual(raw.adrs, ["docs/adr/0001-use-postgres.md"]);
});

test("architecture: disabled", () => {
  assert.throws(() => collect.architectureFetch({ ...CFG, collect: { architecture: { enabled: false } } }, 14, "x"), collect.Disabled);
});

// --- candidates the skill builds (prs, architecture)

const PRS_CAND = {
  source: "prs", kind: "bug", fingerprint: "prs:date-only-strings-read-in-local-time", title: "Parse date-only strings as UTC everywhere",
  evidence: {
    prs: [{ number: 31, role: "qa_fail", quote: "Sep 1 rows land in August" }, { number: 34, role: "review_findings", quote: "ping @dana" }],
    files: ["src/reports/monthly.ts:42", "src/budgets/alerts.ts:18"],
  },
};
const ARCH_CAND = {
  source: "architecture", kind: "refactor", fingerprint: "arch:merge-duplicate-date-helpers", title: "Merge the three date helpers into one module",
  evidence: { files: ["src/lib/dates.ts:1", "src/utils/time.ts:12"] },
};

test("rules: valid candidates pass", () => {
  assert.deepEqual(collect.classify([PRS_CAND, ARCH_CAND], []).map((g) => g.status), ["new", "new"]);
});

test("rules: a prs pattern must recur", () => {
  const got = collect.classify([{ ...PRS_CAND, evidence: { prs: [{ number: 31 }, { number: 31 }] } }], [])[0]!;
  assert.equal(got.status, "invalid");
  assert.ok(got.reasons[0].includes("2+ PRs"));
});

test("rules: prs kind and fingerprint", () => {
  assert.equal(collect.problems({ ...PRS_CAND, kind: "ux", fingerprint: "prs:Date Bug" }).length, 2);
});

test("rules: architecture needs a file:line and the refactor kind", () => {
  assert.equal(collect.problems({ ...ARCH_CAND, kind: "bug", evidence: { files: ["src/lib/dates.ts"] } }).length, 2);
});

test("rules: a closed pattern seen again regresses", () => {
  const cards = [{ number: 5, state: "CLOSED", closedAt: "2026-10-01T00:00:00Z", fingerprint: "prs:date-only-strings-read-in-local-time" }];
  const got = collect.classify([{ ...PRS_CAND, last_seen: "2026-10-20T10:00:00Z" }], cards)[0]!;
  assert.deepEqual([got.status, got.existing], ["regressed", 5]);
});

test("render: refactor criteria are checkable", () => {
  const body = collect.render({ ...ARCH_CAND, verdict: "real" });
  for (const want of ["Behaviour is unchanged", "existing test suite still passes", "measurable", "- `src/lib/dates.ts:1`", "from an architecture review"]) {
    assert.ok(body.includes(want), want);
  }
  assert.ok(!body.includes("events from"), "no fake counts for sources without them");
});

test("render: a process card", () => {
  const body = collect.render({ ...PRS_CAND, kind: "process", verdict: "real" });
  assert.ok(body.includes("written down where the lanes read it"));
  assert.ok(body.includes("PR #31 (qa_fail)"));
  assert.ok(!body.includes("@dana"));
  assert.equal(collect.FP_RE.exec(body)?.[1], PRS_CAND.fingerprint);
});

test("render: every kind has default criteria", () => {
  for (const kind of ["bug", "ux", "tracking", "perf", "process", "refactor", "feature", "task"]) assert.ok(kind in collect.DEFAULT_CRITERIA, kind);
});

test("render: the adoption note", () => {
  const note = collect.adoptionNote({ fingerprint: "github:12", verdict: "unclear", acceptance: ["Export downloads a CSV in Safari 17"] });
  for (const want of ["Adopted by factory collect", "needs a human look", "- [ ] Export downloads a CSV in Safari 17", "factory-fingerprint: `github:12`"]) {
    assert.ok(note.includes(want), want);
  }
});

test("sources: the defaults", () => {
  const cfg = { collect: { sentry: { org: "a" }, posthog: { enabled: false }, github: { enabled: true }, prs: {}, architecture: { enabled: true } } };
  assert.deepEqual(collect.defaultSources(cfg), ["sentry", "github", "architecture"]);
  assert.deepEqual(collect.defaultSources({}), []);
});

// --- filing: runs `file` against tests/fakebin_collect/gh and checks what gh was asked to do

function file(t: TestContext, cards: unknown[], extra: Record<string, string> = {}): { code: number | null; out: Json; log: string } {
  const dir = tempDir(t);
  const cfg = join(dir, "factory.json"), log = join(dir, "gh.log"), path = join(dir, "cards.json");
  writeFileSync(cfg, JSON.stringify(CFG));
  writeFileSync(path, JSON.stringify(cards));
  writeFileSync(log, "");
  const r = run("collect.ts", ["file", path], {
    env: { FACTORY_CONFIG: cfg, GH_LOG: log, PATH: join(TESTS, "fakebin_collect") + delimiter + process.env.PATH, ...extra },
  });
  return { code: r.code, out: JSON.parse(r.stdout), log: readFileSync(log, "utf8") };
}

const ADOPT = {
  source: "github", kind: "bug", fingerprint: "github:12", title: "Export", number: 12, url: "https://github.com/acme/app/issues/12",
  adopt: true, verdict: "real", acceptance: ["Export downloads a CSV in Safari 17"],
};
const REGRESSED = { source: "sentry", kind: "bug", fingerprint: "sentry:102", title: "Checkout 500", status: "regressed", existing: 12, verdict: "real" };

test("file: adopting keeps the original issue", (t) => {
  const { code, out, log } = file(t, [ADOPT]);
  assert.equal(code, 0);
  assert.deepEqual(out.filed[0], { number: 12, url: ADOPT.url, status: "adopted", moved: true });
  assert.ok(!log.includes("gh issue create"));
  for (const want of ["gh issue edit 12 --repo acme/app --add-label factory:collected", "--add-label source:github",
    "gh project item-add 5 --owner acme --url https://github.com/acme/app/issues/12", "Adopted by factory collect"]) assert.ok(log.includes(want), want);
  assert.ok(log.includes("project item-edit"), "moved to Backlog");
});

test("file: a failed move to Backlog is reported", (t) => {
  const { code, out } = file(t, [ADOPT], { FAKE_MOVE_FAIL: "1" });
  assert.equal(code, 0, "the issue is filed either way");
  assert.equal(out.filed[0].moved, false);
});

test("file: a reopened card drops its first-life state", (t) => {
  const labels = ["factory:collected", "kind:bug", "bounce:logic_bug", "factory:needs-human", "factory:bounce-1", "factory:bounce-2"];
  const { code, out, log } = file(t, [REGRESSED], { FAKE_LABELS: JSON.stringify(labels) });
  assert.deepEqual([code, out.filed[0].status], [0, "regressed"]);
  assert.ok(log.includes("gh issue reopen 12"));
  assert.ok(log.includes("gh issue edit 12 --repo acme/app --remove-label factory:needs-human --remove-label factory:bounce-1 --remove-label factory:bounce-2"));
  assert.ok(!log.includes("--remove-label factory:collected"));
  assert.ok(!log.includes("--remove-label kind:bug"));
  assert.ok(log.includes("🔁 **Regressed**: seen again after this was closed."));
});

test("file: a reopened card with no stale labels is not edited", (t) => {
  const { code, log } = file(t, [REGRESSED]);
  assert.equal(code, 0);
  assert.ok(!log.includes("--remove-label"));
});

test("file: a refactor card is created", (t) => {
  const { code, out, log } = file(t, [{ ...ARCH_CAND, verdict: "real" }]);
  assert.equal(code, 0);
  assert.equal(out.filed[0].number, 99);
  assert.ok(log.includes("--label kind:refactor"));
  assert.ok(log.includes("--label source:architecture"));
});

test("file: an invalid candidate is refused, and nothing is filed", (t) => {
  const { code, out, log } = file(t, [{ ...PRS_CAND, evidence: { prs: [{ number: 31 }] } }]);
  assert.equal(code, collect.EXIT_USAGE);
  assert.ok(PRS_CAND.fingerprint in out.invalid);
  assert.equal(log, "");
});

// --- the command line for gh-backed sources

test("cli: github unavailable is not empty", async (t) => {
  fakeGh(t, { failOn: ["issue list"] });
  const [code, out] = await cli(t, ["fetch", "github"]);
  assert.equal(code, collect.EXIT_UNAVAILABLE);
  assert.ok(!("candidates" in out));
});

test("cli: prs fetch", async (t) => {
  fakeGh(t);
  const [code, out] = await cli(t, ["fetch", "prs", "--since", "14d"]);
  assert.equal(code, 0);
  assert.deepEqual(out.candidates, []);
  assert.equal(out.raw.prs.length, 3);
});

test("cli: no repo is disabled", async (t) => {
  fakeGh(t);
  const { repo: _repo, ...noRepo } = CFG;
  assert.equal((await cli(t, ["fetch", "prs"], noRepo))[0], collect.EXIT_DISABLED);
});

test("cli: sources", async (t) => {
  const [, out] = await cli(t, ["sources"], { ...CFG, collect: { ...CFG.collect, prs: { enabled: true } } });
  assert.deepEqual(out.default, ["sentry", "posthog", "prs"]);
});
