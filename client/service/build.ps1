#requires -Version 5.1
<#
.SYNOPSIS
  Builds iLockService.exe, the privileged uninstall helper installed by the
  per-machine Inno setup. It links the shared cleanup module from ../agent.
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
$windres = $env:WINDRES
if (-not $cxx -or -not $windres) {
  $wingetRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path $wingetRoot) {
    $candidate = Get-ChildItem $wingetRoot -Directory -Filter 'MartinStorsjo.LLVM-MinGW*' -ErrorAction SilentlyContinue |
      ForEach-Object { Get-ChildItem $_.FullName -Directory -Filter 'llvm-mingw-*' -ErrorAction SilentlyContinue } |
      Sort-Object Name -Descending |
      Select-Object -First 1
    if ($candidate) {
      $bin = Join-Path $candidate.FullName 'bin'
      if (-not $cxx -and (Test-Path (Join-Path $bin 'clang++.exe'))) { $cxx = Join-Path $bin 'clang++.exe' }
      if (-not $windres -and (Test-Path (Join-Path $bin 'llvm-windres.exe'))) { $windres = Join-Path $bin 'llvm-windres.exe' }
    }
  }
}
if (-not $cxx) { throw 'No C++ compiler found. Install LLVM-MinGW or put g++/clang++ on PATH.' }

$binDir = Join-Path $root 'bin'
if ($Clean -and (Test-Path $binDir)) { Remove-Item -Recurse -Force $binDir }
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$exe = Join-Path $binDir 'iLockService.exe'

Write-Host "Using compiler: $cxx"
$common = @(
  '-std=c++17', '-O2',
  '-DUNICODE', '-D_UNICODE',
  '-D_WIN32_WINNT=0x0A00', '-DWINVER=0x0A00',
  '-DNOMINMAX', '-DWIN32_LEAN_AND_MEAN',
  '-finput-charset=UTF-8', '-fexec-charset=UTF-8',
  '-I', (Join-Path $root '..\agent'),
  '-I', (Join-Path $root '..\agent\third_party')
)
$link = @(
  '-municode', '-mwindows',
  '-static', '-static-libgcc', '-static-libstdc++'
)
Write-Host "Linking $exe"
& $cxx @common 'iLockService.cpp' (Join-Path $root '..\agent\uninstall_cleanup.cpp') @link -o $exe `
  -lwinhttp -ladvapi32 -lshell32 -luser32
if ($LASTEXITCODE -ne 0) { throw 'iLockService build failed' }
if (-not (Test-Path $exe)) { throw 'iLockService.exe was not produced' }
$info = Get-Item $exe
Write-Host "Built $($info.FullName) ($($info.Length) bytes)"
