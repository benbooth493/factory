#!/usr/bin/env node
/**
 * secret-paths.ts — which of these paths are secrets by name, or hold a live-looking key.
 *
 * Usage: secret-paths.ts < NUL-separated paths
 * Prints `path NUL reason NUL` for each hit. Uses the guard hooks' own rules,
 * so git-sync and the guards agree. Exit code is always 0.
 */

import { readFileSync, statSync } from "node:fs";
import { isSecret } from "../hooks/guard-bash.ts";
import { findKey } from "../hooks/guard-files.ts";

for (const path of readFileSync(0, "utf8").split("\0").filter(Boolean)) {
  if (isSecret(path)) {
    process.stdout.write(`${path}\0secret file\0`);
    continue;
  }
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    const found = stat?.isFile() && stat.size < 1_000_000 ? findKey(readFileSync(path, "utf8")) : null;
    if (found) process.stdout.write(`${path}\0${found}\0`);
  } catch {
    // unreadable: nothing to report
  }
}
