<#
.SYNOPSIS
    Install or update DataForge on IIS.

.DESCRIPTION
    Safe to re-run after every `git pull`. It:
      1. creates .venv and installs requirements.txt
      2. creates .env from .env.example if it doesn't exist yet
      3. renders deploy\iis\site\web.config from web.config.template
      4. creates/updates the app pool (No Managed Code) and either
           - an application under an existing site (default: http://localhost/dataforge), or
           - a dedicated site on its own port (-AppPath "/" -Port 8085)
      5. grants the app pool identity read access to the project, write access to instance\ and logs\,
         and modify access to .env (which only administrators, SYSTEM and the app pool can read)
      6. restarts the app pool and checks /healthz

    Run it from an elevated PowerShell.

.PARAMETER PythonExe
    A Python 3.10+ installed FOR ALL USERS (e.g. C:\Program Files\Python312\python.exe).
    The per-user Microsoft Store Python can't be used by IIS.

.EXAMPLE
    .\deploy\iis\install.ps1 -PythonExe "C:\Program Files\Python312\python.exe"
    # -> http://localhost/dataforge

.EXAMPLE
    .\deploy\iis\install.ps1 -PythonExe "C:\Program Files\Python312\python.exe" -AppPath "/" -SiteName DataForge -Port 8085

.EXAMPLE
    .\deploy\iis\install.ps1 -SkipIis     # only set up .venv, .env and web.config
#>
[CmdletBinding()]
param(
    [string]$SiteName = "Default Web Site",
    [string]$AppPath = "/dataforge",
    [int]$Port = 0,
    [string]$AppPoolName = "DataForge",
    [string]$PythonExe = "python",
    [switch]$EnableWindowsAuth,
    [switch]$SkipIis,
    [string]$LogFile = ""
)

$ErrorActionPreference = "Stop"
if ($LogFile) { Start-Transcript -Path $LogFile -Force | Out-Null }

try {
    $AppRoot    = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
    $SiteDir    = Join-Path $PSScriptRoot "site"
    $VenvDir    = Join-Path $AppRoot ".venv"
    $VenvPython = Join-Path $VenvDir "Scripts\python.exe"
    $EnvFile    = Join-Path $AppRoot ".env"
    $AppPath    = "/" + $AppPath.Trim("/")
    $IsSubApp   = $AppPath -ne "/"
    $UrlPrefix  = if ($IsSubApp) { $AppPath } else { "" }

    function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }

    if (-not $SkipIis) {
        $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
        if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw "Run this script from an elevated (Administrator) PowerShell, or pass -SkipIis."
        }
        if (-not $IsSubApp -and $Port -le 0) { throw "A dedicated site (-AppPath '/') needs -Port." }
    }

    # ── 1. Python environment ──────────────────────────────────────
    Write-Step "Python environment ($VenvDir)"
    if (-not (Test-Path $VenvPython)) {
        $basePrefix = & $PythonExe -c "import sys; print(sys.base_prefix)"
        if ($LASTEXITCODE -ne 0) { throw "Could not run '$PythonExe'. Pass -PythonExe with the full path to python.exe." }
        if ($basePrefix -match "WindowsApps|\\Users\\") {
            Write-Warning "Python at '$basePrefix' is installed per-user; IIS may not be able to run it. Prefer a Python installed for all users."
        }
        & $PythonExe -m venv $VenvDir
        if ($LASTEXITCODE -ne 0) { throw "Could not create the virtual environment." }
    }
    & $VenvPython -m pip install --quiet --disable-pip-version-check --upgrade pip
    & $VenvPython -m pip install --quiet --disable-pip-version-check -r (Join-Path $AppRoot "requirements.txt")
    if ($LASTEXITCODE -ne 0) { throw "pip install failed." }

    # ── 2. Configuration ───────────────────────────────────────────
    Write-Step "Configuration (.env)"
    if (-not (Test-Path $EnvFile)) {
        Copy-Item (Join-Path $AppRoot ".env.example") $EnvFile
        Write-Warning "Created $EnvFile from .env.example. Fill in the database settings, then re-run this script."
    } else {
        Write-Host "Using existing $EnvFile"
    }
    foreach ($dir in "instance", "logs") { New-Item -ItemType Directory -Force -Path (Join-Path $AppRoot $dir) | Out-Null }

    # ── 3. web.config ──────────────────────────────────────────────
    Write-Step "web.config ($SiteDir)"
    $maxUploadMb = 50
    $match = Select-String -Path $EnvFile -Pattern '^\s*MAX_UPLOAD_MB\s*=\s*(\d+)' | Select-Object -First 1
    if ($match) { $maxUploadMb = [int]$match.Matches[0].Groups[1].Value }

    New-Item -ItemType Directory -Force -Path $SiteDir | Out-Null
    $template = Get-Content -Raw -Path (Join-Path $PSScriptRoot "web.config.template")
    $webConfig = $template.Replace("__PYTHON__", $VenvPython).Replace("__APP_ROOT__", $AppRoot).
        Replace("__MAX_BYTES__", [string](($maxUploadMb + 1) * 1MB)).Replace("__URL_PREFIX__", $UrlPrefix)
    Set-Content -Path (Join-Path $SiteDir "web.config") -Value $webConfig -Encoding UTF8
    Write-Host "Upload limit: $maxUploadMb MB, URL prefix: $(if ($UrlPrefix) { $UrlPrefix } else { '(none)' })"

    if ($SkipIis) {
        Write-Step "Done (IIS skipped)"
        Write-Host "Check the database connection:  & '$VenvPython' '$AppRoot\serve.py' --check"
        return
    }

    # ── 4. IIS ─────────────────────────────────────────────────────
    Import-Module WebAdministration
    if (-not (Get-WebGlobalModule -Name "httpPlatformHandler" -ErrorAction SilentlyContinue)) {
        throw "HttpPlatformHandler is not installed. Get it from https://www.iis.net/downloads/microsoft/httpplatformhandler and re-run."
    }

    Write-Step "App pool '$AppPoolName'"
    $poolPath = "IIS:\AppPools\$AppPoolName"
    if (-not (Test-Path $poolPath)) { New-WebAppPool -Name $AppPoolName | Out-Null }
    Set-ItemProperty $poolPath -Name managedRuntimeVersion -Value ""           # No Managed Code
    Set-ItemProperty $poolPath -Name startMode -Value "AlwaysRunning"
    Set-ItemProperty $poolPath -Name processModel.idleTimeout -Value "00:00:00" # don't stop mid-import

    if ($IsSubApp) {
        $appName = $AppPath.TrimStart("/")
        Write-Step "Application '$SiteName$AppPath'"
        if (-not (Test-Path "IIS:\Sites\$SiteName")) { throw "IIS site '$SiteName' doesn't exist." }
        if (Get-WebApplication -Site $SiteName -Name $appName) {
            Set-ItemProperty "IIS:\Sites\$SiteName\$appName" -Name physicalPath -Value $SiteDir
            Set-ItemProperty "IIS:\Sites\$SiteName\$appName" -Name applicationPool -Value $AppPoolName
        } else {
            New-WebApplication -Site $SiteName -Name $appName -PhysicalPath $SiteDir -ApplicationPool $AppPoolName | Out-Null
        }
        $location = "$SiteName/$appName"
    } else {
        Write-Step "Site '$SiteName' on port $Port"
        if (-not (Test-Path "IIS:\Sites\$SiteName")) {
            New-Website -Name $SiteName -PhysicalPath $SiteDir -ApplicationPool $AppPoolName -Port $Port | Out-Null
        } else {
            Set-ItemProperty "IIS:\Sites\$SiteName" -Name physicalPath -Value $SiteDir
            Set-ItemProperty "IIS:\Sites\$SiteName" -Name applicationPool -Value $AppPoolName
        }
        $location = $SiteName
    }

    if ($EnableWindowsAuth) {
        Write-Host "Enabling Windows Authentication for '$location' (anonymous access off)"
        $auth = "system.webServer/security/authentication"
        Set-WebConfigurationProperty -PSPath "IIS:\" -Location $location -Filter "$auth/anonymousAuthentication" -Name enabled -Value $false
        Set-WebConfigurationProperty -PSPath "IIS:\" -Location $location -Filter "$auth/windowsAuthentication" -Name enabled -Value $true
    }

    # ── 5. Permissions ─────────────────────────────────────────────
    Write-Step "Folder permissions for 'IIS AppPool\$AppPoolName'"
    $identity = "IIS AppPool\$AppPoolName"
    icacls $AppRoot /grant "${identity}:(OI)(CI)RX" /Q | Out-Null
    foreach ($dir in "instance", "logs") { icacls (Join-Path $AppRoot $dir) /grant "${identity}:(OI)(CI)M" /Q | Out-Null }
    # .env holds the database password: only administrators, SYSTEM, the person running this script and the
    # app pool may read it. The installer keeps access because, under UAC, a non-elevated editor can't use the
    # Administrators grant. The app pool may modify it so the Settings page can save (SETTINGS_EDITABLE=false turns that off).
    $installer = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    icacls $EnvFile /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" "${installer}:M" "${identity}:M" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not restrict access to $EnvFile (icacls exit code $LASTEXITCODE)." }

    # ── 6. Restart and check ───────────────────────────────────────
    Write-Step "Restarting"
    if ((Get-WebAppPoolState -Name $AppPoolName).Value -eq "Started") { Restart-WebAppPool -Name $AppPoolName } else { Start-WebAppPool -Name $AppPoolName }
    if ((Get-WebsiteState -Name $SiteName).Value -ne "Started") { Start-Website -Name $SiteName }

    $base = if ($IsSubApp) { "http://localhost$AppPath/" } else { "http://localhost:$Port/" }
    $healthy = $false
    foreach ($attempt in 1..20) {
        try {
            $r = Invoke-WebRequest -UseBasicParsing -Uri "${base}healthz" -TimeoutSec 15 -UseDefaultCredentials
            if ($r.StatusCode -eq 200) { $healthy = $true; break }
        } catch { Start-Sleep -Seconds 2 }
    }

    Write-Step "Done"
    Write-Host "DataForge:     $base"
    Write-Host "Health check:  ${base}healthz  ->  $(if ($healthy) { 'OK' } else { 'not responding yet - see logs\iis-stdout*.log' })"
    Write-Host "DB check:      & '$VenvPython' '$AppRoot\serve.py' --check"
}
finally {
    if ($LogFile) { Stop-Transcript | Out-Null }
}
