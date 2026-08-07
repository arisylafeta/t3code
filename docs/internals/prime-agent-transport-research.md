# Prime Agent transport and process model

> For maintainers. Decision note for [GitHub issue #2](https://github.com/arisylafeta/t3code/issues/2).

## Decision

Integrate Prime Agent 0.7.0 through its public **RPC mode**, with one RPC subprocess per active T3 thread. Point every subprocess in one T3 environment at a **T3-owned Prime daemon socket**. Prime then supplies a shared supervisor and one client-owned worker process per root session, while T3 continues to own durable thread identity, orchestration, client fanout, and remote access.

```text
web / desktop / mobile
          │ T3 WebSocket RPC
          ▼
T3 server: thread + provider adapter + persisted orchestration events
          │ one LF-framed RPC stdio subprocess per active T3 thread
          ▼
prime-agent --mode rpc ─┐
prime-agent --mode rpc ─┼─ T3-owned local daemon socket ─ supervisor
prime-agent --mode rpc ─┘                                  ├─ worker: root A
                                                          ├─ worker: root B
                                                          └─ worker: root C
```

This is the smallest supported surface that covers Prime-specific persistence metadata and interactive UI. Do not implement the adapter against the daemon socket directly in the first version. Direct daemon integration offers better attachment replay across T3 server restarts, but Prime calls it internal infrastructure and its installed documentation and source even disagree on the protocol generation: the heading says v4, while the wire types say protocol 7/schema revision 13 (`/usr/lib/node_modules/prime-agent/docs/daemon.md:76-95`; `/usr/lib/node_modules/prime-agent/dist/modes/daemon/daemon-protocol.d.ts:17-28`).

The installed package is Prime Agent 0.7.0 (`/usr/lib/node_modules/prime-agent/package.json:1-4`). This note describes that version only.

## Why RPC wins

### Prime's ACP implementation is missing two required capabilities

ACP has the cleanest standard shape for prompting, streaming tools, and cancellation. It launches as `prime-agent --mode acp`, speaks JSON-RPC 2.0 as one newline-delimited message per line on stdio, and supports one session and one active prompt per connection (`/usr/lib/node_modules/prime-agent/docs/acp.md:1-29`). Assistant text, reasoning, tool lifecycle, and shell output arrive as `session/update`; cancellation is `session/cancel` (`/usr/lib/node_modules/prime-agent/docs/acp.md:31-43`, `/usr/lib/node_modules/prime-agent/docs/acp.md:62-71`). These map well to T3's existing ACP runtime.

Prime 0.7.0 does not, however, implement the generic ACP capabilities T3 would need for a complete adapter:

- Prime advertises `loadSession: false` and only `sessionCapabilities.close`; its `session/new` returns a process-local random UUID rather than Prime's durable session file or ID (`/usr/lib/node_modules/prime-agent/dist/modes/acp/acp-mode.js:207-232`, `/usr/lib/node_modules/prime-agent/dist/modes/acp/acp-mode.js:248-278`). A process can be launched with `--resume`, but ACP provides no supported way to discover the new session's durable resume identity.
- Prime enables extension UI only when the app mode is RPC. ACP receives `supportsExtensionUi: false`, so Prime extensions cannot route confirmation or input dialogs through T3 (`/usr/lib/node_modules/prime-agent/dist/main.js:1159-1192`). Prime's ACP handler registers only initialize/new/prompt/close/cancel, not permission or elicitation handlers (`/usr/lib/node_modules/prime-agent/dist/modes/acp/acp-mode.js:207-365`).

T3's generic ACP client can handle `session/request_permission` and `session/elicitation`, but that is only client capability. It does not make Prime emit those requests ([`AcpSessionRuntime.ts`][t3-acp-runtime]). Choose against the installed agent's advertised behavior, not the broader ACP schema.

### RPC exposes the missing state and interaction surface

Launch a fresh thread with paths owned by the T3 environment:

```bash
prime-agent --mode rpc \
  --cwd <thread-worktree> \
  --session-dir <t3-home>/prime-agent/sessions \
  --daemon-socket <t3-home>/prime-agent/daemon.sock
```

Resume it with the same command plus:

```bash
--resume <persisted-session-file-or-id>
```

`--provider`, `--model`, and other provider configuration can be added at process creation. These modes and session options are parsed by the installed CLI (`/usr/lib/node_modules/prime-agent/dist/cli/args.js:40-105`), and Prime documents `--resume` plus JSONL session auto-save (`/usr/lib/node_modules/prime-agent/README.md:203-218`).

RPC is strict LF-framed JSONL on stdin/stdout. Split only on `\n`, optionally strip a trailing `\r`, and do not use Node's generic `readline`, because U+2028 and U+2029 are legal inside JSON strings (`/usr/lib/node_modules/prime-agent/docs/rpc.md:19-36`; `/usr/lib/node_modules/prime-agent/dist/modes/rpc/jsonl.js:1-30`). Responses and events share stdout; command responses carry an optional caller ID, while events do not (`/usr/lib/node_modules/prime-agent/docs/rpc.md:19-25`, `/usr/lib/node_modules/prime-agent/docs/rpc.md:785-808`). Diagnostics remain on stderr because RPC takes over stdout for the protocol (`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-mode.js:18-32`).

The minimum adapter exchange is:

```json
{"id":"state-1","type":"get_state"}
{"id":"turn-<t3-turn-id>","type":"prompt","message":"<user input>"}
{"id":"cancel-<t3-turn-id>","type":"abort"}
```

`get_state` returns both `sessionFile` and `sessionId`; persist the file or ID in T3's provider resume cursor immediately after startup and after any Prime session replacement (`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-mode.js:181-198`). A successful `prompt` response means accepted or queued, not completed; completion must be derived from the later event stream (`/usr/lib/node_modules/prime-agent/docs/rpc.md:42-75`).

RPC streams `agent_start/end`, `turn_start/end`, message lifecycle and text/thinking deltas, plus `tool_execution_start/update/end` keyed by `toolCallId` (`/usr/lib/node_modules/prime-agent/docs/rpc.md:785-939`). `abort` invokes the active connection's abort operation (`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-mode.js:160-180`). On stdin EOF, RPC cancels pending UI, waits for the session to become idle, disposes the connection, and exits; stopping a busy or hung session therefore needs `abort` before graceful EOF, with a bounded captured-PID termination fallback (`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-mode.js:444-468`).

Prime extensions can emit `extension_ui_request` for `select`, `confirm`, `input`, and `editor`; T3 answers with an `extension_ui_response` carrying `value`, `confirmed`, or `cancelled` and the same request ID (`/usr/lib/node_modules/prime-agent/docs/rpc.md:1033-1055`, `/usr/lib/node_modules/prime-agent/docs/rpc.md:1056-1124`, `/usr/lib/node_modules/prime-agent/docs/rpc.md:1201-1223`). Map `confirm` to T3 approval requests and the other dialog methods to structured user input.

## Requirement comparison

| T3 requirement       | ACP subprocess                                              | RPC subprocess                                                  | Direct daemon socket                           | Decision consequence                                                              |
| -------------------- | ----------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| Thread creation      | `session/new`, one per connection                           | CLI creates a session; `new_session` replaces it                | `create` returns an active-session ID          | Spawn one RPC process per T3 thread.                                              |
| Streaming            | Standard `session/update`                                   | Rich Prime message/turn events                                  | Sequenced events plus snapshots                | RPC has enough fidelity; normalize at the adapter boundary.                       |
| Tool activity        | Standard tool calls plus Prime `_meta`                      | Native tool start/update/end                                    | Same native session events                     | RPC preserves Prime tool details without `_meta` extensions.                      |
| Approval/user input  | Prime does not emit ACP permission/elicitation              | Extension UI request/response                                   | Extension UI request/response                  | RPC is the only supported public path, but policy still needs an extension.       |
| Cancellation         | `session/cancel`                                            | `abort`                                                         | `abort`, admission cancellation, kill          | RPC covers active-turn cancellation.                                              |
| Persistence/resume   | CLI resume exists, but ACP exposes no durable identity/load | `get_state.sessionFile/sessionId` plus CLI `--resume`           | Resident identity, attach snapshots, cursors   | Persist the RPC state in T3's existing resume cursor.                             |
| Crash recovery       | Process restart from transcript                             | Daemon-backed worker recovery; restart frontend from transcript | Worker recovery plus reconnect/replay/snapshot | RPC gets worker recovery, but not daemon replay metadata.                         |
| Concurrent sessions  | One process per session                                     | One process per T3 thread                                       | One socket can route many active-session IDs   | Prefer explicit process ownership for v1.                                         |
| Process isolation    | Separate frontend; daemon still backs runtime by default    | Separate frontend and one daemon worker/root                    | One worker/root                                | Lifecycle isolation only; all run as the same OS user.                            |
| Remote/multi-surface | Local stdio                                                 | Local stdio                                                     | Local socket                                   | Keep every Prime transport server-side behind T3's authenticated WebSocket layer. |

## Process and persistence ownership

Prime 0.7.0 automatically uses its daemon for normal RPC and ACP launches. The CLI creates a daemon connection with `clientOwned: true`, then runs RPC or ACP over that connection; only RPC asks the daemon for extension UI (`/usr/lib/node_modules/prime-agent/dist/main.js:1144-1192`). Sharing a dedicated `--daemon-socket` therefore gives T3 one supervisor without making T3 depend on the daemon wire protocol.

Prime documents one worker per active root tree. A worker crash affects one root and is retried after 250 ms, 1 second, and 5 seconds; the supervisor can be replaced and adopt live workers (`/usr/lib/node_modules/prime-agent/docs/daemon.md:29-41`). Persisted JSONL paths are protected by process-safe leases, preventing concurrent writers (`/usr/lib/node_modules/prime-agent/docs/daemon.md:57-66`). These are meaningful lifecycle guarantees.

They are not full RPC transport recovery. RPC and JSON modes explicitly do not expose daemon greetings, envelopes, snapshots, or connection metadata (`/usr/lib/node_modules/prime-agent/docs/daemon.md:76-95`). The stronger daemon behavior, including generation/sequence cursors, attach snapshots, command journals, and uncertain-result reporting, is only available to a direct daemon client (`/usr/lib/node_modules/prime-agent/docs/daemon.md:97-103`, `/usr/lib/node_modules/prime-agent/docs/daemon.md:133-142`). If the RPC frontend or T3 server dies, restart from the persisted Prime transcript and mark any in-flight turn interrupted or uncertain; never replay it automatically.

T3 already persists provider `resumeCursor` and runtime payload by thread ([`ProviderSessionRuntime.ts`][t3-provider-runtime]) and recovers a missing live adapter session by calling `startSession` with that cursor ([`ProviderService.ts`][t3-provider-service]). The Prime adapter should store `{ sessionFile, sessionId }` there and keep T3's event-sourced thread as the product record. Prime's transcript is provider continuation state, not a replacement for T3's projection.

Keep the Prime socket local. Prime describes its daemon transport as local rather than a final remote gateway (`/usr/lib/node_modules/prime-agent/dist/modes/daemon/daemon-protocol.d.ts:17-23`). T3 clients already dispatch provider-facing commands through orchestration and receive normalized thread events ([`providers.md`][t3-providers]); web and mobile connectivity, retries, and environment scoping belong to T3's shared connection runtime ([`connection-runtime.md`][t3-connection]).

## Limitations and unresolved risks

- **Permission policy is not built in.** RPC transports extension dialogs, but Prime's permission gates are examples of extension behavior, not a default tool approval system (`/usr/lib/node_modules/prime-agent/docs/extensions.md:9-24`, `/usr/lib/node_modules/prime-agent/docs/extensions.md:57-74`). T3 must supply or require a Prime extension that enforces T3 runtime modes before advertising approvals or read-only/safe execution.
- **Prime process isolation is not a sandbox.** Model-generated IPython and project commands run with the worker's OS permissions (`/usr/lib/node_modules/prime-agent/docs/rlm.md:141-143`). A T3 `runtimeMode` label alone cannot constrain Prime.
- **RPC loses daemon replay metadata.** A worker can recover underneath the frontend, but a frontend/server crash falls back to transcript resume. In-flight external side effects remain uncertain and must not be replayed.
- **Client-owned cleanup can race restart.** After unexpected RPC client loss, Prime gives client-owned workers a bounded cleanup grace period (`/usr/lib/node_modules/prime-agent/docs/daemon.md:43-55`). A quick T3 restart may encounter the persisted-session lease until cleanup finishes; this needs a focused recovery test.
- **Tool progress is cumulative.** `tool_execution_update.partialResult` contains accumulated output, not a delta (`/usr/lib/node_modules/prime-agent/docs/rpc.md:896-939`). The adapter must replace/diff it and avoid forwarding repeatedly growing payloads over T3 WebSockets.
- **Events have no request ID.** One process per thread and T3's single-active-turn rule provide correlation, but queued steer/follow-up behavior and extension-triggered LLM work need explicit tests.
- **Daemon compatibility is version-sensitive.** A T3-owned socket avoids colliding with a user's normal Prime daemon, but package upgrades still require stale-daemon detection and scoped replacement. Direct daemon integration should be reconsidered only if seamless T3-server restart and cursor replay become hard requirements.

## Validation required before implementation is complete

The adapter follow-up should prove: fresh start and resume cursor capture; transcript resume after server restart; text/reasoning/tool normalization; confirmation and structured-input round trips through a policy extension; abort during model streaming and tool execution; EOF/forced cleanup; worker crash and frontend crash behavior; cumulative-output handling; and two concurrent threads sharing one T3-owned daemon socket.

[t3-acp-runtime]: ../../apps/server/src/provider/acp/AcpSessionRuntime.ts
[t3-provider-runtime]: ../../apps/server/src/persistence/ProviderSessionRuntime.ts
[t3-provider-service]: ../../apps/server/src/provider/Layers/ProviderService.ts
[t3-providers]: ./providers.md
[t3-connection]: ./connection-runtime.md
