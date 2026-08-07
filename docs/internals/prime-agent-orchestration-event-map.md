# Prime Agent 0.7.0 to T3 orchestration event map

Research note for `arisylafeta/t3code#3`. This note uses the installed Prime Agent 0.7.0
documentation, declarations, and source under `/usr/lib/node_modules/prime-agent`, plus T3's
contracts, provider adapters, tests, and orchestration source. It recommends an event mapping; it
does not implement an adapter.

## Decision

Use Prime's JSONL RPC mode as the adapter transport, but define a T3 turn as one accepted Prime
**agent run**, not one Prime `turn_start`/`turn_end` pair. A Prime run starts at `agent_start`, can
contain several model/tool subturns, and ends at `agent_end`. The low-level loop proves that it emits
one `agent_start`, emits another `turn_start` for each subsequent model call, and emits one final
`agent_end` after tool, steering, follow-up, and continuation work is exhausted
(`/usr/lib/node_modules/prime-agent/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:153-165,188-306`).
This matches T3's definition of a turn as one user-to-agent cycle and its rule that completion is
when the session leaves `running` ([glossary.md](./glossary.md),
[projector.ts](../../apps/server/src/orchestration/projector.ts)).

The adapter should allocate the T3 `TurnId` before sending `prompt`, attach it to every translated
event until `agent_end`, and keep Prime's inner `turn_start`/`turn_end` only in `raw` diagnostics.
Prime events have no request or run id, while only RPC responses echo command ids
(`/usr/lib/node_modules/prime-agent/docs/rpc.md:19-25,785-787`). Therefore, exact correlation depends
on one active T3 turn per Prime process plus adapter-owned state.

## Exact mapping

| Prime RPC command or event | T3 request or runtime event | Required translation |
| --- | --- | --- |
| T3 `thread.turn.start` | RPC `prompt { id, message, images }` | Use a normal prompt for a normal T3 turn. The domain command already persists the user message, so ignore Prime's echoed user `message_start`/`message_end`. A successful RPC response means only accepted, queued, or handled, not completed (`/usr/lib/node_modules/prime-agent/docs/rpc.md:42-77`; [provider.ts](../../packages/contracts/src/provider.ts#L67-L85)). |
| `agent_start` | `turn.started` | Emit once for the adapter-owned T3 `TurnId`. Do not emit another T3 start for Prime's inner `turn_start` events. |
| Assistant `message_update` with `text_delta` | `content.delta { streamKind: "assistant_text" }` | Preserve `contentIndex`; use one stable runtime item id for that assistant message. Prime's delta union is defined at `/usr/lib/node_modules/prime-agent/node_modules/@earendil-works/pi-ai/dist/types.d.ts:183-243`; T3's content event is [providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L422-L428). |
| Assistant `message_update` with `thinking_delta` | `content.delta { streamKind: "reasoning_text" }` | Preserve `contentIndex`. Never fold thinking into assistant text. T3 already types reasoning streams, but ingestion currently projects only `assistant_text`, so reasoning remains adapter/log data until ingestion and a client projection consume it ([providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L81-L90), [ProviderRuntimeIngestion.ts](../../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts#L1595-L1641)). |
| Assistant `message_end` | `item.completed { itemType: "assistant_message" }` | Carry final text as fallback detail and retain the Prime stop reason, model, and per-message usage in `data`/`raw`. This closes the message, not the T3 turn. T3 ingestion finalizes assistant messages from this event and again defensively at turn completion ([ProviderRuntimeIngestion.ts](../../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts#L1693-L1809)). |
| `tool_execution_start` | `item.started` | Set `itemId` and `providerItemId` from `toolCallId`; carry `toolName` and `args`. Classify known shell/file/MCP tools when evidence is exact, otherwise use `dynamic_tool_call`. Ignore `toolcall_start/delta/end` for canonical lifecycle to avoid duplicating the later execution event. Prime's execution shape is `/usr/lib/node_modules/prime-agent/node_modules/@earendil-works/pi-agent-core/dist/types.d.ts:379-395`; T3 item types are [providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L104-L132). |
| `tool_execution_update` | `item.updated` | Prime sends an accumulated `partialResult`, not a delta (`/usr/lib/node_modules/prime-agent/docs/rpc.md:896-939`). Store it as replacement data. If text output is also emitted as `command_output` or `file_change_output`, diff it against the prior accumulated value first so T3 receives only the suffix. |
| `tool_execution_end` | `item.completed` | Carry full `result` and `isError`; set status to `completed` or `failed`. Ignore the following tool-result `message_start`/`message_end`, which is the same result emitted again by the loop (`/usr/lib/node_modules/prime-agent/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:655-677`). T3 projects tool items as activities ([ProviderRuntimeIngestion.ts](../../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts#L742-L818)). |
| Assistant stream terminal `error` | `runtime.error` plus eventual `turn.completed` | For reason `error`, emit a classified runtime error and remember failed state. For reason `aborted`, do not emit a runtime error. Prime always finalizes an assistant message and then emits `turn_end` and `agent_end` on normal protocol errors (`/usr/lib/node_modules/prime-agent/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:312-429`). |
| `agent_end { messages }` | `turn.completed` | This is the authoritative T3 completion. Derive `failed` from the final assistant `stopReason: "error"`, `interrupted` when T3 requested the abort, `cancelled` for another abort source, otherwise `completed`. Prime's `agent_end` has no explicit status, so retain the original stop reason in `stopReason`/`raw` ([providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L358-L377)). |
| Usage at `agent_end` | `thread.token-usage.updated` and `turn.completed.usage` | Sum the run's assistant-message usage for the turn. Call RPC `get_session_stats` after the run to obtain session totals and current context usage; use `contextUsage.tokens` as T3 `usedTokens`, not lifetime processed tokens (`/usr/lib/node_modules/prime-agent/docs/rpc.md:540-583`; [providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L309-L331)). Preserve cache-write, cost, and other unmapped values in `modelUsage`/`raw`. |
| T3 `thread.turn.interrupt` | RPC `abort` | Mark adapter state as user-interrupted, send `abort`, then wait for terminal assistant events and `agent_end`; the successful abort response is only acknowledgement (`/usr/lib/node_modules/prime-agent/docs/rpc.md:123-134`). T3's interrupt reactor targets the active provider session ([ProviderCommandReactor.ts](../../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts#L1187-L1208)). |
| Session start/resume | RPC process start plus `get_state` | Store `{ sessionFile, sessionId }` as the opaque T3 `resumeCursor`, with `sessionFile` as the durable resume operand. On restart, launch Prime with that session or issue `switch_session`, then verify `get_state` before returning `ProviderSession`. T3 already passes opaque cursors through session start and turn results ([provider.ts](../../packages/contracts/src/provider.ts#L34-L85)); Prime exposes session identity in `get_state` and accepts session paths in `switch_session` (`/usr/lib/node_modules/prime-agent/docs/rpc.md:159-197,608-624`). |
| Unexpected process/protocol failure | `runtime.error`, failed `turn.completed`, then `session.exited` | Use `runtime.error` for malformed JSON, child failure, or a stream that closes before `agent_end`; use `session.exited` only for process/session lifecycle. Failed RPC commands return one correlated `success:false` response and should fail the adapter request rather than synthesize a successful turn (`/usr/lib/node_modules/prime-agent/docs/rpc.md:1225-1246`). |

`steer` and `follow_up` are not needed for the first Prime adapter slice. They alter delivery inside
an existing run, whereas T3 currently starts a new user turn only when no turn is active. If T3
later exposes mid-turn steering, add an explicit provider operation; do not hide it inside ordinary
`sendTurn`. Prime's ordering semantics are documented at
`/usr/lib/node_modules/prime-agent/docs/rpc.md:55-64,79-121`.

## Approvals and extension UI

Prime RPC has no first-class approval event or response command. Prime's core can run a
`beforeToolCall` hook that blocks a tool and converts the block into an error tool result, but that
hook is inside the Prime process and the generic event stream exposes no pending approval
(`/usr/lib/node_modules/prime-agent/node_modules/@earendil-works/pi-agent-core/dist/types.d.ts:27-35,225-243,350-395`).
An arbitrary extension `confirm` is also not necessarily a tool approval.

Therefore:

- Do not claim support for T3 `approval-required`, `auto-accept-edits`, or `auto` from the stock RPC
  protocol. The first adapter slice should support `full-access` only, or T3 should add a provider
  capability that disables unsupported modes. Faithful approvals require a dedicated first-party
  Prime policy extension or a new Prime protocol event that identifies the tool, arguments,
  decision vocabulary, and request id.
- If such an approval source exists, map it to existing `request.opened` / `request.resolved` and
  `respondToRequest`; do not map generic extension confirmation to approval
  ([providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L430-L442),
  [ProviderAdapter.ts](../../apps/server/src/provider/Services/ProviderAdapter.ts#L71-L87)).

Prime does have a generic extension UI subprotocol. `select`, `confirm`, `input`, and `editor` emit
`extension_ui_request` and wait for a response with the same id. Their exact request and response
unions are `/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-types.d.ts:505-576`, and the behavior
is documented at `/usr/lib/node_modules/prime-agent/docs/rpc.md:1033-1223`.

The minimal T3 change is to reuse the existing `user-input.requested` / `user-input.resolved`
lifecycle and `respondToUserInput` path, but broaden `UserInputRequestedPayload` from only
`questions` to a discriminated union:

```ts
{ kind: "questions", questions: UserInputQuestion[] }
| { kind: "dialog", method: "select", title: string, options: string[], timeout?: number }
| { kind: "dialog", method: "confirm", title: string, message: string, timeout?: number }
| { kind: "dialog", method: "input", title: string, placeholder?: string, timeout?: number }
| { kind: "dialog", method: "editor", title: string, prefill?: string }
```

The response must preserve `{ value }`, `{ confirmed }`, or `{ cancelled: true }` without coercing
them into approval decisions. This is smaller than adding a second pending-request subsystem because
T3 already routes arbitrary answer records through `respondToUserInput`
([providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L444-L469),
[ProviderService.ts](../../apps/server/src/provider/Layers/ProviderService.ts#L801-L832)).

Prime's dialog timeout or abort resolves only inside the process and emits no matching resolution
event (`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-extension-ui-context.js:6-32`). A T3
adapter therefore cannot reliably clear a pending dialog after a Prime-side timeout. The Prime
protocol needs an outbound `extension_ui_resolved` event, or T3 must own the timeout and always send
an explicit cancellation before Prime's timer fires.

Fire-and-forget `notify`, `setStatus`, `setWidget`, `setTitle`, and `set_editor_text` are separate UI
mutations. They are not required for conversational correctness and should remain unsupported in the
minimal slice rather than being misrepresented as user-input requests
(`/usr/lib/node_modules/prime-agent/docs/rpc.md:1037-1054,1126-1199`).

## Minimal T3 contract and runtime delta

The text, tool, error, turn, usage, cancellation, and resume mapping needs no new canonical event
family. The minimum T3 changes are:

1. Register a `prime` driver and add `prime.rpc` to `RuntimeEventRawSource`; provider driver kinds
   are already open slugs, but raw event sources are a closed union
   ([providerInstance.ts](../../packages/contracts/src/providerInstance.ts#L58-L71),
   [providerRuntime.ts](../../packages/contracts/src/providerRuntime.ts#L21-L40)).
2. Broaden the existing user-input request payload with the dialog variants above and preserve the
   Prime response union through `respondToUserInput`. Do not add another pending-request subsystem.
3. Add a provider capability for supported runtime modes, or otherwise constrain Prime to
   `full-access`, so the UI cannot promise approval behavior that stock RPC cannot enforce.
4. Decide whether reasoning is user-visible. If yes, extend ingestion/projection for the existing
   `reasoning_text` stream; if no, emit it only to the provider event log and state that limitation.

Everything else belongs in adapter-local correlation and translation, not in orchestration.

## Unresolved protocol gaps

- **Correlation:** Prime events have no command, run, turn, message, or sequence id. Adapter-local
  correlation is safe only while one T3 turn owns the process. Reconnect/replay cannot prove which
  accepted prompt produced an event.
- **Ambiguous prompt acceptance:** `prompt success:true` conflates started, queued, extension-handled,
  and slash-command-handled input. A handled prompt may never produce `agent_start`/`agent_end`,
  leaving T3 without a terminal signal. Prime needs an acceptance disposition and run id, or the
  adapter must reject extension commands and unsupported intercepted input.
- **Approvals:** stock RPC cannot express T3's pending tool approval or permission modes. A provider
  capability plus a dedicated Prime policy bridge is required before advertising them.
- **Dialog settlement:** Prime-side timeout/abort is silent on stdout, so T3 pending state can become
  stale without an added resolution event or T3-owned cancellation.
- **Reasoning projection:** the canonical event exists, but current T3 ingestion ignores
  `reasoning_text`; client-visible reasoning requires an ingestion/projection decision shared with
  the other providers.
- **Rich results:** Prime tool results can contain images and arbitrary details, while T3 content
  deltas are strings. Opaque item `data` preserves fidelity for later rendering, but the minimal
  client cannot display every result.
- **Resume identity:** `sessionFile` is usable but host-local and Prime exposes no protocol version or
  resumability handshake. A moved/deleted session must fail session start explicitly; fork/tree
  navigation is not equivalent to T3 `rollbackThread` and remains out of scope.

## Evidence boundary

Prime Agent version 0.7.0 is declared in
`/usr/lib/node_modules/prime-agent/package.json:1-4`. All Prime citations above refer to that installed
copy. T3 citations refer to this worktree. Recommendations and gaps are inferences from those two
primary-source surfaces; no adapter behavior is claimed to exist.
