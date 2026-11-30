#!/usr/bin/env node
/**
 * merge-policy.ts — may a robot merge this PR, or does a human decide?
 *
 * Usage: merge-policy.ts <config.json>
 *   FACTORY_PR_VIEW    the PR as `gh pr view --json labels,files,changedFiles,additions,deletions` prints it
 *   FACTORY_PR_LABELS  JSON array of label names: the PR's and those of the cards it closes
 *
 * Prints one line per finding, tab separated:
 *   hold<TAB><why>         the merge policy or a migration rule stops an automatic merge
 *   migration<TAB><path>   a changed file that is a migration
 * A pure function of the config and the PR's metadata; merge-gate.sh acts on it.
 * Exit code 0; anything else means the policy could not be evaluated, and the gate holds.
 */

import { readFileSync } from "node:fs";

// biome-ignore lint/suspicious/noExplicitAny: config and gh output are read loosely
type Dict = Record<string, any>;

/** A path glob as a pattern: ** spans directories, * and ? stay inside one path segment. */
function glob(pattern: string): RegExp {
  const source = pattern.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) =>
    ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[m] ?? `\\${m}`);
  return new RegExp(`^${source}$`);
}

const hits = (path: string, patterns: string[]): boolean => patterns.some((p) => glob(p).test(path));
const list = <T>(value: unknown, fallback: T[]): T[] => (Array.isArray(value) && value.length ? value : fallback);
const whole = (value: unknown): number => Math.trunc(Number(value)) || 0;

export function evaluate(cfg: Dict, view: Dict, labelNames: string[]): { holds: string[]; migrations: string[] } {
  const labels = new Set(labelNames.map((l) => l.toLowerCase()));
  const policy: Dict = cfg.merge_policy || {};
  const mig: Dict = cfg.migrations || {};
  const holds: string[] = [];
  const files: Dict[] = view.files || [];
  const paths = files.map((f) => String(f.path || ""));
  if ((view.changedFiles || 0) > files.length) holds.push(`GitHub listed ${files.length} of ${view.changedFiles} changed files; cannot check them all`);

  // Which kinds may merge without a human. A list names the kinds that may.
  let auto: unknown = "auto" in policy ? policy.auto : true;
  if (Array.isArray(auto)) auto = { ...Object.fromEntries(auto.map((k) => [k, true])), default: false };
  if (auto === false) {
    holds.push("merge_policy.auto is false: every merge needs a human");
  } else if (typeof auto === "object" && auto !== null) {
    const rules = auto as Dict;
    const kinds = [...new Set([
      ...[...labels].filter((l) => l.startsWith("kind:")).map((l) => l.slice(l.indexOf(":") + 1)),
      ...[...labels].filter((l) => l in rules),
    ])].sort();
    for (const kind of kinds.length ? kinds : ["(no kind)"]) {
      const allowed = kind in rules ? rules[kind] : "default" in rules ? rules.default : true;
      if (!allowed) holds.push(`kind ${kind} is not allowed to auto-merge (merge_policy.auto)`);
    }
  }

  for (const label of (policy.require_labels || []) as string[]) {
    if (!labels.has(label.toLowerCase())) holds.push(`missing required label ${label}`);
  }
  for (const label of (policy.block_labels === undefined || policy.block_labels === null ? ["do-not-merge"] : policy.block_labels) as string[]) {
    if (labels.has(label.toLowerCase())) holds.push(`carries blocking label ${label}`);
  }

  const detect = list<string>(mig.detect, ["migrations/**", "**/migrations/**", "db/migrate/**", "supabase/migrations/**", "prisma/migrations/**", "alembic/versions/**"]);
  const migrations = paths.filter((p) => hits(p, detect));

  // Size, leaving out lockfiles and migrations (those are judged separately).
  const exclude = list<string>(policy.size_exclude, ["**/package-lock.json", "**/yarn.lock", "**/pnpm-lock.yaml", "**/Cargo.lock", "**/poetry.lock",
    "**/uv.lock", "**/go.sum", "**/Gemfile.lock", "**/composer.lock", "**/pubspec.lock"]);
  const counted = files.filter((f) => !migrations.includes(f.path) && !hits(String(f.path || ""), exclude));
  const lines = files.length && files.every((f) => "additions" in f)
    ? counted.reduce((n, f) => n + whole(f.additions) + whole(f.deletions), 0)
    : whole(view.additions) + whole(view.deletions);
  const maxFiles = whole(policy.max_files), maxLines = whole(policy.max_lines); // 0 or unset: no cap
  if (maxFiles && counted.length > maxFiles) holds.push(`${counted.length} files changed, over merge_policy.max_files ${maxFiles}`);
  if (maxLines && lines > maxLines) holds.push(`${lines} lines changed, over merge_policy.max_lines ${maxLines}`);

  if (migrations.length && mig.allowed !== true) holds.push(`adds migrations (${migrations.join(", ")}) and migrations.allowed is not true`);
  else if (migrations.length && !String(mig.command || "").trim()) holds.push(`adds migrations (${migrations.join(", ")}) but migrations.command is not set`);
  return { holds, migrations };
}

if (import.meta.main) {
  const cfg: Dict = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
  const { holds, migrations } = evaluate(cfg, JSON.parse(process.env.FACTORY_PR_VIEW!), JSON.parse(process.env.FACTORY_PR_LABELS!));
  for (const h of holds) console.log(`hold\t${h}`);
  for (const m of migrations) console.log(`migration\t${m}`);
}
