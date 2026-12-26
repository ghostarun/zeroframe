using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO.MemoryMappedFiles;
using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace ZeroFrameDesktop;

internal sealed class WidgetPreferences
{
    public bool Visible { get; set; } = true;
    public bool OnlyShowInGame { get; set; } = true;
    public string TelemetryMode { get; set; } = "monitor_and_store"; // "zero_impact" | "live_metrics" | "monitor_and_store"
    public bool AlwaysOnTop { get; set; } = true;
    public bool CompactMode { get; set; } = false;
    public string PinnedScreen { get; set; } = "auto"; // "auto" | "secondary" | "primary"
    public double Opacity { get; set; } = 1.0;
    public int? X { get; set; }
    public int? Y { get; set; }
    public bool ShowFpsGraph { get; set; } = true;
    public bool ShowCaptureStats { get; set; } = true;
    public bool ShowAudioMeters { get; set; } = true;
    public bool ShowSessionStrip { get; set; } = true;
    public bool ShowQuickActions { get; set; } = true;

    public static WidgetPreferences Load(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                var loaded = JsonSerializer.Deserialize<WidgetPreferences>(File.ReadAllText(path));
                // A damaged place would put the widget where no screen is.
                if (loaded is { X: < -100_000 or > 100_000 } or { Y: < -100_000 or > 100_000 }) loaded.X = loaded.Y = null;
                if (loaded != null) return loaded;
            }
        }
        catch
        {
            // fall back to defaults
        }
        return new WidgetPreferences();
    }

    public void Save(string path)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true }));
        }
        catch
        {
            // ignore write errors
        }
    }
}

internal sealed record RtssReading(
    string AppName,
    double Fps,
    double FrameTimeMs,
    string Source = "rtss",
    double? Low1PctFps = null);

internal sealed record WidgetTroubleshootResult(
    string Action,
    bool Ok,
    string Screen,
    int Monitors,
    string Message,
    bool PrefsChanged);

internal readonly struct FpsSample
{
    public double Fps { get; init; }
    public double FrameTimeMs { get; init; }
    public bool RecordingActive { get; init; }
    public bool FromRtss { get; init; }
    public string Source { get; init; }
}

internal sealed class AudioTrackLevel
{
    public string Name { get; set; } = "";
    public double PeakDb { get; set; } = -100;
}

internal sealed class WidgetTelemetrySnapshot
{
    public bool ControllerOnline { get; set; }
    public bool ObsConnected { get; set; }
    public bool RecordingActive { get; set; }
    public bool ReplayBufferActive { get; set; }
    public string Mode { get; set; } = "full_match";
    public string Game { get; set; } = "overwatch2";
    public string? ActiveGame { get; set; }
    public string? ActiveProcess { get; set; }
    /// <summary>True only when the controller's GameWatcher explicitly reports state == GAME_ACTIVE (never inferred from RTSS).</summary>
    public bool ControllerGameActive { get; set; }
    public string MatchState { get; set; } = "idle";
    /// <summary>"searching" only when the controller confirmed an explicit matchmaking banner; "menu" otherwise.</summary>
    public string? QueuePhase { get; set; }
    /// <summary>UTC time the confirmed matchmaking search started (null unless QueuePhase == "searching").</summary>
    public DateTime? QueueStartedUtc { get; set; }
    public bool MatchDetectorEnabled { get; set; } = true;
    public bool MatchDetectorRunning { get; set; }
    public bool CaptureFrozen { get; set; }
    public DateTime? MatchDetectorLastCheckedUtc { get; set; }
    public bool ValorantWatcherActive { get; set; }
    public bool RtssOw2Conflict { get; set; }
    public double ObsFps { get; set; }
    public double ObsFrameTimeMs { get; set; }
    public double RenderLagPct { get; set; }
    public double EncodeLagPct { get; set; }
    public double UsedGb { get; set; }
    public double MaxStorageGb { get; set; } = 40;
    public int TotalClips { get; set; }
    public int SessionClips { get; set; }
    public string? LatestClipTitle { get; set; }
    public double? LatestClipMb { get; set; }
    public string? LastVocalKind { get; set; }
    public string? LastVocalLabel { get; set; }
    public DateTime? LastVocalAtUtc { get; set; }
    public long? InactivityKickEpoch { get; set; }
    public bool AlertMasterEnabled { get; set; }
    public bool NtfyEnabled { get; set; } = true;
    public bool NtfyConfigured { get; set; }
    public bool DiscordEnabled { get; set; } = true;
    public bool DiscordConfigured { get; set; }
    public List<AudioTrackLevel> AudioTracks { get; set; } = new();
    public RtssReading? Rtss { get; set; }
    /// <summary>"competitive_replay" | "full_match" | "session_continuous"</summary>
    public string CaptureMode { get; set; } = "full_match";
    /// <summary>Mirrors settings.maxFpsSuspendOcrInMatch (ultra-light gaming mode).</summary>
    public bool UltraGamingMode { get; set; }
    /// <summary>"ultra_light_0fps" | "balanced" | "high" | "compact" | "low"</summary>
    public string QualityPreset { get; set; } = "ultra_light_0fps";
    public bool WebcamEnabled { get; set; }
    public bool WebcamActuallyActive { get; set; }
    public string? WebcamDevice { get; set; }
    /// <summary>"capture_frozen" while OBS gets no new picture from the game, else null.</summary>
    public string? NotRecordingAlertKind { get; set; }
    /// <summary>What ZeroFrame is doing, in the words of the controller: "recording" | "waiting" | "off" | "problem".</summary>
    public string StatusTone { get; private set; } = "off";
    public string StatusLabel { get; private set; } = "Starting…";
    public string StatusText { get; private set; } = "ZeroFrame is starting.";
    /// <summary>Something is wrong and a click on the status does something about it.</summary>
    public bool StatusNeedsClick { get; private set; }
    /// <summary>Null when nothing is recorded, or when the start was not seen.</summary>
    public DateTime? RecordingSinceUtc { get; set; }
    /// <summary>Start of the running match as ZeroFrame knows it, also when the widget was opened later.</summary>
    public DateTime? MatchStartedUtc { get; set; }
    public bool ObsLagKnown { get; set; }
    public bool StorageKnown { get; set; }

    public bool CanStartRecording => ControllerOnline && ObsConnected && !RecordingActive && !ReplayBufferActive && !CaptureFrozen;

    /// <summary>What a click does; ZeroFrameTrayContext.ActOnStatus follows the same order.</summary>
    public string ClickHint => !ControllerOnline
        ? "Click to restart."
        : NotRecordingAlertKind == "capture_frozen"
            ? "Click to reconnect it."
            : CanStartRecording
                ? "Click to start recording."
                : "Click to open ZeroFrame.";

    /// <summary>The full status sentence, with what to do about it when something is wrong.</summary>
    public string StatusLine => StatusNeedsClick ? $"{StatusText} {ClickHint}" : StatusText;

    public void SetStatus(string tone, string label, string text, bool needsClick)
    {
        StatusTone = tone;
        StatusLabel = label;
        StatusText = text;
        StatusNeedsClick = needsClick;
    }
    /// <summary>True when Studio Diagnostic Watch is armed/recording (temporarily forces PerfLogger & RTSS on without overwriting prefs).</summary>
    public bool DiagnosticWatchActive { get; set; }
    /// <summary>True when DXGI ETW fallback could not start due to ERROR_ACCESS_DENIED (requires elevation or Performance Log Users group).</summary>
    public bool EtwPermissionRequired { get; set; }
}

/// <summary>
/// Zero-GPU-tax native WinForms GDI+ 2nd-monitor companion widget for ZeroFrame.
/// Never steals focus from Overwatch 2 (WS_EX_NOACTIVATE), uses 0 WebView2 processes,
/// and supports modular toggleable ZeroFrame telemetry panels.
/// </summary>
internal sealed partial class ZeroFrameMonitorWidget : Form
{
    private const int WsExToolWindow = 0x00000080;
    private const int WsExNoActivate = 0x08000000;
    private static readonly IntPtr HwndTopMost = new(-1);
    private static readonly IntPtr HwndNoTopMost = new(-2);
    private const uint SwpNoActivate = 0x0010;
    private const uint SwpShowWindow = 0x0040;
    private const uint SwpNoMove = 0x0002;
    private const uint SwpNoSize = 0x0001;
    private const int SwHide = 0;
    private const int SwShowNoActivate = 4;

    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(
        IntPtr hWnd,
        IntPtr hWndInsertAfter,
        int X,
        int Y,
        int cx,
        int cy,
        uint uFlags);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    private const int HistoryCapacity = 120;

    private readonly string _prefsPath;
    private readonly ZeroFrameTelemetryService _telemetry;
    private readonly ZeroFramePerfLogger _perfLogger;
    private readonly Func<bool> _isMicHypeEnabled;
    private readonly Action _onOpenStudio;
    private readonly Action _onToggleRecord;
    private readonly Action _onSaveReplay;
    private readonly Action _onDropBookmark;
    private readonly Action<bool> _onVisibilityChanged;
    private readonly Action _onStatusClick;
    /// <summary>Handled by the tray, so the key, the tray menu and the widget say the same about it.</summary>
    private readonly Action? _onCycleMode;
    private readonly Action<string>? _onToggleAlerts;

    private readonly List<FpsSample> _history = new(HistoryCapacity);
    private readonly List<(Rectangle Rect, string ActionId)> _hitboxes = new();
    private WidgetPreferences _prefs;

    private WidgetTelemetrySnapshot _snap = new();
    private RtssReading? _lastRtss;
    private DateTime _lastRtssAtUtc = DateTime.MinValue;
    private DateTime? _stateStartedUtc;
    private string _lastTrackedMatchState = "";
    private readonly Action? _onToggleFpsTest;
    private bool _dragging;
    private Point _dragStartMouse;
    private Point _dragStartForm;
    private string? _hoveredAction;
    private bool _rtssRunning;
    private volatile bool _camTogglePending;
    private string? _statusFeedbackText;
    private DateTime _statusFeedbackUntilUtc = DateTime.MinValue;
    private static readonly HttpClient WidgetHttp = new() { Timeout = TimeSpan.FromSeconds(3) };

    /// <summary>Display scale of the screen the widget is on. All drawing code works in 100 % units; OnPaint scales it.</summary>
    private float _scale = 1f;
    /// <summary>Where the status sentence is drawn; it is cut there when it is long, so the tooltip shows all of it.</summary>
    private Rectangle _statusRect;
    private string _shownTip = "";
    /// <summary>Counts the seconds to the kick; it only runs while there is one.</summary>
    private readonly System.Windows.Forms.Timer _kickClock = new() { Interval = 1000 };
    private readonly ToolTip _tip = new() { ShowAlways = true }; // the widget is never the active window

    public ZeroFrameMonitorWidget(
        string prefsPath,
        ZeroFrameTelemetryService telemetry,
        ZeroFramePerfLogger perfLogger,
        Func<bool> isMicHypeEnabled,
        Action onOpenStudio,
        Action onToggleRecord,
        Action onSaveReplay,
        Action onDropBookmark,
        Action<bool> onVisibilityChanged,
        Action onStatusClick,
        Action? onCycleMode = null,
        Action<string>? onToggleAlerts = null,
        Action? onToggleFpsTest = null)
    {
        _onToggleFpsTest = onToggleFpsTest;
        _prefsPath = prefsPath;
        _telemetry = telemetry;
        _perfLogger = perfLogger;
        _isMicHypeEnabled = isMicHypeEnabled;
        _onOpenStudio = onOpenStudio;
        _onToggleRecord = onToggleRecord;
        _onSaveReplay = onSaveReplay;
        _onDropBookmark = onDropBookmark;
        _onVisibilityChanged = onVisibilityChanged;
        _onStatusClick = onStatusClick;
        _onCycleMode = onCycleMode;
        _onToggleAlerts = onToggleAlerts;

        _prefs = WidgetPreferences.Load(_prefsPath);
        _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.MinValue;
        _telemetry.SetTelemetryMode(_prefs.TelemetryMode);

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        DoubleBuffered = true;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
        BackColor = ColBg;
        // Solid opaque window (Opacity = 1.0) avoids WS_EX_LAYERED DWM multi-monitor compositing contention on high-refresh displays!
        Opacity = 1.0;
        TopMost = _prefs.AlwaysOnTop;
        Width = WidgetWidth;
        Height = ComputeDesiredHeight();
        ContextMenuStrip = BuildContextMenu();

        ApplyInitialPlacement();

        MouseDown += OnWidgetMouseDown;
        MouseMove += OnWidgetMouseMove;
        MouseUp += OnWidgetMouseUp;
        MouseLeave += (_, _) =>
        {
            if (_hoveredAction != null)
            {
                _hoveredAction = null;
                Cursor = Cursors.Default;
                Invalidate();
            }
        };
        VisibleChanged += (_, _) =>
        {
            _isWidgetVisible = Visible;
            _telemetry.SetControlStateWanted(Visible);
            if (Visible)
            {
                _telemetry.InvalidateControlState();
                ApplySnapshotOnUi(_telemetry.LatestSnapshot, _rtssRunning, syncFullHistory: true);
            }
            _onVisibilityChanged(Visible);
        };

        // Ensure the Win32 handle exists BEFORE subscribing to TelemetryService,
        // so even the very first background snapshot can BeginInvoke to auto-show on game launch.
        CreateHandle();
        NativeMethods.RoundCorners(Handle, ColTrack);
        _kickClock.Tick += (_, _) =>
        {
            if (!Visible || !HasActiveInactivityBanner()) _kickClock.Stop();
            FitToScreen(Screen.FromControl(this));
            Invalidate();
        };
        _cachedScreenCount = Screen.AllScreens.Length;
        Microsoft.Win32.SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;

        // Subscribe to persistent background TelemetryService (widget does 0 HTTP / 0 RTSS work when hidden!)
        _telemetry.SnapshotUpdated += OnTelemetrySnapshotUpdated;
    }

    private void OnDisplaySettingsChanged(object? sender, EventArgs e)
    {
        if (IsDisposed) return;
        try
        {
            if (IsHandleCreated)
            {
                BeginInvoke(() =>
                {
                    _cachedScreenCount = Screen.AllScreens.Length;
                    SyncVisibilityForGameState(_lastKnownGameRunning);
                });
            }
        }
        catch { }
    }

    protected override bool ShowWithoutActivation => true;

    /// <summary>FitToScreen does the scaling. The automatic resize could throw the widget back and forth between two screens.</summary>
    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        e.Cancel = true;
        base.OnDpiChanged(e);
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WsExToolWindow | WsExNoActivate;
            return cp;
        }
    }

    public bool PrefVisible => _prefs.Visible;
    public bool OnlyShowInGame => _prefs.OnlyShowInGame;
    public string TelemetryMode => _prefs.TelemetryMode;
    private DateTime _prefsLastWriteUtc = DateTime.MinValue;
    private volatile bool _lastKnownGameRunning;
    private volatile bool _isWidgetVisible;
    private volatile int _cachedScreenCount = 1;
    private DateTime _testPreviewUntilUtc = DateTime.MinValue;
    private System.Windows.Forms.Timer? _testPreviewTimer;

    private bool IsTestPreviewActive() => DateTime.UtcNow < _testPreviewUntilUtc;

    // Single-monitor guard: on a 1-display PC the widget would sit on top of the user's fullscreen game,
    // so it is NEVER auto-shown there. It appears only after an explicit "Show Widget" (tray / UI / --show-widget).
    private volatile bool _userRequestedShow;

    public bool IsSingleMonitor => Screen.AllScreens.Length < 2;

    private bool IsSingleMonitorCached => _cachedScreenCount < 2;

    /// <summary>True when the widget is suppressed purely by the single-monitor guard (for tray checkbox state).</summary>
    public bool IsSuppressedBySingleMonitorGuard => IsSingleMonitor && !_userRequestedShow && !IsTestPreviewActive();

    public bool ShouldBeVisibleNow(bool gameRunning) => ShouldBeVisibleCore(gameRunning, IsSingleMonitor);

    private bool ShouldBeVisibleCore(bool gameRunning, bool singleMonitor)
    {
        if (IsTestPreviewActive()) return true;
        if (singleMonitor)
        {
            // Explicit user request only; ignore auto-show-on-game-detected entirely.
            return _userRequestedShow && _prefs.Visible;
        }
        return _prefs.Visible && (!_prefs.OnlyShowInGame || gameRunning);
    }

    /// <summary>The FPS test began or ended: other height, other labels.</summary>
    public void OnFpsTestChanged()
    {
        if (IsDisposed) return;
        _history.Clear();
        RefreshLayoutHeight();
        SyncVisibilityForGameState(_lastKnownGameRunning);
    }

    private bool IsZeroImpact() => !_telemetry.FpsTestActive &&
        string.Equals(_prefs.TelemetryMode, "zero_impact", StringComparison.OrdinalIgnoreCase);

    private void StartTransientPreview(int seconds = 10)
    {
        _testPreviewUntilUtc = DateTime.UtcNow.AddSeconds(seconds);
        if (_testPreviewTimer == null)
        {
            _testPreviewTimer = new System.Windows.Forms.Timer { Interval = 1000 };
            _testPreviewTimer.Tick += (_, _) =>
            {
                if (!IsTestPreviewActive())
                {
                    _testPreviewTimer?.Stop();
                    SyncVisibilityForGameState(_lastKnownGameRunning);
                }
            };
        }
        _testPreviewTimer.Start();
    }

    public void SyncVisibilityForGameState(bool gameRunning)
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            BeginInvoke(() => SyncVisibilityForGameState(gameRunning));
            return;
        }
        _lastKnownGameRunning = gameRunning;
        var screens = Screen.AllScreens;
        _cachedScreenCount = screens.Length;
        bool previewing = IsTestPreviewActive();
        bool want = ShouldBeVisibleCore(gameRunning, screens.Length < 2);
        if (want)
        {
            EnsureOnValidScreen(preferSecondary: gameRunning);
            if (!IsHandleCreated) CreateHandle();
            bool wasHidden = !Visible || !IsWindowVisible(Handle);

            // Never pin HWND_TOPMOST over a fullscreen game on a single-monitor setup during normal gameplay
            bool onPrimary = Screen.FromControl(this).Primary;
            bool safeForTopMost = _prefs.AlwaysOnTop && (previewing || !gameRunning || (screens.Length >= 2 && !onPrimary));
            if (TopMost != safeForTopMost)
            {
                TopMost = safeForTopMost;
            }
            if (wasHidden)
            {
                if (!Visible)
                {
                    Show();
                }
                // Guarantee Win32 visibility even if WinForms Visible state desynced from IsWindowVisible(Handle),
                // strictly without activation or focus steal (SW_SHOWNOACTIVATE + SWP_NOACTIVATE).
                if (!IsWindowVisible(Handle))
                {
                    ShowWindow(Handle, SwShowNoActivate);
                }
            }
            // Assert Win32 visibility & Z-order strictly with SWP_NOACTIVATE on hidden->visible transition or active preview
            // (zero focus steal, zero alt-tab, zero per-tick Z-order churn!)
            if (IsHandleCreated && (wasHidden || (previewing && safeForTopMost)))
            {
                SetWindowPos(
                    Handle,
                    safeForTopMost ? HwndTopMost : HwndNoTopMost,
                    0,
                    0,
                    0,
                    0,
                    SwpNoMove | SwpNoSize | SwpNoActivate | SwpShowWindow);
            }
            if (wasHidden)
            {
                _isWidgetVisible = IsHandleCreated && IsWindowVisible(Handle);
                Invalidate();
            }
        }
        else if (Visible || (IsHandleCreated && IsWindowVisible(Handle)))
        {
            Hide();
            if (IsHandleCreated && IsWindowVisible(Handle))
            {
                ShowWindow(Handle, SwHide);
            }
            _isWidgetVisible = false;
        }
    }

    public WidgetTroubleshootResult RunTroubleshootAction(string action)
    {
        if (IsDisposed)
        {
            return new WidgetTroubleshootResult(action, false, "none", Screen.AllScreens.Length, "Widget is disposed.", false);
        }
        if (InvokeRequired)
        {
            return (WidgetTroubleshootResult)Invoke(() => RunTroubleshootAction(action));
        }

        var screens = Screen.AllScreens;
        int monitors = screens.Length;
        var secondary = screens.FirstOrDefault(s => !s.Primary);
        var primary = Screen.PrimaryScreen ?? screens.FirstOrDefault();

        if (string.Equals(action, "snap_secondary", StringComparison.OrdinalIgnoreCase))
        {
            if (secondary == null)
            {
                return new WidgetTroubleshootResult(
                    action,
                    false,
                    "primary",
                    monitors,
                    "Only 1 monitor detected — connect a 2nd display to snap there.",
                    false);
            }
            _prefs.PinnedScreen = "secondary";
            AnchorToScreenTopRight(secondary);
            SaveCurrentPosition();
            StartTransientPreview(10);
            SyncVisibilityForGameState(_lastKnownGameRunning);
            return new WidgetTroubleshootResult(
                action,
                true,
                "secondary",
                monitors,
                $"Snapped widget to 2nd monitor top-right ({monitors} displays). Previewing for 10s without changing Auto-Hide.",
                true);
        }

        if (string.Equals(action, "snap_primary", StringComparison.OrdinalIgnoreCase))
        {
            if (primary == null)
            {
                return new WidgetTroubleshootResult(action, false, "none", monitors, "No primary display detected.", false);
            }
            _prefs.PinnedScreen = "primary";
            AnchorToScreenTopRight(primary);
            SaveCurrentPosition();
            StartTransientPreview(10);
            SyncVisibilityForGameState(_lastKnownGameRunning);
            return new WidgetTroubleshootResult(
                action,
                true,
                "primary",
                monitors,
                "Pinned widget to Primary monitor top-right (won't auto-move while gaming). Previewing for 10s.",
                true);
        }

        if (string.Equals(action, "reset_defaults", StringComparison.OrdinalIgnoreCase))
        {
            _prefs.X = null;
            _prefs.Y = null;
            _prefs.Opacity = 1.0;
            _prefs.AlwaysOnTop = true;
            _prefs.Visible = true;
            _prefs.OnlyShowInGame = true;
            _prefs.PinnedScreen = "auto";
            _prefs.Save(_prefsPath);
            _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.UtcNow;
            ApplyInitialPlacement();
            StartTransientPreview(10);
            SyncVisibilityForGameState(_lastKnownGameRunning);
            string screenName = secondary != null ? "secondary" : "primary";
            return new WidgetTroubleshootResult(
                action,
                true,
                screenName,
                monitors,
                "Restored true defaults (Auto-Hide: ON, Screen: Auto). Previewing for 10s.",
                true);
        }

        // Default "test_spawn": transient 10s preview with ZERO permanent pref mutation
        EnsureOnValidScreen(preferSecondary: false);
        StartTransientPreview(10);
        SyncVisibilityForGameState(_lastKnownGameRunning);
        bool onSec = !Screen.FromControl(this).Primary;
        return new WidgetTroubleshootResult(
            action,
            true,
            onSec ? "secondary" : "primary",
            monitors,
            $"Widget preview active for 10s on {(onSec ? "2nd" : "primary")} monitor ({monitors} display{(monitors == 1 ? "" : "s")}). Auto-Hide setting unchanged.",
            false);
    }

    public void ReloadPreferencesFromDisk() => ReloadPreferencesFromDisk(gameRunningOverride: null);

    public void ReloadPreferencesFromDisk(bool? gameRunningOverride)
    {
        if (IsDisposed) return;
        try
        {
            if (InvokeRequired)
            {
                BeginInvoke(() => ReloadPreferencesFromDisk(gameRunningOverride));
                return;
            }
            var loaded = WidgetPreferences.Load(_prefsPath);
            _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.MinValue;
            _prefs = loaded;
            _telemetry.SetTelemetryMode(_prefs.TelemetryMode);
            Opacity = Math.Clamp(_prefs.Opacity, 0.5, 1.0);
            RefreshLayoutHeight();
            SyncVisibilityForGameState(gameRunningOverride ?? _lastKnownGameRunning);
        }
        catch
        {
            // non-fatal
        }
    }

    public void ShowWidget(bool forceOverrideInGame = false)
    {
        _userRequestedShow = true;
        _prefs.Visible = true;
        if (forceOverrideInGame)
        {
            _prefs.OnlyShowInGame = false;
        }
        _prefs.Save(_prefsPath);
        _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.UtcNow;
        SyncVisibilityForGameState(_lastKnownGameRunning || !_prefs.OnlyShowInGame);
    }

    public void HideWidget()
    {
        _userRequestedShow = false;
        _prefs.Visible = false;
        _prefs.Save(_prefsPath);
        _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.UtcNow;
        if (Visible || (IsHandleCreated && IsWindowVisible(Handle)))
        {
            Hide();
            if (IsHandleCreated && IsWindowVisible(Handle))
            {
                ShowWindow(Handle, SwHide);
            }
        }
        _isWidgetVisible = false;
    }

    public void MoveToNextMonitor()
    {
        var screens = Screen.AllScreens;
        if (screens.Length == 0) return;

        var current = Screen.FromControl(this);
        int idx = Array.FindIndex(screens, s => s.DeviceName == current.DeviceName);
        var next = screens[(idx + 1) % screens.Length];
        AnchorToScreenTopRight(next);
        SaveCurrentPosition();
    }

    private void ApplyInitialPlacement()
    {
        var secondary = Screen.AllScreens.FirstOrDefault(s => !s.Primary);
        if (_prefs.X.HasValue && _prefs.Y.HasValue)
        {
            var savedRect = new Rectangle(_prefs.X.Value, _prefs.Y.Value, Width, Height);
            // If dual monitors exist and saved coords fell onto the primary monitor (or barely grazed secondary),
            // automatically snap cleanly onto the secondary monitor!
            if (secondary != null)
            {
                FitToScreen(secondary);
                savedRect.Size = Size;
                EnsureRectOnScreen(secondary, savedRect, out var placed);
                Location = placed;
                if (placed.X != _prefs.X.Value || placed.Y != _prefs.Y.Value) SaveCurrentPosition();
                return;
            }
            var matching = Screen.AllScreens.FirstOrDefault(s => s.WorkingArea.IntersectsWith(savedRect));
            if (matching != null)
            {
                FitToScreen(matching);
                savedRect.Size = Size;
                EnsureRectOnScreen(matching, savedRect, out var placed);
                Location = placed;
                if (placed.X != _prefs.X.Value || placed.Y != _prefs.Y.Value) SaveCurrentPosition();
                return;
            }
        }

        // Default to secondary monitor if available
        var target = secondary ?? Screen.PrimaryScreen;
        if (target != null)
        {
            AnchorToScreenTopRight(target);
            SaveCurrentPosition();
        }
    }

    private void EnsureOnValidScreen(bool preferSecondary = false)
    {
        if (_dragging) return; // placed when the mouse button is released
        var secondary = Screen.AllScreens.FirstOrDefault(s => !s.Primary);
        string pin = (_prefs.PinnedScreen ?? "auto").ToLowerInvariant();
        // Respect explicit user pin to primary monitor; only auto-snap to secondary when pin is "secondary" or "auto"
        bool wantSecondary = pin == "secondary" || (pin == "auto" && preferSecondary);
        if (wantSecondary && secondary != null)
        {
            FitToScreen(secondary);
            if (EnsureRectOnScreen(secondary, Bounds, out var placed))
            {
                Location = placed;
                SaveCurrentPosition();
            }
            return;
        }
        var current = Screen.FromRectangle(Bounds); // the screen that shows most of it
        if (!current.WorkingArea.IntersectsWith(Bounds))
        {
            var target = pin == "primary" ? (Screen.PrimaryScreen ?? secondary) : (secondary ?? Screen.PrimaryScreen);
            if (target != null)
            {
                AnchorToScreenTopRight(target);
                SaveCurrentPosition();
            }
        }
        else
        {
            FitToScreen(current);
            if (EnsureRectOnScreen(current, Bounds, out var placed))
            {
                Location = placed;
                SaveCurrentPosition();
            }
        }
    }

    private int Px(int units) => (int)Math.Round(units * _scale);

    /// <summary>Sizes the widget for the display scale of this screen, or a little smaller when it would not fit on it.</summary>
    private void FitToScreen(Screen screen)
    {
        // No rounded window Region: Windows 11 composites those in software on mixed-refresh dual monitors.
        int height = ComputeDesiredHeight();
        if (!_dragging) // a new scale while dragging would pull the widget away from the mouse
        {
            _scale = Math.Max(0.5f, Math.Min(NativeMethods.ScaleOf(screen), (screen.WorkingArea.Height - 16f) / height));
        }
        var size = new Size(Px(WidgetWidth), Px(height));
        if (Size == size) return;
        Size = size;
        Invalidate();
    }

    private static bool EnsureRectOnScreen(Screen target, Rectangle rect, out Point placed)
    {
        var wa = target.WorkingArea;
        if (wa.Contains(rect))
        {
            placed = rect.Location;
            return false;
        }
        var overlap = Rectangle.Intersect(wa, rect);
        if (!overlap.IsEmpty && overlap.Width >= rect.Width / 2 && overlap.Height >= rect.Height / 2)
        {
            int maxLeft = Math.Max(wa.Left, wa.Right - rect.Width);
            int maxTop = Math.Max(wa.Top, wa.Bottom - rect.Height);
            placed = new Point(Math.Clamp(rect.Left, wa.Left, maxLeft), Math.Clamp(rect.Top, wa.Top, maxTop));
            return placed != rect.Location;
        }
        int x = wa.Right - rect.Width - 20;
        int y = wa.Top + 20;
        placed = new Point(Math.Max(wa.Left + 8, x), Math.Max(wa.Top + 8, y));
        return true;
    }

    private void AnchorToScreenTopRight(Screen screen)
    {
        FitToScreen(screen);
        int x = screen.WorkingArea.Right - Width - 20;
        int y = screen.WorkingArea.Top + 20;
        Location = new Point(Math.Max(screen.WorkingArea.Left + 8, x), Math.Max(screen.WorkingArea.Top + 8, y));
    }

    private void SaveCurrentPosition()
    {
        _prefs.X = Left;
        _prefs.Y = Top;
        _prefs.Save(_prefsPath);
    }

    private bool HasActiveInactivityBanner() =>
        _snap.InactivityKickEpoch.HasValue &&
        _snap.InactivityKickEpoch.Value > DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    private bool IsCaptureFrozen =>
        string.Equals(_snap.NotRecordingAlertKind, "capture_frozen", StringComparison.Ordinal);

    /// <summary>Something is wrong, or a click is needed: the status sentence becomes a banner.</summary>
    private bool HasStatusBanner => _snap.StatusTone == "problem" || _snap.StatusNeedsClick || IsCaptureFrozen;

    /// <summary>The status in the words of the controller. A frozen picture is told even while the status still says "recording".</summary>
    private string StatusSentence() => IsCaptureFrozen && _snap.StatusTone != "problem"
        ? $"OBS gets no new picture from {GameName()}. {_snap.ClickHint}"
        : _snap.StatusLine;

    private string GameName() => SupportedGameDetector.GetDisplayName(_snap.ActiveProcess, _snap.ActiveGame);

    private void RefreshLayoutHeight()
    {
        FitToScreen(Screen.FromControl(this));
        ContextMenuStrip = BuildContextMenu();
        Invalidate();
    }

    private ContextMenuStrip BuildContextMenu()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("Open ZeroFrame", null, (_, _) => _onOpenStudio());
        var recordItem = new ToolStripMenuItem("Start / stop recording", null, (_, _) => _onToggleRecord());
        var clipItem = new ToolStripMenuItem("Save clip", null, (_, _) => _onSaveReplay());
        var bookmarkItem = new ToolStripMenuItem("Mark", null, (_, _) => _onDropBookmark());
        menu.Items.Add(recordItem);
        menu.Items.Add(clipItem);
        menu.Items.Add(bookmarkItem);
        menu.Items.Add(new ToolStripSeparator());

        AddToggle(menu, "FPS graph", _prefs.ShowFpsGraph, v => _prefs.ShowFpsGraph = v);
        AddToggle(menu, "Recording details", _prefs.ShowCaptureStats, v => _prefs.ShowCaptureStats = v);
        AddToggle(menu, "Sound levels", _prefs.ShowAudioMeters, v => _prefs.ShowAudioMeters = v);
        AddToggle(menu, "Clips and storage", _prefs.ShowSessionStrip, v => _prefs.ShowSessionStrip = v);
        AddToggle(menu, "Buttons", _prefs.ShowQuickActions, v => _prefs.ShowQuickActions = v);

        menu.Items.Add(new ToolStripSeparator());
        AddToggle(menu, "Hide it when no game runs", _prefs.OnlyShowInGame, v =>
        {
            _prefs.OnlyShowInGame = v;
            SyncVisibilityForGameState(_lastKnownGameRunning);
        });

        var modeMenu = new ToolStripMenuItem("What it measures");
        foreach (var (mId, mLabel) in new[]
        {
            ("zero_impact", "Recording only"),
            ("live_metrics", "Live FPS"),
            ("monitor_and_store", "Live FPS and history")
        })
        {
            var mi = new ToolStripMenuItem(mLabel)
            {
                Checked = string.Equals(_prefs.TelemetryMode, mId, StringComparison.OrdinalIgnoreCase)
            };
            mi.Click += (_, _) =>
            {
                _prefs.TelemetryMode = mId;
                _prefs.Save(_prefsPath);
                _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.UtcNow;
                _telemetry.SetTelemetryMode(mId);
                ContextMenuStrip = BuildContextMenu();
                SyncVisibilityForGameState(_lastKnownGameRunning);
            };
            modeMenu.DropDownItems.Add(mi);
        }
        menu.Items.Add(modeMenu);
        menu.Items.Add(new ToolStripMenuItem("FPS test, OBS closed", null, (_, _) => _onToggleFpsTest?.Invoke())
        {
            Checked = _telemetry.FpsTestActive
        });

        AddToggle(menu, "Small size", _prefs.CompactMode, v => _prefs.CompactMode = v);
        AddToggle(menu, "Always on top", _prefs.AlwaysOnTop, v =>
        {
            _prefs.AlwaysOnTop = v;
            TopMost = v;
        });

        var opMenu = new ToolStripMenuItem("How solid it is");
        foreach (double opVal in new[] { 1.0, 0.96, 0.88, 0.78 })
        {
            var oi = new ToolStripMenuItem($"{(int)Math.Round(opVal * 100)}%")
            {
                Checked = Math.Abs(_prefs.Opacity - opVal) < 0.03
            };
            oi.Click += (_, _) =>
            {
                _prefs.Opacity = opVal;
                Opacity = opVal;
                _prefs.Save(_prefsPath);
                ContextMenuStrip = BuildContextMenu();
            };
            opMenu.DropDownItems.Add(oi);
        }
        menu.Items.Add(opMenu);

        if (Screen.AllScreens.Length > 1)
        {
            menu.Items.Add("To the other screen", null, (_, _) => MoveToNextMonitor());
        }
        menu.Items.Add("Clear the FPS graph", null, (_, _) =>
        {
            _telemetry.ClearHistory();
            _history.Clear();
            Invalidate();
        });
        menu.Items.Add("Open the FPS history folder", null, (_, _) =>
        {
            try
            {
                Directory.CreateDirectory(_perfLogger.LogDirectory);
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{_perfLogger.LogDirectory}\"") { UseShellExecute = true });
            }
            catch { }
        });
        menu.Items.Add(new ToolStripSeparator());
        var ntfyMenuItem = new ToolStripMenuItem("Phone alerts")
        {
            Checked = _snap.AlertMasterEnabled && _snap.NtfyEnabled,
            CheckOnClick = false
        };
        ntfyMenuItem.Click += (_, _) => _onToggleAlerts?.Invoke("ntfy");
        menu.Items.Add(ntfyMenuItem);

        var discordMenuItem = new ToolStripMenuItem("Discord alerts")
        {
            Checked = _snap.AlertMasterEnabled && _snap.DiscordEnabled,
            CheckOnClick = false
        };
        discordMenuItem.Click += (_, _) => _onToggleAlerts?.Invoke("discord");
        menu.Items.Add(discordMenuItem);

        menu.Opening += (_, _) =>
        {
            ntfyMenuItem.Checked = _snap.AlertMasterEnabled && _snap.NtfyEnabled;
            discordMenuItem.Checked = _snap.AlertMasterEnabled && _snap.DiscordEnabled;
            var keys = _telemetry.Hotkeys;
            recordItem.Text = WithKey(_snap.RecordingActive ? "Stop recording" : "Start recording", keys.Record);
            clipItem.Text = WithKey("Save clip", keys.Clip);
            bookmarkItem.Text = WithKey("Mark", keys.Bookmark);
        };

        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Hide the widget", null, (_, _) => HideWidget());
        return menu;
    }

    private void AddToggle(ContextMenuStrip menu, string label, bool isChecked, Action<bool> setter)
    {
        var item = new ToolStripMenuItem(label) { Checked = isChecked, CheckOnClick = true };
        item.Click += (_, _) =>
        {
            setter(item.Checked);
            _prefs.Save(_prefsPath);
            RefreshLayoutHeight();
        };
        menu.Items.Add(item);
    }

    private static string WithKey(string label, string key) =>
        string.IsNullOrWhiteSpace(key) ? label : $"{label} ({key})";

    private void OnTelemetrySnapshotUpdated(WidgetTelemetrySnapshot next, bool rtssRunning)
    {
        if (IsDisposed) return;

        // Detect edits made from Studio Capture tab to widget-prefs.json
        bool prefsChanged = false;
        try
        {
            if (File.Exists(_prefsPath))
            {
                var mtime = File.GetLastWriteTimeUtc(_prefsPath);
                if (mtime > _prefsLastWriteUtc) prefsChanged = true;
            }
        }
        catch { }

        bool knownGameProcess = !string.IsNullOrEmpty(next.ActiveProcess);
        bool gameRunning = knownGameProcess || next.Rtss != null;
        bool wantVisible = ShouldBeVisibleCore(gameRunning, IsSingleMonitorCached);

        // If hidden, no prefs changed, game state unchanged, and still shouldn't show: do 0 UI work!
        // Never touch WinForms Control.Visible or Screen.AllScreens on this background thread.
        if (!_isWidgetVisible && !wantVisible && !prefsChanged && gameRunning == _lastKnownGameRunning)
        {
            return;
        }

        try
        {
            if (IsHandleCreated)
            {
                BeginInvoke(() =>
                {
                    if (IsDisposed) return;
                    if (prefsChanged) ReloadPreferencesFromDisk(gameRunning);
                    bool wasVisible = Visible && IsWindowVisible(Handle);
                    SyncVisibilityForGameState(gameRunning);
                    if (Visible)
                    {
                        ApplySnapshotOnUi(next, rtssRunning, syncFullHistory: !wasVisible);
                    }
                });
            }
        }
        catch
        {
            // Ignore shutdown race
        }
    }

    private void ApplySnapshotOnUi(WidgetTelemetrySnapshot next, bool rtssRunning, bool syncFullHistory)
    {
        if (IsDisposed) return;

        _rtssRunning = rtssRunning;
        _snap = next;

        string stateKey = string.IsNullOrWhiteSpace(next.ActiveProcess)
            ? "no_game"
            : (next.MatchState == "menu_or_queue" && next.QueuePhase == "searching" ? "queue_searching" : next.MatchState);
        if (stateKey != _lastTrackedMatchState)
        {
            _lastTrackedMatchState = stateKey;
            _stateStartedUtc = DateTime.UtcNow;
        }

        if (syncFullHistory)
        {
            _history.Clear();
            _history.AddRange(_telemetry.GetHistoryCopy());
        }
        else if (next.Rtss != null)
        {
            double sampleFps = next.Rtss.Fps;
            double sampleFt = next.Rtss.FrameTimeMs;
            if (sampleFps > 0.1)
            {
                _history.Add(new FpsSample
                {
                    Fps = sampleFps,
                    FrameTimeMs = sampleFt,
                    RecordingActive = next.RecordingActive,
                    FromRtss = true,
                    Source = next.Rtss.Source
                });
                if (_history.Count > HistoryCapacity)
                {
                    _history.RemoveAt(0);
                }
            }
        }

        if (next.Rtss != null)
        {
            _lastRtss = next.Rtss;
            _lastRtssAtUtc = DateTime.UtcNow;
        }
        else if (string.IsNullOrEmpty(next.ActiveProcess))
        {
            _lastRtss = null;
        }

        bool gameRunning = next.Rtss != null || !string.IsNullOrEmpty(next.ActiveProcess);
        bool onSecondary = Screen.AllScreens.Length > 1 && !Screen.FromControl(this).Primary;
        bool wantTopMost = _prefs.AlwaysOnTop && (IsTestPreviewActive() || !gameRunning || onSecondary);
        if (TopMost != wantTopMost) TopMost = wantTopMost;

        FitToScreen(Screen.FromControl(this)); // the banner comes and goes with the status, so the height follows it

        if (Visible)
        {
            _kickClock.Enabled = HasActiveInactivityBanner();
            Invalidate();
        }
    }

    private void OnWidgetMouseDown(object? sender, MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left) return;

        Point at = ToUnits(e.Location);
        foreach (var (rect, actionId) in _hitboxes)
        {
            if (rect.Contains(at))
            {
                HandleActionClick(actionId);
                return;
            }
        }

        _dragging = true;
        _dragStartMouse = Cursor.Position;
        _dragStartForm = Location;
    }

    private void OnWidgetMouseMove(object? sender, MouseEventArgs e)
    {
        if (_dragging)
        {
            Point cur = Cursor.Position;
            Location = new Point(_dragStartForm.X + (cur.X - _dragStartMouse.X), _dragStartForm.Y + (cur.Y - _dragStartMouse.Y));
            return;
        }

        Point at = ToUnits(e.Location);
        string tip = _statusRect.Contains(at) ? StatusSentence() : "";
        if (tip != _shownTip)
        {
            _shownTip = tip;
            _tip.SetToolTip(this, tip);
        }

        string? hit = null;
        foreach (var (rect, actionId) in _hitboxes)
        {
            if (rect.Contains(at))
            {
                hit = actionId;
                break;
            }
        }

        if (hit != _hoveredAction)
        {
            _hoveredAction = hit;
            Cursor = hit != null ? Cursors.Hand : Cursors.SizeAll;
            Invalidate();
        }
    }

    private void OnWidgetMouseUp(object? sender, MouseEventArgs e)
    {
        if (_dragging)
        {
            _dragging = false;
            FitToScreen(Screen.FromControl(this)); // it may have been dropped on a screen with another scale
            SaveCurrentPosition();
        }
    }

    /// <summary>Mouse position in the 100 % units the drawing code and the hitboxes use.</summary>
    private Point ToUnits(Point pixels) => new((int)(pixels.X / _scale), (int)(pixels.Y / _scale));

    private void HandleActionClick(string actionId)
    {
        switch (actionId)
        {
            case "open_studio":
                _onOpenStudio();
                break;
            case "hide":
                HideWidget();
                break;
            case "toggle_rec":
                _onToggleRecord();
                break;
            case "status_action":
                if (IsCaptureFrozen)
                {
                    _statusFeedbackText = "Reconnecting OBS to the game…";
                    _statusFeedbackUntilUtc = DateTime.UtcNow.AddSeconds(4);
                    Invalidate();
                    _ = RehookCaptureAsync();
                }
                else
                {
                    _onStatusClick();
                }
                break;
            case "save_replay":
                _onSaveReplay();
                break;
            case "bookmark":
                _onDropBookmark();
                break;
            case "cycle_fps":
                CycleFpsTrackerMode();
                break;
            case "toggle_fps_test":
                _onToggleFpsTest?.Invoke();
                break;
            case "toggle_ultra":
                _ = ToggleUltraModeAsync();
                break;
            case "cycle_quality":
                _ = CycleQualityPresetAsync();
                break;
            case "toggle_cam":
                _ = ToggleWebcamAsync();
                break;
            case "cycle_clip_mode":
                _onCycleMode?.Invoke();
                break;
            case "toggle_ntfy":
                _onToggleAlerts?.Invoke("ntfy");
                break;
            case "toggle_discord":
                _onToggleAlerts?.Invoke("discord");
                break;
            case "toggle_more":
                ToggleMore();
                break;
            case "next_monitor":
                MoveToNextMonitor();
                break;
            case "allow_fps":
                _ = AllowFpsAsync();
                break;
        }
    }

    private void CycleFpsTrackerMode()
    {
        string next = _prefs.TelemetryMode switch
        {
            "zero_impact" => "live_metrics",
            "live_metrics" => "monitor_and_store",
            _ => "zero_impact"
        };
        _prefs.TelemetryMode = next;
        _prefs.Save(_prefsPath);
        _prefsLastWriteUtc = File.Exists(_prefsPath) ? File.GetLastWriteTimeUtc(_prefsPath) : DateTime.UtcNow;
        _telemetry.SetTelemetryMode(next);
        RefreshLayoutHeight();
        SyncVisibilityForGameState(_lastKnownGameRunning);
    }

    private async Task AllowFpsAsync()
    {
        string answer = await Task.Run(FpsPermission.AskAsync);
        if (IsDisposed) return;
        _statusFeedbackText = answer;
        _statusFeedbackUntilUtc = DateTime.UtcNow.AddSeconds(8);
        Invalidate();
    }

    private async Task RehookCaptureAsync()
    {
        try
        {
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var resp = await WidgetHttp.PostAsync($"{_telemetry.BaseUrl}/api/capture/rehook", content).ConfigureAwait(false);
            _telemetry.ForceRefreshSlowPoll();
            await _telemetry.PollOnceAsync().ConfigureAwait(false);
            if (!IsDisposed && IsHandleCreated)
            {
                try
                {
                    BeginInvoke(() =>
                    {
                        if (IsDisposed) return;
                        _statusFeedbackText = resp.IsSuccessStatusCode
                            ? "OBS is reconnecting to the game…"
                            : "Reconnecting failed. Open ZeroFrame to check OBS.";
                        _statusFeedbackUntilUtc = DateTime.UtcNow.AddSeconds(3);
                        if (Visible) Invalidate();
                    });
                }
                catch { }
            }
        }
        catch
        {
            if (!IsDisposed && IsHandleCreated)
            {
                try
                {
                    BeginInvoke(() =>
                    {
                        if (IsDisposed) return;
                        _statusFeedbackText = "Reconnecting failed: ZeroFrame is not answering.";
                        _statusFeedbackUntilUtc = DateTime.UtcNow.AddSeconds(3);
                        if (Visible) Invalidate();
                    });
                }
                catch { }
            }
        }
    }

    private async Task SendControlAsync(HttpMethod method, string path, string json)
    {
        try
        {
            using var req = new HttpRequestMessage(method, $"{_telemetry.BaseUrl}{path}")
            {
                Content = new StringContent(json, Encoding.UTF8, "application/json")
            };
            using var resp = await WidgetHttp.SendAsync(req).ConfigureAwait(false);
        }
        catch
        {
            // Next throttled poll reconciles state
        }
        _telemetry.InvalidateControlState();
    }

    private Task ToggleUltraModeAsync()
    {
        bool next = !_snap.UltraGamingMode;
        _snap.UltraGamingMode = next; // optimistic
        Invalidate();
        return Task.Run(() => SendControlAsync(HttpMethod.Patch, "/api/settings", $"{{\"maxFpsSuspendOcrInMatch\":{(next ? "true" : "false")}}}"));
    }

    private Task ToggleWebcamAsync()
    {
        if (_camTogglePending) return Task.CompletedTask;
        bool next = !_snap.WebcamEnabled;
        _camTogglePending = true;
        Invalidate();
        return Task.Run(async () =>
        {
            try
            {
                await SendControlAsync(HttpMethod.Post, "/api/capture/av/webcam", $"{{\"enabled\":{(next ? "true" : "false")}}}").ConfigureAwait(false);
                _telemetry.ForceRefreshSlowPoll();
                await _telemetry.PollOnceAsync().ConfigureAwait(false);
            }
            catch
            {
                // Keep widget responsive; next telemetry poll reconciles state
            }
            finally
            {
                if (!IsDisposed && IsHandleCreated)
                {
                    try
                    {
                        BeginInvoke(() =>
                        {
                            _camTogglePending = false;
                            if (!IsDisposed && Visible) Invalidate();
                        });
                    }
                    catch
                    {
                        _camTogglePending = false;
                    }
                }
                else
                {
                    _camTogglePending = false;
                }
            }
        });
    }

    private Task CycleQualityPresetAsync()
    {
        string next = _snap.QualityPreset switch
        {
            "ultra_light_0fps" => "balanced",
            "balanced" => "high",
            _ => "ultra_light_0fps"
        };
        _snap.QualityPreset = next;
        Invalidate();
        return Task.Run(async () =>
        {
            await SendControlAsync(HttpMethod.Post, "/api/capture/video-settings", $"{{\"qualityPreset\":\"{next}\"}}").ConfigureAwait(false);
            _telemetry.ForceRefreshSlowPoll();
        });
    }

    private static bool GetBool(JsonElement el, string prop, bool fallback = false) =>
        el.TryGetProperty(prop, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False)
            ? v.GetBoolean()
            : fallback;

    private static string GetStr(JsonElement el, string prop, string fallback) =>
        el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
            ? (v.GetString() ?? fallback)
            : fallback;

    private static string? GetNullableStr(JsonElement el, string prop) =>
        el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()
            : null;

    private static double GetDouble(JsonElement el, string prop, double fallback = 0) =>
        el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.Number
            ? v.GetDouble()
            : fallback;

    private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
    {
        int d = radius * 2;
        var path = new GraphicsPath();
        path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
        path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
        path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
        path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
            _telemetry.SnapshotUpdated -= OnTelemetrySnapshotUpdated;
            _testPreviewTimer?.Stop();
            _testPreviewTimer?.Dispose();
            _tip.Dispose();
            _kickClock.Dispose();
            DisposeLook();
        }
        base.Dispose(disposing);
    }
}
