import { TextGenerationError, type ModelSelection, type PrimeSettings } from "@t3tools/contracts";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import { ServerConfig } from "../config.ts";
import { decodePrimeModelSlug } from "../provider/Layers/PrimeProvider.ts";
import { spawnPrimeRpcClient } from "../provider/prime/PrimeRpcClient.ts";
import * as TextGeneration from "./TextGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildThreadTitlePrompt,
} from "./TextGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./TextGenerationUtils.ts";

const PRIME_TEXT_TIMEOUT = 180_000;
const PrimeTextDelta = Schema.Struct({
  type: Schema.Literal("message_update"),
  assistantMessageEvent: Schema.Struct({
    type: Schema.Literal("text_delta"),
    delta: Schema.String,
  }),
});
const PrimeAgentEnd = Schema.Struct({ type: Schema.Literal("agent_end") });
const PrimeAgentSettled = Schema.Struct({ type: Schema.Literal("t3_prime_agent_settled") });
const PrimeSettlementError = Schema.Struct({
  type: Schema.Literal("t3_prime_settlement_error"),
  detail: Schema.String,
});
const PrimeTextState = Schema.Struct({ isStreaming: Schema.Boolean });
const decodeTextDelta = Schema.decodeUnknownExit(PrimeTextDelta);
const decodeAgentEnd = Schema.decodeUnknownExit(PrimeAgentEnd);
const decodeAgentSettled = Schema.decodeUnknownExit(PrimeAgentSettled);
const decodeSettlementError = Schema.decodeUnknownExit(PrimeSettlementError);
const decodeTextState = Schema.decodeUnknownEffect(PrimeTextState);

export const makePrimeTextGeneration = Effect.fn("makePrimeTextGeneration")(function* (
  settings: PrimeSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const sessionDir = settings.sessionDir.trim()
    ? path.resolve(settings.sessionDir)
    : path.join(config.stateDir, "prime-agent", "text-generation-sessions");
  const daemonSocket = settings.daemonSocket.trim()
    ? path.resolve(settings.daemonSocket)
    : path.join(config.stateDir, "prime-agent", "daemon.sock");

  const runPrimeJson = <S extends Schema.Top>(input: {
    readonly operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle";
    readonly cwd: string;
    readonly prompt: string;
    readonly outputSchema: S;
    readonly modelSelection: ModelSelection;
  }): Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]> =>
    Effect.gen(function* () {
      yield* fileSystem.makeDirectory(sessionDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: input.operation,
              detail: "Could not prepare Prime text-generation sessions.",
              cause,
            }),
        ),
      );
      const selection = decodePrimeModelSlug(
        input.modelSelection.model,
        settings.provider || undefined,
      );
      const args = [
        "--session-dir",
        sessionDir,
        "--daemon-socket",
        daemonSocket,
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        ...(selection.provider ? ["--provider", selection.provider] : []),
        "--model",
        selection.modelId,
      ];
      const rpc = yield* spawnPrimeRpcClient({
        binaryPath: settings.binaryPath,
        args,
        cwd: input.cwd,
        environment,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: input.operation,
              detail: "Prime RPC process failed to start.",
              cause,
            }),
        ),
      );
      const output = yield* Ref.make("");
      const completed = yield* Deferred.make<void, TextGenerationError>();
      let settlementPending = false;
      const waitForPrimeIdle = Effect.gen(function* () {
        for (;;) {
          const response = yield* rpc.request({ type: "get_state" });
          const state = yield* decodeTextState(response.data);
          if (!state.isStreaming) return;
          yield* Effect.sleep(25);
        }
      });
      yield* Stream.runForEach(rpc.events, (event) => {
        const delta = decodeTextDelta(event);
        if (Exit.isSuccess(delta)) {
          return Ref.update(output, (current) => current + delta.value.assistantMessageEvent.delta);
        }
        const settlementError = decodeSettlementError(event);
        if (Exit.isSuccess(settlementError)) {
          return Deferred.fail(
            completed,
            new TextGenerationError({
              operation: input.operation,
              detail: settlementError.value.detail,
            }),
          );
        }
        if (Exit.isSuccess(decodeAgentSettled(event))) {
          return Deferred.succeed(completed, undefined);
        }
        if (!Exit.isSuccess(decodeAgentEnd(event)) || settlementPending) return Effect.void;
        settlementPending = true;
        return waitForPrimeIdle.pipe(
          Effect.flatMap(() => rpc.publishInternal({ type: "t3_prime_agent_settled" })),
          Effect.catch((cause) =>
            rpc.publishInternal({
              type: "t3_prime_settlement_error",
              detail: cause.message,
            }),
          ),
          Effect.forkScoped,
          Effect.asVoid,
        );
      }).pipe(Effect.forkScoped);
      yield* rpc.request({ type: "prompt", message: input.prompt }).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: input.operation,
              detail: "Prime RPC rejected the text-generation prompt.",
              cause,
            }),
        ),
      );
      yield* Deferred.await(completed).pipe(
        Effect.timeoutOption(PRIME_TEXT_TIMEOUT),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: input.operation,
                  detail: "Prime text generation timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
      const text = (yield* Ref.get(output)).trim();
      yield* rpc.close;
      if (!text) {
        return yield* new TextGenerationError({
          operation: input.operation,
          detail: "Prime Agent returned empty text-generation output.",
        });
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(input.outputSchema))(
        extractJsonObject(text),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: input.operation,
              detail: "Prime Agent returned invalid structured output.",
              cause,
            }),
        ),
      );
    }).pipe(Effect.scoped);

  const generateCommitMessage: TextGeneration.TextGeneration["Service"]["generateCommitMessage"] =
    Effect.fn("PrimeTextGeneration.generateCommitMessage")(function* (input) {
      const { prompt, outputSchema } = buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      });
      const generated = yield* runPrimeJson({
        operation: "generateCommitMessage",
        cwd: input.cwd,
        prompt,
        outputSchema,
        modelSelection: input.modelSelection,
      });
      return {
        subject: sanitizeCommitSubject(generated.subject),
        body: generated.body.trim(),
        ...("branch" in generated && typeof generated.branch === "string"
          ? { branch: sanitizeFeatureBranchName(generated.branch) }
          : {}),
      };
    });

  const generatePrContent: TextGeneration.TextGeneration["Service"]["generatePrContent"] =
    Effect.fn("PrimeTextGeneration.generatePrContent")(function* (input) {
      const { prompt, outputSchema } = buildPrContentPrompt(input);
      const generated = yield* runPrimeJson({
        operation: "generatePrContent",
        cwd: input.cwd,
        prompt,
        outputSchema,
        modelSelection: input.modelSelection,
      });
      return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
    });

  const generateBranchName: TextGeneration.TextGeneration["Service"]["generateBranchName"] =
    Effect.fn("PrimeTextGeneration.generateBranchName")(function* (input) {
      const { prompt, outputSchema } = buildBranchNamePrompt(input);
      const generated = yield* runPrimeJson({
        operation: "generateBranchName",
        cwd: input.cwd,
        prompt,
        outputSchema,
        modelSelection: input.modelSelection,
      });
      return { branch: sanitizeBranchFragment(generated.branch) };
    });

  const generateThreadTitle: TextGeneration.TextGeneration["Service"]["generateThreadTitle"] =
    Effect.fn("PrimeTextGeneration.generateThreadTitle")(function* (input) {
      const { prompt, outputSchema } = buildThreadTitlePrompt(input);
      const generated = yield* runPrimeJson({
        operation: "generateThreadTitle",
        cwd: input.cwd,
        prompt,
        outputSchema,
        modelSelection: input.modelSelection,
      });
      return { title: sanitizeThreadTitle(generated.title) };
    });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
  } satisfies TextGeneration.TextGeneration["Service"];
});
