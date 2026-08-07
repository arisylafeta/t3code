// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PrimeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../config.ts";
import { checkPrimeProviderStatus } from "./PrimeProvider.ts";

const decodePrimeSettings = Schema.decodeSync(PrimeSettings);
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/prime-rpc-mock-agent.ts");

async function makeMockPrimeWrapper(): Promise<string> {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prime-provider-mock-"));
  const wrapperPath = NodePath.join(directory, "prime-agent");
  await NodeFSP.writeFile(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
    "utf8",
  );
  await NodeFSP.chmod(wrapperPath, 0o755);
  return wrapperPath;
}

const testLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-prime-provider-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

it.layer(testLayer)("PrimeProvider", (it) => {
  it.effect("discovers Prime RPC models and advertises only supported runtime modes", () =>
    Effect.gen(function* () {
      const binaryPath = yield* Effect.promise(makeMockPrimeWrapper);
      const snapshot = yield* checkPrimeProviderStatus(decodePrimeSettings({ binaryPath }));

      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.version, "0.7.0");
      assert.deepEqual(snapshot.supportedRuntimeModes, ["approval-required", "full-access"]);
      assert.deepInclude(
        snapshot.models.find((model) => model.isDefault),
        {
          slug: "openai-codex::gpt-5.6-sol",
          name: "GPT-5.6 Sol · openai-codex",
          isCustom: false,
          isDefault: true,
        },
      );
    }),
  );
});
