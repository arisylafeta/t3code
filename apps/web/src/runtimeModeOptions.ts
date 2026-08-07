import type { RuntimeMode, ServerProvider } from "@t3tools/contracts";

export interface RuntimeModeOption {
  readonly mode: RuntimeMode;
  readonly selectable: boolean;
}

const LEGACY_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export function normalizeRuntimeMode(
  provider: Pick<ServerProvider, "supportedRuntimeModes"> | null | undefined,
  persistedMode: RuntimeMode,
): RuntimeMode {
  const supportedModes = provider?.supportedRuntimeModes;
  if (supportedModes === undefined || supportedModes.includes(persistedMode)) {
    return persistedMode;
  }
  return supportedModes.includes("approval-required")
    ? "approval-required"
    : (supportedModes[0] ?? persistedMode);
}

export function deriveRuntimeModeOptions(
  provider: Pick<ServerProvider, "supportedRuntimeModes"> | null | undefined,
  persistedMode: RuntimeMode,
): RuntimeModeOption[] {
  const selectableModes = new Set(provider?.supportedRuntimeModes ?? LEGACY_RUNTIME_MODES);

  return LEGACY_RUNTIME_MODES.filter(
    (mode) => selectableModes.has(mode) || mode === persistedMode,
  ).map((mode) => ({
    mode,
    selectable: selectableModes.has(mode),
  }));
}
