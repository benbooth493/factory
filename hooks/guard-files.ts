#!/usr/bin/env node
/**
 * guard-files.ts — PreToolUse guard for Read, Edit and Write.
 *
 * * Blocks reading or editing secret files (dotenv, SSH keys, credentials).
 * * Blocks writing a file whose new content contains a live-looking API key.
 */

import { finish, loadPayload, type Payload } from "./common.ts";
import { isSecret } from "./guard-bash.ts";

// A word boundary that knows letters and digits of any script, as the
// patterns were written for: "\b" in a pattern below becomes this.
const W = "[\\p{L}\\p{N}_]";
const BOUNDARY = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const KEY_PATTERNS: Array<[name: string, pattern: RegExp]> = ([
  ["AWS access key", "\\b(AKIA|ASIA)[0-9A-Z]{16}\\b"],
  ["GitHub token", "\\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\\b|\\bgithub_pat_[A-Za-z0-9_]{60,}\\b"],
  ["Anthropic key", "\\bsk-ant-[A-Za-z0-9_-]{30,}"],
  ["OpenAI key", "\\bsk-(proj-)?[A-Za-z0-9]{40,}"],
  ["Slack token", "\\bxox[abprs]-[A-Za-z0-9-]{20,}"],
  ["Stripe live key", "\\b(sk|rk)_live_[A-Za-z0-9]{20,}"],
  ["Google API key", "\\bAIza[0-9A-Za-z_-]{35}\\b"],
  ["private key", "-----BEGIN ([A-Z]+ )?PRIVATE KEY-----"],
] as const).map(([name, pattern]) => [name, new RegExp(pattern.replaceAll("\\b", BOUNDARY), "u")]);

/** The kind of live-looking key in this text, or null. */
export function findKey(text: string): string | null {
  return KEY_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

/** The reason to block this tool call, or null to allow it. */
export function evaluate(payload: Payload): string | null {
  const tool = payload.tool_name ?? "";
  const data = payload.tool_input ?? {};
  const path = [data.file_path, data.path].find((p) => typeof p === "string" && p) as string | undefined ?? "";
  if (["Read", "Edit", "MultiEdit", "Write"].includes(tool) && path && isSecret(path)) {
    return `${tool} on ${path} blocked: it looks like a secrets file. Ask the user for the variable names you need instead`;
  }
  if (["Write", "Edit", "MultiEdit"].includes(tool)) {
    const edits = Array.isArray(data.edits) ? data.edits : [];
    const chunks = [data.content, data.new_string, ...edits.map((e) => (typeof e === "object" && e ? (e as Record<string, unknown>).new_string : null))];
    for (const chunk of chunks) {
      const found = typeof chunk === "string" && chunk ? findKey(chunk) : null;
      if (found) return `that change writes what looks like a live ${found} into ${path}; read it from the environment instead`;
    }
  }
  return null;
}

if (import.meta.main) finish(evaluate(loadPayload()));
