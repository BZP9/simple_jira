#!/bin/sh
# Build, sign, and register the cal_host native messaging host.
#
# Registers with every browser whose native-messaging directory exists, so this
# does not assume Firefox or any single machine's setup.
#
#   ./install.sh            build + install
#   ./install.sh --uninstall remove host manifests (leaves the binary)

set -eu

HOST_NAME="com.local.cal2jira"
EXT_ID="{e8a5b5c3-4d2f-4a1e-9b3c-7f8d6e5a4b3c}"   # gecko id from manifest.json
TEST_EXT_ID="cal2jira-test@local"                # output/cal2jira/testext harness
DIR=$(cd "$(dirname "$0")" && pwd)
BIN="$DIR/cal_host"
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

if [ "${1:-}" = "--uninstall" ]; then
  echo "$TARGETS" | while IFS='|' read -r dir kind app; do
    [ -n "$dir" ] || continue
    if [ -f "$dir/$HOST_NAME.json" ]; then
      rm -f "$dir/$HOST_NAME.json"
      echo "removed  $dir/$HOST_NAME.json"
    fi
  done
  echo "Done. Binary left at $BIN"
  exit 0
fi

# --- build ------------------------------------------------------------------
# The Info.plist must be embedded AND bound by re-signing. Without the usage
# description keys macOS denies calendar access with no prompt at all.
if command -v swiftc >/dev/null 2>&1; then
  echo "building cal_host…"
  swiftc -O "$DIR/cal_host.swift" -o "$BIN" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$DIR/Info.plist"
  codesign -s - -f --identifier "$HOST_NAME" "$BIN" >/dev/null 2>&1
  echo "built    $BIN"
elif [ -x "$BIN" ]; then
  echo "swiftc not found; using existing binary at $BIN"
else
  echo "error: swiftc not found and no prebuilt binary at $BIN" >&2
  echo "Install Xcode Command Line Tools:  xcode-select --install" >&2
  exit 1
fi

# --- smoke test before registering ------------------------------------------
PING=$("$BIN" --cli '{"action":"ping"}' 2>&1) || true
case "$PING" in
  *'"ok" : true'*|*'"ok":true'*) : ;;
  *) echo "error: host failed its own ping:" >&2; echo "$PING" >&2; exit 1 ;;
esac

# --- register ---------------------------------------------------------------
INSTALLED=0
echo "$TARGETS" | while IFS='|' read -r dir kind app; do
  [ -n "$dir" ] || continue
  parent=$(dirname "$dir")
  if [ ! -d "$parent" ] && [ ! -d "$app" ]; then
    continue                          # browser genuinely absent
  fi
  mkdir -p "$dir"
  if [ "$kind" = "gecko" ]; then
    ID_FIELD="\"allowed_extensions\": [\"$EXT_ID\", \"$TEST_EXT_ID\"]"
  else
    # Chromium (Chrome, Edge, Brave) wants chrome-extension://<id>/.
    if [ -n "$CHROMIUM_ID" ]; then
      ID_FIELD="\"allowed_origins\": [\"chrome-extension://$CHROMIUM_ID/\"]"
    else
      ID_FIELD="\"allowed_origins\": [\"chrome-extension://REPLACE_WITH_EXTENSION_ID/\"]"
      echo "  note: no --chromium-id given; calendar import will not work in this browser yet"
    fi
  fi
  cat > "$dir/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Reads macOS Calendar meetings for Simple Jira Worklog",
  "path": "$BIN",
  "type": "stdio",
  $ID_FIELD
}
EOF
  echo "installed $dir/$HOST_NAME.json"
  INSTALLED=$((INSTALLED + 1))
done

cat <<'NOTE'

Next: load the extension, then in its background console run

  browser.runtime.sendNativeMessage("com.local.cal2jira", {action: "requestAccess"})

On Chrome / Edge / Brave the host manifest needs the extension's id. Copy it
from edge://extensions (or chrome://extensions) with Developer mode on, then:

  ./install.sh --chromium-id <that-id>

Use requestAccess, not ping: ping only reads the current state and never
prompts. That call triggers the macOS calendar prompt, attributed to the browser.
Choose "Allow Full Access" — "Add Only" records write-only access, reading then
fails, and macOS never asks again. If that happens the response says status
"write_only" and carries the exact tccutil command to undo it.
NOTE
