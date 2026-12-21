#!/usr/bin/env bash
# From-scratch setup for /indef (OMP extension + multi-terminal remind launcher).
# Idempotent: safe to re-run to repair symlinks or shell wiring.
# Run `./setup.sh --help` for options or `./setup.sh --check` for a read-only audit.
set -euo pipefail

SCRIPT_PATH="${BASH_SOURCE[0]}"
while [[ -L "$SCRIPT_PATH" ]]; do
  LINK_TARGET="$(readlink "$SCRIPT_PATH")"
  if [[ "$LINK_TARGET" = /* ]]; then
    SCRIPT_PATH="$LINK_TARGET"
  else
    SCRIPT_PATH="$(dirname "$SCRIPT_PATH")/$LINK_TARGET"
  fi
done
REPO_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"

CHECK_ONLY=0
DRY_RUN=0
NO_SHELL_RC=0
SKIP_VERIFY=0
FORCE=0

OMP_EXT_DIR="$HOME/.omp/agent/extensions"
OMP_EXT_LINK="$OMP_EXT_DIR/indefinite.ts"

ERRORS=0
WARNINGS=0

if [[ -t 1 ]]; then
  C_BLUE='\033[1;34m'
  C_GREEN='\033[1;32m'
  C_YELLOW='\033[1;33m'
  C_RED='\033[1;31m'
  C_RESET='\033[0m'
else
  C_BLUE='' C_GREEN='' C_YELLOW='' C_RED='' C_RESET=''
fi

log()  { printf '%b==>%b %s\n' "$C_BLUE" "$C_RESET" "$*"; }
ok()   { printf '%b[ok]%b %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { WARNINGS=$((WARNINGS + 1)); printf '%b[warn]%b %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
fail() { ERRORS=$((ERRORS + 1)); printf '%b[fail]%b %s\n' "$C_RED" "$C_RESET" "$*" >&2; }
die()  { printf '%b[error]%b %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: ./setup.sh [options]

Install the /indef OMP extension and `omp remind` launcher from scratch:
  1. Checks OMP (`omp`) and Node.js (>= 22 recommended for `remind.mjs` & tests).
  2. Symlinks `indefinite.ts` into `~/.omp/agent/extensions/indefinite.ts`.
  3. Installs the portable `omp remind` shell function into `~/.zshenv`
     (and `~/.bashrc` when bash is active/present).
  4. Runs offline syntax and unit tests to verify the checkout.

Options:
  --check        Read-only preflight audit (changes nothing; exit 0 if ready)
  --dry-run      Print planned actions without writing files
  --no-shell-rc  Do not edit ~/.zshenv or ~/.bashrc (print the snippet instead)
  --skip-verify  Skip offline test verification
  --force        Replace an existing regular file at ~/.omp/agent/extensions/indefinite.ts
  -h, --help     Show this help message
EOF
}

while (($#)); do
  case "$1" in
    --check)       CHECK_ONLY=1 ;;
    --dry-run)     DRY_RUN=1 ;;
    --no-shell-rc) NO_SHELL_RC=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --force)       FORCE=1 ;;
    -h|--help)     usage; exit 0 ;;
    *)             usage; die "unknown option: $1" ;;
  esac
  shift
done

run_cmd() {
  if (( DRY_RUN )); then
    printf '[dry-run] %s\n' "$*"
    return 0
  fi
  "$@"
}

node_strip_types_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    process.exit(maj > 22 || (maj === 22 && min >= 6) ? 0 : 1);
  ' 2>/dev/null
}

print_shell_snippet() {
  cat <<'EOF'
# >>> indef >>>
omp() {
  if [ "${1-}" = remind ]; then
    shift
    local _indef_ext
    _indef_ext="$(readlink "$HOME/.omp/agent/extensions/indefinite.ts" 2>/dev/null || true)"
    if [ -n "$_indef_ext" ]; then
      case "$_indef_ext" in /*) ;; *) _indef_ext="$HOME/.omp/agent/extensions/$_indef_ext" ;; esac
      if command -v node >/dev/null 2>&1; then
        node "$(dirname "$_indef_ext")/remind.mjs" "$@"
      else
        echo "indef: node is required for \`omp remind\` (install Node >= 22)" >&2
        return 1
      fi
    else
      echo "indef: ~/.omp/agent/extensions/indefinite.ts is not linked; run setup.sh" >&2
      return 1
    fi
  else
    command omp "$@"
  fi
}
# <<< indef <<<
EOF
}

update_shell_file() {
  local rc_file="$1"
  local start_mark="# >>> indef >>>"
  local end_mark="# <<< indef <<<"
  local has_managed=0
  local has_manual=0

  if [[ -f "$rc_file" ]]; then
    if grep -Fq "$start_mark" "$rc_file" && grep -Fq "$end_mark" "$rc_file"; then
      has_managed=1
    elif grep -Fq "remind.mjs" "$rc_file"; then
      has_manual=1
    fi
  fi

  if (( CHECK_ONLY )); then
    if (( has_managed || has_manual )); then
      printf 'OK:omp remind function configured in %s\n' "$rc_file"
    else
      printf 'WARN:omp remind function not found in %s\n' "$rc_file"
    fi
    return 0
  fi

  if (( NO_SHELL_RC )); then
    printf 'SKIP:not editing %s (--no-shell-rc)\n' "$rc_file"
    return 0
  fi

  if (( has_manual )); then
    printf 'OK:existing custom omp remind function preserved in %s\n' "$rc_file"
    return 0
  fi

  local tmp_file
  tmp_file="$(mktemp "${TMPDIR:-/tmp}/indef-rc.XXXXXX")"
  if (( has_managed )); then
    awk -v s="$start_mark" -v e="$end_mark" '
      $0 == s { skip = 1; next }
      $0 == e { skip = 0; next }
      !skip { print }
    ' "$rc_file" > "$tmp_file"
    # Trim trailing blank lines before re-appending the managed block cleanly.
    awk '
      { lines[NR] = $0 }
      END {
        last = NR
        while (last > 0 && lines[last] ~ /^[[:space:]]*$/) last--
        for (i = 1; i <= last; i++) print lines[i]
      }
    ' "$tmp_file" > "${tmp_file}.trim"
    mv "${tmp_file}.trim" "$tmp_file"
    if [[ -s "$tmp_file" ]]; then
      printf '\n' >> "$tmp_file"
    fi
    print_shell_snippet >> "$tmp_file"
  else
    if [[ -f "$rc_file" ]]; then
      cp "$rc_file" "$tmp_file"
      if [[ -s "$tmp_file" ]]; then
        # Ensure a trailing newline, then one blank separator line.
        if [[ "$(tail -c 1 "$tmp_file" | wc -l)" -eq 0 ]]; then
          printf '\n' >> "$tmp_file"
        fi
        printf '\n' >> "$tmp_file"
      fi
    fi
    print_shell_snippet >> "$tmp_file"
  fi

  if [[ -f "$rc_file" ]] && cmp -s "$rc_file" "$tmp_file"; then
    rm -f "$tmp_file"
    printf 'OK:%s already has managed omp remind block\n' "$rc_file"
    return 0
  fi

  if (( DRY_RUN )); then
    rm -f "$tmp_file"
    printf 'DRY:would install omp remind block in %s\n' "$rc_file"
    return 0
  fi

  mkdir -p "$(dirname "$rc_file")"
  mv "$tmp_file" "$rc_file"
  printf 'UPDATED:installed omp remind function in %s\n' "$rc_file"
}

emit_result() {
  local result="$1"
  local tag="${result%%:*}"
  local msg="${result#*:}"
  case "$tag" in
    OK|UPDATED) ok "$msg" ;;
    WARN|SKIP)  warn "$msg" ;;
    DRY)        printf '[dry-run] %s\n' "$msg" ;;
    FAIL)       fail "$msg" ;;
    *)          log "$result" ;;
  esac
}

# --------------------------------------------------------------- 1. Preflight
log "Step 1/4: Checking prerequisites (repo=$REPO_DIR)"

if command -v omp >/dev/null 2>&1; then
  ok "omp available ($(omp --version 2>/dev/null | head -n 1 || command -v omp))"
else
  if (( CHECK_ONLY )); then
    fail "Missing omp (install via: brew tap can1357/tap && brew install can1357/tap/omp, or https://omp.sh)"
  else
    warn "omp not found on PATH (install via: brew tap can1357/tap && brew install can1357/tap/omp, or https://omp.sh)"
  fi
fi

HAVE_NODE=0
if command -v node >/dev/null 2>&1; then
  HAVE_NODE=1
  if node_strip_types_ok; then
    ok "node available ($(node --version))"
  else
    warn "node $(node --version) found; Node >= 22.6 is recommended for running the offline test suite"
  fi
else
  if (( CHECK_ONLY )); then
    warn "node not found on PATH (required for /indef remind, omp remind, and tests; OMP loads indefinite.ts with its embedded Bun runtime)"
  else
    warn "node not found on PATH — install Node >= 22 (e.g. brew install node) for /indef remind and tests"
  fi
fi

# --------------------------------------------------------- 2. Extension symlink
log "Step 2/4: Linking OMP extension"

EXT_SRC="$REPO_DIR/indefinite.ts"
CURRENT_LINK=""
if [[ -L "$OMP_EXT_LINK" ]]; then
  CURRENT_LINK="$(readlink "$OMP_EXT_LINK" || true)"
fi

if [[ -L "$OMP_EXT_LINK" && "$CURRENT_LINK" == "$EXT_SRC" ]]; then
  ok "Extension already linked ($OMP_EXT_LINK -> $EXT_SRC)"
elif (( CHECK_ONLY )); then
  if [[ -e "$OMP_EXT_LINK" || -L "$OMP_EXT_LINK" ]]; then
    fail "Extension points elsewhere ($OMP_EXT_LINK -> ${CURRENT_LINK:-regular file}); expected $EXT_SRC"
  else
    fail "Extension symlink missing ($OMP_EXT_LINK)"
  fi
elif [[ -e "$OMP_EXT_LINK" && ! -L "$OMP_EXT_LINK" && "$FORCE" != "1" ]]; then
  die "$OMP_EXT_LINK exists as a regular file; back it up or re-run with --force"
else
  run_cmd mkdir -p "$OMP_EXT_DIR"
  run_cmd ln -sfn "$EXT_SRC" "$OMP_EXT_LINK"
  if (( ! DRY_RUN )); then
    ok "Linked extension ($OMP_EXT_LINK -> $EXT_SRC)"
  fi
fi

# -------------------------------------------------------- 3. Shell `omp remind`
log "Step 3/4: Configuring shell \`omp remind\` wrapper"

SHELL_NAME="$(basename "${SHELL:-zsh}")"
TARGETS=()
if [[ "$SHELL_NAME" == "zsh" || -f "$HOME/.zshenv" ]]; then
  TARGETS+=("$HOME/.zshenv")
fi
if [[ "$SHELL_NAME" == "bash" || -f "$HOME/.bashrc" ]]; then
  TARGETS+=("$HOME/.bashrc")
fi
if [[ "${#TARGETS[@]}" -eq 0 ]]; then
  TARGETS+=("$HOME/.zshenv")
fi

if (( NO_SHELL_RC )) && (( ! CHECK_ONLY )); then
  for rc in "${TARGETS[@]}"; do
    warn "not editing $rc (--no-shell-rc)"
  done
  printf '\nAdd this snippet to ~/.zshenv (and/or ~/.bashrc) to enable `omp remind`:\n\n'
  print_shell_snippet
  printf '\n'
else
  for rc in "${TARGETS[@]}"; do
    res="$(update_shell_file "$rc" 2>&1)"
    emit_result "$res"
  done
fi

if [[ "$SHELL_NAME" == "bash" && "$(uname -s)" == "Darwin" ]]; then
  if [[ ! -f "$HOME/.bash_profile" ]] || ! grep -Eq '(\.bashrc|remind\.mjs)' "$HOME/.bash_profile" 2>/dev/null; then
    warn "macOS bash login shells read ~/.bash_profile (not ~/.bashrc); add '[ -f ~/.bashrc ] && . ~/.bashrc' to ~/.bash_profile so \`omp remind\` loads in new windows"
  fi
fi

# ------------------------------------------------------------- 4. Verification
log "Step 4/4: Verification"

if (( CHECK_ONLY )); then
  if (( ERRORS > 0 )); then
    printf '\nPreflight check finished with %d failure(s) and %d warning(s).\n' "$ERRORS" "$WARNINGS" >&2
    exit 1
  fi
  printf '\nPreflight check passed (%d warning(s)).\n' "$WARNINGS"
  exit 0
fi

if (( SKIP_VERIFY )); then
  warn "Skipping offline verification (--skip-verify)"
elif (( DRY_RUN )); then
  printf '[dry-run] node --check %s/remind.mjs\n' "$REPO_DIR"
  printf '[dry-run] node --experimental-strip-types --test %s/indefinite.test.mjs\n' "$REPO_DIR"
elif (( HAVE_NODE )); then
  node --check "$REPO_DIR/remind.mjs"
  if node_strip_types_ok; then
    (cd "$REPO_DIR" && node --experimental-strip-types --test indefinite.test.mjs)
    ok "Offline test suite passed"
  else
    warn "Skipping indefinite.test.mjs (requires Node >= 22.6; remind.mjs syntax OK)"
  fi
else
  warn "Skipping verification (node not on PATH)"
fi

if (( DRY_RUN )); then
  printf '\nDry run complete (no files were changed).\n'
  exit 0
fi

cat <<'EOF'

Setup complete!

Next steps:
  1. Restart any running OMP sessions so OMP loads `~/.omp/agent/extensions/indefinite.ts`.
  2. Open a new shell (or run `source ~/.zshenv`) to use `omp remind` from the terminal.
  3. Inside OMP, type `/indef status` or `/indef` to arm indefinite mode.
EOF
