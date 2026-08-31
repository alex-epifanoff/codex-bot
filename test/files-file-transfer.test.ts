import assert from "node:assert/strict";
import { access, link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test, type TestContext } from "node:test";
import {
  FileTransferError,
  FileTransferService,
  assertOutboundPathIsNotSecret,
  sanitizeInboundFilename,
} from "../src/files/file-transfer.js";
import { canonicalizeWorkspaceRoot } from "../src/security/windows-path.js";

interface Fixture {
  readonly root: string;
  readonly data: string;
  readonly service: FileTransferService;
}

async function fixture(t: TestContext, limits: { upload?: number; download?: number; quota?: number } = {}): Promise<Fixture> {
  const temporary = await mkdtemp(join(tmpdir(), "codex-tg-files-"));
  t.after(async () => rm(temporary, { force: true, recursive: true }));
  const root = join(temporary, "workspace");
  const data = join(temporary, "data");
  await mkdir(root);
  await mkdir(data);
  const canonicalRoot = await canonicalizeWorkspaceRoot(root);
  const workspace = {
    id: "project",
    canonicalRoot,
    canonicalInbox: win32.join(canonicalRoot, ".codex-tg", "inbox"),
  };
  return {
    root: canonicalRoot,
    data,
    service: new FileTransferService({
      workspaces: [workspace],
      dataDirectory: data,
      installationId: "test-installation",
      maxUploadBytes: limits.upload ?? 1_024,
      maxDownloadBytes: limits.download ?? 1_024,
      inboxQuotaBytes: limits.quota ?? 4_096,
    }),
  };
}

async function* bytes(...parts: readonly string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield Buffer.from(part, "utf8");
}

test("inbound staging is collision-free, hashed, and stored only in the owned inbox", async (t) => {
  const subject = await fixture(t);
  const first = await subject.service.stageInbound({
    workspaceId: "project",
    originalName: "notes.txt",
    declaredSize: 5,
    content: bytes("he", "llo"),
  });
  const second = await subject.service.stageInbound({
    workspaceId: "project",
    originalName: "notes.txt",
    declaredSize: 5,
    content: bytes("world"),
  });

  assert.notEqual(first.relativePath, second.relativePath);
  assert.match(first.relativePath, /^\.codex-tg\\inbox\\u-[a-f0-9]{32}\\payload\.bin$/u);
  assert.equal(first.filename, "notes.txt");
  assert.equal(await readFile(win32.join(subject.root, first.relativePath), "utf8"), "hello");
  assert.equal(await readFile(win32.join(subject.root, second.relativePath), "utf8"), "world");
  assert.equal(first.sha256, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assert.equal(await readFile(win32.join(subject.root, ".codex-tg", ".owner"), "utf8"), "test-installation\n");
});

test("inbound staging rejects dangerous names, byte overruns, and inbox quota overruns", async (t) => {
  assert.throws(() => sanitizeInboundFilename(".."), (error: unknown) => error instanceof FileTransferError && error.code === "invalid_filename");

  const subject = await fixture(t, { upload: 8, quota: 8 });
  await assert.rejects(
    subject.service.stageInbound({
      workspaceId: "project",
      originalName: "large.txt",
      content: bytes("123456789"),
    }),
    (error: unknown) => error instanceof FileTransferError && error.code === "size_exceeded",
  );
  const inbox = win32.join(subject.root, ".codex-tg", "inbox");
  assert.deepEqual(await readdir(inbox), []);

  await subject.service.stageInbound({
    workspaceId: "project",
    originalName: "first.txt",
    content: bytes("12345"),
  });
  await assert.rejects(
    subject.service.stageInbound({
      workspaceId: "project",
      originalName: "second.txt",
      declaredSize: 4,
      content: bytes("6789"),
    }),
    (error: unknown) => error instanceof FileTransferError && error.code === "quota_exceeded",
  );
});

test("inbound filename policy rejects Windows-active families after normalization", () => {
  const blockedExtensions = [
    ".application",
    ".appinstaller",
    ".appref-ms",
    ".appx",
    ".appxbundle",
    ".bat",
    ".cdxml",
    ".chm",
    ".cmd",
    ".com",
    ".cpl",
    ".dll",
    ".exe",
    ".hta",
    ".inf",
    ".ins",
    ".isp",
    ".jar",
    ".js",
    ".jse",
    ".lnk",
    ".msc",
    ".msi",
    ".msix",
    ".msixbundle",
    ".msp",
    ".mst",
    ".msu",
    ".pif",
    ".ps1",
    ".ps1xml",
    ".ps2",
    ".ps2xml",
    ".psc1",
    ".psc2",
    ".psd1",
    ".psdm1",
    ".psm1",
    ".pssc",
    ".reg",
    ".scf",
    ".scr",
    ".sct",
    ".shb",
    ".shs",
    ".sys",
    ".url",
    ".vb",
    ".vbe",
    ".vbs",
    ".vbscript",
    ".ws",
    ".wsc",
    ".wsf",
    ".wsh",
  ] as const;

  for (const extension of blockedExtensions) {
    assert.throws(
      () => sanitizeInboundFilename(`payload${extension}`),
      (error: unknown) =>
        error instanceof FileTransferError && error.code === "disallowed_type",
      extension,
    );
  }

  for (const filename of [
    "RUN.PS1",
    "notes.txt.cmd",
    "script\uFF0Ebat",
    ".CMD",
    ".PS1",
  ]) {
    assert.throws(
      () => sanitizeInboundFilename(filename),
      (error: unknown) =>
        error instanceof FileTransferError && error.code === "disallowed_type",
      filename,
    );
  }

  for (const filename of ["source.ts", "data.json", "notes.txt", "sources.zip"]) {
    assert.equal(sanitizeInboundFilename(filename), filename);
  }
});

test("active inbound names are rejected before staging consumes content", async (t) => {
  const subject = await fixture(t);
  let contentConsumed = false;
  async function* activeContent(): AsyncGenerator<Uint8Array> {
    contentConsumed = true;
    yield Buffer.from("Write-Output unsafe", "utf8");
  }

  await assert.rejects(
    subject.service.stageInbound({
      workspaceId: "project",
      originalName: "review.ps1",
      content: activeContent(),
    }),
    (error: unknown) =>
      error instanceof FileTransferError && error.code === "disallowed_type",
  );
  assert.equal(contentConsumed, false);
  await assert.rejects(access(win32.join(subject.root, ".codex-tg")));
});

test("an existing unowned .codex-tg directory is never adopted", async (t) => {
  const subject = await fixture(t);
  await mkdir(win32.join(subject.root, ".codex-tg"));
  await assert.rejects(
    subject.service.stageInbound({
      workspaceId: "project",
      originalName: "notes.txt",
      content: bytes("data"),
    }),
    (error: unknown) => error instanceof FileTransferError && error.code === "owner_mismatch",
  );
});

test("outbound confirmation sends the immutable snapshot and is one-use", async (t) => {
  const subject = await fixture(t);
  const source = win32.join(subject.root, "artifact.txt");
  await writeFile(source, "version one", "utf8");
  const snapshot = await subject.service.prepareOutbound("project", "artifact.txt");
  await writeFile(source, "version two", "utf8");

  const confirmed = await subject.service.confirmOutbound(snapshot.id, "project");
  assert.equal(await readFile(confirmed.absoluteSnapshotPath, "utf8"), "version one");
  await assert.rejects(
    subject.service.confirmOutbound(snapshot.id, "project"),
    (error: unknown) => error instanceof FileTransferError && error.code === "snapshot_unknown",
  );
  await subject.service.deleteConfirmedOutbound(confirmed);
  await assert.rejects(access(confirmed.absoluteSnapshotPath));
});

test("startup cleanup removes only bot-shaped orphaned outbox entries", async (t) => {
  const subject = await fixture(t);
  await writeFile(win32.join(subject.root, "artifact.txt"), "private output", "utf8");
  const snapshot = await subject.service.prepareOutbound("project", "artifact.txt");

  const replacement = new FileTransferService({
    workspaces: [
      {
        id: "project",
        canonicalRoot: subject.root,
        canonicalInbox: win32.join(subject.root, ".codex-tg", "inbox"),
      },
    ],
    dataDirectory: subject.data,
    installationId: "test-installation",
    maxUploadBytes: 1_024,
    maxDownloadBytes: 1_024,
    inboxQuotaBytes: 4_096,
  });
  assert.equal(await replacement.cleanupOrphanedOutbox(), 1);
  await assert.rejects(access(win32.join(subject.data, "outbox", snapshot.id)));
  assert.equal(await replacement.cleanupOrphanedOutbox(), 0);
});

test("shutdown cleanup discards every live outbound snapshot", async (t) => {
  const subject = await fixture(t);
  await writeFile(win32.join(subject.root, "one.txt"), "one", "utf8");
  await writeFile(win32.join(subject.root, "two.txt"), "two", "utf8");
  const first = await subject.service.prepareOutbound("project", "one.txt");
  const second = await subject.service.prepareOutbound("project", "two.txt");
  const confirmed = await subject.service.confirmOutbound(second.id, "project");

  assert.equal(await subject.service.discardAllOutbound(), 2);
  await assert.rejects(access(win32.join(subject.data, "outbox", first.id)));
  await assert.rejects(access(confirmed.absoluteSnapshotPath));
});

test("startup cleanup removes partial uploads but preserves completed inbox files", async (t) => {
  const subject = await fixture(t);
  const completed = await subject.service.stageInbound({
    workspaceId: "project",
    originalName: "complete.txt",
    content: bytes("complete"),
  });
  const inbox = win32.join(subject.root, ".codex-tg", "inbox");
  const pending = win32.join(inbox, `.pending-u-${"a".repeat(32)}`);
  await mkdir(pending);
  await writeFile(win32.join(pending, "partial.txt.part"), "partial", "utf8");

  assert.equal(await subject.service.cleanupOrphanedInboxes(), 1);
  await assert.rejects(access(pending));
  assert.equal(
    await readFile(win32.join(subject.root, completed.relativePath), "utf8"),
    "complete",
  );
});

test("outbound policy blocks secret paths, oversize files, hard links, and expired snapshots", async (t) => {
  assert.throws(() => assertOutboundPathIsNotSecret(".env.local"), (error: unknown) => error instanceof FileTransferError && error.code === "secret_denied");
  assert.throws(() => assertOutboundPathIsNotSecret("nested\\.git\\config"), (error: unknown) => error instanceof FileTransferError && error.code === "secret_denied");
  assert.throws(() => assertOutboundPathIsNotSecret("keys\\client.pem"), (error: unknown) => error instanceof FileTransferError && error.code === "secret_denied");

  const subject = await fixture(t, { download: 4 });
  await writeFile(win32.join(subject.root, "large.txt"), "12345", "utf8");
  await assert.rejects(
    subject.service.prepareOutbound("project", "large.txt"),
    (error: unknown) => error instanceof FileTransferError && error.code === "size_exceeded",
  );

  const original = win32.join(subject.root, "original.txt");
  const alias = win32.join(subject.root, "alias.txt");
  await writeFile(original, "1234", "utf8");
  try {
    await link(original, alias);
    await assert.rejects(
      subject.service.prepareOutbound("project", "original.txt"),
      (error: unknown) => error instanceof FileTransferError && error.code === "hard_link_denied",
    );
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "EPERM" && code !== "EACCES") throw error;
  }

  await writeFile(win32.join(subject.root, "tiny.txt"), "1234", "utf8");
  const expired = await subject.service.prepareOutbound("project", "tiny.txt", 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(
    subject.service.confirmOutbound(expired.id, "project"),
    (error: unknown) => error instanceof FileTransferError && error.code === "snapshot_expired",
  );
});
