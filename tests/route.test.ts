// Tests for scripts/route.ts: the grade → model ladder. Run: npm test

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as route from "../scripts/route.ts";
import { run, tempDir } from "./helpers.ts";

// "host tier" -> [intake, easy, medium, hard], as the README promises.
const EXPECTED: Record<string, [string, string, string, string]> = {
  "claude default": ["fable", "sonnet", "opus", "inherit"],
  "claude low": ["haiku", "haiku", "sonnet", "opus"],
  "claude high": ["fable", "opus", "opus", "opus"],
  "codex default": ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol", "gpt-6-astra"],
  "codex low": ["gpt-6-luna", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-sol"],
  "codex high": ["gpt-6-luna", "gpt-6-astra", "gpt-6-astra", "gpt-6-astra"],
};

test("ladder: every flag, grade and host", () => {
  for (const [key, [router, ...models]] of Object.entries(EXPECTED)) {
    const [host, tier] = key.split(" ") as [string, string];
    assert.equal(route.routerModel({}, tier, host), router, key);
    route.GRADES.forEach((grade, i) => {
      for (const lane of route.LANES) assert.equal(route.laneModel({}, lane, grade, tier, host), models[i], `${key}/${grade}/${lane}`);
    });
  }
});

test("ladder: a missing or unknown grade takes medium", () => {
  assert.equal(route.laneModel({}, "build", null), "opus");
  assert.equal(route.laneModel({}, "build", "bogus", "low"), "sonnet");
  assert.equal(route.laneModel({}, "qa", null, "default", "codex"), "gpt-6.1-sol");
});

test("ladder: grade aliases", () => {
  assert.equal(route.laneModel({}, "build", "LOW"), "sonnet");
  assert.equal(route.laneModel({}, "build", "High", "low"), "opus");
});

test("ladder: rejects an unknown tier and host", () => {
  assert.throws(() => route.laneModel({}, "build", "easy", "turbo"), RangeError);
  assert.throws(() => route.routerModel({}, "default", "opencode"), RangeError);
});

test("config: a routing cell overrides the ladder", () => {
  const cfg = { routing: { claude: { default: { hard: "opus", router: "sonnet" } }, codex: { low: { easy: "gpt-x" } } } };
  assert.equal(route.laneModel(cfg, "build", "hard"), "opus");
  assert.equal(route.laneModel(cfg, "build", "easy"), "sonnet"); // untouched cell
  assert.equal(route.routerModel(cfg), "sonnet");
  assert.equal(route.laneModel(cfg, "build", "easy", "low", "codex"), "gpt-x");
});

test("config: models.<lane> wins on claude only", () => {
  const cfg = { models: { review: "opus", build: " " }, routing: { claude: { default: { easy: "haiku" } } } };
  assert.equal(route.laneModel(cfg, "review", "easy"), "opus");
  assert.equal(route.laneModel(cfg, "build", "easy"), "haiku"); // blank ignored
  assert.equal(route.laneModel(cfg, "review", "easy", "default", "codex"), "gpt-6.1-sol");
});

test("config: codex.model pins every grade and skips the router", () => {
  const cfg = { codex: { model: "gpt-pinned" }, models: { build: "sonnet" } };
  for (const grade of route.GRADES) assert.equal(route.laneModel(cfg, "build", grade, "high", "codex"), "gpt-pinned");
  assert.equal(route.routerModel(cfg, "default", "codex"), route.NO_ROUTER);
  assert.equal(route.laneModel(cfg, "build", "easy"), "sonnet"); // claude host unaffected
  assert.equal(route.routerModel(cfg), "fable");
});

test("pin: --codex=<model> pins everything", () => {
  const runArgs = route.parseRunArgs(["--codex=gpt-5-mini", "--high"], {});
  assert.deepEqual(runArgs, { host: "codex", tier: "high", pin: "gpt-5-mini" });
  const cfg = { codex: { model: "other" }, models: { review: "opus" } };
  for (const grade of [null, ...route.GRADES]) {
    for (const lane of route.LANES) {
      assert.equal(route.laneModel(cfg, lane, grade, runArgs.tier, runArgs.host, runArgs.pin), "gpt-5-mini");
    }
  }
  assert.equal(route.routerModel(cfg, runArgs.tier, runArgs.host, runArgs.pin), "none");
});

test("pin: run flags", () => {
  assert.deepEqual(route.parseRunArgs([], {}), { host: "claude", tier: "default", pin: null });
  assert.equal(route.parseRunArgs(["--once", "--low"], {}).tier, "low");
  assert.equal(route.parseRunArgs(["--codex"], {}).host, "codex");
  assert.throws(() => route.parseRunArgs(["--codex="], {}), RangeError);
  assert.throws(() => route.parseRunArgs(["--low", "--high"], {}), RangeError);
});

test("pin: host detection", () => {
  assert.equal(route.detectHost({}), "claude");
  assert.equal(route.detectHost({ CODEX_THREAD_ID: "t1", CLAUDECODE: "1" }), "codex");
  assert.equal(route.detectHost({ CODEX_SESSION_ID: "s" }), "codex");
  assert.equal(route.detectHost({ FACTORY_HOST: "claude", CODEX_THREAD_ID: "t" }), "claude");
  assert.equal(route.parseRunArgs([], { CODEX_THREAD_ID: "t" }).host, "codex");
});

test("card grade: a Difficulty line in the body", () => {
  const cases: Array<[string, string | null]> = [
    ["Fix it.\n\nDifficulty: hard\n", "hard"],
    ["**Difficulty:** easy", "easy"],
    ["- difficulty: Medium", "medium"],
    ["Difficulty: low", "easy"],
    ["Difficulty: impossible\nDifficulty: hard", "hard"],
    ["The difficulty here is the cache.", null],
    ["Difficulty: unknown", null],
    ["", null],
  ];
  for (const [body, want] of cases) assert.equal(route.cardGrade({ body }), want, body);
});

test("card grade: a label beats the body", () => {
  const card = { body: "Difficulty: easy", labels: [{ name: "bug" }, { name: "difficulty:hard" }] };
  assert.equal(route.cardGrade(card), "hard");
  assert.equal(route.cardGrade({ labels: ["Difficulty:Easy"] }), "easy");
});

test("card grade: card, then live Jev, then nothing", () => {
  const live = { point: "card_lint", available: true, act: true, difficulty: "hard" };
  assert.deepEqual(route.resolve({ body: "Difficulty: easy" }, live), { grade: "easy", source: "card" });
  assert.deepEqual(route.resolve({ body: "no grade" }, live), { grade: "hard", source: "jev" });
  assert.deepEqual(route.resolve({ body: "x" }, { ...live, act: false }), { grade: null, source: null });
  assert.equal(route.resolve({ body: "x" }, { ...live, available: false }).grade, null);
  assert.deepEqual(route.resolve("Difficulty: medium"), { grade: "medium", source: "card" });
});

test("verdict: decision and grade", () => {
  const q = "1. Which page?\n";
  const cases: Array<[string, string, string | null]> = [
    ["looks fine\nACCEPT hard", "accept", "hard"],
    ["**accept** easy\n\n", "accept", "easy"],
    ["ACCEPT: medium.", "accept", "medium"],
    [q + "NEEDS-INFO", "needs-info", null],
    [q + "NEEDS INFO", "needs-info", null],
    [q + "needs_info", "needs-info", null],
    [q + "NEEDS\u2011INFO", "needs-info", null], // a non-ASCII hyphen
    [q + "NEEDS-INFO\n```\n---\n", "needs-info", null], // trailing fence and rule
    [q + "NEEDS-INFO\nThanks!", "needs-info", null], // a sign-off after it
    ["Duplicate of #4\nREJECT hard", "reject", null],
    [q + "NEEDS-INFO\nACCEPT medium", "accept", "medium"], // the last verdict wins
    // prose that mentions a decision is not one
    ["I would reject this if X; otherwise accept medium", "accept", null],
    ["Reject the upload or truncate it?", "accept", null],
    ["NEEDS-INFO", "accept", null], // a hold with nothing to answer
    ["I could not read the issue", "accept", null],
    ["hard", "accept", null],
    ["", "accept", null],
  ];
  for (const [reply, decision, grade] of cases) {
    const got = route.verdict(reply);
    assert.deepEqual([got.decision, got.grade], [decision, grade], JSON.stringify(reply));
    assert.equal(got.comment === null, decision === "accept", JSON.stringify(reply));
  }
});

test("verdict: the comment drops the verdict line", () => {
  const got = route.verdict("1. Which page?\n2. What limit?\nNEEDS-INFO\n").comment ?? "";
  assert.ok(got.startsWith("❓ intake:"));
  assert.ok(got.includes("2. What limit?"));
  assert.ok(!got.includes("NEEDS-INFO"));
  assert.ok(!(route.verdict("Duplicate of #4\nREJECT").comment ?? "").includes("Ready"));
});

// --- the command line, as a lane runs it

const NO_HOST = { CODEX_THREAD_ID: undefined, CODEX_SESSION_ID: undefined, FACTORY_HOST: undefined };

function cli(cfg: string, ...args: string[]): [number | null, string] {
  const r = run("route.ts", args, { env: { ...NO_HOST, FACTORY_CONFIG: cfg } });
  return [r.code, r.stdout.trim()];
}

test("cli: model and router", (t) => {
  const cfg = join(tempDir(t), "factory.json");
  writeFileSync(cfg, JSON.stringify({ models: { review: "opus" } }));
  assert.deepEqual(cli(cfg, "model", "--lane", "build", "--grade", "hard"), [0, "inherit"]);
  assert.deepEqual(cli(cfg, "model", "--lane", "review", "--grade", "easy"), [0, "opus"]);
  assert.deepEqual(cli(cfg, "model", "--lane", "build", "--grade", "easy", "--tier", "low", "--host", "codex"), [0, "gpt-6-luna"]);
  assert.deepEqual(cli(cfg, "router", "--tier", "low"), [0, "haiku"]);
  assert.deepEqual(cli(cfg, "router", "--host", "codex", "--pin", "m"), [0, "none"]);
  assert.equal(cli(cfg, "model", "--lane", "build", "--grade", "nope")[0], 2);
  assert.equal(cli(cfg, "model", "--lane", "build", "--tier", "turbo")[0], 2);
  assert.equal(cli(cfg, "model")[0], 2);
  assert.equal(cli(cfg, "nonsense")[0], 2);
});

test("cli: args, card and verdict", (t) => {
  const dir = tempDir(t);
  const cfg = join(dir, "factory.json");
  writeFileSync(cfg, "{}");
  let [code, out] = cli(cfg, "args", "--codex=gpt-x", "--low", "--once");
  assert.deepEqual([code, JSON.parse(out)], [0, { host: "codex", tier: "low", pin: "gpt-x" }]);
  assert.equal(cli(cfg, "args", "--codex=")[0], 2);

  const card = join(dir, "card.json");
  writeFileSync(card, JSON.stringify({ body: "x", labels: [{ name: "difficulty:medium" }] }));
  assert.deepEqual(JSON.parse(cli(cfg, "card", card)[1]), { grade: "medium", source: "card" });
  const jev = join(dir, "lint.json");
  writeFileSync(jev, JSON.stringify({ point: "card_lint", available: true, act: true, difficulty: "easy" }));
  writeFileSync(card, "plain body, no grade");
  assert.deepEqual(JSON.parse(cli(cfg, "card", card, "--jev", jev)[1]), { grade: "easy", source: "jev" });

  writeFileSync(card, "1. Which page?\nNEEDS-INFO");
  assert.equal(cli(cfg, "verdict", card)[0], 2); // a hold needs somewhere to write
  const note = join(dir, "note.md");
  assert.deepEqual(JSON.parse(cli(cfg, "verdict", card, "--comment", note)[1]), { decision: "needs-info", grade: null });
  assert.ok(readFileSync(note, "utf8").includes("1. Which page?"));
  [code, out] = cli(cfg, "verdict", join(dir, "absent.txt"));
  assert.deepEqual([code, JSON.parse(out)], [0, { decision: "accept", grade: null }]);
});

test("cli: a missing config is fine", (t) => {
  assert.deepEqual(cli(join(tempDir(t), "absent.json"), "model", "--lane", "review", "--grade", "easy"), [0, "sonnet"]);
});

test("cli: the host comes from the environment", () => {
  assert.equal(run("route.ts", ["host"], { env: { ...NO_HOST, CODEX_THREAD_ID: "t" } }).stdout.trim(), "codex");
  assert.equal(run("route.ts", ["host"], { env: NO_HOST }).stdout.trim(), "claude");
});
