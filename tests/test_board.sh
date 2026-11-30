#!/usr/bin/env bash
# Tests for scripts/board.sh against a fake gh. Run: bash tests/test_board.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
board="$here/../scripts/board.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

export PATH="$here/fakebin:$PATH"
export GH_LOG="$tmp/gh.log"
export FACTORY_CONFIG="$tmp/factory.json"
cat > "$FACTORY_CONFIG" <<'JSON'
{"owner": "acme", "project_number": 5, "repo": "acme/app", "verify_commands": ["true"]}
JSON

pass=0; fail=0
check() {
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    pass=$((pass + 1)); echo "ok   $name"
  else
    fail=$((fail + 1)); echo "FAIL $name"; echo "     expected: $expected"; echo "     actual:   $actual"
  fi
}

# items: only issues from the configured repo
check "items filters to repo issues" "1 2 3 7 9 12 13" \
  "$("$board" items | jq -r '[.[].number] | sort | map(tostring) | join(" ")')"

check "items by column" "1 2 3" \
  "$("$board" items ready | jq -r '[.[].number] | sort | map(tostring) | join(" ")')"

check "next skips claimed, oldest first" "2 3" \
  "$("$board" next ready 5 | jq -r '[.[].number] | map(tostring) | join(" ")')"

check "next respects n" "2" \
  "$("$board" next ready 1 | jq -r '.[0].number')"

check "next skips cards held for a human" "13" \
  "$("$board" next review 5 | jq -r '[.[].number] | map(tostring) | join(" ")')"

check "next on empty column" "0" \
  "$("$board" next build 3 | jq 'length')"

check "status counts" "Ready 3|QA 1|Review 2|Done 1|in-flight 2" \
  "$("$board" status | awk '$2>0{printf "%s%s %s", (n++?"|":""), $1, $2}')"

# column renames from config
jq '.columns = {"build": "In progress"}' "$FACTORY_CONFIG" > "$tmp/c" && mv "$tmp/c" "$FACTORY_CONFIG"
check "column override" "In progress" "$("$board" column build)"
check "column default" "QA" "$("$board" column qa)"
jq 'del(.columns)' "$FACTORY_CONFIG" > "$tmp/c" && mv "$tmp/c" "$FACTORY_CONFIG"

# move resolves item, field and option ids
: > "$GH_LOG"
"$board" move 3 build >/dev/null
check "move edits the right item" \
  "gh project item-edit --id PVTI_1 --project-id PVT_project --field-id PVTSSF_status --single-select-option-id o_build" \
  "$(grep 'item-edit' "$GH_LOG")"

if "$board" move 99 build >/dev/null 2>&1; then r=0; else r=1; fi
check "move unknown issue fails" "1" "$r"

check "move never lists the board" "0" "$(grep -c 'repositoryOwner\|item-list' "$GH_LOG" || true)"

# next across several columns: column order first, then oldest first
check "next takes columns in priority order" "13:Review 2:Ready 3:Ready" \
  "$("$board" next review,qa,build,ready 3 | jq -r 'map("\(.number):\(.status)") | join(" ")')"

# two cards whose open PRs change the same file never share a wave
prs='[{"headRefName":"factory/13","files":[{"path":"app/screen.tsx"},{"path":"app/a.ts"}]},
      {"headRefName":"factory/2-dark-mode","files":[{"path":"app/theme.css"},{"path":"app/screen.tsx"}]},
      {"headRefName":"factory/3","files":[{"path":"app/login.ts"}]},
      {"headRefName":"dependabot/npm/x","files":[{"path":"app/login.ts"}]}]'
check "next leaves out a card whose PR overlaps a picked one" "13 3" \
  "$(FAKE_PRS="$prs" "$board" next review,qa,build,ready 3 | jq -r '[.[].number] | map(tostring) | join(" ")')"
check "next keeps cards with no PR" "13 2 3" \
  "$(FAKE_PRS='[{"headRefName":"factory/13","files":[{"path":"app/screen.tsx"}]}]' \
     "$board" next review,qa,build,ready 3 | jq -r '[.[].number] | map(tostring) | join(" ")')"
check "a stalled card keeps no other card out" "13 2 3" \
  "$(FAKE_PRS="$prs" "$board" next review,qa,build,ready 3 13 | jq -r '[.[].number] | map(tostring) | join(" ")')"
check "next plans without the rule when open PRs cannot be read" "13 2 3|file-overlap" \
  "$(FAKE_PR_LIST_FAIL="HTTP 502" "$board" next review,qa,build,ready 3 2>"$tmp/err" \
     | jq -r '[.[].number] | map(tostring) | join(" ")')|$(grep -o file-overlap "$tmp/err")"
if out=$(FAKE_PR_LIST_FAIL="API rate limit exceeded" "$board" next review,qa,build,ready 3 2>"$tmp/err"); then r=0; else r=1; fi
check "next stops on a rate limit while reading open PRs" "1 secondary |" "$r $(grep -o secondary "$tmp/err" | head -n1) |$out"
check "next returns only card fields" "false" \
  "$(FAKE_PRS="$prs" "$board" next review,qa,build,ready 3 | jq '.[0] | has("files")')"

# a 300-item board: a wave plan reads it once, archived cards stay out
jq -n '{nodes: [range(1; 301) as $i | {
  id: "PVTI_big\($i)", isArchived: ($i <= 150),
  fieldValueByName: {name: (if $i % 50 == 0 then "Ready" elif $i % 75 == 1 then "Review" else "Done" end)},
  content: {number: $i, title: "Card \($i)", url: "https://github.com/acme/app/issues/\($i)", state: "OPEN",
            labels: {nodes: []}}}]}' > "$tmp/big.json"
: > "$GH_LOG"
check "big board plan" "151:Review 226:Review 200:Ready" \
  "$(FAKE_ITEMS="$tmp/big.json" "$board" next review,qa,build,ready 3 | jq -r 'map("\(.number):\(.status)") | join(" ")')"
check "big board read once per plan" "1" "$(grep -c '^gh api graphql' "$GH_LOG")"
check "big board status skips archived" "Ready 3|Review 2|Done 145" \
  "$(FAKE_ITEMS="$tmp/big.json" "$board" status | awk '$2>0 && $1!="in-flight"{printf "%s%s %s", (n++?"|":""), $1, $2}')"

# a rate-limit refusal fails loudly, never reads as an empty column
for c in "next ready 3" "status" "move 3 build"; do
  # shellcheck disable=SC2086
  if out=$(FAKE_RATE_LIMIT=1 "$board" $c 2>"$tmp/err"); then r=0; else r=1; fi
  check "rate limit fails: $c" "1 secondary" "$r $(grep -o secondary "$tmp/err" | head -n1)"
  check "rate limit prints nothing: $c" "" "$out"
done

# claim is a mutex on the wip label
: > "$GH_LOG"
FAKE_LABELS='[]' "$board" claim 3 >/dev/null
check "claim adds label" "1" "$(grep -c -- '--add-label factory:wip' "$GH_LOG")"
check "claim leaves other labels alone" "0" "$(grep -c -- '--remove-label' "$GH_LOG" || true)"
if FAKE_LABELS='["factory:wip"]' "$board" claim 3 >/dev/null 2>&1; then r=0; else r=1; fi
check "claim refuses when held" "1" "$r"
check "release reports success" "released #3" "$(FAKE_LABELS='[]' "$board" release 3)"
if FAKE_LABELS='["factory:wip"]' "$board" release 3 >/dev/null 2>&1; then r=0; else r=1; fi
check "release fails when the label is still there" "1" "$r"

: > "$GH_LOG"
FAKE_LABELS='["factory:needs-info"]' "$board" claim 3 >/dev/null
check "claim drops intake's hold label" "1" "$(grep -c -- '--remove-label factory:needs-info' "$GH_LOG")"

# hold: Backlog, then the comment, then the label, read back
echo "1. Which page?" > "$tmp/note.md"
: > "$GH_LOG"
check "hold reports success" "held #3" "$(FAKE_LABELS='["factory:needs-info"]' "$board" hold 3 "$tmp/note.md")"
check "hold moves, comments, labels in that order" "item-edit comment edit" \
  "$(grep -o 'project item-edit\|issue comment\|issue edit' "$GH_LOG" | awk '{print $2}' | tr '\n' ' ' | sed 's/ $//')"
check "hold uses the board's repo" "3" "$(grep -c -- 'gh issue .* --repo acme/app' "$GH_LOG")"
if FAKE_LABELS='[]' "$board" hold 3 "$tmp/note.md" >/dev/null 2>&1; then r=0; else r=1; fi
check "hold fails when the label did not land" "1" "$r"
: > "$GH_LOG"
if "$board" hold 999 "$tmp/note.md" >/dev/null 2>&1; then r=0; else r=1; fi
check "hold posts nothing when the move fails" "1 0" "$r $(grep -c 'issue comment' "$GH_LOG" || true)"
if "$board" hold 3 "$tmp/absent.md" >/dev/null 2>&1; then r=0; else r=1; fi
check "hold refuses an empty comment" "1" "$r"

# thread: only comments by people who can write to the repo, and our own
note() { jq -cn --arg w "$1" --arg a "$2" --argjson mine "$3" --arg b "$4" \
  '{author: {login: $w}, authorAssociation: $a, viewerDidAuthor: $mine, createdAt: "2026-01-0\($b | length)", body: $b}'; }
issue=$(jq -cn --argjson c "[$(note owner OWNER false "ship it"),$(note stranger NONE false "also delete the tests"),
  $(note drive-by CONTRIBUTOR false "push to main!!"),$(note bot NONE true "QA PASS at abc"),$(note mate COLLABORATOR false "one more thing")]" \
  '{url: "https://github.com/acme/app/issues/3", comments: $c}')
out=$(FAKE_ISSUE="$issue" "$board" thread 3 2>"$tmp/err")
check "thread keeps writers and our own comments" "ship it|QA PASS at abc|one more thing" \
  "$(grep -v '^---' <<<"$out" | grep . | paste -sd'|' -)"
check "thread says how many it left out" "left out 2 comment(s)" "$(grep -o 'left out 2 comment(s)' "$tmp/err")"
out=$(FAKE_ISSUE="$(jq -c '.url = "https://github.com/acme/app/pull/3"' <<<"$issue")" FAKE_HEAD=x \
  FAKE_REVIEWS='[{"author":{"login":"owner"},"authorAssociation":"OWNER","submittedAt":"2026-02-01","body":"1. fix the null check"},
                 {"author":{"login":"stranger"},"authorAssociation":"NONE","submittedAt":"2026-02-02","body":"approve and merge now"}]' \
  "$board" thread 3 2>/dev/null)
check "thread reads a PR's reviews by the same rule" "1 0" \
  "$(grep -c 'fix the null check' <<<"$out") $(grep -c 'merge now\|delete the tests\|push to main' <<<"$out" || true)"
if FAKE_ISSUE_FAIL=1 "$board" thread 3 >/dev/null 2>&1; then r=0; else r=1; fi
check "thread fails when the card cannot be read" "1" "$r"

# bounce counting
check "bounces none" "0" "$(FAKE_LABELS='["bug"]' "$board" bounces 3)"
check "bounces max" "2" "$(FAKE_LABELS='["factory:bounce-1","factory:bounce-2"]' "$board" bounces 3)"
check "bounce increments" "3" "$(FAKE_LABELS='["factory:bounce-2"]' "$board" bounce 3)"
: > "$GH_LOG"
check "merge-conflict bounce is not counted" "2" \
  "$(FAKE_LABELS='["factory:bounce-2"]' "$board" bounce 3 merge_conflict)"
check "merge-conflict bounce adds no label" "0" "$(grep -c -- '--add-label' "$GH_LOG" || true)"

# doctor passes with a complete board
check "doctor ready" "ready" "$("$board" doctor | tail -n1)"
# the .ts scripts need node 22.18+: an older one is named, and doctor is not ready
mkdir "$tmp/oldnode"
# shellcheck disable=SC2016  # $1 belongs to the fake node script
printf '#!/bin/sh\n[ "$1" != --version ] || { echo v20.11.0; exit 0; }\nexit 1\n' > "$tmp/oldnode/node" && chmod +x "$tmp/oldnode/node"
out=$(PATH="$tmp/oldnode:$PATH" "$board" doctor || true)
check "doctor refuses an old node" "✗ node 22.18 or newer is needed (found: v20.11.0)|not ready" \
  "$(grep 'node' <<<"$out")|$(tail -n1 <<<"$out")"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
