# Prime Agent configuration, health, and model discovery

Research note for Wayfinder issue 4. This is a read-only implementation plan for Prime Agent
0.7.0 as installed at `/usr/lib/node_modules/prime-agent`. The topology is fixed:

```text
one T3 RPC subprocess per active T3 thread
              │
              └── one shared T3-owned Prime daemon socket per isolated T3 environment
```

The RPC subprocess is the T3 provider-session boundary. The daemon socket is an implementation
detail of the environment and must never be exposed to web, desktop, or mobile clients. T3 keeps
ownership of thread identity, orchestration events, remote access, and presentation.

## Evidence and decisions

The installed package is exactly version 0.7.0 (`/usr/lib/node_modules/prime-agent/package.json:1-4`).
Prime documents RPC as JSON objects on stdin, response objects plus asynchronous events on stdout,
with optional response correlation IDs (`/usr/lib/node_modules/prime-agent/docs/rpc.md:19-25`).
Framing is strict LF-delimited JSONL; a client may strip a trailing CR but must not split on Unicode
line separators (`/usr/lib/node_modules/prime-agent/docs/rpc.md:27-36`). T3 should therefore use a
dedicated JSONL parser and keep diagnostics on the subprocess stderr.

Prime accepts `--mode rpc`, `--daemon-socket`, `--cwd`, `--session-dir`, `--resume`, `--provider`,
`--model`, and `--api-key` (`/usr/lib/node_modules/prime-agent/dist/cli/args.js:40-104`). Prime's
startup selects the explicit daemon socket or its normal default and starts/checks the daemon before
the client runtime (`/usr/lib/node_modules/prime-agent/dist/main.js:840-859`). T3 should always pass
the explicit environment-owned socket and session directory; never allow a thread to join the user's
ordinary Prime daemon or write under the user's default Prime home.

Prime's public docs describe the daemon as a supervisor with one worker per active root tree and
process-safe session leases (`/usr/lib/node_modules/prime-agent/docs/daemon.md:23-27`,
`/usr/lib/node_modules/prime-agent/docs/daemon.md:57-66`). The same docs say RPC does not expose
daemon greetings, envelopes, snapshots, or connection metadata (`/usr/lib/node_modules/prime-agent/docs/daemon.md:76-95`).
Consequently, use the daemon only for shared worker ownership/recovery; the adapter must not depend
on the private daemon wire protocol for T3 state or replay.

## Configuration contract

Add a `prime` provider driver and register it through the existing provider-instance registry. Do
not add a new top-level singleton setting. `ProviderDriverKind` and `ProviderInstanceId` are open,
validated slugs, and the latter is the routing key that allows multiple instances of one driver
(`packages/contracts/src/providerInstance.ts:40-56`, `packages/contracts/src/providerInstance.ts:58-83`).
The opaque instance envelope already supports display metadata, environment overrides, enabled state,
and driver-owned config (`packages/contracts/src/providerInstance.ts:115-139`).

Recommended driver config, with all fields non-secret:

```ts
{
  binaryPath?: string;          // default: "prime-agent"
  sessionDir?: string;          // default: <environment-home>/prime-agent/sessions
  daemonSocket?: string;        // default: <environment-home>/prime-agent/daemon.sock
  provider?: string;            // optional Prime provider, otherwise Prime resolves its default
  model?: string;               // optional Prime provider/model id
  models?: string[];            // optional scoped cycling patterns, not credentials
  minVersion?: string;          // T3 compatibility floor, if a feature requires one
}
```

The adapter should derive `cwd` from the T3 thread/project and derive both Prime paths from the
isolated T3 environment directory. Persist only these paths, non-secret choices, and the opaque
Prime resume identity `{ sessionFile, sessionId }` in `ProviderSession.resumeCursor`; the existing
session contract already provides that opaque field (`packages/contracts/src/provider.ts:34-50`).
Do not persist `apiKey`, auth-file contents, environment values marked sensitive, bearer tokens,
or command output that might contain them. Although Prime supports `--api-key` and auth resolution,
T3 should not use the CLI flag for stored credentials (`/usr/lib/node_modules/prime-agent/dist/cli/args.js:77-85`).

The process environment is the right authentication boundary. Merge only explicitly configured,
non-secret environment overrides into the child environment, using the existing helper's semantics
(`apps/server/src/provider/ProviderInstanceEnvironment.ts:3-15`), and inherit the environment's
credential context. Prime supports environment variables and its own `auth.json`; its docs state
that auth credentials are stored in that file with `0600` permissions and take priority over env vars
(`/usr/lib/node_modules/prime-agent/docs/providers.md:80-120`). T3 must not read, copy, mirror, or
write that file. If a future UI needs to select a credential source, store only a redacted source
label, never the value.

Use `ProviderInstanceConfig.enabled ?? true` as the default, matching current instance behavior and
the settings schema (`packages/contracts/src/providerInstance.ts:124-131`,
`packages/contracts/src/settings.ts:597-604`). Replacing an instance config closes its old child
scope before creating the replacement; an unchanged config retains the live instance
(`apps/server/src/provider/Layers/ProviderInstanceRegistryLive.ts:226-277`). This matters for
Prime: a config replacement must gracefully stop that instance's RPC subprocess, while another
Prime instance and its thread continue running.

## Detection and authentication health

Detection is a bounded, side-effect-minimal probe owned by the Prime driver:

1. Resolve `binaryPath` using the same command-path conventions as other provider drivers.
2. Run `<binary> --version` with the instance environment and a short command timeout. Parse the
   first semantic `x.y.z` using the existing generic parser (`apps/server/src/provider/providerSnapshot.ts:136-139`).
3. Start or connect to the explicit T3-owned daemon socket through Prime's normal RPC startup,
   then verify the RPC process reaches a usable state with `get_state`.
4. Use `get_available_models` as the authoritative per-process model inventory; do not infer
   authentication from the presence of model definitions alone.
5. Record `checkedAt`, installed/version/auth/status/message, and the model list in the normal
   `ServerProvider` snapshot.

Prime's CLI implementation checks a daemon greeting's `protocol.version`, `schemaId`, and
`appVersion` against the client before accepting it as current (`/usr/lib/node_modules/prime-agent/dist/cli/daemon-launch.js:53-93`).
For the shared socket, the adapter/daemon owner should use the same exact-version rule: current
means Prime app version 0.7.0 plus matching protocol and schema; absent means no listener; stale or
unrecognizable means incompatible. A stale daemon on a T3-owned socket may be stopped/replaced only
after confirming it belongs to this environment's captured daemon identity. Never stop a daemon by
process-name matching. If replacement cannot be proven safe, report an error and leave the process
alone. Prime itself formats this condition as an incompatible-daemon error (`/usr/lib/node_modules/prime-agent/dist/cli/daemon-launch.js:122-138`).

Authentication is a health signal, not a secret lookup. Use `get_available_models`/Prime's model
registry behavior to distinguish:

- `authenticated`: at least one selected Prime model has configured request auth and the initial
  state/model handshake succeeds;
- `unauthenticated`: Prime is installed and responsive, but no usable auth is configured for the
  selected provider/model;
- `unknown`: probe timed out, the model registry could not be read, or the result cannot be safely
  classified.

Map these to the existing contract, which permits only `authenticated`, `unauthenticated`, and
`unknown` (`packages/contracts/src/server.ts:46-62`). Do not turn a transient network/provider API
failure into `unauthenticated`; preserve it as `unknown` or a provider `warning`/`error` message.
The existing command probe distinguishes missing executables without retaining stdout/stderr
(`apps/server/src/provider/providerSnapshot.ts:31-43`, `apps/server/src/provider/providerSnapshot.test.ts:75-133`).

Recommended snapshot states:

| Condition                                       |         `installed` | `status`   | `auth.status`     | `models`                  | UI meaning                                 |
| ----------------------------------------------- | ------------------: | ---------- | ----------------- | ------------------------- | ------------------------------------------ |
| Disabled in settings                            | false or last known | `disabled` | `unknown`         | cached/configured only    | Hidden from picker; reversible in settings |
| Binary missing                                  |               false | `error`    | `unknown`         | cached only if safe       | “Install Prime Agent”                      |
| Binary/version works, RPC or daemon unavailable |                true | `warning`  | `unknown`         | last known, if correlated | Retry/diagnostic; do not silently select   |
| Responsive, no auth                             |                true | `warning`  | `unauthenticated` | discovered models         | Configure Prime auth                       |
| Responsive and usable                           |                true | `ready`    | `authenticated`   | current list              | Selectable                                 |
| Incompatible/stale daemon or protocol           |                true | `error`    | `unknown`         | last known only           | Restart/update environment daemon          |
| Probe timed out or malformed response           |                true | `warning`  | `unknown`         | last known only           | Retry without deleting inventory           |

These states match the existing `ServerProvider` fields and state vocabulary
(`packages/contracts/src/server.ts:161-197`). Use the shared provider health refresh policy, whose
default is five minutes (`packages/contracts/src/settings.ts:496`, `packages/shared/src/backgroundActivitySettings.ts:38-40`),
and serialize refreshes per instance as the managed provider already does with a semaphore and
background demand (`apps/server/src/provider/makeManagedServerProvider.ts:48-58`,
`apps/server/src/provider/makeManagedServerProvider.ts:145-181`). Explicit settings refresh may
force one probe; background refresh must not spawn an RPC process per tick when the instance is
disabled or already has a live reusable health process.

## Model discovery and presentation

Prime's RPC contract exposes `get_available_models`, returning full model objects
(`/usr/lib/node_modules/prime-agent/docs/rpc.md:303-321`), and Prime's model-list implementation
reloads the registry, retains built-ins when `models.json` is invalid, optionally fuzzy-filters, and
sorts by provider then model id (`/usr/lib/node_modules/prime-agent/dist/cli/list-models.js:22-49`).
For T3, query models through the active instance's RPC process (or a short-lived instance-scoped
probe if no thread is active), translate each result to `ServerProviderModel`, and retain exact
provider/model identity in `slug`. Set:

- `name` from Prime's display name, falling back to the model id;
- `isCustom: false` for Prime built-ins and `true` only for explicitly configured custom entries;
- `isDefault` for the model reported by `get_state.model` or the configured `--model`;
- `capabilities` from Prime model metadata: text/image input, reasoning, context, output limits,
  and supported options where T3 already has a matching capability descriptor.

Do not call `prime-agent model list` for each T3 client or thread: it is a presentation CLI and
duplicates registry work. Do not use global Prime `models.json` as a T3-owned catalog; Prime's docs
make it a user file at `~/.prime/agent/models.json` and state that it reloads when `/model` opens
(`/usr/lib/node_modules/prime-agent/docs/models.md:1-3`, `/usr/lib/node_modules/prime-agent/docs/models.md:65-92`).
The T3 process should expose the chosen environment and instance config to Prime, then report the
result through the normal snapshot.

The provider registry already aggregates one snapshot source per instance and checks both instance
and driver identity (`apps/server/src/provider/Layers/ProviderRegistry.ts:11-21`,
`apps/server/src/provider/Layers/ProviderRegistry.ts:166-180`). Persist health/catalog cache files
by instance id (`apps/server/src/provider/providerStatusCache.ts:77-99`), correlate cached `instanceId`
and `driver` before hydration, and merge current settings-derived models before cached discoveries
(`apps/server/src/provider/providerStatusCache.ts:37-75`). Never put secrets in these snapshots;
the cache writer deliberately omits transient `updateState` but otherwise serializes the snapshot
(`apps/server/src/provider/providerStatusCache.ts:144-152`), so the Prime adapter must ensure no
secret enters `message`, model metadata, or any new field.

Present each configured instance as one provider card/entry. The existing client projection preserves
instance identity, displays a humanized non-default id, and keeps per-instance model lists
(`apps/web/src/providerInstances.ts:118-181`). Default instances sort before custom instances,
custom instances retain settings-author order, and selection falls back to ready then non-error
enabled/available instances (`apps/web/src/providerInstances.ts:214-243`,
`apps/web/src/providerInstances.ts:289-327`). A `prime_personal` and `prime_work` pair must never
share model lists, health, cache files, resume cursors, or RPC subprocesses, even though both use the
same `prime` driver and the same environment daemon socket. They may share the daemon supervisor;
the fixed one-subprocess-per-active-thread rule remains in force.

For the first UI slice, add Prime's client definition with a stable label/icon and generic settings
fallback if driver-specific settings are not yet browser-safe. Unknown drivers already have a
generic rendering path (`apps/web/src/components/settings/providerDriverMeta.ts:16-35`,
`apps/web/src/components/settings/providerDriverMeta.ts:82-90`). Disabled or unavailable instances
must remain visible in settings so the user can repair them, but must not appear in the interactive
picker; current picker readiness requires enabled, available, and `ready`
(`apps/web/src/providerInstances.ts:66-78`).

## Failure modes and lifecycle rules

- **No Prime binary:** publish an `error` snapshot with bounded, redacted detail; do not save raw
  stderr. This follows the existing command-not-found error shape and tests.
- **Socket absent:** let the designated environment owner start the daemon. A thread process should
  fail health only after bounded startup, not create a per-thread daemon.
- **Stale socket/daemon:** verify Prime app/protocol/schema identity. Replace only a captured,
  environment-owned daemon; otherwise report `error` and preserve the live process.
- **RPC process exits before `agent_end`:** mark the session/turn failed or interrupted according to
  T3's requested operation, invalidate only that instance's live session, and retain the last
  correlated catalog. Never replay an accepted prompt automatically; Prime RPC responses only say
  that a command was accepted/queued/handled (`/usr/lib/node_modules/prime-agent/docs/rpc.md:42-75`).
- **Daemon worker crash:** allow Prime's worker recovery to operate, but if the RPC frontend loses
  its stream, reconnect from T3's stored `{ sessionFile, sessionId }` and re-verify state. Prime
  documents bounded worker recovery and client-owned cleanup (`/usr/lib/node_modules/prime-agent/docs/daemon.md:29-55`).
- **T3 server restart:** recreate the thread's one RPC subprocess with the opaque resume cursor;
  do not assume daemon replay metadata is available because RPC intentionally hides it.
- **Model discovery timeout/empty list:** publish `warning`, retain a correlated previous catalog
  when the result is non-authoritative, and never make an errored instance a new-user default. This
  matches current instance selection tests (`apps/web/src/providerInstances.test.ts:135-239`).
- **Invalid custom Prime config:** preserve built-in/previous model entries where possible, expose a
  warning, and avoid deleting user settings. Prime itself keeps built-ins when `models.json` fails
  to load (`/usr/lib/node_modules/prime-agent/dist/core/model-registry.js:331-386`).
- **Config replacement/removal:** close the exact instance scope/process before replacement/removal;
  do not affect another instance using the same daemon socket.
- **Secret leakage:** redact command errors, health messages, logs, cache writes, and test fixtures;
  assert that known sentinel secrets never occur in serialized snapshots or diagnostics.

## Focused implementation tests

Add tests at the same seams as existing provider tests; do not run the repository-wide suite.

1. **Contracts/settings:** decode a `prime` instance with non-secret config, default `enabled`,
   opaque unknown config round-trip, sensitive environment values excluded from snapshot/cache, and
   two instance ids using the same driver. Extend the existing settings/instance contract tests
   (`packages/contracts/src/settings.test.ts:114-293`).
2. **Launch arguments:** assert one thread launches exactly one RPC process with `--mode rpc`,
   thread `--cwd`, environment session directory, and the one shared environment `--daemon-socket`;
   assert separate threads use separate RPC children but the same socket.
3. **Health probe:** missing binary, malformed version, stale daemon greeting, absent socket, timeout,
   unauthenticated model registry, successful `get_state`, and responsive authenticated Prime all map
   to the table above. Assert bounded timeouts and redaction.
4. **Version compatibility:** current is exact Prime app/protocol/schema match; stale or unknown
   greeting is never accepted. Test that a daemon belonging to another environment is not stopped.
5. **Model catalog:** translate `get_available_models`, preserve provider/model ids and capabilities,
   default from `get_state`, handle empty/invalid catalogs, and keep prior models only for
   non-authoritative failures. Add per-instance cache path/correlation tests alongside
   `apps/server/src/provider/providerStatusCache.test.ts:79-265`.
6. **Registry lifecycle:** two Prime instances create independent scopes and snapshots; updating one
   closes/recreates only one scope; removing one leaves the other alive. Follow the existing
   multi-instance coverage (`apps/server/src/provider/Layers/ProviderInstanceRegistryLive.test.ts:136-443`).
7. **RPC lifecycle:** strict LF framing, response id correlation, `get_state` resume cursor capture,
   prompt acceptance versus `agent_end`, abort, EOF/child exit, and restart-from-cursor. Include two
   simultaneous threads sharing one daemon socket without cross-delivery.
8. **Web presentation:** default/custom ordering, humanized labels, per-instance model isolation,
   disabled/unavailable picker exclusion, ready-first fallback, and retaining an explicitly selected
   errored instance. Extend `apps/web/src/providerInstances.test.ts:48-454`.

## Scope boundary

This note does not authorize implementation, production-state access, GitHub writes, browser
automation, or direct integration with Prime's private daemon protocol. The implementation should
reuse T3's existing provider-instance, snapshot, health-refresh, cache, and UI conventions; only the
Prime driver/adapter and its focused tests should be added in the implementation phase.
