// Tests for scripts/lint-cards.ts. Run: npm test

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { type Card, type LintConfig, lintCard } from "../scripts/lint-cards.ts";
import { FIXTURES, TESTS, run, tempDir } from "./helpers.ts";

const CARDS = join(FIXTURES, "lint", "cards.json");
const ALL: Card[] = JSON.parse(readFileSync(CARDS, "utf8"));
const card = (n: number): Card => ALL.find((c) => c.number === n)!;
const codes = (n: number, cfg?: LintConfig) => [...new Set(lintCard(card(n), cfg).map((p) => p.code))].sort();

test("rules: a clear card passes", () => assert.deepEqual(codes(1), []));
test("rules: no criteria section", () => assert.ok(codes(2).includes("no-criteria")));

test("rules: weasel words", () => {
  const vague = lintCard(card(3)).filter((p) => p.code === "vague").map((p) => p.detail);
  assert.equal(vague.length, 2);
  assert.ok(vague.some((d) => d.includes("faster")));
  assert.ok(vague.some((d) => d.includes("etc")));
});

test("rules: a comparative with a number is fine", () => {
  assert.ok(!lintCard(card(3)).map((p) => p.detail).join(" ").includes("1500"));
});

test("rules: a bug without repro steps", () => assert.deepEqual(codes(4), ["no-repro"]));
test("rules: a bug with repro steps passes", () => assert.deepEqual(codes(5), []));
test("rules: a title with several asks", () => assert.deepEqual(codes(6), ["multiple-asks"]));
test("rules: an empty section", () => assert.deepEqual(codes(7), ["empty-criteria"]));

test("rules: a criterion nobody could observe", () => {
  const problems = lintCard(card(8));
  assert.deepEqual(problems.map((p) => p.code), ["not-observable"]);
  assert.ok(problems[0]!.detail.includes("maintainable"));
});

test("rules: a checklist inside a code fence is ignored", () => assert.deepEqual(codes(9), ["no-criteria"]));

test("rules: too many criteria", () => {
  const body = Array.from({ length: 10 }, (_, i) => `- [ ] page ${i} returns 200`).join("\n");
  const big = { number: 1, title: "Add pages", body };
  assert.deepEqual(lintCard(big).map((p) => p.code), ["too-big"]);
  assert.deepEqual(lintCard(big, { max_criteria: 12 }), []);
});

test("rules: extra vague words from config", () => {
  const c = { number: 1, title: "Add x", body: "- [ ] The page renders in a zippy way" };
  assert.deepEqual(lintCard(c), []);
  assert.deepEqual(lintCard(c, { extra_vague_words: ["zippy"] }).map((p) => p.code), ["vague"]);
});

test("rules: the same card gets the same answer", () => {
  for (const c of ALL) assert.deepEqual(lintCard(c), lintCard(c));
});

test("cli: JSON output and exit code", () => {
  const r = run("lint-cards.ts", ["--cards", CARDS, "--json"]);
  assert.equal(r.code, 1, r.stderr);
  const results = JSON.parse(r.stdout);
  assert.equal(results.length, ALL.length);
  assert.deepEqual(results[0].problems, []);
  assert.deepEqual(Object.keys(results[0]), ["number", "title", "column", "problems"]);
});

test("cli: table output", () => {
  const out = run("lint-cards.ts", ["--cards", CARDS]).stdout;
  for (const want of ["FLAG #2", "ok   #1", "need tightening"]) assert.ok(out.includes(want), want);
});

test("cli: all clear exits 0", (t) => {
  const one = join(tempDir(t), "one.json");
  writeFileSync(one, JSON.stringify([card(1)]));
  assert.equal(run("lint-cards.ts", ["--cards", one]).code, 0);
});

test("cli: bad usage and unreadable input exit 2", () => {
  assert.equal(run("lint-cards.ts", ["--cards", "/nonexistent.json"]).code, 2);
  assert.equal(run("lint-cards.ts", ["--issue", "twelve"]).code, 2);
  assert.equal(run("lint-cards.ts", ["--nope"]).code, 2);
  assert.equal(run("lint-cards.ts", ["--json"], { env: { FACTORY_CONFIG: "/nonexistent.json" } }).code, 2);
});

test("cli: reads the board through the fake gh", (t) => {
  const dir = tempDir(t);
  const cfg = join(dir, "factory.json");
  writeFileSync(cfg, JSON.stringify({ owner: "acme", project_number: 5, repo: "acme/app" }));
  const log = join(dir, "gh.log");
  const r = run("lint-cards.ts", ["--json"], {
    env: {
      PATH: join(TESTS, "fakebin") + delimiter + process.env.PATH, FACTORY_CONFIG: cfg, GH_LOG: log,
      FAKE_ISSUE: JSON.stringify({ number: 3, title: "Make it better", body: "pls", labels: [] }),
    },
  });
  assert.equal(r.code, 1, r.stderr);
  const results: Array<{ number: number; column: string }> = JSON.parse(r.stdout);
  assert.deepEqual(results.map((x) => x.number), [3, 3, 3]); // the fake answers every view alike
  assert.deepEqual(results.map((x) => x.column), ["Ready", "Ready", "Ready"]);
  const views = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("gh issue view"));
  assert.equal(views.length, 3); // Ready holds issues 1, 2, 3
});
