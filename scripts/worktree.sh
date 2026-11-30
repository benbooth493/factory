#!/usr/bin/env bash
# worktree.sh — one git worktree per card, always under .claude/worktrees/.
#
# Usage:
#   worktree.sh path <issue>      print the worktree path for a card
#   worktree.sh open <issue>      create (or reuse) branch factory/<issue> + worktree
#   worktree.sh close <issue>     remove the worktree (branch kept)
#   worktree.sh prune             remove worktrees whose PR is merged or closed
#                                 (hooks/cleanup_worktrees.py does it)
#
# Branch names are factory/<issue>-<slug> when created with a title via
# FACTORY_TITLE, otherwise factory/<issue>. An existing remote branch for the
# issue is reused so a bounced card continues on the same PR.

set -euo pipefail

die() { echo "worktree: $*" >&2; exit 1; }

root=$(git rev-parse --show-toplevel)
config="${FACTORY_CONFIG:-$root/.claude/factory.json}"
base=$(jq -r '.base_branch // "main"' "$config" 2>/dev/null || echo main)
wt_root="$root/.claude/worktrees"

slug() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' \
    | sed -e 's/^-//' -e 's/-$//' | cut -c1-40 | sed -e 's/-$//'
}

wt_path() { echo "$wt_root/issue-$1"; }

existing_branch() {
  # Remote or local branch already made for this issue, if any.
  git -C "$root" for-each-ref --format='%(refname:short)' \
    "refs/heads/factory/$1" "refs/heads/factory/$1-*" \
    "refs/remotes/origin/factory/$1" "refs/remotes/origin/factory/$1-*" \
    | sed 's#^origin/##' | head -n1
}

cmd_open() {
  local issue="$1" path branch
  path=$(wt_path "$issue")
  if [ -d "$path" ]; then
    # A lane may have left it on a bare commit. Work goes on the card's branch,
    # and cleanup never removes a detached worktree.
    if ! git -C "$path" symbolic-ref --quiet HEAD >/dev/null; then
      branch=$(existing_branch "$issue")
      [ -z "$branch" ] || git -C "$path" checkout --quiet "$branch" >&2 \
        || echo "worktree: could not put $path back on $branch" >&2
    fi
    git -C "$path" pull --quiet --ff-only 2>/dev/null || true
    echo "$path"; return
  fi
  mkdir -p "$wt_root"
  git -C "$root" fetch --quiet origin "$base" || true
  # --prune: a branch deleted by its merge must not be reused when the card is reopened.
  git -C "$root" fetch --quiet --prune origin "refs/heads/factory/*:refs/remotes/origin/factory/*" 2>/dev/null || true
  branch=$(existing_branch "$issue")
  if [ -n "$branch" ]; then
    if git -C "$root" show-ref --quiet "refs/heads/$branch"; then
      git -C "$root" worktree add --quiet "$path" "$branch" >&2
    else
      git -C "$root" worktree add --quiet -b "$branch" "$path" "origin/$branch" >&2
    fi
  else
    if [ -n "${FACTORY_TITLE:-}" ]; then
      branch="factory/$issue-$(slug "$FACTORY_TITLE")"
    else
      branch="factory/$issue"
    fi
    git -C "$root" worktree add --quiet -b "$branch" "$path" "origin/$base" >&2
  fi
  echo "$path"
}

cmd_close() {
  local path
  path=$(wt_path "$1")
  [ -d "$path" ] || return 0
  git -C "$root" worktree remove --force "$path"
}

cmd_prune() {
  # One cleaner, one set of rules: the hook checks the PR really is this
  # worktree's, keeps uncommitted work and logs each branch tip first.
  echo '{}' | python3 "$(dirname "$0")/../hooks/cleanup_worktrees.py"
}

[ $# -ge 1 ] || die "usage: worktree.sh path|open|close <issue> | prune"
case "$1" in
  path) [ $# -eq 2 ] || die "usage: path <issue>"; wt_path "$2" ;;
  open) [ $# -eq 2 ] || die "usage: open <issue>"; cmd_open "$2" ;;
  close) [ $# -eq 2 ] || die "usage: close <issue>"; cmd_close "$2" ;;
  prune) cmd_prune ;;
  *) die "unknown command: $1" ;;
esac
