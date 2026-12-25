#!/usr/bin/env bash
# Mendit installer for macOS and Linux
# Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
#
#   From GitHub:      curl -fsSL https://raw.githubusercontent.com/sabari712/mendit-cli/main/install.sh | bash
#   From a clone:     bash install.sh
#
# Options (environment variables):
#   MENDIT_VERSION=v1.0.0   install a specific release
#   MENDIT_REPO=owner/repo  install from a fork
set -euo pipefail

REPO="${MENDIT_REPO:-sabari712/mendit-cli}"
MIN_NODE="22.12.0"
SCRIPT="${BASH_SOURCE[0]:-}" # empty when piped into bash

step() { printf '\033[32m==>\033[0m %s\n' "$1"; }
fail() { printf '\033[31merror:\033[0m %s\n' "$1" >&2; exit 1; }

npm_global() {
  if npm install -g "$1" --no-fund --no-audit; then return 0; fi
  echo "Global install failed (often a permissions issue). Retrying into ~/.local ..."
  npm install -g --prefix "$HOME/.local" "$1" --no-fund --no-audit || fail "npm install failed (see above)."
  case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Add this to your shell profile:  export PATH=\"\$HOME/.local/bin:\$PATH\"" ;; esac
  export PATH="$HOME/.local/bin:$PATH"
}

install_from_source() {
  step "Building Mendit from $1"
  local tgz
  tgz="$(cd "$1" && npm ci --no-fund --no-audit >&2 && npm run build >&2 && npm pack --silent --ignore-scripts | tail -n1)" || fail "the build failed (see above)."
  step "Installing"
  npm_global "$1/$tgz"
  rm -f "$1/$tgz"
}

# Everything runs from here, so a download that stops halfway runs nothing.
main() {
  step "Checking Node.js"
  if ! command -v node >/dev/null 2>&1; then
    command -v brew >/dev/null 2>&1 ||
      fail "Node.js $MIN_NODE or newer is required. Install it from https://nodejs.org (or with nvm: https://github.com/nvm-sh/nvm) and run this again."
    echo "Node.js not found. Installing with Homebrew..."
    brew install node
  fi
  local version
  version="$(node -p process.versions.node)"
  node -e 'const [a, b] = process.versions.node.split(".").map(Number), [x, y] = process.argv[1].split(".").map(Number); process.exit(a > x || (a === x && b >= y) ? 0 : 1)' "$MIN_NODE" ||
    fail "Node.js $version found; Mendit needs $MIN_NODE or newer. Update from https://nodejs.org"
  echo "Node.js $version"

  local here=""
  if [ -n "$SCRIPT" ]; then here="$(cd "$(dirname "$SCRIPT")" && pwd)"; fi
  if [ -n "$here" ] && grep -qs '"name": "mendit-cli"' "$here/package.json"; then
    install_from_source "$here" # running from a clone of the repository
  else
    local tag="${MENDIT_VERSION:-}"
    if [ -z "$tag" ]; then
      step "Finding the latest release"
      tag="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n1 || true)"
    fi
    if [ -n "$tag" ]; then
      step "Installing Mendit $tag"
      npm_global "https://github.com/$REPO/releases/download/$tag/mendit-cli-${tag#v}.tgz"
    else
      # No release yet, so build the current source. ("npm install -g github:..." can't: npm leaves out the build tools.)
      step "No release found; downloading the source of $REPO"
      SOURCE_DIR="$(mktemp -d)"
      trap 'rm -rf "$SOURCE_DIR"' EXIT
      curl -fsSL "https://github.com/$REPO/archive/HEAD.tar.gz" | tar -xz -C "$SOURCE_DIR" --strip-components=1 || fail "couldn't download $REPO from GitHub."
      install_from_source "$SOURCE_DIR"
    fi
  fi

  step "Verifying"
  command -v mendit >/dev/null 2>&1 || fail "Mendit was installed, but its folder is not on your PATH. Add $(npm prefix -g)/bin to PATH, then run: mendit --version"
  mendit --version

  printf '\n\033[32mMendit is installed.\033[0m Next steps:\n'
  echo "  cd your-project"
  echo "  mendit            # first run connects a model (API key or local Ollama)"
  echo "  mendit doctor     # check your setup any time"
}

main "$@"
