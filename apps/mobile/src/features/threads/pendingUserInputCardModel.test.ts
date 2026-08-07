import { describe, expect, it } from "vite-plus/test";

import { ApprovalRequestId } from "@t3tools/contracts";

import type {
  PendingUserInputDialog,
  PendingUserInputDialogPayload,
} from "../../lib/threadActivity";
import { buildPendingUserInputCardModel } from "./pendingUserInputCardModel";

function dialog(input: PendingUserInputDialogPayload): PendingUserInputDialog {
  return {
    requestId: ApprovalRequestId.make("prime-dialog"),
    createdAt: "2026-08-07T00:00:00.000Z",
    ...input,
  } as PendingUserInputDialog;
}

describe("Prime pending dialog card model", () => {
  it("projects select options onto the existing narrow card controls", () => {
    expect(
      buildPendingUserInputCardModel(
        dialog({
          kind: "dialog",
          method: "select",
          title: "Choose a target",
          options: ["Preview", "Production"],
        }),
        { value: { selectedOptionLabel: "Production" } },
      ),
    ).toEqual({
      kind: "dialog",
      title: "Choose a target",
      message: null,
      options: [
        { fieldId: "value", label: "Preview", draftValue: "Preview", selected: false },
        { fieldId: "value", label: "Production", draftValue: "Production", selected: true },
      ],
      textInput: null,
      submitLabel: "Submit",
      cancelAnswers: { cancelled: true },
    });
  });

  it("projects confirm as yes and no choices without approval semantics", () => {
    expect(
      buildPendingUserInputCardModel(
        dialog({
          kind: "dialog",
          method: "confirm",
          title: "Deploy release",
          message: "Deploy this build to production?",
        }),
        { confirmed: { selectedOptionLabel: "false" } },
      ),
    ).toMatchObject({
      title: "Deploy release",
      message: "Deploy this build to production?",
      options: [
        { fieldId: "confirmed", label: "Yes", draftValue: "true", selected: false },
        { fieldId: "confirmed", label: "No", draftValue: "false", selected: true },
      ],
      textInput: null,
    });
  });

  it("projects input as a bounded single-line text field", () => {
    expect(
      buildPendingUserInputCardModel(
        dialog({
          kind: "dialog",
          method: "input",
          title: "Release name",
          placeholder: "v1.0.0",
        }),
        { value: { customAnswer: "release-v1" } },
      ),
    ).toMatchObject({
      title: "Release name",
      message: null,
      options: [],
      textInput: {
        fieldId: "value",
        value: "release-v1",
        placeholder: "v1.0.0",
        multiline: false,
      },
    });
  });

  it("projects editor as a multiline field seeded from the Prime prefill", () => {
    expect(
      buildPendingUserInputCardModel(
        dialog({
          kind: "dialog",
          method: "editor",
          title: "Edit release notes",
          prefill: "Added mobile support\nFixed reconnects",
        }),
        {},
      ),
    ).toMatchObject({
      title: "Edit release notes",
      textInput: {
        fieldId: "value",
        value: "Added mobile support\nFixed reconnects",
        multiline: true,
      },
    });
  });
});
