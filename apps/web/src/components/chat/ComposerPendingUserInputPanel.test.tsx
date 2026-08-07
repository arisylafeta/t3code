import { ApprovalRequestId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type { PendingUserInput } from "../../session-logic";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const renderDialog = (prompt: PendingUserInput) =>
  renderToStaticMarkup(
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={() => {}}
      onAdvance={() => {}}
      onChangeDialogDraft={() => {}}
      onRespond={() => {}}
    />,
  );

const base = (requestId: string) => ({
  requestId: ApprovalRequestId.make(requestId),
  createdAt: "2026-08-07T00:00:00.000Z",
  kind: "dialog" as const,
});

describe("ComposerPendingUserInputPanel dialogs", () => {
  it("renders select, confirm, input, and editor controls through the shared panel", () => {
    const select = renderDialog({
      ...base("select"),
      method: "select" as const,
      title: "Choose a runtime",
      options: ["Fast", "Careful"],
    });
    expect(select).toContain("Choose a runtime");
    expect(select).toContain("Fast");
    expect(select).toContain("Careful");
    expect(select).toContain("Cancel");

    const confirm = renderDialog({
      ...base("confirm"),
      method: "confirm" as const,
      title: "Apply changes",
      message: "Continue with the selected files?",
    });
    expect(confirm).toContain("Continue with the selected files?");
    expect(confirm).toContain("Yes");
    expect(confirm).toContain("No");
    expect(confirm).toContain("Cancel");

    const input = renderDialog({
      ...base("input"),
      method: "input" as const,
      title: "Branch name",
      placeholder: "feat/example",
      prefill: "feat/prime",
    });
    expect(input).toContain('<input placeholder="feat/example"');
    expect(input).toContain('value="feat/prime"');

    const editor = renderDialog({
      ...base("editor"),
      method: "editor" as const,
      title: "Commit message",
      prefill: "feat(web): Prime\n\nExact body.",
    });
    expect(editor).toContain("<textarea");
    expect(editor).toContain("feat(web): Prime\n\nExact body.");
  });
});
