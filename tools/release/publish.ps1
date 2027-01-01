#requires -Version 5.1
<#
.SYNOPSIS
  Sign the iLock OTA manifests and publish the primary IP mirror + Netlify backup.

.DESCRIPTION
  Reads the server and client release ZIPs from server/dist and client/dist,
  signs two manifests with the Ed25519 release key:

    * the primary manifest, with artifact URLs on the bare-IP mirror
      (default http://123.56.69.24/iLock), uploaded atomically to the server;
    * the backup manifest, with artifact URLs on the Netlify site
      (default https://xxtsoft.top/support/iLock), written to PublishDir so it
      can be committed and deployed when the Netlify quota is available.

  The primary is uploaded over SSH only after the staged manifest verifies
  against the production public key compiled into the server. The pushed
  manifest is then fetched back over HTTP and compared byte-for-byte. Release
  artifacts are uploaded first and the manifest is swapped last, so a failed
  publish never points the mirror at missing files.

  -SkipEcs writes only one manifest signed for -BaseUrl into PublishDir. That is
  the offline/test mode; nothing is uploaded.

  The private key defaults to %USERPROFILE%\.ilock\release-private-key.pem
  (then D:\release-private-key.pem) and can be overridden with -PrivateKey or
  ILOCK_RELEASE_KEY. The SSH key defaults to D:\Misc\key.pem and can be
  overridden with -EcsKey or ILOCK_OTA_KEY.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\release\publish.ps1 `
    -PublishDir "$env:TEMP\ilock-ota-test" -PrivateKey "$env:TEMP\test-key.pem" -SkipEcs
#>
param(
  [string]$PublishDir = 'D:\Dev\xxt85web\support\iLock',
  [string]$BaseUrl = 'http://123.56.69.24/iLock',
  [string]$FallbackBaseUrl = 'https://xxtsoft.top/support/iLock',
  [string]$PrivateKey = '',
  [string]$Channel = 'stable',
  [int]$MaxPartBytes = 83886080,
  [string]$EcsHost = '123.56.69.24',
  [string]$EcsUser = 'root',
  [string]$EcsPath = '/var/www/ilock-ota/iLock',
  [string]$EcsBaseUrl = 'http://123.56.69.24/iLock',
  [string]$EcsKey = 'D:\Misc\key.pem',
  [switch]$SkipEcs
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$python = Join-Path $root 'server\.venv\Scripts\python.exe'
$manifestTool = Join-Path $root 'tools\release\make_manifest.py'
$serverInit = Join-Path $root 'server\ilock_server\__init__.py'
$clientPackage = Join-Path $root 'client\package.json'
$clientZip = Join-Path $root 'client\dist\iLockClient-win32-x64.zip'

function Get-ReleaseFileNames {
  param([string]$ManifestPath)
  $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $names = @()
  foreach ($target in @($manifest.server, $manifest.client)) {
    if ($null -eq $target) { continue }
    if ($target.parts) {
      foreach ($part in @($target.parts)) {
        $names += [System.IO.Path]::GetFileName(([uri]$part.url).AbsolutePath)
      }
    } elseif ($target.url) {
      $names += [System.IO.Path]::GetFileName(([uri]$target.url).AbsolutePath)
    }
  }
  return @($names | Select-Object -Unique)
}

function Remove-OldReleaseFiles {
  param([string]$Directory, [string]$ManifestPath)
  $allowed = @('manifest.json') + @(Get-ReleaseFileNames $ManifestPath)
  Get-ChildItem -LiteralPath $Directory -File | Where-Object {
    ($_.Name -eq 'manifest.json' -or $_.Name -match '^(server|client)-.+\.zip(\.part\d+)?$') -and
      ($allowed -notcontains $_.Name)
  } | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Force
  }
}

function New-ReleaseManifest {
  param([string]$OutDir, [string]$Url, [string]$PublishedAt)
  if (-not (Test-Path -LiteralPath $OutDir)) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
  }
  $manifestOut = Join-Path $OutDir 'manifest.json'
  Write-Host "Signing server $serverVersion and client $clientVersion for $Url"
  $manifestArgs = @(
    'manifest',
    '--server', $serverZip,
    '--client', $clientZip,
    '--base-url', $Url,
    '--private-key', $PrivateKey,
    '--channel', $Channel,
    '--max-part-bytes', ([string]$MaxPartBytes),
    '--published-at', $PublishedAt,
    '--publish-dir', $OutDir,
    '--out', $manifestOut
  )
  & $python $manifestTool @manifestArgs | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "Manifest generation failed (exit $LASTEXITCODE)." }
  if (-not (Test-Path -LiteralPath $manifestOut)) { throw 'manifest.json was not produced.' }
  return $manifestOut
}

function Assert-ProductionKey {
  param([string]$ManifestPath)
  # The live mirror must only ever receive a manifest signed by the key whose
  # public half ships in server/ilock_server/config.py. This blocks publishing
  # a temporary test key to the real host.
  $verifyCode = "import json,sys;sys.path.insert(0,sys.argv[1]);from ilock_server.config import DEFAULT_OTA_PUBLIC_KEY;from ilock_server.ota import verify_manifest_signature;m=json.load(open(sys.argv[2],encoding='utf-8-sig'));verify_manifest_signature(m,DEFAULT_OTA_PUBLIC_KEY);print('ok')"
  $output = & $python -c $verifyCode (Join-Path $root 'server') $ManifestPath 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Refusing to publish to the ECS mirror: the manifest is not signed by the production release key. $output"
  }
}

function Publish-Ecs {
  param([string]$StageDir, [string]$ManifestPath)
  $sshArgs = @(
    '-i', $EcsKey,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=15'
  )
  $target = "$EcsUser@$EcsHost"
  $suffix = [guid]::NewGuid().ToString('N')
  $siteRoot = $EcsPath -replace '/[^/]+$', ''
  if (-not $siteRoot -or $siteRoot -eq $EcsPath) {
    throw "EcsPath must be an absolute directory under a site root: $EcsPath"
  }
  $incoming = "$siteRoot/.incoming-$suffix"
  $remoteScript = "/tmp/ilock-ota-publish-$suffix.sh"
  $localScript = Join-Path $StageDir '_publish.sh'
  $script = @'
#!/bin/sh
set -eu
incoming=$1
root=$2
shift 2
[ -f "$incoming/manifest.json" ] || { echo "manifest missing in incoming" >&2; exit 1; }
for f in "$incoming"/*; do
  [ -e "$f" ] || continue
  [ "${f##*/}" = "manifest.json" ] && continue
  mv -f "$f" "$root/${f##*/}"
done
mv -f "$incoming/manifest.json" "$root/manifest.json.new"
mv -f "$root/manifest.json.new" "$root/manifest.json"
for f in "$root"/*; do
  [ -e "$f" ] || continue
  name=${f##*/}
  case "$name" in
    server-*.zip|server-*.zip.part*|client-*.zip|client-*.zip.part*) ;;
    *) continue ;;
  esac
  keep=0
  for k in "$@"; do
    [ "$name" = "$k" ] && { keep=1; break; }
  done
  [ "$keep" -eq 1 ] || rm -f -- "$f"
done
rmdir "$incoming"
'@
  [System.IO.File]::WriteAllText(
    $localScript, $script.Replace("`r`n", "`n"),
    (New-Object System.Text.UTF8Encoding($false)))

  $allowed = @(Get-ReleaseFileNames $ManifestPath)
  $quotedNames = @()
  foreach ($name in $allowed) {
    if ($name -notmatch '^[A-Za-z0-9._-]+$') { throw "Unexpected release file name: $name" }
    $quotedNames += "'$name'"
  }
  $quotedArgLine = $quotedNames -join ' '
  $uploadFiles = @(Get-ChildItem -LiteralPath $StageDir -File |
    Where-Object { $_.Name -ne '_publish.sh' } | ForEach-Object { $_.FullName })
  if (-not $uploadFiles) { throw 'No staged files to upload.' }

  try {
    & ssh @sshArgs $target "mkdir -p '$EcsPath' '$incoming'"
    if ($LASTEXITCODE -ne 0) { throw "Could not create the remote release directory (exit $LASTEXITCODE)." }

    & scp @sshArgs $localScript "${target}:$remoteScript"
    if ($LASTEXITCODE -ne 0) { throw "Could not upload the publish helper (exit $LASTEXITCODE)." }

    & scp @sshArgs @uploadFiles "${target}:$incoming/"
    if ($LASTEXITCODE -ne 0) { throw "Could not upload the release files (exit $LASTEXITCODE)." }

    & ssh @sshArgs $target "sh '$remoteScript' '$incoming' '$EcsPath' $quotedArgLine"
    if ($LASTEXITCODE -ne 0) { throw "Remote publish failed (exit $LASTEXITCODE)." }
  } finally {
    & ssh @sshArgs $target "rm -rf '$incoming' '$remoteScript'" | Out-Null
  }
}

function Test-PublishedManifest {
  param([string]$ManifestPath)
  $url = "$($BaseUrl.TrimEnd('/'))/manifest.json?verify=$([guid]::NewGuid().ToString('N'))"
  $fetched = Join-Path $publishStage "fetched-$([guid]::NewGuid().ToString('N')).json"
  & curl.exe -fsS --max-time 30 -H 'Cache-Control: no-cache' -o $fetched $url
  if ($LASTEXITCODE -ne 0) { throw "The published manifest could not be fetched from $url." }
  try {
    $expected = (Get-FileHash -LiteralPath $ManifestPath -Algorithm SHA256).Hash
    $actual = (Get-FileHash -LiteralPath $fetched -Algorithm SHA256).Hash
    if ($expected -ne $actual) { throw "Published manifest does not match the signed local bytes: $url" }
  } finally {
    if (Test-Path -LiteralPath $fetched) { Remove-Item -LiteralPath $fetched -Force }
  }
}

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

if (-not $SkipEcs -and ($BaseUrl.TrimEnd('/') -ne $EcsBaseUrl.TrimEnd('/'))) {
  throw "Refusing to upload to ECS: -BaseUrl must match the mirror URL $EcsBaseUrl. Use -SkipEcs for other base URLs."
}
if (-not $SkipEcs -and -not (Test-Path -LiteralPath $EcsKey)) {
  throw "ECS SSH key not found: $EcsKey (set ILOCK_OTA_KEY or pass -EcsKey)."
}

if (-not $PrivateKey) {
  if ($env:ILOCK_RELEASE_KEY) {
    $PrivateKey = $env:ILOCK_RELEASE_KEY
  } elseif (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.ilock\release-private-key.pem')) {
    $PrivateKey = Join-Path $env:USERPROFILE '.ilock\release-private-key.pem'
  } elseif (Test-Path -LiteralPath 'D:\release-private-key.pem') {
    $PrivateKey = 'D:\release-private-key.pem'
  } else {
    $PrivateKey = Join-Path $env:USERPROFILE '.ilock\release-private-key.pem'
  }
}
if (-not (Test-Path -LiteralPath $PrivateKey)) {
  throw "Release private key not found: $PrivateKey. Put it there, set ILOCK_RELEASE_KEY, or pass -PrivateKey."
}

$PublishDir = [System.IO.Path]::GetFullPath($PublishDir)
$publishStage = Join-Path ([System.IO.Path]::GetTempPath()) ('ilock-ota-stage-' + [guid]::NewGuid().ToString('N'))
# The workstation may use a non-Gregorian calendar (e.g. Japanese era) as its
# default culture; the signed manifest must always carry a Gregorian UTC date.
$publishedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture)

try {
  New-Item -ItemType Directory -Force -Path $publishStage | Out-Null

  if ($SkipEcs) {
    $manifest = New-ReleaseManifest -OutDir $PublishDir -Url $BaseUrl -PublishedAt $publishedAt
    Remove-OldReleaseFiles -Directory $PublishDir -ManifestPath $manifest
    Write-Host "Prepared OTA manifest in $PublishDir (ECS upload skipped)."
  } else {
    $primaryDir = Join-Path $publishStage 'primary'
    $primaryManifest = New-ReleaseManifest -OutDir $primaryDir -Url $BaseUrl -PublishedAt $publishedAt
    Assert-ProductionKey -ManifestPath $primaryManifest
    Publish-Ecs -StageDir $primaryDir -ManifestPath $primaryManifest
    Test-PublishedManifest -ManifestPath $primaryManifest

    $fallbackManifest = New-ReleaseManifest -OutDir $PublishDir -Url $FallbackBaseUrl -PublishedAt $publishedAt
    Remove-OldReleaseFiles -Directory $PublishDir -ManifestPath $fallbackManifest
    Write-Host "Primary OTA manifest is live at $($BaseUrl.TrimEnd('/'))/manifest.json"
    Write-Host "Netlify backup prepared in $PublishDir; commit and push it when Netlify can serve again."
  }

  $shown = if ($SkipEcs) { $manifest } else { $fallbackManifest }
  $info = Get-Content -LiteralPath $shown -Raw -Encoding UTF8 | ConvertFrom-Json
  $partCount = if ($info.client.parts) { @($info.client.parts).Count } else { 0 }
  Write-Host "  server: $($info.server.version)"
  Write-Host "  client: $($info.client.version)$(if ($partCount) { " ($partCount parts)" } else { '' })"
} finally {
  if (Test-Path -LiteralPath $publishStage) {
    Remove-Item -LiteralPath $publishStage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
