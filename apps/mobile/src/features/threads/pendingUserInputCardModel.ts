import type { PendingUserInputDialog, PendingUserInputDraftAnswer } from "../../lib/threadActivity";

export interface PendingUserInputDialogCardModel {
  readonly kind: "dialog";
  readonly title: string;
  readonly message: string | null;
  readonly options: ReadonlyArray<{
    readonly fieldId: string;
    readonly label: string;
    readonly draftValue: string;
    readonly selected: boolean;
  }>;
  readonly textInput: {
    readonly fieldId: string;
    readonly value: string;
    readonly placeholder: string;
    readonly multiline: boolean;
  } | null;
  readonly submitLabel: string;
  readonly cancelAnswers: { readonly cancelled: true };
}

export function buildPendingUserInputCardModel(
  pendingUserInput: PendingUserInputDialog,
  drafts: Record<string, PendingUserInputDraftAnswer>,
): PendingUserInputDialogCardModel {
  if (pendingUserInput.method === "confirm") {
    return {
      kind: "dialog" as const,
      title: pendingUserInput.title,
      message: pendingUserInput.message,
      options: [
        {
          fieldId: "confirmed",
          label: "Yes",
          draftValue: "true",
          selected: drafts.confirmed?.selectedOptionLabel === "true",
        },
        {
          fieldId: "confirmed",
          label: "No",
          draftValue: "false",
          selected: drafts.confirmed?.selectedOptionLabel === "false",
        },
      ],
      textInput: null,
      submitLabel: "Submit",
      cancelAnswers: { cancelled: true as const },
    };
  }
  if (pendingUserInput.method === "input") {
    return {
      kind: "dialog" as const,
      title: pendingUserInput.title,
      message: null,
      options: [],
      textInput: {
        fieldId: "value",
        value: drafts.value?.customAnswer ?? "",
        placeholder: pendingUserInput.placeholder ?? "Enter a value",
        multiline: false,
      },
      submitLabel: "Submit",
      cancelAnswers: { cancelled: true as const },
    };
  }
  if (pendingUserInput.method === "editor") {
    return {
      kind: "dialog" as const,
      title: pendingUserInput.title,
      message: null,
      options: [],
      textInput: {
        fieldId: "value",
        value: drafts.value?.customAnswer ?? pendingUserInput.prefill ?? "",
        placeholder: pendingUserInput.placeholder ?? "Enter text",
        multiline: true,
      },
      submitLabel: "Submit",
      cancelAnswers: { cancelled: true as const },
    };
  }
  return {
    kind: "dialog" as const,
    title: pendingUserInput.title,
    message: null,
    options: pendingUserInput.options.map((label) => ({
      fieldId: "value",
      label,
      draftValue: label,
      selected: drafts.value?.selectedOptionLabel === label,
    })),
    textInput: null,
    submitLabel: "Submit",
    cancelAnswers: { cancelled: true as const },
  };
}
