# Prime Agent client capabilities research

Implementation note for `arisylafeta/t3code#6`. This is a read-only research result for the
installed Prime Agent 0.7.0 and this T3 worktree. The decisions below are cross-checked against the
checked-in T3 contracts, UI, tests, Prime's installed first-party docs/source, and the adjacent
transport, event-map, and config-health notes.

## Answer

Prime should be a normal provider instance behind T3's existing server-owned RPC boundary. No
desktop UI fork is needed: desktop loads the web client in an Electron window (the desktop package
contains shell/backend/IPC code, while the web package owns the composer and settings UI;
`apps/desktop/src/window/DesktopWindow.ts:1-100`, `apps/web/src/components/chat/ChatComposer.tsx:1-105`).
No mobile provider fork is needed either: mobile already renders provider/model/runtime controls,
pending approvals, and pending user input from the shared server snapshot and typed commands
(`apps/mobile/src/features/threads/ThreadRouteScreen.tsx:737-790`,
`apps/mobile/src/state/use-thread-composer-state.ts:272-320`). Mobile needs a small filtering change
in its existing options menu, not a Prime-specific screen.

The client-relevant Prime implementation is:

1. Keep the already decided topology: one `prime-agent --mode rpc` subprocess per active T3
   thread, all using one T3-owned Prime daemon socket per isolated environment. The daemon socket
   stays server-side; web, desktop, and mobile continue to use T3 WebSocket RPC
   (`/root/.hermes/projects/t3code-research-prime-transport/docs/internals/prime-agent-transport-research.md:5-23`,
   `/root/.hermes/projects/t3code-research-prime-config-health/docs/internals/prime-agent-config-health-research.md:6-14`).
2. Preserve the decided event map: T3 owns the turn id; `agent_start`/`agent_end` delimit one T3
   turn; inner Prime turns stay raw; text, thinking, tool lifecycle, usage, abort, and resume use
   existing runtime event families (`/root/.hermes/projects/t3code-research-prime-event-map/docs/internals/prime-agent-orchestration-event-map.md:8-43`).
3. Register Prime through the existing provider-instance envelope. Driver kinds and instance ids
   are open validated slugs, and the envelope already carries display metadata, enabled state,
   environment overrides, and opaque driver config (`packages/contracts/src/providerInstance.ts:40-56`,
   `packages/contracts/src/providerInstance.ts:58-83`, `packages/contracts/src/providerInstance.ts:115-139`).
4. Add one optional typed capability to `ServerProvider`: `supportedRuntimeModes?: RuntimeMode[]`
   (or the equivalent named `runtimeModes`). It is additive and absent means “all modes” for old
   providers/old servers. Prime reports only modes its policy bridge actually enforces. The client
   filters choices from this list but retains the persisted thread value for compatibility.
5. Broaden the existing typed user-input request payload with a dialog discriminant for Prime's
   `select`, `confirm`, `input`, and `editor`; do not add another pending-request subsystem. The
   existing `respondToUserInput` path already transports arbitrary answer records
   (`packages/contracts/src/providerRuntime.ts:430-469`,
   `packages/client-runtime/src/state/threadCommands.ts:159-177`).

## What already presents Prime without forks

| Prime concern                                       | Existing T3 contract/component                                                                                                                                                                                                                                                                                                                                                                                                                | Reuse decision                                                                                                                                                                                                                                   |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Provider identity and multiple configured instances | `ProviderDriverKind`, `ProviderInstanceId`, `ProviderInstanceConfig` (`packages/contracts/src/providerInstance.ts:58-139`)                                                                                                                                                                                                                                                                                                                    | Add `prime` to the server registry and web provider metadata. No new top-level setting.                                                                                                                                                          |
| Health, auth, availability, model inventory         | `ServerProvider` and `ServerProviderModel` (`packages/contracts/src/server.ts:64-74`, `packages/contracts/src/server.ts:161-197`)                                                                                                                                                                                                                                                                                                             | Return the normal snapshot. Keep Prime model/provider ids exact in `slug`; use existing `capabilities.optionDescriptors` for thinking.                                                                                                           |
| Model selection                                     | `ModelSelection` carries `instanceId`, model, and typed option selections (`packages/contracts/src/model.ts:46-53`, `packages/contracts/src/orchestration.ts:78-116`); web instance projection and picker are instance-scoped (`apps/web/src/providerInstances.ts:152-181`, `apps/web/src/modelSelection.ts:189-227`, `apps/web/src/components/chat/ProviderModelPicker.tsx:1-90`)                                                            | Prime gets a normal model picker entry and isolated model list. Do not special-case desktop/mobile.                                                                                                                                              |
| Composer dispatch                                   | `ProviderSendTurnInput` already carries model selection and interaction mode (`packages/contracts/src/provider.ts:67-78`); web composer passes the selected instance/model/options (`apps/web/src/components/chat/ChatComposer.tsx:906-953`)                                                                                                                                                                                                  | Adapter translates the existing selection into Prime `prompt`/model/thinking state.                                                                                                                                                              |
| Runtime mode storage and commands                   | Closed-but-shared `RuntimeMode` values and thread commands already exist (`packages/contracts/src/orchestration.ts:118-139`, `packages/contracts/src/orchestration.ts:666-680`); web and mobile drafts preserve them (`apps/web/src/composerDraftStore.ts:276-293`, `apps/mobile/src/state/use-composer-drafts.ts:44-81`)                                                                                                                     | Add capability filtering, not a new mode type.                                                                                                                                                                                                   |
| Web runtime controls                                | One `runtimeModeConfig` and one footer/compact menu render all four modes (`apps/web/src/components/chat/ChatComposer.tsx:232-258`, `apps/web/src/components/chat/ChatComposer.tsx:299-391`, `apps/web/src/components/chat/CompactComposerControlsMenu.tsx:15-76`)                                                                                                                                                                            | Make the option list a filtered function of the selected provider snapshot.                                                                                                                                                                      |
| Mobile runtime controls                             | Existing expanded composer has a typed model/config menu and four runtime subactions (`apps/mobile/src/features/threads/ThreadComposer.tsx:584-692`, `apps/mobile/src/features/threads/ThreadComposer.tsx:838-873`)                                                                                                                                                                                                                           | Filter the existing `subactions`; keep it compact and safe for narrow screens.                                                                                                                                                                   |
| Approval UI                                         | Web uses `PendingApproval`, derives open/resolved requests, and exposes cancel/decline/accept-for-session/accept (`apps/web/src/session-logic.ts:108-119`, `apps/web/src/session-logic.ts:380-434`, `apps/web/src/components/chat/ComposerPendingApprovalActions.tsx:5-53`). Mobile has the same three allow/decline actions (`apps/mobile/src/lib/threadActivity.ts:15-26`, `apps/mobile/src/features/threads/PendingApprovalCard.tsx:7-59`) | Reuse the cards. Add a typed “tool” request kind or a stable Prime tool detail mapping so the card does not lie that an opaque IPython call is a command/file edit.                                                                              |
| Structured user input                               | Web and mobile already derive pending questions, retain drafts, support select/custom answers, and submit through the same command (`apps/web/src/session-logic.ts:436-533`, `apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx:20-227`, `apps/mobile/src/features/threads/PendingUserInputCard.tsx:8-108`)                                                                                                                      | Add a dialog renderer branch to the existing pending-input surface. Preserve `value`, `confirmed`, and `cancelled` as typed answer fields.                                                                                                       |
| Runtime event presentation                          | Canonical item types already include `dynamic_tool_call`, `reasoning`, and `plan`; content streams include assistant, reasoning, plan, command, and file-change output (`packages/contracts/src/providerRuntime.ts:81-132`)                                                                                                                                                                                                                   | Normalize Prime tools to `dynamic_tool_call` unless exact evidence supports another type. Keep unknown/rich result data opaque.                                                                                                                  |
| Mobile shell/remote behavior                        | Thread route renders from server snapshots and passes requests/composer callbacks into one detail screen (`apps/mobile/src/features/threads/ThreadRouteScreen.tsx:737-790`)                                                                                                                                                                                                                                                                   | No Prime-specific navigation, native module, or shell. Pending UI remains opaque/scroll-safe native cards (`apps/mobile/src/features/threads/PendingApprovalCard.tsx:16-31`, `apps/mobile/src/features/threads/PendingUserInputCard.tsx:26-37`). |

## Runtime modes: declaration, filtering, and the safety boundary

T3's four values are `approval-required`, `auto-accept-edits`, `auto`, and `full-access`
(`packages/contracts/src/orchestration.ts:118-125`). Stock Prime 0.7.0 does not have a T3-compatible
operation taxonomy. Its default active tool set is one tool, `ipython`, both in system-prompt
construction and session setup (`/usr/lib/node_modules/prime-agent/dist/core/system-prompt.js:18-22`,
`/usr/lib/node_modules/prime-agent/dist/core/agent-session.js:6895-6904`). Prime documents that this
single persistent kernel reads/edits files, runs project commands, and invokes skills
(`/usr/lib/node_modules/prime-agent/docs/quickstart.md:74-80`,
`/usr/lib/node_modules/prime-agent/docs/rlm.md:29-51`). Therefore a stock `tool_call` for `ipython`
contains a Python program that may mix reads, edits, shell commands, and arbitrary code; it cannot
reliably classify “edits” versus “other actions” before execution. A label saying
`auto-accept-edits` would be false.

The minimal capability contract should be:

```ts
supportedRuntimeModes?: RuntimeMode[]; // absent = legacy/all modes
```

Prime 0.7.0 with the required T3-owned policy extension should initially advertise:

```ts
["approval-required", "full-access"];
```

Do not advertise `auto-accept-edits` unless a future Prime tool protocol exposes an exact operation
classification. Do not advertise `auto` while the bridge cannot prove a safe/routine category.
The server adapter must also validate the mode, because client filtering is presentation only: an
unsupported persisted or forged mode must fail closed to `approval-required` (and emit a
configuration warning) rather than silently granting access. If a user has an old persisted
unsupported mode, display the current thread value as “unsupported for Prime; using supervised
execution” and offer only the supported replacements. Never rewrite the stored global enum.

The bridge is a T3-owned Prime extension loaded into every RPC process. Prime's extension API fires
`tool_call` before execution and allows a handler to block with `{ block: true, reason }`
(`/usr/lib/node_modules/prime-agent/docs/extensions.md:674-705`;
`/usr/lib/node_modules/prime-agent/dist/core/agent-session.js:603-623`). For each tool call it should:

- `full-access`: allow without prompting;
- `approval-required`: emit a T3 request and await a response; only an explicit allow continues;
- any unknown mode, malformed tool input, bridge error, timeout, missing UI response, or declined
  response: block the tool and return a safe reason;
- `accept`: allow this call;
- `acceptForSession`: record the session-level allow in the extension/adaptor state and allow later
  equivalent calls;
- `decline`: return `{ block: true }`;
- `cancel`: abort/block the current request and let T3 interrupt the turn when appropriate.

This is a fail-closed policy bridge, not a sandbox: Prime explicitly says IPython and project
commands run with worker OS permissions (`/usr/lib/node_modules/prime-agent/docs/rlm.md:139-143`).
The four T3 decisions are already typed (`packages/contracts/src/orchestration.ts:133-141`) and
already rendered on both clients (`apps/web/src/components/chat/ComposerPendingApprovalActions.tsx:21-51`,
`apps/mobile/src/features/threads/PendingApprovalCard.tsx:32-55`).

## Prime RPC extension UI to T3 user input

Prime RPC's extension UI is the correct transport for the bridge. Dialog requests are emitted on
stdout and block until a matching response arrives; the exact methods are `select`, `confirm`,
`input`, and `editor` (`/usr/lib/node_modules/prime-agent/docs/rpc.md:1033-1054`). The installed
wire union is explicit: request fields are method-specific and responses are `{ value }`,
`{ confirmed }`, or `{ cancelled: true }` (`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-types.d.ts:505-576`,
`/usr/lib/node_modules/prime-agent/docs/rpc.md:1056-1124`,
`/usr/lib/node_modules/prime-agent/docs/rpc.md:1201-1223`).

Use one additive discriminated payload in the existing runtime contract:

```ts
type UserInputRequestedPayload =
  | { kind: "questions"; questions: UserInputQuestion[] }
  | { kind: "dialog"; method: "select"; title: string; options: string[]; timeout?: number }
  | { kind: "dialog"; method: "confirm"; title: string; message: string; timeout?: number }
  | { kind: "dialog"; method: "input"; title: string; placeholder?: string; timeout?: number }
  | { kind: "dialog"; method: "editor"; title: string; prefill?: string };
```

The T3 adapter maps Prime `extension_ui_request` to `user-input.requested` and maps the selected
answer back to the matching Prime request id. `select` renders a single-choice option list;
`confirm` renders the existing approval-like yes/no row but resolves as `{ confirmed: boolean }`,
not as an approval decision; `input` renders one text field; `editor` renders a multiline text
field. Cancel is `{ cancelled: true }`. Do not coerce all dialogs into `ProviderApprovalDecision`.
The current question contract already has safe text/option fields and multi-select semantics
(`packages/contracts/src/providerRuntime.ts:444-469`), while the existing response command accepts
an arbitrary typed record (`packages/contracts/src/orchestration.ts:1127-1139`).

For mobile, keep the current opaque card and add a dialog branch with `TextInput`, bounded option
chips, and a full-width submit/cancel action. Do not render arbitrary Prime UI/custom widgets:
Prime documents `custom()` as unavailable/degraded in RPC and identifies the serializable dialog
methods as the supported surface (`/usr/lib/node_modules/prime-agent/docs/rpc.md:1037-1054`). This
keeps narrow phones safe and gives remote clients identical semantics.

T3 must own the timeout/cancellation race. Prime says a dialog timeout auto-resolves inside the
agent and the client does not need to track it (`/usr/lib/node_modules/prime-agent/docs/rpc.md:1039-1042`),
but the adapter cannot infer that resolution from a later generic event. Keep the pending request
until T3 sends an explicit cancellation or receives a response; test timeout/abort so a stale card
cannot block the thread. The existing stale-request cleanup behavior is the right compatibility
pattern (`apps/web/src/session-logic.ts:421-428`, `apps/web/src/session-logic.ts:521-527`).

## Model, thinking, plan, reasoning, and opacity

Prime's model options support provider/model patterns and an optional `:<thinking>` suffix; its CLI
also exposes `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`
(`/usr/lib/node_modules/prime-agent/docs/usage.md:202-212`). Prime's extension API exposes a typed
thinking level that is clamped to model capabilities (`/usr/lib/node_modules/prime-agent/docs/extensions.md:1524-1531`).
Map this to the existing `ModelCapabilities.optionDescriptors` select descriptor
(`packages/contracts/src/model.ts:7-44`, `packages/contracts/src/model.ts:125-128`) with stable option
id `thinking` (or `reasoning` if the adapter convention standardizes on that id). Preserve exact
Prime provider/model identity in the model slug; do not parse provider names in the clients.

Prime's RPC stream has distinct `thinking_delta` and `text_delta` events, and the decided event map
already maps them to T3 `reasoning_text` and `assistant_text`
(`/root/.hermes/projects/t3code-research-prime-event-map/docs/internals/prime-agent-orchestration-event-map.md:30-34`).
T3 already types reasoning and plan streams, but ingestion currently forwards assistant text only
(`packages/contracts/src/providerRuntime.ts:81-90`, `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts:1595-1641`).
For the first client slice, keep Prime reasoning opaque/raw unless the shared ingestion/projection
change is deliberately made for every provider; do not create a Prime-only reasoning renderer.
When the shared projection is enabled, existing timeline components can consume the canonical
`reasoning` item; otherwise clients should show no misleading “thinking” badge.

Plan mode is not a Prime native RPC capability. Prime's installed example implements it as an
extension that changes active tools, injects plan context, and blocks disallowed tool calls
(`/usr/lib/node_modules/prime-agent/examples/extensions/plan-mode/index.ts:38-89`,
`/usr/lib/node_modules/prime-agent/examples/extensions/plan-mode/index.ts:121-182`). The T3 adapter
can preserve `ProviderInteractionMode = "plan" | "default"` (`packages/contracts/src/orchestration.ts:126-128`)
and load a T3-owned plan extension, but plan enforcement must be explicit in that extension. If the
extension is absent or cannot confirm its active state, the adapter should expose the normal
interaction toggle only when the snapshot says it is supported (`ServerProvider.showInteractionModeToggle`,
`packages/contracts/src/server.ts:161-190`; `apps/web/src/providerModels.ts:49-54`) and otherwise hide
it. The web and mobile controls already support both values.

Tool results may contain arbitrary details and images. T3's canonical content delta is string-only,
while item lifecycle payloads have opaque `data` (`packages/contracts/src/providerRuntime.ts:406-428`).
Keep rich Prime result data in `item.completed.data`/raw, render only safe text in the first client,
and never invent a client-specific rich-result component. Prime's cumulative tool progress must be
replaced/diffed by the adapter before crossing the T3 WebSocket
(`/usr/lib/node_modules/prime-agent/docs/rpc.md:896-939`).

## Minimal change list by surface

### Shared contracts/runtime

- Add `prime.rpc` to the closed raw-source union (`packages/contracts/src/providerRuntime.ts:21-40`).
- Add optional `ServerProvider.supportedRuntimeModes` (`packages/contracts/src/server.ts:161-197`),
  with old-client/old-server decode compatibility.
- Add a dialog discriminant to the existing user-input requested/resolved payloads; preserve the
  Prime response shape. Add a typed tool approval kind if the generic `command`/`file-change`
  labels would be inaccurate (`packages/contracts/src/providerRuntime.ts:430-469`).
- Keep existing `RuntimeMode`, `ProviderApprovalDecision`, `ProviderInteractionMode`, model option,
  item lifecycle, and turn event types.

### Web

- Add Prime's label/icon/settings schema to the browser-safe provider definition list
  (`apps/web/src/components/settings/providerDriverMeta.ts:16-70`); generic settings form fallback
  already handles unknown/opaque configs (`apps/web/src/components/settings/ProviderSettingsForm.tsx:1-90`).
- Make `runtimeModeOptions` provider-aware in both the full footer and compact menu; derive by exact
  instance id, not driver kind. Keep a visible compatibility label for a persisted unsupported
  value, but disable it as a new choice.
- Add the Prime dialog branch to the existing pending user-input panel and a tool label/details
  branch to approval. Existing request derivation, response commands, and focused tests are the
  right seams (`apps/web/src/session-logic.ts:380-533`, `apps/web/src/components/chat/ComposerPendingApprovalPanel.tsx:9-47`,
  `apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx:20-227`).

### Mobile

- Use the exact selected `instanceId` snapshot to filter the current `optionsMenuActions` runtime
  subactions (`apps/mobile/src/features/threads/ThreadComposer.tsx:613-660`), and guard the handler
  against unsupported values (`apps/mobile/src/features/threads/ThreadComposer.tsx:674-691`).
- Extend the existing pending cards for dialog input; keep opaque native surfaces, bounded text,
  and no custom Prime widget passthrough (`apps/mobile/src/features/threads/PendingApprovalCard.tsx:16-59`,
  `apps/mobile/src/features/threads/PendingUserInputCard.tsx:26-108`).
- No new navigation, native module, or background behavior. The route already supplies all required
  callbacks and snapshots (`apps/mobile/src/features/threads/ThreadRouteScreen.tsx:750-790`).

### Desktop

- No desktop fork. Verify the web renderer receives the same additive contract and that Electron's
  server/backend lifecycle does not expose Prime's local daemon socket. Existing desktop tests cover
  window/shell behavior; the new behavior belongs in web/client-runtime tests, not Electron IPC.

## Compatibility behavior

- Old clients ignore optional `supportedRuntimeModes` and dialog payloads only if they never receive a
  Prime request; the Prime adapter must not start a dialog-capable mode against an old client without
  a negotiated compatible UI path. Fail closed to approval-required or reject the turn with a clear
  provider error.
- Old snapshots without `supportedRuntimeModes` keep existing behavior. New Prime snapshots include
  the list; clients filter it.
- A persisted Prime mode that is not supported remains in thread history and is never silently
  rewritten. The adapter executes supervised or rejects, and the UI explains the fallback.
- A missing bridge, malformed `tool_call`, unknown tool, absent response, timeout, declined decision,
  or client disconnect blocks the tool. Never treat a generic Prime `confirm` as an approval unless
  it is emitted by the T3-owned policy extension with the tool request correlation.
- `acceptForSession` is scoped to the Prime session/T3 thread, not the provider instance globally.
- Prime `agent_end`, not RPC `prompt success`, closes the T3 turn; an accepted prompt must not be
  replayed automatically after a process failure (`/root/.hermes/projects/t3code-research-prime-event-map/docs/internals/prime-agent-orchestration-event-map.md:39-43`,
  `/usr/lib/node_modules/prime-agent/docs/rpc.md:42-77`).
- Model/thinking options that Prime cannot prove are supported are omitted, not presented as
  selectable no-ops. Reasoning remains opaque until the shared ingestion projection is enabled.

## Focused tests required

1. Contract decode: optional runtime capability is backward-compatible; Prime dialog request/response
   variants preserve `value`, `confirmed`, and `cancelled`; old question payloads still decode.
2. Provider presentation: Prime instance appears with stable metadata; model lists remain isolated
   per instance; exact Prime model ids and thinking options round-trip; unavailable/disabled Prime
   instances remain in settings but not the picker. Extend the existing instance/model tests
   (`apps/web/src/providerInstances.test.ts:48-239`, `apps/web/src/modelSelection.test.ts:1-180`).
3. Runtime filtering: web full and compact controls and mobile options all expose only the snapshot's
   supported modes; a stale persisted mode is retained but cannot be newly selected; unsupported
   dispatch fails closed. Test all four modes and absent capability for legacy providers.
4. Policy bridge: `approval-required` prompts on every Prime `tool_call`; explicit `accept` allows
   once; `acceptForSession` allows the scoped session; decline/cancel/unknown/malformed/timeout
   blocks; `full-access` allows; unsupported `auto-accept-edits` and `auto` never silently allow.
5. Dialog mapping: select, confirm, input, and editor render and resolve on web and mobile; cancel
   and disconnect settle safely; option labels/descriptions and multiline editor content survive
   round-trip. Extend `apps/web/src/pendingUserInput.test.ts:43-240` and the mobile thread-activity/
   request tests (`apps/mobile/src/lib/threadActivity.test.ts:1-260`).
6. Event compatibility: Prime reasoning remains raw/hidden in the first slice, assistant text is
   unchanged, dynamic tool items render without a crash, cumulative progress is not duplicated, and
   `agent_end` is the sole completion signal. Extend the focused ingestion tests
   (`apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.test.ts:998-1100`,
   `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.approval.test.ts:1-80`).
7. Surface parity: web and mobile use the same `ServerProvider` capability data; desktop needs only a
   web renderer smoke/unit assertion, not a desktop-specific fork. Do not use browser automation for
   this research or implementation proof.

## Sources and boundary

Primary sources are the T3 files cited inline and the installed Prime Agent 0.7.0 package declared at
`/usr/lib/node_modules/prime-agent/package.json:1-4`, especially `/usr/lib/node_modules/prime-agent/docs/rpc.md`,
`/usr/lib/node_modules/prime-agent/docs/extensions.md`, `/usr/lib/node_modules/prime-agent/docs/rlm.md`,
`/usr/lib/node_modules/prime-agent/dist/modes/rpc/rpc-types.d.ts`,
`/usr/lib/node_modules/prime-agent/dist/core/agent-session.js`, and the installed plan-mode extension
example. The adjacent T3 research notes are cited where they record already-decided topology,
event mapping, and provider-instance/config semantics. This note makes no code, GitHub, browser,
production-state, or commit changes beyond this Markdown file.
