#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Installs Hush, the self-hosted secrets vault.
#
#   curl -fsSL https://raw.githubusercontent.com/wave3k/hush/main/install.sh | sh
#
# What it does, and nothing else:
#   1. finds your platform (Linux or macOS, x64 or arm64);
#   2. downloads the binary and SHA256SUMS from the GitHub release;
#   3. checks the binary against SHA256SUMS and stops if they differ;
#   4. puts it in /usr/local/bin if you can write there (root), else ~/.local/bin.
#
# It never uses sudo and never edits your shell files.
#
# Options, as environment variables:
#   HUSH_VERSION      version to install, e.g. 0.2.1 (default: the latest release)
#   HUSH_INSTALL_DIR  where to put the binary
#
# The checksum proves the download matches the release page. To check that the
# repository's own workflow built it, run, with the GitHub CLI:
#   gh attestation verify <file> --repo wave3k/hush
#
# HUSH_BASE_URL replaces the release address (tests use it). Do not set it
# unless you know why.

set -eu

REPO="wave3k/hush"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'hush install: %s\n' "$*" >&2
  exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

# ---------------------------------------------------------------- platform

os=$(uname -s)
arch=$(uname -m)

case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*)
    fail "this script is for Linux and macOS. On Windows, run in PowerShell: irm https://raw.githubusercontent.com/$REPO/main/install.ps1 | iex"
    ;;
  *) fail "unsupported system: $os" ;;
esac

case "$arch" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "unsupported architecture: $arch" ;;
esac

# An Intel shell running under Rosetta on an Apple Silicon Mac: take the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && have sysctl; then
  if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
fi

# The Linux binaries are built for glibc. Alpine and other musl systems cannot run them.
if [ "$os" = linux ]; then
  if (ldd --version 2>&1 || true) | grep -qi musl; then
    fail "this system uses musl (Alpine): the Linux binaries need glibc"
  fi
fi

asset="hush-$os-$arch"

# ---------------------------------------------------------------- where from

version="${HUSH_VERSION:-}"
version="${version#v}"

if [ -n "${HUSH_BASE_URL:-}" ]; then
  base="$HUSH_BASE_URL"
elif [ -n "$version" ]; then
  base="https://github.com/$REPO/releases/download/v$version"
else
  base="https://github.com/$REPO/releases/latest/download"
fi

# ---------------------------------------------------------------- where to

if [ -n "${HUSH_INSTALL_DIR:-}" ]; then
  dir="$HUSH_INSTALL_DIR"
elif [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
  dir=/usr/local/bin
else
  [ -n "${HOME:-}" ] || fail "HOME is not set: use HUSH_INSTALL_DIR"
  dir="$HOME/.local/bin"
fi

# ---------------------------------------------------------------- download

if have curl; then
  fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
elif have wget; then
  fetch() { wget -q -O "$2" "$1"; }
else
  fail "curl or wget is needed"
fi

if have sha256sum; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
elif have shasum; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
elif have openssl; then
  sha256() { openssl dgst -sha256 "$1" | sed 's/^.*= //'; }
else
  fail "sha256sum, shasum or openssl is needed to check the download"
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/hush-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM HUP

say "Installing Hush ($asset${version:+, $version}) to $dir"

fetch "$base/$asset" "$tmp/$asset" || fail "could not download $base/$asset (no release for this platform yet?)"
fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "could not download $base/SHA256SUMS"

# ---------------------------------------------------------------- check

expected=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || fail "$asset is not listed in SHA256SUMS"

actual=$(sha256 "$tmp/$asset")
if [ "$actual" != "$expected" ]; then
  fail "checksum mismatch for $asset (expected $expected, got $actual): nothing was installed"
fi
say "Checksum OK ($actual)"

# ---------------------------------------------------------------- install

mkdir -p "$dir" || fail "cannot create $dir"
[ -w "$dir" ] || fail "cannot write to $dir: use HUSH_INSTALL_DIR, or run as root for /usr/local/bin"

# Written next to the destination, then renamed: a running or half-copied hush is never replaced in place.
chmod 0755 "$tmp/$asset"
cp "$tmp/$asset" "$dir/.hush.new.$$"
mv -f "$dir/.hush.new.$$" "$dir/hush"

installed=$("$dir/hush" --version 2>/dev/null) || fail "installed, but $dir/hush does not run on this system"
say "Installed hush $installed at $dir/hush"

case ":${PATH:-}:" in
  *":$dir:"*) ;;
  *)
    say ""
    say "$dir is not in your PATH. Add this to your shell profile:"
    say "  export PATH=\"$dir:\$PATH\""
    ;;
esac

say ""
say "Next: run 'hush' to open the terminal interface and create your vault."
