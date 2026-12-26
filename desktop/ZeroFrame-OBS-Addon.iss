; Optional add-on for PCs without OBS. It fetches the official OBS Studio from the OBS project and puts it in a folder
; of its own. OBS itself is not in this file. ZeroFrame finds it through obs-path.txt and sets it up in its guide.
#ifndef ObsVersion
  #define ObsVersion "33.0.3"
#endif
#ifndef ObsSha256
  #define ObsSha256 "18a68c325adbda6f6082d5281021a8d1e35a6432842800618e8690b71925c107"
#endif
#ifndef ObsZipSize
  #define ObsZipSize "235774237"
#endif
#ifndef OutputDir
  #define OutputDir "..\release\ZeroFrame-Dist"
#endif

[Setup]
AppId={{5B0C2D1E-6A35-4C0B-9C0D-3F1B7A2E9A10}
AppName=OBS for ZeroFrame
AppVersion={#ObsVersion}
AppVerName=OBS for ZeroFrame {#ObsVersion}
DefaultDirName={localappdata}\ZeroFrame\obs
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ArchiveExtraction=full
OutputDir={#OutputDir}
OutputBaseFilename=ZeroFrame-OBS-Addon-{#ObsVersion}
SetupIconFile=ZeroFrame.ico
UninstallDisplayIcon={app}\bin\64bit\obs64.exe
ExtraDiskSpaceRequired=700000000
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel1=OBS for ZeroFrame
WelcomeLabel2=ZeroFrame records with OBS Studio. This downloads it from the OBS project (225 MB) and keeps it in a folder of its own.%n%nYou only need this if OBS is not on this PC yet.
FinishedLabel=OBS is ready. Open ZeroFrame and follow its setup guide: it finds this OBS by itself.

[Files]
Source: "https://github.com/obsproject/obs-studio/releases/download/{#ObsVersion}/OBS-Studio-{#ObsVersion}-Windows-x64.zip"; DestDir: "{app}"; DestName: "obs.zip"; ExternalSize: {#ObsZipSize}; Hash: "{#ObsSha256}"; Flags: external download extractarchive recursesubdirs createallsubdirs ignoreversion

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Code]
function PathFile: String;
begin
  Result := ExpandConstant('{localappdata}\ZeroFrame\obs-path.txt');
end;

function OtherObs: Boolean;
var
  Dir: String;
begin
  Result := FileExists(ExpandConstant('{commonpf64}\obs-studio\bin\64bit\obs64.exe'))
    or FileExists(ExpandConstant('{commonpf32}\Steam\steamapps\common\OBS Studio\bin\64bit\obs64.exe'))
    or (RegQueryStringValue(HKLM64, 'SOFTWARE\OBS Studio', '', Dir) and FileExists(Dir + '\bin\64bit\obs64.exe'))
    or (RegQueryStringValue(HKLM32, 'SOFTWARE\OBS Studio', '', Dir) and FileExists(Dir + '\bin\64bit\obs64.exe'));
end;

function InitializeSetup: Boolean;
begin
  Result := (ExpandConstant('{param:EVENWITHOBS|0}') = '1') or not OtherObs;
  if not Result then
    SuppressibleMsgBox('OBS Studio is already on this PC, and ZeroFrame works with it. You do not need this add-on.', mbInformation, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Config: String;
begin
  if CurStep <> ssPostInstall then Exit;
  { Settings stay in this folder, and the first start asks nothing. ZeroFrame switches the connection on itself. }
  SaveStringToFile(ExpandConstant('{app}\portable_mode.txt'), '', False);
  Config := ExpandConstant('{app}\config\obs-studio');
  ForceDirectories(Config);
  if not FileExists(Config + '\user.ini') then
    SaveStringToFile(Config + '\user.ini', '[General]' + #13#10 + 'FirstRun=true' + #13#10, False);
  if not FileExists(Config + '\global.ini') then
    SaveStringToFile(Config + '\global.ini', '[General]' + #13#10 + 'FirstRun=true' + #13#10 + 'EnableAutoUpdates=false' + #13#10, False);
  SaveStringToFile(PathFile, ExpandConstant('{app}\bin\64bit\obs64.exe'), False);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Known: AnsiString;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  if LoadStringFromFile(PathFile, Known) and (Pos(Lowercase(ExpandConstant('{app}')), Lowercase(String(Known))) = 1) then
    DeleteFile(PathFile);
end;
