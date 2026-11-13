import assert from "node:assert/strict";
import { test } from "node:test";

import { commandList } from "../src/index.ts";

test("commandList keeps name, a short description and the source", () => {
  assert.deepEqual(
    commandList([
      { name: "skill:tikitaka", description: "x".repeat(300), source: "skill" },
      { name: "review", source: "prompt" },
      { name: "", source: "extension" },
    ]).map((c) => [c.name, c.description.length, c.source]),
    [["skill:tikitaka", 200, "skill"], ["review", 0, "prompt"]],
  );
});
