import assert from "node:assert/strict";
import test from "node:test";

import { redactDiagnostic, safeErrorSummary } from "../src/safe-log.js";

test("redacts Telegram bearer values, callbacks, and local paths", () => {
  const token = ["123456789", "abcdefghijklmnopqrstuvwxyz_ABCDE"].join(":");
  const callback = `c1.${"a".repeat(22)}`;
  const redacted = redactDiagnostic(
    `https://api.telegram.org/bot${token}/getMe ${callback} at D:\\projects\\secret\\file.txt`,
  );
  assert.doesNotMatch(redacted, /123456789/u);
  assert.doesNotMatch(redacted, /c1\./u);
  assert.doesNotMatch(redacted, /projects/u);
});

test("redacts complete drive and UNC paths containing spaces", () => {
  const cases = [
    {
      input: 'Could not open "D:\\Secret Project\\nested\\private.txt"; access denied',
      expected: 'Could not open "<local-path>"; access denied',
    },
    {
      input: "Could not open D:\\Secret Project\\nested\\private.txt; access denied",
      expected: "Could not open <local-path>",
    },
    {
      input: "Could not read '\\\\fileserver\\Private Share\\nested\\private.txt'; access denied",
      expected: "Could not read '<local-path>'; access denied",
    },
    {
      input: "Could not read \\\\fileserver\\Private Share\\nested\\private.txt; access denied",
      expected: "Could not read <local-path>",
    },
  ] as const;

  for (const { input, expected } of cases) {
    const redacted = redactDiagnostic(input);
    assert.equal(redacted, expected);
    assert.doesNotMatch(redacted, /Secret Project|Private Share|nested|private\.txt/u);
  }
});

test("bounds and flattens safe error summaries", () => {
  const summary = safeErrorSummary(new Error(`bad\n${"x".repeat(1_000)}`));
  assert.ok(summary.length <= 507);
  assert.doesNotMatch(summary, /\n/u);
});
