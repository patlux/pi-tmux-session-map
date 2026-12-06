import assert from "node:assert/strict";
import { test } from "node:test";

import { LivePublisher, MAX_LINE_CHARS, MAX_THINKING_CHARS, resultTail, streamedText, type LivePayload } from "../src/domain/live-publisher.ts";

test("streamedText joins text blocks, notices thinking at the end, and extracts thinking tail", () => {
  assert.deepEqual(
    streamedText({ content: [{ type: "thinking", thinking: "…" }, { type: "text", text: "Hallo " }, { type: "text", text: "Welt" }] }),
    { text: "Hallo Welt", thinking: false, thinkingText: null },
  );
  assert.deepEqual(
    streamedText({ content: [{ type: "thinking", thinking: "Prüfe zuerst chat.rs" }] }),
    { text: null, thinking: true, thinkingText: "Prüfe zuerst chat.rs" },
  );
  const longThinking = streamedText({ content: [{ type: "thinking", thinking: "a".repeat(MAX_THINKING_CHARS + 50) }] });
  assert.equal(longThinking.thinking, true);
  assert.equal(longThinking.thinkingText?.length, MAX_THINKING_CHARS);
  assert.ok(longThinking.thinkingText?.startsWith("…"));
  assert.deepEqual(streamedText(undefined), { text: null, thinking: false, thinkingText: null });
});

test("resultTail keeps the last three non-empty lines without escapes", () => {
  const partial = { content: [{ type: "text", text: "a\nb\n\n\x1b[32mc\x1b[0m\nd\n" }] };
  assert.deepEqual(resultTail(partial), ["b", "c", "d"]);
  const long = resultTail({ content: [{ type: "text", text: "x".repeat(500) }] });
  assert.equal(long[0]!.length, MAX_LINE_CHARS);
  assert.ok(long[0]!.endsWith("…"));
  assert.deepEqual(resultTail(null), []);
});

function sink(watched = true) {
  const writes: LivePayload[] = [];
  let clears = 0;
  return {
    writes,
    clears: () => clears,
    sink: {
      watched: async () => watched,
      write: async (p: LivePayload) => {
        writes.push(p);
      },
      clear: async () => {
        clears += 1;
      },
    },
  };
}

test("writes are throttled, carry text and running tools, and end clears", async () => {
  const s = sink();
  let now = 1000;
  const live = new LivePublisher(s.sink, () => "s-1", 400, () => now);
  live.message({ content: [{ type: "text", text: "Ich" }] });
  live.message({ content: [{ type: "text", text: "Ich baue" }] });
  live.tool("t1", "bash", { content: [{ type: "text", text: "Compiling a\nCompiling b\n" }] });
  await live.flush();
  assert.equal(s.writes.length, 1);
  assert.deepEqual(s.writes[0], {
    schema: 1, session_id: "s-1", updated_at_ms: 1000, text: "Ich baue", thinking: false,
    tools: [{ id: "t1", name: "bash", tail: ["Compiling a", "Compiling b"] }],
  });
  live.messageEnd();
  live.toolEnd("t1");
  now = 2000;
  await live.flush();
  // Nothing live any more: the file goes away instead of an empty write.
  assert.equal(s.writes.length, 1);
  assert.equal(s.clears(), 1);
  await live.end();
  assert.equal(s.clears(), 1);
});

test("nothing is written while TWS does not watch", async () => {
  const s = sink(false);
  const live = new LivePublisher(s.sink, () => "s-1");
  live.message({ content: [{ type: "text", text: "x" }] });
  await live.flush();
  await live.end();
  assert.equal(s.writes.length, 0);
  assert.equal(s.clears(), 0);
});

test("live payload publishes thinking tail, queued prompts and active task widget", async () => {
  const s = sink();
  let now = 5000;
  const live = new LivePublisher(s.sink, () => "s-2", 400, () => now);
  live.setTask("TWS Mobile Chat-Parität");
  live.message({ content: [{ type: "thinking", thinking: "Diff-Ansicht mit Wort-Markierung bauen." }] });
  live.enqueueInput("steer", "Nimm auch agy_edit mit");
  live.enqueueInput("follow_up", "Danach iOS testen");
  await live.flush();
  assert.equal(s.writes.length, 1);
  assert.deepEqual(s.writes[0], {
    schema: 1,
    session_id: "s-2",
    updated_at_ms: 5000,
    text: null,
    thinking: true,
    thinking_text: "Diff-Ansicht mit Wort-Markierung bauen.",
    tools: [],
    steering: ["Nimm auch agy_edit mit"],
    follow_up: ["Danach iOS testen"],
    task: "TWS Mobile Chat-Parität",
  });
  live.consumeQueued("Nimm auch agy_edit mit");
  now = 5500;
  await live.flush();
  assert.equal(s.writes[1]?.steering, undefined);
  assert.deepEqual(s.writes[1]?.follow_up, ["Danach iOS testen"]);
  await live.end();
  assert.equal(s.clears(), 1);
});

test("live payload keeps mirrored widgets, statuses and fresh notices across turnEnd", async () => {
  const s = sink();
  let now = 10_000;
  const live = new LivePublisher(s.sink, () => "s-bg", 400, () => now);
  let widgetLines = ["Antigravity · 1 task", "⠋ task-9 · cargo test"];
  live.setWidgetSampler(
    () => (widgetLines.length > 0 ? [{ key: "antigravity-background", lines: widgetLines }] : []),
    () => widgetLines.length > 0,
  );
  live.setStatuses([{ key: "antigravity-background", text: "agy ⚙ on its own" }]);
  live.pushNotice("info", "1 background subagent active");
  live.message({ content: [{ type: "text", text: "Starte Hintergrundlauf" }] });
  await live.flush();
  assert.equal(s.writes.length, 1);
  assert.deepEqual(s.writes[0]?.widgets, [
    { key: "antigravity-background", lines: ["Antigravity · 1 task", "⠋ task-9 · cargo test"] },
  ]);
  assert.deepEqual(s.writes[0]?.statuses, [{ key: "antigravity-background", text: "agy ⚙ on its own" }]);
  assert.equal(s.writes[0]?.notices?.length, 1);

  // Interactive turn ends, but background activity continues.
  now = 11_000;
  await live.turnEnd();
  assert.equal(s.clears(), 0);
  assert.equal(s.writes.at(-1)?.text, null);
  assert.equal(s.writes.at(-1)?.widgets?.length, 1);

  // Ticker skips duplicate writes before keepalive, writes again on change or keepalive.
  now = 12_000;
  await live.flush(true);
  assert.equal(s.writes.length, 2);

  widgetLines = ["Antigravity · working on its own", "⠙ 2 tool calls"];
  now = 12_500;
  await live.flush(true);
  assert.equal(s.writes.length, 3);

  // Clearing background signals + expiring notices removes the sidecar cleanly.
  widgetLines = [];
  live.setStatuses([]);
  now = 90_000;
  await live.flush();
  assert.equal(s.clears(), 1);
  await live.end();
});

test("skips streamedText and resultTail parsing until TWS actually watches and coalesces per flush", async () => {
  let watched = false;
  const writes: LivePayload[] = [];
  const live = new LivePublisher(
    {
      watched: async () => watched,
      write: async (p) => {
        writes.push(p);
      },
      clear: async () => {},
    },
    () => "s-lazy",
    400,
    () => 10_000,
  );
  let msg1Reads = 0;
  let msg2Reads = 0;
  let tool1Reads = 0;
  let tool2Reads = 0;
  const msg1 = {
    get content() {
      msg1Reads += 1;
      return [{ type: "text", text: "token-1" }];
    },
  };
  const msg2 = {
    get content() {
      msg2Reads += 1;
      return [{ type: "text", text: "token-1 token-2" }];
    },
  };
  const partial1 = {
    get content() {
      tool1Reads += 1;
      return [{ type: "text", text: "line 1\n" }];
    },
  };
  const partial2 = {
    get content() {
      tool2Reads += 1;
      return [{ type: "text", text: "line 1\nline 2\n" }];
    },
  };

  live.message(msg1);
  live.message(msg2);
  live.tool("t1", "bash", partial1);
  live.tool("t1", "bash", partial2);
  await live.flush();
  assert.equal(msg1Reads, 0);
  assert.equal(msg2Reads, 0);
  assert.equal(tool1Reads, 0);
  assert.equal(tool2Reads, 0);
  assert.equal(writes.length, 0);

  // Once TWS starts watching, only the latest coalesced message and tool partial are parsed.
  watched = true;
  await live.flush();
  assert.equal(msg1Reads, 0);
  assert.equal(msg2Reads, 1);
  assert.equal(tool1Reads, 0);
  assert.equal(tool2Reads, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.text, "token-1 token-2");
  assert.deepEqual(writes[0]?.tools, [{ id: "t1", name: "bash", tail: ["line 1", "line 2"] }]);
  await live.end();
});
