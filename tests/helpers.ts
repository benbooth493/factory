// Shared by the *.test.ts files: paths, a CLI runner and temp folders.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

export const TESTS = import.meta.dirname;
export const ROOT = dirname(TESTS);
export const FIXTURES = join(TESTS, "fixtures");

export function script(name: string): string {
  return join(ROOT, "scripts", name);
}

export function fixture(...parts: string[]): string {
  return readFileSync(join(FIXTURES, ...parts), "utf8");
}

export type Run = { code: number | null; stdout: string; stderr: string };

/** Run a script the way a lane does: `node scripts/<name> ...`. env adds to the current one; undefined removes. */
export function run(name: string, args: string[], opts: { stdin?: string; env?: Record<string, string | undefined>; cwd?: string } = {}): Run {
  const r = spawnSync(process.execPath, [script(name), ...args], {
    input: opts.stdin, encoding: "utf8", env: { ...process.env, ...opts.env }, cwd: opts.cwd,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A temp folder removed when the test ends. */
export function tempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
