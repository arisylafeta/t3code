// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("prime-agent 0.7.0\n");
  process.exit(0);
}

function valueAfter(flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const sessionDir = valueAfter("--session-dir") ?? process.cwd();
mkdirSync(sessionDir, { recursive: true });
const sessionFile = join(sessionDir, "prime-mock-session.jsonl");
writeFileSync(sessionFile, "", { flag: "a" });
const requestLogPath = process.env.T3_PRIME_MOCK_REQUEST_LOG_PATH;
let currentProvider = valueAfter("--provider") ?? "openai-codex";
let currentModel = valueAfter("--model") ?? "gpt-5.6-sol";
let continueBeforeIdle = false;

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function assistantMessage(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-codex-responses",
    provider: currentProvider,
    model: currentModel,
    usage: {
      input: 10,
      output: 4,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 14,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function assistantError(message: string) {
  return {
    ...assistantMessage(""),
    content: [],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
  };
}

function completePrompt(text = "hello from Prime RPC") {
  const message = assistantMessage(text);
  send({ type: "message_start", message: assistantMessage("") });
  send({
    type: "message_update",
    message: assistantMessage(text),
    assistantMessageEvent: {
      type: "thinking_delta",
      contentIndex: 0,
      delta: "Prime is thinking",
      partial: assistantMessage(text),
    },
  });
  send({
    type: "tool_execution_start",
    toolCallId: "prime-tool-1",
    toolName: "ipython",
    args: { code: "1 + 1" },
  });
  send({
    type: "tool_execution_update",
    toolCallId: "prime-tool-1",
    toolName: "ipython",
    args: { code: "1 + 1" },
    partialResult: { content: [{ type: "text", text: "2" }] },
  });
  send({
    type: "tool_execution_end",
    toolCallId: "prime-tool-1",
    toolName: "ipython",
    result: { content: [{ type: "text", text: "2" }] },
    isError: false,
  });
  send({
    type: "message_update",
    message: assistantMessage(text),
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: text,
      partial: assistantMessage(text),
    },
  });
  send({ type: "message_end", message });
  send({ type: "agent_end", messages: [message] });
}

function handle(command: Record<string, unknown>): void {
  if (requestLogPath) {
    writeFileSync(requestLogPath, `${JSON.stringify({ args, command })}\n`, { flag: "a" });
  }
  const id = typeof command.id === "string" ? command.id : undefined;
  switch (command.type) {
    case "get_state":
      if (continueBeforeIdle) {
        continueBeforeIdle = false;
        const continuation = assistantMessage(" second run");
        send({ type: "agent_start" });
        send({
          type: "message_update",
          message: continuation,
          assistantMessageEvent: {
            type: "text_delta",
            contentIndex: 0,
            delta: " second run",
            partial: continuation,
          },
        });
        send({ type: "agent_end", messages: [continuation] });
      }
      send({
        id,
        type: "response",
        command: "get_state",
        success: true,
        data: {
          model: {
            id: currentModel,
            name: "GPT-5.6 Sol",
            provider: currentProvider,
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 272000,
            maxTokens: 128000,
          },
          thinkingLevel: "medium",
          isStreaming: false,
          isCompacting: false,
          sessionFile,
          sessionId: "prime-mock-session",
          messageCount: 0,
          unfinishedActionCount: 0,
          sessionActions: { queuedCount: 0, steering: [], followUps: [] },
        },
      });
      return;
    case "get_available_models":
      send({
        id,
        type: "response",
        command: "get_available_models",
        success: true,
        data: {
          models: [
            {
              id: "gpt-5.1",
              name: "GPT-5.1",
              provider: "openai-codex",
              reasoning: true,
              input: ["text", "image"],
            },
            {
              id: "gpt-5.6-sol",
              name: "GPT-5.6 Sol",
              provider: "openai-codex",
              reasoning: true,
              input: ["text", "image"],
            },
          ],
        },
      });
      return;
    case "prompt": {
      send({ id, type: "response", command: "prompt", success: true });
      send({ type: "agent_start" });
      if (command.message === "request dialog") {
        send({
          type: "extension_ui_request",
          id: "prime-dialog-1",
          method: "input",
          title: "Enter a value",
          placeholder: "Type here",
        });
        return;
      }
      if (command.message === "request approval") {
        send({
          type: "extension_ui_request",
          id: "prime-approval-1",
          method: "select",
          title: "T3 approval required: ipython tool call",
          options: ["Allow once", "Allow for session", "Reject"],
        });
        return;
      }
      if (command.message === "request timeout dialog") {
        send({
          type: "extension_ui_request",
          id: "prime-timeout-dialog-1",
          method: "input",
          title: "Enter quickly",
          timeout: 20,
        });
        setTimeout(() => completePrompt("Prime dialog timed out"), 60);
        return;
      }
      if (command.message === "continue after agent end") {
        const first = assistantMessage("first run");
        send({
          type: "message_update",
          message: first,
          assistantMessageEvent: {
            type: "text_delta",
            contentIndex: 0,
            delta: "first run",
            partial: first,
          },
        });
        send({ type: "agent_end", messages: [first] });
        continueBeforeIdle = true;
        return;
      }
      if (command.message === "exit process") {
        process.exit(17);
      }
      if (command.message === "fail prompt") {
        const message = assistantError("Prime model rejected the request.");
        send({ type: "message_start", message });
        send({ type: "message_end", message });
        send({ type: "agent_end", messages: [message] });
        return;
      }
      if (command.message === "recover prompt") {
        const failure = assistantError("Prime transient failure.");
        const success = assistantMessage("Prime recovered.");
        send({ type: "message_start", message: success });
        send({ type: "message_end", message: success });
        send({ type: "agent_end", messages: [failure, success] });
        return;
      }
      completePrompt(process.env.T3_PRIME_MOCK_PROMPT_RESPONSE ?? "hello from Prime RPC");
      return;
    }
    case "set_model":
      if (typeof command.provider === "string") currentProvider = command.provider;
      if (typeof command.modelId === "string") currentModel = command.modelId;
      send({ id, type: "response", command: "set_model", success: true });
      return;
    case "abort":
      send({ id, type: "response", command: "abort", success: true });
      return;
    case "extension_ui_response":
      completePrompt("Prime request resolved");
      return;
    default:
      send({
        id,
        type: "response",
        command: String(command.type ?? "unknown"),
        success: false,
        error: "Unsupported mock command",
      });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    if (line.length === 0) continue;
    handle(JSON.parse(line) as Record<string, unknown>);
  }
});
