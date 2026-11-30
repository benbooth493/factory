// Tests for scripts/shoot.mjs and scripts/serve-check.sh. Run: npm test
//
// The argument parsing and the missing-Playwright message are always tested.
// Real screenshots need Playwright and its Chromium; set FACTORY_PLAYWRIGHT_DIR
// to a node_modules that holds `playwright` if it is not resolvable from here.
// Without a browser those tests skip with the reason.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { FIXTURES, ROOT, tempDir } from "./helpers.ts";

const SHOOT = join(ROOT, "scripts", "shoot.mjs");
const SERVE_CHECK = join(ROOT, "scripts", "serve-check.sh");
const FIXTURE = join(FIXTURES, "ui");

// biome-ignore lint/suspicious/noExplicitAny: shoot.mjs is plain JavaScript; its manifest is loose JSON
type Json = any;
type Done = { code: number | null; stdout: string; stderr: string };

/** Run a command without blocking this process, so the fixture server below can answer it. */
function exec(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Done> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const listen = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

/** A port nothing is listening on. */
async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Serves tests/fixtures/ui/index.html for the length of one test. */
async function fixtureServer(t: TestContext): Promise<string> {
  const server = createServer((_, res) => res.setHeader("Content-Type", "text/html").end(readFileSync(join(FIXTURE, "index.html"))));
  const port = await listen(server);
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${port}`;
}

// --- arguments

const shoot: Json = await import(pathToFileURL(SHOOT).href);

test("args: the default is the three QA viewports, light", () => {
  const o = shoot.parseArgs(["--base", "http://x", "--route", "settings/profile", "--out", "o"]);
  assert.deepEqual([o.route, o.label, o.themes], ["/settings/profile", "settings-profile", ["light"]]);
  assert.deepEqual(o.viewports.map((v: Json) => [v.name, v.width, v.height]), [["desktop", 1920, 1080], ["tablet", 1024, 768], ["mobile", 375, 667]]);
});

test("args: the refine preset, themes and selectors", () => {
  const o = shoot.parseArgs(["--base", "http://x", "--route", "/", "--out", "o", "--viewports", "refine", "--themes", "light,dark", "--select", "#a", "--select", ".b c"]);
  assert.deepEqual(o.viewports.map((v: Json) => v.width), [1440, 390]);
  assert.deepEqual([o.themes, o.select, o.label], [["light", "dark"], ["#a", ".b c"], "home"]);
});

test("args: custom viewports", () => {
  const o = shoot.parseArgs(["--base", "b", "--route", "/", "--out", "o", "--viewports", "800x600,320x480"]);
  assert.deepEqual(o.viewports.map((v: Json) => v.name), ["800x600", "320x480"]);
});

/** Run shoot.mjs where no Playwright can be found: NODE_PATH could make a global one resolvable. */
function shootCli(args: string[], cwd: string) {
  const { NODE_PATH: _, ...env } = process.env;
  return spawnSync(process.execPath, [SHOOT, ...args], { encoding: "utf8", cwd, env, timeout: 60_000 });
}

test("args: usage errors exit 2", (t) => {
  const tmp = tempDir(t);
  for (const args of [["--route", "/", "--out", "o"], ["--base", "b", "--route", "/", "--out", "o", "--themes", "sepia"],
    ["--base", "b", "--route", "/", "--out", "o", "--viewports", "big"], ["--base"]]) {
    const out = shootCli(args, tmp);
    assert.equal(out.status, 2, `${args.join(" ")}: ${out.stderr}`);
    assert.ok(out.stderr.includes("shoot:"));
  }
});

test("no Playwright: says how to install it, exits 3", (t) => {
  const out = shootCli(["--base", "http://127.0.0.1:9", "--route", "/", "--out", "o"], tempDir(t));
  assert.equal(out.status, 3, out.stderr);
  assert.ok(out.stderr.includes("npm i -D playwright && npx playwright install chromium"));
  assert.equal(out.stdout, "");
});

// --- real screenshots, if a browser is available

/** Directory of an installed `playwright` package, or null. */
function findPlaywright(): string | null {
  const candidates: string[] = [];
  if (process.env.FACTORY_PLAYWRIGHT_DIR) candidates.push(process.env.FACTORY_PLAYWRIGHT_DIR);
  const npm = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 20_000 });
  if (npm.status === 0) candidates.push(npm.stdout.trim(), join(npm.stdout.trim(), "@playwright", "mcp", "node_modules"));
  candidates.push("/opt/npm-tools/node_modules", "/opt/node-tools/node_modules");
  const hit = candidates.find((c) => existsSync(join(c, "playwright", "package.json")));
  return hit ? join(hit, "playwright") : null;
}

/** A project folder that can resolve Playwright, or the reason real screenshots can't run. */
const browser: { project?: string; skip?: string } = (() => {
  const pw = findPlaywright();
  if (!pw) return { skip: "Playwright not found; set FACTORY_PLAYWRIGHT_DIR to test real screenshots" };
  const project = join(tempDirSync(), "project");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  symlinkSync(pw, join(project, "node_modules", "playwright"));
  const probe = spawnSync(process.execPath, ["-e", "require('playwright').chromium.launch().then(b => b.close())"], { encoding: "utf8", cwd: project, timeout: 60_000 });
  if (probe.status === 0) return { project };
  return { skip: `Playwright's Chromium is not installed (npx playwright install chromium): ${probe.stderr.trim().split("\n")[0] || "launch failed"}` };
})();

function tempDirSync(): string {
  const dir = join(process.env.TMPDIR || "/tmp", `factory-shoot-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function shots(base: string, ...extra: string[]): Promise<Done> {
  rmSync(join(browser.project!, "shots"), { recursive: true, force: true });
  return exec(process.execPath, [SHOOT, "--base", base, "--route", "/index.html", "--out", "shots", "--settle", "0", ...extra], { cwd: browser.project });
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("browser: three viewports and a manifest", { skip: browser.skip }, async (t) => {
  const url = await fixtureServer(t);
  const out = await shots(url, "--label", "fx");
  assert.equal(out.code, 0, out.stderr);
  const m = JSON.parse(out.stdout);
  assert.equal(m.url, `${url}/index.html`);
  assert.deepEqual(m.files.map((f: Json) => [f.viewport, f.width]), [["desktop", 1920], ["tablet", 1024], ["mobile", 375]]);
  for (const f of m.files) assert.deepEqual(readFileSync(f.path).subarray(0, 8), PNG, f.path);
  assert.equal(basename(m.files[0].path), "fx-desktop-light.png");
});

test("browser: the dark theme, and crops", { skip: browser.skip }, async (t) => {
  const out = await shots(await fixtureServer(t), "--viewports", "refine", "--themes", "light,dark", "--select", "#card", "--select", "#missing");
  assert.equal(out.code, 0, out.stderr);
  const m = JSON.parse(out.stdout);
  const pages = m.files.filter((f: Json) => f.kind === "page");
  assert.deepEqual(pages.map((f: Json) => [f.viewport, f.theme]), [["desktop", "light"], ["desktop", "dark"], ["mobile", "light"], ["mobile", "dark"]]);
  const crops = m.files.filter((f: Json) => f.kind === "crop");
  assert.equal(crops.length, 4);
  assert.ok(crops[0].path.endsWith("index-html-desktop-light--card.png"));
  assert.ok(m.warnings.some((w: string) => w.includes("#missing")));
  const shot = (theme: string) => readFileSync(pages.find((f: Json) => f.theme === theme).path);
  assert.ok(!shot("light").equals(shot("dark")));
});

test("browser: a base that is not there exits 4", { skip: browser.skip }, async () => {
  const out = await shots(`http://127.0.0.1:${await freePort()}`, "--viewports", "800x600", "--timeout", "5000");
  assert.equal(out.code, 4, out.stderr);
  assert.ok(out.stderr.includes("could not load"));
});

// --- serve-check.sh

const tools = ["curl", "jq"].every((tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0) ? undefined : "curl and jq needed";

/** A folder with a factory.json whose `ui` block the test writes; whatever serve-check started is stopped after. */
function project(t: TestContext) {
  const dir = tempDir(t);
  const config = join(dir, "factory.json");
  t.after(() => {
    const pidFile = join(dir, ".claude", "factory", "serve.pid"); // not a git repo
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    spawnSync("pkill", ["-P", String(pid)]);
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  });
  return {
    dir,
    ui: (ui: unknown) => writeFileSync(config, JSON.stringify({ repo: "acme/app", ui })),
    check: (...args: string[]) => exec("bash", [SERVE_CHECK, ...args], { cwd: dir, env: { ...process.env, FACTORY_CONFIG: config } }),
  };
}

test("serve-check: reachable", { skip: tools }, async (t) => {
  const p = project(t);
  const url = await fixtureServer(t);
  p.ui({ base_url: url });
  const out = await p.check();
  assert.equal(out.code, 0, out.stderr);
  const r = JSON.parse(out.stdout);
  assert.deepEqual([r.reachable, r.status, r.base_url], [true, 200, url]);
});

test("serve-check: down, with the start command as a hint", { skip: tools }, async (t) => {
  const p = project(t);
  const port = await freePort();
  p.ui({ base_url: `http://127.0.0.1:${port}/`, start_command: "make serve" });
  const out = await p.check();
  assert.equal(out.code, 1);
  const r = JSON.parse(out.stdout);
  assert.deepEqual([r.reachable, r.start_command], [false, "make serve"]);
  assert.ok(out.stderr.includes(`PORT=${port} make serve`));
});

test("serve-check: down, guesses the package script", { skip: tools }, async (t) => {
  const p = project(t);
  p.ui({ base_url: `http://127.0.0.1:${await freePort()}` });
  writeFileSync(join(p.dir, "package.json"), JSON.stringify({ scripts: { start: "node s.js", dev: "vite" } }));
  writeFileSync(join(p.dir, "pnpm-lock.yaml"), "");
  assert.equal(JSON.parse((await p.check()).stdout).start_command, "pnpm run dev");
});

test("serve-check: down, and nothing to start", { skip: tools }, async (t) => {
  const p = project(t);
  p.ui({ base_url: `http://127.0.0.1:${await freePort()}` });
  const out = await p.check();
  assert.equal(out.code, 1);
  assert.equal(JSON.parse(out.stdout).start_command, null);
  assert.ok(out.stderr.includes("ui.start_command"));
  assert.equal((await p.check("start")).code, 3);
});

test("serve-check: start waits until the app is up", { skip: tools }, async (t) => {
  const p = project(t);
  const port = await freePort();
  const server = "require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT, '127.0.0.1')";
  p.ui({ base_url: `http://127.0.0.1:${port}`, start_command: `exec node -e "${server}"` });
  const out = await p.check("start", "--wait", "30");
  assert.equal(out.code, 0, out.stderr);
  const r = JSON.parse(out.stdout);
  assert.equal(r.reachable, true);
  assert.ok("pid" in r);
  assert.equal((await p.check()).code, 0);
});

test("serve-check: a bad argument exits 2", { skip: tools }, async (t) => {
  assert.equal((await project(t).check("--nope")).code, 2);
});
