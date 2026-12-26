#requires -Version 5.1
# iLock 学生端卸载程序。卸载前必须验证当前锁屏密码，成功后先通知服务器，再删除本机程序。
# -GateOnly 只做密码验证并通知服务器，由安装器自己的卸载流程清理文件。
param([string]$StateDir = '', [switch]$GateOnly)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# The privileged iLockService runs the Inno uninstaller as SYSTEM after
# validating a server-issued authorization token; only that elevated path
# bypasses the interactive password prompt.
if ($GateOnly -and ([Security.Principal.WindowsIdentity]::GetCurrent()).IsSystem) { exit 0 }
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol
} catch { }
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

$appName = 'iLock 学生端'
$installDir = $PSScriptRoot
$machineDir = Join-Path $env:ProgramFiles 'iLockClient'
$isMachine = ($installDir.TrimEnd('\') -ieq $machineDir.TrimEnd('\'))
$originalStateDir = $StateDir
$windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $windowsPowerShell)) { $windowsPowerShell = 'powershell.exe' }

function Test-IsAdmin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($isMachine -and -not (Test-IsAdmin)) {
    if ($GateOnly) {
        [System.Windows.MessageBox]::Show('需要管理员权限才能卸载 iLock 学生端。', $appName, 'OK', 'Warning') | Out-Null
        exit 1
    }
    try {
        $quotedScript = '"' + $PSCommandPath + '"'
        $quotedState = '"' + $env:APPDATA + '"'
        Start-Process -FilePath $windowsPowerShell -Verb RunAs -WindowStyle Hidden -ArgumentList (
            '-NoProfile -ExecutionPolicy Bypass -File ' + $quotedScript + ' -StateDir ' + $quotedState
        ) | Out-Null
    } catch {
        [System.Windows.MessageBox]::Show('需要管理员权限才能卸载 iLock 学生端。', $appName, 'OK', 'Warning') | Out-Null
    }
    exit 0
}

if ([string]::IsNullOrWhiteSpace($originalStateDir)) { $originalStateDir = $env:APPDATA }
$statePath = Join-Path $originalStateDir 'iLockClient\state.json'
$deviceState = $null
if (Test-Path -LiteralPath $statePath) {
    $deviceState = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -eq $deviceState -or $deviceState -isnot [pscustomobject]) { exit 1 }
}
if ($null -eq $deviceState -and (Test-Path -LiteralPath (Join-Path $originalStateDir 'iLockClient\device.json'))) {
    [System.Windows.MessageBox]::Show('学生端数据缺失，请先启动学生端恢复连接。', $appName, 'OK', 'Warning') | Out-Null
    exit 1
}
$fresh = $null -eq $deviceState -or ($deviceState.everConnected -is [bool] -and
    -not $deviceState.everConnected -and -not $deviceState.deviceId -and -not $deviceState.deviceSecret -and
    -not $deviceState.lastScheduleCache -and -not $deviceState.offlineUnlock)
if (-not $fresh) {
$script:DeviceId = [string]$deviceState.deviceId
$script:DeviceSecret = [string]$deviceState.deviceSecret

$script:ServerCandidates = @()
foreach ($raw in @($deviceState.serverUrl) + @($deviceState.serverUrls)) {
    $url = ([string]$raw).Trim().TrimEnd('/')
    if ($url -and ($script:ServerCandidates -notcontains $url)) { $script:ServerCandidates += $url }
}
$bootstrapPath = Join-Path $installDir 'bootstrap.json'
if (Test-Path -LiteralPath $bootstrapPath) {
    try {
        $bootstrap = Get-Content -LiteralPath $bootstrapPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($raw in @($bootstrap.serverUrl) + @($bootstrap.serverUrls)) {
            $url = ([string]$raw).Trim().TrimEnd('/')
            if ($url -and ($script:ServerCandidates -notcontains $url)) { $script:ServerCandidates += $url }
        }
    } catch { }
}
function Convert-HexBytes([string]$hex) {
    if (!$hex -or $hex.Length -gt 8192 -or $hex -notmatch '^(?:[0-9a-f]{2})+$') { throw '离线数据无效' }
    $bytes = New-Object byte[] ($hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring(2*$i, 2), 16) }
    return ,$bytes
}
$script:failures = [Collections.Generic.Queue[datetime]]::new()
function Confirm-Offline([string]$password) {
    if (!$deviceState.offlineUnlock) { throw '尚未同步离线密码，请连接服务器。' }
    $now = [datetime]::UtcNow
    while ($script:failures.Count -and $script:failures.Peek() -le $now.AddMinutes(-1)) { [void]$script:failures.Dequeue() }
    if ($script:failures.Count -ge 8) { throw '尝试过于频繁，请稍后再试' }
    Add-Type -AssemblyName System.Security
    $blob = Convert-HexBytes $deviceState.offlineUnlock
    $raw = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, 'CurrentUser')
    $v = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
    $salt = Convert-HexBytes $v.salt
    $expected = Convert-HexBytes $v.digest
    if ($salt.Length -ne 16 -or $expected.Length -ne 32 -or $v.iterations -lt 1 -or $v.iterations -gt 2000000) { throw '离线数据无效' }
    $kdf = [Security.Cryptography.Rfc2898DeriveBytes]::new($password, $salt, [int]$v.iterations, [Security.Cryptography.HashAlgorithmName]::SHA256)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = $sha.ComputeHash($kdf.GetBytes(32)) } finally { $kdf.Dispose(); $sha.Dispose() }
    $diff = 0
    for ($i = 0; $i -lt 32; $i++) { $diff = $diff -bor ($actual[$i] -bxor $expected[$i]) }
    if ($diff) { $script:failures.Enqueue($now); throw '密码不正确' }
    return $true
}

function Get-HttpErrorMessage($err) {
    try {
        $response = $err.Exception.Response
        if ($null -eq $response) { return $null }
        $detail = $null
        try {
            $stream = $response.GetResponseStream()
            if ($stream) {
                $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
                $text = $reader.ReadToEnd()
                try {
                    $payload = $text | ConvertFrom-Json
                    if ($payload -and $payload.detail) { $detail = [string]$payload.detail }
                } catch { }
            }
        } catch { }
        if (-not $detail) {
            $status = 0
            try { $status = [int]$response.StatusCode } catch { }
            if ($status -gt 0) { $detail = "服务器拒绝了卸载请求（HTTP $status）" } else { $detail = '服务器拒绝了卸载请求' }
        }
        return $detail
    } catch {
        return $null
    }
}

function Confirm-WithServer([string]$password) {
    $payload = @{
        deviceId = $script:DeviceId
        deviceSecret = $script:DeviceSecret
        password = $password
        action = 'uninstall'
    } | ConvertTo-Json -Compress
    $lastError = '无法连接服务器，请检查网络后重试。'
    foreach ($base in $script:ServerCandidates) {
        if (!$script:DeviceId -or !$script:DeviceSecret) { break }
        try {
            $result = Invoke-RestMethod -Uri ($base + '/api/client/action') -Method Post -ContentType 'application/json' -Body $payload -TimeoutSec 3 -MaximumRedirection 0 -ErrorAction Stop
            if ($result -and $result.ok) { return $true }
            throw $lastError
        } catch {
            if ($_.Exception.Message -eq $lastError) { throw }
            $detail = Get-HttpErrorMessage $_
            if ($detail) { throw $detail }
            continue
        }
    }
    return Confirm-Offline $password
}

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="卸载 iLock 学生端" Width="460" SizeToContent="Height"
        WindowStartupLocation="CenterScreen" ResizeMode="NoResize" Topmost="True"
        Background="#FEF7FF" Foreground="#1D1B20" FontFamily="Microsoft YaHei UI"
        UseLayoutRounding="True" SnapsToDevicePixels="True">
  <Window.Resources>
    <Style x:Key="RoundButton" TargetType="Button">
      <Setter Property="Height" Value="40"/>
      <Setter Property="Padding" Value="18,0"/>
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="FontSize" Value="14"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Surface" Background="{TemplateBinding Background}" CornerRadius="20" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="Surface" Property="Opacity" Value="0.45"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <StackPanel Margin="28,26,28,24">
    <TextBlock Text="卸载 iLock 学生端" FontSize="24" FontWeight="SemiBold" Foreground="#1D1B20"/>
    <TextBlock Margin="0,8,0,0" TextWrapping="Wrap" FontSize="13" LineHeight="20" Foreground="#49454F"
               Text="卸载前需要输入当前锁屏密码。卸载后，这台学生机将不再受老师控制。"/>
    <TextBlock Margin="0,20,0,6" Text="当前锁屏密码" FontSize="12" FontWeight="SemiBold" Foreground="#49454F"/>
    <PasswordBox x:Name="PasswordInput" Height="42" FontSize="18" MaxLength="64" Padding="10,6"
                 BorderBrush="#79747E" BorderThickness="1" Background="White"/>
    <TextBlock x:Name="ErrorText" Margin="0,8,0,0" MinHeight="20" TextWrapping="Wrap" FontSize="12" LineHeight="18" Foreground="#B3261E"/>
    <TextBlock x:Name="StatusText" Margin="0,2,0,0" MinHeight="18" TextWrapping="Wrap" FontSize="12" Foreground="#6750A4"/>
    <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,16,0,0">
      <Button x:Name="CancelButton" Content="取消" Width="88" Margin="0,0,10,0" IsCancel="True"
              Style="{StaticResource RoundButton}" Background="#E8DEF8" Foreground="#1D192B"/>
      <Button x:Name="ConfirmButton" Content="卸载" Width="104" IsDefault="True"
              Style="{StaticResource RoundButton}" Background="#B3261E" Foreground="White"/>
    </StackPanel>
  </StackPanel>
</Window>
"@
$reader = New-Object System.Xml.XmlNodeReader $xaml
$script:Window = [Windows.Markup.XamlReader]::Load($reader)
$script:PasswordInput = $script:Window.FindName('PasswordInput')
$script:ErrorText = $script:Window.FindName('ErrorText')
$script:StatusText = $script:Window.FindName('StatusText')
$script:ConfirmButton = $script:Window.FindName('ConfirmButton')
$script:CancelButton = $script:Window.FindName('CancelButton')

$script:ConfirmButton.Add_Click({
    $password = $script:PasswordInput.Password
    if ($password -notmatch '^[0-9]{4,64}$') {
        $script:ErrorText.Text = '请输入当前锁屏密码（4~64 位数字）。'
        return
    }
    $script:ErrorText.Text = ''
    $script:StatusText.Text = '正在验证锁屏密码…'
    $script:ConfirmButton.IsEnabled = $false
    $script:CancelButton.IsEnabled = $false
    try {
        [void](Confirm-WithServer -Password $password)
        $script:Window.DialogResult = $true
    } catch {
        $script:StatusText.Text = ''
        $script:ErrorText.Text = $_.Exception.Message
        $script:PasswordInput.SelectAll()
        [void]$script:PasswordInput.Focus()
        $script:ConfirmButton.IsEnabled = $true
        $script:CancelButton.IsEnabled = $true
    }
})
$script:CancelButton.Add_Click({
    $script:Window.DialogResult = $false
})
$script:Window.Add_Loaded({
    [void]$script:PasswordInput.Focus()
})

$accepted = $false
try {
    [void]$script:Window.ShowDialog()
    $accepted = ($script:Window.DialogResult -eq $true)
} catch {
    $accepted = $false
}
if (-not $accepted) {
    if ($GateOnly) { exit 1 }
    exit 0
}
}
if ($GateOnly) { exit 0 }

# The server has recorded a notify-level event before any local file is touched.
Set-Location -LiteralPath $env:TEMP
$prefix = $installDir.TrimEnd('\') + '\'
foreach ($processName in @('iLockAgent', 'iLockClient')) {
    Get-Process -Name $processName -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            if ($_.Path -and $_.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
            }
        } catch { }
    }
}
for ($i = 0; $i -lt 30; $i++) {
    $stillRunning = $false
    foreach ($processName in @('iLockAgent', 'iLockClient')) {
        foreach ($proc in @(Get-Process -Name $processName -ErrorAction SilentlyContinue)) {
            try {
                if ($proc.Path -and $proc.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $stillRunning = $true
                }
            } catch { }
        }
    }
    if (-not $stillRunning) { break }
    Start-Sleep -Milliseconds 200
}

foreach ($folderType in @('CommonPrograms', 'Programs', 'CommonDesktopDirectory', 'DesktopDirectory')) {
    try {
        $folder = [Environment]::GetFolderPath($folderType)
        if (-not $folder) { continue }
        $shortcut = Join-Path $folder 'iLock 学生端.lnk'
        if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut -Force -ErrorAction SilentlyContinue }
    } catch { }
}

foreach ($runKey in @(
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
)) {
    foreach ($valueName in @('iLockAgent', 'iLockClient')) {
        try {
            $value = Get-ItemPropertyValue -Path $runKey -Name $valueName -ErrorAction Stop
            if ($valueName -eq 'iLockClient' -or ([string]$value).ToLowerInvariant().Contains($installDir.ToLowerInvariant())) {
                Remove-ItemProperty -Path $runKey -Name $valueName -ErrorAction SilentlyContinue
            }
        } catch { }
    }
}

foreach ($uninstallKey in @(
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient',
    'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient'
)) {
    try {
        if (Test-Path $uninstallKey) { Remove-Item -Path $uninstallKey -Recurse -Force -ErrorAction SilentlyContinue }
    } catch { }
}

try {
    $appDataDir = Join-Path $originalStateDir 'iLockClient'
    if (Test-Path -LiteralPath $appDataDir) { Remove-Item -LiteralPath $appDataDir -Recurse -Force -ErrorAction SilentlyContinue }
} catch { }

$directoryRemoved = $false
try {
    Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction Stop
    $directoryRemoved = $true
} catch { }
if (-not $directoryRemoved -or (Test-Path -LiteralPath $installDir)) {
    try {
        $cleanup = '/d /c ping -n 3 127.0.0.1 >nul & rmdir /s /q "' + $installDir + '"'
        Start-Process -FilePath $env:ComSpec -ArgumentList $cleanup -WindowStyle Hidden | Out-Null
    } catch { }
}

[System.Windows.MessageBox]::Show('iLock 学生端已卸载。', $appName, 'OK', 'Information') | Out-Null
exit 0
