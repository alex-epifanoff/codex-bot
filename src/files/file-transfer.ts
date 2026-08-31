import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { win32 } from "node:path";
import {
  WindowsPathGuard,
  isPathWithin,
  normalizeWindowsLocalAbsolutePath,
  normalizeWindowsRelativePath,
  type AuthorizedFile,
} from "../security/windows-path.js";

const OWNER_FILE = ".owner";
const INBOUND_PAYLOAD_BASENAME = "payload.bin";
const OUTBOUND_ID = /^o-[a-f0-9]{32}$/u;
const PENDING_OUTBOUND_ID = /^\.pending-o-[a-f0-9]{32}$/u;
const COMPLETED_INBOUND_ID = /^u-[a-f0-9]{32}$/u;
const PENDING_INBOUND_ID = /^\.pending-u-[a-f0-9]{32}$/u;
const DEFAULT_SNAPSHOT_TTL_MS = 5 * 60 * 1_000;
const MAX_SNAPSHOT_TTL_MS = 15 * 60 * 1_000;
const BLOCKED_INBOUND_FILE_EXTENSIONS = new Set([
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
]);
const SECRET_DIRECTORY = new Set([
  ".aws",
  ".azure",
  ".codex-tg",
  ".docker",
  ".git",
  ".gnupg",
  ".kube",
  ".ssh",
  ".terraform",
]);
const SECRET_EXTENSION = new Set([".jks", ".key", ".kdbx", ".keystore", ".ovpn", ".p12", ".pem", ".pfx", ".tfstate"]);
const SECRET_BASENAME = /^(?:\.env(?:\..+)?|\.netrc|\.npmrc|\.pypirc|_netrc|application_default_credentials\.json|auth\.json|credentials(?:\..+)?|id_(?:dsa|ecdsa|ed25519|rsa)(?:\..+)?|secrets?(?:\..+)?|service-account(?:[-_.].*)?\.json|terraform\.tfstate(?:\.backup)?)$/iu;
const WINDOWS_INVALID_FILENAME = /[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/iu;

export type FileTransferErrorCode =
  | "unknown_workspace"
  | "unsafe_storage"
  | "owner_mismatch"
  | "invalid_filename"
  | "disallowed_type"
  | "size_exceeded"
  | "quota_exceeded"
  | "secret_denied"
  | "hard_link_denied"
  | "source_changed"
  | "snapshot_unknown"
  | "snapshot_expired";

export class FileTransferError extends Error {
  readonly code: FileTransferErrorCode;

  constructor(code: FileTransferErrorCode, message: string) {
    super(message);
    this.name = "FileTransferError";
    this.code = code;
  }
}

export interface FileTransferWorkspace {
  readonly id: string;
  readonly canonicalRoot: string;
  readonly canonicalInbox: string;
}

export interface FileTransferOptions {
  readonly workspaces: readonly FileTransferWorkspace[];
  readonly dataDirectory: string;
  readonly installationId: string;
  readonly maxUploadBytes: number;
  readonly maxDownloadBytes: number;
  readonly inboxQuotaBytes: number;
  readonly pathGuard?: WindowsPathGuard;
  readonly now?: () => number;
}

export interface StageInboundOptions {
  readonly workspaceId: string;
  readonly originalName: string;
  readonly content: AsyncIterable<Uint8Array>;
  readonly declaredSize?: number;
}

export interface StagedInboundFile {
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
}

export interface OutboundSnapshot {
  readonly id: string;
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
  readonly expiresAtMs: number;
}

export interface ConfirmedOutboundFile extends OutboundSnapshot {
  readonly absoluteSnapshotPath: string;
}

interface SnapshotRecord {
  readonly descriptor: OutboundSnapshot;
  readonly absolutePath: string;
}

function isErrno(value: unknown, code: string): boolean {
  return typeof value === "object" && value !== null && "code" in value && value.code === code;
}

function foldPath(value: string): string {
  return value.toLowerCase();
}

function extensionOf(filename: string): string {
  const folded = filename.toLowerCase();
  const extension = win32.extname(folded);
  // node:path treats a basename such as `.cmd` as extensionless. For this
  // policy, an extension-only dotfile is still the corresponding active type.
  return extension.length > 0 ? extension : folded.startsWith(".") ? folded : "";
}

function validateLimit(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
}

export function sanitizeInboundFilename(input: string): string {
  const filename = input.normalize("NFKC");
  if (
    filename.length < 1 ||
    filename.length > 120 ||
    filename === "." ||
    filename === ".." ||
    filename.endsWith(".") ||
    filename.endsWith(" ") ||
    WINDOWS_INVALID_FILENAME.test(filename) ||
    RESERVED_DEVICE_NAME.test(filename)
  ) {
    throw new FileTransferError("invalid_filename", "The uploaded filename is not safe on Windows");
  }
  if (BLOCKED_INBOUND_FILE_EXTENSIONS.has(extensionOf(filename))) {
    throw new FileTransferError("disallowed_type", "This active file type is not accepted by the upload policy");
  }
  return filename;
}

export function assertOutboundPathIsNotSecret(relativePath: string): string {
  const normalized = normalizeWindowsRelativePath(relativePath);
  const segments = normalized.split("\\");
  const foldedSegments = segments.map((segment) => segment.toLowerCase());
  const filename = foldedSegments.at(-1);
  if (
    filename === undefined ||
    foldedSegments.some((segment) => SECRET_DIRECTORY.has(segment)) ||
    SECRET_BASENAME.test(filename) ||
    SECRET_EXTENSION.has(extensionOf(filename))
  ) {
    throw new FileTransferError("secret_denied", "That path is blocked by the outbound secret policy");
  }
  return normalized;
}

async function assertNormalDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FileTransferError("unsafe_storage", "A transfer directory is not a normal directory");
  }
  const resolved = normalizeWindowsLocalAbsolutePath(await realpath(path));
  if (foldPath(resolved) !== foldPath(path)) {
    throw new FileTransferError("unsafe_storage", "A transfer directory resolves through an alias or reparse point");
  }
}

async function createNormalDirectory(path: string): Promise<boolean> {
  try {
    await mkdir(path, { recursive: false });
    await assertNormalDirectory(path);
    return true;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    await assertNormalDirectory(path);
    return false;
  }
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const result = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (result.bytesWritten < 1) {
      throw new Error("File write made no progress");
    }
    offset += result.bytesWritten;
  }
}

async function measureOwnedDirectory(path: string, stopAfterBytes: number): Promise<number> {
  let total = 0;
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const child = win32.join(path, entry.name);
    const stat = await lstat(child);
    if (stat.isSymbolicLink()) {
      throw new FileTransferError("unsafe_storage", "A transfer directory contains a symbolic link or junction");
    }
    if (stat.isDirectory()) {
      total += await measureOwnedDirectory(child, Math.max(0, stopAfterBytes - total));
    } else if (stat.isFile()) {
      total += stat.size;
    } else {
      throw new FileTransferError("unsafe_storage", "A transfer directory contains a non-regular entry");
    }
    if (!Number.isSafeInteger(total) || total > stopAfterBytes) return total;
  }
  return total;
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sourceMetadataUnchanged(left: Stats, right: Stats): boolean {
  return (
    sameFile(left, right) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    right.nlink === 1
  );
}

async function hashRegularFile(path: string, maximumBytes: number): Promise<{ readonly size: number; readonly sha256: string }> {
  const handle = await open(path, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximumBytes) {
      throw new FileTransferError("source_changed", "Outbound snapshot is no longer a safe regular file");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < before.size) {
      const result = await handle.read(buffer, 0, Math.min(buffer.byteLength, before.size - offset), offset);
      if (result.bytesRead < 1) throw new FileTransferError("source_changed", "Outbound snapshot was truncated");
      hash.update(buffer.subarray(0, result.bytesRead));
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    if (!sourceMetadataUnchanged(before, after)) {
      throw new FileTransferError("source_changed", "Outbound snapshot changed while it was verified");
    }
    return { size: offset, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

async function deleteSnapshotFile(path: string): Promise<void> {
  await unlink(path).catch((error: unknown) => {
    if (!isErrno(error, "ENOENT")) throw error;
  });
}

export class FileTransferService {
  readonly #workspaces: ReadonlyMap<string, FileTransferWorkspace>;
  readonly #guard: WindowsPathGuard;
  readonly #dataDirectory: string;
  readonly #outboxDirectory: string;
  readonly #installationId: string;
  readonly #maxUploadBytes: number;
  readonly #maxDownloadBytes: number;
  readonly #inboxQuotaBytes: number;
  readonly #now: () => number;
  readonly #workspaceQueues = new Map<string, Promise<void>>();
  readonly #snapshots = new Map<string, SnapshotRecord>();
  readonly #confirmed = new Map<string, string>();
  #outboxReady: Promise<void> | undefined;

  constructor(options: FileTransferOptions) {
    validateLimit(options.maxUploadBytes, "maxUploadBytes");
    validateLimit(options.maxDownloadBytes, "maxDownloadBytes");
    validateLimit(options.inboxQuotaBytes, "inboxQuotaBytes");
    if (options.inboxQuotaBytes < options.maxUploadBytes) {
      throw new TypeError("inboxQuotaBytes must be at least maxUploadBytes");
    }
    if (options.maxUploadBytes > 20 * 1024 * 1024) {
      throw new TypeError("maxUploadBytes may not exceed 20 MiB");
    }
    if (options.maxDownloadBytes > 50 * 1024 * 1024) {
      throw new TypeError("maxDownloadBytes may not exceed 50 MiB");
    }
    if (options.inboxQuotaBytes > 10 * 1024 * 1024 * 1024) {
      throw new TypeError("inboxQuotaBytes may not exceed 10 GiB");
    }
    if (!/^[A-Za-z0-9._:-]{8,128}$/u.test(options.installationId)) {
      throw new TypeError("installationId must be an opaque 8-128 character identifier");
    }
    const entries = options.workspaces.map((workspace) => [workspace.id, Object.freeze({ ...workspace })] as const);
    this.#workspaces = new Map(entries);
    if (this.#workspaces.size !== options.workspaces.length || this.#workspaces.size === 0) {
      throw new TypeError("At least one uniquely identified workspace is required");
    }
    this.#guard = options.pathGuard ?? new WindowsPathGuard(options.workspaces);
    this.#dataDirectory = normalizeWindowsLocalAbsolutePath(options.dataDirectory);
    this.#outboxDirectory = win32.join(this.#dataDirectory, "outbox");
    this.#installationId = options.installationId;
    this.#maxUploadBytes = options.maxUploadBytes;
    this.#maxDownloadBytes = options.maxDownloadBytes;
    this.#inboxQuotaBytes = options.inboxQuotaBytes;
    this.#now = options.now ?? Date.now;
  }

  async stageInbound(options: StageInboundOptions): Promise<StagedInboundFile> {
    const filename = sanitizeInboundFilename(options.originalName);
    if (
      options.declaredSize !== undefined &&
      (!Number.isSafeInteger(options.declaredSize) || options.declaredSize < 0)
    ) {
      throw new FileTransferError("size_exceeded", "Declared upload size is invalid");
    }
    if (options.declaredSize !== undefined && options.declaredSize > this.#maxUploadBytes) {
      throw new FileTransferError("size_exceeded", "Upload exceeds the configured maximum");
    }
    return this.#withWorkspaceQueue(options.workspaceId, async () => {
      const workspace = this.#workspace(options.workspaceId);
      const inbox = await this.#ensureOwnedInbox(workspace);
      const usedBytes = await measureOwnedDirectory(inbox, this.#inboxQuotaBytes);
      const remainingBytes = this.#inboxQuotaBytes - usedBytes;
      if (remainingBytes < 0 || (options.declaredSize !== undefined && options.declaredSize > remainingBytes)) {
        throw new FileTransferError("quota_exceeded", "Workspace upload inbox quota is exhausted");
      }

      const pendingDirectory = await this.#createPendingDirectory(inbox, ".pending-u-");
      // The Telegram basename remains display metadata only. Stored content is
      // deliberately given a fixed inert basename inside an opaque directory.
      const partialPath = win32.join(pendingDirectory, "payload.part");
      const completePath = win32.join(pendingDirectory, INBOUND_PAYLOAD_BASENAME);
      let handle: FileHandle | undefined;
      let completeExists = false;
      try {
        handle = await open(partialPath, "wx", 0o600);
        const hash = createHash("sha256");
        let size = 0;
        const maximumBytes = Math.min(this.#maxUploadBytes, Math.max(0, remainingBytes));
        for await (const chunk of options.content) {
          if (!(chunk instanceof Uint8Array)) {
            throw new TypeError("Upload content must yield Uint8Array chunks");
          }
          size += chunk.byteLength;
          if (!Number.isSafeInteger(size) || size > maximumBytes) {
            const code = size > this.#maxUploadBytes ? "size_exceeded" : "quota_exceeded";
            throw new FileTransferError(code, "Upload exceeded its permitted byte budget");
          }
          hash.update(chunk);
          await writeAll(handle, chunk);
        }
        if (options.declaredSize !== undefined && options.declaredSize !== size) {
          throw new FileTransferError("size_exceeded", "Upload byte count did not match Telegram metadata");
        }
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(partialPath, completePath);
        completeExists = true;

        const finalId = `u-${randomBytes(16).toString("hex")}`;
        const finalDirectory = win32.join(inbox, finalId);
        await rename(pendingDirectory, finalDirectory);
        return Object.freeze({
          workspaceId: workspace.id,
          relativePath: win32.join(
            ".codex-tg",
            "inbox",
            finalId,
            INBOUND_PAYLOAD_BASENAME,
          ),
          filename,
          size,
          sha256: hash.digest("hex"),
        });
      } catch (error) {
        await handle?.close().catch(() => undefined);
        await unlink(partialPath).catch(() => undefined);
        if (completeExists) await unlink(completePath).catch(() => undefined);
        await rmdir(pendingDirectory).catch(() => undefined);
        throw error;
      }
    });
  }

  async prepareOutbound(
    workspaceId: string,
    relativePath: string,
    ttlMs = DEFAULT_SNAPSHOT_TTL_MS,
  ): Promise<OutboundSnapshot> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_SNAPSHOT_TTL_MS) {
      throw new TypeError(`Snapshot TTL must be between 1 and ${MAX_SNAPSHOT_TTL_MS} ms`);
    }
    const normalizedRelative = assertOutboundPathIsNotSecret(relativePath);
    const authorized = await this.#guard.authorizeExistingFile(workspaceId, normalizedRelative);
    if (authorized.links !== 1) {
      throw new FileTransferError("hard_link_denied", "Hard-linked outbound files are not allowed");
    }
    if (authorized.size > this.#maxDownloadBytes) {
      throw new FileTransferError("size_exceeded", "Download exceeds the configured maximum");
    }
    await this.#ensureOutbox();

    const pendingDirectory = await this.#createPendingDirectory(this.#outboxDirectory, ".pending-o-");
    const partialPath = win32.join(pendingDirectory, "snapshot.part");
    let output: FileHandle | undefined;
    let committedSnapshotPath: string | undefined;
    try {
      const source = await this.#openAuthorizedSource(authorized);
      try {
        const before = await source.stat();
        if (before.nlink !== 1 || before.size > this.#maxDownloadBytes) {
          throw new FileTransferError("hard_link_denied", "Outbound source is no longer eligible");
        }
        output = await open(partialPath, "wx", 0o600);
        const hash = createHash("sha256");
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let offset = 0;
        while (offset < before.size) {
          const result = await source.read(buffer, 0, Math.min(buffer.byteLength, before.size - offset), offset);
          if (result.bytesRead < 1) {
            throw new FileTransferError("source_changed", "Outbound source was truncated during snapshot");
          }
          const chunk = buffer.subarray(0, result.bytesRead);
          hash.update(chunk);
          await writeAll(output, chunk);
          offset += result.bytesRead;
        }
        const after = await source.stat();
        if (!sourceMetadataUnchanged(before, after)) {
          throw new FileTransferError("source_changed", "Outbound source changed during snapshot");
        }
        await output.sync();
        await output.close();
        output = undefined;

        const id = `o-${randomBytes(16).toString("hex")}`;
        const snapshotPath = win32.join(this.#outboxDirectory, id);
        await rename(partialPath, snapshotPath);
        committedSnapshotPath = snapshotPath;
        await chmod(snapshotPath, 0o400).catch(() => undefined);
        await rmdir(pendingDirectory);
        const descriptor: OutboundSnapshot = Object.freeze({
          id,
          workspaceId,
          relativePath: authorized.relativePath,
          filename: win32.basename(authorized.relativePath),
          size: offset,
          sha256: hash.digest("hex"),
          expiresAtMs: this.#now() + ttlMs,
        });
        this.#snapshots.set(id, { descriptor, absolutePath: snapshotPath });
        return descriptor;
      } finally {
        await source.close();
      }
    } catch (error) {
      await output?.close().catch(() => undefined);
      await unlink(partialPath).catch(() => undefined);
      if (committedSnapshotPath !== undefined) await deleteSnapshotFile(committedSnapshotPath).catch(() => undefined);
      await rmdir(pendingDirectory).catch(() => undefined);
      throw error;
    }
  }

  async confirmOutbound(id: string, workspaceId: string): Promise<ConfirmedOutboundFile> {
    if (!OUTBOUND_ID.test(id)) {
      throw new FileTransferError("snapshot_unknown", "Unknown or already-used outbound snapshot");
    }
    const record = this.#snapshots.get(id);
    this.#snapshots.delete(id);
    if (record === undefined || record.descriptor.workspaceId !== workspaceId) {
      if (record !== undefined) await deleteSnapshotFile(record.absolutePath).catch(() => undefined);
      throw new FileTransferError("snapshot_unknown", "Unknown or already-used outbound snapshot");
    }
    if (record.descriptor.expiresAtMs <= this.#now()) {
      await deleteSnapshotFile(record.absolutePath).catch(() => undefined);
      throw new FileTransferError("snapshot_expired", "Outbound snapshot has expired");
    }

    const verified = await hashRegularFile(record.absolutePath, this.#maxDownloadBytes).catch(async (error: unknown) => {
      await deleteSnapshotFile(record.absolutePath).catch(() => undefined);
      throw error;
    });
    if (verified.size !== record.descriptor.size || verified.sha256 !== record.descriptor.sha256) {
      await deleteSnapshotFile(record.absolutePath).catch(() => undefined);
      throw new FileTransferError("source_changed", "Outbound snapshot integrity check failed");
    }
    this.#confirmed.set(id, record.absolutePath);
    return Object.freeze({ ...record.descriptor, absoluteSnapshotPath: record.absolutePath });
  }

  async deleteConfirmedOutbound(file: ConfirmedOutboundFile): Promise<void> {
    const expected = this.#confirmed.get(file.id);
    this.#confirmed.delete(file.id);
    if (expected === undefined) {
      throw new FileTransferError("snapshot_unknown", "Outbound snapshot is not awaiting deletion");
    }
    if (foldPath(expected) !== foldPath(file.absoluteSnapshotPath)) {
      await deleteSnapshotFile(expected);
      throw new FileTransferError("snapshot_unknown", "Outbound snapshot metadata does not match the confirmed file");
    }
    await deleteSnapshotFile(expected);
  }

  async discardOutbound(id: string, workspaceId: string): Promise<boolean> {
    const record = this.#snapshots.get(id);
    if (record === undefined || record.descriptor.workspaceId !== workspaceId) return false;
    this.#snapshots.delete(id);
    await deleteSnapshotFile(record.absolutePath);
    return true;
  }

  async sweepExpired(): Promise<number> {
    const now = this.#now();
    const expired = [...this.#snapshots.entries()].filter(([, record]) => record.descriptor.expiresAtMs <= now);
    for (const [id, record] of expired) {
      this.#snapshots.delete(id);
      await deleteSnapshotFile(record.absolutePath);
    }
    return expired.length;
  }

  async discardAllOutbound(): Promise<number> {
    const paths = new Set<string>([
      ...[...this.#snapshots.values()].map((record) => record.absolutePath),
      ...this.#confirmed.values(),
    ]);
    this.#snapshots.clear();
    this.#confirmed.clear();
    for (const path of paths) {
      await deleteSnapshotFile(path);
    }
    return paths.size + (await this.cleanupOrphanedOutbox());
  }

  /**
   * Removes snapshots left by a previous crashed process. The outbox is
   * bot-owned, and unknown entries make cleanup fail closed rather than being
   * deleted speculatively.
   */
  async cleanupOrphanedOutbox(): Promise<number> {
    await this.#ensureOutbox();
    const livePaths = new Set<string>([
      ...[...this.#snapshots.values()].map((record) => foldPath(record.absolutePath)),
      ...[...this.#confirmed.values()].map(foldPath),
    ]);
    let removed = 0;

    for (const entry of await readdir(this.#outboxDirectory, { withFileTypes: true })) {
      const absolutePath = win32.join(this.#outboxDirectory, entry.name);
      if (livePaths.has(foldPath(absolutePath))) continue;

      if (OUTBOUND_ID.test(entry.name)) {
        const stat = await lstat(absolutePath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
          throw new FileTransferError(
            "unsafe_storage",
            "The private outbox contains an unsafe snapshot entry",
          );
        }
        await deleteSnapshotFile(absolutePath);
        removed += 1;
        continue;
      }

      if (PENDING_OUTBOUND_ID.test(entry.name)) {
        const directoryStat = await lstat(absolutePath);
        if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
          throw new FileTransferError(
            "unsafe_storage",
            "The private outbox contains an unsafe pending entry",
          );
        }
        const children = await readdir(absolutePath, { withFileTypes: true });
        if (
          children.length > 1 ||
          children.some(
            (child) =>
              child.name !== "snapshot.part" ||
              child.isSymbolicLink() ||
              !child.isFile(),
          )
        ) {
          throw new FileTransferError(
            "unsafe_storage",
            "The private outbox contains unexpected pending data",
          );
        }
        if (children.length === 1) {
          const partialPath = win32.join(absolutePath, "snapshot.part");
          const partialStat = await lstat(partialPath);
          if (!partialStat.isFile() || partialStat.isSymbolicLink() || partialStat.nlink !== 1) {
            throw new FileTransferError(
              "unsafe_storage",
              "The private outbox contains an unsafe partial snapshot",
            );
          }
          await deleteSnapshotFile(partialPath);
        }
        await rmdir(absolutePath);
        removed += 1;
        continue;
      }

      throw new FileTransferError(
        "unsafe_storage",
        "The private outbox contains an unknown entry",
      );
    }

    return removed;
  }

  /** Removes only bot-shaped partial uploads left by a previous crashed process. */
  async cleanupOrphanedInboxes(): Promise<number> {
    let removed = 0;
    for (const workspace of this.#workspaces.values()) {
      const base = win32.join(workspace.canonicalRoot, ".codex-tg");
      try {
        await lstat(base);
      } catch (error) {
        if (isErrno(error, "ENOENT")) continue;
        throw error;
      }

      const inbox = await this.#ensureOwnedInbox(workspace);
      for (const entry of await readdir(inbox, { withFileTypes: true })) {
        if (COMPLETED_INBOUND_ID.test(entry.name)) continue;
        if (!PENDING_INBOUND_ID.test(entry.name)) {
          throw new FileTransferError(
            "unsafe_storage",
            "A workspace inbox contains an unknown entry",
          );
        }

        const pendingPath = win32.join(inbox, entry.name);
        const pendingStat = await lstat(pendingPath);
        if (pendingStat.isSymbolicLink() || !pendingStat.isDirectory()) {
          throw new FileTransferError(
            "unsafe_storage",
            "A workspace inbox contains an unsafe pending upload",
          );
        }
        const children = await readdir(pendingPath, { withFileTypes: true });
        if (children.length > 1) {
          throw new FileTransferError(
            "unsafe_storage",
            "A pending upload contains unexpected data",
          );
        }
        const child = children[0];
        if (child !== undefined) {
          const childPath = win32.join(pendingPath, child.name);
          const childStat = await lstat(childPath);
          if (
            child.isSymbolicLink() ||
            !child.isFile() ||
            childStat.isSymbolicLink() ||
            !childStat.isFile() ||
            childStat.nlink !== 1
          ) {
            throw new FileTransferError(
              "unsafe_storage",
              "A pending upload contains an unsafe object",
            );
          }
          await unlink(childPath);
        }
        await rmdir(pendingPath);
        removed += 1;
      }
    }
    return removed;
  }

  #workspace(workspaceId: string): FileTransferWorkspace {
    const workspace = this.#workspaces.get(workspaceId);
    if (workspace === undefined) {
      throw new FileTransferError("unknown_workspace", "Unknown workspace");
    }
    return workspace;
  }

  async #ensureOwnedInbox(workspace: FileTransferWorkspace): Promise<string> {
    const expectedInbox = win32.join(workspace.canonicalRoot, ".codex-tg", "inbox");
    if (foldPath(expectedInbox) !== foldPath(workspace.canonicalInbox) || !isPathWithin(workspace.canonicalRoot, expectedInbox)) {
      throw new FileTransferError("unsafe_storage", "Workspace inbox is not the fixed .codex-tg inbox");
    }
    const base = win32.join(workspace.canonicalRoot, ".codex-tg");
    const createdBase = await createNormalDirectory(base);
    const ownerPath = win32.join(base, OWNER_FILE);
    if (createdBase) {
      let owner: FileHandle | undefined;
      try {
        owner = await open(ownerPath, "wx", 0o600);
        await owner.writeFile(`${this.#installationId}\n`, { encoding: "utf8" });
        await owner.sync();
        await owner.close();
        owner = undefined;
      } catch (error) {
        await owner?.close().catch(() => undefined);
        await unlink(ownerPath).catch(() => undefined);
        await rmdir(base).catch(() => undefined);
        throw error;
      }
    } else {
      let marker: string;
      try {
        const markerStat = await lstat(ownerPath);
        if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink !== 1 || markerStat.size > 256) {
          throw new FileTransferError("owner_mismatch", "Workspace transfer directory has an invalid ownership marker");
        }
        marker = await readFile(ownerPath, "utf8");
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          throw new FileTransferError("owner_mismatch", "Existing .codex-tg directory is not owned by this bot");
        }
        throw error;
      }
      if (marker !== `${this.#installationId}\n`) {
        throw new FileTransferError("owner_mismatch", "Existing .codex-tg directory belongs to another bot installation");
      }
    }
    await createNormalDirectory(expectedInbox);
    return expectedInbox;
  }

  async #ensureOutbox(): Promise<void> {
    this.#outboxReady ??= (async () => {
      await assertNormalDirectory(this.#dataDirectory);
      await createNormalDirectory(this.#outboxDirectory);
    })();
    try {
      await this.#outboxReady;
    } catch (error) {
      this.#outboxReady = undefined;
      throw error;
    }
  }

  async #createPendingDirectory(parent: string, prefix: string): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const path = win32.join(parent, `${prefix}${randomBytes(16).toString("hex")}`);
      try {
        await mkdir(path, { recursive: false });
        await assertNormalDirectory(path);
        return path;
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }
    }
    throw new FileTransferError("unsafe_storage", "Could not allocate a collision-free transfer directory");
  }

  async #openAuthorizedSource(authorized: AuthorizedFile): Promise<FileHandle> {
    const handle = await open(authorized.canonicalPath, "r");
    try {
      const descriptorStat = await handle.stat();
      const pathStat = await lstat(authorized.canonicalPath);
      if (
        pathStat.isSymbolicLink() ||
        !pathStat.isFile() ||
        !descriptorStat.isFile() ||
        !sameFile(descriptorStat, pathStat) ||
        descriptorStat.nlink !== 1
      ) {
        throw new FileTransferError("source_changed", "Outbound source changed after authorization");
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async #withWorkspaceQueue<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#workspaceQueues.get(workspaceId) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.#workspaceQueues.set(workspaceId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release?.();
      if (this.#workspaceQueues.get(workspaceId) === tail) {
        this.#workspaceQueues.delete(workspaceId);
      }
    }
  }
}
