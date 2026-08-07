// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ApprovalRequestId,
  PrimeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import { makePrimeAdapter } from "./PrimeAdapter.ts";

const decodePrimeSettings = Schema.decodeSync(PrimeSettings);
const decodeResumeCursor = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(1),
    sessionId: Schema.String,
    sessionFile: Schema.String,
  }),
);
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/prime-rpc-mock-agent.ts");

const primeAdapterTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-prime-adapter-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

async function makeMockPrimeWrapper(): Promise<string> {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prime-rpc-mock-"));
  const wrapperPath = NodePath.join(directory, "prime-agent");
  await NodeFSP.writeFile(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
    "utf8",
  );
  await NodeFSP.chmod(wrapperPath, 0o755);
  return wrapperPath;
}

it.layer(primeAdapterTestLayer)("PrimeAdapter", (it) => {
  it.effect("starts, streams one Prime run, and returns a durable cursor", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-test-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-test-daemon.sock"),
        }),
        { instanceId: ProviderInstanceId.make("prime") },
      );
      const threadId = ThreadId.make("prime-thread");
      const events: ProviderRuntimeEvent[] = [];
      const completed = yield* Deferred.make<void>();
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "turn.completed"
                ? Deferred.succeed(completed, undefined)
                : Effect.void,
            ),
          ),
        ),
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        providerInstanceId: ProviderInstanceId.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("prime"),
          model: "gpt-5.6-sol",
        },
      });

      assert.equal(session.provider, "prime");
      assert.deepInclude(session.resumeCursor, {
        version: 1,
        sessionId: "prime-mock-session",
      });

      yield* adapter.sendTurn({ threadId, input: "hello", attachments: [] });
      yield* Deferred.await(completed);

      const delta = events.find(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.isDefined(delta);
      if (delta?.type === "content.delta") {
        assert.equal(delta.payload.delta, "hello from Prime RPC");
      }
      assert.include(
        events.map((event) => event.type),
        "turn.started",
      );
      assert.include(
        events.map((event) => event.type),
        "turn.completed",
      );
      assert.include(
        events.map((event) => event.type),
        "item.started",
      );
      assert.include(
        events.map((event) => event.type),
        "item.updated",
      );
      assert.include(
        events.map((event) => event.type),
        "item.completed",
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "content.delta" && event.payload.streamKind === "reasoning_text",
        ),
      );
      const completedEvent = events.find((event) => event.type === "turn.completed");
      if (completedEvent?.type === "turn.completed") {
        assert.deepInclude(completedEvent.payload.usage, { totalTokens: 14 });
      }

      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("reports Prime assistant errors as failed turns", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-error-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-error-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-error-thread");
      const completed = yield* Deferred.make<ProviderRuntimeEvent>();
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          event.type === "turn.completed" ? Deferred.succeed(completed, event) : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({ threadId, input: "fail prompt", attachments: [] });

      const event = yield* Deferred.await(completed);
      assert.equal(event.type, "turn.completed");
      if (event.type === "turn.completed") {
        assert.equal(event.payload.state, "failed");
        assert.equal(event.payload.stopReason, "error");
        assert.equal(event.payload.errorMessage, "Prime model rejected the request.");
      }
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("treats a successful final assistant retry as completed", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-recovery-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-recovery-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-recovery-thread");
      const completed = yield* Deferred.make<ProviderRuntimeEvent>();
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          event.type === "turn.completed" ? Deferred.succeed(completed, event) : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({ threadId, input: "recover prompt", attachments: [] });

      const event = yield* Deferred.await(completed);
      assert.equal(event.type, "turn.completed");
      if (event.type === "turn.completed") {
        assert.equal(event.payload.state, "completed");
        assert.equal(event.payload.errorMessage, undefined);
      }
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("fails closed when a stale client sends an unsupported runtime mode", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-stale-mode-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-stale-mode-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-stale-mode-thread");
      const session = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "auto",
      });

      assert.equal(session.runtimeMode, "approval-required");
      yield* adapter.stopSession(threadId);
    }),
  );

  it.effect("resumes the exact idle Prime session and switches qualified models in-session", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const requestLogPath = NodePath.join(config.stateDir, "prime-resume-requests.ndjson");
      const sessionDir = NodePath.join(config.stateDir, "prime-resume-sessions");
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir,
          daemonSocket: NodePath.join(config.stateDir, "prime-resume-daemon.sock"),
        }),
        {
          instanceId: ProviderInstanceId.make("prime"),
          environment: { ...process.env, T3_PRIME_MOCK_REQUEST_LOG_PATH: requestLogPath },
        },
      );
      const threadId = ThreadId.make("prime-resume-thread");
      const first = yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        providerInstanceId: ProviderInstanceId.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const resumeCursor = decodeResumeCursor(first.resumeCursor);
      yield* adapter.stopSession(threadId);
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        providerInstanceId: ProviderInstanceId.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        resumeCursor,
      });
      yield* adapter.sendTurn({
        threadId,
        input: "switch model",
        attachments: [],
        modelSelection: {
          instanceId: ProviderInstanceId.make("prime"),
          model: "anthropic::claude-sonnet-4-5",
        },
      });
      yield* adapter.stopSession(threadId);

      const requests = (yield* Effect.promise(() => NodeFSP.readFile(requestLogPath, "utf8")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; command: Record<string, unknown> });
      assert.isTrue(
        requests.some(
          ({ args }) => args.includes("--resume") && args.includes(resumeCursor.sessionFile),
        ),
      );
      assert.isTrue(
        requests.some(
          ({ command }) =>
            command.type === "set_model" &&
            command.provider === "anthropic" &&
            command.modelId === "claude-sonnet-4-5",
        ),
      );
    }),
  );

  it.effect("bridges Prime extension input dialogs through canonical user-input events", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-dialog-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-dialog-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-dialog-thread");
      const requested = yield* Deferred.make<ProviderRuntimeEvent>();
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          event.type === "user-input.requested" ? Deferred.succeed(requested, event) : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const turnFiber = yield* adapter
        .sendTurn({ threadId, input: "request dialog", attachments: [] })
        .pipe(Effect.forkChild);
      const event = yield* Deferred.await(requested);
      assert.equal(event.type, "user-input.requested");
      if (event.type === "user-input.requested") {
        assert.deepInclude(event.payload, {
          kind: "dialog",
          method: "input",
          title: "Enter a value",
          placeholder: "Type here",
        });
      }
      yield* adapter.respondToUserInput(threadId, ApprovalRequestId.make("prime-dialog-1"), {
        value: "hello",
      });
      yield* Fiber.join(turnFiber);
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("bridges the T3 Prime approval sentinel through approval events", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-approval-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-approval-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-approval-thread");
      const opened = yield* Deferred.make<ProviderRuntimeEvent>();
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          event.type === "request.opened" ? Deferred.succeed(opened, event) : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const turnFiber = yield* adapter
        .sendTurn({ threadId, input: "request approval", attachments: [] })
        .pipe(Effect.forkChild);
      const event = yield* Deferred.await(opened);
      assert.equal(event.type, "request.opened");
      if (event.type === "request.opened") {
        assert.equal(event.payload.requestType, "dynamic_tool_call");
      }
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make("prime-approval-1"),
        "acceptForSession",
      );
      yield* Fiber.join(turnFiber);
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("aborts an active Prime turn without waiting for a late agent_end", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-abort-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-abort-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-abort-thread");
      const started = yield* Deferred.make<void>();
      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => events.push(event)).pipe(
            Effect.andThen(
              event.type === "turn.started" ? Deferred.succeed(started, undefined) : Effect.void,
            ),
          ),
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      const turnFiber = yield* adapter
        .sendTurn({ threadId, input: "request dialog", attachments: [] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* adapter.interruptTurn(threadId);
      yield* Fiber.join(turnFiber);
      assert.include(
        events.map((event) => event.type),
        "turn.aborted",
      );
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("waits for Prime idle settlement and preserves continuation output", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-settlement-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-settlement-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-settlement-thread");
      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const result = yield* adapter.sendTurn({
        threadId,
        input: "continue after agent end",
        attachments: [],
      });

      assert.equal(
        events
          .filter(
            (event) =>
              event.type === "content.delta" && event.payload.streamKind === "assistant_text",
          )
          .map((event) => (event.type === "content.delta" ? event.payload.delta : ""))
          .join(""),
        "first run second run",
      );
      assert.equal(events.filter((event) => event.type === "turn.started").length, 1);
      assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
      assert.equal(String(result.turnId), String(events.at(-1)?.turnId));
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("resolves Prime dialogs that expire inside the RPC runtime", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-timeout-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-timeout-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-timeout-thread");
      const events: ProviderRuntimeEvent[] = [];
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "request timeout dialog",
        attachments: [],
      });

      const resolved = events.find(
        (event) =>
          event.type === "user-input.resolved" && event.requestId === "prime-timeout-dialog-1",
      );
      assert.isDefined(
        resolved,
        events.map((event) => `${event.type}:${String(event.requestId ?? "")}`).join(","),
      );
      if (resolved?.type === "user-input.resolved") {
        assert.deepEqual(resolved.payload.answers, { cancelled: true });
      }
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }),
  );

  it.effect("removes a crashed Prime session from active routing", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const adapter = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-crash-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-crash-daemon.sock"),
        }),
      );
      const threadId = ThreadId.make("prime-crash-thread");
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId, input: "exit process", attachments: [] });

      assert.isFalse(yield* adapter.hasSession(threadId));
      assert.deepEqual(yield* adapter.listSessions(), []);
    }),
  );

  it.effect("generates globally unique event and turn identifiers across Prime instances", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const first = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-unique-first-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-unique-daemon.sock"),
        }),
        { instanceId: ProviderInstanceId.make("prime_first") },
      );
      const second = yield* makePrimeAdapter(
        decodePrimeSettings({
          binaryPath,
          sessionDir: NodePath.join(config.stateDir, "prime-unique-second-sessions"),
          daemonSocket: NodePath.join(config.stateDir, "prime-unique-daemon.sock"),
        }),
        { instanceId: ProviderInstanceId.make("prime_second") },
      );
      const firstEvents: ProviderRuntimeEvent[] = [];
      const secondEvents: ProviderRuntimeEvent[] = [];
      yield* first.streamEvents.pipe(
        Stream.runForEach((event) => Effect.sync(() => firstEvents.push(event))),
        Effect.forkChild,
      );
      yield* second.streamEvents.pipe(
        Stream.runForEach((event) => Effect.sync(() => secondEvents.push(event))),
        Effect.forkChild,
      );
      const firstThread = ThreadId.make("prime-unique-first-thread");
      const secondThread = ThreadId.make("prime-unique-second-thread");
      yield* first.startSession({
        threadId: firstThread,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      yield* second.startSession({
        threadId: secondThread,
        provider: ProviderDriverKind.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
      });
      const firstTurn = yield* first.sendTurn({
        threadId: firstThread,
        input: "first",
        attachments: [],
      });
      const secondTurn = yield* second.sendTurn({
        threadId: secondThread,
        input: "second",
        attachments: [],
      });

      assert.notEqual(firstTurn.turnId, secondTurn.turnId);
      const eventIds = [...firstEvents, ...secondEvents].map((event) => event.eventId);
      assert.equal(new Set(eventIds).size, eventIds.length);
      yield* first.stopAll();
      yield* second.stopAll();
    }),
  );
});
