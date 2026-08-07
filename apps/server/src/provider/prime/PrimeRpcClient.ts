import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

const PrimeEnvelope = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
});

const PrimeRpcResponse = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("response"),
  command: Schema.String,
  success: Schema.Boolean,
  data: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});

export type PrimeRpcResponse = typeof PrimeRpcResponse.Type;

export class PrimeRpcError extends Schema.TaggedErrorClass<PrimeRpcError>()("PrimeRpcError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Prime RPC ${this.operation} failed: ${this.detail}`;
  }
}

export interface PrimeRpcClient {
  readonly request: (
    command: Readonly<Record<string, unknown>> & { readonly type: string },
    options?: { readonly timeoutMs?: number | null },
  ) => Effect.Effect<PrimeRpcResponse, PrimeRpcError>;
  readonly notify: (
    command: Readonly<Record<string, unknown>> & { readonly type: string },
  ) => Effect.Effect<void, PrimeRpcError>;
  readonly events: Stream.Stream<unknown>;
  readonly publishInternal: (event: unknown) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export interface PrimeRpcSpawnOptions {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
}

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEnvelope = Schema.decodeUnknownEffect(PrimeEnvelope);
const decodeResponse = Schema.decodeUnknownEffect(PrimeRpcResponse);
const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const spawnPrimeRpcClient = Effect.fn("PrimeRpcClient.spawn")(function* (
  options: PrimeRpcSpawnOptions,
): Effect.fn.Return<
  PrimeRpcClient,
  PrimeRpcError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawnCommand = yield* resolveSpawnCommand(
    options.binaryPath,
    ["--mode", "rpc", ...options.args],
    options.environment ? { env: options.environment, extendEnv: true } : {},
  );
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: options.cwd,
        ...(options.environment
          ? { env: options.environment, extendEnv: true }
          : { extendEnv: true }),
        shell: spawnCommand.shell,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new PrimeRpcError({
            operation: "spawn",
            detail: "Failed to start the process.",
            cause,
          }),
      ),
    );

  const outgoing = yield* Queue.unbounded<Uint8Array>();
  const incoming = yield* PubSub.unbounded<unknown>();
  const pending = new Map<string, Deferred.Deferred<PrimeRpcResponse, PrimeRpcError>>();
  const encoder = new TextEncoder();
  let requestSequence = 0;
  let stderr = "";

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catch((cause) => Effect.logDebug("Prime RPC stdin closed.", { cause })),
    Effect.forkScoped,
  );

  const dispatchLine = (line: string) =>
    Effect.gen(function* () {
      if (line.length === 0) return;
      const raw = yield* decodeJson(line).pipe(
        Effect.mapError(
          (cause) =>
            new PrimeRpcError({ operation: "decode", detail: "Invalid JSON output.", cause }),
        ),
      );
      const envelope = yield* decodeEnvelope(raw).pipe(
        Effect.mapError(
          (cause) =>
            new PrimeRpcError({ operation: "decode", detail: "Invalid event envelope.", cause }),
        ),
      );
      if (envelope.type === "response") {
        const response = yield* decodeResponse(raw).pipe(
          Effect.mapError(
            (cause) =>
              new PrimeRpcError({ operation: "decode", detail: "Invalid response.", cause }),
          ),
        );
        const waiter = pending.get(response.id);
        if (waiter !== undefined) {
          yield* Deferred.succeed(waiter, response);
        }
        return;
      }
      yield* PubSub.publish(incoming, raw);
    });

  yield* Effect.gen(function* () {
    const decoder = new TextDecoder();
    let buffer = "";
    yield* Stream.runForEach(child.stdout, (chunk) =>
      Effect.gen(function* () {
        buffer += decoder.decode(chunk, { stream: true });
        while (true) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          yield* dispatchLine(line);
        }
      }),
    );
    buffer += decoder.decode();
    if (buffer.length > 0) {
      yield* dispatchLine(buffer.replace(/\r$/, ""));
    }
  }).pipe(
    Effect.catch((cause) => Effect.logError("Prime RPC stdout failed.", { cause })),
    Effect.forkScoped,
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderr = `${stderr}${chunk}`.slice(-4_000);
      }),
    ),
    Effect.catch((cause) => Effect.logDebug("Prime RPC stderr closed.", { cause })),
    Effect.forkScoped,
  );

  yield* child.exitCode.pipe(
    Effect.flatMap((exitCode) =>
      Effect.gen(function* () {
        const failure = new PrimeRpcError({
          operation: "process",
          detail: `Process exited with code ${Number(exitCode)}.${stderr.trim() ? ` ${stderr.trim()}` : ""}`,
        });
        for (const waiter of pending.values()) {
          yield* Deferred.fail(waiter, failure);
        }
        pending.clear();
        yield* PubSub.publish(incoming, {
          type: "t3_prime_process_exit",
          exitCode: Number(exitCode),
        });
      }),
    ),
    Effect.catch((cause) => Effect.logDebug("Prime RPC exit monitor failed.", { cause })),
    Effect.forkScoped,
  );

  const request: PrimeRpcClient["request"] = (command, options) =>
    Effect.gen(function* () {
      const id = `t3-${++requestSequence}`;
      const response = yield* Deferred.make<PrimeRpcResponse, PrimeRpcError>();
      pending.set(id, response);
      const encoded = yield* encodeJson({ ...command, id }).pipe(
        Effect.mapError(
          (cause) =>
            new PrimeRpcError({
              operation: command.type,
              detail: "Could not encode request.",
              cause,
            }),
        ),
      );
      yield* Queue.offer(outgoing, encoder.encode(`${encoded}\n`));
      const awaited = Deferred.await(response);
      const result = yield* (
        options?.timeoutMs === null
          ? awaited
          : awaited.pipe(
              Effect.timeoutOption(options?.timeoutMs ?? 30_000),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new PrimeRpcError({ operation: command.type, detail: "Request timed out." }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            )
      ).pipe(Effect.ensuring(Effect.sync(() => pending.delete(id))));
      if (!result.success) {
        return yield* new PrimeRpcError({
          operation: command.type,
          detail: result.error ?? "Request failed.",
        });
      }
      return result;
    });

  const notify: PrimeRpcClient["notify"] = (command) =>
    encodeJson(command).pipe(
      Effect.mapError(
        (cause) =>
          new PrimeRpcError({ operation: command.type, detail: "Could not encode event.", cause }),
      ),
      Effect.flatMap((encoded) => Queue.offer(outgoing, encoder.encode(`${encoded}\n`))),
      Effect.asVoid,
    );

  return {
    request,
    notify,
    events: Stream.fromPubSub(incoming),
    publishInternal: (event) => PubSub.publish(incoming, event).pipe(Effect.asVoid),
    close: Queue.shutdown(outgoing).pipe(
      Effect.andThen(child.kill()),
      Effect.catch(() => Effect.void),
    ),
  };
});
