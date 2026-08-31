import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chunkPlainText } from "../src/telegram/text.js";

describe("chunkPlainText", () => {
  it("preserves text and never splits UTF-16 surrogate pairs", () => {
    const input = "A😀B👩‍💻C";
    const chunks = chunkPlainText(input, 3);

    assert.equal(chunks.join(""), input);
    assert.ok(chunks.every((chunk) => chunk.length <= 3));
    for (const chunk of chunks) {
      assert.equal(hasUnpairedSurrogate(chunk), false);
    }
  });

  it("keeps combining graphemes together when they fit", () => {
    assert.deepEqual(chunkPlainText("e\u0301x", 2), ["e\u0301", "x"]);
  });

  it("rejects limits that cannot contain a Unicode scalar", () => {
    assert.throws(() => chunkPlainText("😀", 1), RangeError);
  });
});

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}
