# Walking the uplink by hand

What this proves: an MCP server that termcp runs as an extension can speak unprompted,
and a frame it speaks arrives in a **named dsh session** — not in a log, not in a counter.

```
dsh plugin (lifecycle: apply)
   ↓ calls the `term` tool
termcp  → the extension's stdio channel
   ↓ tools/call ping
the MCP peer answers, then speaks notifications/acme/job
   ↓ termcp's pump reads the channel
notifications/termcp/ext {extension, method, params}
   ↓ dsh-termcp subscribed with ext:"*"
routeNotification → sceneFor → router.deliver
   ↓
session "probe-inbox" receives a user-role notice
```

## Run it

```bash
bash probe/setup.sh          # install the extension (rewrites one config.toml)
termcp daemon stop && termcp daemon start
npm run probe                # the hook, the call, the delivery, all asserted
npm run probe:uplink         # the same with the tool call driven from outside
```

## The three things that made this hard

**1. A `command` with no `mode` is `available`, not `probing` — which is worse.** A v1
template spells its process as `command` + `mode`, and `mode = ""` means *no shell at all*.
Measured on rc2: such an extension is listed `available`, but its handle is the bare session
(`83a5638f6709`, no `mcp:N`) and every call answers `the frame is not JSON` — because there
is no MCP channel behind it, only a byte pipe. The failure that *looks* like success. (Older
builds reported `probing` for ever with nothing in the log; both are silent, this one just
lies louder.) Add `mode = "pipe"` and the handle gains `mcp:N`.

**2. An extension's OWN events need a reader, and its STATE does not.**
Two different methods, and they were fixed differently:

`notifications/termcp/ext_state` **works for a subscriber with no attachment.** Measured:
`create ext` delivers `probing` then `available`; `rm ext` of a running one delivers `ended`;
a folder that a read has just mounted delivers both transitions too. It is the whole
lifecycle, which is what this plugin's mount pass needed — a state change reconciles
immediately.

`notifications/termcp/ext` — the peer's own frames — **arrives when something is reading the
channel, and nothing reads it between calls.** Measured with no attachment: a `call`
published the frame that had been waiting in the pipe since the channel came up, but the
frame the peer emitted *after* answering that call only arrived on the **next** call. The
peer answers first and speaks second by design, so its own event always lands after the
reply and therefore after the reader stopped.

That is a pull, not a push. It is not a problem for dsh-termcp's tool path (the tool is
called, the answer comes back) but it is one for the event path: an extension that speaks on
its own initiative while the model is not using `term` waits until it does. A pump created
when there is a subscriber would close it — `hasExtWatchers()` already exists and is only
used to keep a watched extension from being reaped for idleness.

**2a. `ls ext` still reports a dead extension as `available`.** Measured on the same build:
kill a `resident` extension's process, wait, and `ls ext --all` still prints
`<name> available <handle>`. The handle answers `connection_failed: process has exited`, and
`open ext` respawns it with a new one — so detection, the error and the repair all exist, and
only that one column lies. `get ext <name>` asks the transport instead of the table and prints
`liveness.alive: false`, which is the honest answer. This plugin never polls it: the cost was
one round trip per extension per pass for a log line, and a dead extension's dsh half is still
worth mounting. The bridge's own extension is the exception and is checked — its death is the
one that takes every tool with it.

**3. `inject` queues for the next step and does not wake an idle session.** Verified in
`dsh-agent-loop`: `inject` sends with `wakeup = false`, `followup` with `true`. So the
frame is in the session's inbox, but an idle agent stays idle until something else wakes
it — the message is waiting, not answered. Whether a termcp event should *wake* a session
is a product decision, and it is one line here (`inject` → `followup`), but it changes
what an event means: context for the next turn, or a turn of its own.

**4. A running daemon does NOT watch its extension directory — a read is what mounts it.**
Measured, and it corrects what this file said twice before: a folder written into
`~/.termcp/extensions/` while the daemon runs produced **no notification at all for 45 s**,
with a subscriber to `*` listening. The first `ls ext` after that made it `probing` and then
`available` within a second.

The mechanism is in `Status(name)`: an extension with no recorded state calls `askOnce()` →
`syncNamed()` on first read, i.e. one **read** changes what is running. `reconciler.run`
has no periodic walk — it was removed on purpose (issue #183) — and `store.SetOnChange` only
fires for writes that went through the store, not for a file that arrived by `cp`, `git` or
an editor.

So nothing in this project may assume that writing a folder is enough, and nothing may assume
that a notification will arrive for it. `loadScenes` therefore hands each extension it finds
to termcp with `edit ext <n> --apply` — the explicit verb, once per name — and lets termcp
announce the result.

There is **no folder timer**, and the four triggers a mount pass has are worth listing
because the absence of a clock is only safe if one of them always happens:

| trigger | headless | what it catches |
| :-- | :-- | :-- |
| the start | yes | everything already on disk |
| `notifications/termcp/ext_state` | yes | a create, a removal, a status change |
| a `term` call | yes | a folder copied in while this runs |
| a read of `/dsh-termcp/status` | **no** | the same, for whoever has the card open |

`probe:events` is the one that checks the third: it writes a folder, calls the registered
`term` tool once, and asserts the mount follows — measured at under a second.

A name that is taken still answers **409**, not a silent overwrite — a self-registering
extension `rm ext` first, which also clears the wreckage of a run whose dispose never
happened: the extension is `resident`.

**4a. An extension's fields have no flags any more.** `--command`, `--url`, `--args`,
`--headers`, `--mode`, `--enabled`, `--resident`, `--allow`, `--paths` and the rest were
removed from the grammar: a config.toml written field by field cannot preserve the author's
comments or key order, and a document is written whole. What is left is one write entry
point:

```
create ext <name> --template $1     args: ["name = \"…\"
…"]      the TOML itself
create ext <name> --template @f.toml                                 or a file, by path
```

Three things that cost a turn each:
- the document must name itself (`name = "…"`), and it must match the positional name —
  otherwise *"the document names \"tmpl\", but this is being saved as …"*
- `@path` is read by the DAEMON, so it is a path on the daemon's platform. `/tmp/x.toml`
  from a POSIX shell is not a path a Windows daemon can open.
- both builds in use take `--template`, so unlike `call` this change needs no fallback.

**5. An extension must declare a capability, and `[dsh]` is not one.** A folder whose only
content is a scene declaration is refused at load: *"extension declares no capability:
explicitly specify at least one of command, url, paths, forward, or mode=pty"*. So "one
folder, two runtimes" only holds for a folder that is a real extension on its own terms —
one that a dsh half is *added to*, not one that exists for dsh alone. `[dsh].plugins` is
also a **list**: a bare string is refused with a warning, and the scene is skipped.

**6. `call` is synchronous, and that is not what this file used to say.** Measured on
rc2: `call <handle> ping` with `args:[{}]` answered in 60 ms with the tool's own reply, and
an error came back inline as `Error-Code: peer_error` with the peer's sentence. A transport
error (`process has exited`) also comes back inline, as `Error-Code: connection_failed`.

So a caller does not have to read the channel to learn the answer. `read <handle> --frame`
is for the frames a peer sends on its own initiative — which is what the event path is for —
and treating a `200` as "only an acknowledgement" makes a caller wait for a frame that is
never coming.

**7. A `url` extension is not connected until `open ext`.** Creating an extension whose
document has a `url` reports `available` and `ls ext` prints an address, but that address is
a bare session with no MCP connection on it — `get <address> mcp tools` answers *"this
session has no mcp connection"*. `open ext <name>` is what dials, and only then does the
address become `<session> mcp:N`. So for http there are two steps, and the second one is
not implied by the first. The stdio form has no such gap: its channel comes up with its
process.

Two smaller traps on the same address. It **contains a space** (`28a54afabae6 mcp:2`), so
anything that parses the third column with `\S+` truncates it to the session and then
fails with a confusing 404 — read the column to the tab, not to the first space. And a
document that sets BOTH `mode = "pipe"` and `url` creates a byte pipe with no process
behind it: `ls ext` then prints an address that never handshakes, and a caller following
the listing sees a peer that "keeps dying between calls".

**8 and 9. `--headers` and `--args` no longer exist.** Both are gone with the rest of the
extension field flags (4a), and their replacements are `--template` and the data forms in
10. What survived them is worth keeping: **`create ext` is not idempotent** — a taken name
answers **409** rather than overwriting, so a self-registering extension `rm ext` first,
which also clears the wreckage of a previous run whose dispose never ran (SIGKILL, crash);
the extensions are `resident`, so nothing else would.

**10. Inline payloads are gone, and the replacement is not what the old error said.**

A JSON object written into a command line is now REFUSED — the line is split into words
before anything reads it, so the quotes that make it JSON are eaten on the way in. The
forms that work:

```
call <h> <tool>                args: [{…}]      one object: the arguments
call <h> <tool> $F             vars: {F: {…}}   named, for one table serving several calls
call <h> <tool>                vars: {…}        implicit: no $ means the table IS the frame
create ext <n> --template $1   args: ["…toml…"]  the same rule for a whole document
```

TWO THINGS THIS COST, both worth knowing.

**The builds are mutually exclusive.** `dist/termcp-dev.exe` built before commit
`943c6198` takes ONLY the inline form and refuses `args:`; HEAD and later take ONLY the
data form and refuse the inline one. So a probe cannot pick one spelling and be done:
`probe/term.mjs` asks for the new form and falls back when the daemon refuses it, and that
shim is the only thing to delete once nothing older is in service. Both refusals are
explicit and name the form they do want, so a caller that guesses still learns the answer
in one turn.

**A running daemon can be newer than its binary file.** The instance on 18765 kept
pid 31604 while its behaviour changed from inline-accepting to inline-refusing — the binary
underneath it had been replaced in place. "Restart to pick up the build" is not a safe
assumption here; check the behaviour, not the timestamp. (This is also why the first
attempt at this migration drew the wrong conclusion: it tested against a daemon that was
older than the source it was reading.)


## Clean up

```bash
rm -rf ~/.termcp/extensions/zz-probe
termcp daemon stop && termcp daemon start
```

The probe installs one extension and touches nothing else. The bridge probes remove their
own extension when they finish (`rm ext zz-bridge`), and `probe:scene` removes the
`zz-scene` folder it created.

## What changed for rc2, and how it was checked

Re-measured against a source build (`go run`), because four things here had been written
from an older daemon:

| was | is | verdict |
| :-- | :-- | :-- |
| #1 `mode` missing ⇒ `probing` for ever | `available`, but a bare session that answers `the frame is not JSON` | worse, not fixed |
| #2 `ext_state` needs a pump | fires for every transition, no attachment needed | **fixed** |
| #2 the peer's own events need a pump | delivered when a reader is active; a frame the peer emits after answering waits for the next call | partly fixed |
| #2a `ls ext` lies about a dead extension | both report `unavailable` | **fixed in termcp** |
| #4 a hand-written folder mounts itself | termcp reconciles it on the first read of it, and pushes `ext_state` | **fixed** |
| #6 `call` answers with a 200 and the result is the next frame | answers with the result, in 60 ms | corrected |
| #8 `--headers` needs quoting | the flag does not exist | obsolete |
| #9 `--args` is greedy | the flag does not exist | obsolete |

`probe:scene` is the end-to-end one: a real dsh plugin inside a termcp extension, mounted
by real dsh, its tool reached by a real model through `term call`.
