import {
  type PrimeSettings,
  ProviderDriverKind,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import { ServerConfig } from "../../config.ts";
import { spawnPrimeRpcClient } from "../prime/PrimeRpcClient.ts";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";

const DRIVER = ProviderDriverKind.make("prime");
const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const VERSION_TIMEOUT = 4_000;
const RPC_TIMEOUT = 15_000;
const PREFERRED_PRIME_MODEL_SLUGS = ["openai-codex::gpt-5.6-sol", "openai-codex::gpt-5.4"] as const;

const PrimeModelsResponse = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      provider: Schema.String,
      reasoning: Schema.optional(Schema.Boolean),
      input: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});
const decodeModels = Schema.decodeUnknownEffect(PrimeModelsResponse);

export const encodePrimeModelSlug = (provider: string, modelId: string): string =>
  `${provider}::${modelId}`;

export function decodePrimeModelSlug(
  slug: string,
  fallbackProvider?: string,
): { provider?: string; modelId: string } {
  const separator = slug.indexOf("::");
  return separator < 0
    ? { ...(fallbackProvider ? { provider: fallbackProvider } : {}), modelId: slug }
    : { provider: slug.slice(0, separator), modelId: slug.slice(separator + 2) };
}

const withRuntimeModes = (snapshot: ServerProviderDraft): ServerProviderDraft => ({
  ...snapshot,
  supportedRuntimeModes: ["approval-required", "full-access"],
});

function withPrimeDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
  settings: PrimeSettings,
): ReadonlyArray<ServerProviderModel> {
  if (models.length === 0) return models;
  const configured = settings.model.trim();
  const configuredSlug = configured
    ? settings.provider
      ? encodePrimeModelSlug(settings.provider, configured)
      : configured
    : undefined;
  const defaultSlug =
    (configuredSlug && models.some((model) => model.slug === configuredSlug)
      ? configuredSlug
      : undefined) ??
    PREFERRED_PRIME_MODEL_SLUGS.find((slug) => models.some((model) => model.slug === slug)) ??
    models[0]!.slug;
  return models.map((model) => {
    if (model.slug === defaultSlug) return { ...model, isDefault: true };
    if (!model.isDefault) return model;
    const { isDefault: _isDefault, ...rest } = model;
    return rest;
  });
}

const modelsFromSettings = (settings: PrimeSettings): ReadonlyArray<ServerProviderModel> => {
  const configured = settings.model.trim();
  const builtIn = configured
    ? [
        {
          slug: settings.provider
            ? encodePrimeModelSlug(settings.provider, configured)
            : configured,
          name: configured,
          isCustom: false,
          capabilities: EMPTY_CAPABILITIES,
        } satisfies ServerProviderModel,
      ]
    : [];
  return withPrimeDefaultModel(
    providerModelsFromSettings(builtIn, settings.customModels, EMPTY_CAPABILITIES),
    settings,
  );
};

export const buildInitialPrimeProviderSnapshot = Effect.fn("buildInitialPrimeProviderSnapshot")(
  function* (settings: PrimeSettings) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return withRuntimeModes(
      buildServerProvider({
        driver: DRIVER,
        presentation: {
          displayName: "Prime Agent",
          badgeLabel: "Adapter",
          showInteractionModeToggle: false,
          requiresNewThreadForModelChange: false,
        },
        enabled: settings.enabled,
        checkedAt,
        models: modelsFromSettings(settings),
        probe: settings.enabled
          ? {
              installed: true,
              version: null,
              status: "warning",
              auth: { status: "unknown" },
              message: "Checking Prime Agent RPC availability...",
            }
          : {
              installed: false,
              version: null,
              status: "warning",
              auth: { status: "unknown" },
              message: "Prime Agent is disabled in T3 Code settings.",
            },
      }),
    );
  },
);

export const checkPrimeProviderStatus = Effect.fn("checkPrimeProviderStatus")(function* (
  settings: PrimeSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = modelsFromSettings(settings);
  if (!settings.enabled) return yield* buildInitialPrimeProviderSnapshot(settings);

  const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
    env: environment,
  });
  const versionExit = yield* spawnAndCollect(
    settings.binaryPath,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      extendEnv: true,
      shell: spawnCommand.shell,
    }),
  ).pipe(Effect.timeoutOption(VERSION_TIMEOUT), Effect.result);

  if (Result.isFailure(versionExit) || Option.isNone(versionExit.success)) {
    const missing = Result.isFailure(versionExit) && isCommandMissingCause(versionExit.failure);
    return withRuntimeModes(
      buildServerProvider({
        driver: DRIVER,
        presentation: { displayName: "Prime Agent", badgeLabel: "Adapter" },
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: missing
            ? "Prime Agent (`prime-agent`) is not installed or not on PATH."
            : "Prime Agent version probe timed out or failed.",
        },
      }),
    );
  }

  const versionResult = versionExit.success.value;
  const version = parseGenericCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
  if (versionResult.code !== 0) {
    return withRuntimeModes(
      buildServerProvider({
        driver: DRIVER,
        presentation: { displayName: "Prime Agent", badgeLabel: "Adapter" },
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: "Prime Agent is installed but failed to run.",
        },
      }),
    );
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const probeSessionDir = path.join(config.stateDir, "prime-agent", "probe-sessions");
  const daemonSocket = settings.daemonSocket.trim()
    ? path.resolve(settings.daemonSocket)
    : path.join(config.stateDir, "prime-agent", "daemon.sock");
  yield* fileSystem.makeDirectory(probeSessionDir, { recursive: true }).pipe(Effect.ignore);

  const modelExit = yield* Effect.gen(function* () {
    const rpc = yield* spawnPrimeRpcClient({
      binaryPath: settings.binaryPath,
      args: [
        "--session-dir",
        probeSessionDir,
        "--daemon-socket",
        daemonSocket,
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
      ],
      cwd: config.baseDir,
      environment,
    });
    const response = yield* rpc.request({ type: "get_available_models" });
    const decoded = yield* decodeModels(response.data);
    yield* rpc.close;
    return decoded.models;
  }).pipe(Effect.scoped, Effect.timeoutOption(RPC_TIMEOUT), Effect.exit);

  if (Exit.isFailure(modelExit) || Option.isNone(modelExit.value)) {
    return withRuntimeModes(
      buildServerProvider({
        driver: DRIVER,
        presentation: { displayName: "Prime Agent", badgeLabel: "Adapter" },
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message: "Prime Agent RPC model discovery failed or timed out.",
        },
      }),
    );
  }

  const seen = new Set<string>();
  const discovered = modelExit.value.value.flatMap((model): Array<ServerProviderModel> => {
    const slug = encodePrimeModelSlug(model.provider, model.id);
    if (seen.has(slug)) return [];
    seen.add(slug);
    return [
      {
        slug,
        name: `${model.name.trim() || model.id} · ${model.provider}`,
        isCustom: false,
        capabilities: EMPTY_CAPABILITIES,
      },
    ];
  });
  return withRuntimeModes(
    buildServerProvider({
      driver: DRIVER,
      presentation: {
        displayName: "Prime Agent",
        badgeLabel: "Adapter",
        showInteractionModeToggle: false,
        requiresNewThreadForModelChange: false,
      },
      enabled: true,
      checkedAt,
      models: withPrimeDefaultModel(
        providerModelsFromSettings(discovered, settings.customModels, EMPTY_CAPABILITIES),
        settings,
      ),
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
      },
    }),
  );
});
