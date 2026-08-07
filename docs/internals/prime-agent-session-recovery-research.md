# Prime Agent session identity and deterministic recovery

Research note for `arisylafeta/t3code#5`. It applies to the installed Prime Agent 0.7.0 and the
already-selected topology: one Prime RPC subprocess per active T3 thread, with one Prime agent run
mapped to one T3 turn. This note defines adapter behavior; it does not implement it.

## Decision

T3 owns the durable binding and treats Prime session identity as a versioned, opaque resume cursor.
Prime owns the transcript file. A live adapter context additionally carries a non-persisted process
generation that fences every callback from prior children.

```ts
type PrimeResumeCursorV1 = {
  readonly version: 1;
  readonly sessionId: string;
  readonly sessionFile: string;
};
```

Do not put a T3 thread id, turn id, process id, daemon socket, cwd, model, or runtime mode in this
cursor. Those values already belong to the persisted T3 provider binding or current start request.
Duplicating them would create two authorities. T3 already persists an opaque `resumeCursor` alongside
the provider instance binding and runtime payload
(`packages/contracts/src/provider.ts:34-64`,
`apps/server/src/provider/Layers/ProviderSessionDirectory.ts:60-83,103-148`).

Decode the cursor with an Effect schema. Require `version === 1`, non-empty strings, an absolute
`sessionFile`, and a canonical path beneath the configured Prime session directory. Reject unknown
versions and paths outside that directory. Never pass an unvalidated persisted value to
`--resume` or `switch_session`.

## Startup and resume protocol

For a new T3 thread:

1. Reserve the T3 `threadId` in this adapter instance and allocate a fresh process generation.
2. Launch Prime RPC with the thread cwd, the environment-owned session directory and daemon socket,
   and no `--resume` operand.
3. Send correlated `get_state`; require a non-streaming state with non-empty `sessionFile` and
   `sessionId`.
4. Canonicalize and validate the returned file path, publish `session.started`, and return a ready
   `ProviderSession` carrying `PrimeResumeCursorV1`.

For a persisted T3 binding:

1. Decode and validate the cursor before launching.
2. Launch with `--resume <sessionFile>`; prefer the file over the id because the file is exact and
   Prime ids may be resolved by prefix (`/usr/lib/node_modules/prime-agent/docs/sessions.md:38-40`).
3. Send `get_state` and require exact `sessionId` equality plus canonical `sessionFile` equality.
4. Require `isStreaming === false`, no queued steering/follow-up actions, and no unfinished action.
   A busy recovered session is indeterminate: fail recovery and do not attach or replay.
5. Only after verification replace the registry entry and emit `session.started`/configured state.

Prime exposes both identity values and streaming/action state through `get_state`
(`/usr/lib/node_modules/prime-agent/docs/rpc.md:159-190`). T3's provider service already prefers a
matching persisted cursor and cwd during start and recovery
(`apps/server/src/provider/Layers/ProviderService.ts:522-632`). The Prime adapter must make the
verification atomic from the caller's perspective: an unverified child is never visible through
`hasSession` or `listSessions`.

## Live state machine

```text
absent
  -> connecting(generation)
  -> ready(cursor)
  -> running(turnId, accepted=false)
  -> running(turnId, accepted=true)
  -> cancelling(turnId)
  -> ready(updated cursor)
  -> stopping
  -> closed

connecting/running/cancelling/stopping -> failed -> absent
```

T3's wire session statuses remain `connecting`, `ready`, `running`, `error`, and `closed`
(`packages/contracts/src/provider.ts:26-50`). `cancelling`, `stopping`, acceptance, and generation
are adapter-local states; do not widen the public session contract for them.

## Invariants

- One adapter instance owns at most one live context for a T3 `threadId`.
- A context is permanently bound to one provider instance, cwd, Prime session file/id pair, and
  process generation.
- One Prime RPC process has at most one active T3 turn. T3 does not use `steer` or `follow_up` for
  ordinary turns.
- Every asynchronous handler captures `{ threadId, generation }`. Turn-scoped handlers also capture
  `turnId`. Before mutating state or emitting a canonical event, compare both values with the current
  registry entry and active turn. A mismatch is a stale callback and is ignored after diagnostic
  logging.
- A correlated command response settles only that command. Prime events have no id
  (`/usr/lib/node_modules/prime-agent/docs/rpc.md:19-25,785-788`), so serialization plus generation
  fencing is the event-correlation mechanism.
- `agent_start` starts the already-allocated T3 turn; `agent_end` is its only successful terminal
  boundary (`/usr/lib/node_modules/prime-agent/docs/rpc.md:810-827`). Inner Prime `turn_end` events
  never complete a T3 turn.
- A cursor is updated only from a successful `get_state` associated with the current generation.

## Turn acceptance and completion

`sendTurn` allocates and installs the T3 `turnId` before sending a correlated `prompt`. If the
response is `success:false`, remove the active turn and fail the request without emitting a
successful start. If it is `success:true`, mark the turn accepted but do not report completion:
Prime explicitly says success can mean accepted, queued, or handled, and later failures arrive only
on the event stream (`/usr/lib/node_modules/prime-agent/docs/rpc.md:42-75`).

After acceptance:

- `agent_start` emits `turn.started` once.
- Assistant/tool events are accepted only for the current generation and turn.
- `agent_end` emits one terminal `turn.completed`, then a correlated `get_state` refreshes the cursor
  and returns the context to ready.
- EOF, malformed JSON, child exit, or timeout before `agent_end` emits `runtime.error`, completes the
  turn as failed unless a T3 cancellation was active, emits `session.exited`, and removes the context.

Never automatically replay an accepted prompt. Its tool side effects may already have happened, and
RPC has no run id or replay offset. Recovery restores the transcript for a later user instruction;
it does not reconstruct the in-flight run.

## Cancellation and shutdown

`interruptTurn(threadId, turnId?)` validates the optional id against the active turn, changes local
state to cancelling, and sends correlated `abort`. The successful abort response is acknowledgement
only (`/usr/lib/node_modules/prime-agent/docs/rpc.md:123-134`). Continue draining until the terminal
assistant error/aborted message and `agent_end`; complete the T3 turn as `interrupted` when T3 asked
for cancellation. If the child exits or the drain timeout expires first, terminate only that exact
child and still settle the turn as interrupted, with a diagnostic runtime error for the lost tail.

`stopSession` first fences the context by removing or advancing its generation, resolves pending
approval/user-input waits as cancelled, requests abort when a run is active, then closes stdin and
the child scope. Events racing after the fence cannot mutate the replacement session. `stopAll`
iterates captured contexts; it never uses process-name matching.

## Server and provider restart rules

- Provider-service recovery is allowed only from a binding whose provider instance matches the
  adapter being routed. Existing routing performs that lookup before calling `startSession`
  (`apps/server/src/provider/Layers/ProviderService.ts:440-485`).
- A T3 server restart creates a new process generation and performs the resume handshake above.
- A provider config reload closes only contexts owned by that provider instance. New children use
  the new binary, environment, socket, and session-directory settings.
- A missing/moved session file, identity mismatch, busy resumed state, incompatible Prime version,
  or rejected resume is an explicit recovery error. Keep the persisted cursor for diagnosis; do not
  silently create a blank Prime session under the old T3 thread.
- A daemon worker recovery is transparent only while the same RPC frontend stream remains valid. If
  stdout closes, use the ordinary failed-session path; do not infer successful daemon replay.

## Focused behavioral tests

Test through `ProviderAdapter`, with an in-memory Prime RPC process adapter supplying scripted JSONL
and exact child termination:

1. New start returns cursor v1 only after `get_state` and is not visible while connecting.
2. Resume rejects malformed/unknown cursors, traversal/out-of-root files, missing files, mismatched
   state identity, and a streaming/queued state.
3. Resume accepts an exact idle identity and preserves T3 thread/provider-instance ownership.
4. A prompt response succeeds before events, but the T3 turn remains running until `agent_end`.
5. A rejected prompt creates no accepted turn; an accepted prompt followed by EOF fails once and is
   never replayed after recovery.
6. Inner Prime `turn_end` does not complete the T3 turn; `agent_end` completes it exactly once and
   refreshes the cursor.
7. Abort acknowledgement alone does not settle interruption; terminal events do. Timeout/exit after
   abort settles interrupted and removes the session.
8. Replacing a context while old events are queued proves generation and turn-id fencing: no stale
   content, tool, approval, cursor, or completion reaches the new session.
9. Two T3 threads sharing a daemon socket have distinct RPC children, cursors, active turns, and
   event delivery.
10. `stopSession` and `stopAll` cancel pending UI waits, close exact child scopes, and leave sibling
    provider instances untouched.

The deterministic rule is simple: T3 may resume a proven idle Prime transcript, but it never guesses
the outcome of an in-flight run.
