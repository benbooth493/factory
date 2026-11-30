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

/** KEY=value pairs from a dotenv file; {} when it can't be read. Values never leave this process. */
export function readDotenv(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return values;
  }
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (!line || line.startsWith("#") || eq === -1) continue;
    const key = line.slice(0, eq).replace("export ", "").trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'")) value = value.slice(1, -1);
    values[key] = value;
  }
  return values;
}

/** A secret from the environment, else the repo's .env.local, else its .env. */
export function secret(name: string): string | null {
  if (process.env[name]) return process.env[name]!;
  const root = repoRoot();
  for (const file of [".env.local", ".env"]) {
    const value = readDotenv(join(root, file))[name];
    if (value) return value;
  }
  return null;
}
