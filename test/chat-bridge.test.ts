import assert from "node:assert/strict";
import { test } from "node:test";

import { parseChatAction, sessionView } from "../src/domain/chat-bridge.ts";

test("parseChatAction takes one JSON object of the expected kind", () => {
  assert.deepEqual(
    parseChatAction('{"kind":"navigate","entry":"a1","summarize":true,"label":" tests ","prompt":"Neu\\nfassen"}', "navigate"),
    { kind: "navigate", entry: "a1", summarize: true, instructions: undefined, label: "tests", prompt: "Neu\nfassen" },
  );
  assert.deepEqual(parseChatAction('{"kind":"fork","entry":"b2","at":true}', "fork"), { kind: "fork", entry: "b2", at: true });
  assert.deepEqual(parseChatAction('{"kind":"label","entry":"c3"}', "label"), { kind: "label", entry: "c3", label: undefined });
  assert.ok(parseChatAction("kein json", "fork") instanceof Error);
  assert.ok(parseChatAction('{"kind":"fork","entry":"../x"}', "fork") instanceof Error);
  assert.ok(parseChatAction('{"kind":"label","entry":"a"}', "fork") instanceof Error);
  assert.ok(parseChatAction(`{"kind":"label","entry":"a","label":"${"x".repeat(200)}"}`, "label") instanceof Error);
});

test("sessionView lists scoped models first and names the current one", () => {
  const view = sessionView({
    sessionId: "s1",
    model: { provider: "anthropic", id: "opus" },
    thinking: "high",
    usage: { tokens: 1200, contextWindow: 200000 },
    scoped: [{ model: { provider: "openai", id: "gpt", reasoning: true } }],
    available: [
      { provider: "anthropic", id: "opus", name: "Opus", contextWindow: 200000 },
      { provider: "openai", id: "gpt" },
      { id: "no-provider" },
    ],
  });
  assert.equal(view.model, "anthropic/opus");
  assert.equal(view.context_window, 200000);
  assert.deepEqual(view.models.map((m) => [m.id, m.scoped]), [["openai/gpt", true], ["anthropic/opus", false]]);
});
