#requires -Version 5.1
<#
  Installs or rolls back one versioned iLock client release.

  The user-level updater and the privileged iLockService helper both call this
  script. It only touches versions\<version> and active.json; bootstrap.json,
  %APPDATA%\iLockClient and the stable launcher/service/updater stay outside.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Install', 'Rollback')]
  [string]$Mode,
  [Parameter(Mandatory = $true)]
  [string]$InstallDir,
  [string]$Version = '',
  [string]$Package = '',
  [string]$Sha256 = ''
)

$ErrorActionPreference = 'Stop'
# When the updater is launched from PowerShell 7 (or another host with a
# modified module path), Windows PowerShell 5.1 must not pick incompatible
# PS7 modules for ConvertFrom-Json/Get-FileHash. This script only uses the
# built-in Windows PowerShell modules, so pin the module path to them.
$windowsPowerShellModules = [System.IO.Path]::Combine($env:SystemRoot, 'System32\WindowsPowerShell\v1.0\Modules')
if ($windowsPowerShellModules) {
  $env:PSModulePath = $windowsPowerShellModules
}
$script:LogPath = $null

function Write-Log {
  param([string]$Message)
  if (-not $script:LogPath) { return }
  try {
    $line = '[' + [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ') + '] ' + $Message + "`r`n"
    [System.IO.File]::AppendAllText($script:LogPath, $line, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

function Stop-WithError {
  param([int]$Code, [string]$Message)
  Write-Log ('ERROR ' + $Code + ': ' + $Message)
  exit $Code
}

function Test-Version {
  param([string]$Value)
  return ($Value -match '^\d+(\.\d+){0,3}$')
}

function Write-Active {
  param([string]$NewVersion, [string]$Previous, [string]$Sha, [bool]$Verified)
  $data = [ordered]@{
    version = $NewVersion
    previous = $Previous
    sha256 = $Sha
    verified = $Verified
    updatedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  }
  $json = $data | ConvertTo-Json -Compress
  $target = Join-Path $InstallDir 'active.json'
  $temp = $target + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
  [System.IO.File]::WriteAllText($temp, $json, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temp -Destination $target -Force
}

function Read-Active {
  $path = Join-Path $InstallDir 'active.json'
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  try {
    return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Test-ZipEntries {
  param([string]$Path)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($Path)
  try {
    if ($archive.Entries.Count -eq 0 -or $archive.Entries.Count -gt 5000) {
      throw 'entry_count'
    }
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    [long]$total = 0
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName.Replace('\', '/')
      if ([string]::IsNullOrWhiteSpace($name) -or $name.StartsWith('/') -or $name.Contains(':')) {
        throw 'invalid_path'
      }
      $parts = @($name.Split('/') | Where-Object { $_ -ne '' -and $_ -ne '.' })
      if ($parts.Count -eq 0 -or ($parts -contains '..')) { throw 'invalid_path' }
      $normalized = $parts -join '/'
      if (-not $seen.Add($normalized)) { throw 'duplicate_entry' }
      $total += [long]$entry.Length
      if ($total -gt (1024L * 1024L * 1024L)) { throw 'archive_too_large' }
    }
  } finally {
    $archive.Dispose()
  }
}

function Get-ReleaseVersion {
  param([string]$Directory)
  $metaPath = Join-Path $Directory 'release.json'
  if (-not (Test-Path -LiteralPath $metaPath)) { throw 'missing_release_metadata' }
  $meta = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($meta.kind -and $meta.kind -ne 'client') { throw 'not_a_client_package' }
  if (-not $meta.version) { throw 'missing_release_version' }
  return [string]$meta.version
}

function Install-Release {
  if (-not (Test-Version $Version)) { Stop-WithError 2 'invalid_version' }
  if (-not (Test-Path -LiteralPath $Package)) { Stop-WithError 2 'package_missing' }
  if ($Sha256 -notmatch '^[0-9a-fA-F]{64}$') { Stop-WithError 2 'invalid_sha256' }
  $expectedHash = $Sha256.ToLowerInvariant()
  $stream = [System.IO.File]::OpenRead($Package)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $actualHash = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
    } finally {
      $sha.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
  if ($actualHash -ne $expectedHash) { Stop-WithError 4 'sha256_mismatch' }
  try {
    Test-ZipEntries -Path $Package
  } catch {
    Stop-WithError 5 ('invalid_package: ' + $_.Exception.Message)
  }

  $versionsDir = Join-Path $InstallDir 'versions'
  try {
    New-Item -ItemType Directory -Force -Path $versionsDir | Out-Null
  } catch {
    Stop-WithError 3 'install_dir_not_writable'
  }
  $stage = Join-Path $versionsDir ('.stage-' + $Version + '-' + [Guid]::NewGuid().ToString('N'))
  $target = Join-Path $versionsDir $Version
  try {
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    [System.IO.Compression.ZipFile]::ExtractToDirectory($Package, $stage)
    $releaseVersion = Get-ReleaseVersion -Directory $stage
    if ($releaseVersion -ne $Version) { throw 'release_version_mismatch' }
    if (-not (Test-Path -LiteralPath (Join-Path $stage 'iLockAgent.exe')) -or
        -not (Test-Path -LiteralPath (Join-Path $stage 'iLockClient.exe'))) {
      throw 'package_incomplete'
    }
    if (Test-Path -LiteralPath $target) {
      Remove-Item -LiteralPath $target -Recurse -Force
    }
    Move-Item -LiteralPath $stage -Destination $target
  } catch [System.UnauthorizedAccessException] {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
    Stop-WithError 3 'install_dir_not_writable'
  } catch {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
    Stop-WithError 5 ('install_failed: ' + $_.Exception.Message)
  }

  $active = Read-Active
  $previous = ''
  if ($active -and $active.version -and ([string]$active.version) -ne $Version -and
      (Test-Version ([string]$active.version))) {
    $previous = [string]$active.version
  }
  Write-Active -NewVersion $Version -Previous $previous -Sha $expectedHash -Verified $true
  Write-Log ('installed version ' + $Version + ' (previous=' + $previous + ')')
  exit 0
}

function Rollback-Release {
  $active = Read-Active
  if (-not $active) { Stop-WithError 6 'active_state_missing' }
  $previous = ''
  if ($active.PSObject.Properties.Name -contains 'previous') { $previous = [string]$active.previous }
  if (-not (Test-Version $previous)) { Stop-WithError 6 'no_rollback_target' }
  $target = Join-Path (Join-Path $InstallDir 'versions') $previous
  if (-not (Test-Path -LiteralPath (Join-Path $target 'iLockAgent.exe'))) {
    Stop-WithError 6 'rollback_target_missing'
  }
  Write-Active -NewVersion $previous -Previous '' -Sha '' -Verified $true
  Write-Log ('rolled back to ' + $previous)
  exit 0
}

try {
  if (-not $InstallDir) { exit 2 }
  $InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
  if (-not (Test-Path -LiteralPath $InstallDir -PathType Container)) { exit 2 }
  $script:LogPath = Join-Path $InstallDir 'updater.log'
  Write-Log ('starting mode=' + $Mode + ' version=' + $Version)
  if ($Mode -eq 'Install') {
    Install-Release
  } else {
    Rollback-Release
  }
  exit 0
} catch {
  Write-Log ('unhandled: ' + $_.Exception.Message)
  exit 1
}
