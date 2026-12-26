#requires -Version 5.1
$ErrorActionPreference = 'Stop'
$gate = (Resolve-Path "$PSScriptRoot\..\..\..\server\ilock_server\uninstall.ps1").Path
$errors = $null; $tokens = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($gate,[ref]$tokens,[ref]$errors)
if ($errors) { throw $errors[0] }
# Load only the verifier, never the cleanup code.
foreach ($f in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Confirm-Offline','Convert-HexBytes'},$true)) {
    . ([scriptblock]::Create($f.Extent.Text))
}
Add-Type -AssemblyName System.Security
$script:failures = [Collections.Generic.Queue[datetime]]::new()
function hex($bytes) { [BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant() }
$salt = [byte[]](1..16)
$kdf = [Security.Cryptography.Rfc2898DeriveBytes]::new('0246',$salt,260000,[Security.Cryptography.HashAlgorithmName]::SHA256)
$v = @{iterations=260000; salt=hex $salt; digest=hex ([Security.Cryptography.SHA256]::Create().ComputeHash($kdf.GetBytes(32)))} | ConvertTo-Json
$deviceState = @{offlineUnlock=hex ([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v),$null,'CurrentUser'))}
if (!(Confirm-Offline '0246')) { throw 'correct PIN failed' }
try { Confirm-Offline '2468' } catch { if (!$script:failures.Count) { throw } }
if ($script:failures.Count -ne 1) { throw 'wrong PIN accepted' }
$dir = Join-Path $env:TEMP ([guid]::NewGuid())
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $gate -StateDir $dir -GateOnly
if ($LASTEXITCODE) { throw 'fresh install failed' }
'PASS offline uninstall'
