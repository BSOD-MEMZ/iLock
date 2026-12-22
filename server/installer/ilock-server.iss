; iLock 管理端安装程序（Inno Setup 6）。
; 由 server/scripts/pack.ps1 传入 PayloadDir / OutputDir / AppVersion / IconFile。
; 安装内容：便携 Python 运行时、版本化服务端代码（releases\<version>\app）和
; iLockServerLauncher（开机自启服务，负责版本切换与失败回滚）。
; 安装后创建管理面板快捷方式（http://127.0.0.1:8000/）。
#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef PayloadDir
  #define PayloadDir "..\dist\iLockServer"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef IconFile
  #define IconFile "..\..\client\src\renderer\icon.ico"
#endif
#ifndef AppPort
  #define AppPort "8000"
#endif

#define AppName "iLock 管理端"
#define ServiceExe "iLockServerLauncher.exe"

[Setup]
AppId={{6C2F1B70-2C9E-4B5A-9E2A-3F5D7C1A8B44}
AppName=iLock 管理端
AppVersion={#AppVersion}
AppVerName=iLock 管理端 {#AppVersion}
AppPublisher=iLock
VersionInfoCompany=iLock
VersionInfoProductName=iLock 管理端
VersionInfoDescription=iLock 管理端安装程序
VersionInfoVersion={#AppVersion}.0
DefaultDirName={autopf}\iLockServer
DefaultGroupName=iLock 管理端
LicenseFile=..\..\EULA.txt
DisableDirPage=no
DisableProgramGroupPage=yes
DisableWelcomePage=no
DisableReadyPage=no
PrivilegesRequired=admin
UsePreviousAppDir=yes
OutputDir={#OutputDir}
OutputBaseFilename=iLockServerSetup
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\{#ServiceExe}
UninstallDisplayName=iLock 管理端
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no
RestartApplications=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
Name: "{app}\data"; Permissions: users-modify
Name: "{app}\data\downloads"; Permissions: users-modify

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: checkedonce

[Icons]
Name: "{group}\iLock 管理面板"; Filename: "http://127.0.0.1:{#AppPort}/"; IconFilename: "{app}\iLock.ico"; Comment: "打开 iLock 管理面板"
Name: "{autodesktop}\iLock 管理面板"; Filename: "http://127.0.0.1:{#AppPort}/"; IconFilename: "{app}\iLock.ico"; Comment: "打开 iLock 管理面板"; Tasks: desktopicon

[Run]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""iLock Server Panel (TCP {#AppPort})"""; Flags: runhidden waituntilterminated
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""iLock Server Panel (TCP {#AppPort})"" dir=in action=allow protocol=TCP localport={#AppPort}"; Flags: runhidden waituntilterminated
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""iLock LAN Discovery (UDP 47800)"""; Flags: runhidden waituntilterminated
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""iLock LAN Discovery (UDP 47800)"" dir=in action=allow protocol=UDP localport=47800"; Flags: runhidden waituntilterminated
Filename: "{app}\{#ServiceExe}"; Parameters: "--install"; StatusMsg: "正在注册并启动 iLock 服务端..."; Flags: runhidden waituntilterminated
Filename: "http://127.0.0.1:{#AppPort}/"; Flags: postinstall shellexec nowait skipifsilent; Description: "打开 iLock 管理面板"

[UninstallRun]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""iLock Server Panel (TCP {#AppPort})"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveServerPanelFirewallRule"
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""iLock LAN Discovery (UDP 47800)"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveServerDiscoveryFirewallRule"

[Code]
procedure StopServerService();
var
  ResultCode: Integer;
  Helper: String;
begin
  Helper := ExpandConstant('{app}\{#ServiceExe}');
  if FileExists(Helper) then
    Exec(Helper, '--uninstall', '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
  else
  begin
    // Older installations registered iLockServerService.exe.
    Helper := ExpandConstant('{app}\iLockServerService.exe');
    if FileExists(Helper) then
      Exec(Helper, '--uninstall', '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
    else if RegKeyExists(HKLM, 'SYSTEM\CurrentControlSet\Services\iLockServer') then
    begin
      Exec(ExpandConstant('{sys}\sc.exe'), 'stop iLockServer', '', SW_HIDE,
           ewWaitUntilTerminated, ResultCode);
      Sleep(1500);
      Exec(ExpandConstant('{sys}\sc.exe'), 'delete iLockServer', '', SW_HIDE,
           ewWaitUntilTerminated, ResultCode);
    end;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  // Upgrades must release the running service and its Python files before
  // [Files] replaces them; [Run] registers the new service afterwards.
  if CurStep = ssInstall then
    StopServerService();
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopServerService();
end;
