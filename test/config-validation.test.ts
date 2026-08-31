import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

import {
  ConfigValidationError,
  loadConfig,
  validateConfig,
} from "../src/config.js";

interface WorkspaceFixture {
  readonly directory: string;
  readonly remove: () => Promise<void>;
}

async function workspaceFixture(prefix: string): Promise<WorkspaceFixture> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  return {
    directory,
    remove: async () => rm(directory, { force: true, recursive: true }),
  };
}

function validConfig(root: string): Record<string, unknown> {
  return {
    ownerUserId: 1_234_567,
    privateChatId: 7_654_321,
    workspaces: [{ id: "primary", label: "Primary workspace", root }],
    codexVersionPattern: "^codex-cli 1\\.",
    historyPageSize: 10,
    maxUploadBytes: 1_024,
    maxDownloadBytes: 2_048,
    inboxQuotaBytes: 8_192,
  };
}

async function rejectsField(
  operation: () => Promise<unknown>,
  expectedField: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof ConfigValidationError);
    assert.equal(error.field, expectedField);
    return true;
  });
}

test("validates exact numeric identity and canonical static workspaces", async (t) => {
  const fixture = await workspaceFixture("codex-tg-config-valid-");
  t.after(fixture.remove);

  const config = await validateConfig(validConfig(fixture.directory));

  assert.equal(config.ownerUserId, 1_234_567);
  assert.equal(config.privateChatId, 7_654_321);
  assert.equal(config.workspaces.length, 1);
  assert.equal(
    config.workspaces[0]?.canonicalRoot.toLowerCase(),
    win32.normalize(fixture.directory).toLowerCase(),
  );
  assert.equal(
    config.workspaces[0]?.canonicalInbox.toLowerCase(),
    win32.join(fixture.directory, ".codex-tg", "inbox").toLowerCase(),
  );
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.workspaces));
  assert.ok(Object.isFrozen(config.workspaces[0]));
});

test("loads a validated config from JSON", async (t) => {
  const fixture = await workspaceFixture("codex-tg-config-load-");
  t.after(fixture.remove);
  const configPath = join(fixture.directory, "config.json");
  await writeFile(configPath, JSON.stringify(validConfig(fixture.directory)), "utf8");

  const config = await loadConfig(configPath);

  assert.equal(config.workspaces[0]?.id, "primary");
});

test("rejects string Telegram identifiers and unknown config properties", async (t) => {
  const fixture = await workspaceFixture("codex-tg-config-identity-");
  t.after(fixture.remove);

  const stringOwner = { ...validConfig(fixture.directory), ownerUserId: "1234567" };
  await rejectsField(() => validateConfig(stringOwner), "ownerUserId");

  const unknown = { ...validConfig(fixture.directory), botToken: "must-not-be-here" };
  await rejectsField(() => validateConfig(unknown), "config");
});

test("rejects duplicate identifiers and overlapping workspace roots", async (t) => {
  const fixture = await workspaceFixture("codex-tg-config-roots-");
  t.after(fixture.remove);
  const nested = join(fixture.directory, "nested");
  const sibling = join(fixture.directory, "sibling");
  await mkdir(nested);
  await mkdir(sibling);

  const duplicate = {
    ...validConfig(fixture.directory),
    workspaces: [
      { id: "same", label: "One", root: fixture.directory },
      { id: "same", label: "Two", root: sibling },
    ],
  };
  await rejectsField(() => validateConfig(duplicate), "workspaces");

  const overlapping = {
    ...validConfig(fixture.directory),
    workspaces: [
      { id: "parent", label: "Parent", root: fixture.directory },
      { id: "nested", label: "Nested", root: nested },
    ],
  };
  await rejectsField(() => validateConfig(overlapping), "workspaces");
});

test("rejects non-local roots and unsafe numeric limits", async (t) => {
  const fixture = await workspaceFixture("codex-tg-config-limits-");
  t.after(fixture.remove);

  const relative = {
    ...validConfig(fixture.directory),
    workspaces: [{ id: "relative", label: "Relative", root: ".\\project" }],
  };
  await rejectsField(() => validateConfig(relative), "workspaces[0].root");

  const invalidPageSize = { ...validConfig(fixture.directory), historyPageSize: 21 };
  await rejectsField(() => validateConfig(invalidPageSize), "historyPageSize");

  const quotaBelowUpload = {
    ...validConfig(fixture.directory),
    maxUploadBytes: 10_000,
    inboxQuotaBytes: 9_999,
  };
  await rejectsField(() => validateConfig(quotaBelowUpload), "inboxQuotaBytes");
});
