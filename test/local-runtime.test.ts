import assert from "node:assert/strict";
import test from "node:test";

import { deriveInstallationId } from "../src/local-runtime.js";

test("derives a stable non-secret installation identifier", () => {
  const first = deriveInstallationId("D:\\safe\\state");
  assert.equal(first, deriveInstallationId("d:\\SAFE\\state"));
  assert.notEqual(first, deriveInstallationId("D:\\safe\\other-state"));
  assert.match(first, /^install-[a-f0-9]{32}$/u);
});
