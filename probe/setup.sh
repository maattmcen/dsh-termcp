#!/bin/bash
# Install the probe extension. Idempotent: it rewrites the same template.
#
# A HAND-WRITTEN FOLDER NEEDS A READ TO BE NOTICED. termcp does not watch its extension
# directory: measured, a folder written into a running daemon produced no notification at
# all for 45 s. `Status()` runs the first reconcile for an extension it has recorded nothing
# about, so one `ls ext` is what mounts it. The wait loop below does that.
#
# `mode = "pipe"` IS STILL REQUIRED AND STILL NOT OBVIOUS. A template with a command and no
# mode comes up `available` with a bare session handle, and every call answers `the frame is
# not JSON` — a failure that looks like success.
set -e

HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$HOME/.termcp/extensions/zz-probe"
NODE="$(node -e 'process.stdout.write(process.execPath.replace(/\\/g, "/"))')"
# The daemon is a Windows process: this shell's /d/... is not a path it can resolve.
HERE="$(cygpath -m "$HERE" 2>/dev/null || printf %s "$HERE")"

mkdir -p "$DIR"
cat > "$DIR/config.toml" <<TOML
# A stdio MCP peer: a command with no url infers kind = stdio, which is what makes termcp
# treat this channel as a real peer rather than an unmanaged byte pipe.
target = "internal"
enabled = true
resident = true
description = "probe peer: speaks MCP over stdio and emits its own notifications"
command = "$NODE"
mode = "pipe"
args = ["$HERE/peer.mjs"]
TOML

echo "wrote $DIR/config.toml"

# Wait for the daemon to notice, so a probe that runs next is not racing the reconciler.
for _ in $(seq 1 20); do
  sleep 1
  # The reply is JSON with the table escaped as `zz-probe\tavailable`, so -F and a literal
  # backslash-t is the whole check.
  if curl -s -m 2 "http://127.0.0.1:${TERMCP_PORT:-18765}/api/term" \
    -H 'content-type: application/json' \
    -d '{"cmd":"ls ext"}' 2>/dev/null | grep -qF 'zz-probe\tavailable'; then
    echo "zz-probe is available"
    exit 0
  fi
done

echo "zz-probe did not come up on its own; the daemon may need a restart" >&2
exit 1
