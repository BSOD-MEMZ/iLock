#requires -Version 5.1
<#
.SYNOPSIS
  Builds iLockServerLauncher.exe, the stable LocalSystem Windows service that
  launches versioned server releases and handles automatic/rollback switching.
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
$exe = Join-Path $binDir 'iLockServerLauncher.exe'

Write-Host "Using compiler: $cxx"
& $cxx -std=c++17 -O2 -DUNICODE -D_UNICODE -D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00 `
  -DNOMINMAX -DWIN32_LEAN_AND_MEAN -finput-charset=UTF-8 -fexec-charset=UTF-8 `
  -I (Join-Path $root '..\..\client\agent\third_party') `
  -municode -mwindows -static -static-libgcc -static-libstdc++ `
  iLockServerService.cpp -o $exe -ladvapi32 -lshell32 -lwinhttp
if ($LASTEXITCODE -ne 0) { throw 'iLockServerLauncher build failed' }
if (-not (Test-Path $exe)) { throw 'iLockServerLauncher.exe was not produced' }
$info = Get-Item $exe
Write-Host "Built $($info.FullName) ($($info.Length) bytes)"
