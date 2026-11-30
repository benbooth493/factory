// Tests for scripts/skills-ready.ts. Run: npm test

import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Inventory, requiredFor } from "../scripts/skills-ready.ts";
import { FIXTURES, run, tempDir } from "./helpers.ts";

type Tree = { tmp: string; home: string; project: string; manifest: string };

/** A copy of the fixture home and project, with the manifest pointing at it. */
function tree(t: TestContext): Tree {
  const tmp = tempDir(t);
  cpSync(join(FIXTURES, "skills"), tmp, { recursive: true });
  const home = join(tmp, "home");
  const manifest = join(home, ".claude", "plugins", "installed_plugins.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replaceAll("@HOME@", home));
  return { tmp, home, project: join(tmp, "project"), manifest };
}

const inv = (x: Tree) => new Inventory(x.home, x.project);

function editManifest(x: Tree, change: (plugins: Record<string, Array<Record<string, unknown>>>) => void): void {
  const data = JSON.parse(readFileSync(x.manifest, "utf8"));
  change(data.plugins);
  writeFileSync(x.manifest, JSON.stringify(data));
}

const dropPlugin = (x: Tree, key: string) => editManifest(x, (plugins) => { delete plugins[key]; });

function cli(x: Tree, ...args: string[]): { code: number | null; out: any; err: string } {
  const r = run("skills-ready.ts", ["--home", x.home, "--project", x.project, "--json", ...args]);
  return { code: r.code, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
}

test("resolve: a plugin skill listed by directory", (t) => {
  const x = tree(t);
  assert.ok(inv(x).resolve("mattpocock-skills:tdd")?.endsWith("engineering/tdd/SKILL.md"));
  assert.ok(inv(x).resolve("mattpocock-skills:grilling")?.endsWith("productivity/grilling/SKILL.md"));
});

test("resolve: a plugin's skills dir", (t) => {
  assert.ok(inv(tree(t)).resolve("impeccable:impeccable")?.endsWith("skills/impeccable/SKILL.md"));
});

test("resolve: a plugin whose root is the skill", (t) => {
  assert.ok(inv(tree(t)).resolve("humanizer:humanizer")?.endsWith("1.0.0/SKILL.md"));
});

test("resolve: user and project skills", (t) => {
  const x = tree(t);
  assert.notEqual(inv(x).resolve("calibrate"), null);
  assert.notEqual(inv(x).resolve("our-conventions"), null);
});

test("resolve: an empty skill does not count", (t) => assert.equal(inv(tree(t)).resolve("empty"), null));

test("resolve: unknown", (t) => {
  const x = tree(t);
  assert.equal(inv(x).resolve("mattpocock-skills:nope"), null);
  assert.equal(inv(x).resolve("nope"), null);
});

test("resolve: a bare install counts for a plugin name", (t) => {
  // `npx skills add` puts tdd in ~/.claude/skills/tdd with no plugin
  const x = tree(t);
  dropPlugin(x, "mattpocock-skills@mattpocock");
  assert.equal(inv(x).resolve("mattpocock-skills:tdd"), null);
  mkdirSync(join(x.home, ".claude", "skills", "tdd"), { recursive: true });
  writeFileSync(join(x.home, ".claude", "skills", "tdd", "SKILL.md"), "---\nname: tdd\n---\nx\n");
  assert.notEqual(inv(x).resolve("mattpocock-skills:tdd"), null);
});

test("resolve: a disabled plugin does not count", (t) => {
  const x = tree(t);
  writeFileSync(join(x.home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "impeccable@impeccable": false } }));
  assert.equal(inv(x).resolve("impeccable:impeccable"), null);
});

test("resolve: a project-scoped plugin counts only for its project", (t) => {
  const x = tree(t);
  editManifest(x, (plugins) => Object.assign(plugins["humanizer@humanizer"]![0]!, { scope: "project", projectPath: "/elsewhere" }));
  assert.equal(inv(x).resolve("humanizer:humanizer"), null);
  editManifest(x, (plugins) => Object.assign(plugins["humanizer@humanizer"]![0]!, { projectPath: x.project }));
  assert.notEqual(inv(x).resolve("humanizer:humanizer"), null);
});

const names = (lane: string, kind?: string) => requiredFor(lane, kind).map(([n]) => n);

test("registry: build by kind", () => {
  assert.ok(names("build", "bug").includes("mattpocock-skills:diagnosing-bugs"));
  assert.ok(!names("build", "bug").includes("mattpocock-skills:implement"));
  assert.ok(names("build", "feature").includes("mattpocock-skills:implement"));
  assert.ok(names("build", "refactor").includes("mattpocock-skills:codebase-design"));
  assert.ok(names("build", "refactor").includes("mattpocock-skills:tdd"));
});

test("registry: build without a kind covers every kind", () => {
  for (const skill of ["diagnosing-bugs", "implement", "codebase-design", "tdd"]) {
    assert.ok(names("build").includes("mattpocock-skills:" + skill), skill);
  }
  assert.equal(new Set(names("build")).size, names("build").length, "no skill listed twice");
});

test("registry: the other lanes", () => {
  assert.deepEqual(names("qa"), ["mattpocock-skills:tdd", "mattpocock-skills:diagnosing-bugs"]);
  assert.ok(names("review").includes("mattpocock-skills:code-review"));
  assert.deepEqual(names("ui-refine-loop"), ["impeccable:impeccable"]);
  assert.deepEqual(names("writing"), ["humanizer:humanizer"]);
  assert.deepEqual(names("collect"), ["mattpocock-skills:improve-codebase-architecture"]);
});

test("cli: all ready", (t) => {
  const { code, out, err } = cli(tree(t), "--all");
  assert.equal(code, 0, err);
  assert.equal(out.ready, true);
  const ponytail = out.skills.find((r: { skill: string }) => r.skill === "ponytail:ponytail");
  assert.equal(ponytail.status, "fallback");
  assert.ok(ponytail.fallback.includes("simplest"));
});

test("cli: a missing pack exits 10 with install steps", (t) => {
  const x = tree(t);
  dropPlugin(x, "impeccable@impeccable");
  const { code, out, err } = cli(x, "--all");
  assert.equal(code, 10);
  assert.equal(out.ready, false);
  assert.ok(err.includes("/plugin marketplace add pbakaus/impeccable"));
  assert.ok(!err.includes("mattpocock"));
});

test("cli: a lane only needs its own skills", (t) => {
  const x = tree(t);
  dropPlugin(x, "impeccable@impeccable");
  const { code, err } = cli(x, "--lane", "build", "--kind", "bug");
  assert.equal(code, 0, err);
});

test("cli: missing Matt Pocock's skills", (t) => {
  const x = tree(t);
  dropPlugin(x, "mattpocock-skills@mattpocock");
  const { code, out, err } = cli(x, "--lane", "qa");
  assert.equal(code, 10);
  assert.deepEqual([...new Set(out.skills.map((r: { status: string }) => r.status))], ["missing"]);
  assert.ok(err.includes("/plugin marketplace add mattpocock/skills"));
  assert.ok(err.includes("mattpocock-skills@claude-plugins-official"));
});

test("cli: single skills", (t) => {
  const x = tree(t);
  assert.equal(cli(x, "--skill", "calibrate").code, 0);
  assert.equal(cli(x, "--skill", "calibrate", "--skill", "nope").code, 10);
});

test("cli: bad usage exits 2", () => {
  assert.equal(run("skills-ready.ts", ["--lane", "qa", "--kind", "bug"]).code, 2);
  assert.equal(run("skills-ready.ts", ["--lane", "nope"]).code, 2);
  assert.equal(run("skills-ready.ts", ["--all", "--lane", "qa"]).code, 2);
  assert.equal(run("skills-ready.ts", []).code, 2);
});

test("cli: an empty home is not ready", (t) => {
  const empty = tempDir(t);
  const r = run("skills-ready.ts", ["--home", empty, "--project", empty, "--lane", "review"]);
  assert.equal(r.code, 10);
  assert.ok(r.stdout.includes("not ready"));
});

test("cli: read-only", (t) => {
  const x = tree(t);
  const files = () => readdirSync(x.tmp, { recursive: true }).map(String).sort();
  const before = files();
  cli(x, "--all");
  assert.deepEqual(files(), before);
});
