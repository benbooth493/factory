#!/usr/bin/env bash
# Tests for scripts/worktree.sh: real git repos, fake gh. Run: bash tests/test_worktree.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
wt="$here/../scripts/worktree.sh"
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
unset CLAUDE_PROJECT_DIR FACTORY_CONFIG

git init -q -b main "$tmp/seed"
git -C "$tmp/seed" commit -q --allow-empty -m base
git clone -q --bare "$tmp/seed" "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/repo"
cd "$tmp/repo"
mkdir -p .claude && echo '{"repo":"acme/app"}' > .claude/factory.json
base=$(git rev-parse origin/main)

# fake gh for prune: every PR is MERGED and holds the commits in $tmp/pr-commits
mkdir "$tmp/bin"
printf '#!/bin/sh\necho MERGED\ncat "%s/pr-commits"\n' "$tmp" > "$tmp/bin/gh" && chmod +x "$tmp/bin/gh"
export FACTORY_GH="$tmp/bin/gh"

pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "ok   $1"
  else fail=$((fail + 1)); echo "FAIL $1"; echo "     expected: $2"; echo "     actual:   $3"; fi
}
on() { git -C "$1" symbolic-ref --quiet --short HEAD || echo detached; }

p=$(FACTORY_TITLE="Fix the login page!" "$wt" open 7)
check "open puts the worktree under .claude/worktrees" "$tmp/repo/.claude/worktrees/issue-7" "$p"
check "open names the branch after the card" "factory/7-fix-the-login-page" "$(on "$p")"
check "a new branch starts at the base" "$base" "$(git -C "$p" rev-parse HEAD)"

git -C "$p" commit -q --allow-empty -m work
git -C "$p" push -q -u origin factory/7-fix-the-login-page
tip=$(git -C "$p" rev-parse HEAD)

# A lane that checked out a bare commit leaves the worktree detached. The next
# lane commits there, and cleanup never removes a detached worktree.
git -C "$p" checkout -q "$tip"
check "a lane can leave it detached" "detached" "$(on "$p")"
check "open returns the same path" "$p" "$("$wt" open 7)"
check "open puts it back on the card's branch" "factory/7-fix-the-login-page" "$(on "$p")"

# First life ends: the PR merges, GitHub deletes the branch, prune sweeps.
echo "$tip" > "$tmp/pr-commits"
git -C "$tmp/origin.git" update-ref -d refs/heads/factory/7-fix-the-login-page
"$wt" prune >/dev/null
check "prune removes the worktree of a merged PR" "gone" "$([ -d "$p" ] && echo there || echo gone)"
check "prune logs the tip first" "1" "$(grep -c "$tip" .claude/factory/cleanup.log)"

# The card is reopened. Its branch name comes back, and so does the old PR
# when gh looks the name up. The new work must start at the base, and must
# survive a sweep.
p=$(FACTORY_TITLE="Fix the login page!" "$wt" open 7)
check "a reopened card starts at the base, not the merged branch" "$base" "$(git -C "$p" rev-parse HEAD)"
"$wt" prune >/dev/null
check "prune leaves a reopened card's fresh worktree" "there" "$([ -d "$p" ] && echo there || echo gone)"
git -C "$p" commit -q --allow-empty -m "second life"
"$wt" prune >/dev/null
check "prune leaves a reopened card's new commits" "there" "$([ -d "$p" ] && echo there || echo gone)"

# A branch that still exists on the remote is reused, so a bounced card keeps its PR.
git -C "$tmp/seed" checkout -q -b factory/9-keep && git -C "$tmp/seed" commit -q --allow-empty -m theirs
git -C "$tmp/seed" push -q "$tmp/origin.git" factory/9-keep
p9=$("$wt" open 9)
check "open reuses the card's remote branch" "factory/9-keep $(git -C "$tmp/seed" rev-parse HEAD)" \
  "$(on "$p9") $(git -C "$p9" rev-parse HEAD)"

"$wt" close 9
check "close removes the worktree, keeps the branch" "gone factory/9-keep" \
  "$([ -d "$p9" ] && echo there || echo gone) $(git branch --list factory/9-keep --format='%(refname:short)')"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
