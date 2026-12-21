; iLock 学生端安装程序（Inno Setup 6）。
; 构建时由 client/scripts/pack.js 传入 PayloadDir / OutputDir / GateScript / AppVersion。
#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef PayloadDir
  #define PayloadDir "..\dist\iLockClient-win32-x64"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef GateScript
  #define GateScript "..\..\server\ilock_server\uninstall.ps1"
#endif
#ifndef IconFile
  #define IconFile "..\src\renderer\icon.ico"
#endif

[Setup]
AppId={{EAAD68C0-4683-4FAB-BD18-280A1618E41F}
AppName=iLock 学生端
AppVersion={#AppVersion}
AppVerName=iLock 学生端 {#AppVersion}
AppPublisher=iLock
VersionInfoCompany=iLock
VersionInfoProductName=iLock 学生端
VersionInfoDescription=iLock 学生端安装程序
VersionInfoVersion={#AppVersion}.0
DefaultDirName={autopf}\iLockClient
DefaultGroupName=iLock 学生端
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableWelcomePage=yes
DisableReadyPage=yes
DisableFinishedPage=yes
PrivilegesRequired=admin
PrivilegesRequiredOverridesAllowed=commandline
UsePreviousAppDir=no
OutputDir={#OutputDir}
OutputBaseFilename=iLockSetup
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\iLockAgent.exe
UninstallDisplayName=iLock 学生端
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#GateScript}"; DestDir: "{app}"; DestName: "uninstall.ps1"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\iLock 学生端"; Filename: "{app}\iLockAgent.exe"; Parameters: "--settings"; WorkingDir: "{app}"; IconFilename: "{app}\iLockAgent.exe"; Comment: "iLock 学生端"
Name: "{autodesktop}\iLock 学生端"; Filename: "{app}\iLockAgent.exe"; Parameters: "--settings"; WorkingDir: "{app}"; IconFilename: "{app}\iLockAgent.exe"; Comment: "iLock 学生端"

[Registry]
; Remove launch entries and the uninstall registration of the old
; PowerShell-installed client before registering this installation.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "iLockAgent"; Flags: deletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "iLockClient"; Flags: deletevalue
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "iLockAgent"; Flags: deletevalue; Check: IsAdminInstallMode
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "iLockClient"; Flags: deletevalue; Check: IsAdminInstallMode
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient"; Flags: deletekey
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient"; Flags: deletekey; Check: IsAdminInstallMode
Root: HKCU; Subkey: "Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient"; Flags: deletekey
Root: HKLM; Subkey: "Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\iLockClient"; Flags: deletekey; Check: IsAdminInstallMode
Root: HKA; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "iLockAgent"; ValueData: """{app}\iLockAgent.exe"""; Flags: uninsdeletevalue

[Run]
Filename: "{app}\iLockService.exe"; Parameters: "--install"; Flags: runhidden waituntilterminated; Check: IsAdminInstallMode
Filename: "{app}\iLockAgent.exe"; Flags: nowait skipifsilent runasoriginaluser

[UninstallDelete]
Type: filesandordirs; Name: "{userappdata}\iLockClient"
Type: filesandordirs; Name: "{localappdata}\iLockClient"

[Code]
function KillILockProcesses(): Boolean;
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'),
       '/F /IM iLockAgent.exe /IM iLockClient.exe',
       '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := True;
end;

procedure StopILockService();
var
  ResultCode: Integer;
  Helper: String;
begin
  Helper := ExpandConstant('{app}\iLockService.exe');
  if FileExists(Helper) then
    Exec(Helper, '--uninstall', '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
  else if RegKeyExists(HKLM, 'SYSTEM\CurrentControlSet\Services\iLockService') then
  begin
    Exec(ExpandConstant('{sys}\sc.exe'), 'stop iLockService', '', SW_HIDE,
         ewWaitUntilTerminated, ResultCode);
    Sleep(1500);
    Exec(ExpandConstant('{sys}\sc.exe'), 'delete iLockService', '', SW_HIDE,
         ewWaitUntilTerminated, ResultCode);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    if IsAdminInstallMode then StopILockService();
    KillILockProcesses();
  end;
end;

function InitializeUninstall(): Boolean;
var
  ResultCode: Integer;
  GateScript: String;
begin
  GateScript := ExpandConstant('{app}\uninstall.ps1');
  if not FileExists(GateScript) then
  begin
    MsgBox('找不到卸载验证程序，无法卸载 iLock 学生端。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
              '-NoProfile -ExecutionPolicy Bypass -File "' + GateScript + '" -GateOnly',
              '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    MsgBox('无法启动卸载验证程序。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  if ResultCode <> 0 then
  begin
    Result := False;
    Exit;
  end;
  StopILockService();
  KillILockProcesses();
  Result := True;
end;
