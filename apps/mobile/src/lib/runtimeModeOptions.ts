import type { RuntimeMode } from "@t3tools/contracts";

const RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly value: RuntimeMode;
  readonly title: string;
}> = [
  { value: "approval-required", title: "Approve actions" },
  { value: "auto-accept-edits", title: "Auto-accept edits" },
  { value: "auto", title: "Auto" },
  { value: "full-access", title: "Full access" },
];

function runtimeModeTitle(mode: RuntimeMode): string {
  return RUNTIME_MODE_OPTIONS.find((option) => option.value === mode)?.title ?? mode;
}

export function isRuntimeModeSupported(
  mode: RuntimeMode,
  supportedModes: ReadonlyArray<RuntimeMode> | undefined,
): boolean {
  return supportedModes === undefined || supportedModes.includes(mode);
}

export function normalizeRuntimeMode(
  mode: RuntimeMode,
  supportedModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  if (supportedModes === undefined || supportedModes.includes(mode)) return mode;
  return supportedModes.includes("approval-required")
    ? "approval-required"
    : (supportedModes[0] ?? mode);
}

export function runtimeModeFromMenuEvent(
  event: string,
  supportedModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode | null {
  const prefix = "options:runtime:";
  if (!event.startsWith(prefix)) {
    return null;
  }
  const value = event.slice(prefix.length);
  const mode = RUNTIME_MODE_OPTIONS.find((option) => option.value === value)?.value;
  return mode && isRuntimeModeSupported(mode, supportedModes) ? mode : null;
}

export function buildRuntimeModeMenuAction(
  currentMode: RuntimeMode,
  supportedModes: ReadonlyArray<RuntimeMode> | undefined,
) {
  return {
    id: "options-runtime",
    title: "Runtime",
    subtitle: runtimeModeTitle(currentMode),
    subactions: RUNTIME_MODE_OPTIONS.filter((option) =>
      isRuntimeModeSupported(option.value, supportedModes),
    ).map((option) => ({
      id: `options:runtime:${option.value}`,
      title: option.title,
      state: currentMode === option.value ? ("on" as const) : undefined,
    })),
  };
}
