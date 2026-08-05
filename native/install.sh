#!/bin/sh
# Build, sign, and register both native messaging hosts:
#   cal_host — macOS Calendar (EventKit, TCC-gated)
#   git_host — local git log for the AI-suggested description (no TCC)
#
# Two independent binaries, each with its own host manifest, kept separate
# because they sit on different trust boundaries (see git_host.swift's header)
# — but registered by the same script since the per-browser directory list
# and id logic below is identical infrastructure either one needs.
#
# Registers with every browser whose native-messaging directory exists, so this
# does not assume Firefox or any single machine's setup.
#
#   ./install.sh            build + install both hosts
#   ./install.sh --uninstall remove host manifests (leaves the binaries)

set -eu

EXT_ID="{e8a5b5c3-4d2f-4a1e-9b3c-7f8d6e5a4b3c}"   # gecko id from manifest.json
TEST_EXT_ID="cal2jira-test@local"                # output/cal2jira/testext harness
DIR=$(cd "$(dirname "$0")" && pwd)
SUPPORT="$HOME/Library/Application Support"

# dir|kind|app — kind picks allowed_extensions (gecko) vs allowed_origins
# (chromium). A browser counts as installed if its support dir exists OR its
# app is present: a freshly installed browser may not have created the support
# dir yet, and skipping it there was silently leaving Edge unregistered.
TARGETS="
$SUPPORT/Mozilla/NativeMessagingHosts|gecko|/Applications/Firefox.app
$SUPPORT/Google/Chrome/NativeMessagingHosts|chromium|/Applications/Google Chrome.app
$SUPPORT/Microsoft Edge/NativeMessagingHosts|chromium|/Applications/Microsoft Edge.app
$SUPPORT/BraveSoftware/Brave-Browser/NativeMessagingHosts|chromium|/Applications/Brave Browser.app
$SUPPORT/Chromium/NativeMessagingHosts|chromium|/Applications/Chromium.app
"

# Chromium identifies extensions by id, and an unpacked extension's id depends
# on where it lives — so it cannot be known ahead of time like the gecko id.
# Read it from edge://extensions (or chrome://extensions) and pass it here.
CHROMIUM_ID="${CHROMIUM_EXT_ID:-}"
if [ "${1:-}" = "--chromium-id" ]; then
  CHROMIUM_ID="${2:-}"
  shift 2
fi

CAL_HOST_NAME="com.local.cal2jira"
GIT_HOST_NAME="com.local.git2jira"

if [ "${1:-}" = "--uninstall" ]; then
  for host_name in "$CAL_HOST_NAME" "$GIT_HOST_NAME"; do
    echo "$TARGETS" | while IFS='|' read -r dir kind app; do
      [ -n "$dir" ] || continue
      if [ -f "$dir/$host_name.json" ]; then
        rm -f "$dir/$host_name.json"
        echo "removed  $dir/$host_name.json"
      fi
    done
  done
  echo "Done. Binaries left at $DIR/cal_host and $DIR/git_host"
  exit 0
fi

# Builds one host, smoke-tests it, then registers it with every browser found
# above. Shared because the per-browser directory list and id logic is
# identical infrastructure for either host — only the build step and
# descriptive text differ.
install_host() {
  host_name="$1"; swift_file="$2"; bin_name="$3"; description="$4"; needs_plist="$5"
  bin="$DIR/$bin_name"

  if command -v swiftc >/dev/null 2>&1; then
    echo "building ${bin_name}…"
    if [ "$needs_plist" = "yes" ]; then
      # The Info.plist must be embedded AND bound by re-signing. Without the
      # usage description keys macOS denies calendar access with no prompt at
      # all. git_host needs none of this — it never asks the OS for anything.
      swiftc -O "$DIR/$swift_file" -o "$bin" \
        -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$DIR/Info.plist"
    else
      swiftc -O "$DIR/$swift_file" -o "$bin"
    fi
    codesign -s - -f --identifier "$host_name" "$bin" >/dev/null 2>&1
    echo "built    $bin"
  elif [ -x "$bin" ]; then
    echo "swiftc not found; using existing binary at $bin"
  else
    echo "error: swiftc not found and no prebuilt binary at $bin" >&2
    echo "Install Xcode Command Line Tools:  xcode-select --install" >&2
    exit 1
  fi

  ping_result=$("$bin" --cli '{"action":"ping"}' 2>&1) || true
  case "$ping_result" in
    *'"ok" : true'*|*'"ok":true'*) : ;;
    *) echo "error: $host_name failed its own ping:" >&2; echo "$ping_result" >&2; exit 1 ;;
  esac

  echo "$TARGETS" | while IFS='|' read -r dir kind app; do
    [ -n "$dir" ] || continue
    parent=$(dirname "$dir")
    if [ ! -d "$parent" ] && [ ! -d "$app" ]; then
      continue                          # browser genuinely absent
    fi
    mkdir -p "$dir"
    if [ "$kind" = "gecko" ]; then
      id_field="\"allowed_extensions\": [\"$EXT_ID\", \"$TEST_EXT_ID\"]"
    else
      # Chromium (Chrome, Edge, Brave) wants chrome-extension://<id>/.
      if [ -n "$CHROMIUM_ID" ]; then
        id_field="\"allowed_origins\": [\"chrome-extension://$CHROMIUM_ID/\"]"
      else
        id_field="\"allowed_origins\": [\"chrome-extension://REPLACE_WITH_EXTENSION_ID/\"]"
        echo "  note: no --chromium-id given; $host_name will not work in this browser yet"
      fi
    fi
    cat > "$dir/$host_name.json" <<EOF
{
  "name": "$host_name",
  "description": "$description",
  "path": "$bin",
  "type": "stdio",
  $id_field
}
EOF
    echo "installed $dir/$host_name.json"
  done
}

install_host "$CAL_HOST_NAME" "cal_host.swift" "cal_host" \
  "Reads macOS Calendar meetings for Simple Jira Worklog" "yes"
install_host "$GIT_HOST_NAME" "git_host.swift" "git_host" \
  "Reads local git commit history for Simple Jira Worklog's AI-suggested description" "no"

cat <<'NOTE'

Next: load the extension, then in its background console run

  browser.runtime.sendNativeMessage("com.local.cal2jira", {action: "requestAccess"})
  browser.runtime.sendNativeMessage("com.local.git2jira", {action: "ping"})

On Chrome / Edge / Brave both host manifests need the extension's id. Copy it
from edge://extensions (or chrome://extensions) with Developer mode on, then:

  ./install.sh --chromium-id <that-id>

Use requestAccess (not ping) for the calendar host: ping only reads the
current state and never prompts. That call triggers the macOS calendar
prompt, attributed to the browser. Choose "Allow Full Access" — "Add Only"
records write-only access, reading then fails, and macOS never asks again.
If that happens the response says status "write_only" and carries the exact
tccutil command to undo it.

git_host needs no OS permission at all — it only shells out to whatever git
already lets your user account read.
NOTE
