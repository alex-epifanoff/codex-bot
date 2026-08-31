[CmdletBinding()]
param(
    [string]$Path = (Join-Path $env:LOCALAPPDATA "codex-telegram-proxy\telegram-token.clixml")
)

$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
    throw "DPAPI token storage is supported only on Windows."
}

$secureToken = Read-Host "Telegram bot token" -AsSecureString
if ($secureToken.Length -eq 0) {
    throw "The token cannot be empty."
}

$parent = Split-Path -Parent $Path
New-Item -ItemType Directory -Path $parent -Force | Out-Null
$secureToken | Export-Clixml -LiteralPath $Path -Force

$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner([Security.Principal.NTAccount]::new($identity))
$rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $identity,
    [Security.AccessControl.FileSystemRights]::FullControl,
    [Security.AccessControl.AccessControlType]::Allow
)
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $Path -AclObject $acl

Write-Host "Stored a per-user DPAPI-protected Telegram token at $Path"
