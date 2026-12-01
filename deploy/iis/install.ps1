<#
.SYNOPSIS
    Install or update Weft on IIS.

.DESCRIPTION
    Safe to re-run after every `git pull`. It:
      1. creates .venv and installs requirements.txt
      2. creates .env from .env.example if it doesn't exist yet
      3. renders deploy\iis\site\web.config from web.config.template
      4. creates/updates the IIS app pool (No Managed Code) and site
      5. grants the app pool identity read access to the project, and write access to instance\ and logs\
      6. restarts the app pool

    Run it from an elevated PowerShell on the server.

.PARAMETER PythonExe
    A Python 3.10+ installed FOR ALL USERS (e.g. C:\Program Files\Python312\python.exe).
    The per-user Microsoft Store Python can't be used by IIS.

.EXAMPLE
    .\deploy\iis\install.ps1 -PythonExe "C:\Program Files\Python312\python.exe" -Port 8085 -EnableWindowsAuth

.EXAMPLE
    .\deploy\iis\install.ps1 -SkipIis     # only set up .venv, .env and web.config
#>
[CmdletBinding()]
param(
    [string]$SiteName = "Weft",
    [string]$AppPoolName = "Weft",
    [int]$Port = 8085,
    [string]$HostName = "",
    [string]$PythonExe = "python",
    [switch]$EnableWindowsAuth,
    [switch]$SkipIis
)

$ErrorActionPreference = "Stop"

$AppRoot    = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$SiteDir    = Join-Path $PSScriptRoot "site"
$VenvDir    = Join-Path $AppRoot ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$EnvFile    = Join-Path $AppRoot ".env"

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }

if (-not $SkipIis) {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Run this script from an elevated (Administrator) PowerShell, or pass -SkipIis."
    }
}

# ── 1. Python environment ──────────────────────────────────────────
Write-Step "Python environment ($VenvDir)"
if (-not (Test-Path $VenvPython)) {
    $basePrefix = & $PythonExe -c "import sys; print(sys.base_prefix)"
    if ($LASTEXITCODE -ne 0) { throw "Could not run '$PythonExe'. Pass -PythonExe with the full path to python.exe." }
    if ($basePrefix -match "WindowsApps|\\Users\\") {
        Write-Warning "Python at '$basePrefix' is installed per-user; the IIS app pool may not be able to run it. Prefer a Python installed for all users."
    }
    & $PythonExe -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "Could not create the virtual environment." }
}
& $VenvPython -m pip install --quiet --upgrade pip
& $VenvPython -m pip install --quiet -r (Join-Path $AppRoot "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "pip install failed." }

# ── 2. Configuration ───────────────────────────────────────────────
Write-Step "Configuration (.env)"
if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $AppRoot ".env.example") $EnvFile
    Write-Warning "Created $EnvFile from .env.example. Fill in the database settings, then re-run this script."
} else {
    Write-Host "Using existing $EnvFile"
}
foreach ($dir in "instance", "logs") {
    New-Item -ItemType Directory -Force -Path (Join-Path $AppRoot $dir) | Out-Null
}

# ── 3. web.config ──────────────────────────────────────────────────
Write-Step "web.config ($SiteDir)"
$maxUploadMb = 50
$match = Select-String -Path $EnvFile -Pattern '^\s*MAX_UPLOAD_MB\s*=\s*(\d+)' | Select-Object -First 1
if ($match) { $maxUploadMb = [int]$match.Matches[0].Groups[1].Value }

New-Item -ItemType Directory -Force -Path $SiteDir | Out-Null
$template = Get-Content -Raw -Path (Join-Path $PSScriptRoot "web.config.template")
$webConfig = $template.Replace("__PYTHON__", $VenvPython).Replace("__APP_ROOT__", $AppRoot).Replace("__MAX_BYTES__", [string](($maxUploadMb + 1) * 1MB))
Set-Content -Path (Join-Path $SiteDir "web.config") -Value $webConfig -Encoding UTF8
Write-Host "Upload limit: $maxUploadMb MB"

if ($SkipIis) {
    Write-Step "Done (IIS skipped)"
    Write-Host "Check the database connection:  & '$VenvPython' '$AppRoot\serve.py' --check"
    return
}

# ── 4. IIS app pool and site ───────────────────────────────────────
Write-Step "IIS site '$SiteName' (app pool '$AppPoolName', port $Port)"
Import-Module WebAdministration

if (-not (Get-WebGlobalModule -Name "httpPlatformHandler" -ErrorAction SilentlyContinue)) {
    throw "HttpPlatformHandler is not installed. Get it from https://www.iis.net/downloads/microsoft/httpplatformhandler and re-run."
}

$poolPath = "IIS:\AppPools\$AppPoolName"
if (-not (Test-Path $poolPath)) { New-WebAppPool -Name $AppPoolName | Out-Null }
Set-ItemProperty $poolPath -Name managedRuntimeVersion -Value ""          # No Managed Code
Set-ItemProperty $poolPath -Name startMode -Value "AlwaysRunning"
Set-ItemProperty $poolPath -Name processModel.idleTimeout -Value "00:00:00" # don't stop mid-import

$sitePath = "IIS:\Sites\$SiteName"
if (-not (Test-Path $sitePath)) {
    New-Website -Name $SiteName -PhysicalPath $SiteDir -ApplicationPool $AppPoolName -Port $Port -HostHeader $HostName | Out-Null
} else {
    Set-ItemProperty $sitePath -Name physicalPath -Value $SiteDir
    Set-ItemProperty $sitePath -Name applicationPool -Value $AppPoolName
}

if ($EnableWindowsAuth) {
    Write-Host "Enabling Windows Authentication (anonymous access off)"
    $auth = "system.webServer/security/authentication"
    Set-WebConfigurationProperty -PSPath "IIS:\" -Location $SiteName -Filter "$auth/anonymousAuthentication" -Name enabled -Value $false
    Set-WebConfigurationProperty -PSPath "IIS:\" -Location $SiteName -Filter "$auth/windowsAuthentication" -Name enabled -Value $true
}

# ── 5. Permissions ─────────────────────────────────────────────────
Write-Step "Folder permissions for 'IIS AppPool\$AppPoolName'"
$identity = "IIS AppPool\$AppPoolName"
icacls $AppRoot /grant "${identity}:(OI)(CI)RX" /Q | Out-Null
foreach ($dir in "instance", "logs") {
    icacls (Join-Path $AppRoot $dir) /grant "${identity}:(OI)(CI)M" /Q | Out-Null
}

# ── 6. Restart ─────────────────────────────────────────────────────
Write-Step "Restarting"
if ((Get-WebAppPoolState -Name $AppPoolName).Value -eq "Started") { Restart-WebAppPool -Name $AppPoolName } else { Start-WebAppPool -Name $AppPoolName }
if ((Get-WebsiteState -Name $SiteName).Value -ne "Started") { Start-Website -Name $SiteName }

$url = if ($HostName) { "http://${HostName}:$Port/" } else { "http://localhost:$Port/" }
Write-Step "Done"
Write-Host "Weft:          $url"
Write-Host "Health check:  ${url}healthz"
Write-Host "DB check:      & '$VenvPython' '$AppRoot\serve.py' --check"
