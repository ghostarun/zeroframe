; ZeroFrame Friends Beta Installer (Inno Setup 6/7)
; Zero dev-tool dependencies: bundles self-contained .NET 11 ZeroFrame.exe,
; portable node.exe, prod controller + studio/dist, ffmpeg/ffprobe, WinRT OCR worker & OBS profiles.
; Clean uninstaller strictly preserves clips & SQLite DB in %LOCALAPPDATA%\ZeroFrame and Videos\ZeroFrame.

#ifndef AppVersion
  #define AppVersion "10.3.2"
#endif
#ifndef StageDir
  #define StageDir "..\release\ZeroFrame-Stage"
#endif
#ifndef OutputDir
  #define OutputDir "..\release\ZeroFrame-Dist"
#endif

[Setup]
AppId={{8E9A71B4-4F0E-4A31-9B17-0F2C66E01944}
AppName=ZeroFrame
AppVersion={#AppVersion}
AppVerName=ZeroFrame {#AppVersion}
AppPublisher=ZeroFrame (Gaming Stack Friends Beta)
DefaultDirName={localappdata}\Programs\ZeroFrame
DefaultGroupName=ZeroFrame
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=ZeroFrame-Setup-v{#AppVersion}
SetupIconFile={#StageDir}\ZeroFrame.ico
UninstallDisplayIcon={app}\ZeroFrame.exe
UninstallDisplayName=ZeroFrame {#AppVersion}
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
ChangesAssociations=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &Desktop shortcut"; GroupDescription: "Shortcuts:"
Name: "autostart"; Description: "Start ZeroFrame minimized in the Windows tray on login"; GroupDescription: "Startup:"; Flags: unchecked

[InstallDelete]
; Wipe stale previous controller/studio/runtime files cleanly on upgrade (preserves %LOCALAPPDATA%\ZeroFrame DB & Videos\ZeroFrame clips — B13)
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime"
; Up to v8.9.3 the Start Menu shortcut was in the ZeroFrame folder, where the switch in Settings could not find it
Type: files; Name: "{group}\ZeroFrame.lnk"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; Same path as startMenuShortcutPath in controller/src/services/windowsIntegration.ts
Name: "{userprograms}\ZeroFrame"; Filename: "{app}\ZeroFrame.exe"; WorkingDir: "{app}"; IconFilename: "{app}\ZeroFrame.ico"
; Windows has no program for .md files, so the guide opens in Notepad
Name: "{group}\ZeroFrame Setup Guide"; Filename: "{sys}\notepad.exe"; Parameters: """{app}\FRIENDS-BETA-SETUP.md"""
Name: "{group}\Uninstall ZeroFrame"; Filename: "{uninstallexe}"
Name: "{userdesktop}\ZeroFrame"; Filename: "{app}\ZeroFrame.exe"; WorkingDir: "{app}"; IconFilename: "{app}\ZeroFrame.ico"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "ZeroFrame"; ValueData: """{app}\ZeroFrame.exe"" --tray"; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\ZeroFrame.exe"; Description: "Launch ZeroFrame now"; Flags: nowait postinstall skipifsilent

[Code]
function IsWebView2Installed: Boolean;
var
  Ver: String;
begin
  Result :=
    (RegQueryStringValue(HKLM64, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0')) or
    (RegQueryStringValue(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0')) or
    (RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0'));
end;

function InitializeSetup(): Boolean;
var
  ErrorCode: Integer;
begin
  Result := True;
  if (not WizardSilent) and (not IsWebView2Installed) then
  begin
    if MsgBox(
      'Microsoft Edge WebView2 Runtime was not detected on this PC.' + #13#10 +
      'Windows 11 normally includes it, and ZeroFrame uses it for its window.' + #13#10#13#10 +
      'Click YES to open Microsoft''s official WebView2 download page and continue installing ZeroFrame, or NO to continue anyway (ZeroFrame can still open in your browser).',
      mbConfirmation, MB_YESNO
    ) = IDYES then
    begin
      ShellExec('open', 'https://go.microsoft.com/fwlink/p/?LinkId=2124703', '', '', SW_SHOWNORMAL, ewNoWait, ErrorCode);
    end;
  end;
end;

// "--quit" only asks the running app to close. It first stops and files a running recording, which can take
// 30 seconds, so wait until its mutex (Program.cs) is gone. False: still running after 45 seconds.
function WaitUntilZeroFrameClosed(): Boolean;
var
  Tries: Integer;
begin
  Tries := 0;
  while CheckForMutexes('Global\ZeroFrameDesktopApp_v1') and (Tries < 180) do
  begin
    Sleep(250);
    Tries := Tries + 1;
  end;
  Sleep(800);
  Result := not CheckForMutexes('Global\ZeroFrameDesktopApp_v1');
end;

// False: it still runs, so no file may be replaced or removed. A silent run gives up after one try.
function CloseZeroFrame(ExePath: String; KnowsQuit, Silent: Boolean): Boolean;
var
  ResultCode: Integer;
begin
  Result := not CheckForMutexes('Global\ZeroFrameDesktopApp_v1');
  while not Result do
  begin
    if KnowsQuit then
    begin
      Exec(ExePath, '--quit', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
      Result := WaitUntilZeroFrameClosed();
    end;
    if Result or Silent then
      Exit;
    if MsgBox(
      'ZeroFrame is still open. It may be saving a recording or asking you something.' + #13#10#13#10 +
      'Right-click its icon next to the clock, choose "Quit ZeroFrame", and then click Retry. Nothing has been changed yet.',
      mbError, MB_RETRYCANCEL
    ) <> IDRETRY then
      Exit;
    Result := not CheckForMutexes('Global\ZeroFrameDesktopApp_v1');
  end;
end;

// A text as result stops here, before [InstallDelete] and [Files]; "Back" and "Install" try again. Silent: exit code 7.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExistingExe: String;
  MS, LS: Cardinal;
  KnowsQuit: Boolean;
begin
  Result := '';
  ExistingExe := ExpandConstant('{app}\ZeroFrame.exe');
  if FileExists(ExistingExe) then
  begin
    // P0 fix (v7.4.1): ONLY send --quit if the already-installed ZeroFrame.exe is >= v7.4.0!
    // Older builds (<= v7.3.0) do not recognize --quit and would launch the full app & hang PrepareToInstall.
    KnowsQuit := GetVersionNumbers(ExistingExe, MS, LS) and (MS >= $00070004);
    if not CloseZeroFrame(ExistingExe, KnowsQuit, WizardSilent) then
      Result := 'ZeroFrame is still open, so nothing was changed. Close ZeroFrame and try again.';
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    // Abort ends the uninstall before anything is removed.
    if not CloseZeroFrame(ExpandConstant('{app}\ZeroFrame.exe'), True, UninstallSilent) then
      Abort;
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    // Always remove HKCU startup entry even if enabled via the tray menu rather than installer task
    RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'ZeroFrame');
    if not UninstallSilent then
    begin
      MsgBox(
        'ZeroFrame has been uninstalled.' + #13#10#13#10 +
        'Your recorded clips (Videos\ZeroFrame) and match library (%LOCALAPPDATA%\ZeroFrame) were kept safe.',
        mbInformation, MB_OK
      );
    end;
  end;
end;
