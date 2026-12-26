#requires -Version 5.1
<#
.SYNOPSIS
  Builds iLockAgent.exe (C++17, Win32 only) with the MinGW/LLVM-MinGW toolchain.

.DESCRIPTION
  Locates g++/clang++ and windres on PATH (or via $env:CXX / $env:WINDRES),
  with a fallback to the newest WinGet LLVM-MinGW install, compiles every agent
  source file, embeds the .ico from src/renderer, and links
  client/agent/bin/iLockAgent.exe with static C/C++ runtimes.

  -Tests additionally builds and runs the schedule/lock-state unit tests.
  -Clean removes intermediate objects and binaries before building.
#>
param(
  [switch]$Tests,
  [switch]$Clean
)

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
if (-not $cxx) { $cxx = Find-Tool @('g++', 'clang++') }
$windres = $env:WINDRES
if (-not $windres) { $windres = Find-Tool @('windres', 'llvm-windres') }
if (-not $cxx -or -not $windres) {
  # WinGet updates LLVM-MinGW by installing a new versioned directory, which
  # leaves the old PATH entry stale. Fall back to the newest installed one.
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
if (-not $windres) { throw 'windres not found. Install LLVM-MinGW or put windres on PATH.' }

Write-Host "Using compiler: $cxx"
Write-Host "Using windres:  $windres"

$binDir = Join-Path $root 'bin'
$buildDir = Join-Path $root 'build'
$objDir = Join-Path $buildDir 'obj'
if ($Clean) {
  if (Test-Path $buildDir) { Remove-Item -Recurse -Force $buildDir }
  if (Test-Path (Join-Path $binDir 'iLockAgent.exe')) { Remove-Item -Force (Join-Path $binDir 'iLockAgent.exe') }
  if (Test-Path (Join-Path $binDir 'schedule_tests.exe')) { Remove-Item -Force (Join-Path $binDir 'schedule_tests.exe') }
}
New-Item -ItemType Directory -Force -Path $binDir, $objDir | Out-Null

$sources = @(
  'main.cpp',
  'agent_app.cpp',
  'agent_app_ui.cpp',
  'agent_update.cpp',
  'update_client.cpp',
  'connection.cpp',
  'discovery.cpp',
  'self_uninstall.cpp',
  'uninstall_cleanup.cpp',
  'schedule.cpp',
  'config.cpp',
  'util.cpp',
  'log.cpp',
  'capture.cpp',
  'system_helpers.cpp',
  'ui_ipc.cpp',
  'ui_process.cpp',
  'webmonitor.cpp',
  'tray.cpp'
)

$common = @(
  '-std=c++17', '-O2',
  '-DUNICODE', '-D_UNICODE',
  '-D_WIN32_WINNT=0x0A00', '-DWINVER=0x0A00',
  '-DNOMINMAX', '-DWIN32_LEAN_AND_MEAN',
  '-finput-charset=UTF-8', '-fexec-charset=UTF-8',
  '-I', 'third_party', '-I', '.'
)

$objects = @()
foreach ($source in $sources) {
  if (-not (Test-Path (Join-Path $root $source))) { throw "Missing source file: $source" }
  $obj = Join-Path $objDir ($source -replace '\.cpp$', '.o')
  Write-Host "Compiling $source"
  & $cxx @common -c $source -o $obj
  if ($LASTEXITCODE -ne 0) { throw "Compilation failed: $source" }
  $objects += $obj
}

Write-Host 'Compiling resources.rc'
$resObj = Join-Path $objDir 'resources.o'
& $windres resources.rc -O coff -o $resObj
if ($LASTEXITCODE -ne 0) { throw 'Resource compilation failed (resources.rc)' }
$objects += $resObj

$exe = Join-Path $binDir 'iLockAgent.exe'
Write-Host "Linking $exe"
$link = @(
  '-std=c++17', '-O2', '-municode', '-mwindows',
  '-static', '-static-libgcc', '-static-libstdc++'
) + $objects + @(
  '-o', $exe,
  '-lwinhttp', '-lws2_32', '-liphlpapi', '-lshell32', '-luser32', '-lgdiplus', '-lgdi32',
  '-lole32', '-loleaut32', '-luuid', '-ladvapi32', '-lbcrypt', '-lcrypt32'
)
& $cxx @link
if ($LASTEXITCODE -ne 0) { throw 'Link failed' }

if (-not (Test-Path $exe)) { throw 'iLockAgent.exe was not produced' }
$exeInfo = Get-Item $exe
Write-Host "Built $($exeInfo.FullName) ($($exeInfo.Length) bytes)"

if ($Tests) {
  Write-Host 'Building schedule tests'
  $testExe = Join-Path $binDir 'schedule_tests.exe'
  & $cxx @common 'tests\schedule_test.cpp' 'schedule.cpp' 'util.cpp' -static -static-libgcc -static-libstdc++ -o $testExe -ladvapi32 -lole32
  if ($LASTEXITCODE -ne 0) { throw 'Schedule test compilation failed' }
  Write-Host 'Running schedule tests'
  & $testExe
  if ($LASTEXITCODE -ne 0) { throw 'Schedule tests failed' }
}
