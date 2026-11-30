// Offline tests for scripts/visual.ts (renderer, source links, scan, recap facts). Run: npm test

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as visual from "../scripts/visual.ts";
import { FIXTURES, run, tempDir } from "./helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: specs are loose JSON
type Json = any;
const FIX = join(FIXTURES, "visual", "repo");
const BASE = "https://github.com/acme/demo/blob/main/";
const XSS = '<script>alert("x")</script><img src=x onerror=alert(1)>';

const page = (spec: Json, base: string | null = null) => visual.renderPage(spec, base);
const count = (text: string, part: string) => text.split(part).length - 1;
const data = (html: string): Json => JSON.parse(/id="factory-data">(.*?)<\/script>/s.exec(html)![1]!);
/** Every start tag in the page: its name and its attributes. */
const tags = (html: string) => [...html.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)].map((m) => ({
  name: m[1]!.toLowerCase(), attrs: [...m[2]!.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map((a) => [a[1]!.toLowerCase(), a[2]!] as const),
}));

const SPEC = {
  kind: "recap", title: "Add the thing", subtitle: "Why it matters", summary: "Adds `x`.\n\n- one\n- two", meta: { branch: "feat/x" },
  highlights: [{ title: "New lane", detail: "**bold** move" }],
  diagrams: [{
    title: "Modules",
    nodes: [
      { id: "a", label: "A", kind: "skill", change: "added", source: "scripts/a.sh:12-20" },
      { id: "b", label: "B", sub: "helper", detail: "does b", source: ["scripts/b.py:3", "README.md"] },
    ],
    edges: [{ from: "a", to: "b", label: "calls" }, { from: "a", to: "zz" }],
  }],
  commits: [{ sha: "abc1234", subject: "feat: x", author: "Ben" }],
  files: [{ path: "scripts/a.sh", status: "A", added: 10, removed: 0, note: "new" }, { path: "README.md", status: "M", added: 2, removed: 1 }],
  risks: [{ level: "high", text: "auth" }],
  tests: [{ name: "make test", cmd: "make test", status: "pass" }],
};

test("render: the document's shape", () => {
  const h = page(SPEC);
  assert.ok(h.startsWith("<!doctype html>"));
  for (const want of ["<title>Add the thing</title>", 'name="viewport"', "prefers-color-scheme:dark", "<code>x</code>", "<strong>bold</strong>"]) assert.ok(h.includes(want), want);
  assert.doesNotMatch(h, /<script[^>]*\bsrc\s*=/i, "no external scripts");
  assert.doesNotMatch(h, /<link[^>]+href="https?:/);
  assert.doesNotMatch(h, /@import|url\(https?:/);
  for (const heading of ["Summary", "Diagram", "Highlights", "Commits (1)", "Files", "Risks", "Tests"]) assert.ok(h.includes(`>${heading}</h2>`), heading);
});

test("render: the same spec gives the same bytes", () => assert.equal(page(SPEC, BASE), page(SPEC, BASE)));

test("render: dangling edges are dropped, changes get a badge", () => {
  const h = page(SPEC);
  assert.equal(count(h, 'class="edge'), 1); // a->zz dropped
  assert.ok(h.includes(">NEW</text>"));
  assert.ok(h.includes('marker-end="url(#ah0)"'));
});

test("render: coordinates round the way the Python renderer's did", () => {
  // Two nodes in one column, one in the next: the edge label sits at a .25 or .75, an exact tie.
  const h = page({ title: "t", diagrams: [{ nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], edges: [{ from: "a", to: "c", label: "x" }, { from: "b", to: "c" }] }] });
  const label = /<text class="elabel"[^>]* x="([\d.]+)" y="([\d.]+)"/.exec(h)!;
  assert.match(label[1]!, /^\d+\.\d$/);
  assert.match(label[2]!, /^\d+\.\d$/);
  assert.ok(h.includes('transform="translate(24.0 24.0)"'));
});

test("render: a spec needs a title", () => {
  assert.throws(() => page({ kind: "recap" }), visual.VisualError);
  assert.throws(() => page([]), visual.VisualError);
});

test("render: script and markup in any field is escaped", () => {
  const spec = {
    kind: "map", title: XSS, subtitle: XSS, summary: XSS, meta: { [XSS]: XSS }, highlights: [{ title: XSS, detail: XSS }],
    diagrams: [{
      title: XSS, caption: XSS, columns: [XSS],
      nodes: [{ id: XSS, label: XSS, sub: XSS, kind: XSS, change: XSS, detail: XSS, source: `${XSS}:1-2` }], edges: [{ from: XSS, to: XSS, label: XSS }],
    }],
    files: [{ path: XSS, status: XSS, note: XSS }], commits: [{ sha: XSS, subject: XSS, author: XSS }],
    risks: [{ level: XSS, text: XSS }], tests: [{ name: XSS, cmd: XSS, status: XSS }], steps: [{ title: XSS, detail: XSS, files: [XSS] }],
    questions: [{ q: XSS, default: XSS }], sections: [{ title: XSS, body: XSS }],
  };
  const h = page(spec, BASE);
  assert.ok(!h.includes("<script>alert"));
  assert.ok(!h.includes("<img"));
  const all = tags(h);
  assert.equal(all.filter((t) => t.name === "script").length, 2); // our data block + our code
  assert.ok(!all.some((t) => t.name === "img"));
  assert.deepEqual(all.flatMap((t) => t.attrs).filter(([name]) => name.startsWith("on")), []);
  assert.ok(!all.flatMap((t) => t.attrs).some(([name, value]) => name === "href" && value.toLowerCase().startsWith("javascript:")));
  assert.ok(h.includes("<title>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  const block = /<script type="application\/json" id="factory-data">(.*?)<\/script>/s.exec(h)![1]!;
  assert.ok(!block.includes("<"));
  assert.equal(JSON.parse(block)[`0:${XSS}`].label, XSS); // round-trips intact
});

test("markdown: links are http(s) or relative only", () => {
  const h = visual.inlineMd("[a](javascript:alert(1)) [b](https://ok.example/x) [c](docs/x.md)");
  assert.ok(!h.includes('href="javascript'));
  assert.ok(h.includes('href="https://ok.example/x"'));
  assert.ok(h.includes('href="docs/x.md"'));
});

test("markdown: headings, fences, tables and lists", () => {
  const h = visual.md("### Head\n\n```\n<b>\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n1. x\n2. y");
  for (const want of ["<h4>Head</h4>", "<pre><code>&lt;b&gt;</code></pre>", "<td>2</td>", "<ol><li>x</li><li>y</li></ol>"]) assert.ok(h.includes(want), want);
});

test("plan: steps become a flow diagram", () => {
  const h = page({ kind: "plan", title: "P", steps: [{ title: "One", files: ["a.py"] }, { title: "Two" }] });
  assert.ok(h.includes(">Diagram</h2>"));
  assert.ok(h.includes('data-id="step-2"'));
  assert.equal(count(h, 'class="edge'), 1);
  assert.ok(h.includes(">Steps</h2>"));
});

test("layout: top alignment, and loose nodes spread over columns", () => {
  const nodes = Array.from({ length: 10 }, (_, i) => ({ id: String(i), label: String(i) }));
  assert.ok(visual.layout({ nodes, edges: [{ from: "0", to: "1" }] }).keys.length > 2, "loose nodes spread over columns");
  const L = visual.layout({ align: "top", nodes: [{ id: "a", col: 0 }, { id: "b", col: 1 }, { id: "c", col: 1 }], edges: [] });
  assert.equal(L.place.a![1], L.place.b![1]);
});

test("layout: cycles do not hang", () => {
  const L = visual.layout({ nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a" }] });
  assert.deepEqual(Object.keys(L.place).sort(), ["a", "b", "c"]);
});

test("source links: line ranges", () => {
  assert.deepEqual(visual.sourceLink("scripts/a.sh:12-20", BASE), ["scripts/a.sh:12-20", `${BASE}scripts/a.sh#L12-L20`]);
  assert.equal(visual.sourceLink("scripts/a.sh:12", BASE)[1], `${BASE}scripts/a.sh#L12`);
  assert.equal(visual.sourceLink("scripts/a.sh", BASE)[1], `${BASE}scripts/a.sh`);
  assert.equal(visual.sourceLink("./x/y z.py:3", BASE)[1], `${BASE}x/y%20z.py#L3`);
});

test("source links: no base, or an unsafe path, stays text", () => {
  assert.equal(visual.sourceLink("scripts/a.sh:1", null)[1], null);
  for (const path of ["/etc/passwd", "../up.py", "~/x"]) assert.equal(visual.sourceLink(path, BASE)[1], null, path);
});

test("source links: the base is normalised and validated", () => {
  assert.equal(visual.checkBase("https://x.example/b"), "https://x.example/b/");
  for (const bad of ["javascript:alert(1)", 'https://x/"onmouseover=1', "ftp://x/"]) assert.throws(() => visual.checkBase(bad), visual.VisualError, bad);
});

test("source links: rendered into the page and its data", () => {
  const h = page(SPEC, BASE);
  assert.ok(h.includes(`href="${BASE}scripts/a.sh"`)); // files table
  assert.ok(h.includes('href="https://github.com/acme/demo/commit/abc1234"'));
  const d = data(h);
  assert.equal(d["0:a"].sources[0].href, `${BASE}scripts/a.sh#L12-L20`);
  assert.deepEqual(d["0:b"].sources.map((s: Json) => s.href), [`${BASE}scripts/b.py#L3`, `${BASE}README.md`]);
  assert.deepEqual(d["0:a"].out, [["b", "calls"]]);
  assert.deepEqual(d["0:b"].names, { a: "A" });
});

test("source links: none without a base", () => assert.ok(!page(SPEC).includes("github.com")));

const pairs = (spec: Json) => spec.diagrams[0].edges.map((e: Json) => `${e.from} -> ${e.to}`).sort();

test("scan: scripts that call and import each other", () => {
  const d = visual.scan(join(FIX, "scripts"), FIX).diagrams[0];
  assert.deepEqual(d.nodes.map((n: Json) => n.id).sort(), ["scripts/a.sh", "scripts/b.py", "scripts/c.py", "scripts/hidden.py"]);
  const edges = pairs({ diagrams: [d] });
  assert.ok(edges.includes("scripts/a.sh -> scripts/b.py")); // shell calls $here/b.py
  assert.ok(edges.includes("scripts/b.py -> scripts/c.py")); // python import
  assert.ok(!edges.includes("scripts/b.py -> scripts/a.sh")); // a mention in a docstring is not a call
  const b = d.nodes.find((n: Json) => n.id === "scripts/b.py");
  assert.equal(b.detail, "helper used by a.sh. Mentions c.py in prose only.");
  assert.equal(b.source, "scripts/b.py:1-3");
});

test("scan: TypeScript relative imports", () => {
  assert.deepEqual(pairs(visual.scan(join(FIX, "pkg"), FIX)), ["pkg/main.ts -> pkg/sub/util.ts"]);
});

test("scan: a large tree is grouped by directory", () => {
  const spec = visual.scan(join(FIX, "pkg"), FIX, 1);
  assert.deepEqual(spec.diagrams[0].nodes.map((n: Json) => n.id).sort(), [".", "sub"]);
  assert.deepEqual(pairs(spec), [". -> sub"]);
});

test("scan: the same tree gives the same edges, in the same order", () => {
  const once = JSON.stringify(visual.scan(join(FIX, "scripts"), FIX));
  for (let i = 0; i < 3; i++) assert.equal(JSON.stringify(visual.scan(join(FIX, "scripts"), FIX)), once);
});

test("facts: a branch's recap, and the page rendered from it", (t) => {
  const root = tempDir(t);
  const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "hooks"));
  writeFileSync(join(root, "scripts", "c.py"), "x = 1\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "feat/auth");
  writeFileSync(join(root, "hooks", "auth_guard.py"), "import sys\nsys.path.insert(0, 'scripts')\nfrom scripts import c\n");
  appendFileSync(join(root, "scripts", "c.py"), "y = 2\n");
  git("add", "-A");
  git("commit", "-qm", "feat: <guard>");
  writeFileSync(join(root, "new.txt"), "a\nb\n");
  mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".claude", "factory.json"), JSON.stringify({ base_branch: "main", verify_commands: ["make test"] }));

  const old = process.env.FACTORY_CONFIG;
  delete process.env.FACTORY_CONFIG;
  t.after(() => { if (old !== undefined) process.env.FACTORY_CONFIG = old; });
  const spec = visual.recapFacts(root);
  assert.deepEqual([spec.meta.branch, spec.meta.base], ["feat/auth", "main"]);
  assert.deepEqual(spec.commits.map((c: Json) => c.subject), ["feat: <guard>"]);
  const files = Object.fromEntries(spec.files.map((f: Json) => [f.path, f]));
  assert.equal(files["hooks/auth_guard.py"].status, "A");
  assert.equal(files["scripts/c.py"].added, 1);
  assert.deepEqual([files["new.txt"].note, files["new.txt"].added], ["untracked", 2]);
  const nodes = Object.fromEntries(spec.diagrams[0].nodes.map((n: Json) => [n.id, n]));
  assert.equal(nodes.hooks.change, "added");
  assert.equal(nodes.scripts.change, "modified");
  assert.ok(spec.risks.some((r: Json) => r.text.includes("auth")));
  assert.ok(spec.risks.some((r: Json) => r.text.includes("no test files")));
  assert.deepEqual(spec.tests, [{ name: "make test", cmd: "make test", status: "unknown" }]);

  // the command line renders it to the default location
  const path = join(root, "spec.json");
  writeFileSync(path, JSON.stringify(spec));
  const r = run("visual.ts", ["render", path], { env: { FACTORY_CONFIG: undefined }, cwd: root });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout).out;
  assert.equal(out, join(root, ".claude", "factory", "visual", "recap-feat-auth.html"));
  assert.ok(readFileSync(out, "utf8").includes("feat: &lt;guard&gt;"));
});

test("cli: bad usage exits 2, a bad spec or directory exits 1", (t) => {
  assert.equal(run("visual.ts", ["nonsense"]).code, 2);
  assert.equal(run("visual.ts", ["scan"]).code, 2);
  assert.equal(run("visual.ts", ["scan", "/nonexistent-dir"]).code, 1);
  const spec = join(tempDir(t), "spec.json");
  writeFileSync(spec, JSON.stringify({ kind: "recap" }));
  const r = run("visual.ts", ["render", spec]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes("spec needs at least a title"));
});
