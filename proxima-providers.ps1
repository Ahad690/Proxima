<#
.SYNOPSIS
    Load or unload Proxima provider tabs to reclaim RAM.

.DESCRIPTION
    A provider tab is a full Chromium renderer. Auth survives in the persistent session
    partition, so unloading a provider frees its memory without logging out; the next
    message loads it again automatically.

.EXAMPLE
    .\proxima-providers.ps1 list

.EXAMPLE
    .\proxima-providers.ps1 lean chatgpt
    # Unload every loaded provider except chatgpt.

.EXAMPLE
    .\proxima-providers.ps1 unload claude qwen

.EXAMPLE
    .\proxima-providers.ps1 load chatgpt
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]] $Rest
)

$ErrorActionPreference = 'Stop'

$cli = Join-Path $PSScriptRoot 'cli\proxima-providers.cjs'
if (-not (Test-Path -LiteralPath $cli)) {
    Write-Error "Cannot find $cli"
    exit 1
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Error 'node is not on PATH. Install Node 20+ and try again.'
    exit 1
}

& $node.Source $cli @Rest
exit $LASTEXITCODE
