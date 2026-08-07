import {
  ApprovalRequestId,
  EventId,
  type PrimeSettings,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  ProviderInstanceId,
  RuntimeItemId,
  RuntimeRequestId,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { spawnPrimeRpcClient, type PrimeRpcClient } from "../prime/PrimeRpcClient.ts";
import type { PrimeAdapterShape } from "../Services/PrimeAdapter.ts";
import { ServerConfig } from "../../config.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { decodePrimeModelSlug, encodePrimeModelSlug } from "./PrimeProvider.ts";

const PROVIDER = ProviderDriverKind.make("prime");
const PRIME_RESUME_VERSION = 1 as const;
const PRIME_APPROVAL_TITLE_PREFIX = "T3 approval required:";
const PRIME_APPROVAL_EXTENSION_SOURCE = `
export default function (prime) {
  let approvedForSession = false;
  prime.on("tool_call", async (event, ctx) => {
    if (process.env.T3_PRIME_RUNTIME_MODE === "full-access" || approvedForSession) return;
    if (!ctx.hasUI) return { block: true, reason: "T3 approval UI is unavailable" };
    let input = "";
    try { input = JSON.stringify(event.input); } catch { input = String(event.input); }
    const title = ${JSON.stringify(PRIME_APPROVAL_TITLE_PREFIX)} + " " + event.toolName + "\\n" + input.slice(0, 1800);
    const choice = await ctx.ui.select(title, ["Allow once", "Allow for session", "Reject"]);
    if (choice === "Allow for session") {
      approvedForSession = true;
      return;
    }
    if (choice === "Allow once") return;
    return { block: true, reason: "Tool call rejected by the T3 user" };
  });
}
`.trimStart();

const PrimeState = Schema.Struct({
  sessionFile: Schema.String,
  sessionId: Schema.String,
  isStreaming: Schema.Boolean,
  model: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      provider: Schema.optional(Schema.String),
    }),
  ),
});

const PrimeAgentStart = Schema.Struct({ type: Schema.Literal("agent_start") });
const PrimeTextDelta = Schema.Struct({
  type: Schema.Literal("message_update"),
  assistantMessageEvent: Schema.Struct({
    type: Schema.Literal("text_delta"),
    delta: Schema.String,
    contentIndex: Schema.optional(Schema.Int),
  }),
});
const PrimeThinkingDelta = Schema.Struct({
  type: Schema.Literal("message_update"),
  assistantMessageEvent: Schema.Struct({
    type: Schema.Literal("thinking_delta"),
    delta: Schema.String,
    contentIndex: Schema.optional(Schema.Int),
  }),
});
const PrimeToolExecutionStart = Schema.Struct({
  type: Schema.Literal("tool_execution_start"),
  toolCallId: Schema.String,
  toolName: Schema.String,
  args: Schema.Unknown,
});
const PrimeToolExecutionUpdate = Schema.Struct({
  type: Schema.Literal("tool_execution_update"),
  toolCallId: Schema.String,
  toolName: Schema.String,
  args: Schema.Unknown,
  partialResult: Schema.Unknown,
});
const PrimeToolExecutionEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolCallId: Schema.String,
  toolName: Schema.String,
  result: Schema.Unknown,
  isError: Schema.Boolean,
});
const PrimeUsageMessage = Schema.Struct({
  usage: Schema.Struct({
    input: Schema.Number,
    output: Schema.Number,
    cacheRead: Schema.optional(Schema.Number),
    cacheWrite: Schema.optional(Schema.Number),
    totalTokens: Schema.Number,
    cost: Schema.optional(Schema.Unknown),
  }),
});
const PrimeAssistantOutcome = Schema.Struct({
  role: Schema.Literal("assistant"),
  stopReason: Schema.optional(Schema.NullOr(Schema.String)),
  errorMessage: Schema.optional(Schema.String),
});
const PrimeAgentEnd = Schema.Struct({
  type: Schema.Literal("agent_end"),
  messages: Schema.Array(Schema.Unknown),
});
const PrimeProcessExit = Schema.Struct({
  type: Schema.Literal("t3_prime_process_exit"),
  exitCode: Schema.Number,
});
const PrimeAgentSettled = Schema.Struct({
  type: Schema.Literal("t3_prime_agent_settled"),
  turnId: Schema.String,
});
const PrimeSettlementError = Schema.Struct({
  type: Schema.Literal("t3_prime_settlement_error"),
  turnId: Schema.String,
  detail: Schema.String,
});
const PrimeExtensionUiRequest = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("extension_ui_request"),
    id: Schema.String,
    method: Schema.Literal("select"),
    title: Schema.String,
    options: Schema.Array(Schema.String),
    timeout: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("extension_ui_request"),
    id: Schema.String,
    method: Schema.Literal("confirm"),
    title: Schema.String,
    message: Schema.String,
    timeout: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("extension_ui_request"),
    id: Schema.String,
    method: Schema.Literals(["input", "editor"]),
    title: Schema.String,
    placeholder: Schema.optional(Schema.String),
    prefill: Schema.optional(Schema.String),
    timeout: Schema.optional(Schema.Int),
  }),
]);

const decodePrimeState = Schema.decodeUnknownEffect(PrimeState);
const decodeAgentStart = Schema.decodeUnknownExit(PrimeAgentStart);
const decodeTextDelta = Schema.decodeUnknownExit(PrimeTextDelta);
const decodeThinkingDelta = Schema.decodeUnknownExit(PrimeThinkingDelta);
const decodeToolExecutionStart = Schema.decodeUnknownExit(PrimeToolExecutionStart);
const decodeToolExecutionUpdate = Schema.decodeUnknownExit(PrimeToolExecutionUpdate);
const decodeToolExecutionEnd = Schema.decodeUnknownExit(PrimeToolExecutionEnd);
const decodeUsageMessage = Schema.decodeUnknownExit(PrimeUsageMessage);
const decodeAssistantOutcome = Schema.decodeUnknownExit(PrimeAssistantOutcome);
const decodeAgentEnd = Schema.decodeUnknownExit(PrimeAgentEnd);
const decodeProcessExit = Schema.decodeUnknownExit(PrimeProcessExit);
const decodeAgentSettled = Schema.decodeUnknownExit(PrimeAgentSettled);
const decodeSettlementError = Schema.decodeUnknownExit(PrimeSettlementError);
const decodeExtensionUiRequest = Schema.decodeUnknownExit(PrimeExtensionUiRequest);

type PendingPrimeRequest =
  | { readonly kind: "approval"; readonly primeRequestId: string }
  | {
      readonly kind: "dialog";
      readonly primeRequestId: string;
      readonly method: "select" | "confirm" | "input" | "editor";
    };

function primeFailureFromMessages(
  messages: ReadonlyArray<unknown>,
): { readonly stopReason: string; readonly errorMessage: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const decoded = decodeAssistantOutcome(messages[index]);
    if (Exit.isFailure(decoded)) continue;
    const errorMessage = decoded.value.errorMessage?.trim();
    if (decoded.value.stopReason === "error" || errorMessage) {
      return {
        stopReason: decoded.value.stopReason?.trim() || "error",
        errorMessage: errorMessage || "Prime Agent reported an assistant error.",
      };
    }
    return undefined;
  }
  return undefined;
}

interface PrimeSessionContext {
  readonly threadId: ThreadId;
  readonly rpc: PrimeRpcClient;
  readonly scope: Scope.Closeable;
  session: ProviderSession;
  activeTurnId: TurnId | undefined;
  completion: Deferred.Deferred<void> | undefined;
  readonly pendingRequests: Map<ApprovalRequestId, PendingPrimeRequest>;
  turns: Array<{ id: TurnId; items: Array<unknown> }>;
  currentProvider: string | undefined;
  currentModelSlug: string | undefined;
  latestAgentEndMessages: ReadonlyArray<unknown> | undefined;
  turnStarted: boolean;
  settlementPending: boolean;
  stopped: boolean;
}

export interface PrimeAdapterLiveOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly instanceId?: ProviderInstanceId;
}

export function makePrimeAdapter(settings: PrimeSettings, options?: PrimeAdapterLiveOptions) {
  return Effect.gen(function* () {
    const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("prime");
    const crypto = yield* Crypto.Crypto;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;
    const sessionDir = settings.sessionDir.trim()
      ? path.resolve(settings.sessionDir)
      : path.join(serverConfig.stateDir, "prime-agent", boundInstanceId, "sessions");
    const daemonSocket = settings.daemonSocket.trim()
      ? path.resolve(settings.daemonSocket)
      : path.join(serverConfig.stateDir, "prime-agent", "daemon.sock");
    const extensionPath = path.join(
      serverConfig.stateDir,
      "prime-agent",
      "t3-approval-extension.mjs",
    );
    const sessions = new Map<ThreadId, PrimeSessionContext>();
    const runtimeEvents = yield* PubSub.unbounded<ProviderRuntimeEvent>();
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const randomUUIDv4 = crypto.randomUUIDv4.pipe(Effect.orDie);
    const stamp = Effect.all({
      eventId: randomUUIDv4.pipe(Effect.map(EventId.make)),
      createdAt: nowIso,
    });
    const publish = (event: ProviderRuntimeEvent) => PubSub.publish(runtimeEvents, event);
    const waitForPrimeIdle = (rpc: PrimeRpcClient) =>
      Effect.gen(function* () {
        for (;;) {
          const response = yield* rpc.request({ type: "get_state" });
          const state = yield* decodePrimeState(response.data);
          if (!state.isStreaming) return;
          yield* Effect.sleep(25);
        }
      });
    const requireSession = (
      threadId: ThreadId,
    ): Effect.Effect<PrimeSessionContext, ProviderAdapterSessionNotFoundError> => {
      const session = sessions.get(threadId);
      return session === undefined
        ? Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }))
        : Effect.succeed(session);
    };

    const handlePrimeEvent = (ctx: PrimeSessionContext, raw: unknown) =>
      Effect.gen(function* () {
        if (sessions.get(ctx.threadId) !== ctx || ctx.stopped) return;
        const processExit = decodeProcessExit(raw);
        if (Exit.isSuccess(processExit)) {
          const turnId = ctx.activeTurnId;
          const updatedAt = yield* nowIso;
          const message = `Prime RPC process exited with code ${processExit.value.exitCode}.`;
          const { activeTurnId: _activeTurnId, ...failedSession } = ctx.session;
          sessions.delete(ctx.threadId);
          ctx.stopped = true;
          ctx.activeTurnId = undefined;
          ctx.session = { ...failedSession, status: "error", updatedAt, lastError: message };
          if (turnId !== undefined) {
            yield* publish({
              type: "turn.aborted",
              ...(yield* stamp),
              provider: PROVIDER,
              providerInstanceId: boundInstanceId,
              threadId: ctx.threadId,
              turnId,
              payload: { reason: message },
              raw: { source: "prime.rpc", messageType: "process_exit", payload: raw },
            });
          }
          yield* publish({
            type: "session.state.changed",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            payload: { state: "error", reason: message },
            raw: { source: "prime.rpc", messageType: "process_exit", payload: raw },
          });
          if (ctx.completion !== undefined) {
            yield* Deferred.succeed(ctx.completion, undefined);
            ctx.completion = undefined;
          }
          yield* Scope.close(ctx.scope, Exit.void).pipe(Effect.forkDetach);
          return;
        }
        const turnId = ctx.activeTurnId;
        if (turnId === undefined) return;

        const settlementError = decodeSettlementError(raw);
        if (Exit.isSuccess(settlementError) && settlementError.value.turnId === String(turnId)) {
          const detail = settlementError.value.detail;
          const updatedAt = yield* nowIso;
          const { activeTurnId: _activeTurnId, ...readySession } = ctx.session;
          ctx.activeTurnId = undefined;
          ctx.settlementPending = false;
          ctx.session = { ...readySession, status: "ready", updatedAt, lastError: detail };
          yield* publish({
            type: "turn.aborted",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            payload: { reason: detail },
          });
          if (ctx.completion !== undefined) {
            yield* Deferred.succeed(ctx.completion, undefined);
            ctx.completion = undefined;
          }
          return;
        }

        const settled = decodeAgentSettled(raw);
        if (Exit.isSuccess(settled) && settled.value.turnId === String(turnId)) {
          const messages = ctx.latestAgentEndMessages ?? [];
          const failure = primeFailureFromMessages(messages);
          const completedAt = yield* nowIso;
          for (const [requestId, pending] of ctx.pendingRequests) {
            if (pending.kind !== "dialog") continue;
            ctx.pendingRequests.delete(requestId);
            yield* publish({
              type: "user-input.resolved",
              ...(yield* stamp),
              provider: PROVIDER,
              providerInstanceId: boundInstanceId,
              threadId: ctx.threadId,
              turnId,
              requestId: RuntimeRequestId.make(requestId),
              payload: { answers: { cancelled: true } },
              raw: {
                source: "prime.extension",
                messageType: "settled_without_response",
                payload: {},
              },
            });
          }
          const { activeTurnId: _activeTurnId, ...readySession } = ctx.session;
          ctx.activeTurnId = undefined;
          ctx.settlementPending = false;
          ctx.session = {
            ...readySession,
            status: "ready",
            updatedAt: completedAt,
            ...(failure ? { lastError: failure.errorMessage } : {}),
          };
          const usage = messages.reduce<(typeof PrimeUsageMessage.Type)["usage"] | undefined>(
            (latest, message) => {
              const decoded = decodeUsageMessage(message);
              return Exit.isSuccess(decoded) ? decoded.value.usage : latest;
            },
            undefined,
          );
          yield* publish({
            type: "turn.completed",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            payload: {
              state: failure ? "failed" : "completed",
              stopReason: failure?.stopReason ?? "stop",
              ...(failure ? { errorMessage: failure.errorMessage } : {}),
              ...(usage ? { usage } : {}),
            },
            raw: { source: "prime.rpc", messageType: "agent_settled", payload: raw },
          });
          if (ctx.completion !== undefined) {
            yield* Deferred.succeed(ctx.completion, undefined);
            ctx.completion = undefined;
          }
          return;
        }

        const extensionRequest = decodeExtensionUiRequest(raw);
        if (Exit.isSuccess(extensionRequest)) {
          const request = extensionRequest.value;
          const requestId = ApprovalRequestId.make(request.id);
          const runtimeRequestId = RuntimeRequestId.make(request.id);
          const isApproval =
            request.method === "select" && request.title.startsWith(PRIME_APPROVAL_TITLE_PREFIX);
          ctx.pendingRequests.set(
            requestId,
            isApproval
              ? { kind: "approval", primeRequestId: request.id }
              : { kind: "dialog", primeRequestId: request.id, method: request.method },
          );
          if (isApproval) {
            yield* publish({
              type: "request.opened",
              ...(yield* stamp),
              provider: PROVIDER,
              providerInstanceId: boundInstanceId,
              threadId: ctx.threadId,
              turnId,
              requestId: runtimeRequestId,
              payload: {
                requestType: "dynamic_tool_call",
                detail: request.title.slice(PRIME_APPROVAL_TITLE_PREFIX.length).trim(),
                args: { options: request.options },
              },
              raw: { source: "prime.extension", messageType: request.method, payload: raw },
            });
            return;
          }
          const common = {
            kind: "dialog" as const,
            method: request.method,
            title: request.title,
            questions: [],
            ...(request.timeout !== undefined ? { timeoutMs: request.timeout } : {}),
          };
          const payload =
            request.method === "select"
              ? { ...common, method: "select" as const, options: request.options }
              : request.method === "confirm"
                ? { ...common, method: "confirm" as const, message: request.message }
                : {
                    ...common,
                    method: request.method,
                    ...(request.placeholder !== undefined
                      ? { placeholder: request.placeholder }
                      : {}),
                    ...(request.prefill !== undefined ? { prefill: request.prefill } : {}),
                  };
          yield* publish({
            type: "user-input.requested",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            requestId: runtimeRequestId,
            payload,
            raw: { source: "prime.extension", messageType: request.method, payload: raw },
          });
          return;
        }

        const started = decodeAgentStart(raw);
        if (Exit.isSuccess(started)) {
          ctx.session = {
            ...ctx.session,
            status: "running",
            activeTurnId: turnId,
            updatedAt: yield* nowIso,
          };
          if (!ctx.turnStarted) {
            ctx.turnStarted = true;
            yield* publish({
              type: "turn.started",
              ...(yield* stamp),
              provider: PROVIDER,
              providerInstanceId: boundInstanceId,
              threadId: ctx.threadId,
              turnId,
              payload: ctx.session.model ? { model: ctx.session.model } : {},
              raw: { source: "prime.rpc", messageType: "agent_start", payload: raw },
            });
          }
          return;
        }

        const delta = decodeTextDelta(raw);
        if (Exit.isSuccess(delta)) {
          const item = { type: "assistant_text", text: delta.value.assistantMessageEvent.delta };
          const turn = ctx.turns.find((entry) => entry.id === turnId);
          if (turn) turn.items.push(item);
          yield* publish({
            type: "content.delta",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            payload: {
              streamKind: "assistant_text",
              delta: delta.value.assistantMessageEvent.delta,
              ...(delta.value.assistantMessageEvent.contentIndex !== undefined
                ? { contentIndex: delta.value.assistantMessageEvent.contentIndex }
                : {}),
            },
            raw: { source: "prime.rpc", messageType: "message_update", payload: raw },
          });
          return;
        }

        const thinking = decodeThinkingDelta(raw);
        if (Exit.isSuccess(thinking)) {
          yield* publish({
            type: "content.delta",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            payload: {
              streamKind: "reasoning_text",
              delta: thinking.value.assistantMessageEvent.delta,
              ...(thinking.value.assistantMessageEvent.contentIndex !== undefined
                ? { contentIndex: thinking.value.assistantMessageEvent.contentIndex }
                : {}),
            },
            raw: { source: "prime.rpc", messageType: "message_update", payload: raw },
          });
          return;
        }

        const toolStarted = decodeToolExecutionStart(raw);
        if (Exit.isSuccess(toolStarted)) {
          yield* publish({
            type: "item.started",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            itemId: RuntimeItemId.make(toolStarted.value.toolCallId),
            payload: {
              itemType:
                toolStarted.value.toolName === "bash"
                  ? "command_execution"
                  : toolStarted.value.toolName === "edit"
                    ? "file_change"
                    : "dynamic_tool_call",
              status: "inProgress",
              title: toolStarted.value.toolName,
              data: { args: toolStarted.value.args },
            },
            raw: {
              source: "prime.rpc",
              messageType: "tool_execution_start",
              payload: raw,
            },
          });
          return;
        }

        const toolUpdated = decodeToolExecutionUpdate(raw);
        if (Exit.isSuccess(toolUpdated)) {
          yield* publish({
            type: "item.updated",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            itemId: RuntimeItemId.make(toolUpdated.value.toolCallId),
            payload: {
              itemType:
                toolUpdated.value.toolName === "bash"
                  ? "command_execution"
                  : toolUpdated.value.toolName === "edit"
                    ? "file_change"
                    : "dynamic_tool_call",
              status: "inProgress",
              title: toolUpdated.value.toolName,
              data: { args: toolUpdated.value.args, result: toolUpdated.value.partialResult },
            },
            raw: {
              source: "prime.rpc",
              messageType: "tool_execution_update",
              payload: raw,
            },
          });
          return;
        }

        const toolEnded = decodeToolExecutionEnd(raw);
        if (Exit.isSuccess(toolEnded)) {
          yield* publish({
            type: "item.completed",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId: ctx.threadId,
            turnId,
            itemId: RuntimeItemId.make(toolEnded.value.toolCallId),
            payload: {
              itemType:
                toolEnded.value.toolName === "bash"
                  ? "command_execution"
                  : toolEnded.value.toolName === "edit"
                    ? "file_change"
                    : "dynamic_tool_call",
              status: toolEnded.value.isError ? "failed" : "completed",
              title: toolEnded.value.toolName,
              data: { result: toolEnded.value.result },
            },
            raw: {
              source: "prime.rpc",
              messageType: "tool_execution_end",
              payload: raw,
            },
          });
          return;
        }

        const ended = decodeAgentEnd(raw);
        if (Exit.isSuccess(ended)) {
          const turn = ctx.turns.find((entry) => entry.id === turnId);
          if (turn) turn.items.push(...ended.value.messages);
          ctx.latestAgentEndMessages = ended.value.messages;
          if (!ctx.settlementPending) {
            ctx.settlementPending = true;
            yield* waitForPrimeIdle(ctx.rpc).pipe(
              Effect.flatMap(() =>
                ctx.rpc.publishInternal({
                  type: "t3_prime_agent_settled",
                  turnId: String(turnId),
                }),
              ),
              Effect.catch((cause) =>
                ctx.rpc.publishInternal({
                  type: "t3_prime_settlement_error",
                  turnId: String(turnId),
                  detail: cause.message,
                }),
              ),
              Effect.forkIn(ctx.scope),
            );
          }
          return;
        }
      });

    const stopSessionInternal = (ctx: PrimeSessionContext) =>
      Effect.gen(function* () {
        if (ctx.stopped) return;
        ctx.stopped = true;
        sessions.delete(ctx.threadId);
        yield* ctx.rpc.close;
        yield* Scope.close(ctx.scope, Exit.void);
        if (ctx.completion !== undefined) {
          yield* Deferred.succeed(ctx.completion, undefined);
        }
        yield* publish({
          type: "session.exited",
          ...(yield* stamp),
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          threadId: ctx.threadId,
          payload: { exitKind: "graceful" },
        });
      });

    const startSession: PrimeAdapterShape["startSession"] = (input) =>
      Effect.gen(function* () {
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }
        const runtimeMode =
          input.runtimeMode === "approval-required" || input.runtimeMode === "full-access"
            ? input.runtimeMode
            : "approval-required";
        if (!input.cwd?.trim()) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "cwd is required and must be non-empty.",
          });
        }
        const existing = sessions.get(input.threadId);
        if (existing !== undefined) yield* stopSessionInternal(existing);

        yield* fileSystem.makeDirectory(sessionDir, { recursive: true }).pipe(
          Effect.andThen(
            fileSystem.makeDirectory(path.dirname(extensionPath), { recursive: true }),
          ),
          Effect.andThen(
            fileSystem.writeFileString(extensionPath, PRIME_APPROVAL_EXTENSION_SOURCE),
          ),
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "prepare",
                detail: "Could not prepare the isolated Prime runtime directory.",
                cause,
              }),
          ),
        );
        const sessionScope = yield* Scope.make("sequential");
        let sessionScopeTransferred = false;
        yield* Effect.addFinalizer(() =>
          sessionScopeTransferred ? Effect.void : Scope.close(sessionScope, Exit.void),
        );
        const args = [
          "--session-dir",
          sessionDir,
          "--daemon-socket",
          daemonSocket,
          "--extension",
          extensionPath,
        ];
        const requestedModel =
          input.modelSelection?.instanceId === boundInstanceId
            ? input.modelSelection.model
            : settings.model || undefined;
        const selectedModel = requestedModel
          ? decodePrimeModelSlug(requestedModel, settings.provider || undefined)
          : undefined;
        if (selectedModel?.provider) args.push("--provider", selectedModel.provider);
        else if (settings.provider) args.push("--provider", settings.provider);
        if (selectedModel) args.push("--model", selectedModel.modelId);
        const resumeCursor =
          input.resumeCursor === undefined
            ? undefined
            : yield* Schema.decodeUnknownEffect(
                Schema.Struct({
                  version: Schema.Literal(PRIME_RESUME_VERSION),
                  sessionId: Schema.String,
                  sessionFile: Schema.String,
                }),
              )(input.resumeCursor).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapterValidationError({
                      provider: PROVIDER,
                      operation: "startSession",
                      issue: "Invalid Prime resume cursor.",
                      cause,
                    }),
                ),
              );
        if (resumeCursor !== undefined) {
          const resumeFile = path.resolve(resumeCursor.sessionFile);
          const relativeResumeFile = path.relative(sessionDir, resumeFile);
          if (relativeResumeFile.startsWith("..") || path.isAbsolute(relativeResumeFile)) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: "Prime resume cursor points outside this instance's session directory.",
            });
          }
          args.push("--resume", resumeFile);
        }

        const rpc = yield* spawnPrimeRpcClient({
          binaryPath: settings.binaryPath,
          args,
          cwd: input.cwd.trim(),
          environment: {
            ...options?.environment,
            T3_PRIME_RUNTIME_MODE: runtimeMode,
          },
        }).pipe(
          Effect.provideService(Scope.Scope, sessionScope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "spawn",
                detail: cause.message,
                cause,
              }),
          ),
        );
        const stateResponse = yield* rpc.request({ type: "get_state" }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "get_state",
                detail: cause.message,
                cause,
              }),
          ),
        );
        const state = yield* decodePrimeState(stateResponse.data).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "get_state",
                detail: "Prime returned an invalid state snapshot.",
                cause,
              }),
          ),
        );
        if (
          resumeCursor !== undefined &&
          (state.isStreaming ||
            state.sessionId !== resumeCursor.sessionId ||
            path.resolve(state.sessionFile) !== path.resolve(resumeCursor.sessionFile))
        ) {
          yield* rpc.close;
          yield* Scope.close(sessionScope, Exit.void);
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "Prime did not resume the exact idle session identified by the cursor.",
          });
        }
        const createdAt = yield* nowIso;
        const currentProvider = selectedModel?.provider ?? state.model?.provider;
        const currentModelSlug = requestedModel
          ? requestedModel
          : state.model?.provider
            ? encodePrimeModelSlug(state.model.provider, state.model.id)
            : state.model?.id;
        const session: ProviderSession = {
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          status: "ready",
          runtimeMode,
          cwd: input.cwd.trim(),
          model: currentModelSlug,
          threadId: input.threadId,
          resumeCursor: {
            version: PRIME_RESUME_VERSION,
            sessionId: state.sessionId,
            sessionFile: state.sessionFile,
          },
          createdAt,
          updatedAt: createdAt,
        };
        const ctx: PrimeSessionContext = {
          threadId: input.threadId,
          rpc,
          scope: sessionScope,
          session,
          activeTurnId: undefined,
          completion: undefined,
          pendingRequests: new Map(),
          turns: [],
          currentProvider,
          currentModelSlug,
          latestAgentEndMessages: undefined,
          turnStarted: false,
          settlementPending: false,
          stopped: false,
        };
        sessions.set(input.threadId, ctx);
        sessionScopeTransferred = true;
        yield* Stream.runForEach(rpc.events, (event) => handlePrimeEvent(ctx, event)).pipe(
          Effect.forkIn(sessionScope),
        );
        yield* publish({
          type: "session.started",
          ...(yield* stamp),
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          threadId: input.threadId,
          payload: { resume: session.resumeCursor },
        });
        yield* publish({
          type: "thread.started",
          ...(yield* stamp),
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          threadId: input.threadId,
          payload: { providerThreadId: state.sessionId },
        });
        return session;
      }).pipe(Effect.scoped);

    const sendTurn: PrimeAdapterShape["sendTurn"] = (input) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(input.threadId);
        if (ctx.activeTurnId !== undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "prompt",
            detail: "A Prime turn is already active.",
          });
        }
        const message = input.input?.trim() ?? "";
        const images = yield* Effect.forEach(input.attachments ?? [], (attachment) => {
          const attachmentPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment,
          });
          if (!attachmentPath) {
            return Effect.fail(
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "prompt",
                detail: `Invalid attachment id '${attachment.id}'.`,
              }),
            );
          }
          return fileSystem.readFile(attachmentPath).pipe(
            Effect.map(
              (bytes) =>
                ({
                  type: "image",
                  data: Buffer.from(bytes).toString("base64"),
                  mimeType: attachment.mimeType,
                }) as const,
            ),
            Effect.mapError(
              (cause) =>
                new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "prompt",
                  detail: cause.message,
                  cause,
                }),
            ),
          );
        });
        if (!message && images.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Turn requires non-empty text.",
          });
        }
        if (
          input.modelSelection?.instanceId === boundInstanceId &&
          input.modelSelection.model !== ctx.currentModelSlug
        ) {
          const selection = decodePrimeModelSlug(
            input.modelSelection.model,
            settings.provider || ctx.currentProvider,
          );
          if (!selection.provider) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "sendTurn",
              issue: "Prime model switching requires a provider-qualified model.",
            });
          }
          yield* ctx.rpc
            .request({
              type: "set_model",
              provider: selection.provider,
              modelId: selection.modelId,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method: "set_model",
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
          ctx.currentProvider = selection.provider;
          ctx.currentModelSlug = input.modelSelection.model;
          ctx.session = {
            ...ctx.session,
            model: input.modelSelection.model,
            updatedAt: yield* nowIso,
          };
        }
        const turnId = TurnId.make(yield* randomUUIDv4);
        const completion = yield* Deferred.make<void>();
        ctx.activeTurnId = turnId;
        ctx.completion = completion;
        ctx.latestAgentEndMessages = undefined;
        ctx.turnStarted = false;
        ctx.settlementPending = false;
        ctx.turns.push({
          id: turnId,
          items: [
            ...(message ? [{ type: "user_text", text: message }] : []),
            ...images.map((image) => ({ type: "user_image", mimeType: image.mimeType })),
          ],
        });
        yield* ctx.rpc
          .request({ type: "prompt", message, ...(images.length > 0 ? { images } : {}) })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "prompt",
                  detail: cause.message,
                  cause,
                }),
            ),
            Effect.tapError((error) =>
              Effect.gen(function* () {
                if (ctx.activeTurnId !== turnId) return;
                const updatedAt = yield* nowIso;
                const { activeTurnId: _activeTurnId, ...readySession } = ctx.session;
                ctx.activeTurnId = undefined;
                ctx.completion = undefined;
                ctx.session = {
                  ...readySession,
                  status: "ready",
                  updatedAt,
                  lastError: error.detail,
                };
                yield* publish({
                  type: "turn.aborted",
                  ...(yield* stamp),
                  provider: PROVIDER,
                  providerInstanceId: boundInstanceId,
                  threadId: input.threadId,
                  turnId,
                  payload: { reason: error.detail },
                });
              }),
            ),
          );
        yield* Deferred.await(completion);
        return { threadId: input.threadId, turnId, resumeCursor: ctx.session.resumeCursor };
      });

    const interruptTurn: PrimeAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const activeTurnId = ctx.activeTurnId;
        if (activeTurnId === undefined || (turnId !== undefined && activeTurnId !== turnId)) return;
        yield* ctx.rpc.request({ type: "abort" }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "abort",
                detail: cause.message,
                cause,
              }),
          ),
        );
        if (ctx.activeTurnId !== activeTurnId) return;
        for (const pending of ctx.pendingRequests.values()) {
          yield* ctx.rpc
            .notify({
              type: "extension_ui_response",
              id: pending.primeRequestId,
              cancelled: true,
            })
            .pipe(Effect.ignore);
        }
        ctx.pendingRequests.clear();
        const updatedAt = yield* nowIso;
        const { activeTurnId: _activeTurnId, ...readySession } = ctx.session;
        ctx.activeTurnId = undefined;
        ctx.session = { ...readySession, status: "ready", updatedAt };
        yield* publish({
          type: "turn.aborted",
          ...(yield* stamp),
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          threadId,
          turnId: activeTurnId,
          payload: { reason: "Interrupted by user." },
          raw: { source: "prime.rpc", messageType: "abort", payload: {} },
        });
        if (ctx.completion !== undefined) {
          yield* Deferred.succeed(ctx.completion, undefined);
          ctx.completion = undefined;
        }
      });

    const requirePendingRequest = (ctx: PrimeSessionContext, requestId: ApprovalRequestId) => {
      const pending = ctx.pendingRequests.get(requestId);
      return pending === undefined
        ? Effect.fail(
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "extension_ui_response",
              detail: "No matching Prime request is pending.",
            }),
          )
        : Effect.succeed(pending);
    };

    const sendExtensionResponse = (
      ctx: PrimeSessionContext,
      requestId: ApprovalRequestId,
      response: Readonly<Record<string, unknown>>,
    ) =>
      ctx.rpc.notify({ type: "extension_ui_response", id: requestId, ...response }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "extension_ui_response",
              detail: cause.message,
              cause,
            }),
        ),
      );

    return {
      provider: PROVIDER,
      capabilities: { sessionModelSwitch: "in-session" },
      startSession,
      sendTurn,
      interruptTurn,
      respondToRequest: (threadId, requestId, decision) =>
        Effect.gen(function* () {
          const ctx = yield* requireSession(threadId);
          const pending = yield* requirePendingRequest(ctx, requestId);
          if (pending.kind !== "approval") {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "respondToRequest",
              issue: "The pending Prime request is a user-input dialog.",
            });
          }
          const value =
            decision === "acceptForSession"
              ? "Allow for session"
              : decision === "accept"
                ? "Allow once"
                : "Reject";
          yield* sendExtensionResponse(ctx, requestId, { value });
          ctx.pendingRequests.delete(requestId);
          yield* publish({
            type: "request.resolved",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId,
            turnId: ctx.activeTurnId,
            requestId: RuntimeRequestId.make(requestId),
            payload: { requestType: "dynamic_tool_call", decision },
            raw: {
              source: "prime.extension",
              messageType: "extension_ui_response",
              payload: { decision },
            },
          });
        }),
      respondToUserInput: (threadId, requestId, answers) =>
        Effect.gen(function* () {
          const ctx = yield* requireSession(threadId);
          const pending = yield* requirePendingRequest(ctx, requestId);
          if (pending.kind !== "dialog") {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "respondToUserInput",
              issue: "The pending Prime request is an approval.",
            });
          }
          const response =
            answers.cancelled === true
              ? { cancelled: true }
              : pending.method === "confirm"
                ? { confirmed: answers.confirmed === true }
                : typeof answers.value === "string"
                  ? { value: answers.value }
                  : { cancelled: true };
          yield* sendExtensionResponse(ctx, requestId, response);
          ctx.pendingRequests.delete(requestId);
          yield* publish({
            type: "user-input.resolved",
            ...(yield* stamp),
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            threadId,
            turnId: ctx.activeTurnId,
            requestId: RuntimeRequestId.make(requestId),
            payload: { answers },
            raw: {
              source: "prime.extension",
              messageType: "extension_ui_response",
              payload: response,
            },
          });
        }),
      stopSession: (threadId) => requireSession(threadId).pipe(Effect.flatMap(stopSessionInternal)),
      listSessions: () => Effect.sync(() => Array.from(sessions.values(), (ctx) => ctx.session)),
      hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
      readThread: (threadId) =>
        requireSession(threadId).pipe(Effect.map((ctx) => ({ threadId, turns: ctx.turns }))),
      rollbackThread: (threadId) =>
        requireSession(threadId).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "rollbackThread",
                issue: "Prime RPC does not expose durable turn rollback.",
              }),
            ),
          ),
        ),
      stopAll: () =>
        Effect.forEach(Array.from(sessions.values()), stopSessionInternal, { discard: true }),
      streamEvents: Stream.fromPubSub(runtimeEvents),
    } satisfies PrimeAdapterShape;
  });
}
