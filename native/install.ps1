# Register the Study Stash Native Messaging host for Brave and Chrome.
# Per-user registration only; no administrator rights are required.
#
# Run from the repository root:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\native\install.ps1 -ExtensionId <id>
#
# Get the ID from brave://extensions (or chrome://extensions) with Developer
# mode enabled. The ID must match the unpacked extension that is currently loaded.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-p]{32}$')]
    [string]$ExtensionId,

    [ValidatePattern('^[a-zA-Z0-9._-]+$')]
    [string]$HostName = "com.udemy_bridge.host"
)

$ErrorActionPreference = "Stop"
$here = [System.IO.Path]::GetFullPath($PSScriptRoot)
$hostScript = Join-Path $here "ud_host.py"
if (-not (Test-Path -LiteralPath $hostScript -PathType Leaf)) {
    throw "Native host script not found: $hostScript"
}

# Resolve a real Python command. Prefer python.exe; fall back to the Python
# launcher and explicitly select Python 3.
$pythonCommand = Get-Command python.exe -ErrorAction SilentlyContinue
$pythonArgs = ""
if (-not $pythonCommand) {
    $pythonCommand = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($pythonCommand) { $pythonArgs = "-3 " }
}
if (-not $pythonCommand) {
    throw "Python 3 was not found. Install Python 3 and ensure python.exe or py.exe is on PATH."
}
$python = $pythonCommand.Source
Write-Host "Python     : $python $pythonArgs"

# A batch launcher keeps the interpreter path independent of the repo location.
# It must not write banners or diagnostics to stdout: stdout is the native
# messaging protocol and contains only length-prefixed JSON messages.
$launcher = Join-Path $here "ud_host.bat"
$launcherLines = @(
    "@echo off"
    ('"' + $python + '" ' + $pythonArgs + '"%~dp0ud_host.py" %*')
)
[System.IO.File]::WriteAllText(
    $launcher,
    ($launcherLines -join "`r`n") + "`r`n",
    [System.Text.Encoding]::ASCII
)

# Write a UTF-8 JSON manifest without a BOM (Chromium rejects BOM-prefixed JSON).
$manifestPath = Join-Path $here "$HostName.json"
$manifest = [ordered]@{
    name            = $HostName
    description     = "Study Stash local file helper"
    path            = $launcher
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$json = $manifest | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText(
    $manifestPath,
    $json,
    [System.Text.UTF8Encoding]::new($false)
)

# IMPORTANT: Set-Item writes the registry key's unnamed/default value.
# New-ItemProperty -Name "(default)" creates a separate named value that
# Chromium does not use, resulting in "Specified native messaging host not found".
$targets = @(
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
)
$registered = @()
foreach ($key in $targets) {
    New-Item -Path $key -Force | Out-Null
    Set-Item -Path $key -Value $manifestPath
    $actual = (Get-Item -LiteralPath $key).GetValue("")
    if ($actual -ne $manifestPath) {
        throw "Registry verification failed for $key. Expected '$manifestPath', got '$actual'."
    }
    $registered += $key
    Write-Host "Registered : $key" -ForegroundColor Green
}

# Verify that the manifest is valid JSON and has the expected host/origin/path.
$check = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($check.name -ne $HostName -or $check.type -ne "stdio" -or
    $check.path -ne $launcher -or
    $check.allowed_origins -notcontains "chrome-extension://$ExtensionId/") {
    throw "Generated native host manifest did not pass verification."
}

Write-Host ""
Write-Host "Native Messaging registration completed and verified." -ForegroundColor Green
Write-Host "Manifest   : $manifestPath"
Write-Host "Launcher   : $launcher"
Write-Host "Extension  : $ExtensionId"
Write-Host "Restart Brave/Chrome completely, then open Study Stash Settings and click Test helper."
Write-Host "If the extension ID changes, rerun this installer with the new ID."
