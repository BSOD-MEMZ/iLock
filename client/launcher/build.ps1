#requires -Version 5.1
<#
.SYNOPSIS
  Builds the two stable client helpers: iLockLauncher.exe (login entry that
  starts the active version) and iLockUpdater.exe (silent update orchestration).
#>
param([switch]$Clean)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

function Find-Tool {
  param([string[]]$Names)
  foreach ($name in $Names) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
  }
  return $null
}

$cxx = $env:CXX
if (-not $cxx) { $cxx = Find-Tool @('clang++', 'g++') }
if (-not $cxx) {
  $wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path $wingetRoot) {
    $candidate = Get-ChildItem $wingetRoot -Directory -Filter 'MartinStorsjo.LLVM-MinGW*' -ErrorAction SilentlyContinue |
      ForEach-Object { Get-ChildItem $_.FullName -Directory -Filter 'llvm-mingw-*' -ErrorAction SilentlyContinue } |
      Sort-Object Name -Descending |
      Select-Object -First 1
    if ($candidate) {
      $bin = Join-Path $candidate.FullName 'bin'
      if (Test-Path (Join-Path $bin 'clang++.exe')) { $cxx = Join-Path $bin 'clang++.exe' }
    }
  }
}
if (-not $cxx) { throw 'No C++ compiler found. Install LLVM-MinGW or put g++/clang++ on PATH.' }

$binDir = Join-Path $root 'bin'
if ($Clean -and (Test-Path $binDir)) { Remove-Item -Recurse -Force $binDir }
New-Item -ItemType Directory -Force -Path $binDir | Out-Null

$common = @(
  '-std=c++17', '-O2',
  '-DUNICODE', '-D_UNICODE',
  '-D_WIN32_WINNT=0x0A00', '-DWINVER=0x0A00',
  '-DNOMINMAX', '-DWIN32_LEAN_AND_MEAN',
  '-finput-charset=UTF-8', '-fexec-charset=UTF-8',
  '-I', (Join-Path $root '..\agent\third_party'),
  '-I', (Join-Path $root '..\agent')
)
$link = @('-municode', '-mwindows', '-static', '-static-libgcc', '-static-libstdc++')

Write-Host "Using compiler: $cxx"
$launcher = Join-Path $binDir 'iLockLauncher.exe'
Write-Host "Linking $launcher"
& $cxx @common 'iLockLauncher.cpp' @link -o $launcher -lshell32 -luser32
if ($LASTEXITCODE -ne 0) { throw 'iLockLauncher build failed' }

$updater = Join-Path $binDir 'iLockUpdater.exe'
Write-Host "Linking $updater"
& $cxx @common 'iLockUpdater.cpp' @link -o $updater -lshell32
if ($LASTEXITCODE -ne 0) { throw 'iLockUpdater build failed' }

foreach ($file in @($launcher, $updater)) {
  if (-not (Test-Path $file)) { throw "Missing launcher artifact: $file" }
  $info = Get-Item $file
  Write-Host "Built $($info.FullName) ($($info.Length) bytes)"
}
