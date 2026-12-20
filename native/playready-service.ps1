[CmdletBinding()]
param(
    [ValidateSet("Install", "Status", "Stop", "Start")]
    [string]$Action = "Install",
    [string]$DevicePath,
    [string[]]$LicenseHost = @(),
    [ValidateRange(1024, 65535)]
    [int]$Port = 7723
)

$ErrorActionPreference = "Stop"
$root = Join-Path $env:LOCALAPPDATA "StudyStash\PlayReady"
$devicesDir = Join-Path $root "devices"
$venvDir = Join-Path $root ".venv"
$configPath = Join-Path $root "serve.yml"
$clientConfigPath = Join-Path $root "client.json"
$pidPath = Join-Path $root "pyplayready.pid"
$stdoutPath = Join-Path $root "pyplayready.stdout.log"
$stderrPath = Join-Path $root "pyplayready.stderr.log"
$baseUrl = "http://127.0.0.1:$Port/"

function Test-Service {
    try {
        $response = Invoke-RestMethod -Uri $baseUrl -Method Get -TimeoutSec 2
        return ($null -ne $response -and $response.message -eq "OK")
    } catch {
        return $false
    }
}

function Stop-ServiceProcess {
    if (Test-Path -LiteralPath $pidPath) {
        $record = Get-Content -LiteralPath $pidPath -Raw | ConvertFrom-Json
        $savedPid = [int]$record.pid
        $expectedStart = [long]$record.startTimeUtcTicks
        if ($savedPid -gt 0) {
            $process = Get-Process -Id $savedPid -ErrorAction SilentlyContinue
            if ($process -and $process.StartTime.ToUniversalTime().Ticks -eq $expectedStart) {
                Stop-Process -Id $savedPid -Force
                Start-Sleep -Milliseconds 300
            }
        }
        Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    }
}

if ($Action -eq "Status") {
    if (Test-Service) {
        Write-Host "pyplayready is responding at $baseUrl" -ForegroundColor Green
        exit 0
    }
    Write-Host "pyplayready is not responding at $baseUrl" -ForegroundColor Yellow
    exit 1
}

if ($Action -eq "Stop") {
    Stop-ServiceProcess
    Write-Host "Stopped the pyplayready process started by this setup script (if it was still running)."
    exit 0
}

if ($Action -eq "Start") {
    if (Test-Service) {
        Write-Host "pyplayready is already running at $baseUrl" -ForegroundColor Green
        exit 0
    }
    if (-not (Test-Path -LiteralPath $clientConfigPath)) {
        throw "PlayReady has not been installed yet. Select your PRD and click Install / Start in Study Stash."
    }
    $existingConfig = Get-Content -LiteralPath $clientConfigPath -Raw | ConvertFrom-Json
    if ([string]::IsNullOrWhiteSpace($DevicePath)) { $DevicePath = [string]$existingConfig.device_path }
    if ($LicenseHost.Count -eq 0 -and $existingConfig.license_hosts) { $LicenseHost = @($existingConfig.license_hosts) }
    $existingPython = Join-Path $venvDir "Scripts\python.exe"
    if (-not (Test-Path -LiteralPath $existingPython)) {
        throw "The pyplayready environment is missing. Click Install / Start in Study Stash to repair it."
    }
    & $existingPython -c "import pyplayready"
    if ($LASTEXITCODE -ne 0) {
        throw "pyplayready is missing from its virtual environment. Click Install / Start in Study Stash to repair it."
    }
}

if ([string]::IsNullOrWhiteSpace($DevicePath)) {
    throw "DevicePath is required. Select your own pyplayready PRD v3 file in Study Stash."
}

$source = (Resolve-Path -LiteralPath $DevicePath).Path
if ([IO.Path]::GetExtension($source) -ne ".prd") {
    throw "The device file must have a .prd extension."
}

$header = [IO.File]::ReadAllBytes($source)
if ($header.Length -lt 4 -or $header[0] -ne 0x50 -or $header[1] -ne 0x52 -or
    $header[2] -ne 0x44 -or $header[3] -ne 0x03) {
    throw "The selected file does not have the pyplayready PRD v3 signature."
}

if (Test-Service) {
    # Stop only a process whose PID and start-time match our own record.
    Stop-ServiceProcess
    Start-Sleep -Milliseconds 300
    if (Test-Service) {
        throw "A service is already responding on port $Port but is not owned by this installer. It was left untouched."
    }
}

New-Item -ItemType Directory -Force -Path $devicesDir | Out-Null
if (-not (Test-Path -LiteralPath (Join-Path $venvDir "Scripts\python.exe"))) {
    $python = Get-Command python.exe -ErrorAction SilentlyContinue
    if (-not $python) { $python = Get-Command py.exe -ErrorAction SilentlyContinue }

    if (-not $python) {
        $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
        if (-not $winget) {
            throw "Python 3 is missing and winget is unavailable. Install Python 3.12 once, then click Install / Start again."
        }
        Write-Host "Python 3 not found. Installing Python 3.12 for the current Windows user with winget..."
        & $winget.Source install --id Python.Python.3.12 --exact --scope user --silent --accept-package-agreements --accept-source-agreements
        if ($LASTEXITCODE -ne 0) { throw "Automatic Python installation failed. Install Python 3.12 and retry." }
        $candidate = Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"
        if (Test-Path -LiteralPath $candidate) {
            $python = [pscustomobject]@{ Source = $candidate; Name = "python.exe" }
        } else {
            $python = Get-Command python.exe -ErrorAction SilentlyContinue
            if (-not $python) { $python = Get-Command py.exe -ErrorAction SilentlyContinue }
        }
    }
    if (-not $python) { throw "Python installation completed but python.exe could not be located. Restart Windows or add Python to PATH, then retry." }

    if ($python.Name -eq "py.exe") {
        & $python.Source -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)"
        if ($LASTEXITCODE -ne 0) { throw "Python 3.8 or newer is required." }
        & $python.Source -3 -m venv $venvDir
    } else {
        & $python.Source -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)"
        if ($LASTEXITCODE -ne 0) { throw "Python 3.8 or newer is required." }
        & $python.Source -m venv $venvDir
    }
    if ($LASTEXITCODE -ne 0) { throw "Could not create the pyplayready virtual environment." }
}

$venvPython = Join-Path $venvDir "Scripts\python.exe"
$cli = Join-Path $venvDir "Scripts\pyplayready.exe"

if ($Action -eq "Install") {
    & $venvPython -m pip install --upgrade pip
    if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed." }

    # Install upstream pyplayready as a dependency; do not vendor or modify its code.
    & $venvPython -m pip install pyplayready aiohttp
    if ($LASTEXITCODE -ne 0) { throw "Installing pyplayready and its HTTP-server dependency failed." }
}

$deviceName = [IO.Path]::GetFileNameWithoutExtension($source)
if ($deviceName -notmatch '^[A-Za-z0-9_.-]{1,100}$') {
    throw "The device filename must contain only letters, digits, dots, underscores, or hyphens."
}

$deviceTarget = Join-Path $devicesDir ([IO.Path]::GetFileName($source))
Copy-Item -LiteralPath $source -Destination $deviceTarget -Force

# Generate a per-install secret. It is written only to this user's local config;
# it is never embedded in extension source or printed to the console.
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$secretBytes = New-Object byte[] 36
$rng.GetBytes($secretBytes)
$rng.Dispose()
$secret = [Convert]::ToBase64String($secretBytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")

$yamlDevicePath = $deviceTarget.Replace("\", "\\").Replace("'", "''")
$config = @"
devices:
  - '$yamlDevicePath'
users:
  '$secret':
    username: study-stash-local
    devices:
      - '$deviceName'
"@
[IO.File]::WriteAllText($configPath, $config, [Text.UTF8Encoding]::new($false))
$licenseHosts = @($LicenseHost | ForEach-Object { $_.Trim().ToLowerInvariant().TrimEnd('.') } | Where-Object { $_ })
# License-host allowlisting is optional during installation. Until configured,
# the one-shot license helper fails closed and refuses every license URL.
foreach ($hostName in $licenseHosts) {
    if ($hostName.Length -gt 253 -or $hostName -notmatch '^[a-z0-9.-]+$' -or $hostName.Contains('..')) {
        throw "Invalid license host allowlist entry: $hostName"
    }
    foreach ($label in $hostName.Split('.')) {
        if ($label.Length -lt 1 -or $label.Length -gt 63 -or $label.StartsWith('-') -or $label.EndsWith('-')) {
            throw "Invalid license host label in: $hostName"
        }
    }
}
$clientConfig = [ordered]@{
    device = $deviceName
    secret = $secret
    device_path = $deviceTarget
    license_hosts = $licenseHosts
} | ConvertTo-Json -Compress
[IO.File]::WriteAllText($clientConfigPath, $clientConfig, [Text.UTF8Encoding]::new($false))

# Restrict the secret-bearing files and device copy to this Windows account.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
foreach ($privatePath in @($configPath, $clientConfigPath, $deviceTarget)) {
    & icacls.exe $privatePath /inheritance:r /grant:r "${identity}:(F)" "SYSTEM:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not secure permissions on $privatePath" }
}

if (-not (Test-Path -LiteralPath $cli)) {
    throw "pyplayready CLI was not installed at the expected path: $cli"
}

$arguments = 'serve "' + $configPath + '" -h 127.0.0.1 -p ' + $Port
$startParams = @{
    FilePath = $cli
    ArgumentList = $arguments
    WorkingDirectory = $root
    RedirectStandardOutput = $stdoutPath
    RedirectStandardError = $stderrPath
    WindowStyle = "Hidden"
    PassThru = $true
}
$process = Start-Process @startParams
$pidRecord = [ordered]@{
    pid = $process.Id
    startTimeUtcTicks = $process.StartTime.ToUniversalTime().Ticks
}
[IO.File]::WriteAllText($pidPath, ($pidRecord | ConvertTo-Json), [Text.UTF8Encoding]::new($false))

$ready = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    Start-Sleep -Milliseconds 500
    if ($process.HasExited) { break }
    if (Test-Service) {
        $ready = $true
        break
    }
}

if (-not $ready) {
    if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    $details = ""
    if (Test-Path -LiteralPath $stderrPath) {
        $details = Get-Content -LiteralPath $stderrPath -Tail 20 | Out-String
    }
    throw "pyplayready did not become healthy at $baseUrl. Check $stderrPath. $details"
}

Write-Host "pyplayready is running at $baseUrl" -ForegroundColor Green
Write-Host "Device name: $deviceName"
Write-Host "Device copy: $deviceTarget"
Write-Host "Configuration: $configPath"
Write-Host "Logs: $stdoutPath and $stderrPath"
Write-Host "The generated API secret is stored in serve.yml and was not printed."
Write-Host "This setup binds only to 127.0.0.1. Do not expose this service to your LAN or the Internet."
 -or $hostName.Contains('..')) {
        throw "Invalid license host allowlist entry: $hostName"
    }
}
$clientConfig = [ordered]@{
    device = $deviceName
    secret = $secret
    device_path = $deviceTarget
    license_hosts = $licenseHosts
} | ConvertTo-Json -Compress
[IO.File]::WriteAllText($clientConfigPath, $clientConfig, [Text.UTF8Encoding]::new($false))

# Restrict the secret-bearing files and device copy to this Windows account.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
foreach ($privatePath in @($configPath, $clientConfigPath, $deviceTarget)) {
    & icacls.exe $privatePath /inheritance:r /grant:r "${identity}:(F)" "SYSTEM:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not secure permissions on $privatePath" }
}

if (-not (Test-Path -LiteralPath $cli)) {
    throw "pyplayready CLI was not installed at the expected path: $cli"
}

$arguments = 'serve "' + $configPath + '" -h 127.0.0.1 -p ' + $Port
$startParams = @{
    FilePath = $cli
    ArgumentList = $arguments
    WorkingDirectory = $root
    RedirectStandardOutput = $stdoutPath
    RedirectStandardError = $stderrPath
    WindowStyle = "Hidden"
    PassThru = $true
}
$process = Start-Process @startParams
$pidRecord = [ordered]@{
    pid = $process.Id
    startTimeUtcTicks = $process.StartTime.ToUniversalTime().Ticks
}
[IO.File]::WriteAllText($pidPath, ($pidRecord | ConvertTo-Json), [Text.UTF8Encoding]::new($false))

$ready = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    Start-Sleep -Milliseconds 500
    if ($process.HasExited) { break }
    if (Test-Service) {
        $ready = $true
        break
    }
}

if (-not $ready) {
    if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    $details = ""
    if (Test-Path -LiteralPath $stderrPath) {
        $details = Get-Content -LiteralPath $stderrPath -Tail 20 | Out-String
    }
    throw "pyplayready did not become healthy at $baseUrl. Check $stderrPath. $details"
}

Write-Host "pyplayready is running at $baseUrl" -ForegroundColor Green
Write-Host "Device name: $deviceName"
Write-Host "Device copy: $deviceTarget"
Write-Host "Configuration: $configPath"
Write-Host "Logs: $stdoutPath and $stderrPath"
Write-Host "The generated API secret is stored in serve.yml and was not printed."
Write-Host "This setup binds only to 127.0.0.1. Do not expose this service to your LAN or the Internet."
