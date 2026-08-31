import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

import {
  canonicalizeWorkspaceRoot,
  normalizeWindowsLocalAbsolutePath,
  normalizeWindowsRelativePath,
  PathSecurityError,
  WindowsPathGuard,
} from "../src/security/windows-path.js";

async function expectPathError(
  operation: () => unknown | Promise<unknown>,
  code: PathSecurityError["code"],
): Promise<void> {
  await assert.rejects(async () => operation(), (error: unknown) => {
    assert.ok(error instanceof PathSecurityError);
    assert.equal(error.code, code);
    return true;
  });
}

test("normalizes safe local Windows paths and rejects alternate path syntaxes", () => {
  assert.equal(normalizeWindowsLocalAbsolutePath("C:/work/project"), "C:\\work\\project");
  assert.equal(normalizeWindowsLocalAbsolutePath("C:\\work\\project\\"), "C:\\work\\project");
  assert.equal(normalizeWindowsRelativePath("src/index.ts"), "src\\index.ts");

  const unsafeAbsolute = [
    "C:drive-relative",
    "\\root-relative",
    "\\\\server\\share\\project",
    "\\\\?\\C:\\project",
    "\\\\.\\C:\\project",
  ];
  for (const candidate of unsafeAbsolute) {
    assert.throws(
      () => normalizeWindowsLocalAbsolutePath(candidate),
      (error: unknown) => error instanceof PathSecurityError && error.code === "not_windows_local_absolute",
      candidate,
    );
  }
});

test("rejects traversal, ADS, reserved devices, and trailing-dot or trailing-space names", () => {
  const cases: ReadonlyArray<readonly [string, PathSecurityError["code"]]> = [
    ["..\\secret.txt", "unsafe_relative_path"],
    ["folder\\.\\file.txt", "unsafe_relative_path"],
    ["folder\\\\file.txt", "unsafe_relative_path"],
    ["file.txt:secret", "alternate_data_stream"],
    ["CON.txt", "reserved_name"],
    ["folder\\name. ", "trailing_dot_or_space"],
    ["D:\\outside.txt", "unsafe_relative_path"],
  ];
  for (const [candidate, code] of cases) {
    assert.throws(
      () => normalizeWindowsRelativePath(candidate),
      (error: unknown) => error instanceof PathSecurityError && error.code === code,
      candidate,
    );
  }

  assert.throws(
    () => normalizeWindowsLocalAbsolutePath("C:\\project\\file.txt:stream"),
    (error: unknown) => error instanceof PathSecurityError && error.code === "alternate_data_stream",
  );
  assert.throws(
    () => normalizeWindowsLocalAbsolutePath("C:\\project\\..\\outside"),
    (error: unknown) => error instanceof PathSecurityError && error.code === "unsafe_relative_path",
  );
});

test("authorizes only existing directories and files inside the selected workspace", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "codex-tg-path-"));
  t.after(async () => rm(base, { force: true, recursive: true }));
  const workspace = join(base, "workspace");
  const nested = join(workspace, "src");
  const outside = join(base, "outside");
  await mkdir(nested, { recursive: true });
  await mkdir(outside);
  await writeFile(join(nested, "index.ts"), "export {};\n", "utf8");

  const canonicalRoot = await canonicalizeWorkspaceRoot(workspace);
  const guard = new WindowsPathGuard([{ id: "primary", canonicalRoot }]);

  const cwd = await guard.authorizeSessionCwd("primary", nested);
  assert.equal(cwd.workspaceId, "primary");
  assert.equal(cwd.relativePath.toLowerCase(), "src");

  const file = await guard.authorizeExistingFile("primary", "src/index.ts");
  assert.equal(file.relativePath.toLowerCase(), "src\\index.ts");
  assert.ok(file.size > 0);

  await expectPathError(
    () => guard.authorizeSessionCwd("primary", outside),
    "outside_workspace",
  );
  await expectPathError(
    () => guard.authorizeSessionCwd("missing", nested),
    "outside_workspace",
  );
  await expectPathError(
    () => guard.authorizeExistingFile("primary", "src"),
    "not_file",
  );
});

test("rejects a junction that lexically appears inside a workspace", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "codex-tg-reparse-"));
  t.after(async () => rm(base, { force: true, recursive: true }));
  const workspace = join(base, "workspace");
  const outside = join(base, "outside");
  const junction = join(workspace, "escape");
  await mkdir(workspace);
  await mkdir(outside);

  try {
    await symlink(outside, junction, "junction");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      t.skip(`Junction creation is unavailable: ${code}`);
      return;
    }
    throw error;
  }

  const canonicalRoot = await canonicalizeWorkspaceRoot(workspace);
  const guard = new WindowsPathGuard([{ id: "primary", canonicalRoot }]);
  await expectPathError(
    () => guard.authorizeSessionCwd("primary", junction),
    "reparse_point",
  );
});
