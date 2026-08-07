import { describe, expect, it } from "vite-plus/test";

import type { RuntimeMode } from "@t3tools/contracts";

import {
  buildRuntimeModeMenuAction,
  isRuntimeModeSupported,
  normalizeRuntimeMode,
  runtimeModeFromMenuEvent,
} from "./runtimeModeOptions";

describe("mobile runtime mode options", () => {
  it("keeps every legacy mode when the provider does not advertise capabilities", () => {
    const action = buildRuntimeModeMenuAction("auto", undefined);

    expect(action).toMatchObject({
      id: "options-runtime",
      subtitle: "Auto",
      subactions: [
        { id: "options:runtime:approval-required", title: "Approve actions" },
        { id: "options:runtime:auto-accept-edits", title: "Auto-accept edits" },
        { id: "options:runtime:auto", title: "Auto", state: "on" },
        { id: "options:runtime:full-access", title: "Full access" },
      ],
    });
  });

  it("filters advertised choices while retaining a stale persisted mode as the label", () => {
    const supportedModes: ReadonlyArray<RuntimeMode> = ["approval-required", "full-access"];

    const action = buildRuntimeModeMenuAction("auto", supportedModes);

    expect(action.subtitle).toBe("Auto");
    expect(action.subactions).toEqual([
      {
        id: "options:runtime:approval-required",
        title: "Approve actions",
        state: undefined,
      },
      {
        id: "options:runtime:full-access",
        title: "Full access",
        state: undefined,
      },
    ]);
    expect(isRuntimeModeSupported("auto", supportedModes)).toBe(false);
    expect(isRuntimeModeSupported("full-access", supportedModes)).toBe(true);
  });

  it("rejects unsupported and malformed runtime menu events before dispatch", () => {
    const supportedModes: ReadonlyArray<RuntimeMode> = ["approval-required", "full-access"];

    expect(runtimeModeFromMenuEvent("options:runtime:full-access", supportedModes)).toBe(
      "full-access",
    );
    expect(runtimeModeFromMenuEvent("options:runtime:auto", supportedModes)).toBeNull();
    expect(runtimeModeFromMenuEvent("options:runtime:unknown", undefined)).toBeNull();
    expect(runtimeModeFromMenuEvent("options:interaction:default", undefined)).toBeNull();
  });

  it("normalizes stale modes before a provider change is dispatched", () => {
    const supportedModes: ReadonlyArray<RuntimeMode> = ["approval-required", "full-access"];

    expect(normalizeRuntimeMode("auto", supportedModes)).toBe("approval-required");
    expect(normalizeRuntimeMode("full-access", supportedModes)).toBe("full-access");
    expect(normalizeRuntimeMode("auto", undefined)).toBe("auto");
  });
});
