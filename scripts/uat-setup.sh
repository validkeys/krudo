#!/usr/bin/env bash
# =============================================================================
# uat-krudo setup — prepares a project for a UAT run of the blind agent.
#
# Run it BEFORE opening `opencode run`, because opencode loads MCP servers
# only when a session starts.
#
# Usage (from anywhere inside the krudo repository):
#   eval "$(bash "$KRUDO_ROOT/scripts/uat-setup.sh" new-project)"
#   eval "$(bash "$KRUDO_ROOT/scripts/uat-setup.sh" existing-project)"
#
# new-project: builds a bare project with krudo installed from this checkout,
#   runs `krudo setup init` in it, checks that init wrote what it should, and takes
#   the git baseline. Exports WORK and TARGET_DIR.
# existing-project: uses examples/cart as committed and changes nothing there.
#   Exports TARGET_DIR.
# Both export KRUDO_ROOT and GIT_BASELINE.
#
# Set UAT_SKIP_INIT=1 on the new-project path to leave the project bare, so a
# run can test whether the agent finds `krudo setup init` itself.
#
# Everything the script has to say goes to stderr; stdout holds only the
# export lines. Exit code: 0 when the project is ready, 1 when a step failed.
# =============================================================================

set -euo pipefail

UAT_PATH="${1:-new-project}"
KRUDO_ROOT="$(git -C "$(pwd)" rev-parse --show-toplevel)"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

case "$UAT_PATH" in
  new-project|existing-project) ;;
  *) fail "unknown path \"$UAT_PATH\": expected new-project or existing-project" ;;
esac

if [[ "$UAT_PATH" == "existing-project" ]]; then
  TARGET_DIR="$KRUDO_ROOT/examples/cart"
else
  WORK="/tmp/uat-$(date +%s)"
  mkdir -p "$WORK"
  PROJECT_DIR="$WORK/project"
  mkdir -p "$PROJECT_DIR"

  cat > "$PROJECT_DIR/package.json" << 'EOF'
{
  "name": "krudo-uat",
  "version": "0.0.0",
  "private": true,
  "type": "module"
}
EOF

  # krudo is not on npm yet, so pack each package and install the tarballs the
  # way npm would. Keep PACKS until cleanup: package.json points at them.
  PACKS="$WORK/packs"
  mkdir -p "$PACKS"
  for package in core agents ai mcp cli; do
    pnpm --dir "$KRUDO_ROOT/packages/$package" pack --pack-destination "$PACKS" > /dev/null
  done
  npm install --prefix "$PROJECT_DIR" --no-audit --no-fund "$PACKS"/*.tgz > /dev/null
  test -x "$PROJECT_DIR/node_modules/.bin/krudo" || fail "krudo did not install into the scratch project"

  # node_modules is not part of the project, and a brief is never committed.
  printf 'node_modules/\nkrudo/briefs/\n' > "$PROJECT_DIR/.gitignore"
  TARGET_DIR="$PROJECT_DIR"

  if [[ "${UAT_SKIP_INIT:-}" != "1" ]]; then
    # Run from inside the scratch project and name its root: started anywhere
    # else, krudo setup init walks up and writes into the krudo repository itself.
    REPO_STATUS_BEFORE="$(git -C "$KRUDO_ROOT" status --porcelain)"
    (cd "$PROJECT_DIR" && ./node_modules/.bin/krudo setup init --root "$PROJECT_DIR" --agent opencode) 1>&2 \
      || fail "krudo setup init failed"
    [[ "$(git -C "$KRUDO_ROOT" status --porcelain)" == "$REPO_STATUS_BEFORE" ]] \
      || fail "krudo setup init changed the krudo repository; restore it with git before continuing"
    for expected in opencode.json AGENTS.md .agents/skills/krudo-brief/SKILL.md .agents/skills/krudo-done/SKILL.md; do
      test -e "$PROJECT_DIR/$expected" || fail "krudo setup init did not write $expected"
    done
  fi

  # The baseline includes what init wrote, so a diff shows only the agent's work.
  git -C "$PROJECT_DIR" init -q
  git -C "$PROJECT_DIR" add -A
  git -C "$PROJECT_DIR" commit -q -m "init"
fi

GIT_BASELINE="$(git -C "$TARGET_DIR" rev-parse HEAD)"

printf 'export KRUDO_ROOT=%q\n' "$KRUDO_ROOT"
printf 'export TARGET_DIR=%q\n' "$TARGET_DIR"
printf 'export GIT_BASELINE=%q\n' "$GIT_BASELINE"
[[ -n "${WORK:-}" ]] && printf 'export WORK=%q\n' "$WORK"

echo "uat-krudo setup: $TARGET_DIR is ready (baseline ${GIT_BASELINE:0:7})" >&2
