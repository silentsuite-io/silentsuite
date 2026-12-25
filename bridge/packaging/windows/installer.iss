; Windows installer for the SilentSuite Bridge desktop app (#171), built with Inno Setup 6.7.
;
;   ISCC /DAppVersion=<version> /DSourceRoot=<dir> /O<out> /F<name> installer.iss
;
; SourceRoot holds the unchanged PyInstaller folder "SilentSuite Bridge", NOTICES,
; SOURCE.txt, BUILD-INFO.json and README-dev-build.txt. The app goes into this user's Programs folder, which needs no administrator
; rights and is the place desktop_autostart.py accepts for start at sign-in.

#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef SourceRoot
  #error SourceRoot is required
#endif
#define AppName "SilentSuite Bridge"
#define AppExe "SilentSuite Bridge.exe"
; The same entry the app's own setting writes (desktop_autostart.DESKTOP_RUN_VALUE).
#define RunKey "Software\Microsoft\Windows\CurrentVersion\Run"
#define RunValue "SilentSuiteBridgeDesktop"

[Setup]
; Never change AppId: Windows uses it to recognise an update.
AppId={{40CB4181-4C08-4825-BDCA-A36988DB2A56}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName}
; Windows wants numbers only, without "-beta".
VersionInfoVersion={#Copy(AppVersion, 1, Pos("-", AppVersion + "-") - 1)}
AppPublisher=SilentSuite
AppPublisherURL=https://silentsuite.io
AppSupportURL=https://docs.silentsuite.io
DefaultDirName={localappdata}\Programs\{#AppName}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DisableWelcomePage=yes
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableFinishedPage=yes
; The code below closes the app. The dialog Inno would show has nothing to choose.
CloseApplications=no
WizardStyle=modern dynamic
WizardSmallImageFile=wizard.png
WizardSmallImageFileDynamicDark=wizard.png
SetupIconFile=silentsuite-bridge.ico
UninstallDisplayIcon={app}\{#AppExe}
Compression=lzma2/max
SolidCompression=yes

[Tasks]
; Only on the first installation: later the app's own setting decides.
Name: startup; Description: "Start automatically when I sign in to Windows"; Check: IsFirstInstall

[Messages]
WizardSelectTasks=Install {#AppName}
SelectTasksDesc=
SelectTasksLabel2=Your calendar and contacts apps can only sync while the Bridge is running.

[InstallDelete]
Type: filesandordirs; Name: "{app}\_internal"
Type: filesandordirs; Name: "{app}\NOTICES"

[Files]
Source: "{#SourceRoot}\{#AppName}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#SourceRoot}\NOTICES\*"; DestDir: "{app}\NOTICES"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#SourceRoot}\SOURCE.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceRoot}\BUILD-INFO.json"; DestDir: "{app}"; Flags: ignoreversion
; Carries the notice that this app uses Qt under the LGPL.
Source: "{#SourceRoot}\README-dev-build.txt"; DestDir: "{app}"; DestName: "README.txt"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"

[Registry]
Root: HKCU; Subkey: "{#RunKey}"; ValueType: string; ValueName: "{#RunValue}"; ValueData: """{app}\{#AppExe}"" --background"; Tasks: startup
; Removed on uninstall, whoever wrote it.
Root: HKCU; Subkey: "{#RunKey}"; ValueType: none; ValueName: "{#RunValue}"; Flags: dontcreatekey uninsdeletevalue

[Run]
Filename: "{app}\{#AppExe}"; Flags: nowait skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\_internal"

[Code]
function IsFirstInstall: Boolean;
begin
  Result := not FileExists(ExpandConstant('{localappdata}\Programs\{#AppName}\{#AppExe}'));
end;

{ Windows refuses to open the file of a running program for writing. }
function InUse(FileName: String): Boolean;
var
  Stream: TFileStream;
begin
  Result := False;
  if not FileExists(FileName) then
    Exit;
  try
    Stream := TFileStream.Create(FileName, fmOpenReadWrite);
    Stream.Free;
  except
    Result := True;
  end;
end;

{ The Qt helper stops by itself shortly after the app. }
function BridgeRunning: Boolean;
var
  Folder: String;
begin
  Folder := ExpandConstant('{localappdata}\Programs\{#AppName}\');
  Result := InUse(Folder + '{#AppExe}') or InUse(Folder + '_internal\PySide6\QtWebEngineProcess.exe');
end;

procedure EndBridge(Force: String);
var
  Code: Integer;
begin
  Exec(ExpandConstant('{cmd}'), '/C taskkill ' + Force + ' /FI "IMAGENAME eq {#AppExe}" /FI "USERNAME eq %USERNAME%"',
    '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

{ Asks the window to close first. That only hides it while start at sign-in is on, so a
  copy still running after five seconds is ended. Its sync resumes at the next start.
  Never add /T: a browser opened from a link in the app is a child process too. }
function StopBridge: Boolean;
var
  I: Integer;
begin
  for I := 0 to 39 do
  begin
    Result := not BridgeRunning;
    if Result then
      Exit;
    if I = 0 then
      EndBridge('')
    else if I >= 10 then
      EndBridge('/F');
    Sleep(500);
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpSelectTasks then
    WizardForm.NextButton.Caption := SetupMessage(msgButtonInstall);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not StopBridge then
    Result := 'SilentSuite Bridge is still running. Quit it, then try again.';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usUninstall) and not StopBridge then
  begin
    SuppressibleMsgBox('SilentSuite Bridge is still running. Quit it, then try again.', mbError, MB_OK, IDOK);
    Abort;
  end;
end;
