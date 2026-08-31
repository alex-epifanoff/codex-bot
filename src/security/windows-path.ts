import { lstat, realpath } from "node:fs/promises";
import { win32 } from "node:path";

const RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/iu;
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const MAX_SAFE_WINDOWS_PATH = 240;

export type PathSecurityErrorCode =
  | "not_windows_local_absolute"
  | "unsafe_relative_path"
  | "reserved_name"
  | "trailing_dot_or_space"
  | "alternate_data_stream"
  | "path_too_long"
  | "reparse_point"
  | "outside_workspace"
  | "not_directory"
  | "not_file";

export class PathSecurityError extends Error {
  readonly code: PathSecurityErrorCode;

  constructor(code: PathSecurityErrorCode, message: string) {
    super(message);
    this.name = "PathSecurityError";
    this.code = code;
  }
}

export interface WorkspaceRoot {
  readonly id: string;
  readonly canonicalRoot: string;
}

export interface AuthorizedCwd {
  readonly workspaceId: string;
  readonly canonicalPath: string;
  readonly relativePath: string;
}

export interface AuthorizedFile extends AuthorizedCwd {
  readonly size: number;
  readonly links: number;
}

function rejectUnsafeSegment(segment: string): void {
  if (segment.length === 0 || segment === "." || segment === "..") {
    throw new PathSecurityError("unsafe_relative_path", "Empty, dot, and parent path segments are not allowed");
  }
  if (CONTROL_OR_BIDI.test(segment)) {
    throw new PathSecurityError("unsafe_relative_path", "Control and bidi-control characters are not allowed in paths");
  }
  if (segment.endsWith(".") || segment.endsWith(" ")) {
    throw new PathSecurityError("trailing_dot_or_space", "Windows path segments may not end in a dot or space");
  }
  if (RESERVED_DEVICE_NAME.test(segment)) {
    throw new PathSecurityError("reserved_name", `Reserved Windows device name: ${segment}`);
  }
}

function validateAbsoluteSegments(absolutePath: string): void {
  const parsed = win32.parse(absolutePath);
  const tail = absolutePath.slice(parsed.root.length);
  if (tail.length === 0) {
    return;
  }
  for (const segment of tail.split("\\").filter((part) => part.length > 0)) {
    rejectUnsafeSegment(segment);
    if (segment.includes(":")) {
      throw new PathSecurityError("alternate_data_stream", "NTFS alternate data streams are not allowed");
    }
  }
}

export function normalizeWindowsLocalAbsolutePath(input: string): string {
  if (typeof input !== "string" || input.length === 0 || CONTROL_OR_BIDI.test(input)) {
    throw new PathSecurityError("not_windows_local_absolute", "A non-empty local Windows path is required");
  }

  const separated = input.replaceAll("/", "\\");
  if (
    separated.startsWith("\\") ||
    separated.startsWith("\\?\\") ||
    separated.startsWith("\\.\\") ||
    separated.startsWith("\??\\") ||
    !/^[A-Za-z]:\\/u.test(separated)
  ) {
    throw new PathSecurityError(
      "not_windows_local_absolute",
      "UNC, device, root-relative, and drive-relative paths are not allowed",
    );
  }

  // Validate before normalization so lexical traversal and empty internal
  // segments cannot be normalized away into an apparently safe path.
  validateAbsoluteSegments(separated);
  const normalized = win32.normalize(separated);
  if (!/^[A-Za-z]:\\/u.test(normalized)) {
    throw new PathSecurityError("not_windows_local_absolute", "A local drive-qualified Windows path is required");
  }
  validateAbsoluteSegments(normalized);
  if (normalized.length > MAX_SAFE_WINDOWS_PATH) {
    throw new PathSecurityError("path_too_long", "Path exceeds the conservative Windows path limit");
  }
  return normalized.length === 3 ? normalized : normalized.replace(/\\+$/u, "");
}

export function normalizeWindowsRelativePath(input: string): string {
  if (typeof input !== "string" || input.length === 0 || CONTROL_OR_BIDI.test(input)) {
    throw new PathSecurityError("unsafe_relative_path", "A non-empty relative path is required");
  }
  const separated = input.replaceAll("/", "\\");
  if (
    separated.startsWith("\\") ||
    /^[A-Za-z]:/u.test(separated) ||
    win32.isAbsolute(separated)
  ) {
    throw new PathSecurityError("unsafe_relative_path", "Absolute, UNC, and drive-relative paths are not allowed");
  }
  if (separated.includes(":")) {
    throw new PathSecurityError("alternate_data_stream", "NTFS alternate data streams are not allowed");
  }

  const segments = separated.split("\\");
  for (const segment of segments) {
    rejectUnsafeSegment(segment);
  }
  const normalized = segments.join("\\");
  if (normalized.length > MAX_SAFE_WINDOWS_PATH) {
    throw new PathSecurityError("path_too_long", "Relative path exceeds the conservative Windows path limit");
  }
  return normalized;
}

function caseFold(value: string): string {
  return value.toLowerCase();
}

export function isPathWithin(root: string, candidate: string): boolean {
  const foldedRoot = caseFold(root.length === 3 ? root : root.replace(/\\+$/u, ""));
  const foldedCandidate = caseFold(candidate.length === 3 ? candidate : candidate.replace(/\\+$/u, ""));
  return foldedCandidate === foldedRoot || foldedCandidate.startsWith(`${foldedRoot}\\`);
}

async function assertNoNodeVisibleReparsePoints(absolutePath: string): Promise<void> {
  const parsed = win32.parse(absolutePath);
  const segments = absolutePath.slice(parsed.root.length).split("\\").filter((part) => part.length > 0);
  let current = parsed.root;
  for (const segment of segments) {
    current = win32.join(current, segment);
    const stat = await lstat(current);
    // Node reports Windows symbolic links and junctions through isSymbolicLink().
    // It does not expose every possible FILE_ATTRIBUTE_REPARSE_POINT variant.
    if (stat.isSymbolicLink()) {
      throw new PathSecurityError("reparse_point", `Symbolic links and junctions are not allowed: ${current}`);
    }
  }
}

async function canonicalizeExisting(absolutePath: string): Promise<string> {
  await assertNoNodeVisibleReparsePoints(absolutePath);
  const resolved = normalizeWindowsLocalAbsolutePath(await realpath(absolutePath));
  // A different final path without a Node-visible symlink indicates an alias or
  // reparse behavior that this dependency-free guard cannot safely classify.
  if (caseFold(resolved) !== caseFold(absolutePath)) {
    throw new PathSecurityError("reparse_point", "The final Windows path differs from its lexical path");
  }
  return resolved;
}

export async function canonicalizeWorkspaceRoot(input: string): Promise<string> {
  const lexical = normalizeWindowsLocalAbsolutePath(input);
  const canonical = await canonicalizeExisting(lexical);
  const stat = await lstat(canonical);
  if (!stat.isDirectory()) {
    throw new PathSecurityError("not_directory", "Workspace root must be a directory");
  }
  return canonical;
}

export class WindowsPathGuard {
  readonly #roots: ReadonlyMap<string, string>;

  constructor(roots: readonly WorkspaceRoot[]) {
    this.#roots = new Map(roots.map((root) => [root.id, root.canonicalRoot]));
  }

  workspaceRoot(workspaceId: string): string {
    const root = this.#roots.get(workspaceId);
    if (root === undefined) {
      throw new PathSecurityError("outside_workspace", "Unknown workspace");
    }
    return root;
  }

  async authorizeSessionCwd(workspaceId: string, cwd: string): Promise<AuthorizedCwd> {
    const root = this.workspaceRoot(workspaceId);
    const lexical = normalizeWindowsLocalAbsolutePath(cwd);
    if (!isPathWithin(root, lexical)) {
      throw new PathSecurityError("outside_workspace", "Session cwd is outside the selected workspace");
    }
    const canonical = await canonicalizeExisting(lexical);
    if (!isPathWithin(root, canonical)) {
      throw new PathSecurityError("outside_workspace", "Session cwd resolves outside the selected workspace");
    }
    const stat = await lstat(canonical);
    if (!stat.isDirectory()) {
      throw new PathSecurityError("not_directory", "Session cwd must be a directory");
    }
    return {
      workspaceId,
      canonicalPath: canonical,
      relativePath: win32.relative(root, canonical),
    };
  }

  async authorizeExistingFile(workspaceId: string, relativePath: string): Promise<AuthorizedFile> {
    const root = this.workspaceRoot(workspaceId);
    const normalizedRelative = normalizeWindowsRelativePath(relativePath);
    const lexical = normalizeWindowsLocalAbsolutePath(win32.join(root, normalizedRelative));
    if (!isPathWithin(root, lexical)) {
      throw new PathSecurityError("outside_workspace", "File path is outside the selected workspace");
    }
    const canonical = await canonicalizeExisting(lexical);
    if (!isPathWithin(root, canonical)) {
      throw new PathSecurityError("outside_workspace", "File resolves outside the selected workspace");
    }
    const stat = await lstat(canonical);
    if (!stat.isFile()) {
      throw new PathSecurityError("not_file", "Path must refer to a regular file");
    }
    return {
      workspaceId,
      canonicalPath: canonical,
      relativePath: win32.relative(root, canonical),
      size: stat.size,
      links: stat.nlink,
    };
  }
}
