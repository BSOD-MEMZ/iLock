#requires -Version 5.1
<#
.SYNOPSIS
  Sign the iLock OTA manifest and publish the release packages.

.DESCRIPTION
  Reads the server and client release ZIPs from server/dist and client/dist,
  invokes tools/release/make_manifest.py with the Ed25519 release key, and
  writes manifest.json plus the ZIPs (or their split parts) into the static
  publish directory. Older release files in that directory are removed; its
  README and unrelated files are kept.

  The private key defaults to %USERPROFILE%\.ilock\release-private-key.pem
  and can be overridden with -PrivateKey or ILOCK_RELEASE_KEY.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1 `
    -PublishDir "$env:TEMP\ilock-ota-test" -PrivateKey "$env:TEMP\test-key.pem"
#>
param(
  [string]$PublishDir = 'D:\Dev\xxt85web\support\iLock',
  [string]$BaseUrl = 'https://xxtsoft.top/support/iLock',
  [string]$PrivateKey = '',
  [string]$Channel = 'stable',
  [int]$MaxPartBytes = 83886080
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$python = Join-Path $root 'server\.venv\Scripts\python.exe'
$manifestTool = Join-Path $root 'tools\release\make_manifest.py'
$serverInit = Join-Path $root 'server\ilock_server\__init__.py'
$clientPackage = Join-Path $root 'client\package.json'
$clientZip = Join-Path $root 'client\dist\iLockClient-win32-x64.zip'

if (-not (Test-Path -LiteralPath $python)) {
  throw "Server Python not found: $python. Run server/start.bat once or create server/.venv."
}
if (-not (Test-Path -LiteralPath $manifestTool)) {
  throw "Manifest tool not found: $manifestTool"
}
if ($MaxPartBytes -lt 1) {
  throw 'MaxPartBytes must be positive.'
}

$initText = Get-Content -LiteralPath $serverInit -Raw -Encoding UTF8
$versionMatch = [regex]::Match($initText, '__version__\s*=\s*"([^"]+)"')
if (-not $versionMatch.Success) {
  throw 'Could not read ilock_server.__version__.'
}
$serverVersion = $versionMatch.Groups[1].Value
$clientVersion = [string]((Get-Content -LiteralPath $clientPackage -Raw -Encoding UTF8 | ConvertFrom-Json).version)
if (-not $clientVersion) {
  throw "Could not read client/package.json version."
}

$serverZip = Join-Path $root "server\dist\iLockServer-$serverVersion.zip"
if (-not (Test-Path -LiteralPath $serverZip)) {
  throw "Missing server package: $serverZip. Build it with server\scripts\pack.ps1 first."
}
if (-not (Test-Path -LiteralPath $clientZip)) {
  throw "Missing client package: $clientZip. Build it with client\npm run pack first."
}

if (-not $PrivateKey) {
  if ($env:ILOCK_RELEASE_KEY) { $PrivateKey = $env:ILOCK_RELEASE_KEY }
  else { $PrivateKey = Join-Path $env:USERPROFILE '.ilock\release-private-key.pem' }
}
if (-not (Test-Path -LiteralPath $PrivateKey)) {
  throw "Release private key not found: $PrivateKey. Put it there, set ILOCK_RELEASE_KEY, or pass -PrivateKey."
}

$PublishDir = [System.IO.Path]::GetFullPath($PublishDir)
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('ilock-ota-stage-' + [guid]::NewGuid().ToString('N'))

try {
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  $manifestOut = Join-Path $stage 'manifest.json'
  Write-Host "Signing server $serverVersion and client $clientVersion for $BaseUrl"
  & $python $manifestTool manifest `
    --server $serverZip `
    --client $clientZip `
    --base-url $BaseUrl `
    --private-key $PrivateKey `
    --channel $Channel `
    --max-part-bytes ([string]$MaxPartBytes) `
    --publish-dir $stage `
    --out $manifestOut
  if ($LASTEXITCODE -ne 0) { throw "Manifest generation failed (exit $LASTEXITCODE)." }

  $staged = @(Get-ChildItem -LiteralPath $stage -File)
  $stagedManifest = $staged | Where-Object { $_.Name -eq 'manifest.json' } | Select-Object -First 1
  if (-not $stagedManifest) { throw 'manifest.json was not produced.' }
  $newNames = @($staged | ForEach-Object { $_.Name })

  if (-not (Test-Path -LiteralPath $PublishDir)) {
    New-Item -ItemType Directory -Force -Path $PublishDir | Out-Null
  }
  # Copy artifacts first, then the manifest, so clients never see a manifest
  # that points at files which have not landed yet.
  foreach ($file in $staged) {
    if ($file.Name -eq 'manifest.json') { continue }
    Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $PublishDir $file.Name) -Force
  }
  Copy-Item -LiteralPath $stagedManifest.FullName -Destination (Join-Path $PublishDir 'manifest.json') -Force

  Get-ChildItem -LiteralPath $PublishDir -File | Where-Object {
    ($_.Name -eq 'manifest.json' -or $_.Name -match '^(server|client)-.+\.zip(\.part\d+)?$') -and
      ($newNames -notcontains $_.Name)
  } | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Force
  }

  $manifest = Get-Content -LiteralPath (Join-Path $PublishDir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $partCount = if ($manifest.client.parts) { @($manifest.client.parts).Count } else { 0 }
  Write-Host "Published OTA manifest in $PublishDir"
  Write-Host "  server: $($manifest.server.version)"
  Write-Host "  client: $($manifest.client.version)$(if ($partCount) { " ($partCount parts)" } else { '' })"
  Write-Host 'Commit and push the publish directory so Netlify deploys the new manifest.'
} finally {
  if (Test-Path -LiteralPath $stage) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
