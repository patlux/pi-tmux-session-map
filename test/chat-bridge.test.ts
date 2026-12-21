import assert from "node:assert/strict";
import { test } from "node:test";

import { findModel, parseChatAction, sessionView } from "../src/domain/chat-bridge.ts";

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

test("sessionView names the thinking levels the current model takes", () => {
  const levels = (model: Parameters<typeof sessionView>[0]["model"]) =>
    sessionView({ sessionId: "s1", model, thinking: "high", usage: undefined, scoped: [], available: [] }).levels;
  const opus = { provider: "anthropic", id: "opus", reasoning: true };
  // null rules a level out; xhigh and max need an entry of their own.
  assert.deepEqual(
    levels({
      ...opus,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    }),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(levels({ ...opus, thinkingLevelMap: { xhigh: "high", max: null } }), ["off", "minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(levels(opus), ["off", "minimal", "low", "medium", "high"]);
  // Nothing to choose without reasoning or without a model.
  assert.equal(levels({ provider: "llama.cpp", id: "qwen", reasoning: false }), null);
  assert.equal(levels(undefined), null);
});

test("findModel takes only an exact provider/id reference", () => {
  const available = [
    { provider: "homelab-llm", id: "codex/gpt-6.2-astra" },
    { provider: "antigravity", id: "gemini-4-neon" },
    { id: "no-provider" },
  ];
  assert.equal(findModel("homelab-llm/codex/gpt-6.2-astra", available), available[0]);
  assert.equal(findModel(" antigravity/gemini-4-neon ", available), available[1]);
  assert.equal(findModel("antigravity/gemini-4", available), undefined);
  assert.equal(findModel("gemini-4-neon", available), undefined);
  assert.equal(findModel("", available), undefined);
});
