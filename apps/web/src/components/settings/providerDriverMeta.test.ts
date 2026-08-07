import { PrimeSettings, ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { AVAILABLE_PROVIDER_OPTIONS, PROVIDER_ICON_BY_PROVIDER } from "../chat/providerIconUtils";
import { getDriverOption } from "./providerDriverMeta";

describe("Prime provider presentation", () => {
  it("uses the generic provider settings and shared icon seams", () => {
    const prime = ProviderDriverKind.make("prime");
    const definition = getDriverOption(prime);

    expect(definition).toMatchObject({
      value: prime,
      label: "Prime",
      settingsSchema: PrimeSettings,
    });
    expect(PROVIDER_ICON_BY_PROVIDER[prime]).toBe(definition?.icon);
    expect(AVAILABLE_PROVIDER_OPTIONS).toContainEqual({
      value: prime,
      label: "Prime",
      available: true,
      pickerSidebarBadge: "new",
    });
  });
});
