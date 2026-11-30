// The project config (.claude/factory.json): one place that knows where it is.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./text.ts";

export type Config = Record<string, unknown>;

/** The git checkout's root, or the working directory outside a checkout. */
export function repoRoot(): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return process.cwd();
  }
}

/** $FACTORY_CONFIG, else <repo root>/.claude/factory.json. */
export function configPath(explicit?: string): string {
  return explicit || process.env.FACTORY_CONFIG || join(repoRoot(), ".claude", "factory.json");
}

/** The config as an object. Throws when the file is missing or not JSON. */
export function readConfig(explicit?: string): Config {
  const data: unknown = JSON.parse(readFileSync(configPath(explicit), "utf8"));
  return isRecord(data) ? data : {};
}

/** The config, or {} when there is none: for scripts with working defaults. */
export function readConfigOrEmpty(explicit?: string): Config {
  try {
    return readConfig(explicit);
  } catch {
    return {};
  }
}
