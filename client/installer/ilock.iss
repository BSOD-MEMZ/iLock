; iLock 学生端安装程序（Inno Setup 6）。
; 构建时由 client/scripts/pack.js 传入 PayloadDir / OutputDir / GateScript / AppVersion。
; 安装布局：versions\<version>\ 存放完整版本，根目录放置稳定启动器、更新器和
; bootstrap.json / active.json。版本更新只替换 versions 目录与 active.json。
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
#ifndef DefaultServerPort
  #define DefaultServerPort "8000"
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
LicenseFile=..\..\EULA.txt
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
UninstallDisplayIcon={app}\versions\{#AppVersion}\iLockClient.exe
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

[InstallDelete]
; Older installers put the Electron/agent payload directly in {app}. Remove
; those files after the old service was stopped; the versioned payload lives
; under versions\{version}.
Type: files; Name: "{app}\iLockAgent.exe"
Type: files; Name: "{app}\iLockClient.exe"
Type: files; Name: "{app}\iLockService.exe"
Type: files; Name: "{app}\*.dll"
Type: files; Name: "{app}\*.pak"
Type: files; Name: "{app}\*.bin"
Type: files; Name: "{app}\*.dat"
Type: files; Name: "{app}\LICENSE"
Type: files; Name: "{app}\LICENSES.chromium.html"
Type: files; Name: "{app}\version"
Type: files; Name: "{app}\vk_swiftshader_icd.json"
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}\versions\{#AppVersion}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#PayloadDir}\iLockLauncher.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PayloadDir}\iLockUpdater.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PayloadDir}\iLockUpdater.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PayloadDir}\iLockService.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#OutputDir}\active.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#GateScript}"; DestDir: "{app}"; DestName: "uninstall.ps1"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\iLock 学生端"; Filename: "{app}\iLockLauncher.exe"; Parameters: "--settings"; WorkingDir: "{app}"; IconFilename: "{app}\versions\{#AppVersion}\iLockClient.exe"; Comment: "iLock 学生端"
Name: "{autodesktop}\iLock 学生端"; Filename: "{app}\iLockLauncher.exe"; Parameters: "--settings"; WorkingDir: "{app}"; IconFilename: "{app}\versions\{#AppVersion}\iLockClient.exe"; Comment: "iLock 学生端"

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
Root: HKA; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "iLockAgent"; ValueData: """{app}\iLockLauncher.exe"""; Flags: uninsdeletevalue

[Run]
Filename: "{app}\iLockService.exe"; Parameters: "--install"; Flags: runhidden waituntilterminated; Check: IsAdminInstallMode
Filename: "{app}\iLockLauncher.exe"; Flags: nowait skipifsilent runasoriginaluser

[UninstallDelete]
Type: filesandordirs; Name: "{userappdata}\iLockClient"
Type: filesandordirs; Name: "{localappdata}\iLockClient"

[Code]
var
  ConfigPage: TInputQueryWizardPage;
  BootstrapFile: String;
  ExistingBootstrap: String;
  ExistingServerUrl: String;

function JsonEscape(const Value: String): String;
var
  I, Code: Integer;
  C: Char;
begin
  Result := '';
  for I := 1 to Length(Value) do
  begin
    C := Value[I];
    Code := Ord(C);
    if C = '"' then
      Result := Result + '\"'
    else if C = '\' then
      Result := Result + '\\'
    else if Code = 8 then
      Result := Result + '\b'
    else if Code = 9 then
      Result := Result + '\t'
    else if Code = 10 then
      Result := Result + '\n'
    else if Code = 12 then
      Result := Result + '\f'
    else if Code = 13 then
      Result := Result + '\r'
    else if Code < 32 then
      Result := Result + ' '
    else
      Result := Result + C;
  end;
end;

function ReadJsonString(const Data: String; var Position: Integer): String;
var
  C: Char;
  Code: Integer;
begin
  Result := '';
  if (Position > Length(Data)) or (Data[Position] <> '"') then
    Exit;
  Inc(Position);
  while Position <= Length(Data) do
  begin
    C := Data[Position];
    Inc(Position);
    if C = '"' then
      Exit;
    if C = '\' then
    begin
      if Position > Length(Data) then
        Exit;
      C := Data[Position];
      Inc(Position);
      case C of
        'n': Result := Result + Chr(10);
        'r': Result := Result + Chr(13);
        't': Result := Result + Chr(9);
        'b': Result := Result + Chr(8);
        'f': Result := Result + Chr(12);
        'u':
          begin
            if Position + 3 <= Length(Data) then
            begin
              Code := StrToIntDef('$' + Copy(Data, Position, 4), 0);
              if Code > 0 then
                Result := Result + Chr(Code);
              Position := Position + 4;
            end;
          end;
      else
        Result := Result + C;
      end;
    end
    else
      Result := Result + C;
  end;
end;

function JsonStringValue(const Data, Key: String; out Value: String): Boolean;
var
  Position: Integer;
  Literal: String;
begin
  Result := False;
  Value := '';
  Literal := '"' + Key + '"';
  Position := Pos(Literal, Data);
  if Position = 0 then
    Exit;
  Position := Position + Length(Literal);
  while (Position <= Length(Data)) and (Data[Position] <= ' ') do
    Inc(Position);
  if (Position > Length(Data)) or (Data[Position] <> ':') then
    Exit;
  Inc(Position);
  while (Position <= Length(Data)) and (Data[Position] <= ' ') do
    Inc(Position);
  if (Position > Length(Data)) or (Data[Position] <> '"') then
    Exit;
  Value := ReadJsonString(Data, Position);
  Result := True;
end;

function ReadJsonStringArray(const Data, Key: String): TArrayOfString;
var
  Position: Integer;
  Literal: String;
  Value: String;
begin
  SetArrayLength(Result, 0);
  Literal := '"' + Key + '"';
  Position := Pos(Literal, Data);
  if Position = 0 then
    Exit;
  Position := Position + Length(Literal);
  while (Position <= Length(Data)) and (Data[Position] <= ' ') do
    Inc(Position);
  if (Position > Length(Data)) or (Data[Position] <> ':') then
    Exit;
  Inc(Position);
  while (Position <= Length(Data)) and (Data[Position] <= ' ') do
    Inc(Position);
  if (Position > Length(Data)) or (Data[Position] <> '[') then
    Exit;
  Inc(Position);
  while Position <= Length(Data) do
  begin
    while (Position <= Length(Data)) and (Data[Position] <= ' ') do
      Inc(Position);
    if Position > Length(Data) then
      Exit;
    if Data[Position] = ']' then
      Exit;
    if Data[Position] = ',' then
    begin
      Inc(Position);
      Continue;
    end;
    if Data[Position] <> '"' then
      Exit;
    Value := ReadJsonString(Data, Position);
    if Value <> '' then
    begin
      SetArrayLength(Result, GetArrayLength(Result) + 1);
      Result[GetArrayLength(Result) - 1] := Value;
    end;
  end;
end;

function NormalizeServerUrl(const Raw: String): String;
var
  S: String;
  SchemePos, SlashPos: Integer;
  Rest, Authority: String;
begin
  S := Trim(Raw);
  while (Length(S) > 0) and (S[Length(S)] = '/') do
    Delete(S, Length(S), 1);
  if S = '' then
  begin
    Result := '';
    Exit;
  end;
  if Pos('://', S) = 0 then
    S := 'http://' + S;
  SchemePos := Pos('://', S);
  Rest := Copy(S, SchemePos + 3, MaxInt);
  SlashPos := Pos('/', Rest);
  if SlashPos > 0 then
    Authority := Copy(Rest, 1, SlashPos - 1)
  else
    Authority := Rest;
  if (LowerCase(Copy(S, 1, 7)) = 'http://') and (Pos(':', Authority) = 0) then
    S := Copy(S, 1, SchemePos + 2) + Authority + ':' + '{#DefaultServerPort}' +
      Copy(Rest, Length(Authority) + 1, MaxInt);
  Result := S;
end;

function ValidServerUrl(const Url: String): Boolean;
var
  Scheme: String;
  Rest: String;
  SlashPos: Integer;
begin
  Result := False;
  if Url = '' then
  begin
    Result := True;
    Exit;
  end;
  if (Pos(' ', Url) > 0) or (Pos(Chr(9), Url) > 0) or (Pos(Chr(13), Url) > 0) or (Pos(Chr(10), Url) > 0) then
    Exit;
  if Pos('://', Url) = 0 then
    Exit;
  Scheme := LowerCase(Copy(Url, 1, Pos('://', Url) + 2));
  if (Scheme <> 'http://') and (Scheme <> 'https://') then
    Exit;
  Rest := Copy(Url, Length(Scheme) + 1, MaxInt);
  SlashPos := Pos('/', Rest);
  if SlashPos > 0 then
    Rest := Copy(Rest, 1, SlashPos - 1);
  Result := Rest <> '';
end;

procedure EnsureBootstrapLoaded;
var
  Lines: TArrayOfString;
  I: Integer;
begin
  if BootstrapFile = '' then
    BootstrapFile := ExpandConstant('{app}\bootstrap.json');
  if (ExistingBootstrap = '') and FileExists(BootstrapFile) then
  begin
    if LoadStringsFromFile(BootstrapFile, Lines) then
      for I := 0 to GetArrayLength(Lines) - 1 do
        ExistingBootstrap := ExistingBootstrap + Lines[I];
    JsonStringValue(ExistingBootstrap, 'serverUrl', ExistingServerUrl);
  end;
end;

procedure InitializeWizard;
var
  NameValue: String;
begin
  // {app} is not expandable yet during InitializeWizard; the directory edit
  // already holds the target chosen by /DIR or the default path.
  BootstrapFile := '';
  if WizardForm.DirEdit.Text <> '' then
    BootstrapFile := AddBackslash(WizardForm.DirEdit.Text) + 'bootstrap.json';
  ExistingBootstrap := '';
  ExistingServerUrl := '';
  if BootstrapFile <> '' then
    EnsureBootstrapLoaded();

  ConfigPage := CreateInputQueryPage(wpWelcome, '欢迎使用 iLock 学生端',
    '配置这台学生机', '设置学生机名称和教师机地址；服务器 IP 留空则自动发现。');
  ConfigPage.Add('机器名称', False);
  ConfigPage.Add('服务器 IP（可留空）', False);

  NameValue := ExpandConstant('{param:MACHINENAME|}');
  if NameValue = '' then
  begin
    if not JsonStringValue(ExistingBootstrap, 'deviceName', NameValue) then
      NameValue := '';
  end;
  if NameValue = '' then
    NameValue := GetComputerNameString;
  ConfigPage.Values[0] := NameValue;

  JsonStringValue(ExistingBootstrap, 'serverUrl', ExistingServerUrl);
  NameValue := ExpandConstant('{param:SERVERIP|}');
  if NameValue = '' then
    NameValue := ExistingServerUrl;
  ConfigPage.Values[1] := NameValue;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  NameValue, ServerValue: String;
begin
  Result := True;
  if CurPageID <> ConfigPage.ID then
    Exit;
  NameValue := Trim(ConfigPage.Values[0]);
  if NameValue = '' then
  begin
    MsgBox('请填写机器名称。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  if Length(NameValue) > 80 then
  begin
    MsgBox('机器名称不能超过 80 个字符。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
  ServerValue := Trim(ConfigPage.Values[1]);
  if ServerValue <> '' then
  begin
    ServerValue := NormalizeServerUrl(ServerValue);
    if not ValidServerUrl(ServerValue) then
    begin
      MsgBox('服务器 IP 格式无效。请输入例如 192.168.1.10 或 http://192.168.1.10:8000。',
        mbError, MB_OK);
      Result := False;
      Exit;
    end;
  end;
end;

function AppendUniqueUrl(const Url: String; const List: TArrayOfString): TArrayOfString;
var
  I: Integer;
begin
  SetArrayLength(Result, GetArrayLength(List) + 1);
  for I := 0 to GetArrayLength(List) - 1 do
    Result[I] := List[I];
  Result[GetArrayLength(List)] := Url;
end;

function UrlInList(const Url: String; const List: TArrayOfString): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 0 to GetArrayLength(List) - 1 do
    if LowerCase(List[I]) = LowerCase(Url) then
    begin
      Result := True;
      Exit;
    end;
end;

procedure WriteInstallerConfig;
var
  NameValue, ServerValue, Data: String;
  OldUrls, SelectedUrls: TArrayOfString;
  Lines: TArrayOfString;
  I: Integer;
  ShouldWrite: Boolean;
begin
  EnsureBootstrapLoaded();
  NameValue := '';
  ServerValue := '';
  if not WizardSilent then
  begin
    NameValue := Trim(ConfigPage.Values[0]);
    ServerValue := NormalizeServerUrl(Trim(ConfigPage.Values[1]));
    ShouldWrite := True;
  end
  else
  begin
    NameValue := Trim(ExpandConstant('{param:MACHINENAME|}'));
    ServerValue := NormalizeServerUrl(Trim(ExpandConstant('{param:SERVERIP|}')));
    ShouldWrite := (NameValue <> '') or (ServerValue <> '') or not FileExists(BootstrapFile);
    if (NameValue = '') and (ServerValue = '') then
      NameValue := GetComputerNameString;
  end;
  if not ShouldWrite then
    Exit;
  if NameValue = '' then
    NameValue := GetComputerNameString;
  if ServerValue <> '' then
  begin
    if not ValidServerUrl(ServerValue) then
    begin
      MsgBox('服务器 IP 格式无效，已保留自动发现。', mbInformation, MB_OK);
      ServerValue := '';
    end;
  end;

  SetArrayLength(SelectedUrls, 0);
  if ServerValue <> '' then
  begin
    SetArrayLength(SelectedUrls, 1);
    SelectedUrls[0] := ServerValue;
    // An unchanged primary address keeps the other known addresses of the
    // same server (for example addresses learned from discovery).
    if LowerCase(ServerValue) = LowerCase(ExistingServerUrl) then
    begin
      OldUrls := ReadJsonStringArray(ExistingBootstrap, 'serverUrls');
      for I := 0 to GetArrayLength(OldUrls) - 1 do
        if (OldUrls[I] <> '') and not UrlInList(OldUrls[I], SelectedUrls) then
          SelectedUrls := AppendUniqueUrl(OldUrls[I], SelectedUrls);
    end;
  end;

  Data := '{"deviceName":"' + JsonEscape(NameValue) + '"';
  if ServerValue <> '' then
  begin
    Data := Data + ',"serverUrl":"' + JsonEscape(ServerValue) + '","serverUrls":[';
    for I := 0 to GetArrayLength(SelectedUrls) - 1 do
    begin
      if I > 0 then
        Data := Data + ',';
      Data := Data + '"' + JsonEscape(SelectedUrls[I]) + '"';
    end;
    Data := Data + ']';
  end;
  Data := Data + '}';

  SetArrayLength(Lines, 1);
  Lines[0] := Data;
  if not SaveStringsToUTF8FileWithoutBOM(BootstrapFile, Lines, False) then
    MsgBox('无法写入 ' + BootstrapFile + '，学生机可能无法保存本次配置。', mbError, MB_OK);
end;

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
  end
  else if CurStep = ssPostInstall then
    WriteInstallerConfig();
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
