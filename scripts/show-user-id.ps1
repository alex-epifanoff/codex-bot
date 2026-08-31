[CmdletBinding()]
param(
    [string]$TokenPath = (Join-Path $env:LOCALAPPDATA "codex-telegram-proxy\telegram-token.clixml")
)

$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
    [Console]::Error.WriteLine("Identity lookup is supported only on Windows.")
    exit 1
}

if (-not (Test-Path -LiteralPath $TokenPath -PathType Leaf)) {
    [Console]::Error.WriteLine("No protected Telegram token was found. Run npm run setup:token first.")
    exit 1
}

$plainToken = $null
$apiRoot = $null
try {
    $secureToken = Import-Clixml -LiteralPath $TokenPath
    if ($secureToken -isnot [Security.SecureString]) {
        throw "Unexpected protected-token format."
    }

    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
    try {
        $plainToken = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }

    if ($plainToken -notmatch '^\d{5,}:[A-Za-z0-9_-]{20,}$') {
        throw "Malformed Telegram token."
    }
    $apiRoot = "https://api.telegram.org/bot$plainToken"

    $botResponse = Invoke-RestMethod `
        -Method Post `
        -Uri "$apiRoot/getMe" `
        -ContentType "application/json" `
        -Body "{}" `
        -TimeoutSec 20
    if (
        $botResponse.ok -ne $true -or
        $botResponse.result.is_bot -ne $true -or
        $botResponse.result.username -notmatch '^[A-Za-z0-9_]{5,32}$'
    ) {
        throw "Invalid Telegram bot identity."
    }

    $randomBytes = New-Object byte[] 18
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($randomBytes)
    }
    finally {
        $generator.Dispose()
    }
    $nonce = [Convert]::ToBase64String($randomBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $payload = "verify_$nonce"
    $expectedText = "/start $payload"
    $botUsername = [string]$botResponse.result.username

    Write-Output "Open this one-time link and press Start within two minutes:"
    Write-Output "https://t.me/$botUsername`?start=$payload"

    $deadline = [DateTimeOffset]::UtcNow.AddMinutes(2)
    $nextOffset = $null
    while ([DateTimeOffset]::UtcNow -lt $deadline) {
        $requestParameters = @{
            timeout = 10
            limit = 100
        }
        if ($null -ne $nextOffset) {
            $requestParameters.offset = $nextOffset
        }
        $requestBody = $requestParameters | ConvertTo-Json -Compress
        $updates = Invoke-RestMethod `
            -Method Post `
            -Uri "$apiRoot/getUpdates" `
            -ContentType "application/json" `
            -Body $requestBody `
            -TimeoutSec 20
        if ($updates.ok -ne $true -or $null -eq $updates.result) {
            throw "Invalid Telegram update response."
        }

        $matches = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        $highestUpdateId = $null
        foreach ($update in $updates.result) {
            if ($null -eq $update.update_id) {
                throw "Invalid Telegram update identifier."
            }
            $updateId = [long]$update.update_id
            if ($updateId -lt 0 -or $updateId -eq [long]::MaxValue) {
                throw "Invalid Telegram update identifier."
            }
            if ($null -eq $highestUpdateId -or $updateId -gt $highestUpdateId) {
                $highestUpdateId = $updateId
            }

            $message = $update.message
            if (
                $null -ne $message -and
                $message.text -ceq $expectedText -and
                $message.chat.type -eq "private" -and
                $null -ne $message.from -and
                [string]$message.from.id -ceq [string]$message.chat.id
            ) {
                [void]$matches.Add("$($message.from.id):$($message.chat.id)")
            }
        }

        if ($matches.Count -gt 1) {
            [Console]::Error.WriteLine(
                "More than one private identity answered the one-time challenge. Create a fresh dedicated bot and try again."
            )
            exit 1
        }
        if ($matches.Count -eq 1) {
            $pair = @($matches)[0]
            $parts = $pair -split ':', 2
            Write-Output "ownerUserId=$($parts[0]) privateChatId=$($parts[1])"
            exit 0
        }

        if ($null -ne $highestUpdateId) {
            $candidateOffset = $highestUpdateId + 1
            if ($null -eq $nextOffset -or $candidateOffset -gt $nextOffset) {
                $nextOffset = $candidateOffset
            }
        }
    }

    [Console]::Error.WriteLine("The one-time Telegram identity challenge expired. Run the command again.")
    exit 1
}
catch {
    # Never surface Invoke-RestMethod's authenticated URL, token, or DPAPI path.
    [Console]::Error.WriteLine(
        "Telegram identity lookup failed. Check the stored token and network, stop the proxy, and ensure no webhook is configured."
    )
    exit 1
}
finally {
    $plainToken = $null
    $apiRoot = $null
}
