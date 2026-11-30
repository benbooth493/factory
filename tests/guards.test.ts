// Tests for the guard hooks. Run: npm test

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { realpath, shellWords, splitCommands } from "../hooks/common.ts";
import { evaluate } from "../hooks/guard-bash.ts";
import * as files from "../hooks/guard-files.ts";
import { ROOT, tempDir } from "./helpers.ts";

/** A git repo on branch `feature`, with verdict helpers bound to it. */
function project(t: TestContext) {
  const root = tempDir(t);
  execFileSync("git", ["init", "-q", "-b", "feature", root]);
  const verdict = (command: string, here = root) => evaluate(command, root, here);
  return {
    root,
    blocked: (command: string, here?: string) => assert.notEqual(verdict(command, here), null, `expected block: ${command}`),
    allowed: (command: string, here?: string) => assert.equal(verdict(command, here), null, `expected allow: ${command}`),
    config: (cfg: unknown) => {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "factory.json"), JSON.stringify(cfg));
    },
  };
}

/** Set environment variables for one test. */
function env(t: TestContext, vars: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(vars)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

// --- reading a shell line

test("shell: words, quotes and punctuation as shlex reads them", () => {
  assert.deepEqual(shellWords(`a "b c" 'd;e' f\\ g`), ["a", "b c", "d;e", "f g"]);
  assert.deepEqual(shellWords("a&&b;c|d (e)"), ["a", "&&", "b", ";", "c", "|", "d", "(", "e", ")"]);
  assert.deepEqual(shellWords(`"\\$x" "\\"" "\\n" ''`), ["\\$x", '"', "\\n", ""]);
  assert.throws(() => shellWords("'open"), SyntaxError);
  assert.throws(() => shellWords("trailing\\"), SyntaxError);
});

test("shell: a compound line splits into simple commands, wrappers dropped", () => {
  assert.deepEqual(splitCommands("cd x && sudo -n rm -rf y; A=1 env -i ls | wc"), [["cd", "x"], ["rm", "-rf", "y"], ["ls"], ["wc"]]);
  assert.deepEqual(splitCommands("echo 'a && b'"), [["echo", "a && b"]]);
  assert.deepEqual(splitCommands("a \\\n b"), [["a"], ["b"]], "an escaped line break separates");
  assert.deepEqual(splitCommands("rm 'unclosed"), [["rm", "'unclosed"]], "falls back to splitting on spaces");
});

test("paths: links resolve, missing parts stay, .. is physical", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "real", "inner"), { recursive: true });
  symlinkSync(join(dir, "real", "inner"), join(dir, "link"));
  symlinkSync("/nonexistent/target", join(dir, "dead"));
  assert.equal(realpath(join(dir, "link", "new", "file")), join(dir, "real", "inner", "new", "file"));
  assert.equal(realpath(join(dir, "link") + "/.."), join(dir, "real"), ".. follows the link first");
  assert.equal(realpath(join(dir, "dead", "x")), "/nonexistent/target/x");
  assert.equal(realpath(join(dir, "nope") + "/../real"), join(dir, "real"));
});

// --- worktrees

test("worktree: inside .claude/worktrees is allowed", (t) => {
  project(t).allowed("git worktree add -b factory/7 .claude/worktrees/issue-7 origin/main");
});

test("worktree: anywhere else is blocked", (t) => {
  const p = project(t);
  p.blocked("git worktree add ../elsewhere");
  p.blocked("git worktree add -b x /tmp/wt main");
  p.blocked("cd src && git worktree add wt");
});

test("worktree: remove is allowed", (t) => project(t).allowed("git worktree remove /tmp/anything"));

// --- deletes

test("rm: inside the project is allowed", (t) => project(t).allowed("rm -rf build dist node_modules"));

test("rm: the root and anything outside is blocked", (t) => {
  const p = project(t);
  for (const cmd of ["rm -rf /", "rm -rf ~", "rm -rf ..", "rm -rf .", "rm -rf ../other", "sudo rm -rf /etc",
    "echo hi && rm -rf ~/code", "rm -- -weird ../x"]) p.blocked(cmd);
});

test("rm: through a variable", (t) => {
  const p = project(t);
  env(t, { FACTORY_TEST_INSIDE: join(p.root, "build"), FACTORY_TEST_UNSET: undefined });
  for (const cmd of ["rm -rf $HOME", 'rm -rf "$HOME/"', "rm -rf ${HOME}/code", 'rm -rf "$HOME"/*', "rm -rf $FACTORY_TEST_UNSET/",
    "rm -rf ${FACTORY_TEST_UNSET:-/}", "rm -rf $(pwd)/..", "rm -rf `pwd`", "find $HOME -name x -delete"]) p.blocked(cmd);
  p.allowed("rm -rf $FACTORY_TEST_INSIDE");
  p.allowed("rm -rf ${FACTORY_TEST_INSIDE}/cache");
});

test("rm: a bare star empties the directory it names", (t) => {
  const p = project(t);
  for (const cmd of ["rm -rf *", "rm -rf ./*", "rm -rf .*", "cd src && rm -rf ../*"]) p.blocked(cmd);
  p.allowed("rm -rf build/*");
  p.allowed("rm -f *.log");
  p.allowed("rm -rf *", join(p.root, "build"));
});

test("rm: another user's home can't be resolved, so it is refused", (t) => {
  const p = project(t);
  p.blocked("rm -rf ~root");
  p.blocked("rm -rf ~nobody_here/x");
  p.blocked("git clean -fd ~root/x");
});

test("rm: through a link that leaves the project", (t) => {
  const p = project(t);
  symlinkSync("/etc", join(p.root, "out"));
  symlinkSync("/nonexistent/target", join(p.root, "dead"));
  p.blocked("rm -rf out/hosts");
  p.blocked("rm -rf dead/x");
});

test("rm: scratch files in the temp folders are allowed", (t) => {
  const tmp = realpath(tmpdir());
  const app = join(homedir(), "code", "app"); // a project outside the temp folders
  const verdict = (command: string) => evaluate(command, app, app);
  for (const cmd of ["rm -f /tmp/note.md", "rm -rf /tmp/claude-501/scratchpad/shots", `rm -rf ${tmp}/factory-shots`,
    "find /tmp/shots -name '*.png' -delete"]) assert.equal(verdict(cmd), null, `expected allow: ${cmd}`);
  for (const cmd of ["rm -rf /tmp", "rm -rf /tmp/*", `rm -rf ${tmp}`, "rm -rf /tmp/../etc", "rm -rf /var/log"]) {
    assert.notEqual(verdict(cmd), null, `expected block: ${cmd}`);
  }
  // this test's project lives in the temp folder: its neighbours stay off limits
  project(t).blocked("rm -rf ../other");
});

test("find: -delete and -exec rm follow the same rule", (t) => {
  const p = project(t);
  p.allowed("find build -name '*.o' -delete");
  p.blocked("find / -name '*.log' -delete");
  p.blocked("find .. -type f -exec rm {} +");
});

test("git clean: only inside the project", (t) => {
  const p = project(t);
  p.allowed("git clean -fdx");
  p.blocked("git -C .. clean -fdx");
});

// --- pushes

test("push: a feature branch is allowed", (t) => {
  const p = project(t);
  p.allowed("git push -u origin factory/12-fix-login");
  p.allowed("git push --force-with-lease origin factory/12");
  p.allowed("git push"); // on branch 'feature'
});

test("push: force is blocked", (t) => {
  const p = project(t);
  p.blocked("git push -f origin factory/12");
  p.blocked("git push --force origin factory/12");
  p.blocked("git push origin +factory/12");
});

test("push: protected branches are blocked", (t) => {
  const p = project(t);
  p.blocked("git push origin main");
  p.blocked("git push origin HEAD:master");
  p.blocked("git push origin feature:refs/heads/main");
  p.blocked("git push origin :factory/12");
});

test("push: a bare push on main is blocked", (t) => {
  const p = project(t);
  execFileSync("git", ["-C", p.root, "checkout", "-q", "-b", "main"]);
  p.blocked("git push");
  p.blocked("git push origin HEAD");
});

test("push: base_branch from config is protected", (t) => {
  const p = project(t);
  p.config({ base_branch: "develop" });
  p.blocked("git push origin develop");
});

test("push: protected_branches from config", (t) => {
  const p = project(t);
  p.config({ protected_branches: ["release", "staging"] });
  p.blocked("git push origin release");
  p.blocked("git push origin HEAD:staging");
  p.allowed("git push origin factory/12");
});

// --- merges

test("merge: outside the gate is blocked in a repo factory works", (t) => {
  const p = project(t);
  const merges = ["gh pr merge 5 --squash --admin", "gh pr merge", "cd x && gh -R acme/app pr merge 5", "gh api -X PUT repos/acme/app/pulls/5/merge"];
  for (const cmd of merges) p.allowed(cmd); // no factory.json: not a repo factory works
  p.config({ repo: "acme/app" });
  for (const cmd of merges) p.blocked(cmd);
  for (const cmd of ["bash scripts/merge-gate.sh 5 abc123", "gh pr view 5 --json state", "gh pr list --search merge",
    "gh api repos/acme/app/pulls/5", "gh pr comment 5 --body 'ready to merge'"]) p.allowed(cmd);
});

// --- secrets

test("secrets: reads are blocked", (t) => {
  const p = project(t);
  for (const cmd of ["cat .env", "less config/.env.production", "source .env.local", "cat ~/.ssh/id_ed25519", "head ~/.aws/credentials",
    "cp .env /tmp/x", "grep KEY .env", "cat < .env", "cat .env*", "cat .env.*", "head config/.env?", "cat ~/.ssh/id_*"]) p.blocked(cmd);
});

test("secrets: the env-names helper and collect are allowed", (t) => {
  const p = project(t);
  p.allowed("bash scripts/env-names.sh");
  p.allowed("/plugins/factory/scripts/env-names.sh .env");
  p.allowed("python3 scripts/collect.py fetch sentry --since 14d");
  p.blocked("cat .sentryclirc");
});

test("secrets: safe reads are allowed", (t) => {
  const p = project(t);
  for (const cmd of ["cat .env.example", "cat .env.example*", "cat src/*", "cat README.md", "ls -la", "grep -r TODO src",
    "echo $HOME", "python3 -m pytest"]) p.allowed(cmd);
});

// --- the file guard

test("files: reading a secret is blocked", () => {
  assert.notEqual(files.evaluate({ tool_name: "Read", tool_input: { file_path: "/repo/.env" } }), null);
  assert.equal(files.evaluate({ tool_name: "Read", tool_input: { file_path: "/repo/.env.example" } }), null);
});

test("files: writing a live-looking key is blocked", () => {
  const aws = "AKIA" + "ABCDEFGHIJKLMNOP";
  assert.notEqual(files.evaluate({ tool_name: "Write", tool_input: { file_path: "/repo/app.py", content: `KEY = '${aws}'` } }), null);
  const gh = "ghp_" + "a".repeat(36);
  assert.notEqual(files.evaluate({ tool_name: "Edit", tool_input: { file_path: "/repo/x.ts", old_string: "a", new_string: gh } }), null);
  assert.notEqual(files.evaluate({ tool_name: "MultiEdit", tool_input: { file_path: "/repo/x.ts", edits: [{ new_string: "ok" }, { new_string: gh }] } }), null);
});

test("files: a plain write is allowed", () => {
  assert.equal(files.evaluate({ tool_name: "Write", tool_input: { file_path: "/repo/app.py", content: "token = os.environ['TOKEN']" } }), null);
});

test("files: a payload of the wrong shape is allowed, not a crash", () => {
  for (const payload of [{}, { tool_name: "Write" }, { tool_name: "Write", tool_input: { file_path: 5, content: 7, edits: "no" } }]) {
    assert.equal(files.evaluate(payload as never), null);
  }
});

// --- end to end: the hook as Claude Code runs it (stdin JSON, exit code)

function hook(name: string, stdin: string) {
  return spawnSync(process.execPath, [join(ROOT, "hooks", name)], { input: stdin, encoding: "utf8" });
}

test("hook: a block exits 2 with the reason on stderr", () => {
  const r = hook("guard-bash.ts", JSON.stringify({ tool_name: "Bash", cwd: "/tmp", tool_input: { command: "rm -rf /" } }));
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes("factory guard"));
  const f = hook("guard-files.ts", JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/repo/.env" } }));
  assert.equal(f.status, 2);
});

test("hook: an allow exits 0 and prints nothing", () => {
  const r = hook("guard-bash.ts", JSON.stringify({ tool_name: "Bash", cwd: "/tmp", tool_input: { command: "ls" } }));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
});

test("hook: garbage on stdin allows", () => {
  assert.equal(hook("guard-files.ts", "not json").status, 0);
  assert.equal(hook("guard-bash.ts", "not json").status, 0);
  assert.equal(hook("guard-bash.ts", "[1]").status, 0);
});
