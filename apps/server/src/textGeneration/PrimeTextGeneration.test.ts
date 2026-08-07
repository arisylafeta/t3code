// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { PrimeSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { makePrimeTextGeneration } from "./PrimeTextGeneration.ts";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../scripts/prime-rpc-mock-agent.ts");
const decodePrimeSettings = Schema.decodeSync(PrimeSettings);
const encodeTitleResponse = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String })),
);
const testLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-prime-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

async function makeMockPrimeWrapper(): Promise<string> {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prime-text-mock-"));
  const wrapperPath = NodePath.join(directory, "prime-agent");
  await NodeFSP.writeFile(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
    "utf8",
  );
  await NodeFSP.chmod(wrapperPath, 0o755);
  return wrapperPath;
}

it.layer(testLayer)("PrimeTextGeneration", (it) => {
  it.effect("generates structured titles through isolated Prime RPC", () =>
    Effect.gen(function* () {
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const textGeneration = yield* makePrimeTextGeneration(decodePrimeSettings({ binaryPath }), {
        ...process.env,
        T3_PRIME_MOCK_PROMPT_RESPONSE: encodeTitleResponse({
          title: "  Prime adapter integration  ",
        }),
      });
      const generated = yield* textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "Add Prime Agent to T3 Code.",
        modelSelection: {
          instanceId: ProviderInstanceId.make("prime"),
          model: "openai-codex::gpt-5.6-sol",
        },
      });

      expect(generated).toEqual({ title: "Prime adapter integration" });
    }),
  );
});
