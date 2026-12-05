#!/usr/bin/env bash
# Local relay script: watches an on-demand Reins GitHub Actions release workflow
# (optional --watch), downloads the published GitHub Release on this machine
# (reusing local network/proxy), and uploads + atomically activates it on the CVM mirror.
#
# Usage:
#   bash scripts/reins/sync-mirror.sh [v1.0.10|reins-v1.0.10]
#   bash scripts/reins/sync-mirror.sh --watch v1.0.11 --notify
#   pnpm run reins:sync-mirror -- --watch v1.0.11 --notify

set -euo pipefail

REINS_GITHUB_REPO="${REINS_GITHUB_REPO:-dqrcsc/deepseek-harness}"
REINS_MIRROR_SSH_TARGET="${REINS_MIRROR_SSH_TARGET:-tencent-oms}"
REINS_MIRROR_REMOTE_DIR="${REINS_MIRROR_REMOTE_DIR:-/var/www/reins}"
REINS_MIRROR_KEEP_RELEASES="${REINS_MIRROR_KEEP_RELEASES:-3}"
REINS_MIRROR_CACHE_DIR="${REINS_MIRROR_CACHE_DIR:-${TMPDIR:-/tmp}/reins-mirror-relay}"
REINS_WORKFLOW_FILE="${REINS_WORKFLOW_FILE:-reins-release.yml}"

WATCH_MODE=0
WATCH_INTERVAL_SEC=20
WATCH_TIMEOUT_MIN=60
AUTO_MODE=0
NOTIFY_MODE=0
FORCE_MODE=0
KEEP_CACHE=0
VERSION_ARG=""

usage() {
  cat <<'EOF'
Usage: sync-mirror.sh [options] [version|tag]

Options:
  --watch                Watch the GitHub Actions release workflow until publish succeeds, then relay and exit
  --interval <seconds>   Poll interval for --watch mode (default: 20)
  --watch-timeout <min>  Maximum minutes to wait in --watch mode (default: 60)
  --auto                 Compare GitHub latest release against CVM active release; skip if up to date
  --notify               Send a macOS notification when syncing completes or fails
  --force                Sync even if the target tag is already active on the CVM mirror
  --keep-cache           Keep local downloaded files after successful sync
  -h, --help             Show this help message

Environment overrides:
  REINS_GITHUB_REPO           GitHub repository slug (default: dqrcsc/deepseek-harness)
  REINS_MIRROR_SSH_TARGET     SSH host alias or user@host (default: tencent-oms)
  REINS_MIRROR_REMOTE_DIR     Mirror root on CVM (default: /var/www/reins)
  REINS_MIRROR_KEEP_RELEASES  Number of release directories retained on CVM (default: 3)
  REINS_MIRROR_CACHE_DIR      Local staging cache dir (default: $TMPDIR/reins-mirror-relay)
  GITHUB_TOKEN / GH_TOKEN     Optional GitHub API token (auto-falls back to `gh auth token` if logged in)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --watch) WATCH_MODE=1 ;;
    --interval)
      shift
      if [ "$#" -eq 0 ]; then
        echo "error: --interval requires a positive integer value" >&2
        exit 2
      fi
      WATCH_INTERVAL_SEC="$1"
      ;;
    --watch-timeout)
      shift
      if [ "$#" -eq 0 ]; then
        echo "error: --watch-timeout requires a positive integer value" >&2
        exit 2
      fi
      WATCH_TIMEOUT_MIN="$1"
      ;;
    --auto) AUTO_MODE=1 ;;
    --notify) NOTIFY_MODE=1 ;;
    --force) FORCE_MODE=1 ;;
    --keep-cache) KEEP_CACHE=1 ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "$VERSION_ARG" ]; then
        echo "error: unexpected extra argument: $1" >&2
        exit 2
      fi
      VERSION_ARG="$1"
      ;;
  esac
  shift
done

if ! printf '%s' "$WATCH_INTERVAL_SEC" | grep -Eq '^[1-9][0-9]*$'; then
  echo "error: invalid --interval: ${WATCH_INTERVAL_SEC}" >&2
  exit 2
fi

if ! printf '%s' "$WATCH_TIMEOUT_MIN" | grep -Eq '^[1-9][0-9]*$'; then
  echo "error: invalid --watch-timeout: ${WATCH_TIMEOUT_MIN}" >&2
  exit 2
fi

log_info() {
  printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"
}

notify_macos() {
  if [ "$NOTIFY_MODE" -eq 1 ] && command -v osascript >/dev/null 2>&1; then
    local title="$1"
    local message="$2"
    osascript - "$title" "$message" <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run
APPLESCRIPT
  fi
}

sha256_file() {
  local path="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$path" | awk '{print tolower($1)}'
  else
    sha256sum "$path" | awk '{print tolower($1)}'
  fi
}

file_size_bytes() {
  local path="$1"
  if stat -f%z "$path" >/dev/null 2>&1; then
    stat -f%z "$path"
  else
    stat -c%s "$path"
  fi
}

format_mb() {
  awk -v b="$1" 'BEGIN { printf "%.1f", b / 1048576 }'
}

normalize_tag() {
  local raw="$1"
  raw="${raw#refs/tags/}"
  case "$raw" in
    reins-v*) printf '%s' "$raw" ;;
    v*) printf 'reins-%s' "$raw" ;;
    *) printf 'reins-v%s' "$raw" ;;
  esac
}

github_api_get() {
  local url="$1"
  local token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
  if [ -z "$token" ] && command -v gh >/dev/null 2>&1; then
    token="$(gh auth token 2>/dev/null || true)"
  fi
  if [ -n "$token" ]; then
    curl -fsSL --connect-timeout 15 --max-time 30 \
      -H "Authorization: Bearer ${token}" \
      -H "Accept: application/vnd.github+json" \
      "$url"
  else
    curl -fsSL --connect-timeout 15 --max-time 30 \
      -H "Accept: application/vnd.github+json" \
      "$url"
  fi
}

watch_workflow_until_published() {
  local target_tag="$1"
  local deadline_ts=$(( $(date +%s) + WATCH_TIMEOUT_MIN * 60 ))
  local last_summary=""
  local runs_url="https://api.github.com/repos/${REINS_GITHUB_REPO}/actions/workflows/${REINS_WORKFLOW_FILE}/runs?per_page=10"

  if [ -n "$target_tag" ]; then
    log_info "[WATCH] Monitoring ${REINS_WORKFLOW_FILE} for ${target_tag} (poll ${WATCH_INTERVAL_SEC}s, timeout ${WATCH_TIMEOUT_MIN}m)..."
  else
    log_info "[WATCH] Monitoring latest ${REINS_WORKFLOW_FILE} run (poll ${WATCH_INTERVAL_SEC}s, timeout ${WATCH_TIMEOUT_MIN}m)..."
  fi

  while true; do
    local now_ts
    now_ts="$(date +%s)"
    if [ "$now_ts" -ge "$deadline_ts" ]; then
      echo "error: timed out after ${WATCH_TIMEOUT_MIN}m waiting for ${REINS_WORKFLOW_FILE} to publish." >&2
      notify_macos "Reins Mirror Watch Timed Out" "Timed out waiting for ${target_tag:-release} workflow"
      exit 1
    fi

    local runs_json=""
    if ! runs_json="$(github_api_get "$runs_url" 2>/dev/null)"; then
      log_info "[WATCH] GitHub API temporarily unreachable; retrying in ${WATCH_INTERVAL_SEC}s..."
      sleep "$WATCH_INTERVAL_SEC"
      continue
    fi

    local match_line=""
    match_line="$(printf '%s' "$runs_json" | python3 -c '
import json, sys

target = sys.argv[1]
runs = json.load(sys.stdin).get("workflow_runs", [])

chosen = None
if target:
    for r in runs:
        if r.get("head_branch") == target or target in (r.get("display_title") or ""):
            chosen = r
            break
else:
    for r in runs:
        if r.get("status") in ("queued", "in_progress", "waiting"):
            chosen = r
            break
    if chosen is None and runs:
        chosen = runs[0]

if chosen:
    print("\t".join([
        str(chosen.get("id", "")),
        str(chosen.get("run_number", "")),
        str(chosen.get("status", "")),
        str(chosen.get("conclusion") or ""),
        str(chosen.get("head_branch") or ""),
        str(chosen.get("html_url") or ""),
    ]))
' "$target_tag")"

    if [ -z "$match_line" ]; then
      local waiting_msg="[WATCH] Waiting for workflow run ${target_tag} to appear..."
      if [ "$waiting_msg" != "$last_summary" ]; then
        log_info "$waiting_msg"
        last_summary="$waiting_msg"
      fi
      sleep "$WATCH_INTERVAL_SEC"
      continue
    fi

    local run_id run_num run_status run_conclusion run_branch run_url
    IFS=$'\t' read -r run_id run_num run_status run_conclusion run_branch run_url <<< "$match_line"

    local jobs_json=""
    if ! jobs_json="$(github_api_get "https://api.github.com/repos/${REINS_GITHUB_REPO}/actions/runs/${run_id}/jobs?per_page=30" 2>/dev/null)"; then
      sleep "$WATCH_INTERVAL_SEC"
      continue
    fi

    local eval_line=""
    eval_line="$(printf '%s' "$jobs_json" | python3 -c '
import json, re, sys

run_status = sys.argv[1]
run_conclusion = sys.argv[2]
jobs = json.load(sys.stdin).get("jobs", [])

publish_state = "pending"
failed_jobs = []
resolved_tag = ""
summary_parts = []

build_total = 0
build_done = 0
build_failed = 0

for j in jobs:
    name = j.get("name", "")
    st = j.get("status", "")
    conc = j.get("conclusion") or ""

    m = re.search(r"\((reins-v[0-9A-Za-z._-]+)\)", name)
    if m and not resolved_tag:
        resolved_tag = m.group(1)

    if name.startswith("build "):
        build_total += 1
        if st == "completed":
            build_done += 1
            if conc not in ("success", "skipped"):
                build_failed += 1
        continue

    if name.startswith("publish GitHub Release"):
        if st == "completed":
            publish_state = conc or "unknown"
        else:
            publish_state = st
        summary_parts.append(f"publish={publish_state}")
        if st == "completed" and conc not in ("success", "skipped"):
            failed_jobs.append(f"{name}:{conc}")
        continue

    if name.startswith("sync Tencent Cloud CVM mirror"):
        continue

    short = name.split(" ")[0]
    state_label = conc if st == "completed" and conc else st
    summary_parts.append(f"{short}={state_label}")
    if st == "completed" and conc not in ("success", "skipped"):
        failed_jobs.append(f"{name}:{conc}")

if build_total:
    build_label = f"build={build_done}/{build_total}"
    if build_failed:
        build_label += f"(failed:{build_failed})"
        failed_jobs.append(f"build:{build_failed}")
    summary_parts.insert(1 if summary_parts else 0, build_label)

if publish_state == "success":
    outcome = "ready"
elif failed_jobs:
    outcome = "failed"
elif run_status == "completed":
    if run_conclusion == "success":
        outcome = "no_publish"
    else:
        outcome = "failed"
else:
    outcome = "waiting"

print("\t".join([outcome, resolved_tag, ", ".join(summary_parts) or run_status]))
' "$run_status" "$run_conclusion")"

    local outcome detected_tag stage_summary
    IFS=$'\t' read -r outcome detected_tag stage_summary <<< "$eval_line"

    local summary_line="[WATCH] Run #${run_num}: ${stage_summary}"
    if [ "$summary_line" != "$last_summary" ]; then
      log_info "$summary_line"
      last_summary="$summary_line"
    fi

    case "$outcome" in
      ready)
        if [ -n "$detected_tag" ]; then
          WATCH_RESOLVED_TAG="$detected_tag"
        elif printf '%s' "$run_branch" | grep -Eq '^reins-v[0-9A-Za-z._-]+$'; then
          WATCH_RESOLVED_TAG="$run_branch"
        else
          WATCH_RESOLVED_TAG="$target_tag"
        fi
        log_info "[WATCH] GitHub Release publish succeeded for ${WATCH_RESOLVED_TAG:-target}; starting local CVM relay..."
        return 0
        ;;
      no_publish)
        echo "error: Run #${run_num} completed without publishing a GitHub Release (${run_url})." >&2
        notify_macos "Reins Mirror Watch Stopped" "Run #${run_num} did not publish a release"
        exit 1
        ;;
      failed)
        echo "error: Run #${run_num} failed before GitHub Release published (${run_url})." >&2
        notify_macos "Reins Release Failed" "Run #${run_num} failed (${stage_summary})"
        exit 1
        ;;
    esac

    sleep "$WATCH_INTERVAL_SEC"
  done
}

mkdir -p "$REINS_MIRROR_CACHE_DIR"
LOCK_DIR="${REINS_MIRROR_CACHE_DIR}/.sync.lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  if [ -f "${LOCK_DIR}/pid" ]; then
    OLD_PID="$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      log_info "Another sync process (pid ${OLD_PID}) is already running; skipping."
      exit 0
    fi
  fi
  rm -rf "$LOCK_DIR"
  mkdir "$LOCK_DIR"
fi
printf '%s\n' "$$" > "${LOCK_DIR}/pid"

cleanup_lock() {
  rm -rf "$LOCK_DIR"
}
trap cleanup_lock EXIT

SSH_OPTS=(
  -o BatchMode=yes
  -o Compression=no
  -o ConnectTimeout=15
  -o LogLevel=ERROR
  -o ServerAliveInterval=30
  -o ServerAliveCountMax=20
)
REMOTE_DIR="${REINS_MIRROR_REMOTE_DIR%/}"

if [ -z "$REMOTE_DIR" ] || [ "$REMOTE_DIR" = "/" ]; then
  echo "error: refusing unsafe REINS_MIRROR_REMOTE_DIR: ${REMOTE_DIR}" >&2
  exit 1
fi

if ! printf '%s' "$REINS_MIRROR_KEEP_RELEASES" | grep -Eq '^[1-9][0-9]*$'; then
  echo "error: invalid REINS_MIRROR_KEEP_RELEASES: ${REINS_MIRROR_KEEP_RELEASES}" >&2
  exit 1
fi

WATCH_RESOLVED_TAG=""
if [ "$WATCH_MODE" -eq 1 ]; then
  TARGET_HINT=""
  if [ -n "$VERSION_ARG" ]; then
    TARGET_HINT="$(normalize_tag "$VERSION_ARG")"
  fi
  watch_workflow_until_published "$TARGET_HINT"
fi

# Resolve target release tag (watch output, explicit arg, or GitHub latest manifest without API rate limit).
if [ -n "$WATCH_RESOLVED_TAG" ]; then
  RELEASE_TAG="$WATCH_RESOLVED_TAG"
elif [ -n "$VERSION_ARG" ]; then
  RELEASE_TAG="$(normalize_tag "$VERSION_ARG")"
else
  LATEST_META_URL="https://github.com/${REINS_GITHUB_REPO}/releases/latest/download/latest.json"
  LATEST_JSON="$(curl -fsSL --connect-timeout 15 --max-time 30 "$LATEST_META_URL")"
  RELEASE_TAG="$(printf '%s' "$LATEST_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['tag'])")"
fi

if ! printf '%s' "$RELEASE_TAG" | grep -Eq '^reins-v[0-9A-Za-z._-]+$'; then
  echo "error: invalid resolved RELEASE_TAG: ${RELEASE_TAG}" >&2
  exit 1
fi

PRERELEASE="false"
SUFFIX="${RELEASE_TAG#reins-v}"
if printf '%s' "$SUFFIX" | grep -q '-'; then
  PRERELEASE="true"
fi

# Check current active release on CVM mirror.
ACTIVE_CVM_TAG="$(ssh "${SSH_OPTS[@]}" "$REINS_MIRROR_SSH_TARGET" \
  "bash -s -- $(printf '%q ' "$REMOTE_DIR")" <<'CHECK_CVM'
set -euo pipefail
LATEST_LINK="$1/releases/latest/download"
if [ -L "$LATEST_LINK" ]; then
  basename "$(readlink "$LATEST_LINK")"
fi
CHECK_CVM
)"

if [ "$AUTO_MODE" -eq 1 ] && [ "$FORCE_MODE" -eq 0 ] && [ "$ACTIVE_CVM_TAG" = "$RELEASE_TAG" ]; then
  log_info "CVM mirror already up to date (${RELEASE_TAG}); nothing to do."
  exit 0
fi

if [ "$FORCE_MODE" -eq 0 ] && [ "$ACTIVE_CVM_TAG" = "$RELEASE_TAG" ]; then
  log_info "CVM mirror already serves ${RELEASE_TAG} (pass --force to re-sync)."
  exit 0
fi

log_info "Relaying ${RELEASE_TAG} (CVM active: ${ACTIVE_CVM_TAG:-none}) via local Mac -> ${REINS_MIRROR_SSH_TARGET}:${REMOTE_DIR}"

LOCAL_DIR="${REINS_MIRROR_CACHE_DIR}/${RELEASE_TAG}"
mkdir -p "$LOCAL_DIR"

BASE_URL="https://github.com/${REINS_GITHUB_REPO}/releases/download/${RELEASE_TAG}"

# Step 1: Download authoritative metadata files from GitHub Releases.
for meta in latest.json SHA256SUMS.txt install.sh install.ps1; do
  log_info "[DL] ${meta}..."
  curl -fsSL --connect-timeout 15 --retry 3 --retry-delay 2 \
    -o "${LOCAL_DIR}/${meta}" "${BASE_URL}/${meta}"
  test -s "${LOCAL_DIR}/${meta}"
done

# Step 2: Download all release files listed in SHA256SUMS.txt with resume & local SHA-256 verification.
while read -r expected_sha file_name || [ -n "${expected_sha:-}" ]; do
  [ -n "${expected_sha:-}" ] && [ -n "${file_name:-}" ] || continue
  file_name="${file_name%$'\r'}"
  file_name="${file_name#\*}"
  expected_sha="$(printf '%s' "$expected_sha" | tr '[:upper:]' '[:lower:]')"
  local_file="${LOCAL_DIR}/${file_name}"

  if [ -f "$local_file" ]; then
    existing_sha="$(sha256_file "$local_file")"
    if [ "$existing_sha" = "$expected_sha" ]; then
      size_mb="$(format_mb "$(file_size_bytes "$local_file")")"
      log_info "[CACHE] ${file_name} (${size_mb} MB) already verified locally."
      continue
    fi
  fi

  dl_ok=0
  for attempt in 1 2 3; do
    start_ts="$(date +%s)"
    log_info "[DL] ${file_name} (attempt ${attempt}/3)..."
    curl_rc=0
    if [ "$attempt" -eq 3 ]; then
      rm -f "$local_file"
      curl -fsSL --connect-timeout 15 --speed-limit 20480 --speed-time 30 \
        -o "$local_file" "${BASE_URL}/${file_name}" || curl_rc=$?
    else
      curl -fsSL --connect-timeout 15 --speed-limit 20480 --speed-time 30 \
        -C - -o "$local_file" "${BASE_URL}/${file_name}" || curl_rc=$?
    fi

    if [ "$curl_rc" -eq 0 ] && [ -f "$local_file" ]; then
      actual_sha="$(sha256_file "$local_file")"
      if [ "$actual_sha" = "$expected_sha" ]; then
        end_ts="$(date +%s)"
        elapsed=$(( end_ts - start_ts ))
        [ "$elapsed" -lt 1 ] && elapsed=1
        size_bytes="$(file_size_bytes "$local_file")"
        size_mb="$(format_mb "$size_bytes")"
        rate_mbs="$(awk -v b="$size_bytes" -v s="$elapsed" 'BEGIN { printf "%.2f", (b / 1048576) / s }')"
        log_info "[DL OK] ${file_name} (${size_mb} MB) verified in ${elapsed}s (~${rate_mbs} MB/s)"
        dl_ok=1
        break
      fi
      log_info "[WARN] SHA-256 mismatch for ${file_name}; discarding and retrying..."
      rm -f "$local_file"
    else
      log_info "[WARN] curl exited ${curl_rc} for ${file_name} (attempt ${attempt}/3)"
      [ "$curl_rc" -eq 33 ] && rm -f "$local_file"
    fi
    sleep 2
  done

  if [ "$dl_ok" -ne 1 ]; then
    echo "error: failed to download and verify ${file_name} from ${BASE_URL}" >&2
    notify_macos "Reins Mirror Sync Failed" "Failed downloading ${file_name} for ${RELEASE_TAG}"
    exit 1
  fi
done < "${LOCAL_DIR}/SHA256SUMS.txt"

# Step 3: Prepare staging directory on CVM and upload verified files via resumable rsync.
STAGING_DIR="${REMOTE_DIR}/releases/download/.staging-${RELEASE_TAG}"
ssh "${SSH_OPTS[@]}" "$REINS_MIRROR_SSH_TARGET" \
  "bash -s -- $(printf '%q ' "$REMOTE_DIR" "$STAGING_DIR")" <<'REMOTE_PREP'
set -euo pipefail
mkdir -p "$1/releases/download" "$1/releases/latest" "$2"
find "$2" -maxdepth 1 -type f -name '.*.??????' -delete 2>/dev/null || true
REMOTE_PREP

RSYNC_SSH="ssh -o BatchMode=yes -o Compression=no -o ConnectTimeout=15 -o LogLevel=ERROR -o ServerAliveInterval=30 -o ServerAliveCountMax=20"

upload_file() {
  local file_name="$1"
  local local_file="${LOCAL_DIR}/${file_name}"
  local expected_sha
  expected_sha="$(sha256_file "$local_file")"

  local remote_match
  remote_match="$(ssh "${SSH_OPTS[@]}" "$REINS_MIRROR_SSH_TARGET" \
    "bash -s -- $(printf '%q ' "${STAGING_DIR}/${file_name}" "$expected_sha")" <<'CHECK_REMOTE'
set -euo pipefail
if [ -f "$1" ]; then
  actual="$(sha256sum "$1" | awk '{print tolower($1)}')"
  if [ "$actual" = "$2" ]; then
    echo "match"
  fi
fi
CHECK_REMOTE
  )"

  if [ "$remote_match" = "match" ]; then
    log_info "[UP SKIP] ${file_name} already verified on CVM staging."
    return 0
  fi

  local size_bytes size_mb start_ts end_ts elapsed rate_mbs
  size_bytes="$(file_size_bytes "$local_file")"
  size_mb="$(format_mb "$size_bytes")"
  start_ts="$(date +%s)"
  log_info "[UP] ${file_name} (${size_mb} MB) -> ${REINS_MIRROR_SSH_TARGET}..."

  local attempt rc
  for attempt in 1 2 3; do
    rc=0
    rsync --partial --inplace --timeout=120 -e "$RSYNC_SSH" \
      "$local_file" "${REINS_MIRROR_SSH_TARGET}:${STAGING_DIR}/${file_name}" || rc=$?
    if [ "$rc" -eq 0 ]; then
      end_ts="$(date +%s)"
      elapsed=$(( end_ts - start_ts ))
      [ "$elapsed" -lt 1 ] && elapsed=1
      rate_mbs="$(awk -v b="$size_bytes" -v s="$elapsed" 'BEGIN { printf "%.2f", (b / 1048576) / s }')"
      log_info "[UP OK] ${file_name} (${size_mb} MB) uploaded in ${elapsed}s (~${rate_mbs} MB/s)"
      return 0
    fi
    log_info "[WARN] rsync exited ${rc} for ${file_name} (attempt ${attempt}/3); retrying..."
    sleep 3
  done

  echo "error: failed to upload ${file_name} to ${REINS_MIRROR_SSH_TARGET}" >&2
  notify_macos "Reins Mirror Sync Failed" "Failed uploading ${file_name} for ${RELEASE_TAG}"
  return 1
}

# Upload small metadata files first, then archives.
for meta in SHA256SUMS.txt latest.json install.sh install.ps1; do
  upload_file "$meta"
done

while read -r _ file_name || [ -n "${file_name:-}" ]; do
  [ -n "${file_name:-}" ] || continue
  file_name="${file_name%$'\r'}"
  file_name="${file_name#\*}"
  case "$file_name" in
    SHA256SUMS.txt|latest.json|install.sh|install.ps1) continue ;;
  esac
  upload_file "$file_name"
done < "${LOCAL_DIR}/SHA256SUMS.txt"

# Step 4: Verify SHA-256 on CVM, fix permissions, atomically activate, and prune old releases.
log_info "Verifying and activating ${RELEASE_TAG} on ${REINS_MIRROR_SSH_TARGET}..."
ssh "${SSH_OPTS[@]}" "$REINS_MIRROR_SSH_TARGET" \
  "bash -s -- $(printf '%q ' "$REMOTE_DIR" "$RELEASE_TAG" "$PRERELEASE" "$REINS_MIRROR_KEEP_RELEASES")" \
  <<'REMOTE_ACTIVATE'
set -euo pipefail
REMOTE_DIR="$1"
RELEASE_TAG="$2"
PRERELEASE="$3"
KEEP_RELEASES="$4"

DOWNLOAD_DIR="${REMOTE_DIR}/releases/download"
LATEST_DIR="${REMOTE_DIR}/releases/latest"
STAGING_DIR="${DOWNLOAD_DIR}/.staging-${RELEASE_TAG}"
TARGET_DIR="${DOWNLOAD_DIR}/${RELEASE_TAG}"

(cd "$STAGING_DIR" && sha256sum -c SHA256SUMS.txt)
chown -R root:root "$STAGING_DIR" 2>/dev/null || true
chmod 755 "$STAGING_DIR"
chmod 644 "$STAGING_DIR"/*
chmod 755 "$STAGING_DIR/install.sh"

rm -rf "$TARGET_DIR"
mv "$STAGING_DIR" "$TARGET_DIR"

if [ "$PRERELEASE" != "true" ]; then
  ln -sfn "../download/${RELEASE_TAG}" "${LATEST_DIR}/.download.next"
  mv -Tf "${LATEST_DIR}/.download.next" "${LATEST_DIR}/download"
fi

ACTIVE_LATEST=""
if [ -L "${LATEST_DIR}/download" ]; then
  ACTIVE_LATEST="$(basename "$(readlink "${LATEST_DIR}/download")")"
fi

KEPT=0
while IFS= read -r dir_name; do
  [ -n "$dir_name" ] || continue
  KEPT=$((KEPT + 1))
  if [ "$KEPT" -le "$KEEP_RELEASES" ] || [ "$dir_name" = "$RELEASE_TAG" ] || [ "$dir_name" = "$ACTIVE_LATEST" ]; then
    continue
  fi
  echo "Pruning old mirror release: ${dir_name}"
  rm -rf "${DOWNLOAD_DIR}/${dir_name}"
done < <(cd "$DOWNLOAD_DIR" && for d in reins-v*; do [ -d "$d" ] && printf '%s\n' "$d"; done | sort -V -r)

# Clean up any leftover failed staging dirs older than 24h.
find "$DOWNLOAD_DIR" -maxdepth 1 -type d -name '.staging-*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true

echo "Activated ${RELEASE_TAG} -> ${TARGET_DIR} (latest -> ${ACTIVE_LATEST:-unchanged}, retained up to ${KEEP_RELEASES} versions)"
REMOTE_ACTIVATE

if [ "$KEEP_CACHE" -eq 0 ]; then
  rm -rf "$LOCAL_DIR"
fi

log_info "Done! ${RELEASE_TAG} is now live on CVM mirror."
notify_macos "Reins Mirror Synced" "${RELEASE_TAG} is now live on Tencent Cloud CVM mirror."
