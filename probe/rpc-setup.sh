#!/bin/bash
# Install the RPC probe extension. Idempotent: it rewrites the same template.
#
# `mode = "pipe"` IS REQUIRED AND IS NOT OBVIOUS. A v1 single-channel template spells its
# process as command+mode, and mode = "" means "no shell at all" — so a template with a
# command and no mode reports `probing` forever, with nothing in the log to say why.
set -e

HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$HOME/.termcp/extensions/zz-rpc"
NODE="$(node -e 'process.stdout.write(process.execPath.replace(/\\/g, "/"))')"
# The daemon is a Windows process: this shell's /d/... is not a path it can resolve.
HERE="$(cygpath -m "$HERE" 2>/dev/null || printf %s "$HERE")"

mkdir -p "$DIR"
cat > "$DIR/config.toml" <<TOML
# The far end of the RPC wire, as a termcp extension. A command with no url infers
# kind = stdio, which is what makes termcp treat this channel as a real MCP peer.
#
# THIS FILE IS ALSO THE MANIFEST. Its [dsh] table is what a real deployment would use to
# declare the dsh half; here it is absent, because this probe is about the wire only.
target = "internal"
enabled = true
resident = true
description = "RPC probe: answers _dsh {service, method, args} over MCP"
command = "$NODE"
mode = "pipe"
args = ["$HERE/rpc-host.mjs", "127.0.0.1", "18765"]
TOML

mkdir -p "$HOME/.termcp/extensions/zz-dsh"
cat > "$HOME/.termcp/extensions/zz-dsh/config.toml" <<TOML
# The dsh side of the wire, as an extension. Its [dsh] table is where a real deployment
# would declare the harness half; absent here because this probe is about the wire.
target = "internal"
enabled = true
resident = true
description = "RPC probe: stands in for dsh, answers _dsh {service, method, args}"
command = "$NODE"
mode = "pipe"
args = ["$HERE/rpc-dsh.mjs"]
TOML

echo "wrote $DIR/config.toml and $HOME/.termcp/extensions/zz-dsh/config.toml"
