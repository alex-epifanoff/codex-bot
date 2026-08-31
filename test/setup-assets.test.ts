import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("sample config pins the exactly compatibility-tested Codex build", async () => {
  const config = JSON.parse(await readFile(resolve("config.example.json"), "utf8")) as {
    codexVersionPattern?: unknown;
  };

  assert.equal(config.codexVersionPattern, "^codex-cli 0\\.151\\.0-alpha\\.7\\.2$");
});

test(
  "token setup exports an importable DPAPI SecureString under Windows PowerShell 5",
  { skip: process.platform !== "win32" },
  async (t) => {
    const fixture = await mkdtemp(join(tmpdir(), "codex-tg-token-test-"));
    t.after(() => rm(fixture, { force: true, recursive: true }));
    const tokenPath = join(fixture, "nested", "token.clixml");
    const harnessPath = join(fixture, "token-harness.ps1");
    const setupScriptPath = resolve("scripts", "setup-token.ps1");

    await writeFile(
      harnessPath,
      String.raw`$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSEdition -ne "Desktop") {
    throw "Expected Windows PowerShell 5."
}

$fakeToken = "synthetic-token-for-dpapi-regression"

function Read-Host {
    param(
        [Parameter(Position = 0)]
        [string]$Prompt,
        [switch]$AsSecureString
    )

    if (-not $AsSecureString) {
        throw "The token prompt did not request a SecureString."
    }

    return $fakeToken | ConvertTo-SecureString -AsPlainText -Force
}

. $env:CODEX_TG_TEST_SETUP_SCRIPT -Path $env:CODEX_TG_TEST_TOKEN_PATH

$imported = Import-Clixml -LiteralPath $env:CODEX_TG_TEST_TOKEN_PATH
if (-not ($imported -is [Security.SecureString])) {
    throw "The exported token was not imported as a SecureString."
}

$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($imported)
try {
    if ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) -cne $fakeToken) {
        throw "The imported SecureString did not match the synthetic token."
    }
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
`,
      "utf8",
    );

    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", harnessPath],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_TG_TEST_SETUP_SCRIPT: setupScriptPath,
          CODEX_TG_TEST_TOKEN_PATH: tokenPath,
        },
        timeout: 20_000,
        windowsHide: true,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  },
);

test(
  "identity helper advances past a full stale update batch before accepting its nonce",
  { skip: process.platform !== "win32" },
  async (t) => {
    const fixture = await mkdtemp(join(tmpdir(), "codex-tg-identity-test-"));
    t.after(() => rm(fixture, { force: true, recursive: true }));
    const tokenPath = join(fixture, "token.clixml");
    const harnessPath = join(fixture, "identity-harness.ps1");
    const identityScriptPath = resolve("scripts", "show-user-id.ps1");

    await writeFile(
      harnessPath,
      String.raw`$ErrorActionPreference = "Stop"
$fakeToken = "12345:" + ("A" * 20)
$fakeToken | ConvertTo-SecureString -AsPlainText -Force | Export-Clixml -LiteralPath $env:CODEX_TG_TEST_TOKEN_PATH
$script:getUpdatesCalls = 0

function Invoke-RestMethod {
    param(
        [string]$Method,
        [string]$Uri,
        [string]$ContentType,
        [object]$Body,
        [int]$TimeoutSec
    )

    if ($Uri.EndsWith("/getMe", [StringComparison]::Ordinal)) {
        return [pscustomobject]@{
            ok = $true
            result = [pscustomobject]@{ is_bot = $true; username = "test_identity_bot" }
        }
    }

    if (-not $Uri.EndsWith("/getUpdates", [StringComparison]::Ordinal)) {
        throw "Unexpected Telegram method."
    }

    $script:getUpdatesCalls += 1
    $request = $Body | ConvertFrom-Json
    if ($script:getUpdatesCalls -eq 1) {
        if ($null -ne $request.offset) {
            throw "The initial request unexpectedly supplied an offset."
        }
        $stale = @(1..100 | ForEach-Object {
            [pscustomobject]@{ update_id = $_; message = $null }
        })
        return [pscustomobject]@{ ok = $true; result = $stale }
    }

    if ($script:getUpdatesCalls -eq 2) {
        if ([long]$request.offset -ne 101) {
            throw "The helper did not advance past the first 100 updates."
        }
        return [pscustomobject]@{
            ok = $true
            result = @(
                [pscustomobject]@{
                    update_id = 101
                    message = [pscustomobject]@{
                        text = "/start verify_wrong-nonce"
                        chat = [pscustomobject]@{ type = "private"; id = 424242 }
                        from = [pscustomobject]@{ id = 424242 }
                    }
                },
                [pscustomobject]@{
                    update_id = 102
                    message = [pscustomobject]@{
                        text = $expectedText
                        chat = [pscustomobject]@{ type = "group"; id = 424242 }
                        from = [pscustomobject]@{ id = 424242 }
                    }
                },
                [pscustomobject]@{
                    update_id = 103
                    message = [pscustomobject]@{
                        text = $expectedText
                        chat = [pscustomobject]@{ type = "private"; id = 424242 }
                        from = [pscustomobject]@{ id = 313131 }
                    }
                }
            )
        }
    }

    if ($script:getUpdatesCalls -eq 3) {
        if ([long]$request.offset -ne 104) {
            throw "The helper did not advance past rejected challenge responses."
        }
        return [pscustomobject]@{
            ok = $true
            result = @([pscustomobject]@{
                update_id = 104
                message = [pscustomobject]@{
                    text = $expectedText
                    chat = [pscustomobject]@{ type = "private"; id = 424242 }
                    from = [pscustomobject]@{ id = 424242 }
                }
            })
        }
    }

    throw "The helper requested an unexpected fourth update batch."
}

. $env:CODEX_TG_TEST_IDENTITY_SCRIPT -TokenPath $env:CODEX_TG_TEST_TOKEN_PATH
`,
      "utf8",
    );

    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", harnessPath],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_TG_TEST_IDENTITY_SCRIPT: identityScriptPath,
          CODEX_TG_TEST_TOKEN_PATH: tokenPath,
        },
        timeout: 20_000,
        windowsHide: true,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ownerUserId=424242 privateChatId=424242/u);
  },
);
