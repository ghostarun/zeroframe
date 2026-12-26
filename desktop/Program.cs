using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.IO.Compression;
using System.IO.Pipes;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace ZeroFrameDesktop;

internal static class Program
{
    internal static readonly bool IsCanary =
        File.Exists(Path.Combine(AppContext.BaseDirectory, "canary.channel"))
        || string.Equals(Environment.GetEnvironmentVariable("ZEROFRAME_CHANNEL"), "canary", StringComparison.OrdinalIgnoreCase);

    private static string MutexName => IsCanary ? "Global\\ZeroFrameDesktopApp_Canary_v1" : "Global\\ZeroFrameDesktopApp_v1";
    private static string PipeName => IsCanary ? "ZeroFrameDesktopApp_Canary_IPC_v1" : "ZeroFrameDesktopApp_IPC_v1";

    [STAThread]
    private static void Main(string[] args)
    {
        bool startInTray = args.Any(a => a.Equals("--tray", StringComparison.OrdinalIgnoreCase));
        bool showWidgetOnly = args.Any(a => a.Equals("--show-widget", StringComparison.OrdinalIgnoreCase));
        bool requestQuit = args.Any(a => a.Equals("--quit", StringComparison.OrdinalIgnoreCase));

        if (requestQuit)
        {
            SignalExistingInstance("QUIT");
            return;
        }

        Mutex mutex;
        bool createdNew;
        try
        {
            mutex = new Mutex(true, MutexName, out createdNew);
        }
        catch (UnauthorizedAccessException)
        {
            // The name belongs to another Windows user who is still logged in.
            ApplicationConfiguration.Initialize();
            MessageBox.Show(
                "ZeroFrame is already open for another Windows user on this PC. Close it there first.",
                "ZeroFrame", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        using var ownMutex = mutex;
        if (!createdNew)
        {
            string command = showWidgetOnly ? "SHOW_WIDGET" : "SHOW";
            // Nobody listens: the other one is closing (it may be finishing a recording) or has only just started.
            // Ask again and again, so its window opens as soon as it listens and not half a minute later.
            var giveUp = Stopwatch.StartNew();
            bool closed = false;
            while (!closed)
            {
                if (SignalExistingInstance(command)) return;
                closed = WaitUntilClosed(ownMutex);
                if (!closed && giveUp.Elapsed > TimeSpan.FromSeconds(25)) return;
            }
        }

        ApplicationConfiguration.Initialize();
        RegisterGlobalExceptionHandlers();
        try
        {
            using var app = new ZeroFrameTrayContext(startInTray, showWidgetOnly);
            Application.Run(app);
        }
        catch (Exception ex)
        {
            LogCrash("Fatal error during startup/run", ex);
            ShowFriendlyCrashMessage();
        }
    }

    internal static string CrashLogPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "ZeroFrame",
        "zeroframe-desktop-crash.log");

    private static readonly object CrashLogLock = new();
    private static int _crashDialogShown;

    private static void RegisterGlobalExceptionHandlers()
    {
        try
        {
            // Must be set before any control is created; routes WinForms UI-thread exceptions to ThreadException
            // instead of the raw .NET "Continue / Quit" dialog.
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (_, e) =>
            {
                LogCrash("Unhandled UI-thread exception", e.Exception);
                ShowFriendlyCrashMessage();
            };
            AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            {
                LogCrash(e.IsTerminating ? "Unhandled fatal exception" : "Unhandled exception", e.ExceptionObject as Exception ?? new Exception(e.ExceptionObject?.ToString() ?? "unknown"));
                if (e.IsTerminating) ShowFriendlyCrashMessage();
            };
            TaskScheduler.UnobservedTaskException += (_, e) =>
            {
                LogCrash("Unobserved task exception", e.Exception);
                e.SetObserved();
            };
        }
        catch (Exception ex)
        {
            LogCrash("Registering exception handlers failed", ex);
        }
    }

    internal static void LogCrash(string context, Exception? ex)
    {
        try
        {
            lock (CrashLogLock)
            {
                string path = CrashLogPath;
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                if (File.Exists(path) && new FileInfo(path).Length > 512 * 1024)
                {
                    string prev = path + ".1";
                    if (File.Exists(prev)) File.Delete(prev);
                    File.Move(path, prev);
                }
                File.AppendAllText(path,
                    $"[{DateTime.UtcNow:O}] [{(IsCanary ? "canary" : "stable")}] {context}{Environment.NewLine}{ex}{Environment.NewLine}{Environment.NewLine}");
            }
        }
        catch
        {
            // logging must never throw
        }
    }

    private static void ShowFriendlyCrashMessage()
    {
        // Show at most one dialog per run so a crash loop can't spam the user
        if (Interlocked.Exchange(ref _crashDialogShown, 1) != 0) return;
        try
        {
            MessageBox.Show(
                "ZeroFrame hit an unexpected problem.\n\n" +
                "Technical details were saved to:\n" + CrashLogPath + "\n\n" +
                "If this keeps happening, please attach that file when you report the issue.",
                "ZeroFrame",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning);
        }
        catch
        {
            // nothing more we can do
        }
    }

    /// <summary>True: the other ZeroFrame is gone and this one may start.</summary>
    private static bool WaitUntilClosed(Mutex mutex)
    {
        try
        {
            return mutex.WaitOne(TimeSpan.FromMilliseconds(300));
        }
        catch (AbandonedMutexException)
        {
            return true; // it ended without letting go; the mutex is ours now
        }
    }

    private static bool SignalExistingInstance(string command)
    {
        try
        {
            using var client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out);
            client.Connect(1200);
            using var writer = new StreamWriter(client);
            writer.WriteLine(command);
            writer.Flush();
            return true;
        }
        catch
        {
            return false; // Existing instance may be exiting
        }
    }

    internal static string PipeChannel => PipeName;
}

internal sealed class ZeroFrameTrayContext : ApplicationContext
{
    private static int DefaultPort => Program.IsCanary ? 4430 : 4410; // 4412 is the phone deck, 4440 the Squad hub
    private readonly int Port;
    private readonly string BaseUrl;
    private static readonly HttpClient HealthHttp = new() { Timeout = TimeSpan.FromMilliseconds(450) };
    private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static string RunValueName => Program.IsCanary ? "ZeroFrameCanary" : "ZeroFrame";

    private readonly NotifyIcon _trayIcon;
    private readonly Icon _appIcon;
    private readonly Dictionary<string, Icon> _statusIcons = new(StringComparer.Ordinal);
    private readonly ToolStripMenuItem _statusItem;
    private string _shownTone = "";
    // Game process the controller's GameWatcher reports as active (e.g. "Overwatch.exe"); read by the
    // Studio window's foreground watcher so any ZeroFrame-detected game also triggers auto-hide-to-tray.
    private volatile string? _controllerActiveProcess;
    private readonly ToolStripMenuItem _startupItem;
    private readonly ToolStripMenuItem _micHypeItem;
    private readonly ToolStripMenuItem _gameBoostItem;
    private readonly ToolStripMenuItem _notRecordingAlertItem;
    private readonly ToolStripMenuItem _widgetItem;
    private bool _pendingArmBalloonActive;
    private DateTime _pendingArmBalloonShownUtc = DateTime.MinValue;
    private bool _pendingRehookBalloonActive;
    private DateTime _pendingRehookBalloonShownUtc = DateTime.MinValue;
    private readonly HotkeyMessageWindow? _hotkeyWindow;
    private readonly MicHypeMonitor _micMonitor;
    private readonly SharedRtssReader _rtssReader;
    private readonly ZeroFramePerfLogger _perfLogger;
    private readonly GameBoostService _gameBoost;
    private readonly ZeroFrameTelemetryService _telemetry;
    private readonly ZeroFrameMonitorWidget _monitorWidget;
    private readonly SynchronizationContext _uiSync;
    private readonly CancellationTokenSource _cts = new();
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(5) };
    private readonly HttpClient _saveReplayHttp = new() { Timeout = TimeSpan.FromSeconds(25) };
    private readonly string _appDataDir;
    private readonly string _desktopPrefsPath;
    private readonly string _controllerLogPath;
    private readonly object _logLock = new();
    private readonly string _serverEntry;
    private readonly string _nodeExe;
    private readonly string? _ffmpegDir;
    private readonly JobObject _job = new();
    private readonly object _backendLock = new();
    private readonly Queue<DateTime> _restartHistoryUtc = new();
    private static readonly int[] WatchdogBackoffMs = { 1000, 2000, 5000, 15000 };
    private int _watchdogFailures;
    private bool _hotkeysChecked;
    private Process? _backendProc;
    private ZeroFrameStudioForm? _studioForm;
    private volatile bool _isQuitting;
    /// <summary>The controller was asked to close. Until the player decides otherwise nothing may start it again.</summary>
    private volatile bool _quitPending;
    /// <summary>v9.0.2: controller and OBS are closed on purpose, only the FPS are logged. Nothing may start them again.</summary>
    private volatile bool _fpsTest;
    private bool _fpsTestBusy;
    private bool _fpsTestSawGame;
    private DateTime? _fpsTestGameGoneUtc;
    private DateTime _fpsTestConfirmUntilUtc = DateTime.MinValue;
    private StartRequests? _startRequests;
    /// <summary>The player quits although OBS still records: OBS must go on.</summary>
    private bool _obsKeepsRecording;
    private volatile bool _windowsIsClosing;
    private TaskDialogButton? _openQuestionCancel;

    private static string GetAppVersion()
    {
        var asm = typeof(ZeroFrameTrayContext).Assembly;
        var infoVer = asm.GetCustomAttributes(typeof(System.Reflection.AssemblyInformationalVersionAttribute), false)
            .OfType<System.Reflection.AssemblyInformationalVersionAttribute>()
            .FirstOrDefault()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(infoVer))
        {
            int plusIdx = infoVer.IndexOf('+');
            return (plusIdx > 0 ? infoVer[..plusIdx] : infoVer).Trim();
        }
        var v = asm.GetName().Version;
        return v != null ? $"{v.Major}.{v.Minor}.{v.Build}" : "7.2.0";
    }

    private sealed class DesktopPreferences
    {
        public bool GameBoostEnabled { get; set; } = false; // Opt-in on fresh installs (Friends Beta safe default)
        public bool MicHypeEnabled { get; set; } = false;   // Opt-in OFF by default so Win11 mic privacy indicator stays off (B12)
        public bool NotRecordingAlertEnabled { get; set; } = true; // Safeguard warning if a supported game runs > 12s while OBS is unarmed/offline
    }

    private static void SeedCanaryDataFromStableIfNeeded(string stableDir, string canaryDir)
    {
        try
        {
            string canaryDb = Path.Combine(canaryDir, "zeroframe.sqlite");
            string stableDb = Path.Combine(stableDir, "zeroframe.sqlite");
            if (!File.Exists(canaryDb) && File.Exists(stableDb))
            {
                File.Copy(stableDb, canaryDb, overwrite: false);
                foreach (string suffix in new[] { "-wal", "-shm" })
                {
                    string src = stableDb + suffix;
                    string dst = canaryDb + suffix;
                    if (File.Exists(src) && !File.Exists(dst))
                    {
                        File.Copy(src, dst, overwrite: false);
                    }
                }
            }
            string canaryPrefs = Path.Combine(canaryDir, "widget-prefs.json");
            string stablePrefs = Path.Combine(stableDir, "widget-prefs.json");
            if (!File.Exists(canaryPrefs) && File.Exists(stablePrefs))
            {
                File.Copy(stablePrefs, canaryPrefs, overwrite: false);
            }
        }
        catch
        {
            // Non-fatal: Canary can start with a fresh DB if stable DB is locked or absent
        }
    }

    public ZeroFrameTrayContext(bool startInTray, bool forceShowWidget = false)
    {
        _uiSync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        _appDataDir = Path.Combine(localAppData, Program.IsCanary ? "ZeroFrame-Canary" : "ZeroFrame");
        Directory.CreateDirectory(_appDataDir);
        if (Program.IsCanary)
        {
            SeedCanaryDataFromStableIfNeeded(Path.Combine(localAppData, "ZeroFrame"), _appDataDir);
        }
        _desktopPrefsPath = Path.Combine(_appDataDir, "desktop-prefs.json");
        _controllerLogPath = Path.Combine(_appDataDir, "logs", "controller.log");

        var desktopPrefs = LoadDesktopPreferences(_desktopPrefsPath);
        Port = ResolveLoopbackPort(DefaultPort);
        BaseUrl = $"http://127.0.0.1:{Port}";
        var cfg = LoadLaunchConfig();
        _serverEntry = cfg.ServerEntry;
        _nodeExe = cfg.NodeExe;
        _ffmpegDir = cfg.FfmpegDir;

        _appIcon = CreateZeroFrameIcon();
        foreach (string tone in new[] { "recording", "waiting", "off", "problem" })
        {
            _statusIcons[tone] = CreateStatusIcon(_appIcon, tone);
        }

        _startupItem = new ToolStripMenuItem("Start in Tray with Windows")
        {
            CheckOnClick = true,
            Checked = IsAutoStartEnabled()
        };
        _startupItem.Click += (_, _) => SetAutoStart(_startupItem.Checked);
        // (SetAutoStart reverts the checkbox + shows a friendly balloon if the registry write is blocked)

        _micHypeItem = new ToolStripMenuItem("Mark Laughs && Shouts (Microphone)")
        {
            CheckOnClick = true,
            Checked = desktopPrefs.MicHypeEnabled
        };
        _micHypeItem.Click += (_, _) =>
        {
            _micMonitor.SetEnabled(_micHypeItem.Checked);
            SaveDesktopPreferences(_desktopPrefsPath, new DesktopPreferences
            {
                GameBoostEnabled = _gameBoostItem.Checked,
                MicHypeEnabled = _micHypeItem.Checked,
                NotRecordingAlertEnabled = _notRecordingAlertItem.Checked
            });
            ShowBalloon("ZeroFrame", _micHypeItem.Checked ? "Laughs and shouts in your microphone are marked." : "Laughs and shouts are not marked.");
        };

        _gameBoostItem = new ToolStripMenuItem("Game Boost (Optional)")
        {
            CheckOnClick = true,
            Checked = desktopPrefs.GameBoostEnabled
        };
        _gameBoostItem.Click += (_, _) =>
        {
            _gameBoost.SetEnabled(_gameBoostItem.Checked);
            SaveDesktopPreferences(_desktopPrefsPath, new DesktopPreferences
            {
                GameBoostEnabled = _gameBoostItem.Checked,
                MicHypeEnabled = _micHypeItem.Checked,
                NotRecordingAlertEnabled = _notRecordingAlertItem.Checked
            });
            ShowBalloon("ZeroFrame", _gameBoostItem.Checked
                ? "Game Boost is on. While you play, other programs get less priority and the live wallpaper is paused."
                : "Game Boost is off. Everything is as before.");
        };

        _notRecordingAlertItem = new ToolStripMenuItem("Warn When Nothing Is Recorded")
        {
            CheckOnClick = true,
            Checked = desktopPrefs.NotRecordingAlertEnabled
        };
        _notRecordingAlertItem.Click += (_, _) =>
        {
            _telemetry?.SetNotRecordingAlertEnabled(_notRecordingAlertItem.Checked);
            SaveDesktopPreferences(_desktopPrefsPath, new DesktopPreferences
            {
                GameBoostEnabled = _gameBoostItem.Checked,
                MicHypeEnabled = _micHypeItem.Checked,
                NotRecordingAlertEnabled = _notRecordingAlertItem.Checked
            });
            ShowBalloon("ZeroFrame", _notRecordingAlertItem.Checked
                ? "ZeroFrame warns you when a game runs and nothing is recorded."
                : "The \"not recording\" warning is off. The tray icon and the widget still show problems.");
        };

        _widgetItem = new ToolStripMenuItem("2nd-Monitor Widget")
        {
            CheckOnClick = true,
            Checked = true
        };
        _widgetItem.Click += (_, _) =>
        {
            if (_monitorWidget == null) return;
            if (_widgetItem.Checked) _monitorWidget.ShowWidget();
            else _monitorWidget.HideWidget();
        };

        var menu = new ContextMenuStrip();
        // First row: what ZeroFrame is doing, in the same words as Studio and the widget.
        _statusItem = new ToolStripMenuItem("ZeroFrame is starting.");
        _statusItem.Click += (_, _) => ActOnStatus(startRecording: _telemetry?.LatestSnapshot.StatusTone == "problem");
        menu.Items.Add(_statusItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Open ZeroFrame", null, (_, _) => OpenStudioWindow());
        menu.Items.Add(_widgetItem);
        menu.Items.Add("Move Widget to Other Monitor", null, (_, _) => _monitorWidget?.MoveToNextMonitor());
        menu.Items.Add(new ToolStripSeparator());
        var clipItem = new ToolStripMenuItem("Save clip", null, (_, _) => _ = TriggerSaveReplayAsync());
        var recordItem = new ToolStripMenuItem("Start / stop recording", null, (_, _) => _ = TriggerToggleRecordAsync());
        var bookmarkItem = new ToolStripMenuItem("Bookmark", null, (_, _) => _ = TriggerBookmarkAsync());
        menu.Items.Add(clipItem);
        menu.Items.Add(recordItem);
        menu.Items.Add(bookmarkItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(_micHypeItem);
        menu.Items.Add(_gameBoostItem);
        menu.Items.Add(_notRecordingAlertItem);
        var trayNtfyItem = new ToolStripMenuItem("Phone Alerts (ntfy)") { CheckOnClick = false };
        var trayDiscordItem = new ToolStripMenuItem("Discord Alerts") { CheckOnClick = false };
        trayNtfyItem.Click += (_, _) => _ = ToggleAlertChannelFromTrayAsync("ntfy");
        trayDiscordItem.Click += (_, _) => _ = ToggleAlertChannelFromTrayAsync("discord");
        menu.Opening += (_, _) =>
        {
            var snap = _telemetry?.LatestSnapshot;
            if (snap != null)
            {
                trayNtfyItem.Checked = snap.AlertMasterEnabled && snap.NtfyEnabled;
                trayDiscordItem.Checked = snap.AlertMasterEnabled && snap.DiscordEnabled;
                string elapsed = "";
                if (snap.StatusTone == "recording" && snap.RecordingSinceUtc is DateTime since)
                {
                    var time = DateTime.UtcNow - since;
                    elapsed = $" ({(int)time.TotalMinutes:D2}:{time.Seconds:D2})";
                }
                _statusItem.Text = snap.StatusLine + elapsed;
                clipItem.Text = "Save clip" + HotkeySuffix(_telemetry!.Hotkeys.Clip);
                recordItem.Text = (snap.RecordingActive ? "Stop recording" : "Start recording") + HotkeySuffix(_telemetry.Hotkeys.Record);
                bookmarkItem.Text = "Bookmark" + HotkeySuffix(_telemetry.Hotkeys.Bookmark);
            }
        };
        menu.Items.Add(trayNtfyItem);
        menu.Items.Add(trayDiscordItem);
        menu.Items.Add("Open Clips Folder", null, (_, _) => _ = OpenClipsFolderAsync());
        menu.Items.Add("Open FPS Logs Folder", null, (_, _) =>
        {
            try
            {
                Directory.CreateDirectory(_perfLogger.LogDirectory);
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{_perfLogger.LogDirectory}\"") { UseShellExecute = true });
            }
            catch { }
        });
        var fpsTestItem = new ToolStripMenuItem("FPS test without recording and OBS", null, (_, _) => ToggleFpsTest());
        menu.Opening += (_, _) => fpsTestItem.Checked = _fpsTest;
        menu.Items.Add(fpsTestItem);
        menu.Items.Add("Save a support file", null, (_, _) => _ = ExportDiagnosticsZipAsync());
        menu.Items.Add(_startupItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Quit ZeroFrame", null, (_, _) => QuitApp());

        _trayIcon = new NotifyIcon
        {
            Icon = _statusIcons["off"],
            Text = Program.IsCanary ? "ZeroFrame Canary is starting." : "ZeroFrame is starting.",
            Visible = true,
            ContextMenuStrip = menu
        };
        _trayIcon.DoubleClick += (_, _) => OpenStudioWindow();
        _trayIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) OpenStudioWindow();
        };
        _trayIcon.BalloonTipClicked += (_, _) =>
        {
            if (_pendingRehookBalloonActive && (DateTime.UtcNow - _pendingRehookBalloonShownUtc).TotalMinutes < 5)
            {
                _pendingRehookBalloonActive = false;
                _ = TriggerRehookCaptureAsync();
                return;
            }
            if (_pendingArmBalloonActive && (DateTime.UtcNow - _pendingArmBalloonShownUtc).TotalMinutes < 5)
            {
                _pendingArmBalloonActive = false;
                ActOnStatus(startRecording: true);
                return;
            }
            OpenStudioWindow();
        };

        // Native Win32 global hotkeys stay alive even when WebView2 UI is completely disposed (NEVER register in Canary!)
        if (!Program.IsCanary)
        {
            // A taken key is reported by ApplyConfiguredHotkeys, once the keys chosen in Studio are known.
            _hotkeyWindow = new HotkeyMessageWindow(OnGlobalHotkeyPressed, msg => AppendControllerLog("HOTKEY", msg));
        }

        // Native WinMM microphone vocal emotion detector (only opens audio device when enabled AND game is active — B12;
        // disabled in Canary unless ZEROFRAME_CANARY_MIC=1 is explicitly set so Canary never touches the live mic).
        bool allowMicMonitor = !Program.IsCanary || string.Equals(Environment.GetEnvironmentVariable("ZEROFRAME_CANARY_MIC"), "1", StringComparison.Ordinal);
        _micMonitor = new MicHypeMonitor(evt => _ = SendMicHypeEventAsync(evt));
        _micMonitor.SetEnabled(allowMicMonitor && _micHypeItem.Checked);

        SystemEvents.SessionEnded += OnSessionEnded;
        StartIpcListener();
        // Start backend asynchronously so tray UI never freezes at startup
        _ = Task.Run(() =>
        {
            EnsureBackendStarted();
            _uiSync.Post(_ => _ = RefreshHotkeysAsync(fromStudio: false), null);
        });
        StartFrozenControllerWatch();

        // Single shared RTSS reader + decoupled background PerfLogger + safe reversible Game Boost + persistent TelemetryService
        _rtssReader = new SharedRtssReader();
        _perfLogger = new ZeroFramePerfLogger(_appDataDir, _rtssReader);
        _gameBoost = new GameBoostService(_appDataDir, enabled: _gameBoostItem.Checked);
        _telemetry = new ZeroFrameTelemetryService(
            BaseUrl,
            _rtssReader,
            _perfLogger,
            _gameBoost,
            () => _backendProc is { HasExited: false } p ? p.Id : null,
            line => AppendControllerLog("fps", line)
        );
        _telemetry.SetNotRecordingAlertEnabled(_notRecordingAlertItem.Checked);
        _telemetry.QueueAlertReceived += alert => _uiSync.Post(_ => HandleQueueAlert(alert), null);
        _telemetry.NotRecordingWarningTriggered += (snap, reason) => _uiSync.Post(_ => HandleNotRecordingWarning(snap, reason), null);
        _telemetry.SnapshotUpdated += (snap, _) =>
        {
            // Privacy: RTSS being present/hooked is NOT a game. Only open the mic when the controller
            // explicitly reports GAME_ACTIVE or a recording is active.
            _micMonitor.SetGameActive(snap.ControllerOnline && (snap.ControllerGameActive || snap.RecordingActive));
            _controllerActiveProcess = snap.ActiveProcess;
            _uiSync.Post(_ => UpdateTrayStatus(snap), null);
            if (_fpsTest)
            {
                bool gameRunning = SupportedGameDetector.DetectRunningProcess() != null;
                _uiSync.Post(_ => EndFpsTestAfterGame(gameRunning), null);
            }
        };

        // Zero-GPU-tax native C# GDI+ 2nd-monitor telemetry widget (subscribes to TelemetryService; 0 work when hidden)
        _monitorWidget = new ZeroFrameMonitorWidget(
            Path.Combine(_appDataDir, "widget-prefs.json"),
            _telemetry,
            _perfLogger,
            () => _micHypeItem.Checked,
            () => _uiSync.Post(_ => OpenStudioWindow(), null),
            () => _ = TriggerToggleRecordAsync(),
            () => _ = TriggerSaveReplayAsync(),
            () => _ = TriggerBookmarkAsync(),
            visible => _widgetItem.Checked = visible,
            () => ActOnStatus(startRecording: true),
            () => _ = TriggerCycleCaptureModeAsync(),
            channel => _ = ToggleAlertChannelFromTrayAsync(channel),
            ToggleFpsTest
        );

        // Ensure handle exists on the UI thread and immediately check for an already-running game
        // so the 2nd-monitor widget appears right away even if Overwatch.exe launched before ZeroFrame!
        _ = _monitorWidget.Handle;
        string? initialLocalGame = SupportedGameDetector.DetectRunningProcess(forceFresh: true);
        var initialSnap = _telemetry.LatestSnapshot;
        bool initialGameRunning = !string.IsNullOrEmpty(initialLocalGame)
            || !string.IsNullOrEmpty(initialSnap.ActiveProcess);
        if (forceShowWidget)
        {
            _monitorWidget.ShowWidget(forceOverrideInGame: true);
        }
        else if (_monitorWidget.ShouldBeVisibleNow(initialGameRunning))
        {
            _monitorWidget.SyncVisibilityForGameState(initialGameRunning);
        }
        else
        {
            // Single-monitor PCs or OnlyShowInGame with no game running: stay hidden until triggered.
            _widgetItem.Checked = _monitorWidget.PrefVisible && !_monitorWidget.IsSuppressedBySingleMonitorGuard;
        }

        if (!startInTray)
        {
            OpenStudioWindow();
        }
        else
        {
            ShowBalloon("ZeroFrame", "ZeroFrame is running in the tray. The icon shows whether it is recording.");
        }
    }

    private sealed record LaunchConfig(string ServerEntry, string NodeExe, string? FfmpegDir);

    private static DesktopPreferences LoadDesktopPreferences(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                var loaded = JsonSerializer.Deserialize<DesktopPreferences>(File.ReadAllText(path));
                if (loaded != null) return loaded;
            }
        }
        catch
        {
            // ignore corrupted prefs and fall back to safe defaults
        }
        return new DesktopPreferences();
    }

    private static void SaveDesktopPreferences(string path, DesktopPreferences prefs)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, JsonSerializer.Serialize(prefs, new JsonSerializerOptions { WriteIndented = true }));
        }
        catch
        {
            // non-fatal
        }
    }

    private static string ResolveRelativePath(string baseDir, string candidate)
    {
        if (Path.IsPathRooted(candidate)) return candidate;
        return Path.GetFullPath(Path.Combine(baseDir, candidate));
    }

    private static LaunchConfig LoadLaunchConfig()
    {
        string exeDir = AppContext.BaseDirectory;
        string cfgPath = Path.Combine(exeDir, "app-config.json");

        // 1. Portable / Installed bundled layout FIRST (zero dev-machine assumptions!)
        string bundledServer = Path.GetFullPath(Path.Combine(exeDir, "app", "controller", "dist", "src", "index.js"));
        string devFallbackServer = Path.GetFullPath(Path.Combine(exeDir, "..", "..", "zeroframe", "controller", "dist", "src", "index.js"));
        string defaultServer = File.Exists(bundledServer) ? bundledServer : devFallbackServer;

        string defaultNode = FindNodeExe(exeDir);
        string? defaultFfmpegDir = FindFfmpegDir(exeDir);

        if (File.Exists(cfgPath))
        {
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(cfgPath));
                var root = doc.RootElement;
                string s = defaultServer;
                if (root.TryGetProperty("serverEntry", out var se) && se.GetString() is { Length: > 0 } sv)
                {
                    string resolved = ResolveRelativePath(exeDir, sv);
                    if (File.Exists(resolved)) s = resolved;
                }
                string n = defaultNode;
                if (root.TryGetProperty("nodeExe", out var ne) && ne.GetString() is { Length: > 0 } nv)
                {
                    string resolved = ResolveRelativePath(exeDir, nv);
                    if (File.Exists(resolved)) n = resolved;
                }
                string? ff = defaultFfmpegDir;
                if (root.TryGetProperty("ffmpegDir", out var fe) && fe.GetString() is { Length: > 0 } fv)
                {
                    string resolved = ResolveRelativePath(exeDir, fv);
                    if (File.Exists(Path.Combine(resolved, "ffmpeg.exe"))) ff = resolved;
                }
                return new LaunchConfig(s, n, ff);
            }
            catch
            {
                // fallback to bundled defaults
            }
        }

        return new LaunchConfig(defaultServer, defaultNode, defaultFfmpegDir);
    }

    private static string FindNodeExe(string exeDir)
    {
        string[] candidates =
        {
            Path.Combine(exeDir, "runtime", "node", "node.exe"),
            Path.Combine(exeDir, "node.exe"),
            @"C:\Program Files\nodejs\node.exe"
        };
        foreach (var c in candidates)
        {
            if (File.Exists(c)) return c;
        }
        return "node";
    }

    private static string? FindFfmpegDir(string exeDir)
    {
        string[] candidates =
        {
            Path.Combine(exeDir, "runtime", "ffmpeg"),
            Path.Combine(exeDir, "ffmpeg")
        };
        foreach (var dir in candidates)
        {
            if (File.Exists(Path.Combine(dir, "ffmpeg.exe"))) return dir;
        }
        return null;
    }

    private void AppendControllerLog(string stream, string? line)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        lock (_logLock)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_controllerLogPath)!);
                if (File.Exists(_controllerLogPath) && new FileInfo(_controllerLogPath).Length > 512 * 1024)
                {
                    string prev = _controllerLogPath + ".1";
                    if (File.Exists(prev)) File.Delete(prev);
                    File.Move(_controllerLogPath, prev);
                }
                File.AppendAllText(_controllerLogPath, $"[{DateTime.UtcNow:O}] [{stream}] {line}{Environment.NewLine}");
            }
            catch
            {
                // never throw from logging
            }
        }
    }

    private int _startFailureShown;

    /// <summary>Tray, window and retry all start the controller; one message at a time is enough.</summary>
    private void ReportStartFailure(string reason)
    {
        if (Interlocked.Exchange(ref _startFailureShown, 1) != 0) return;
        // Not here: the caller may hold the lock, and QuitApp must not wait for this window.
        _ = Task.Run(() =>
        {
            MessageBox.Show($"{reason}\n\nInstall ZeroFrame again, or unpack the whole portable folder.", "ZeroFrame", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Interlocked.Exchange(ref _startFailureShown, 0);
        });
    }

    private void EnsureBackendStarted()
    {
        if (_quitPending || _fpsTest || IsBackendHealthySync()) return;
        if (!File.Exists(_serverEntry))
        {
            ReportStartFailure($"A file of ZeroFrame is missing:\n{_serverEntry}");
            return;
        }

        string dbPath = Path.Combine(_appDataDir, "zeroframe.sqlite");
        string controllerDir = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(_serverEntry)!, "..", ".."));

        var psi = new ProcessStartInfo
        {
            FileName = _nodeExe,
            Arguments = $"\"{_serverEntry}\"",
            WorkingDirectory = controllerDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.Environment["ZEROFRAME_HOST"] = "127.0.0.1";
        psi.Environment["ZEROFRAME_PORT"] = Port.ToString();
        psi.Environment["ZEROFRAME_DB_PATH"] = dbPath;
        psi.Environment["ZEROFRAME_PORTABLE_ROOT"] = AppContext.BaseDirectory.TrimEnd('\\');
        psi.Environment["ZEROFRAME_APP_VERSION"] = GetAppVersion();
        psi.Environment["ZEROFRAME_PROCESS_PIPE"] = ProcessListPipe.Name;
        psi.Environment["ZEROFRAME_CHANNEL"] = Program.IsCanary ? "canary" : "stable";
        if (Program.IsCanary)
        {
            string canaryExports = Path.Combine(_appDataDir, "exports");
            string canaryCache = Path.Combine(_appDataDir, "cache");
            Directory.CreateDirectory(canaryExports);
            Directory.CreateDirectory(canaryCache);
            psi.Environment["ZEROFRAME_OUTPUT_ROOT"] = canaryExports;
            psi.Environment["ZEROFRAME_CACHE_ROOT"] = canaryCache;
        }
        psi.Environment["ZEROFRAME_GAME_BOOST_ENABLED"] = _gameBoostItem.Checked ? "true" : "false";
        psi.Environment["SEED_DEMO"] = "false";

        // Prepend bundled runtime/ffmpeg and runtime/node to PATH so ZeroFrame needs ZERO external PATH dependencies
        var pathParts = new List<string>();
        if (!string.IsNullOrEmpty(_ffmpegDir) && Directory.Exists(_ffmpegDir))
        {
            pathParts.Add(_ffmpegDir);
            psi.Environment["ZEROFRAME_FFMPEG_DIR"] = _ffmpegDir;
            string ffBin = Path.Combine(_ffmpegDir, "ffmpeg.exe");
            string fpBin = Path.Combine(_ffmpegDir, "ffprobe.exe");
            if (File.Exists(ffBin)) psi.Environment["ZEROFRAME_FFMPEG_BIN"] = ffBin;
            if (File.Exists(fpBin)) psi.Environment["ZEROFRAME_FFPROBE_BIN"] = fpBin;
        }
        string? nodeDir = Path.GetDirectoryName(_nodeExe);
        if (!string.IsNullOrEmpty(nodeDir) && Directory.Exists(nodeDir))
        {
            pathParts.Add(nodeDir);
        }
        if (pathParts.Count > 0)
        {
            string existingPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            psi.Environment["PATH"] = string.Join(";", pathParts) + (string.IsNullOrEmpty(existingPath) ? "" : ";" + existingPath);
        }

        lock (_backendLock)
        {
            if (_backendProc == null || _backendProc.HasExited)
            {
                Process? proc;
                try
                {
                    proc = Process.Start(psi);
                }
                catch (System.ComponentModel.Win32Exception ex)
                {
                    AppendControllerLog("WATCHDOG", $"Could not start {_nodeExe}: {ex.Message}");
                    ReportStartFailure($"This file could not be started. It is missing or was blocked:\n{_nodeExe}");
                    return;
                }
                _backendProc = proc;
                if (proc != null)
                {
                    proc.EnableRaisingEvents = true;
                    proc.OutputDataReceived += (_, e) => AppendControllerLog("OUT", e.Data);
                    proc.ErrorDataReceived += (_, e) => AppendControllerLog("ERR", e.Data);
                    proc.Exited += (_, _) => OnBackendProcessExited(proc);
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    _job.AssignProcess(proc);
                }
            }
        }

        // Wait up to ~12s (handles cold Windows Defender first-run scans on friend PCs)
        for (int i = 0; i < 60; i++)
        {
            if (IsBackendHealthySync())
            {
                _watchdogFailures = 0;
                break;
            }
            if (_backendProc is { HasExited: true }) break;
            Thread.Sleep(200);
        }
    }

    private async Task<bool> WaitForBackendReadyAsync(int maxWaitMs = 15000, CancellationToken ct = default)
    {
        if (await IsBackendHealthyAsync(ct)) return true;
        _ = Task.Run(() => EnsureBackendStarted(), ct);

        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < maxWaitMs && !ct.IsCancellationRequested && !_isQuitting)
        {
            if (await IsBackendHealthyAsync(ct))
            {
                _watchdogFailures = 0;
                return true;
            }
            try
            {
                await Task.Delay(200, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
        return await IsBackendHealthyAsync(ct);
    }

    private async Task<bool> IsBackendHealthyAsync(CancellationToken ct = default)
    {
        try
        {
            using var resp = await HealthHttp.GetAsync($"{BaseUrl}/api/health", ct);
            return resp.IsSuccessStatusCode && IsZeroFrame(await resp.Content.ReadAsStringAsync(ct));
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// The controller is up, Studio was opened or a shortcut was changed in it: take over the keys at once and say
    /// which ones Windows refused.
    /// </summary>
    private async Task<IReadOnlyList<string>?> RefreshHotkeysAsync(bool fromStudio)
    {
        if (_hotkeyWindow == null) return null;
        try
        {
            ApplyConfiguredHotkeys(await _http.GetStringAsync($"{BaseUrl}/api/health", _cts.Token), fromStudio);
            return _hotkeyWindow.FailedHotkeys.ToList();
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException)
        {
            return null; // not known: Studio shows nothing
        }
    }

    /// <summary>Follows the shortcuts chosen in Studio (UI thread only). Studio itself shows a taken key.</summary>
    private void ApplyConfiguredHotkeys(string healthJson, bool fromStudio = false)
    {
        if (_hotkeyWindow == null || _isQuitting) return;
        try
        {
            using var doc = JsonDocument.Parse(healthJson);
            if (!doc.RootElement.TryGetProperty("hotkeys", out var keys) || keys.ValueKind != JsonValueKind.Object) return;
            string Read(string name, string fallback) =>
                keys.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? fallback : fallback;
            string clip = Read("hotkeyClip", HotkeyMessageWindow.DefaultClip);
            string record = Read("hotkeyRecord", HotkeyMessageWindow.DefaultRecord);
            string bookmark = Read("hotkeyBookmark", HotkeyMessageWindow.DefaultBookmark);
            bool changed = _hotkeyWindow.Apply(clip, record, bookmark, Read("hotkeyCycleMode", HotkeyMessageWindow.DefaultCycleMode), retryFailed: fromStudio);
            _telemetry.Hotkeys = (clip, record, bookmark);
            bool firstTime = !_hotkeysChecked;
            _hotkeysChecked = true;
            if ((firstTime || (changed && !fromStudio)) && _hotkeyWindow.FailedHotkeys.Count > 0)
            {
                bool one = _hotkeyWindow.FailedHotkeys.Count == 1;
                _pendingArmBalloonActive = false;
                ShowBalloon(
                    "ZeroFrame: key already in use",
                    $"{string.Join(", ", _hotkeyWindow.FailedHotkeys)} {(one ? "is" : "are")} used by another program and will not work here. Choose another key in ZeroFrame.",
                    ToolTipIcon.Warning,
                    timeoutMs: 6000);
            }
        }
        catch (JsonException)
        {
            // older controller without this field
        }
    }

    /// <summary>
    /// A controller that hangs is as bad as one that crashed: no match is recorded and nothing says so. It answers
    /// within milliseconds normally, so 40 seconds without an answer (4 tries of 5 s) means it is stuck.
    /// Killing it is safe: the recording runs in OBS and is picked up again after the restart.
    /// </summary>
    private void StartFrozenControllerWatch()
    {
        _ = Task.Run(async () =>
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
            int misses = 0;
            Process? watched = null;
            while (!_isQuitting && !_cts.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(TimeSpan.FromSeconds(10), _cts.Token);
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                Process? proc = _backendProc;
                if (proc == null || proc.HasExited)
                {
                    misses = 0;
                    continue;
                }
                if (!ReferenceEquals(proc, watched))
                {
                    watched = proc;
                    misses = 0;
                    continue; // just started: give it one round
                }
                try
                {
                    using var resp = await http.GetAsync($"{BaseUrl}/api/health", _cts.Token);
                    misses = resp.IsSuccessStatusCode ? 0 : misses + 1;
                    if (resp.IsSuccessStatusCode)
                    {
                        string health = await resp.Content.ReadAsStringAsync(_cts.Token);
                        _uiSync.Post(_ => ApplyConfiguredHotkeys(health), null);
                    }
                }
                catch (Exception) when (!_cts.IsCancellationRequested)
                {
                    misses++;
                }
                catch (OperationCanceledException)
                {
                    return;
                }
                if (_quitPending || _fpsTest) misses = 0; // it was asked to close
                if (misses < 4 || _isQuitting) continue;
                misses = 0;
                AppendControllerLog("WATCHDOG", "Controller has not answered for 40 s. Restarting it.");
                try
                {
                    proc.Kill(); // its Exited event schedules the restart; OBS must survive, so not the whole tree
                }
                catch (Exception ex)
                {
                    AppendControllerLog("WATCHDOG", $"Could not stop the frozen controller: {ex.Message}");
                }
            }
        });
    }

    private void OnBackendProcessExited(Process exitedProc)
    {
        if (_isQuitting || _quitPending || _fpsTest || _cts.IsCancellationRequested) return;
        int exitCode = -1;
        try { exitCode = exitedProc.ExitCode; } catch { }
        AppendControllerLog("WATCHDOG", $"Controller exited unexpectedly (code={exitCode}). Scheduling recovery...");
        _telemetry?.PollNow();

        int delayMs;
        lock (_backendLock)
        {
            var cutoff = DateTime.UtcNow.AddMinutes(-10);
            while (_restartHistoryUtc.Count > 0 && _restartHistoryUtc.Peek() < cutoff)
            {
                _restartHistoryUtc.Dequeue();
            }
            if (_restartHistoryUtc.Count >= 5)
            {
                AppendControllerLog("WATCHDOG", "Restart budget exhausted (5 restarts in 10 min). Waiting for user action.");
                _uiSync.Post(_ => ShowBalloon("ZeroFrame stopped", "It stopped several times in a row. Click here to restart it, or choose “Save a support file” in the tray menu.", ToolTipIcon.Warning), null);
                return;
            }
            _restartHistoryUtc.Enqueue(DateTime.UtcNow);
            int idx = Math.Min(_watchdogFailures, WatchdogBackoffMs.Length - 1);
            delayMs = WatchdogBackoffMs[idx];
            _watchdogFailures++;
        }

        _uiSync.Post(_ => ShowBalloon("ZeroFrame", "ZeroFrame stopped unexpectedly and is restarting."), null);
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(delayMs, _cts.Token);
                if (!_isQuitting && !_cts.IsCancellationRequested)
                {
                    EnsureBackendStarted();
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                AppendControllerLog("WATCHDOG", $"Restart attempt failed: {ex.Message}");
            }
        });
    }

    /// <summary>Some other program may answer on this port too, and with any page.</summary>
    private static bool IsZeroFrame(string health) => health.Contains("\"zeroframe-controller\"", StringComparison.Ordinal);

    private static int ResolveLoopbackPort(int preferred)
    {
        // Reuse preferred port if our controller is already healthy there
        try
        {
            using var resp = HealthHttp.GetAsync($"http://127.0.0.1:{preferred}/api/health").GetAwaiter().GetResult();
            if (resp.IsSuccessStatusCode && IsZeroFrame(resp.Content.ReadAsStringAsync().GetAwaiter().GetResult())) return preferred;
        }
        catch { }

        // Otherwise find first bindable loopback port starting at 4410 (handles Hyper-V/WSL excluded port ranges)
        for (int candidate = preferred; candidate <= preferred + 15; candidate++)
        {
            if (candidate == 4412) continue; // the phone deck uses it
            try
            {
                using var probe = new TcpListener(IPAddress.Loopback, candidate);
                probe.Start();
                probe.Stop();
                return candidate;
            }
            catch
            {
                // Port reserved or busy; try next
            }
        }
        return preferred;
    }

    private bool IsBackendHealthySync()
    {
        try
        {
            using var resp = HealthHttp.GetAsync($"{BaseUrl}/api/health").GetAwaiter().GetResult();
            return resp.IsSuccessStatusCode && IsZeroFrame(resp.Content.ReadAsStringAsync().GetAwaiter().GetResult());
        }
        catch
        {
            return false;
        }
    }

    private void StartIpcListener()
    {
        _startRequests = new StartRequests(Program.PipeChannel, cmd =>
        {
            if (cmd == "SHOW")
            {
                _uiSync.Post(_ => OpenStudioWindow(), null);
            }
            else if (cmd == "SHOW_WIDGET")
            {
                _uiSync.Post(_ => _monitorWidget.ShowWidget(), null);
            }
            else if (cmd == "QUIT")
            {
                _uiSync.Post(_ => QuitApp(), null);
            }
        });
        _ = Task.Run(() => _startRequests.ListenAsync(_cts.Token));
        ProcessListPipe.Start(_cts.Token);
    }

    // TRUE Zero-Footprint Gaming Mode:
    // Closing the window disposes the Form & WebView2 completely so 0 MB of Chromium/GPU stays loaded in-game.
    private void OpenStudioWindow()
    {
        if (_isQuitting || _quitPending || RefusedByFpsTest()) return;
        // Kick off backend start asynchronously without freezing the UI thread; ZeroFrameStudioForm shows
        // an instant OLED splash and auto-navigates the exact millisecond /api/health responds 200 OK.
        _ = Task.Run(() => EnsureBackendStarted());

        if (_studioForm == null || _studioForm.IsDisposed)
        {
            _studioForm = new ZeroFrameStudioForm(
                BaseUrl,
                Path.Combine(_appDataDir, "WebView2"),
                _appDataDir,
                _appIcon,
                () => _monitorWidget.ReloadPreferencesFromDisk(),
                ct => WaitForBackendReadyAsync(15000, ct),
                _controllerLogPath,
                () => _ = Task.Run(() => EnsureBackendStarted()),
                action => _monitorWidget.RunTroubleshootAction(action),
                () => _controllerActiveProcess,
                () => RefreshHotkeysAsync(fromStudio: true),
                () => _telemetry.LatestSnapshot is { } now && (now.RecordingActive || !string.IsNullOrEmpty(now.ActiveProcess))
            );
            _studioForm.FormClosed += (_, _) =>
            {
                _studioForm = null;
            };
        }
        else
        {
            _studioForm.RetryIfNotLoaded();
        }

        _studioForm.ShowFromTray();
    }

    /// <summary>A click on the status (tray menu, widget or warning): do the one thing that helps.</summary>
    private void ActOnStatus(bool startRecording)
    {
        if (_isQuitting || _fpsTest) return;
        var snap = _telemetry.LatestSnapshot;
        if (!snap.ControllerOnline)
        {
            RestartBackend();
        }
        else if (snap.NotRecordingAlertKind == "capture_frozen")
        {
            _ = TriggerRehookCaptureAsync();
        }
        else if (startRecording && snap.CanStartRecording)
        {
            // Sent like the hotkey: if an automatic recording started a moment ago, one click must not end it.
            _ = TriggerToggleRecordAsync(fromHotkey: true);
        }
        else
        {
            OpenStudioWindow();
        }
    }

    /// <summary>The player asked for a restart, so earlier crashes no longer count.</summary>
    private void RestartBackend()
    {
        if (_quitPending || _fpsTest) return;
        lock (_backendLock)
        {
            _restartHistoryUtc.Clear();
            _watchdogFailures = 0;
        }
        ShowBalloon("ZeroFrame", "Restarting ZeroFrame…");
        _ = Task.Run(() =>
        {
            try
            {
                if (IsBackendHealthySync()) return;
                Process? proc = _backendProc;
                if (proc is { HasExited: false } && (DateTime.Now - proc.StartTime).TotalSeconds > 20)
                {
                    proc.Kill(); // stuck; its Exited event starts a new one, and OBS keeps recording
                    return;
                }
                EnsureBackendStarted();
            }
            catch (Exception ex)
            {
                AppendControllerLog("WATCHDOG", $"Restart by the user failed: {ex.Message}");
            }
        });
    }

    /// <summary>Tray icon and its text follow the same status as Studio and the widget (UI thread only).</summary>
    private void UpdateTrayStatus(WidgetTelemetrySnapshot snap)
    {
        if (_isQuitting) return;
        if (snap.StatusTone != _shownTone)
        {
            _shownTone = snap.StatusTone;
            _trayIcon.Icon = _statusIcons.TryGetValue(snap.StatusTone, out var icon) ? icon : _statusIcons["off"];
        }
        string name = Program.IsCanary ? "ZeroFrame Canary" : "ZeroFrame";
        string text = snap.StatusText.Contains(name, StringComparison.Ordinal) ? snap.StatusText : $"{name}: {snap.StatusText}";
        if (text.Length > 127) text = text[..126] + "…"; // Windows allows 127 characters
        if (_trayIcon.Text != text) _trayIcon.Text = text;
    }

    private string HotkeySuffix(string key)
    {
        if (string.IsNullOrWhiteSpace(key)) return "";
        return _hotkeyWindow != null && _hotkeyWindow.FailedHotkeys.Contains(key)
            ? $" ({key} is used by another program)"
            : $" ({key})";
    }

    private void OnGlobalHotkeyPressed(int hotkeyId)
    {
        if (hotkeyId == HotkeyMessageWindow.IdF8) _ = TriggerSaveReplayAsync();
        else if (hotkeyId == HotkeyMessageWindow.IdF9) _ = TriggerToggleRecordAsync(fromHotkey: true);
        else if (hotkeyId == HotkeyMessageWindow.IdF10) _ = TriggerBookmarkAsync();
        else if (hotkeyId == HotkeyMessageWindow.IdCycleMode) _ = TriggerCycleCaptureModeAsync();
    }

    private void PlayWarningChimeIfEnabled()
    {
        if (_telemetry.CaptureFeedbackStyle != "off")
        {
            QueueAlertDesktopActions.PlayLocalChimeAsync(false, "warning");
        }
    }

    private string? _lastManualRecCueStyle;
    private long _lastManualRecCueTickMs = -100000;
    private long _lastModeCycleTickMs = -100000;
    private int _modeCycleInFlight;

    private async Task TriggerSaveReplayAsync()
    {
        if (RefusedByFpsTest()) return;
        try
        {
            using var content = new StringContent("{\"reason\":\"hotkey_f8\"}", Encoding.UTF8, "application/json");
            using var resp = await _saveReplayHttp.PostAsync($"{BaseUrl}/api/capture/save-replay", content);
            // On success, the controller emits structured clip_saved feedback honoring user chime/toast toggles.
            // Only emit a direct fallback warning if the request failed!
            if (!resp.IsSuccessStatusCode)
            {
                string errMsg = "The clip was not saved. Open ZeroFrame to check OBS.";
                try
                {
                    string body = await resp.Content.ReadAsStringAsync();
                    if (!string.IsNullOrWhiteSpace(body))
                    {
                        using var doc = JsonDocument.Parse(body);
                        if (doc.RootElement.TryGetProperty("error", out var errProp)
                            && errProp.ValueKind == JsonValueKind.String
                            && !string.IsNullOrWhiteSpace(errProp.GetString()))
                        {
                            errMsg = errProp.GetString()!;
                        }
                    }
                }
                catch
                {
                    // keep fallback message
                }
                PlayWarningChimeIfEnabled();
                ShowBalloon("ZeroFrame", errMsg);
            }
        }
        catch (TaskCanceledException)
        {
            PlayWarningChimeIfEnabled();
            ShowBalloon("ZeroFrame", "Saving takes longer than usual. The clip may still appear in ZeroFrame.");
        }
        catch
        {
            PlayWarningChimeIfEnabled();
            ShowBalloon("ZeroFrame", "The clip was not saved: ZeroFrame is not answering.", ToolTipIcon.Warning);
        }
    }

    private async Task TriggerToggleRecordAsync(bool fromHotkey = false)
    {
        if (RefusedByFpsTest()) return;
        try
        {
            using var content = new StringContent(fromHotkey ? "{\"source\":\"hotkey\"}" : "{}", Encoding.UTF8, "application/json");
            using var resp = await _http.PostAsync($"{BaseUrl}/api/capture/record/toggle", content);
            string body = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode)
            {
                string errMsg = "Recording could not be started or stopped. Open ZeroFrame to check OBS.";
                try
                {
                    if (!string.IsNullOrWhiteSpace(body))
                    {
                        using var doc = JsonDocument.Parse(body);
                        if (doc.RootElement.TryGetProperty("error", out var errProp)
                            && errProp.ValueKind == JsonValueKind.String
                            && !string.IsNullOrWhiteSpace(errProp.GetString()))
                        {
                            errMsg = errProp.GetString()!;
                        }
                    }
                }
                catch
                {
                    // keep fallback message
                }
                PlayWarningChimeIfEnabled();
                _pendingArmBalloonActive = false;
                ShowBalloon("ZeroFrame", errMsg, ToolTipIcon.Warning);
                return;
            }
            bool recordingActive = false;
            try
            {
                if (!string.IsNullOrWhiteSpace(body))
                {
                    using var doc = JsonDocument.Parse(body);
                    if (doc.RootElement.TryGetProperty("recordingActive", out var recProp)
                        && (recProp.ValueKind == JsonValueKind.True || recProp.ValueKind == JsonValueKind.False))
                    {
                        recordingActive = recProp.GetBoolean();
                    }
                    if (doc.RootElement.TryGetProperty("needsConfirm", out var confirmProp)
                        && confirmProp.ValueKind == JsonValueKind.True)
                    {
                        // Games use F9 too: one press must not end an automatic match recording.
                        ShowBalloon("ZeroFrame", $"Still recording this match. Press {_hotkeyWindow?.RecordLabel ?? HotkeyMessageWindow.DefaultRecord} again within 5 seconds to stop.");
                        return;
                    }
                }
            }
            catch
            {
                // keep default
            }
            string cueStyle = recordingActive ? "rec_start" : "rec_stop";
            _lastManualRecCueStyle = cueStyle;
            _lastManualRecCueTickMs = Environment.TickCount64;
            QueueAlertDesktopActions.PlayCaptureFeedbackAsync(
                cueStyle,
                _telemetry.CaptureFeedbackStyle,
                urgent: false,
                playChimeFlag: true,
                kind: recordingActive ? "recording_started" : "recording_stopped"
            );
            ShowBalloon("ZeroFrame", recordingActive ? "Recording started" : "Recording stopped");
        }
        catch
        {
            PlayWarningChimeIfEnabled();
            _pendingArmBalloonActive = false;
            ShowBalloon("ZeroFrame", "ZeroFrame is not answering. Try again in a moment.", ToolTipIcon.Warning);
        }
    }

    private async Task TriggerCycleCaptureModeAsync()
    {
        if (RefusedByFpsTest()) return;
        if (Interlocked.CompareExchange(ref _modeCycleInFlight, 1, 0) != 0) return;
        try
        {
            string? currentMode = null;
            var snap = _telemetry.LatestSnapshot;
            bool recentlyCycled = (Environment.TickCount64 - Interlocked.Read(ref _lastModeCycleTickMs)) < 6000;
            if (!recentlyCycled && snap.ControllerOnline && !string.IsNullOrWhiteSpace(snap.Mode))
            {
                currentMode = snap.Mode;
            }
            else
            {
                try
                {
                    string statusJson = await _http.GetStringAsync($"{BaseUrl}/api/widget-status");
                    using var statusDoc = JsonDocument.Parse(statusJson);
                    if (statusDoc.RootElement.TryGetProperty("backend", out var b)
                        && b.ValueKind == JsonValueKind.Object
                        && b.TryGetProperty("mode", out var m)
                        && m.ValueKind == JsonValueKind.String)
                    {
                        currentMode = m.GetString();
                    }
                }
                catch
                {
                    if (!string.IsNullOrWhiteSpace(snap.Mode))
                    {
                        currentMode = snap.Mode;
                    }
                }
            }

            string normalized = (currentMode ?? "").Trim().ToLowerInvariant();
            string nextMode = normalized switch
            {
                "competitive_replay" => "full_match",
                "full_match" => "session_continuous",
                "session_continuous" => "competitive_replay",
                _ => "competitive_replay",
            };

            string payload = JsonSerializer.Serialize(new { mode = nextMode });
            using var content = new StringContent(payload, Encoding.UTF8, "application/json");
            using var resp = await _http.PostAsync($"{BaseUrl}/api/capture/mode", content);
            string body = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode)
            {
                string errMsg = "The capture mode could not be changed.";
                try
                {
                    if (!string.IsNullOrWhiteSpace(body))
                    {
                        using var doc = JsonDocument.Parse(body);
                        if (doc.RootElement.TryGetProperty("error", out var errProp)
                            && errProp.ValueKind == JsonValueKind.String
                            && !string.IsNullOrWhiteSpace(errProp.GetString()))
                        {
                            errMsg = errProp.GetString()!;
                        }
                    }
                }
                catch
                {
                    // keep fallback message
                }
                PlayWarningChimeIfEnabled();
                ShowBalloon("ZeroFrame", errMsg, ToolTipIcon.Warning);
                return;
            }

            string confirmedMode = nextMode;
            try
            {
                if (!string.IsNullOrWhiteSpace(body))
                {
                    using var doc = JsonDocument.Parse(body);
                    if (doc.RootElement.TryGetProperty("mode", out var mProp)
                        && mProp.ValueKind == JsonValueKind.String
                        && !string.IsNullOrWhiteSpace(mProp.GetString()))
                    {
                        confirmedMode = mProp.GetString()!.Trim().ToLowerInvariant();
                    }
                    else if (doc.RootElement.TryGetProperty("backend", out var bProp)
                        && bProp.ValueKind == JsonValueKind.Object
                        && bProp.TryGetProperty("mode", out var bmProp)
                        && bmProp.ValueKind == JsonValueKind.String
                        && !string.IsNullOrWhiteSpace(bmProp.GetString()))
                    {
                        confirmedMode = bmProp.GetString()!.Trim().ToLowerInvariant();
                    }
                }
            }
            catch
            {
                // keep nextMode
            }

            Interlocked.Exchange(ref _lastModeCycleTickMs, Environment.TickCount64);
            _telemetry.ForceRefreshSlowPoll();

            var (balloonText, speechText) = confirmedMode switch
            {
                "full_match" => ("Auto-record is on: every match is recorded.", "Every match is recorded"),
                "session_continuous" => ("Whole sessions: one recording from game start to game exit.", "Whole sessions are recorded"),
                _ => ($"Matches are NOT recorded now. Only {_telemetry.Hotkeys.Clip} saves clips. Switch the mode once more for auto-record.", "Only clips. Matches are not recorded"),
            };
            ShowBalloon("ZeroFrame", balloonText, confirmedMode == "competitive_replay" ? ToolTipIcon.Warning : ToolTipIcon.None);
            if (_telemetry.CaptureFeedbackStyle == "voice")
            {
                QueueAlertDesktopActions.SpeakAsync(speechText);
            }
        }
        catch
        {
            PlayWarningChimeIfEnabled();
            ShowBalloon("ZeroFrame", "ZeroFrame is not answering. Try again in a moment.", ToolTipIcon.Warning);
        }
        finally
        {
            Interlocked.Exchange(ref _modeCycleInFlight, 0);
        }
    }

    private async Task SendMicHypeEventAsync(VocalDspEvent evt)
    {
        try
        {
            // Never emit vocal hype clips when no game is running or while full_match is in idle standby
            var snap = _telemetry?.LatestSnapshot;
            if (snap != null)
            {
                if (string.Equals(snap.Mode, "full_match", StringComparison.OrdinalIgnoreCase) && !snap.RecordingActive)
                    return;
                if (string.IsNullOrEmpty(snap.ActiveProcess) && !snap.RecordingActive)
                    return;
            }

            string payload = JsonSerializer.Serialize(new
            {
                kind = evt.Kind,
                peakDb = Math.Round(evt.PeakDb, 1),
                baselineDb = Math.Round(evt.BaselineDb, 1),
                speechAnchorDb = Math.Round(evt.SpeechAnchorDb, 1),
                deltaDb = Math.Round(evt.DeltaOverSpeechDb, 1),
                durationMs = evt.DurationMs,
                burstCount = evt.BurstCount,
                clipRatio = Math.Round(evt.ClipRatio, 4),
                intermittency = Math.Round(evt.Intermittency, 3),
                voicingRatio = Math.Round(evt.VoicingRatio, 3),
                confidence = Math.Round(evt.Confidence, 2),
                eventStartUtc = evt.EventStartUtc.ToString("O"),
                peakUtc = evt.PeakUtc.ToString("O"),
                source = "winmm_vocal_dsp_v2"
            });
            using var content = new StringContent(payload, Encoding.UTF8, "application/json");
            var resp = await _http.PostAsync($"{BaseUrl}/api/capture/hype-event", content);
            if (resp.IsSuccessStatusCode)
            {
                string body = await resp.Content.ReadAsStringAsync();
                if (body.Contains("\"action\":\"scheduled\""))
                {
                    string tag = evt.Kind == "laugh" ? "Laugh" : evt.Kind == "rage" ? "Rage" : "Hype";
                    ShowBalloon("ZeroFrame", $"{tag} noticed. ZeroFrame marks this moment.");
                }
            }
        }
        catch
        {
            // ignore transient controller disconnect
        }
    }

    private async Task TriggerBookmarkAsync()
    {
        if (RefusedByFpsTest()) return;
        try
        {
            using var content = new StringContent("{\"label\":\"Bookmark\"}", Encoding.UTF8, "application/json");
            using var resp = await _http.PostAsync($"{BaseUrl}/api/capture/bookmark", content);
            // On success, the controller emits structured clip_saved feedback honoring user chime/toast toggles.
            if (!resp.IsSuccessStatusCode)
            {
                string reason = "";
                try
                {
                    using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
                    if (doc.RootElement.TryGetProperty("error", out var errProp) && errProp.ValueKind == JsonValueKind.String)
                    {
                        reason = " " + errProp.GetString();
                    }
                }
                catch
                {
                    // no readable reason
                }
                PlayWarningChimeIfEnabled();
                ShowBalloon("ZeroFrame", $"Bookmark not saved.{reason}", ToolTipIcon.Warning);
            }
        }
        catch
        {
            if (_isQuitting) return;
            PlayWarningChimeIfEnabled();
            ShowBalloon("ZeroFrame", "Bookmark not saved: ZeroFrame is not answering.", ToolTipIcon.Warning);
        }
    }

    private async Task ExportDiagnosticsZipAsync()
    {
        try
        {
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            var resp = await _http.PostAsync($"{BaseUrl}/api/system/diagnostics/export", content);
            if (resp.IsSuccessStatusCode)
            {
                string body = await resp.Content.ReadAsStringAsync();
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.TryGetProperty("zipPath", out var zp) && zp.GetString() is { Length: > 0 } zipPath && File.Exists(zipPath))
                {
                    Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{zipPath}\"") { UseShellExecute = true });
                    ShowBalloon("ZeroFrame: support file saved", $"{Path.GetFileName(zipPath)} is ready to send. Your Windows name and your passwords are removed.");
                    return;
                }
            }
        }
        catch
        {
            // Fall through to native offline fallback ZIP builder
        }

        // Offline fallback: package redacted local logs directly in C# even if controller is down
        try
        {
            string outDir = Path.Combine(_appDataDir, "diagnostics");
            Directory.CreateDirectory(outDir);
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
            string zipPath = Path.Combine(outDir, $"ZeroFrame-Diagnostics-{stamp}.zip");
            string staging = Path.Combine(Path.GetTempPath(), $"zf_diag_{stamp}");
            Directory.CreateDirectory(staging);

            string userName = Environment.UserName ?? "";
            string Redact(string text)
            {
                if (string.IsNullOrEmpty(text)) return text;
                string r = text;
                if (!string.IsNullOrEmpty(userName))
                {
                    r = r.Replace($@"Users\{userName}", @"Users\<REDACTED>", StringComparison.OrdinalIgnoreCase);
                }
                return r;
            }

            string summary = JsonSerializer.Serialize(new
            {
                generatedAt = DateTime.UtcNow.ToString("O"),
                source = "desktop_offline_fallback",
                appVersion = GetAppVersion(),
                os = Environment.OSVersion.VersionString,
                arch = RuntimeInformation.OSArchitecture.ToString(),
                controllerRunning = _backendProc is { HasExited: false },
                nodeBundled = _nodeExe.StartsWith(AppContext.BaseDirectory, StringComparison.OrdinalIgnoreCase),
                ffmpegBundled = !string.IsNullOrEmpty(_ffmpegDir)
            }, new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(Path.Combine(staging, "summary.json"), Redact(summary));

            foreach (var src in new[] { _controllerLogPath, _desktopPrefsPath, Path.Combine(_appDataDir, "widget-prefs.json"), Path.Combine(_perfLogger.LogDirectory, "latest-summary.json") })
            {
                if (File.Exists(src))
                {
                    try
                    {
                        File.WriteAllText(Path.Combine(staging, Path.GetFileName(src)), Redact(File.ReadAllText(src)));
                    }
                    catch { }
                }
            }

            if (File.Exists(zipPath)) File.Delete(zipPath);
            ZipFile.CreateFromDirectory(staging, zipPath, CompressionLevel.Optimal, false);
            try { Directory.Delete(staging, true); } catch { }

            Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{zipPath}\"") { UseShellExecute = true });
            ShowBalloon("ZeroFrame: support file saved", $"{Path.GetFileName(zipPath)} is ready to send.");
        }
        catch (Exception ex)
        {
            ShowBalloon("ZeroFrame", $"The support file could not be saved: {ex.Message}");
        }
    }

    private async Task ToggleAlertChannelFromTrayAsync(string channel)
    {
        try
        {
            var snap = _telemetry.LatestSnapshot;
            bool nextNtfy = snap.AlertMasterEnabled && snap.NtfyEnabled;
            bool nextDiscord = snap.AlertMasterEnabled && snap.DiscordEnabled;
            if (channel == "ntfy") nextNtfy = !nextNtfy;
            else nextDiscord = !nextDiscord;

            // Switched on without a phone or a Discord address, it would say "on" and never send anything.
            bool turnsOn = channel == "ntfy" ? nextNtfy : nextDiscord;
            if (turnsOn && snap.ControllerOnline && !(channel == "ntfy" ? snap.NtfyConfigured : snap.DiscordConfigured))
            {
                ShowBalloon("ZeroFrame Alerts", channel == "ntfy"
                    ? "No phone is set up yet. Open Studio > Settings > Alerts to connect one."
                    : "No Discord channel is set up yet. Open Studio > Settings > Alerts to connect one.", ToolTipIcon.Warning);
                return;
            }

            string payload = channel == "ntfy"
                ? $"{{\"ntfyEnabled\":{(nextNtfy ? "true" : "false")}}}"
                : $"{{\"discordEnabled\":{(nextDiscord ? "true" : "false")}}}";
            using var content = new StringContent(payload, Encoding.UTF8, "application/json");
            using var resp = await _http.PostAsync($"{BaseUrl}/api/alerts/channels", content);
            resp.EnsureSuccessStatusCode();
            _telemetry.ForceRefreshSlowPoll();
            ShowBalloon("ZeroFrame Alerts", channel == "ntfy"
                ? $"Phone alerts are {(nextNtfy ? "on" : "off")}."
                : $"Discord alerts are {(nextDiscord ? "on" : "off")}.");
        }
        catch
        {
            ShowBalloon("ZeroFrame Alerts", "The alerts could not be changed. Try again in a moment.", ToolTipIcon.Warning);
        }
    }

    private async Task OpenClipsFolderAsync()
    {
        try
        {
            string json = await _http.GetStringAsync($"{BaseUrl}/api/settings");
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.TryGetProperty("settings", out var s) &&
                s.TryGetProperty("clipsDir", out var dirProp) &&
                dirProp.GetString() is { Length: > 0 } dir)
            {
                Directory.CreateDirectory(dir);
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{dir}\"") { UseShellExecute = true });
            }
        }
        catch
        {
            // ignore
        }
    }

    private void HandleQueueAlert(DesktopQueueAlertPayload alert)
    {
        try
        {
            string feedbackStyle = QueueAlertDesktopActions.NormalizeFeedbackStyle(
                alert.FeedbackStyle,
                _telemetry.CaptureFeedbackStyle
            );
            string normalizedStyle = (alert.ChimeStyle ?? "").Trim().ToLowerInvariant();
            string normalizedKind = (alert.Kind ?? "").Trim().ToLowerInvariant();
            bool isRecCue = normalizedStyle is "rec_start" or "rec_stop"
                || normalizedKind is "recording_started" or "recording_stopped";
            string recCueKey = normalizedStyle is "rec_start" or "rec_stop"
                ? normalizedStyle
                : (normalizedKind == "recording_started" ? "rec_start" : "rec_stop");
            bool isTestAlert = alert.Body.StartsWith("Test", StringComparison.OrdinalIgnoreCase);
            bool suppressDuplicateManualRecAudio = isRecCue
                && !isTestAlert
                && string.Equals(_lastManualRecCueStyle, recCueKey, StringComparison.Ordinal)
                && (Environment.TickCount64 - _lastManualRecCueTickMs) < 7000;

            if (!suppressDuplicateManualRecAudio)
            {
                QueueAlertDesktopActions.PlayCaptureFeedbackAsync(
                    alert.ChimeStyle,
                    feedbackStyle,
                    alert.UrgentChime,
                    alert.PlayChime,
                    alert.Kind
                );
            }
            if (alert.AutoFocus && !string.IsNullOrWhiteSpace(alert.ActiveProcess))
            {
                QueueAlertDesktopActions.TryAutoFocusGameWindow(alert.ActiveProcess);
            }
            if (alert.ShowToast)
            {
                ShowBalloon(alert.Title, alert.Body);
            }
        }
        catch
        {
            // never disrupt tray host
        }
    }

    private async Task TriggerRehookCaptureAsync()
    {
        try
        {
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var resp = await _http.PostAsync($"{BaseUrl}/api/capture/rehook", content);
            _telemetry?.ForceRefreshSlowPoll();
            if (resp.IsSuccessStatusCode)
            {
                ShowBalloon("ZeroFrame", "Reconnecting OBS to the game…");
            }
            else
            {
                PlayWarningChimeIfEnabled();
                ShowBalloon("ZeroFrame", "Reconnecting failed. Open ZeroFrame to check OBS.", ToolTipIcon.Warning);
            }
        }
        catch
        {
            PlayWarningChimeIfEnabled();
            ShowBalloon("ZeroFrame", "ZeroFrame is not answering. Try again in a moment.", ToolTipIcon.Warning);
        }
    }

    private void HandleNotRecordingWarning(WidgetTelemetrySnapshot snap, string reason)
    {
        if (_isQuitting) return;
        if (string.Equals(reason, "capture_frozen", StringComparison.Ordinal))
        {
            _pendingArmBalloonActive = false;
            _pendingRehookBalloonActive = true;
            _pendingRehookBalloonShownUtc = DateTime.UtcNow;
            ShowBalloon(
                "ZeroFrame: capture frozen",
                $"OBS gets no new picture from {SupportedGameDetector.GetDisplayName(snap.ActiveProcess, snap.ActiveGame)}. Click to reconnect it.",
                ToolTipIcon.Warning,
                timeoutMs: 6000
            );
            return;
        }
        if (!_notRecordingAlertItem.Checked) return;
        _pendingRehookBalloonActive = false;
        // Same words as the status in Studio, the tray and the widget. Balloons hold 255 characters.
        string body = $"{snap.StatusText} {snap.ClickHint}";
        if (body.Length > 250) body = body[..249] + "…";
        _pendingArmBalloonActive = true;
        _pendingArmBalloonShownUtc = DateTime.UtcNow;
        ShowBalloon($"ZeroFrame: {snap.StatusLabel}", body, ToolTipIcon.Warning, timeoutMs: 5000);
    }

    private void ShowBalloon(string title, string body, ToolTipIcon icon = ToolTipIcon.None, int timeoutMs = 2500)
    {
        if (icon != ToolTipIcon.Warning)
        {
            _pendingArmBalloonActive = false;
            _pendingRehookBalloonActive = false;
        }
        _trayIcon.BalloonTipIcon = icon;
        _trayIcon.BalloonTipTitle = title;
        _trayIcon.BalloonTipText = body;
        _trayIcon.ShowBalloonTip(timeoutMs);
    }

    private static bool IsAutoStartEnabled()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false);
            return key?.GetValue(RunValueName) is string s && !string.IsNullOrWhiteSpace(s);
        }
        catch (Exception ex)
        {
            Program.LogCrash("Reading autostart registry value failed", ex);
            return false;
        }
    }

    // Returns false (and shows a friendly message) if the registry write was blocked (policy / AV / permissions).
    private bool SetAutoStart(bool enable)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true);
            if (key == null) throw new InvalidOperationException("Windows startup registry key is unavailable.");
            if (enable)
            {
                string exe = Environment.ProcessPath ?? Application.ExecutablePath;
                key.SetValue(RunValueName, $"\"{exe}\" --tray");
            }
            else
            {
                key.DeleteValue(RunValueName, false);
            }
            return true;
        }
        catch (Exception ex)
        {
            Program.LogCrash("Toggling autostart registry value failed", ex);
            // Revert the checkbox so the UI reflects reality
            _startupItem.Checked = IsAutoStartEnabled();
            ShowBalloon("ZeroFrame", "Couldn't change the Start-with-Windows setting (blocked by Windows policy or security software). Nothing was changed.");
            return false;
        }
    }

    private bool RefusedByFpsTest()
    {
        if (!_fpsTest) return false;
        ShowBalloon("FPS test is on", "ZeroFrame and OBS are closed for the test, nothing is recorded. End the FPS test in the widget or tray menu first.");
        return true;
    }

    /// <summary>
    /// v9.0.2: the game without anything of ZeroFrame but the FPS log: no controller (screen checks, webcam, analysis),
    /// no recording, no replay buffer, no OBS. The way to find out what recording costs. UI thread only.
    /// </summary>
    private async void ToggleFpsTest()
    {
        if (_isQuitting || _quitPending || _fpsTestBusy) return;
        if (_fpsTest)
        {
            EndFpsTest();
            return;
        }
        if (_telemetry.LatestSnapshot.RecordingActive && DateTime.UtcNow > _fpsTestConfirmUntilUtc)
        {
            _fpsTestConfirmUntilUtc = DateTime.UtcNow.AddSeconds(10);
            ShowBalloon("A match is being recorded", "Click again to save it up to here and start the FPS test. The rest of the match is not recorded.", ToolTipIcon.Warning);
            return;
        }
        _fpsTestConfirmUntilUtc = DateTime.MinValue;
        _fpsTestBusy = true;
        _fpsTest = true; // from here on nothing starts the controller again
        try
        {
            ShowBalloon("FPS test", "Closing the recorder and OBS…");
            var (answer, message) = await ControllerShutdown.AskAsync(BaseUrl, leaveRecording: false, ControllerShutdown.AnswerTimeout, forFpsTest: true);
            if (_isQuitting || _quitPending) return;
            if (answer == ShutdownAnswer.RecordingStillRunning)
            {
                CancelFpsTest(message);
                return;
            }
            bool obsClosed = await Task.Run(async () =>
            {
                if (_backendProc is { HasExited: false } proc && !proc.WaitForExit(20_000)) proc.Kill(); // not its tree: OBS closes itself below
                return await ObsCloser.CloseAsync(TimeSpan.FromSeconds(20));
            });
            if (_isQuitting || _quitPending) return;
            _fpsTestSawGame = false;
            _fpsTestGameGoneUtc = null;
            _perfLogger.StartFpsTest();
            _telemetry.SetFpsTest(true);
            _monitorWidget.OnFpsTestChanged();
            _studioForm?.Close();
            if (obsClosed) ShowBalloon("FPS test is on", "OBS is closed and nothing is recorded. It ends when you close the game or click it again.");
            else ShowBalloon("FPS test is on, but OBS is still open", "Close OBS yourself, otherwise the test does not show the FPS without it.", ToolTipIcon.Warning);
        }
        catch (Exception ex)
        {
            Program.LogCrash("Starting the FPS test failed", ex);
            CancelFpsTest("The FPS test could not be started.");
        }
        finally
        {
            _fpsTestBusy = false;
        }
    }

    private void CancelFpsTest(string why)
    {
        _fpsTest = false;
        ShowBalloon("No FPS test", why, ToolTipIcon.Warning);
        _ = Task.Run(EnsureBackendStarted);
    }

    private void EndFpsTest()
    {
        if (!_fpsTest || _fpsTestBusy) return;
        _fpsTest = false;
        var (seconds, usual, low) = _perfLogger.EndFpsTest();
        _telemetry.SetFpsTest(false);
        _monitorWidget.OnFpsTestChanged();
        _ = Task.Run(EnsureBackendStarted); // it opens OBS again when that is switched on
        ShowBalloon(
            "FPS test ended, ZeroFrame records again",
            seconds < 30
                ? "Too little was measured. The game has to be in front."
                : $"Usually {usual:0} FPS, rarely below {low:0} ({seconds / 60}:{seconds % 60:00} min in the game). Saved in the FPS log.");
    }

    /// <summary>Forgetting the test must not cost a recording: it ends one minute after the game was closed.</summary>
    private void EndFpsTestAfterGame(bool gameRunning)
    {
        if (!_fpsTest || _fpsTestBusy) return;
        if (gameRunning)
        {
            _fpsTestSawGame = true;
            _fpsTestGameGoneUtc = null;
        }
        else if (_fpsTestSawGame)
        {
            _fpsTestGameGoneUtc ??= DateTime.UtcNow;
            if (DateTime.UtcNow - _fpsTestGameGoneUtc.Value >= TimeSpan.FromMinutes(1)) EndFpsTest();
        }
    }

    private async void QuitApp()
    {
        if (_isQuitting || _quitPending) return; // re-entrant IPC QUIT / tray Exit
        _quitPending = true;
        _obsKeepsRecording = false;
        _startRequests?.Pause();
        ShutdownAnswer answer = ShutdownAnswer.NotRunning;
        try
        {
            if (_backendProc is { HasExited: false })
            {
                // Stopping a recording takes OBS a few seconds. Nothing is taken apart before the controller said yes.
                var closing = ControllerShutdown.RunAsync(
                    leave => ControllerShutdown.AskAsync(BaseUrl, leave, ControllerShutdown.AnswerTimeout),
                    AskQuitWhileRecording,
                    () => _windowsIsClosing);
                if (await Task.WhenAny(closing, Task.Delay(1500)) != closing)
                {
                    ShowBalloon("ZeroFrame", "Closing ZeroFrame. This takes a few seconds.");
                }
                if (await closing is not ShutdownAnswer final)
                {
                    _quitPending = false;
                    _startRequests?.Resume();
                    _ = Task.Run(EnsureBackendStarted); // in case it closed while the question was open
                    return;
                }
                answer = final;
            }
        }
        catch (Exception ex)
        {
            Program.LogCrash("Asking the controller to close failed", ex);
            _quitPending = false;
            _startRequests?.Resume();
            ShowBalloon("ZeroFrame", "ZeroFrame could not be closed. Try again.", ToolTipIcon.Warning);
            return;
        }
        FinishQuit(answer);
    }

    /// <summary>OBS still records: the player decides. Closed without an answer when Windows shuts down.</summary>
    private QuitChoice AskQuitWhileRecording(string message)
    {
        var tryAgain = new TaskDialogButton("Try again");
        var quitAnyway = new TaskDialogButton("Quit anyway, OBS keeps recording");
        var cancel = TaskDialogButton.Cancel;
        var page = new TaskDialogPage
        {
            Caption = "ZeroFrame",
            Heading = "OBS may still be recording",
            Text = message + "\n\nIf you quit anyway, stop the recording in OBS yourself. The file stays on your PC.",
            Icon = TaskDialogIcon.Warning,
            AllowCancel = true,
            Buttons = { tryAgain, quitAnyway, cancel },
            DefaultButton = tryAgain
        };
        // Without an owner on top the question could open behind a game or the installer.
        using var owner = new Form
        {
            FormBorderStyle = FormBorderStyle.None,
            ShowInTaskbar = false,
            StartPosition = FormStartPosition.CenterScreen,
            Size = Size.Empty,
            Opacity = 0,
            TopMost = true
        };
        owner.Show();
        _openQuestionCancel = cancel;
        try
        {
            var clicked = TaskDialog.ShowDialog(owner, page);
            _obsKeepsRecording = clicked == quitAnyway;
            return clicked == tryAgain ? QuitChoice.TryAgain : clicked == quitAnyway ? QuitChoice.QuitAnyway : QuitChoice.Cancel;
        }
        finally
        {
            _openQuestionCancel = null;
        }
    }

    /// <summary>
    /// Windows shuts down or the player signs out: no question, and no waiting for one. Windows closes OBS too; the
    /// controller only gets the few seconds there are to finish the recording.
    /// </summary>
    private void OnSessionEnded(object? sender, SessionEndedEventArgs e)
    {
        _windowsIsClosing = true;
        _quitPending = true;
        _uiSync.Post(_ => _openQuestionCancel?.PerformClick(), null);
        if (_backendProc is not { HasExited: false }) return;
        _ = ControllerShutdown.AskAsync(BaseUrl, leaveRecording: false, TimeSpan.FromSeconds(4)).GetAwaiter().GetResult();
    }

    private void FinishQuit(ShutdownAnswer answer)
    {
        if (_isQuitting) return;
        _isQuitting = true;
        // Every step is isolated: one component failing to dispose (seen: NullReferenceException in a
        // disposer) used to abort the whole quit with a crash dialog and leave ZeroFrame running.
        void Step(string name, Action a)
        {
            try { a(); }
            catch (Exception ex) { Program.LogCrash($"QuitApp step '{name}' failed (continuing shutdown)", ex); }
        }
        Step("sessionEnded", () => SystemEvents.SessionEnded -= OnSessionEnded);
        Step("cts", () => _cts.Cancel());
        Step("telemetry", () => _telemetry?.Dispose());
        Step("gameBoost", () => _gameBoost?.Dispose());
        Step("perfLogger", () => _perfLogger?.Dispose());
        Step("rtssReader", () => _rtssReader?.Dispose());
        Step("micMonitor", () => _micMonitor?.Dispose());
        Step("hotkeyWindow", () => _hotkeyWindow?.Dispose());
        Step("trayIcon", () =>
        {
            if (_trayIcon == null) return;
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
        });

        Step("monitorWidget", () =>
        {
            if (_monitorWidget != null && !_monitorWidget.IsDisposed)
            {
                _monitorWidget.Close();
                _monitorWidget.Dispose();
            }
        });

        Step("studioForm", () =>
        {
            // Close() raises FormClosed, whose handler sets _studioForm = null: dispose via a local copy
            // (this was the NullReferenceException behind the "ZeroFrame hit an unexpected problem" on quit).
            var form = _studioForm;
            if (form != null && !form.IsDisposed)
            {
                form.Close();
                if (!form.IsDisposed) form.Dispose();
            }
            _studioForm = null;
        });

        // It said that it closes: filing the last match and saving the library may still take it a few seconds.
        try
        {
            if (_backendProc != null && !_backendProc.HasExited)
            {
                _backendProc.WaitForExit(answer switch
                {
                    ShutdownAnswer.NotRunning => 1500,
                    ShutdownAnswer.NoAnswer => 5_000,
                    _ => 20_000
                });
                if (!_backendProc.HasExited)
                {
                    _backendProc.Kill(true);
                    _backendProc.WaitForExit(1500);
                }
            }
        }
        catch
        {
            // JobObject guarantees cleanup
        }
        Step("http", () => _http.Dispose());
        Step("saveReplayHttp", () => _saveReplayHttp.Dispose());
        Step("job", () =>
        {
            if (_obsKeepsRecording) _job.LetProcessesRun();
            _job.Dispose();
        });
        Step("appIcon", () =>
        {
            foreach (var icon in _statusIcons.Values) icon.Dispose();
            _appIcon?.Dispose();
        });
        ExitThread();
    }

    /// <summary>
    /// The app icon with a dot: red while recording, green while waiting, grey when off. A problem replaces the
    /// whole icon with a red "!" so it cannot be mistaken for "recording".
    /// </summary>
    private static Icon CreateStatusIcon(Icon appIcon, string tone)
    {
        using var bmp = new Bitmap(32, 32);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            if (tone == "problem")
            {
                using var red = new SolidBrush(Color.FromArgb(255, 220, 38, 38));
                using var white = new SolidBrush(Color.White);
                g.FillEllipse(red, 0, 0, 31, 31);
                g.FillRectangle(white, 13, 6, 5, 12);
                g.FillEllipse(white, 13, 20, 5, 5);
            }
            else
            {
                Color dotColor = tone switch
                {
                    "recording" => Color.FromArgb(255, 239, 48, 48),
                    "waiting" => Color.FromArgb(255, 60, 200, 110),
                    _ => Color.FromArgb(255, 150, 152, 158)
                };
                using var edge = new SolidBrush(Color.FromArgb(255, 16, 17, 19));
                using var dot = new SolidBrush(dotColor);
                g.DrawIcon(appIcon, new Rectangle(0, 0, 32, 32));
                g.FillEllipse(edge, 13, 13, 18, 18);
                g.FillEllipse(dot, 15, 15, 14, 14);
            }
        }
        IntPtr hIcon = bmp.GetHicon();
        using var tmp = Icon.FromHandle(hIcon);
        var cloned = (Icon)tmp.Clone();
        NativeMethods.DestroyIcon(hIcon);
        return cloned;
    }

    internal static Icon CreateZeroFrameIcon(int size = 32)
    {
        try
        {
            string icoPath = Path.Combine(AppContext.BaseDirectory, "ZeroFrame.ico");
            if (File.Exists(icoPath))
            {
                return new Icon(icoPath, size, size);
            }
            if (!string.IsNullOrEmpty(Environment.ProcessPath) && File.Exists(Environment.ProcessPath))
            {
                var assoc = Icon.ExtractAssociatedIcon(Environment.ProcessPath);
                if (assoc != null) return assoc;
            }
        }
        catch
        {
            // Fall through to procedural fallback
        }

        using var bmp = new Bitmap(64, 64);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using var bg = new SolidBrush(Color.FromArgb(255, 16, 17, 19));
            g.FillRectangle(bg, 4, 4, 56, 56);
            using var border = new Pen(Color.FromArgb(255, 255, 146, 97), 4f);
            g.DrawRectangle(border, 8, 8, 48, 48);
            using var rec = new SolidBrush(Color.FromArgb(255, 255, 146, 97));
            g.FillEllipse(rec, 22, 22, 20, 20);
        }
        IntPtr hIcon = bmp.GetHicon();
        using var tmp = Icon.FromHandle(hIcon);
        var cloned = (Icon)tmp.Clone();
        NativeMethods.DestroyIcon(hIcon);
        return cloned;
    }
}

internal sealed class ZeroFrameStudioForm : Form
{
    private readonly WebView2 _webView;
    private readonly string _url;
    private readonly string _userDataFolder;
    private readonly string _appDataDir;
    private readonly Action? _onWidgetPrefsUpdated;
    private readonly Func<string, WidgetTroubleshootResult>? _onWidgetTroubleshoot;
    private readonly Func<CancellationToken, Task<bool>>? _waitForBackendReady;
    private readonly string? _controllerLogPath;
    private readonly Action? _onRetryBackend;
    private readonly CancellationTokenSource _formCts = new();
    private readonly Icon _smallIcon;
    private readonly Icon _bigIcon;
    private bool _webViewInitialized;
    private bool _loadedLiveApp;
    private CoreWebView2? _fullScreenCore;
    private FormBorderStyle _preFullScreenBorderStyle = FormBorderStyle.Sizable;
    private FormWindowState _preFullScreenWindowState = FormWindowState.Normal;
    private Rectangle _preFullScreenBounds;
    private bool _isWebViewFullScreen;

    // ---- True Zero-Frame Gaming Mode: auto-hide to tray + suspend WebView2 when a game takes focus ----
    // Polls GetForegroundWindow every 1.5s ONLY while this window is visible (timer stops on Hide → 0 overhead in tray).
    private static readonly HashSet<string> KnownGameProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "Overwatch",
        "VALORANT-Win64-Shipping",
        "Discovery",
        "Discovery-e",
        "Discovery-d",
        "Discovery-Win64-Shipping",
        "Marvel-Win64-Shipping",
    };
    private readonly Func<string?>? _getControllerActiveProcess;
    private readonly Func<Task<IReadOnlyList<string>?>>? _refreshHotkeys;
    private readonly Func<bool>? _isPlayingOrRecording;
    private readonly System.Windows.Forms.Timer _gameFocusTimer = new() { Interval = 1500 };
    // A minimised Studio stays loaded (hidden and suspended) this long, so an unsaved trim or reel survives.
    private readonly System.Windows.Forms.Timer _hiddenTooLongTimer = new() { Interval = 30 * 60 * 1000 };
    private bool _webViewSuspended;
    private bool _suspendInFlight;
    private bool _wasMaximized;
    private bool _showingFromTray;

    /// <summary>Last place and size of the Studio window. The size is stored for 100 % display scale.</summary>
    private sealed class StudioWindowBounds
    {
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public bool Maximized { get; set; }
    }

    private string WindowBoundsPath => Path.Combine(_appDataDir, "studio-window.json");

    private static Size MinimumSizeOn(Screen screen)
    {
        float scale = NativeMethods.ScaleOf(screen);
        return new Size(
            Math.Min((int)Math.Round(860 * scale), screen.WorkingArea.Width),
            Math.Min((int)Math.Round(560 * scale), screen.WorkingArea.Height));
    }

    private void RestoreWindowBounds()
    {
        StudioWindowBounds? saved = null;
        try
        {
            if (File.Exists(WindowBoundsPath))
            {
                saved = JsonSerializer.Deserialize<StudioWindowBounds>(File.ReadAllText(WindowBoundsPath));
            }
        }
        catch
        {
            // unreadable: start with the default size
        }

        // The app is per-monitor DPI aware, so all sizes here are real pixels: scale them for the screen it opens on.
        Screen screen = Screen.FromPoint(saved != null ? new Point(saved.X + 60, saved.Y + 20) : Control.MousePosition);
        float scale = NativeMethods.ScaleOf(screen);
        Rectangle area = screen.WorkingArea;
        Size min = MinimumSizeOn(screen);
        int width = Math.Clamp((int)Math.Round((saved?.Width ?? 1260) * scale), min.Width, area.Width);
        int height = Math.Clamp((int)Math.Round((saved?.Height ?? 820) * scale), min.Height, area.Height);
        int x = saved != null ? Math.Clamp(saved.X, area.Left, area.Right - width) : area.Left + (area.Width - width) / 2;
        int y = saved != null ? Math.Clamp(saved.Y, area.Top, area.Bottom - height) : area.Top + (area.Height - height) / 2;

        StartPosition = FormStartPosition.Manual;
        MinimumSize = min;
        Bounds = new Rectangle(x, y, width, height);
        if (saved?.Maximized == true)
        {
            _wasMaximized = true;
            WindowState = FormWindowState.Maximized;
        }
    }

    private void SaveWindowBounds()
    {
        if (_isWebViewFullScreen) return;
        try
        {
            Rectangle bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            if (bounds.Width < 200 || bounds.Height < 200) return;
            float scale = NativeMethods.ScaleOf(Screen.FromRectangle(bounds));
            File.WriteAllText(WindowBoundsPath, JsonSerializer.Serialize(new StudioWindowBounds
            {
                X = bounds.X,
                Y = bounds.Y,
                Width = (int)Math.Round(bounds.Width / scale),
                Height = (int)Math.Round(bounds.Height / scale),
                Maximized = _wasMaximized
            }));
        }
        catch
        {
            // non-fatal: the next start uses the default size
        }
    }

    /// <summary>Shows the window again as it was, whether it is new, hidden or minimised.</summary>
    public void ShowFromTray()
    {
        _showingFromTray = true;
        try
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = _wasMaximized ? FormWindowState.Maximized : FormWindowState.Normal;
            }
            if (WindowState == FormWindowState.Normal && !Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(Bounds)))
            {
                RestoreWindowBounds(); // its monitor was unplugged while the window was hidden
            }
            Activate();
        }
        finally
        {
            _showingFromTray = false;
        }
    }

    /// <summary>
    /// Minimising used to close Studio, and an unsaved trim or reel was gone. It now stays hidden and suspended,
    /// like while a game is in front, and is closed after 30 minutes to give the memory back.
    /// </summary>
    private void MinimizeToTray()
    {
        if (IsDisposed) return;
        if (!_loadedLiveApp)
        {
            Close(); // nothing in it that could be lost
            return;
        }
        SaveWindowBounds();
        _hiddenTooLongTimer.Stop();
        _hiddenTooLongTimer.Start();
        _ = HideToTrayAndSuspendAsync(closeIfNotSuspended: false);
    }

    private static bool IsSameOrigin(string candidateUrl, Uri allowedUri)
    {
        if (!Uri.TryCreate(candidateUrl, UriKind.Absolute, out var parsed)) return false;
        return string.Equals(parsed.Scheme, allowedUri.Scheme, StringComparison.OrdinalIgnoreCase) &&
               string.Equals(parsed.Authority, allowedUri.Authority, StringComparison.OrdinalIgnoreCase);
    }

    public ZeroFrameStudioForm(
        string url,
        string userDataFolder,
        string appDataDir,
        Icon icon,
        Action? onWidgetPrefsUpdated = null,
        Func<CancellationToken, Task<bool>>? waitForBackendReady = null,
        string? controllerLogPath = null,
        Action? onRetryBackend = null,
        Func<string, WidgetTroubleshootResult>? onWidgetTroubleshoot = null,
        Func<string?>? getControllerActiveProcess = null,
        Func<Task<IReadOnlyList<string>?>>? refreshHotkeys = null,
        Func<bool>? isPlayingOrRecording = null)
    {
        _url = url;
        _isPlayingOrRecording = isPlayingOrRecording;
        _getControllerActiveProcess = getControllerActiveProcess;
        _refreshHotkeys = refreshHotkeys;
        _userDataFolder = userDataFolder;
        _appDataDir = appDataDir;
        _onWidgetPrefsUpdated = onWidgetPrefsUpdated;
        _onWidgetTroubleshoot = onWidgetTroubleshoot;
        _waitForBackendReady = waitForBackendReady;
        _controllerLogPath = controllerLogPath;
        _onRetryBackend = onRetryBackend;
        _smallIcon = ZeroFrameTrayContext.CreateZeroFrameIcon(16);
        _bigIcon = ZeroFrameTrayContext.CreateZeroFrameIcon(48);

        Text = Program.IsCanary ? "ZeroFrame [CANARY]" : "ZeroFrame";
        Icon = _bigIcon;
        RestoreWindowBounds();
        BackColor = Color.FromArgb(0, 0, 0);

        _webView = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black };
        Controls.Add(_webView);

        HandleCreated += (_, _) =>
        {
            NativeMethods.SetImmersiveDarkMode(Handle, true);
            // Explicitly push crisp 16x16 + 48x48 icons to Win32 taskbar & titlebar
            NativeMethods.SendMessage(Handle, NativeMethods.WmSetIcon, (IntPtr)NativeMethods.IconSmall, _smallIcon.Handle);
            NativeMethods.SendMessage(Handle, NativeMethods.WmSetIcon, (IntPtr)NativeMethods.IconBig, _bigIcon.Handle);
        };
        HandleCreated += (_, _) => NativeMethods.HideWindowBorder(Handle);
        FormClosed += (_, _) =>
        {
            if (_fullScreenCore != null)
            {
                try { _fullScreenCore.ContainsFullScreenElementChanged -= OnWebViewFullScreenChanged; } catch { }
                _fullScreenCore = null;
            }
            _gameFocusTimer.Stop();
            _gameFocusTimer.Dispose();
            _hiddenTooLongTimer.Stop();
            _hiddenTooLongTimer.Dispose();
            _formCts.Cancel();
            _formCts.Dispose();
            _smallIcon.Dispose();
            _bigIcon.Dispose();
        };
        FormClosing += (_, _) => SaveWindowBounds();
        // WinForms resizes the window itself when it moves to a screen with another scale, but not its minimum.
        DpiChanged += (_, _) => BeginInvoke(() =>
        {
            if (!IsDisposed) MinimumSize = MinimumSizeOn(Screen.FromControl(this));
        });
        Resize += (_, _) =>
        {
            TellWindowState();
            if (WindowState != FormWindowState.Minimized)
            {
                if (!_isWebViewFullScreen) _wasMaximized = WindowState == FormWindowState.Maximized;
            }
            else if (!_showingFromTray)
            {
                BeginInvoke(() =>
                {
                    if (!IsDisposed && WindowState == FormWindowState.Minimized) MinimizeToTray();
                });
            }
        };
        _gameFocusTimer.Tick += (_, _) => CheckForegroundGame();
        _hiddenTooLongTimer.Tick += (_, _) =>
        {
            _hiddenTooLongTimer.Stop();
            if (!IsDisposed && !Visible) Close();
        };
        VisibleChanged += (_, _) =>
        {
            if (IsDisposed) return;
            if (Visible)
            {
                _hiddenTooLongTimer.Stop();
                ResumeWebViewIfSuspended();
                _gameFocusTimer.Start();
            }
            else
            {
                // Already in tray: no polling at all.
                _gameFocusTimer.Stop();
            }
        };
        Load += async (_, _) => await InitWebViewAsync();
    }

    private bool IsGameProcess(string processName)
    {
        if (string.IsNullOrEmpty(processName)) return false;
        if (KnownGameProcesses.Contains(processName)) return true;
        string? reported = _getControllerActiveProcess?.Invoke();
        if (string.IsNullOrWhiteSpace(reported)) return false;
        string reportedStem = Path.GetFileNameWithoutExtension(reported.Trim());
        return string.Equals(reportedStem, processName, StringComparison.OrdinalIgnoreCase);
    }

    private void CheckForegroundGame()
    {
        if (IsDisposed || _suspendInFlight || (!Visible && _webViewSuspended)) return;
        try
        {
            IntPtr hwnd = NativeMethods.GetForegroundWindow();
            if (hwnd == IntPtr.Zero || hwnd == Handle) return;
            NativeMethods.GetWindowThreadProcessId(hwnd, out uint pid);
            if (pid == 0 || pid == (uint)Environment.ProcessId) return;
            if (IsGameProcess(ZeroFramePerfLogger.GetProcessName(hwnd, (int)pid)))
            {
                _ = HideToTrayAndSuspendAsync();
            }
        }
        catch
        {
            // Foreground process exited / access denied: ignore this tick.
        }
    }

    /// <summary>
    /// Hides Studio to the tray (tray icon + hotkeys keep running) and suspends WebView2 so Chromium
    /// releases GPU compositing and throttles JS timers while the game has focus.
    /// </summary>
    private async Task HideToTrayAndSuspendAsync(bool closeIfNotSuspended = true)
    {
        if (IsDisposed || _suspendInFlight) return;
        _suspendInFlight = true;
        bool closeForm = false;
        try
        {
            _gameFocusTimer.Stop();
            Hide();
            // TrySuspendAsync requires the controller to be invisible; hide the control explicitly.
            _webView.Visible = false;
            var core = _webView.CoreWebView2;
            if (core != null && !core.IsSuspended)
            {
                // A playing video would go on with sound in the hidden window, and it can block the suspension.
                await core.ExecuteScriptAsync("document.querySelectorAll('video,audio').forEach((m) => m.pause())");
                if (IsDisposed || Visible) return; // restored in the meantime
                _webViewSuspended = await core.TrySuspendAsync();
                if (!_webViewSuspended) closeForm = true;
            }
        }
        catch
        {
            // Strict quiet mode: suspension failed while a game is focused -> fully close Studio.
            closeForm = true;
        }
        finally
        {
            _suspendInFlight = false;
            if (closeForm && closeIfNotSuspended && !IsDisposed && !Visible)
            {
                // Closing disposes WebView2 (tray, hotkeys and controller live outside this form).
                try { Close(); } catch { }
            }
            // The user may have restored the window while TrySuspendAsync was pending.
            else if (!IsDisposed && Visible) ResumeWebViewIfSuspended();
            // Minimised, but WebView2 refused to sleep: watch on, so a game that opens later closes it.
            else if (closeForm && !IsDisposed) _gameFocusTimer.Start();
        }
    }

    private void ResumeWebViewIfSuspended()
    {
        if (IsDisposed) return;
        try
        {
            if (!_webView.Visible) _webView.Visible = true;
            var core = _webView.CoreWebView2;
            if (core != null && (_webViewSuspended || core.IsSuspended))
            {
                core.Resume();
            }
        }
        catch
        {
            // Ignore: navigation/visibility also resumes WebView2 implicitly.
        }
        finally
        {
            _webViewSuspended = false;
        }
    }

    public void RetryIfNotLoaded()
    {
        if (_webViewInitialized && !_loadedLiveApp && !IsDisposed)
        {
            _ = WaitAndNavigateAsync();
        }
    }

    private string ReadRecentLogTail(int maxLines = 8)
    {
        try
        {
            if (string.IsNullOrEmpty(_controllerLogPath) || !File.Exists(_controllerLogPath))
                return "(No controller.log entries written yet)";
            var lines = File.ReadLines(_controllerLogPath).Reverse().Take(maxLines).Reverse().ToArray();
            return lines.Length > 0 ? string.Join("\n", lines) : "(controller.log is empty)";
        }
        catch
        {
            return "(Unable to read controller.log)";
        }
    }

    private string BuildSplashHtml(bool failed)
    {
        string safeLog = WebUtility.HtmlEncode(_controllerLogPath ?? "%LOCALAPPDATA%\\ZeroFrame\\logs\\controller.log");
        if (!failed)
        {
            return """
                <!doctype html>
                <html><body style="margin:0;height:100vh;background:#000;color:#e6e8ec;font-family:'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;">
                  <div style="width:28px;height:28px;border:3px solid rgba(255,146,97,0.22);border-top-color:#ff9261;border-radius:50%;animation:s 0.8s linear infinite;"></div>
                  <div style="font-size:15px;font-weight:600;letter-spacing:0.3px;">Starting ZeroFrame…</div>
                  <div style="font-size:12px;color:#8a9099;">This takes a few seconds.</div>
                  <style>@keyframes s{to{transform:rotate(360deg)}}</style>
                </body></html>
                """;
        }
        string safeTail = WebUtility.HtmlEncode(ReadRecentLogTail(8));
        return $$"""
            <!doctype html>
            <html><body style="margin:0;height:100vh;background:#000;color:#e6e8ec;font-family:'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;padding:24px;text-align:center;">
              <div style="font-size:16px;font-weight:700;color:#ff9261;">ZeroFrame is not answering yet</div>
              <div style="font-size:12.5px;color:#9aa1ab;max-width:520px;line-height:1.5;">
                The first start can take a little longer while Windows checks the new files.<br/>
                Log file: <code style="color:#d6dbe2;">{{safeLog}}</code>
              </div>
              <pre style="margin:4px 0;padding:10px 12px;max-width:640px;width:100%;max-height:150px;overflow:auto;text-align:left;background:#0c0e12;border:1px solid rgba(255,255,255,0.12);border-radius:8px;color:#b8c0cc;font-size:11px;line-height:1.45;white-space:pre-wrap;word-break:break-all;">{{safeTail}}</pre>
              <div style="display:flex;gap:10px;margin-top:4px;">
                <button onclick="window.chrome.webview.postMessage({type:'splashRetry'})" style="padding:8px 18px;border-radius:8px;border:none;background:#ff9261;color:#0b0c0e;font-weight:700;cursor:pointer;font-size:13px;">
                  Try Again
                </button>
                <button onclick="window.chrome.webview.postMessage({type:'openLogFolder'})" style="padding:8px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:#14171c;color:#e6e8ec;font-weight:600;cursor:pointer;font-size:13px;">
                  Open Log Folder
                </button>
              </div>
            </body></html>
            """;
    }

    private async Task WaitAndNavigateAsync()
    {
        if (IsDisposed || _webView.CoreWebView2 == null) return;
        _webView.CoreWebView2.NavigateToString(BuildSplashHtml(failed: false));

        bool ready = true;
        if (_waitForBackendReady != null)
        {
            ready = await _waitForBackendReady(_formCts.Token);
        }

        if (IsDisposed || _formCts.IsCancellationRequested || _webView.CoreWebView2 == null) return;
        if (ready)
        {
            _loadedLiveApp = true;
            _webView.CoreWebView2.Navigate(_url);
        }
        else
        {
            _webView.CoreWebView2.NavigateToString(BuildSplashHtml(failed: true));
        }
    }

    private async Task InitWebViewAsync()
    {
        try
        {
            string? runtimeVer = null;
            try { runtimeVer = CoreWebView2Environment.GetAvailableBrowserVersionString(); } catch { }
            if (string.IsNullOrWhiteSpace(runtimeVer))
            {
                throw new WebView2RuntimeNotFoundException();
            }

            Directory.CreateDirectory(_userDataFolder);
            var env = await CoreWebView2Environment.CreateAsync(null, _userDataFolder);
            await _webView.EnsureCoreWebView2Async(env);
            _webViewInitialized = true;

            _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
            _webView.CoreWebView2.Settings.AreDevToolsEnabled = false;
            _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
            // F5, Ctrl+R and the browser back keys would throw away unsaved edits. Zooming goes on in OnWebViewKeyDown.
            _webView.CoreWebView2.Settings.AreBrowserAcceleratorKeysEnabled = false;
            _webView.KeyDown += OnWebViewKeyDown;
            _webView.CoreWebView2.ContextMenuRequested += (_, e) =>
            {
                foreach (var item in e.MenuItems.Where((i) => i.Name is "back" or "forward" or "reload").ToList())
                {
                    e.MenuItems.Remove(item);
                }
            };
            // Links that ask for a new window belong in the browser of the player, not in a bare app window.
            _webView.CoreWebView2.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var link) || link.Scheme is not ("http" or "https")) return;
                try
                {
                    Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true });
                }
                catch
                {
                    ShowNotice("The link could not be opened in your browser.");
                }
            };

            _fullScreenCore = _webView.CoreWebView2;
            _fullScreenCore.ContainsFullScreenElementChanged += OnWebViewFullScreenChanged;

            var allowedUri = new Uri(_url);
            _webView.CoreWebView2.NavigationStarting += (_, e) =>
            {
                if (!string.IsNullOrEmpty(e.Uri) &&
                    !IsSameOrigin(e.Uri, allowedUri) &&
                    !e.Uri.Equals("about:blank", StringComparison.OrdinalIgnoreCase) &&
                    !e.Uri.StartsWith("data:text/html", StringComparison.OrdinalIgnoreCase))
                {
                    e.Cancel = true;
                }
            };
            await _webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(WindowFrameScript);
            _webView.CoreWebView2.DOMContentLoaded += (_, _) => TellWindowState(always: true);
            _webView.CoreWebView2.WebMessageReceived += (_, e) =>
            {
                if (HandleWindowMessage(e.WebMessageAsJson)) return;
                if (!string.IsNullOrEmpty(e.Source) &&
                    IsSameOrigin(e.Source, allowedUri))
                {
                    HandleWebMessage(e.WebMessageAsJson);
                }
                else if (string.IsNullOrEmpty(e.Source) ||
                    e.Source.Equals("about:blank", StringComparison.OrdinalIgnoreCase) ||
                    e.Source.StartsWith("data:text/html", StringComparison.OrdinalIgnoreCase))
                {
                    HandleSplashWebMessage(e.WebMessageAsJson);
                }
            };

            await WaitAndNavigateAsync();
        }
        catch (Exception) when (IsDisposed)
        {
            // the window was closed while its browser was still starting: nothing to report
        }
        catch (WebView2RuntimeNotFoundException)
        {
            var choice = MessageBox.Show(
                "Microsoft Edge WebView2 Runtime is required for the built-in ZeroFrame Studio window.\n\n" +
                "Click YES to open ZeroFrame Studio in your regular browser right now (works immediately!), or NO to open Microsoft's official WebView2 download page.",
                "ZeroFrame — WebView2 Runtime Needed",
                MessageBoxButtons.YesNoCancel,
                MessageBoxIcon.Information
            );
            if (choice == DialogResult.Yes)
            {
                Process.Start(new ProcessStartInfo(_url) { UseShellExecute = true });
            }
            else if (choice == DialogResult.No)
            {
                Process.Start(new ProcessStartInfo("https://go.microsoft.com/fwlink/p/?LinkId=2124703") { UseShellExecute = true });
            }
            BeginInvoke(Close);
        }
        catch (Exception ex)
        {
            Program.LogCrash("WebView2 initialization failed", ex);
            try
            {
                var choice = MessageBox.Show(
                    "ZeroFrame Studio could not start its built-in browser (WebView2).\n\n" +
                    "Click YES to open ZeroFrame Studio in your regular browser instead, or NO to close this window. " +
                    "ZeroFrame keeps running in the tray either way.\n\nDetails were saved to:\n" + Program.CrashLogPath,
                    "ZeroFrame — Studio Window Problem",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (choice == DialogResult.Yes)
                {
                    Process.Start(new ProcessStartInfo(_url) { UseShellExecute = true });
                }
                if (!IsDisposed) BeginInvoke(Close);
            }
            catch
            {
                // never let the fallback prompt itself crash the host
            }
        }
    }

    /// <summary>The browser keys are off, so Ctrl with +, - or 0 is handled here.</summary>
    private void OnWebViewKeyDown(object? sender, KeyEventArgs e)
    {
        if (!e.Control || e.Alt) return;
        double? zoom = e.KeyCode switch
        {
            Keys.Oemplus or Keys.Add => Math.Min(2.0, _webView.ZoomFactor + 0.1),
            Keys.OemMinus or Keys.Subtract => Math.Max(0.5, _webView.ZoomFactor - 0.1),
            Keys.D0 or Keys.NumPad0 => 1.0,
            _ => null,
        };
        if (zoom == null) return;
        _webView.ZoomFactor = zoom.Value;
        e.Handled = true;
    }

    private void OnWebViewFullScreenChanged(object? sender, object e)
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            try { BeginInvoke(() => OnWebViewFullScreenChanged(sender, e)); } catch { }
            return;
        }
        var core = _webView.CoreWebView2;
        if (IsDisposed || core == null) return;
        ApplyWebViewFullScreen(core.ContainsFullScreenElement);
    }

    private void ApplyWebViewFullScreen(bool enterFullScreen)
    {
        if (enterFullScreen)
        {
            if (!_isWebViewFullScreen)
            {
                _preFullScreenBorderStyle = FormBorderStyle;
                _preFullScreenWindowState = WindowState;
                _preFullScreenBounds = Bounds;
            }
            _isWebViewFullScreen = true;

            FormBorderStyle = FormBorderStyle.None;
            if (WindowState == FormWindowState.Maximized)
            {
                // Standard WinForms quirk: cycle Normal -> Maximized after removing the border so it covers the taskbar cleanly.
                WindowState = FormWindowState.Normal;
            }
            WindowState = FormWindowState.Maximized;
        }
        else if (_isWebViewFullScreen)
        {
            _isWebViewFullScreen = false;
            FormBorderStyle = _preFullScreenBorderStyle;
            if (_preFullScreenWindowState == FormWindowState.Normal)
            {
                WindowState = FormWindowState.Normal;
                if (!_preFullScreenBounds.IsEmpty)
                {
                    Bounds = _preFullScreenBounds;
                }
            }
            else if (_preFullScreenWindowState == FormWindowState.Maximized && WindowState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Normal;
                WindowState = FormWindowState.Maximized;
            }
            else
            {
                WindowState = _preFullScreenWindowState;
            }
        }
        TellWindowState();
    }

    // ---- The window has no Windows title bar: the top of the page is the title bar ----

    /// <summary>
    /// Runs in every page of the window, also the start and the error screen. The empty parts of the header move the
    /// window, its upper edge sizes it, and elements with data-wc are the window buttons. A page without the ZeroFrame
    /// header gets its own buttons. The dark area around an open dialog counts as header too, a dialog itself does not.
    /// </summary>
    private const string WindowFrameScript = """
        (() => {
          if (window.top !== window) return;
          window.zfWindow = true;
          const post = (type, extra) => window.chrome.webview.postMessage({ type, ...extra });
          const own = 'button,a,input,select,textarea,label,summary,video,canvas,pre,code,[role=button],[role=slider],[tabindex]:not([tabindex="-1"])';
          const ofHeader = (t) => {
            if (!(t instanceof Element) || t.closest(own)) return false;
            if (t.closest('.hd')) return true;
            if (t.querySelector('video,canvas')) return false;
            const r = t.getBoundingClientRect();
            return r.top <= 0 && r.left <= 0 && r.right >= innerWidth - 1 && r.bottom >= innerHeight - 1;
          };
          const heightOfHeader = () => document.querySelector('.hd')?.offsetHeight || 48;
          const buttonAt = (e) => {
            const hit = e.target instanceof Element && e.target.closest('[data-wc]');
            if (hit) return hit;
            if (!ofHeader(e.target)) return null;
            return [...document.querySelectorAll('[data-wc]')].find((b) => {
              const r = b.getBoundingClientRect();
              return r.width && e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
            }) ?? null;
          };
          addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target instanceof Element && e.target.closest('.zfw-top')) {
              post('windowSize', { edge: e.clientX < 12 ? 'left' : e.clientX > innerWidth - 12 ? 'right' : 'top' });
            } else if (e.clientY < heightOfHeader() && !buttonAt(e) && ofHeader(e.target)) {
              post('windowMove');
            }
          }, true);
          addEventListener('click', (e) => {
            const b = buttonAt(e);
            if (!b) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            post('windowButton', { button: b.getAttribute('data-wc') });
          }, true);
          addEventListener('keydown', (e) => {
            if (e.key !== 'F11' || e.repeat) return;
            e.preventDefault();
            if (document.fullscreenElement) void document.exitFullscreen();
            else void document.documentElement.requestFullscreen();
          });
          addEventListener('DOMContentLoaded', () => {
            const css = new CSSStyleSheet();
            css.replaceSync(`
              .zfw-top{position:fixed;top:0;left:0;right:0;height:5px;z-index:2147483647;cursor:ns-resize}
              html[data-win=max] .zfw-top,html[data-win=full] .zfw-top{display:none}
              .zfw{position:fixed;top:0;right:0;z-index:2147483646;display:flex}
              html:has(.hd) .zfw{display:none}
              .zfw button{width:46px;height:40px;border:0;background:none;color:#aeb4bd;font:10px "Segoe Fluent Icons","Segoe MDL2 Assets"}
              .zfw button:hover{background:rgba(255,255,255,.12);color:#fff}.zfw button:last-child:hover{background:#c42b1c}`);
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, css];
            const top = document.createElement('div');
            top.className = 'zfw-top';
            const bar = document.createElement('div');
            bar.className = 'zfw';
            for (const [id, name, sign] of [['min', 'Minimise', 0xE921], ['max', 'Maximise or restore', 0xE922], ['close', 'Close', 0xE8BB]]) {
              const b = document.createElement('button');
              b.setAttribute('data-wc', id);
              b.setAttribute('aria-label', name);
              b.title = name;
              b.textContent = String.fromCharCode(sign);
              bar.append(b);
            }
            document.documentElement.append(top, bar);
          });
        })();
        """;

    private string _toldWindowState = "";
    private long _lastMoveClick;
    private Point _lastMovePoint;

    /// <summary>The page shows another middle button while the window is maximised or full screen.</summary>
    private void TellWindowState(bool always = false)
    {
        if (!_webViewInitialized || _webView.CoreWebView2 == null || WindowState == FormWindowState.Minimized) return;
        string state = _isWebViewFullScreen ? "full" : WindowState == FormWindowState.Maximized ? "max" : "normal";
        if (state == _toldWindowState && !always) return;
        _toldWindowState = state;
        _ = _webView.CoreWebView2.ExecuteScriptAsync($"document.documentElement.dataset.win='{state}'");
    }

    private bool HandleWindowMessage(string rawJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("type", out var t)) return false;
            switch (t.GetString())
            {
                // Posted: moving and sizing run their own message loop, which must not start inside a WebView2 event.
                case "windowMove":
                    BeginInvoke(MoveByHeader);
                    return true;
                case "windowSize":
                    int edge = (root.TryGetProperty("edge", out var ed) ? ed.GetString() : null) switch
                    {
                        "left" => NativeMethods.HtTopLeft,
                        "right" => NativeMethods.HtTopRight,
                        _ => NativeMethods.HtTop,
                    };
                    BeginInvoke(() =>
                    {
                        if (!IsDisposed && WindowState == FormWindowState.Normal) NativeMethods.HoldFrame(Handle, edge);
                    });
                    return true;
                case "windowButton":
                    string? button = root.TryGetProperty("button", out var b) ? b.GetString() : null;
                    BeginInvoke(() =>
                    {
                        if (IsDisposed) return;
                        if (button == "min") WindowState = FormWindowState.Minimized;
                        else if (button == "max") ToggleMaximized();
                        else if (button == "close") Close();
                    });
                    return true;
                default:
                    return false;
            }
        }
        catch
        {
            return false;
        }
    }

    private void MoveByHeader()
    {
        if (IsDisposed || _isWebViewFullScreen) return;
        // Windows never sees the double click, because the first click already went to its own move loop.
        long now = Environment.TickCount64;
        Point at = Control.MousePosition;
        Size slack = SystemInformation.DoubleClickSize;
        bool second = now - _lastMoveClick <= SystemInformation.DoubleClickTime
            && Math.Abs(at.X - _lastMovePoint.X) <= slack.Width && Math.Abs(at.Y - _lastMovePoint.Y) <= slack.Height;
        _lastMoveClick = second ? 0 : now;
        _lastMovePoint = at;
        if (second) ToggleMaximized();
        else NativeMethods.HoldFrame(Handle, NativeMethods.HtCaption);
    }

    private void ToggleMaximized()
    {
        if (_isWebViewFullScreen)
        {
            _ = _webView.CoreWebView2?.ExecuteScriptAsync("document.exitFullscreen()");
            return;
        }
        WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
    }

    /// <summary>
    /// Gives the area of the title bar to the page. The window keeps its normal style, so shadow, snapping, the
    /// animations and the (invisible) sizing edges left, right and below stay as Windows draws them.
    /// </summary>
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == NativeMethods.WmNcCalcSize && FormBorderStyle != FormBorderStyle.None)
        {
            int top = Marshal.ReadInt32(m.LParam, 4);
            base.WndProc(ref m);
            // A maximised window reaches over the edge of the screen by the width of its frame.
            if (NativeMethods.IsZoomed(m.HWnd)) top += NativeMethods.FrameHeight(m.HWnd);
            Marshal.WriteInt32(m.LParam, 4, top);
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }

    private void HandleSplashWebMessage(string rawJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            string? type = doc.RootElement.TryGetProperty("type", out var t) ? t.GetString() : null;
            if (type == "splashRetry")
            {
                _onRetryBackend?.Invoke();
                BeginInvoke(() => _ = WaitAndNavigateAsync());
            }
            else if (type == "openLogFolder" && !string.IsNullOrEmpty(_controllerLogPath))
            {
                string? dir = Path.GetDirectoryName(_controllerLogPath);
                if (!string.IsNullOrEmpty(dir))
                {
                    Directory.CreateDirectory(dir);
                    Process.Start(new ProcessStartInfo("explorer.exe", $"\"{dir}\"") { UseShellExecute = true });
                }
            }
        }
        catch
        {
            // ignore malformed splash messages
        }
    }

    /// <summary>Posted, because a dialog must not open inside a WebView2 event.</summary>
    private void ShowNotice(string text) => BeginInvoke(() =>
    {
        if (!IsDisposed) MessageBox.Show(this, text, "ZeroFrame", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    });

    private async Task SendHotkeyStatusAsync()
    {
        try
        {
            var failed = _refreshHotkeys == null ? null : await _refreshHotkeys();
            if (failed == null || IsDisposed) return;
            _webView.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "hotkeyStatus", failed }));
        }
        catch
        {
            // the window was closed in the meantime
        }
    }

    private void HandleWebMessage(string rawJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            var root = doc.RootElement;
            string? type = root.TryGetProperty("type", out var t) ? t.GetString() : null;

            if (type == "minimizeToTray")
            {
                BeginInvoke(MinimizeToTray);
            }
            else if (type == "refreshHotkeys")
            {
                _ = SendHotkeyStatusAsync();
            }
            else if (type == "widgetPrefsUpdated")
            {
                _onWidgetPrefsUpdated?.Invoke();
            }
            else if (type == "copyFileToClipboard" && root.TryGetProperty("path", out var p1) && p1.GetString() is { Length: > 0 } filePath)
            {
                if (File.Exists(filePath))
                {
                    try
                    {
                        var list = new StringCollection { filePath };
                        Clipboard.SetFileDropList(list);
                    }
                    catch
                    {
                        ShowNotice("The file could not be copied because another program is using the clipboard. Try again.");
                    }
                }
                else
                {
                    ShowNotice($"This file no longer exists:\n{filePath}");
                }
            }
            else if (type == "revealInExplorer" && root.TryGetProperty("path", out var p2) && p2.GetString() is { Length: > 0 } target)
            {
                if (File.Exists(target))
                {
                    Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{target}\"") { UseShellExecute = true });
                }
                else if (Directory.Exists(target))
                {
                    Process.Start(new ProcessStartInfo("explorer.exe", $"\"{target}\"") { UseShellExecute = true });
                }
                else
                {
                    ShowNotice($"This file or folder no longer exists:\n{target}");
                }
            }
            else if (type == "openExternalUrl" && root.TryGetProperty("url", out var uProp) && uProp.GetString() is { Length: > 0 } extUrl)
            {
                var localUri = new Uri(_url);
                bool allowed =
                    IsSameOrigin(extUrl, localUri) ||
                    extUrl.StartsWith("https://obsproject.com/", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://www.guru3d.com/", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://www.msi.com/", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://github.com/ghostarun/zeroframe-releases", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://ntfy.sh/", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://play.google.com/store/apps/details?id=io.heckel.ntfy", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://apps.apple.com/app/ntfy/", StringComparison.OrdinalIgnoreCase) ||
                    extUrl.StartsWith("https://support.discord.com/hc/en-us/articles/", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(extUrl, "ms-settings:gaming-gamemode", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(extUrl, "ms-settings:display-advancedgraphics", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(extUrl, "ms-settings:sound", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(extUrl, "ms-settings:powersleep", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(extUrl, "ms-settings:startupapps", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(extUrl, "ms-settings:display", StringComparison.OrdinalIgnoreCase);
                if (allowed)
                {
                    Process.Start(new ProcessStartInfo(extUrl) { UseShellExecute = true });
                }
            }
            else if (type == "widgetTroubleshoot" && root.TryGetProperty("action", out var actProp) && actProp.GetString() is { Length: > 0 } wAct)
            {
                var result = _onWidgetTroubleshoot?.Invoke(wAct);
                if (result != null)
                {
                    string resp = JsonSerializer.Serialize(new
                    {
                        type = "widgetTroubleshootResult",
                        action = result.Action,
                        ok = result.Ok,
                        screen = result.Screen,
                        monitors = result.Monitors,
                        message = result.Message,
                        prefsChanged = result.PrefsChanged
                    });
                    _webView.CoreWebView2?.PostWebMessageAsJson(resp);
                }
            }
            else if (type == "launchInstaller" && _isPlayingOrRecording?.Invoke() == true)
            {
                // The installer closes ZeroFrame, and with it the recording. A match may have started during the download.
                ShowNotice("The update is ready, but a game or a recording is running. Finish it first, then click the update again.");
            }
            else if (type == "launchInstaller" && root.TryGetProperty("path", out var instProp) && instProp.GetString() is { Length: > 0 } instPath)
            {
                string expectedDir = Path.GetFullPath(Path.Combine(
                    _appDataDir,
                    "updates"
                )).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                string fullInst = Path.GetFullPath(instPath);
                string? expectedSha = root.TryGetProperty("sha256", out var shaProp) ? shaProp.GetString()?.Trim().ToLowerInvariant() : null;
                bool verified = false;
                if (File.Exists(fullInst) &&
                    fullInst.StartsWith(expectedDir, StringComparison.OrdinalIgnoreCase) &&
                    fullInst.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrEmpty(expectedSha) &&
                    expectedSha.Length == 64)
                {
                    // Re-verify SHA-256 on disk right before launching (B8)
                    using var fs = File.OpenRead(fullInst);
                    string actualSha = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(fs)).ToLowerInvariant();
                    if (string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
                    {
                        verified = true;
                        try
                        {
                            Process.Start(new ProcessStartInfo(fullInst) { UseShellExecute = true });
                        }
                        catch
                        {
                            ShowNotice("The update was not started. ZeroFrame stays on the current version.");
                        }
                    }
                }
                if (!verified)
                {
                    ShowNotice("The update file is missing or damaged, so it was not started. Download the update again.");
                }
            }
            else if (type == "pickVideoFile")
            {
                using var dlg = new OpenFileDialog
                {
                    Title = "Import Video Clip",
                    Filter = "Video Files (*.mkv;*.mp4;*.mov;*.webm)|*.mkv;*.mp4;*.mov;*.webm|All Files (*.*)|*.*"
                };
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    string resp = JsonSerializer.Serialize(new { type = "videoFilePicked", path = dlg.FileName });
                    _webView.CoreWebView2?.PostWebMessageAsJson(resp);
                }
            }
            else if (type == "pickFolder")
            {
                using var dlg = new FolderBrowserDialog
                {
                    Description = root.TryGetProperty("title", out var ti) && ti.GetString() is { Length: > 0 } pickTitle ? pickTitle : "Choose ZeroFrame Clips Folder",
                    UseDescriptionForTitle = true
                };
                if (root.TryGetProperty("currentPath", out var cp) && cp.GetString() is { Length: > 0 } cur && Directory.Exists(cur))
                {
                    dlg.InitialDirectory = cur;
                }
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    // Said back, so the Studio knows which folder was asked for.
                    string? purpose = root.TryGetProperty("purpose", out var pu) ? pu.GetString() : null;
                    string resp = JsonSerializer.Serialize(new { type = "folderPicked", path = dlg.SelectedPath, purpose });
                    _webView.CoreWebView2?.PostWebMessageAsJson(resp);
                }
            }
        }
        catch
        {
            // ignore malformed messages
        }
    }
}

internal sealed record VocalDspEvent(
    string Kind,
    double PeakDb,
    double BaselineDb,
    double SpeechAnchorDb,
    double DeltaOverSpeechDb,
    int DurationMs,
    int BurstCount,
    double ClipRatio,
    double Intermittency,
    double VoicingRatio,
    double Confidence,
    DateTime EventStartUtc,
    DateTime PeakUtc
);

internal sealed class BiquadDsp
{
    private double _x1, _x2, _y1, _y2;
    private readonly double _b0, _b1, _b2, _a1, _a2;

    public BiquadDsp(bool highpass, double cutoffHz, int sampleRate, double q = 0.7071067811865476)
    {
        double w0 = 2.0 * Math.PI * Math.Clamp(cutoffHz, 20.0, sampleRate * 0.45) / sampleRate;
        double cosW0 = Math.Cos(w0);
        double alpha = Math.Sin(w0) / (2.0 * q);
        double a0 = 1.0 + alpha;
        if (highpass)
        {
            _b0 = (1.0 + cosW0) / 2.0 / a0;
            _b1 = -(1.0 + cosW0) / a0;
            _b2 = (1.0 + cosW0) / 2.0 / a0;
        }
        else
        {
            _b0 = (1.0 - cosW0) / 2.0 / a0;
            _b1 = (1.0 - cosW0) / a0;
            _b2 = (1.0 - cosW0) / 2.0 / a0;
        }
        _a1 = (-2.0 * cosW0) / a0;
        _a2 = (1.0 - alpha) / a0;
    }

    public double Process(double x)
    {
        double y = _b0 * x + _b1 * _x1 + _b2 * _x2 - _a1 * _y1 - _a2 * _y2;
        _x2 = _x1;
        _x1 = x;
        _y2 = _y1;
        _y1 = y;
        return y;
    }

    public void Reset()
    {
        _x1 = _x2 = _y1 = _y2 = 0;
    }
}

/// <summary>
/// Pure, deterministic scalar C# Engine A DSP core (zero native handle coupling, unit-testable via recorded PCM).
/// Uses a 180-3800 Hz vocal bandpass, 40ms pitch/voicing window (20ms hop), active speech-level anchor
/// (fixing talk-as-laugh on gated mics), voicing-intermittency laugh scoring, and exact eventStartUtc timestamps.
/// </summary>
internal sealed class VocalDspCore
{
    public const int SampleRate = 16000;
    public const int HopMs = 20;
    public const int HopSamples = SampleRate * HopMs / 1000; // 320
    public const int PitchWinSamples = HopSamples * 2;        // 640 (40ms -> >=3.4 periods @ 85Hz)

    private readonly struct SubFrame
    {
        public double RmsDb { get; init; }
        public double RawPeakDb { get; init; }
        public double RawClipRatio { get; init; }
        public double Zcr { get; init; }
        public bool Voiced { get; init; }
        public DateTime Utc { get; init; }
    }

    private readonly BiquadDsp _hpf = new(true, 95.0, SampleRate);
    private readonly BiquadDsp _lpf = new(false, 3800.0, SampleRate);
    private readonly double[] _prevHopFiltered = new double[HopSamples];
    private readonly double[] _pitchBuf = new double[PitchWinSamples];
    private readonly double[] _noiseRing = new double[500];
    private readonly double[] _speechRing = new double[600];
    private readonly List<SubFrame> _eventFrames = new(90);

    private int _noiseIdx, _noiseCount;
    private int _speechIdx, _speechCount;
    private int _quietBridgeFrames;
    private DateTime _lastFiredUtc = DateTime.MinValue;

    public void Reset()
    {
        _hpf.Reset();
        _lpf.Reset();
        Array.Clear(_prevHopFiltered);
        Array.Clear(_pitchBuf);
        Array.Clear(_noiseRing);
        Array.Clear(_speechRing);
        _eventFrames.Clear();
        _noiseIdx = _noiseCount = 0;
        _speechIdx = _speechCount = 0;
        _quietBridgeFrames = 0;
        _lastFiredUtc = DateTime.MinValue;
    }

    public VocalDspEvent? FeedHop(ReadOnlySpan<short> hopPcm, DateTime frameUtc)
    {
        if (hopPcm.Length < HopSamples) return null;

        double sumSq = 0;
        int rawMaxAbs = 0;
        int rawClipped = 0;
        int zc = 0;
        int prevSign = 0;

        // Shift previous 20ms hop into first half of 40ms pitch window
        Array.Copy(_prevHopFiltered, 0, _pitchBuf, 0, HopSamples);

        for (int i = 0; i < HopSamples; i++)
        {
            short raw = hopPcm[i];
            int absRaw = raw < 0 ? -raw : raw;
            if (absRaw > rawMaxAbs) rawMaxAbs = absRaw;
            if (absRaw >= 30500) rawClipped++;

            double norm = raw / 32768.0;
            double v = _lpf.Process(_hpf.Process(norm));
            _prevHopFiltered[i] = v;
            _pitchBuf[HopSamples + i] = v;

            sumSq += v * v;
            int sign = v >= 0 ? 1 : -1;
            if (i > 0 && sign != prevSign && Math.Abs(v) > 0.008) zc++;
            prevSign = sign;
        }

        double rms = Math.Sqrt(sumSq / HopSamples);
        double rawPeak = rawMaxAbs / 32768.0;
        double rmsDb = rms > 1e-6 ? 20.0 * Math.Log10(rms) : -96.0;
        double rawPeakDb = rawPeak > 1e-6 ? 20.0 * Math.Log10(rawPeak) : -96.0;
        double voicing = rmsDb > -44.0 ? ComputeVoicing40Ms(_pitchBuf) : 0.0;

        var sf = new SubFrame
        {
            RmsDb = rmsDb,
            RawPeakDb = rawPeakDb,
            RawClipRatio = (double)rawClipped / HopSamples,
            Zcr = (double)zc / HopSamples,
            Voiced = voicing >= 0.34,
            Utc = frameUtc
        };

        double noiseFloor = ComputePercentile(_noiseRing, _noiseCount, 0.25, -64.0, -32.0);
        double speechAnchor = _speechCount >= 25
            ? ComputePercentile(_speechRing, _speechCount, 0.55, -32.0, -14.0)
            : -24.0;

        double entryDb = Math.Max(-26.0, speechAnchor + 3.5);
        bool elevated = rmsDb >= entryDb;

        if (elevated)
        {
            _eventFrames.Add(sf);
            _quietBridgeFrames = 0;
            if (_eventFrames.Count >= 85)
            {
                return EvaluateSegment(noiseFloor, speechAnchor);
            }
        }
        else if (_eventFrames.Count > 0)
        {
            _quietBridgeFrames++;
            _eventFrames.Add(sf);
            if (_quietBridgeFrames > 13)
            {
                int trimEnd = Math.Max(0, _eventFrames.Count - _quietBridgeFrames);
                if (trimEnd < _eventFrames.Count)
                {
                    _eventFrames.RemoveRange(trimEnd, _eventFrames.Count - trimEnd);
                }
                return EvaluateSegment(noiseFloor, speechAnchor);
            }
        }
        else
        {
            if (rmsDb > -80.0)
            {
                _noiseRing[_noiseIdx] = rmsDb;
                _noiseIdx = (_noiseIdx + 1) % _noiseRing.Length;
                if (_noiseCount < _noiseRing.Length) _noiseCount++;
            }
            if (rmsDb >= -34.0 && sf.Voiced)
            {
                _speechRing[_speechIdx] = rmsDb;
                _speechIdx = (_speechIdx + 1) % _speechRing.Length;
                if (_speechCount < _speechRing.Length) _speechCount++;
            }
        }

        return null;
    }

    private VocalDspEvent? EvaluateSegment(double noiseFloor, double speechAnchor)
    {
        int count = _eventFrames.Count;
        int durMs = count * HopMs;
        if (durMs < 200 || count == 0)
        {
            _eventFrames.Clear();
            _quietBridgeFrames = 0;
            return null;
        }

        DateTime eventStartUtc = _eventFrames[0].Utc;
        DateTime peakUtc = eventStartUtc;

        double maxPeakDb = -96;
        double maxRmsDb = -96;
        double sumRmsDb = 0;
        double sumClip = 0;
        double maxClip = 0;
        double sumZcr = 0;
        int voicedFrames = 0;
        int voicedTransitions = 0;
        int sustainedHighFrames = 0;

        for (int i = 0; i < count; i++)
        {
            var f = _eventFrames[i];
            if (f.RawPeakDb > maxPeakDb) maxPeakDb = f.RawPeakDb;
            if (f.RmsDb > maxRmsDb)
            {
                maxRmsDb = f.RmsDb;
                peakUtc = f.Utc;
            }
            sumRmsDb += f.RmsDb;
            sumClip += f.RawClipRatio;
            if (f.RawClipRatio > maxClip) maxClip = f.RawClipRatio;
            sumZcr += f.Zcr;
            if (f.Voiced) voicedFrames++;
            if (i > 0 && f.Voiced != _eventFrames[i - 1].Voiced) voicedTransitions++;
            if (f.RmsDb >= speechAnchor + 7.0) sustainedHighFrames++;
        }

        double avgRmsDb = sumRmsDb / count;
        double avgClip = sumClip / count;
        double avgZcr = sumZcr / count;
        double deltaOverSpeech = maxRmsDb - speechAnchor;
        double avgDeltaOverSpeech = avgRmsDb - speechAnchor;
        int sustainedHighMs = sustainedHighFrames * HopMs;
        double voicingRatio = (double)voicedFrames / count;
        double intermittency = count > 2 ? (double)voicedTransitions / (count - 1) : 0.0;

        var peakIdx = new List<int>(12);
        double burstFloor = speechAnchor + 2.0;
        for (int i = 1; i < count - 1; i++)
        {
            double prev = _eventFrames[i - 1].RmsDb;
            double cur = _eventFrames[i].RmsDb;
            double next = _eventFrames[i + 1].RmsDb;
            if (cur >= prev && cur > next && cur >= burstFloor)
            {
                if (peakIdx.Count == 0) peakIdx.Add(i);
                else
                {
                    int last = peakIdx[^1];
                    int gapMs = (i - last) * HopMs;
                    if (gapMs >= 80)
                    {
                        double trough = cur;
                        for (int k = last; k <= i; k++)
                        {
                            if (_eventFrames[k].RmsDb < trough) trough = _eventFrames[k].RmsDb;
                        }
                        if (Math.Min(_eventFrames[last].RmsDb, cur) - trough >= 4.8) peakIdx.Add(i);
                        else if (cur > _eventFrames[last].RmsDb) peakIdx[^1] = i;
                    }
                    else if (cur > _eventFrames[last].RmsDb) peakIdx[^1] = i;
                }
            }
        }

        int rhythmicGaps = 0;
        for (int i = 1; i < peakIdx.Count; i++)
        {
            int gapMs = (peakIdx[i] - peakIdx[i - 1]) * HopMs;
            if (gapMs >= 80 && gapMs <= 320) rhythmicGaps++;
        }

        int burstCount = peakIdx.Count;
        _eventFrames.Clear();
        _quietBridgeFrames = 0;

        // 2.5s anti-bounce only (controller handles Replay Buffer cooldown; Full Match drops all distinct moments)
        if ((eventStartUtc - _lastFiredUtc).TotalSeconds < 2.5) return null;
        if (voicingRatio < 0.08 && avgClip < 0.04 && sustainedHighMs < 240) return null;

        bool isClippedRage = (avgClip >= 0.025 || maxClip >= 0.09) && maxPeakDb >= -8.5 && deltaOverSpeech >= 6.5 && sustainedHighMs >= 240;
        bool isSustainedRage = sustainedHighMs >= 440 && avgDeltaOverSpeech >= 6.5 && deltaOverSpeech >= 8.5 && avgZcr >= 0.13 && intermittency < 0.22 && rhythmicGaps < 2;
        bool isLaugh = burstCount >= 4 && rhythmicGaps >= 3 && durMs >= 500 && deltaOverSpeech >= 4.0 && maxPeakDb >= -18.0 && avgClip < 0.035 && intermittency >= 0.11;
        bool isHype = deltaOverSpeech >= 8.0 && maxPeakDb >= -14.0 && sustainedHighMs >= 200 && voicingRatio >= 0.22;

        if (!isClippedRage && !isSustainedRage && !isLaugh && !isHype) return null;

        string kind;
        double confidence;
        if (isClippedRage || isSustainedRage)
        {
            kind = "rage";
            confidence = Math.Clamp(0.62 + Math.Min(0.18, avgClip * 2.4) + Math.Min(0.14, Math.Max(0, deltaOverSpeech - 7.0) / 18.0), 0.58, 0.94);
        }
        else if (isLaugh)
        {
            kind = "laugh";
            confidence = Math.Clamp(0.60 + Math.Min(0.18, (burstCount - 3) * 0.045) + Math.Min(0.12, intermittency * 0.35), 0.58, 0.92);
        }
        else
        {
            kind = "hype";
            confidence = Math.Clamp(0.58 + Math.Min(0.26, Math.Max(0, deltaOverSpeech - 7.0) / 16.0), 0.56, 0.92);
        }

        _lastFiredUtc = eventStartUtc;
        return new VocalDspEvent(
            kind,
            maxPeakDb,
            noiseFloor,
            speechAnchor,
            deltaOverSpeech,
            durMs,
            burstCount,
            avgClip,
            intermittency,
            voicingRatio,
            confidence,
            eventStartUtc,
            peakUtc
        );
    }

    private static double ComputeVoicing40Ms(double[] buf)
    {
        const int minLag = 35;  // ~457 Hz @ 16kHz
        const int maxLag = 188; // ~85 Hz @ 16kHz
        double e0 = 0;
        for (int i = 0; i < buf.Length; i++) e0 += buf[i] * buf[i];
        if (e0 < 1e-7) return 0;

        double best = 0;
        for (int lag = minLag; lag <= maxLag; lag += 2)
        {
            double dot = 0, eA = 0, eB = 0;
            int n = buf.Length - lag;
            for (int i = 0; i < n; i++)
            {
                double a = buf[i];
                double b = buf[i + lag];
                dot += a * b;
                eA += a * a;
                eB += b * b;
            }
            double denom = Math.Sqrt(eA * eB);
            if (denom > 1e-9)
            {
                double r = dot / denom;
                if (r > best) best = r;
            }
        }
        return Math.Clamp(best, 0, 1);
    }

    private static double ComputePercentile(double[] ring, int count, double p, double minVal, double maxVal)
    {
        if (count == 0) return minVal;
        double[] copy = new double[count];
        Array.Copy(ring, 0, copy, 0, count);
        Array.Sort(copy);
        int idx = Math.Clamp((int)Math.Floor(count * p), 0, count - 1);
        return Math.Clamp(copy[idx], minVal, maxVal);
    }
}

internal sealed class MicHypeMonitor : IDisposable
{
    private const int SampleRate = VocalDspCore.SampleRate;
    private const int ChunkMs = 100;
    private const int SamplesPerChunk = SampleRate * ChunkMs / 1000;
    private const int BufferCount = 3;
    private const uint CallbackEvent = 0x00050000;
    private const uint WhdrDone = 0x00000001;

    private readonly Action<VocalDspEvent> _onVocalEvent;
    private readonly VocalDspCore _dsp = new();
    private readonly object _deviceLock = new();
    private volatile bool _enabled = false;
    private volatile bool _gameActive = false;
    private volatile bool _running = false;
    private volatile bool _disposed;
    private DateTime _lastBufferUtc = DateTime.UtcNow;

    private IntPtr _hWaveIn = IntPtr.Zero;
    private AutoResetEvent? _waveEvent;
    private Thread? _workerThread;
    private readonly List<(GCHandle HeaderHandle, GCHandle DataHandle)> _buffers = new();

    public MicHypeMonitor(Action<VocalDspEvent> onVocalEvent)
    {
        _onVocalEvent = onVocalEvent;
    }

    public void SetEnabled(bool enabled)
    {
        _enabled = enabled;
        SyncDeviceState();
    }

    public void SetGameActive(bool gameActive)
    {
        _gameActive = gameActive;
        SyncDeviceState();
    }

    private void SyncDeviceState()
    {
        if (_disposed) return;
        bool shouldRun = _enabled && _gameActive;
        if (shouldRun && !_running) Start();
        else if (!shouldRun && _running) Stop();
    }

    public void Start()
    {
        lock (_deviceLock)
        {
            if (_disposed || _running || _hWaveIn != IntPtr.Zero) return;
            try
            {
                _dsp.Reset();
                _lastBufferUtc = DateTime.UtcNow;

                var fmt = new NativeMethods.WAVEFORMATEX
                {
                    wFormatTag = 1,
                    nChannels = 1,
                    nSamplesPerSec = SampleRate,
                    wBitsPerSample = 16,
                    nBlockAlign = 2,
                    nAvgBytesPerSec = SampleRate * 2,
                    cbSize = 0
                };

                _waveEvent = new AutoResetEvent(false);
                IntPtr eventHandle = _waveEvent.SafeWaitHandle.DangerousGetHandle();
                uint res = NativeMethods.waveInOpenEvent(out _hWaveIn, uint.MaxValue, ref fmt, eventHandle, IntPtr.Zero, CallbackEvent);
                if (res != 0 || _hWaveIn == IntPtr.Zero)
                {
                    _waveEvent.Dispose();
                    _waveEvent = null;
                    return;
                }

                int headerSize = Marshal.SizeOf<NativeMethods.WAVEHDR>();
                for (int i = 0; i < BufferCount; i++)
                {
                    byte[] pcm = new byte[SamplesPerChunk * 2];
                    var dataHandle = GCHandle.Alloc(pcm, GCHandleType.Pinned);
                    var hdr = new NativeMethods.WAVEHDR
                    {
                        lpData = dataHandle.AddrOfPinnedObject(),
                        dwBufferLength = (uint)pcm.Length
                    };
                    var hdrHandle = GCHandle.Alloc(hdr, GCHandleType.Pinned);
                    NativeMethods.waveInPrepareHeader(_hWaveIn, hdrHandle.AddrOfPinnedObject(), (uint)headerSize);
                    NativeMethods.waveInAddBuffer(_hWaveIn, hdrHandle.AddrOfPinnedObject(), (uint)headerSize);
                    _buffers.Add((hdrHandle, dataHandle));
                }

                _running = true;
                _workerThread = new Thread(RunAudioLoop)
                {
                    IsBackground = true,
                    Name = "ZeroFrameMicHype",
                    Priority = ThreadPriority.BelowNormal
                };
                _workerThread.Start();
                NativeMethods.waveInStart(_hWaveIn);
            }
            catch
            {
                StopLocked();
            }
        }
    }

    public void Stop()
    {
        lock (_deviceLock)
        {
            StopLocked();
        }
    }

    private void StopLocked()
    {
        _running = false;
        // Stop WinMM device FIRST so pending buffers return immediately and worker exits cleanly BEFORE freeing GCHandles!
        if (_hWaveIn != IntPtr.Zero)
        {
            try { NativeMethods.waveInReset(_hWaveIn); } catch { }
        }
        try { _waveEvent?.Set(); } catch { }
        bool joined = true;
        try
        {
            if (_workerThread != null && _workerThread.IsAlive && _workerThread != Thread.CurrentThread)
            {
                joined = _workerThread.Join(1500);
            }
        }
        catch { }
        _workerThread = null;

        if (_hWaveIn != IntPtr.Zero)
        {
            try
            {
                int headerSize = Marshal.SizeOf<NativeMethods.WAVEHDR>();
                foreach (var (hdrHandle, _) in _buffers)
                {
                    NativeMethods.waveInUnprepareHeader(_hWaveIn, hdrHandle.AddrOfPinnedObject(), (uint)headerSize);
                }
                NativeMethods.waveInClose(_hWaveIn);
            }
            catch { }
            _hWaveIn = IntPtr.Zero;
        }
        _waveEvent?.Dispose();
        _waveEvent = null;

        // Only free pinned GCHandles when worker has deterministically exited (prevents native AV on shutdown)
        if (joined)
        {
            foreach (var (hdrHandle, dataHandle) in _buffers)
            {
                if (hdrHandle.IsAllocated) hdrHandle.Free();
                if (dataHandle.IsAllocated) dataHandle.Free();
            }
        }
        _buffers.Clear();
    }

    private void RunAudioLoop()
    {
        int headerSize = Marshal.SizeOf<NativeMethods.WAVEHDR>();
        short[] hopScratch = new short[VocalDspCore.HopSamples];

        while (!_disposed && _running && _waveEvent != null)
        {
            if (!_waveEvent.WaitOne(250))
            {
                // Device unplug / switch recovery: if silent for >5s while armed, schedule a clean device reopen
                if (_running && !_disposed && (DateTime.UtcNow - _lastBufferUtc).TotalSeconds >= 5.0)
                {
                    _lastBufferUtc = DateTime.UtcNow;
                    _ = Task.Run(() =>
                    {
                        try
                        {
                            Stop();
                            Thread.Sleep(350);
                            SyncDeviceState();
                        }
                        catch { }
                    });
                    break;
                }
                continue;
            }
            if (_disposed || !_running || _hWaveIn == IntPtr.Zero) break;

            for (int b = 0; b < _buffers.Count; b++)
            {
                if (_disposed || !_running || _hWaveIn == IntPtr.Zero) break;
                IntPtr hdrPtr = _buffers[b].HeaderHandle.AddrOfPinnedObject();
                try
                {
                    var hdr = Marshal.PtrToStructure<NativeMethods.WAVEHDR>(hdrPtr);
                    if ((hdr.dwFlags & WhdrDone) == 0) continue;

                    DateTime chunkEndUtc = DateTime.UtcNow;
                    _lastBufferUtc = chunkEndUtc;
                    int bytes = (int)hdr.dwBytesRecorded;
                    if (_enabled && bytes >= VocalDspCore.HopSamples * 2 && hdr.lpData != IntPtr.Zero)
                    {
                        int totalSamples = bytes / 2;
                        int subCount = totalSamples / VocalDspCore.HopSamples;
                        for (int sf = 0; sf < subCount; sf++)
                        {
                            int start = sf * VocalDspCore.HopSamples;
                            Marshal.Copy(IntPtr.Add(hdr.lpData, start * 2), hopScratch, 0, VocalDspCore.HopSamples);
                            // Back-date each 20ms hop accurately relative to chunk arrival
                            int offsetMs = (subCount - 1 - sf) * VocalDspCore.HopMs;
                            DateTime hopUtc = chunkEndUtc.AddMilliseconds(-offsetMs);
                            var evt = _dsp.FeedHop(hopScratch, hopUtc);
                            if (evt != null)
                            {
                                _onVocalEvent(evt);
                            }
                        }
                    }

                    if (!_disposed && _running && _hWaveIn != IntPtr.Zero)
                    {
                        NativeMethods.waveInAddBuffer(_hWaveIn, hdrPtr, (uint)headerSize);
                    }
                }
                catch
                {
                    // ignore shutdown race
                }
            }
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        Stop();
    }
}

internal sealed class HotkeyMessageWindow : NativeWindow, IDisposable
{
    public const int IdCycleMode = 0x1004;
    public const int IdF8 = 0x1008;
    public const int IdF9 = 0x1009;
    public const int IdF10 = 0x1010;
    private const int WmHotkey = 0x0312;
    private const uint ModShift = 0x0004;
    private const uint ModNoRepeat = 0x4000;

    // Same defaults as controller/src/services/hotkeys.ts.
    public const string DefaultClip = "F8";
    public const string DefaultRecord = "Ctrl+F9";
    public const string DefaultBookmark = "Ctrl+F10";
    public const string DefaultCycleMode = "Shift+F9";

    private readonly Action<int> _callback;
    private readonly Action<string>? _onConflictLog;
    private string _current = "";
    public List<string> FailedHotkeys { get; } = new();
    public string RecordLabel { get; private set; } = DefaultRecord;

    public HotkeyMessageWindow(Action<int> callback, Action<string>? onConflictLog = null)
    {
        _callback = callback;
        _onConflictLog = onConflictLog;
        CreateHandle(new CreateParams());
        Apply(DefaultClip, DefaultRecord, DefaultBookmark, DefaultCycleMode);
    }

    /// <summary>Registers these shortcuts instead of the current ones. Returns false when nothing changed.</summary>
    public bool Apply(string clip, string record, string bookmark, string cycleMode, bool retryFailed = false)
    {
        string wanted = string.Join("|", clip, record, bookmark, cycleMode);
        if (Handle == IntPtr.Zero || (wanted == _current && !(retryFailed && FailedHotkeys.Count > 0))) return false;
        _current = wanted;
        FailedHotkeys.Clear();
        RecordLabel = record;
        var all = new[] { (IdF8, clip), (IdF9, record), (IdF10, bookmark), (IdCycleMode, cycleMode) };
        foreach (var (id, _) in all) NativeMethods.UnregisterHotKey(Handle, id);
        foreach (var (id, label) in all)
        {
            if (string.IsNullOrWhiteSpace(label)) continue; // switched off
            if (!TryParse(label, out uint mods, out uint vk) || !NativeMethods.RegisterHotKey(Handle, id, mods | ModNoRepeat, vk))
            {
                FailedHotkeys.Add(label);
                _onConflictLog?.Invoke($"Global hotkey {label} could not be registered (already claimed by another app such as OBS/NVIDIA/Discord).");
            }
        }
        return true;
    }

    private static bool TryParse(string label, out uint mods, out uint vk)
    {
        mods = 0;
        vk = 0;
        string[] parts = label.Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (parts.Length == 0) return false;
        for (int i = 0; i < parts.Length - 1; i++)
        {
            switch (parts[i].ToLowerInvariant())
            {
                case "alt": mods |= 0x0001; break;
                case "ctrl": mods |= 0x0002; break;
                case "shift": mods |= ModShift; break;
                default: return false;
            }
        }
        string key = parts[^1].ToUpperInvariant();
        if (key.Length > 1 && key[0] == 'F' && int.TryParse(key.AsSpan(1), out int n) && n is >= 1 and <= 24)
        {
            vk = (uint)(0x70 + n - 1);
            return true;
        }
        if (key.Length == 1 && char.IsAsciiLetterOrDigit(key[0]))
        {
            vk = key[0];
            return true;
        }
        return false;
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmHotkey)
        {
            _callback(m.WParam.ToInt32());
        }
        base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (Handle != IntPtr.Zero)
        {
            NativeMethods.UnregisterHotKey(Handle, IdF8);
            NativeMethods.UnregisterHotKey(Handle, IdF9);
            NativeMethods.UnregisterHotKey(Handle, IdF10);
            NativeMethods.UnregisterHotKey(Handle, IdCycleMode);
            DestroyHandle();
        }
    }
}

internal sealed class JobObject : IDisposable
{
    private IntPtr _handle;

    public JobObject()
    {
        _handle = NativeMethods.CreateJobObject(IntPtr.Zero, null);
        SetLimits(0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    }

    /// <summary>OBS is in here when Windows could only start it from ZeroFrame. After this it outlives the job.</summary>
    public void LetProcessesRun()
    {
        if (_handle != IntPtr.Zero) SetLimits(0);
    }

    private void SetLimits(uint flags)
    {
        var info = new NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = flags;
        int length = Marshal.SizeOf(typeof(NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr ptr = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            NativeMethods.SetInformationJobObject(_handle, 9, ptr, (uint)length);
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
    }

    public void AssignProcess(Process process)
    {
        if (_handle != IntPtr.Zero)
        {
            NativeMethods.AssignProcessToJobObject(_handle, process.Handle);
        }
    }

    public void Dispose()
    {
        if (_handle != IntPtr.Zero)
        {
            NativeMethods.CloseHandle(_handle);
            _handle = IntPtr.Zero;
        }
    }
}

internal static class NativeMethods
{
    [DllImport("user32.dll")]
    internal static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool DestroyIcon(IntPtr hIcon);

    internal delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [StructLayout(LayoutKind.Sequential)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    [DllImport("winmm.dll")]
    internal static extern uint waveInOpen(out IntPtr hWaveIn, uint uDeviceID, ref WAVEFORMATEX lpFormat, WaveInProc dwCallback, IntPtr dwInstance, uint fdwOpen);

    [DllImport("winmm.dll", EntryPoint = "waveInOpen")]
    internal static extern uint waveInOpenEvent(out IntPtr hWaveIn, uint uDeviceID, ref WAVEFORMATEX lpFormat, IntPtr hEvent, IntPtr dwInstance, uint fdwOpen);

    [DllImport("winmm.dll")]
    internal static extern uint waveInPrepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

    [DllImport("winmm.dll")]
    internal static extern uint waveInAddBuffer(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

    [DllImport("winmm.dll")]
    internal static extern uint waveInStart(IntPtr hWaveIn);

    [DllImport("winmm.dll")]
    internal static extern uint waveInReset(IntPtr hWaveIn);

    [DllImport("winmm.dll")]
    internal static extern uint waveInUnprepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

    [DllImport("winmm.dll")]
    internal static extern uint waveInClose(IntPtr hWaveIn);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(Point pt, uint flags);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr hMonitor, int dpiType, out uint dpiX, out uint dpiY);

    /// <summary>The display scale of a screen: 1.0 at 100 %, 1.5 at 150 %.</summary>
    internal static float ScaleOf(Screen screen)
    {
        try
        {
            var bounds = screen.Bounds;
            var center = new Point(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2);
            IntPtr monitor = MonitorFromPoint(center, 2 /* MONITOR_DEFAULTTONEAREST */);
            if (monitor != IntPtr.Zero && GetDpiForMonitor(monitor, 0 /* MDT_EFFECTIVE_DPI */, out uint dpi, out _) == 0 && dpi > 0)
            {
                return dpi / 96f;
            }
        }
        catch
        {
            // fall back to 100 %
        }
        return 1f;
    }

    internal const int WmSetIcon = 0x0080;
    internal const int IconSmall = 0;
    internal const int IconBig = 1;

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    internal static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    internal const int WmNcCalcSize = 0x0083;
    internal const int HtCaption = 2;
    internal const int HtTop = 12;
    internal const int HtTopLeft = 13;
    internal const int HtTopRight = 14;

    [DllImport("user32.dll")]
    internal static extern bool IsZoomed(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll", EntryPoint = "GetAsyncKeyState")]
    private static extern short KeyStateNow(int key);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetricsForDpi(int index, uint dpi);

    [DllImport("user32.dll", EntryPoint = "GetDpiForWindow")]
    private static extern uint DpiOfWindow(IntPtr hwnd);

    [DllImport("user32.dll", EntryPoint = "SetWindowPos")]
    private static extern bool RefreshFrame(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    /// <summary>Height of the sizing frame, with the padding Windows adds to it.</summary>
    internal static int FrameHeight(IntPtr hwnd)
    {
        uint dpi = DpiOfWindow(hwnd);
        return GetSystemMetricsForDpi(33, dpi) + GetSystemMetricsForDpi(92, dpi);
    }

    /// <summary>Lets Windows move or size the window, as if its frame was grabbed at this place.</summary>
    internal static void HoldFrame(IntPtr hwnd, int hitTest)
    {
        // The button may be up again by now: the window would then stick to the mouse.
        if (KeyStateNow(SystemInformation.MouseButtonsSwapped ? 2 : 1) >= 0) return;
        ReleaseCapture();
        Point at = Control.MousePosition;
        _ = SendMessage(hwnd, 0x00A1, (IntPtr)hitTest, (IntPtr)((at.Y << 16) | (at.X & 0xFFFF)));
    }

    /// <summary>No line around the window (Windows 11), and the frame is calculated again without a title bar.</summary>
    internal static void HideWindowBorder(IntPtr hwnd)
    {
        int none = unchecked((int)0xFFFFFFFE);
        _ = DwmSetWindowAttribute(hwnd, 34, ref none, sizeof(int));
        RefreshFrame(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);
    }

    /// <summary>Windows 11 rounds the window itself; a rounded Region would be drawn in software.</summary>
    internal static void RoundCorners(IntPtr hwnd, Color line)
    {
        int round = 2;
        int color = ColorTranslator.ToWin32(line);
        _ = DwmSetWindowAttribute(hwnd, 33, ref round, sizeof(int));
        _ = DwmSetWindowAttribute(hwnd, 34, ref color, sizeof(int));
    }

    internal static void SetImmersiveDarkMode(IntPtr hwnd, bool enabled)
    {
        int val = enabled ? 1 : 0;
        _ = DwmSetWindowAttribute(hwnd, 20, ref val, sizeof(int));
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    internal static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string? lpName);

    [DllImport("kernel32.dll")]
    internal static extern bool SetInformationJobObject(
        IntPtr hJob,
        int infoType,
        IntPtr lpJobObjectInfo,
        uint cbJobObjectInfoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential)]
    internal struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }
}
