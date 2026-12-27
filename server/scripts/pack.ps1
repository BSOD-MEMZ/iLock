#requires -Version 5.1
<#
.SYNOPSIS
  Builds iLockServerSetup.exe and iLockServer-<version>.zip: portable Python
  runtime + versioned server release + iLockServerLauncher (auto-start service).

.DESCRIPTION
  Requires Inno Setup 6 for the installer and the same MinGW toolchain as the
  student agent for iLockServerLauncher.exe. The server is staged from the
  current .venv, so run `server/start.bat` (or install requirements) first.
  The versioned ZIP is the artifact referenced by the OTA manifest.
#>
param(
  [switch]$SkipServiceBuild,
  [switch]$SkipRuntimeSmokeTest
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Find-Tool {
  param([string[]]$Names)
  foreach ($name in $Names) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
  }
  return $null
}

function Copy-DirectoryFiltered {
  param([string]$Source, [string]$Destination, [string[]]$ExcludeDirs = @())
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  $copyArgs = @($Source, $Destination, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
  if ($ExcludeDirs.Count) { $copyArgs += '/XD'; $copyArgs += $ExcludeDirs }
  & robocopy @copyArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE): $Source -> $Destination" }
  $global:LASTEXITCODE = 0
}

function Remove-Pycache {
  param([string]$Path)
  if (-not (Test-Path $Path)) { return }
  Get-ChildItem -LiteralPath $Path -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

function Find-SignTool {
  if ($env:ILOCK_SIGNTOOL -and (Test-Path $env:ILOCK_SIGNTOOL)) { return $env:ILOCK_SIGNTOOL }
  $found = Find-Tool @('signtool.exe')
  if ($found) { return $found }
  foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
    if (-not $base) { continue }
    $kits = Join-Path $base 'Windows Kits\10\bin'
    if (-not (Test-Path $kits)) { continue }
    $versions = Get-ChildItem $kits -Directory | Sort-Object Name -Descending
    foreach ($version in $versions) {
      foreach ($arch in @('x64', 'x86')) {
        $candidate = Join-Path $version.FullName "$arch\signtool.exe"
        if (Test-Path $candidate) { return $candidate }
      }
    }
  }
  return $null
}

function Sign-Artifact {
  param([string]$File)
  $thumbprint = ([string]$env:ILOCK_SIGN_THUMBPRINT).Trim()
  if (-not $thumbprint) { return }
  $tool = Find-SignTool
  if (-not $tool) { throw 'signtool.exe not found; install the Windows SDK or set ILOCK_SIGNTOOL' }
  $timestamp = if ($env:ILOCK_SIGN_TIMESTAMP_URL) { $env:ILOCK_SIGN_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
  Write-Host "Signing $(Split-Path -Leaf $File)"
  & $tool sign /sha1 $thumbprint /fd SHA256 /tr $timestamp /td SHA256 $File
  if ($LASTEXITCODE -ne 0) { throw "Signing failed: $File" }
}

$initPy = Join-Path $root 'ilock_server\__init__.py'
$versionMatch = [regex]::Match((Get-Content -LiteralPath $initPy -Raw -Encoding UTF8), '__version__\s*=\s*"([^"]+)"')
if (-not $versionMatch.Success) { throw 'Could not read ilock_server.__version__' }
$version = $versionMatch.Groups[1].Value

$serviceDir = Join-Path $root 'service'
$serviceExe = Join-Path $serviceDir 'bin\iLockServerLauncher.exe'
if (-not $SkipServiceBuild) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $serviceDir 'build.ps1')
  if ($LASTEXITCODE -ne 0) { throw 'iLockServerLauncher build failed' }
}
if (-not (Test-Path $serviceExe)) { throw "Missing launcher binary: $serviceExe" }

$venvPython = Join-Path $root '.venv\Scripts\python.exe'
if (-not (Test-Path $venvPython)) {
  throw 'server/.venv is missing; run server/start.bat (or install requirements) first'
}
$basePython = (& $venvPython -c 'import sys; print(sys.base_prefix)').Trim()
if (-not (Test-Path (Join-Path $basePython 'python.exe'))) { throw "Base Python not found: $basePython" }

$dist = Join-Path $root 'dist'
$payload = Join-Path $dist 'iLockServer'
$releaseDir = Join-Path $payload "releases\$version"
$appDir = Join-Path $releaseDir 'app'
$runtimeDir = Join-Path $payload 'runtime'
if (Test-Path $payload) { Remove-Item -LiteralPath $payload -Recurse -Force }
New-Item -ItemType Directory -Force -Path $appDir, $runtimeDir, (Join-Path $payload 'data\downloads') | Out-Null

Write-Host "Staging iLock server $version into $payload"

# Server source and admin panel.
Copy-DirectoryFiltered (Join-Path $root 'ilock_server') (Join-Path $appDir 'ilock_server') @('__pycache__')
Copy-DirectoryFiltered (Join-Path $root 'web') (Join-Path $appDir 'web') @('__pycache__')
if (Test-Path (Join-Path $root 'run.py')) { Copy-Item -LiteralPath (Join-Path $root 'run.py') -Destination $appDir }
$utf8 = New-Object System.Text.UTF8Encoding($false)
$releaseMeta = (@{ version = $version; kind = 'server' } | ConvertTo-Json)
[System.IO.File]::WriteAllText((Join-Path $appDir 'release.json'), $releaseMeta, $utf8)

# Stable launcher (Windows service) and installer icon.
Copy-Item -LiteralPath $serviceExe -Destination (Join-Path $payload 'iLockServerLauncher.exe')
$icon = Join-Path $root '..\client\src\renderer\icon.ico'
if (Test-Path $icon) { Copy-Item -LiteralPath $icon -Destination (Join-Path $payload 'iLock.ico') }

# Seed the student installer downloads; server/data itself is never staged.
$downloads = Join-Path $root 'static\downloads'
foreach ($name in @('iLockSetup.exe', 'iLockClient-win32-x64.zip', 'client-version.txt')) {
  $source = Join-Path $downloads $name
  if (Test-Path $source) {
    Copy-Item -LiteralPath $source -Destination (Join-Path $payload "data\downloads\$name")
  }
}

# Portable Python runtime: interpreter, DLLs, stdlib from the base install and
# the server's site-packages from the venv. No system Python is required.
Write-Host "Staging Python runtime from $basePython"
foreach ($pattern in @('python.exe', 'python*.dll', 'vcruntime*.dll')) {
  Get-ChildItem -LiteralPath $basePython -Filter $pattern -File -ErrorAction SilentlyContinue |
    Copy-Item -Destination $runtimeDir -Force
}
Copy-DirectoryFiltered (Join-Path $basePython 'DLLs') (Join-Path $runtimeDir 'DLLs') @('__pycache__')
Copy-DirectoryFiltered (Join-Path $basePython 'Lib') (Join-Path $runtimeDir 'Lib') @(
  'site-packages', 'test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip',
  'lib2to3', 'pydoc_data', 'venv'
)
Copy-DirectoryFiltered (Join-Path $root '.venv\Lib\site-packages') (Join-Path $runtimeDir 'Lib\site-packages') @(
  '__pycache__', 'pip', 'pip-*.dist-info', '_pytest', 'pytest', 'pytest-*.dist-info',
  'pluggy', 'pluggy-*.dist-info', 'iniconfig', 'iniconfig-*.dist-info',
  'pygments', 'pygments-*.dist-info', 'cryptography', 'cryptography-*.dist-info',
  'cffi', 'cffi-*.dist-info', 'pycparser', 'pycparser-*.dist-info'
)
Remove-Pycache $runtimeDir
Remove-Pycache $appDir

if (-not $SkipRuntimeSmokeTest) {
  $oldPath = $env:PYTHONPATH
  $oldPythonHome = $env:PYTHONHOME
  try {
    $env:PYTHONPATH = $appDir
    Remove-Item Env:PYTHONHOME -ErrorAction SilentlyContinue
    Push-Location $appDir
    try {
      & (Join-Path $runtimeDir 'python.exe') -c "import ilock_server, fastapi, uvicorn; print('runtime ok', ilock_server.__version__)"
      if ($LASTEXITCODE -ne 0) { throw 'Staged Python runtime smoke test failed' }
    } finally {
      Pop-Location
    }
  } finally {
    $env:PYTHONPATH = $oldPath
    if ($null -ne $oldPythonHome) { $env:PYTHONHOME = $oldPythonHome }
  }
}

# Versioned release ZIP used by OTA. It contains release.json and the app at
# the root; the launcher extracts the same layout into releases\<version>\app.
$zip = Join-Path $dist "iLockServer-$version.zip"
if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $appDir, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
if (-not (Test-Path $zip)) { throw "Server release ZIP was not produced: $zip" }
$zipInfo = Get-Item -LiteralPath $zip
$zipSha = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
$installedMeta = (@{
  version = $version
  sha256 = $zipSha
  stagedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
} | ConvertTo-Json)
[System.IO.File]::WriteAllText((Join-Path $releaseDir 'installed.json'), $installedMeta, $utf8)
$activeMeta = (@{
  version = $version
  previous = ''
  sha256 = ''
  verified = $true
  updatedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
} | ConvertTo-Json)
[System.IO.File]::WriteAllText((Join-Path $payload 'active.json'), $activeMeta, $utf8)

Sign-Artifact (Join-Path $payload 'iLockServerLauncher.exe')

$iscc = $env:ILOCK_ISCC
if (-not $iscc -or -not (Test-Path $iscc)) {
  $iscc = $null
  $candidates = @()
  foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
    if ($base) { $candidates += (Join-Path $base 'Inno Setup 6\ISCC.exe') }
  }
  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { $iscc = $candidate; break }
  }
}
if (-not $iscc) { throw 'Inno Setup 6 compiler not found; install it or set ILOCK_ISCC' }

$issPath = Join-Path $root 'installer\ilock-server.iss'
if (-not (Test-Path $icon)) { throw "Setup icon not found: $icon" }
& $iscc "/DPayloadDir=$payload" "/DOutputDir=$dist" "/DAppVersion=$version" "/DIconFile=$icon" $issPath
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup compilation failed' }

$setup = Join-Path $dist 'iLockServerSetup.exe'
if (-not (Test-Path $setup)) { throw "Installer was not produced: $setup" }
Sign-Artifact $setup

$info = Get-Item -LiteralPath $setup
Write-Host ("Built {0} ({1:N1} MB)" -f $info.FullName, ($info.Length / 1MB))
Write-Host ("Built {0} ({1:N1} MB, sha256={2})" -f $zipInfo.FullName, ($zipInfo.Length / 1MB), $zipSha)
