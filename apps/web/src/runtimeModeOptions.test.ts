import type { RuntimeMode, ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveRuntimeModeOptions, normalizeRuntimeMode } from "./runtimeModeOptions";

const allLegacyModes: RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

describe("deriveRuntimeModeOptions", () => {
  it("offers every legacy mode when provider capability metadata is absent", () => {
    expect(deriveRuntimeModeOptions(undefined, "full-access")).toEqual(
      allLegacyModes.map((mode) => ({ mode, selectable: true })),
    );
  });

  it("keeps a persisted unsupported mode visible but disables it as a choice", () => {
    const provider = {
      supportedRuntimeModes: ["approval-required", "full-access"],
    } satisfies Pick<ServerProvider, "supportedRuntimeModes">;

    expect(deriveRuntimeModeOptions(provider, "auto")).toEqual([
      { mode: "approval-required", selectable: true },
      { mode: "auto", selectable: false },
      { mode: "full-access", selectable: true },
    ]);
  });

  it("normalizes stale modes to the provider's supervised mode before dispatch", () => {
    const provider = {
      supportedRuntimeModes: ["approval-required", "full-access"],
    } satisfies Pick<ServerProvider, "supportedRuntimeModes">;

    expect(normalizeRuntimeMode(provider, "auto")).toBe("approval-required");
    expect(normalizeRuntimeMode(provider, "full-access")).toBe("full-access");
    expect(normalizeRuntimeMode(undefined, "auto")).toBe("auto");
  });
});
