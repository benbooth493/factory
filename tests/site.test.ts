// Offline tests for scripts/skill-map.ts and scripts/build-site.ts, against a fixture repo. Run: npm test

import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import * as site from "../scripts/build-site.ts";
import * as skillMap from "../scripts/skill-map.ts";
import * as visual from "../scripts/visual.ts";
import { FIXTURES, ROOT, run, tempDir } from "./helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: specs are loose JSON
type Json = any;
const FIX = join(FIXTURES, "visual", "repo");

/** Fixture repo + the real site template, in a temp dir. */
function fixtureCopy(t: TestContext): string {
  const root = join(tempDir(t), "repo");
  cpSync(FIX, root, { recursive: true });
  cpSync(join(ROOT, "site"), join(root, "site"), { recursive: true });
  return root;
}

const spec = skillMap.buildSpec(FIX);
const nodes: Record<string, Json> = Object.fromEntries(spec.diagrams[0].nodes.map((n: Json) => [n.id, n]));
const edges: Record<string, string> = Object.fromEntries(spec.diagrams[0].edges.map((e: Json) => [`${e.from} -> ${e.to}`, e.label]));

test("skill map: nodes come from the files on disk", () => {
  assert.deepEqual(Object.keys(nodes).sort(), ["skill:alpha", "skill:beta", "skill:gamma", "script:scripts/a.sh", "script:scripts/b.py",
    "script:scripts/c.py", "hook:hooks.json", "hook:guard.py"].sort());
  assert.ok(!("skill:missing" in nodes)); // in families.json but not on disk
  assert.ok(!("script:scripts/hidden.py" in nodes)); // hidden
});

test("skill map: skills you type and skills the board runs", () => {
  assert.equal(nodes["skill:alpha"].label, "/factory:alpha");
  assert.equal(nodes["skill:alpha"].kind, "skill");
  assert.equal(nodes["skill:beta"].kind, "lane");
  assert.equal(nodes["skill:gamma"].kind, "lane"); // placed by "not for direct use"
  assert.equal(nodes["skill:alpha"].detail.split("\n")[0], "Alpha orchestrates.");
  assert.ok(nodes["skill:alpha"].detail.includes('Arguments: `run | stop ["why"]`'));
});

test("skill map: edges are found in the text", () => {
  assert.equal(edges["skill:alpha -> skill:beta"], "runs");
  for (const edge of ["skill:alpha -> script:scripts/a.sh", "skill:beta -> script:scripts/b.py", "script:scripts/a.sh -> script:scripts/b.py",
    "script:scripts/b.py -> script:scripts/c.py"]) assert.ok(edge in edges, edge);
  assert.equal(edges["hook:hooks.json -> hook:guard.py"], "Bash");
});

test("skill map: renders with source links", () => {
  const h = visual.renderPage(spec, "https://github.com/acme/demo/blob/main/");
  assert.ok(h.startsWith("<!doctype html>"));
  for (const want of ["<title>factory skill map</title>", "https://github.com/acme/demo/blob/main/skills/alpha/SKILL.md",
    "https://github.com/acme/demo/blob/main/scripts/c.py#L1-L2"]) assert.ok(h.includes(want), want);
  assert.doesNotMatch(h, /<script[^>]*\bsrc=/);
});

test("skill map: this repo's map covers every skill, script and hook", () => {
  const real = skillMap.buildSpec(ROOT);
  const ids = new Set(real.diagrams[0].nodes.map((n: Json) => n.id));
  for (const dir of readdirSync(join(ROOT, "skills"))) {
    if (existsSync(join(ROOT, "skills", dir, "SKILL.md"))) assert.ok(ids.has(`skill:${dir}`), dir);
  }
  for (const f of ["board.sh", "worktree.sh", "merge-gate.sh", "collect.ts", "jev.ts", "env-names.sh", "visual.ts", "route.ts"]) assert.ok(ids.has(`script:scripts/${f}`), f);
  for (const f of ["guard-bash.ts", "guard-files.ts", "cleanup-worktrees.ts"]) assert.ok(ids.has(`hook:${f}`), f);
  assert.ok(!ids.has("script:scripts/build-site.ts"));
  const calls = new Set(real.diagrams[0].edges.filter((e: Json) => e.label === "calls").map((e: Json) => `${e.from} -> ${e.to}`));
  assert.ok(calls.has("script:scripts/merge-gate.sh -> script:scripts/jev.ts"), "a shell script calling a .ts script");
  assert.ok(calls.has("script:scripts/jev.ts -> script:scripts/collect.ts"), "a .ts import");
});

test("skill map: families.json is valid", () => {
  const fam = JSON.parse(readFileSync(join(ROOT, "skills", "families.json"), "utf8"));
  assert.deepEqual(fam.groups.map((g: Json) => g.id), ["you-type", "board-runs"]);
  assert.deepEqual(Object.keys(fam.groups[1].skills).sort(), ["build", "qa", "review"]);
});

test("skill map: --json prints the spec", () => {
  const r = run("skill-map.ts", ["--root", FIX, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).meta.skills, "3");
});

test("site: builds from the README, the skills and the template", (t) => {
  const root = fixtureCopy(t);
  const out = join(root, "_site");
  mkdirSync(out);
  writeFileSync(join(out, "stale.html"), "old");
  const res = site.build(root, out);
  assert.deepEqual(res.files, [".nojekyll", "index.html", join("skill-map", "index.html")]);
  const h = readFileSync(join(out, "index.html"), "utf8");
  assert.ok(h.startsWith("<!doctype html>"));
  assert.ok(!h.includes("{{"));
  for (const want of [
    "Cards in, &lt;PRs&gt; out.", // tagline from README, escaped
    "Ready ──► Build ──► Done", // flow block
    "<strong>Build</strong> does &lt;the&gt; work.",
    "/plugin install demo", // Install
    "/demo:alpha run", // Use
    "/factory:alpha", // skill cards
    "Beta lane.", "v1.2.3", 'href="https://github.com/acme/demo"', 'href="skill-map/"',
  ]) assert.ok(h.includes(want), want);
  assert.doesNotMatch(h, /<script[^>]*\bsrc=/);
  assert.ok(readFileSync(join(out, "skill-map", "index.html"), "utf8").includes("https://github.com/acme/demo/blob/"));
});

test("site: a missing README section fails the build", (t) => {
  const root = fixtureCopy(t);
  const readme = join(root, "README.md");
  writeFileSync(readme, readFileSync(readme, "utf8").replace("## Install", "## Setup"));
  assert.throws(() => site.build(root, join(root, "_site")), site.BuildError);
});

test("site: an unknown slot in the template fails the build", (t) => {
  const root = fixtureCopy(t);
  appendFileSync(join(root, "site", "index.html"), "{{nope}}");
  assert.throws(() => site.build(root, join(root, "_site")), /nope/);
});

test("site: this repo builds", (t) => {
  const res = site.build(ROOT, join(tempDir(t), "_site"));
  assert.ok(res.files.includes("index.html"));
  assert.ok(res.files.includes(join("skill-map", "index.html")));
});

test("site: the command line prints what it built, or why it could not", (t) => {
  const root = fixtureCopy(t);
  const ok = run("build-site.ts", ["--root", root, "--out", join(root, "_site")]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).skills, 3);
  writeFileSync(join(root, "README.md"), "# no tagline\n");
  const bad = run("build-site.ts", ["--root", root, "--out", join(root, "_site")]);
  assert.equal(bad.code, 1);
  assert.ok(bad.stderr.startsWith("build-site: "));
});

test("site: the Pages workflow builds it", () => {
  const wf = readFileSync(join(ROOT, ".github", "workflows", "pages.yml"), "utf8");
  for (const needle of ["pages: write", "id-token: write", "actions/upload-pages-artifact", "actions/deploy-pages", "scripts/build-site.ts", "branches: [main]"]) {
    assert.ok(wf.includes(needle), needle);
  }
});
