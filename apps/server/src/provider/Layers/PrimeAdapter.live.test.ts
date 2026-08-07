import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  ApprovalRequestId,
  PrimeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import { makePrimeAdapter } from "./PrimeAdapter.ts";

const decodePrimeSettings = Schema.decodeSync(PrimeSettings);
const probeLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-prime-live-probe-",
}).pipe(Layer.provideMerge(NodeServices.layer));

describe.runIf(process.env.T3_PRIME_RPC_PROBE === "1")("PrimeAdapter live RPC probe", () => {
  it.effect("completes an isolated authenticated Prime turn", () =>
    Effect.gen(function* () {
      const adapter = yield* makePrimeAdapter(decodePrimeSettings({}));
      yield* Effect.addFinalizer(() => adapter.stopAll());
      const threadId = ThreadId.make("prime-live-probe");
      let assistantText = "";
      const eventFiber = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
              assistantText += event.payload.delta;
            }
          }),
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        providerInstanceId: ProviderInstanceId.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("prime"),
          model: "openai-codex::gpt-5.6-sol",
        },
      });
      yield* adapter.sendTurn({
        threadId,
        input: "Reply with exactly PRIME_T3_OK. Do not call tools.",
        attachments: [],
      });
      expect(assistantText).toContain("PRIME_T3_OK");
      yield* adapter.stopSession(threadId);
      yield* Fiber.interrupt(eventFiber);
    }).pipe(Effect.scoped, Effect.provide(probeLayer)),
  );

  it.effect("round-trips a live Prime tool approval before execution", () =>
    Effect.gen(function* () {
      const adapter = yield* makePrimeAdapter(decodePrimeSettings({}));
      yield* Effect.addFinalizer(() => adapter.stopAll());
      const threadId = ThreadId.make("prime-live-approval-probe");
      const approval = yield* Deferred.make<ApprovalRequestId>();
      let assistantText = "";
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
              assistantText += event.payload.delta;
            }
          }).pipe(
            Effect.andThen(
              event.type === "request.opened" && event.requestId
                ? Deferred.succeed(approval, ApprovalRequestId.make(event.requestId))
                : Effect.void,
            ),
          ),
        ),
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId,
        provider: ProviderDriverKind.make("prime"),
        providerInstanceId: ProviderInstanceId.make("prime"),
        cwd: process.cwd(),
        runtimeMode: "approval-required",
        modelSelection: {
          instanceId: ProviderInstanceId.make("prime"),
          model: "openai-codex::gpt-5.6-sol",
        },
      });
      const turnFiber = yield* adapter
        .sendTurn({
          threadId,
          input: "Use the ipython tool to calculate 17 * 19, then reply with the result.",
          attachments: [],
        })
        .pipe(Effect.forkChild);
      yield* adapter.respondToRequest(threadId, yield* Deferred.await(approval), "accept");
      yield* Fiber.join(turnFiber);
      expect(assistantText).toContain("323");
    }).pipe(Effect.scoped, Effect.provide(probeLayer)),
  );
});
