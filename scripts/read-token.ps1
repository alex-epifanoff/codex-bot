[CmdletBinding()]
param(
    [string]$Path = (Join-Path $env:LOCALAPPDATA "codex-telegram-proxy\telegram-token.clixml")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "No protected Telegram token was found. Run npm run setup:token first."
}

$secureToken = Import-Clixml -LiteralPath $Path
if ($secureToken -isnot [Security.SecureString]) {
    throw "The protected token file has an unexpected format."
}

$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
