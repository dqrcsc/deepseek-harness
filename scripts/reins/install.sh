#!/usr/bin/env bash
# Zero-admin one-line installer for Reins (macOS arm64 / x64).
# Usage: curl -fsSL https://github.com/dqrcsc/deepseek-harness/releases/latest/download/install.sh | bash

set -euo pipefail

REINS_REPO="${REINS_REPO:-dqrcsc/deepseek-harness}"
REINS_HOME="${REINS_HOME:-$HOME/.reins}"
REINS_GITHUB_MIRROR="${REINS_GITHUB_MIRROR:-}"
REINS_DEFAULT_FALLBACK_MIRROR=""
REINS_FALLBACK_MIRROR="${REINS_FALLBACK_MIRROR:-$REINS_DEFAULT_FALLBACK_MIRROR}"
REINS_VERSION="${REINS_VERSION:-}"

log_info() {
  printf '\033[1;36m==>\033[0m %s\n' "$*"
}

log_warn() {
  printf '\033[1;33mwarn:\033[0m %s\n' "$*" >&2
}

log_error() {
  printf '\033[1;31merror:\033[0m %s\n' "$*" >&2
}

is_fallback_disabled() {
  local lower
  lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [ "$lower" = "off" ] || [ "$lower" = "none" ]
}

build_asset_url() {
  local asset_path="${1#/}"
  local canonical="https://github.com/${REINS_REPO}/${asset_path}"
  if [ -n "$REINS_GITHUB_MIRROR" ]; then
    local mirror_trimmed="${REINS_GITHUB_MIRROR%/}"
    case "$mirror_trimmed" in
      *"{url}"*) printf '%s' "${mirror_trimmed//\{url\}/$canonical}" ;;
      *"{path}"*) printf '%s' "${mirror_trimmed//\{path\}/$asset_path}" ;;
      *"/${REINS_REPO}") printf '%s/%s' "$mirror_trimmed" "$asset_path" ;;
      *) printf '%s/%s' "$mirror_trimmed" "$canonical" ;;
    esac
  else
    printf '%s' "$canonical"
  fi
}

build_fallback_asset_url() {
  local asset_path="${1#/}"
  local canonical="https://github.com/${REINS_REPO}/${asset_path}"
  local fallback_trimmed="${REINS_FALLBACK_MIRROR%/}"
  case "$fallback_trimmed" in
    *"{url}"*) printf '%s' "${fallback_trimmed//\{url\}/$canonical}" ;;
    *"{path}"*) printf '%s' "${fallback_trimmed//\{path\}/$asset_path}" ;;
    *) printf '%s/%s' "$fallback_trimmed" "$asset_path" ;;
  esac
}

has_fallback_mirror() {
  if [ -z "$REINS_FALLBACK_MIRROR" ] || is_fallback_disabled "$REINS_FALLBACK_MIRROR"; then
    return 1
  fi
  local probe_primary probe_fallback
  probe_primary="$(build_asset_url "releases/latest/download/latest.json")"
  probe_fallback="$(build_fallback_asset_url "releases/latest/download/latest.json")"
  [ "$probe_primary" != "$probe_fallback" ]
}

compute_sha256() {
  local target_file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target_file" | awk '{print tolower($1)}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target_file" | awk '{print tolower($1)}'
  else
    log_error "Neither shasum nor sha256sum is available to verify archive integrity."
    exit 1
  fi
}

resolve_target() {
  if [ -n "${REINS_TARGET:-}" ]; then
    printf '%s' "$REINS_TARGET"
    return
  fi
  local os_name
  os_name="$(uname -s)"
  if [ "$os_name" != "Darwin" ]; then
    log_error "install.sh supports macOS (Darwin); detected ${os_name}. On Windows use install.ps1."
    exit 1
  fi
  local arch_raw
  arch_raw="$(uname -m)"
  if [ "$arch_raw" = "arm64" ] || [ "$arch_raw" = "aarch64" ]; then
    printf 'darwin-arm64'
    return
  fi
  if [ "$arch_raw" = "x86_64" ]; then
    if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || printf '0')" = "1" ]; then
      printf 'darwin-arm64'
    else
      printf 'darwin-x64'
    fi
    return
  fi
  log_error "Unsupported CPU architecture: ${arch_raw}"
  exit 1
}

normalize_version_tag() {
  local raw="$1"
  raw="${raw#reins-}"
  raw="${raw#REINS-}"
  raw="${raw#v}"
  raw="${raw#V}"
  printf 'v%s' "$raw"
}

TARGET="$(resolve_target)"

if [ -n "$REINS_VERSION" ]; then
  NORM_VER="$(normalize_version_tag "$REINS_VERSION")"
  MANIFEST_PATH="releases/download/reins-${NORM_VER}/latest.json"
else
  MANIFEST_PATH="releases/latest/download/latest.json"
fi

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/reins-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_WORK"
}
trap cleanup EXIT

ACTIVE_SOURCE="first"
MANIFEST_FILE="$TMP_WORK/latest.json"

log_info "正在获取发布清单 (${REINS_REPO}, target=${TARGET})..."
if has_fallback_mirror; then
  if [ -n "$REINS_GITHUB_MIRROR" ]; then
    FIRST_MANIFEST_URL="$(build_asset_url "$MANIFEST_PATH")"
    SECOND_MANIFEST_URL="$(build_fallback_asset_url "$MANIFEST_PATH")"
    FIRST_KIND="github_mirror"
    SECOND_KIND="cvm"
    SECOND_MANIFEST_LABEL="备选源 (${REINS_FALLBACK_MIRROR})"
  else
    FIRST_MANIFEST_URL="$(build_fallback_asset_url "$MANIFEST_PATH")"
    SECOND_MANIFEST_URL="$(build_asset_url "$MANIFEST_PATH")"
    FIRST_KIND="cvm"
    SECOND_KIND="github"
    SECOND_MANIFEST_LABEL="备选源 (GitHub)"
  fi
  if ! curl -fsSL --retry 1 --connect-timeout 8 --max-time 15 "$FIRST_MANIFEST_URL" -o "$MANIFEST_FILE"; then
    log_warn "主源获取发布清单失败，正在自动切换至${SECOND_MANIFEST_LABEL}..."
    ACTIVE_SOURCE="second"
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 30 "$SECOND_MANIFEST_URL" -o "$MANIFEST_FILE"
  fi
else
  MANIFEST_PRIMARY_URL="$(build_asset_url "$MANIFEST_PATH")"
  curl -fsSL --retry 3 --connect-timeout 15 "$MANIFEST_PRIMARY_URL" -o "$MANIFEST_FILE"
fi

COMPACT_JSON="$(tr -d '\r\n\t ' < "$MANIFEST_FILE")"
EDITION_VERSION="$(printf '%s' "$COMPACT_JSON" | sed -n 's/.*"editionVersion":"\([^"]*\)".*/\1/p')"
RELEASE_TAG="$(printf '%s' "$COMPACT_JSON" | sed -n 's/.*"tag":"\([^"]*\)".*/\1/p')"
TARGET_OBJECT="$(printf '%s' "$COMPACT_JSON" | sed -n "s/.*\"${TARGET}\":{\([^}]*\)}.*/\1/p")"
ASSET_FILE="$(printf '%s' "$TARGET_OBJECT" | sed -n 's/.*"file":"\([^"]*\)".*/\1/p')"
EXPECTED_SHA256="$(printf '%s' "$TARGET_OBJECT" | sed -n 's/.*"sha256":"\([^"]*\)".*/\1/p' | tr '[:upper:]' '[:lower:]')"

if [ -z "$EDITION_VERSION" ] || [ -z "$RELEASE_TAG" ] || [ -z "$ASSET_FILE" ] || [ -z "$EXPECTED_SHA256" ]; then
  log_error "无法在 latest.json 中找到适配 ${TARGET} 的发行包记录。"
  exit 1
fi

ARCHIVE_REL_PATH="releases/download/${RELEASE_TAG}/${ASSET_FILE}"
ARCHIVE_PATH="$TMP_WORK/$ASSET_FILE"

download_and_verify_archive() {
  local url="$1"
  local retry_count="$2"
  local connect_timeout="$3"
  rm -f "$ARCHIVE_PATH"
  if ! curl -fL --retry "$retry_count" --connect-timeout "$connect_timeout" --speed-limit 1024 --speed-time 60 "$url" -o "$ARCHIVE_PATH"; then
    rm -f "$ARCHIVE_PATH"
    return 1
  fi
  local actual_sha256
  actual_sha256="$(compute_sha256 "$ARCHIVE_PATH")"
  if [ "$actual_sha256" != "$EXPECTED_SHA256" ]; then
    log_warn "SHA-256 校验失败 (${url}): 期望 ${EXPECTED_SHA256}，实际 ${actual_sha256}"
    rm -f "$ARCHIVE_PATH"
    return 1
  fi
  return 0
}

log_info "正在下载 执辔 Reins ${EDITION_VERSION} (${ASSET_FILE}) 并校验 SHA-256..."
if has_fallback_mirror; then
  if [ "$FIRST_KIND" = "cvm" ]; then
    DEFAULT_FIRST_URL="$(build_fallback_asset_url "$ARCHIVE_REL_PATH")"
    DEFAULT_FIRST_LABEL="主源 (${REINS_FALLBACK_MIRROR})"
    DEFAULT_SECOND_URL="$(build_asset_url "$ARCHIVE_REL_PATH")"
    DEFAULT_SECOND_LABEL="备选源 (GitHub)"
  else
    DEFAULT_FIRST_URL="$(build_asset_url "$ARCHIVE_REL_PATH")"
    DEFAULT_FIRST_LABEL="主源"
    DEFAULT_SECOND_URL="$(build_fallback_asset_url "$ARCHIVE_REL_PATH")"
    DEFAULT_SECOND_LABEL="备选源 (${REINS_FALLBACK_MIRROR})"
  fi
  if [ "$ACTIVE_SOURCE" = "second" ]; then
    FIRST_URL="$DEFAULT_SECOND_URL"
    SECOND_URL="$DEFAULT_FIRST_URL"
    SECOND_LABEL="$DEFAULT_FIRST_LABEL"
  else
    FIRST_URL="$DEFAULT_FIRST_URL"
    SECOND_URL="$DEFAULT_SECOND_URL"
    SECOND_LABEL="$DEFAULT_SECOND_LABEL"
  fi
  if ! download_and_verify_archive "$FIRST_URL" 1 15; then
    log_warn "下载或校验失败，正在自动切换至${SECOND_LABEL}..."
    if ! download_and_verify_archive "$SECOND_URL" 2 20; then
      log_error "所有更新源均无法下载并通过 SHA-256 校验 (${ASSET_FILE})。"
      exit 1
    fi
  fi
else
  PRIMARY_ARCHIVE_URL="$(build_asset_url "$ARCHIVE_REL_PATH")"
  if ! download_and_verify_archive "$PRIMARY_ARCHIVE_URL" 3 20; then
    log_error "下载或 SHA-256 校验失败: ${PRIMARY_ARCHIVE_URL}"
    exit 1
  fi
fi

mkdir -p "$REINS_HOME/releases"
EXTRACT_DIR="$TMP_WORK/extracted"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

PAYLOAD_DIR="$EXTRACT_DIR"
if [ ! -f "$PAYLOAD_DIR/release.json" ]; then
  FIRST_SUBDIR="$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -n "$FIRST_SUBDIR" ] && [ -f "$FIRST_SUBDIR/release.json" ]; then
    PAYLOAD_DIR="$FIRST_SUBDIR"
  fi
fi

if command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$PAYLOAD_DIR" 2>/dev/null || true
fi
chmod 755 "$PAYLOAD_DIR/node/bin/node"

if [ -f "$REINS_HOME/current" ]; then
  PREV_VER="$(tr -d '\r\n ' < "$REINS_HOME/current")"
  PREV_NODE="$REINS_HOME/releases/$PREV_VER/node/bin/node"
  PREV_CLI="$REINS_HOME/releases/$PREV_VER/supervisor/cli.mjs"
  if [ "$PREV_VER" = "$EDITION_VERSION" ] && [ -x "$PREV_NODE" ] && [ -f "$PREV_CLI" ]; then
    "$PREV_NODE" "$PREV_CLI" --root "$REINS_HOME" stop >/dev/null 2>&1 || true
  fi
fi

SLOT_DIR="$REINS_HOME/releases/$EDITION_VERSION"
rm -rf "$SLOT_DIR"
mv "$PAYLOAD_DIR" "$SLOT_DIR"
printf '%s\n' "$EDITION_VERSION" > "$REINS_HOME/current"

log_info "正在初始化命令入口与后台常驻服务..."
"$SLOT_DIR/node/bin/node" "$SLOT_DIR/supervisor/cli.mjs" --invoked-as reins --root "$REINS_HOME" internal-postinstall
