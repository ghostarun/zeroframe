using System.Diagnostics;
using System.IO.MemoryMappedFiles;
using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace ZeroFrameDesktop;

/// <summary>
/// Single shared cached reader for RivaTuner Statistics Server (RTSSSharedMemoryV2).
/// Keeps one MemoryMappedFile/ViewAccessor open across the entire desktop host and
/// reconnects transparently if RTSS starts, restarts, or exits.
/// </summary>
internal sealed class SharedRtssReader : IDisposable
{
    private const uint RtssSignature = 0x52545353; // 'RTSS'
    private const int OffsetAppEntryProcessId = 0;
    private const int OffsetAppEntryName = 4;
    private const int AppEntryNameLen = 260;
    private const int OffsetAppEntryTime0 = 268;
    private const int OffsetAppEntryTime1 = 272;
    private const int OffsetAppEntryFrames = 276;
    private const int OffsetAppEntryFrameTime = 280;

    private static readonly string[] PreferredGames =
    {
        "overwatch.exe",
        "valorant-win64-shipping.exe",
        "discovery-e.exe",
        "discovery-d.exe",
        "discovery-win64-shipping.exe",
        "discovery.exe",
        "marvel-win64-shipping.exe",
        "cs2.exe",
        "r5apex.exe"
    };

    private readonly object _lock = new();
    private readonly byte[] _nameBuf = new byte[AppEntryNameLen];
    private MemoryMappedFile? _mmf;
    private MemoryMappedViewAccessor? _accessor;
    private DateTime _lastOpenAttemptUtc = DateTime.MinValue;
    private RtssReading? _lastReading;
    private long _lastReadTickMs;
    private bool _disposed;

    public bool IsConnected
    {
        get
        {
            lock (_lock)
            {
                return _accessor != null;
            }
        }
    }

    public RtssReading? TryReadActiveGame()
    {
        lock (_lock)
        {
            if (_disposed) return null;

            long nowTickMs = Environment.TickCount64;
            // Coalesce back-to-back calls within 250ms so widget + PerfLogger share a single scan
            if (nowTickMs - _lastReadTickMs < 250)
            {
                return _lastReading;
            }

            if (_accessor == null)
            {
                var nowUtc = DateTime.UtcNow;
                if ((nowUtc - _lastOpenAttemptUtc).TotalMilliseconds < 1500)
                {
                    return null;
                }
                _lastOpenAttemptUtc = nowUtc;
                TryOpenMappingLocked();
                if (_accessor == null)
                {
                    _lastReading = null;
                    _lastReadTickMs = nowTickMs;
                    return null;
                }
            }

            try
            {
                uint signature = _accessor.ReadUInt32(0);
                if (signature != RtssSignature)
                {
                    CloseMappingLocked();
                    _lastReading = null;
                    _lastReadTickMs = nowTickMs;
                    return null;
                }

                uint version = _accessor.ReadUInt32(4);
                if (version < 0x00020000) return null;

                uint appEntrySize = _accessor.ReadUInt32(8);
                uint appArrOffset = _accessor.ReadUInt32(12);
                uint appArrSize = _accessor.ReadUInt32(16);

                if (appEntrySize < 284 || appArrSize == 0 || appArrSize > 512) return null;

                long capacity = _accessor.Capacity;
                uint nowTick = unchecked((uint)Environment.TickCount);

                RtssReading? bestPreferred = null;
                RtssReading? bestAny = null;

                for (uint i = 0; i < appArrSize; i++)
                {
                    long entryOffset = appArrOffset + (long)i * appEntrySize;
                    if (entryOffset + 284 > capacity) break;

                    uint pid = _accessor.ReadUInt32(entryOffset + OffsetAppEntryProcessId);
                    if (pid == 0) continue;

                    uint time0 = _accessor.ReadUInt32(entryOffset + OffsetAppEntryTime0);
                    uint time1 = _accessor.ReadUInt32(entryOffset + OffsetAppEntryTime1);
                    uint frames = _accessor.ReadUInt32(entryOffset + OffsetAppEntryFrames);
                    uint frameTimeUs = _accessor.ReadUInt32(entryOffset + OffsetAppEntryFrameTime);

                    if (frames == 0 || time1 <= time0) continue;

                    uint ageMs = unchecked(nowTick - time1);
                    if (ageMs > 3000 && ageMs < 0xF0000000) continue;

                    double spanMs = time1 - time0;
                    if (spanMs < 1.0 || spanMs > 60000.0) continue;

                    double fps = (frames * 1000.0) / spanMs;
                    if (fps < 1.0 || fps > 2000.0) continue;

                    double ftMs = frameTimeUs > 0 && frameTimeUs < 1_000_000
                        ? frameTimeUs / 1000.0
                        : 1000.0 / fps;

                    _accessor.ReadArray(entryOffset + OffsetAppEntryName, _nameBuf, 0, AppEntryNameLen);
                    int nul = Array.IndexOf(_nameBuf, (byte)0);
                    string rawPath = Encoding.ASCII.GetString(_nameBuf, 0, nul >= 0 ? nul : AppEntryNameLen).Trim();
                    string exeName = string.IsNullOrEmpty(rawPath) ? $"PID {pid}" : Path.GetFileName(rawPath);
                    string lower = exeName.ToLowerInvariant();

                    if (lower.Contains("obs64") || lower.Contains("zeroframe") || lower.Contains("msedge") || lower.Contains("chrome"))
                        continue;

                    var reading = new RtssReading(exeName, fps, ftMs);
                    if (PreferredGames.Any(p => lower == p))
                    {
                        bestPreferred = reading;
                        break;
                    }
                    if (bestAny == null || reading.Fps > bestAny.Fps)
                    {
                        bestAny = reading;
                    }
                }

                _lastReading = bestPreferred ?? bestAny;
                _lastReadTickMs = nowTickMs;
                return _lastReading;
            }
            catch
            {
                CloseMappingLocked();
                _lastReading = null;
                _lastReadTickMs = nowTickMs;
                return null;
            }
        }
    }

    private void TryOpenMappingLocked()
    {
        try
        {
            _mmf = MemoryMappedFile.OpenExisting("RTSSSharedMemoryV2", MemoryMappedFileRights.Read);
            _accessor = _mmf.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);
        }
        catch
        {
            CloseMappingLocked();
        }
    }

    private void CloseMappingLocked()
    {
        try { _accessor?.Dispose(); } catch { }
        try { _mmf?.Dispose(); } catch { }
        _accessor = null;
        _mmf = null;
    }

    public void Dispose()
    {
        lock (_lock)
        {
            if (_disposed) return;
            _disposed = true;
            CloseMappingLocked();
        }
    }
}

/// <summary>
/// Lightweight allowlisted detector for supported competitive games.
/// Used as a startup/offline fallback so 2nd-monitor widget auto-show and the
/// Not Recording safeguard work immediately even if the game was launched
/// BEFORE ZeroFrame (while the Node controller is still booting or offline).
/// </summary>
internal static class SupportedGameDetector
{
    private static readonly (string Stem, string ProcessExe, string DisplayName)[] SupportedGames =
    {
        ("Overwatch", "Overwatch.exe", "Overwatch 2"),
        ("VALORANT-Win64-Shipping", "VALORANT-Win64-Shipping.exe", "VALORANT"),
        ("Discovery-e", "Discovery-e.exe", "THE FINALS"),
        ("Discovery-d", "Discovery-d.exe", "THE FINALS"),
        ("Discovery-Win64-Shipping", "Discovery-Win64-Shipping.exe", "THE FINALS"),
        ("Discovery", "Discovery.exe", "THE FINALS"),
        ("Marvel-Win64-Shipping", "Marvel-Win64-Shipping.exe", "Marvel Rivals")
    };

    private static readonly Dictionary<string, (string ProcessExe, string DisplayName)> ByStem =
        SupportedGames.ToDictionary(g => g.Stem, g => (g.ProcessExe, g.DisplayName), StringComparer.OrdinalIgnoreCase);

    // Only named here: these games count as running once the controller reports them.
    private static readonly Dictionary<string, string> OtherGameNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ["League of Legends"] = "League of Legends",
        ["deadlock"] = "Deadlock",
        ["project8"] = "Deadlock"
    };

    private static readonly object ScanLock = new();
    private static long _lastScanTickMs = -10000;
    private static string? _lastDetectedProcess;
    private static int? _lastDetectedPid;

    public static bool IsSupportedProcess(string? processName)
    {
        if (string.IsNullOrWhiteSpace(processName)) return false;
        string stem = Path.GetFileNameWithoutExtension(processName.Trim());
        return ByStem.ContainsKey(stem);
    }

    public static string GetDisplayName(string? processName, string? fallbackGameId = null)
    {
        if (!string.IsNullOrWhiteSpace(processName))
        {
            string stem = Path.GetFileNameWithoutExtension(processName.Trim());
            if (ByStem.TryGetValue(stem, out var entry)) return entry.DisplayName;
            if (OtherGameNames.TryGetValue(stem, out string? otherName)) return otherName;
        }
        return (fallbackGameId ?? "").ToLowerInvariant() switch
        {
            "overwatch2" => "Overwatch 2",
            "valorant" => "VALORANT",
            "the_finals" => "THE FINALS",
            "marvel_rivals" => "Marvel Rivals",
            "league_of_legends" => "League of Legends",
            "deadlock" => "Deadlock",
            _ => string.IsNullOrWhiteSpace(processName)
                ? "Game"
                : Path.GetFileNameWithoutExtension(processName.Trim())
        };
    }

    public static string? DetectRunningProcess(bool forceFresh = false) =>
        DetectRunningProcessWithPid(forceFresh).ProcessExe;

    /// <summary>
    /// Scans running processes against the allowlist (throttled to at most once every 3s unless forceFresh).
    /// Returns the canonical exe name (e.g. "Overwatch.exe") and its PID, or (null, null).
    /// </summary>
    public static (string? ProcessExe, int? Pid) DetectRunningProcessWithPid(bool forceFresh = false)
    {
        lock (ScanLock)
        {
            long now = Environment.TickCount64;
            if (!forceFresh && now - _lastScanTickMs < 3000)
            {
                return (_lastDetectedProcess, _lastDetectedPid);
            }
            _lastScanTickMs = now;
            string? found = null;
            int? foundPid = null;
            Process[]? procs = null;
            try
            {
                procs = Process.GetProcesses();
                for (int i = 0; i < procs.Length; i++)
                {
                    try
                    {
                        string name = procs[i].ProcessName;
                        if (ByStem.TryGetValue(name, out var entry))
                        {
                            found = entry.ProcessExe;
                            foundPid = procs[i].Id;
                            break;
                        }
                    }
                    catch
                    {
                        // Process exited mid-enumeration or access denied
                    }
                }
            }
            catch
            {
                // Keep null on unexpected enumeration error
            }
            finally
            {
                if (procs != null)
                {
                    for (int i = 0; i < procs.Length; i++)
                    {
                        try { procs[i].Dispose(); } catch { }
                    }
                }
            }
            _lastDetectedProcess = found;
            _lastDetectedPid = foundPid;
            return (found, foundPid);
        }
    }

    /// <summary>
    /// Lightweight targeted lookup for the PID of a known game process name (no full-system scan).
    /// </summary>
    public static int? FindProcessId(string? processName)
    {
        if (string.IsNullOrWhiteSpace(processName)) return null;
        string stem = Path.GetFileNameWithoutExtension(processName.Trim());
        if (string.IsNullOrEmpty(stem)) return null;

        Process[]? procs = null;
        try
        {
            procs = Process.GetProcessesByName(stem);
            for (int i = 0; i < procs.Length; i++)
            {
                try
                {
                    if (procs[i].Id > 0) return procs[i].Id;
                }
                catch { }
            }
        }
        catch { }
        finally
        {
            if (procs != null)
            {
                for (int i = 0; i < procs.Length; i++)
                {
                    try { procs[i].Dispose(); } catch { }
                }
            }
        }
        return null;
    }
}

/// <summary>
/// Persistent background telemetry hub decoupled from MonitorWidget visibility.
/// Polls the lightweight /api/widget-status endpoint (5000ms in-game, 2000ms idle),
/// feeds PerfLogger & GameBoostService uninterrupted even when the widget is hidden,
/// persists completed match FPS sessions, and broadcasts snapshots to any visible widget.
/// </summary>
internal sealed class ZeroFrameTelemetryService : IDisposable
{
    private const int HistoryCapacity = 120;
    internal static readonly TimeSpan NotRecordingGracePeriod = TimeSpan.FromSeconds(12);
    /// <summary>A restart takes a few seconds; after this long without an answer ZeroFrame counts as stopped.</summary>
    private static readonly TimeSpan ControllerStoppedAfter = TimeSpan.FromSeconds(20);
    /// <summary>While a match is at risk the warning comes back this often.</summary>
    private static readonly TimeSpan ProblemReminderEvery = TimeSpan.FromMinutes(4);
    private readonly string _baseUrl;
    private readonly SharedRtssReader _rtssReader;
    private readonly DxgiEtwFpsReader _etwReader;
    private bool _etwDelivered;
    private readonly ZeroFramePerfLogger _perfLogger;
    private readonly GameBoostService _gameBoost;
    private readonly Func<int?> _getControllerPid;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromMilliseconds(2500) };
    private readonly CancellationTokenSource _cts = new();
    private readonly SemaphoreSlim _pollNow = new(0);
    private readonly Task _loopTask;
    private readonly object _lock = new();
    private readonly List<FpsSample> _history = new(HistoryCapacity);

    private WidgetTelemetrySnapshot _latest = new();
    // Lightweight mid-game control state (ultra mode + webcam + quality preset), refreshed at most every 10s and only while a widget is visible.
    private volatile bool _controlStateWanted;
    private long _lastAuxTickMs = -100000;
    private bool _auxUltra;
    private bool _auxWebcamEnabled;
    private string? _auxWebcamDevice;
    private volatile string _cachedQualityPreset = "ultra_light_0fps";
    private volatile string _cachedFeedbackStyle = "voice";
    private long _lastFeedbackSettingsTickMs = -100000;

    /// <summary>Cached capture feedback style ("voice" | "chimes" | "off"), updated from /api/settings and queueAlert.</summary>
    public string CaptureFeedbackStyle => _cachedFeedbackStyle;

    /// <summary>Widget sets this while visible so ultra/webcam/quality state is polled (cheap, throttled).</summary>
    public void SetControlStateWanted(bool wanted) => _controlStateWanted = wanted;
    /// <summary>Force the next poll to re-read ultra/webcam/quality state (after a control click).</summary>
    public void InvalidateControlState() => Interlocked.Exchange(ref _lastAuxTickMs, -100000);
    /// <summary>Alias to trigger a slow-poll refresh on the next telemetry cycle.</summary>
    public void ForceRefreshSlowPoll() => InvalidateControlState();
    private volatile string _telemetryMode = "monitor_and_store";
    private volatile bool _diagnosticWatchActive;
    private volatile bool _fpsTestActive;
    private volatile bool _notRecordingAlertEnabled = true;
    private bool _everOnline;
    private DateTime? _offlineSinceUtc;
    private DateTime? _gameSinceUtc;
    private DateTime? _problemSinceUtc;
    private DateTime? _lastProblemBalloonUtc;
    private bool _notRecordingBalloonFiredForSession;
    private bool _captureFrozenBalloonFiredForSession;
    private int _lastQueueAlertSeq;
    private DateTime? _recStartedUtc;
    /// <summary>Late frames of the running recording: the controller says 0 again as soon as it ends.</summary>
    private double _recRenderLagPct;
    private bool _recStartSeen;
    private bool _wasRecording;
    private int _consecutivePollFailures;
    private bool _disposed;

    public event Action<WidgetTelemetrySnapshot, bool>? SnapshotUpdated;
    public event Action<DesktopQueueAlertPayload>? QueueAlertReceived;
    public event Action<WidgetTelemetrySnapshot, string>? NotRecordingWarningTriggered;

    public string TelemetryMode => _telemetryMode;
    public bool DiagnosticWatchActive => _diagnosticWatchActive;
    public bool FpsTestActive => _fpsTestActive;

    /// <summary>v9.0.2: the controller and OBS are closed on purpose; only the FPS of the game is read and saved.</summary>
    public void SetFpsTest(bool active)
    {
        lock (_lock)
        {
            _history.Clear(); // the graph must not mix FPS with and without recording
            _recStartedUtc = null;
            _wasRecording = false;
            _offlineSinceUtc = null;
        }
        _fpsTestActive = active;
        _perfLogger.SetEnabled(active || _telemetryMode == "monitor_and_store");
        PollNow();
    }
    public string BaseUrl => _baseUrl;

    /// <summary>The shortcuts in use, for button and menu labels. Empty: switched off. UI thread only.</summary>
    public (string Clip, string Record, string Bookmark) Hotkeys { get; set; } =
        (HotkeyMessageWindow.DefaultClip, HotkeyMessageWindow.DefaultRecord, HotkeyMessageWindow.DefaultBookmark);

    public void SetNotRecordingAlertEnabled(bool enabled)
    {
        _notRecordingAlertEnabled = enabled;
    }

    public void SetTelemetryMode(string? mode)
    {
        string normalized = mode switch
        {
            "zero_impact" => "zero_impact",
            "live_metrics" => "live_metrics",
            _ => "monitor_and_store"
        };
        _telemetryMode = normalized;
        _perfLogger.SetEnabled(normalized == "monitor_and_store" || _diagnosticWatchActive || _fpsTestActive);
        if (normalized == "zero_impact" && !_diagnosticWatchActive && !_fpsTestActive)
        {
            _etwReader.Stop();
        }
    }

    public ZeroFrameTelemetryService(
        string baseUrl,
        SharedRtssReader rtssReader,
        ZeroFramePerfLogger perfLogger,
        GameBoostService gameBoost,
        Func<int?> getControllerPid,
        Action<string> log)
    {
        _baseUrl = baseUrl;
        _etwReader = new DxgiEtwFpsReader(log);
        _rtssReader = rtssReader;
        _perfLogger = perfLogger;
        _perfLogger.WindowsFps = _etwReader.TryReadInFront;
        _gameBoost = gameBoost;
        _getControllerPid = getControllerPid;
        _loopTask = Task.Run(RunLoopAsync);
    }

    public WidgetTelemetrySnapshot LatestSnapshot
    {
        get { lock (_lock) return _latest; }
    }

    public List<FpsSample> GetHistoryCopy()
    {
        lock (_lock) return new List<FpsSample>(_history);
    }

    public void ClearHistory()
    {
        lock (_lock) _history.Clear();
    }

    private async Task RunLoopAsync()
    {
        while (!_cts.IsCancellationRequested)
        {
            bool gameRunning = false;
            try
            {
                gameRunning = await PollOnceAsync(_cts.Token);
            }
            catch (OperationCanceledException) when (_cts.IsCancellationRequested)
            {
                break;
            }
            catch
            {
                // Never crash telemetry loop (including transient HttpClient.Timeout TaskCanceledException)
            }

            // Fast 2s cadence while in queue/menu, during an active inactivity countdown,
            // or while a supported game is running unarmed (so the 12s Not Recording alert
            // fires promptly and clears immediately once recording/replay starts).
            var snap = LatestSnapshot;
            bool inQueueOrAlert = string.Equals(snap.MatchState, "menu_or_queue", StringComparison.OrdinalIgnoreCase)
                || snap.InactivityKickEpoch.HasValue;
            bool supportedGameUnarmed = !string.IsNullOrEmpty(snap.ActiveProcess)
                && SupportedGameDetector.IsSupportedProcess(snap.ActiveProcess)
                && (!snap.ControllerOnline || !snap.ObsConnected || snap.CaptureFrozen || (!snap.RecordingActive && !snap.ReplayBufferActive));
            bool effectiveZeroImpact = !_diagnosticWatchActive && _telemetryMode == "zero_impact";
            int delayMs = inQueueOrAlert || supportedGameUnarmed || !snap.ControllerOnline
                ? 2000
                : (effectiveZeroImpact ? 8000 : (gameRunning ? 5000 : 2000));
            try
            {
                await _pollNow.WaitAsync(delayMs, _cts.Token);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>The controller just ended: do not show its last status until the next regular poll.</summary>
    public void PollNow()
    {
        if (_pollNow.CurrentCount == 0) _pollNow.Release();
    }

    public async Task<bool> PollOnceAsync(CancellationToken ct = default)
    {
        string mode = _telemetryMode;
        bool fpsTest = _fpsTestActive;
        string effectiveMode = _diagnosticWatchActive || fpsTest ? "monitor_and_store" : mode;
        bool readRtss = effectiveMode != "zero_impact";
        bool storeMetrics = effectiveMode == "monitor_and_store";

        var rtss = readRtss ? _rtssReader.TryReadActiveGame() : null;
        bool rtssRunning = readRtss && (rtss != null || _rtssReader.IsConnected);
        int? activePid = null;
        bool recordingAtRisk = false;
        bool controllerWarnedNow = false;
        var next = new WidgetTelemetrySnapshot { Rtss = rtss };

        try
        {
            if (fpsTest) throw new HttpRequestException("closed for the FPS test");
            string foreground = ZeroFramePerfLogger.GetForegroundProcessName();
            string statusUrl = $"{_baseUrl}/api/widget-status";
            if (foreground.Length > 0) statusUrl += $"?foreground={Uri.EscapeDataString(foreground)}";
            if (foreground.Length > 0 && ZeroFramePerfLogger.IsForegroundFullScreen()) statusUrl += "&fullscreen=1";
            string json = await _http.GetStringAsync(statusUrl, ct);
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            next.ControllerOnline = true;
            next.DiagnosticWatchActive = GetBool(root, "diagnosticWatchActive", false);

            bool backendWebcamActuallyActive = false;
            if (root.TryGetProperty("backend", out var b) && b.ValueKind == JsonValueKind.Object)
            {
                next.ObsConnected = GetBool(b, "connected");
                next.RecordingActive = GetBool(b, "recordingActive");
                next.ReplayBufferActive = GetBool(b, "replayBufferActive");
                next.Mode = GetStr(b, "mode", "full_match");
                next.Game = GetStr(b, "game", "overwatch2");
                backendWebcamActuallyActive = GetBool(b, "webcamActuallyActive", false);
            }
            next.WebcamActuallyActive = GetBool(root, "webcamActuallyActive", backendWebcamActuallyActive);

            next.MatchStartedUtc = ParseUtcTimestamp(GetNullableStr(root, "matchStartedAt"));

            // The one status text (same as in Studio): shown as it is.
            if (root.TryGetProperty("headline", out var hl) && hl.ValueKind == JsonValueKind.Object)
            {
                string tone = GetStr(hl, "tone", "off");
                next.SetStatus(tone, GetStr(hl, "label", "Status unknown"), GetStr(hl, "text", "Status unknown."), needsClick: tone == "problem");
            }
            else
            {
                next.SetStatus("off", "Status unknown", "Status unknown.", needsClick: false);
            }

            // Is a match being missed right now (reminders repeat), or can matches just not be seen (one warning)?
            recordingAtRisk = !next.ObsConnected;
            if (root.TryGetProperty("recordingSafety", out var safety) && safety.ValueKind == JsonValueKind.Object)
            {
                string? supervisorState = safety.TryGetProperty("supervisor", out var sup) && sup.ValueKind == JsonValueKind.Object
                    ? GetNullableStr(sup, "state")
                    : null;
                bool matchPending = safety.TryGetProperty("pendingMatch", out var pm) && pm.ValueKind == JsonValueKind.Object;
                recordingAtRisk = recordingAtRisk
                    || matchPending
                    || supervisorState is "not_recording" or "obs_unreachable" or "paused" or "stalled";
            }

            if (root.TryGetProperty("gameWatcher", out var gw) && gw.ValueKind == JsonValueKind.Object)
            {
                next.ActiveGame = GetNullableStr(gw, "activeGame");
                next.ActiveProcess = GetNullableStr(gw, "activeProcess");
                next.ControllerGameActive = string.Equals(GetNullableStr(gw, "state"), "GAME_ACTIVE", StringComparison.OrdinalIgnoreCase);
                if (gw.TryGetProperty("activePid", out var pidEl) && pidEl.ValueKind == JsonValueKind.Number && pidEl.TryGetInt32(out int parsedPid) && parsedPid > 0)
                {
                    activePid = parsedPid;
                }
            }

            if (root.TryGetProperty("matchDetector", out var md) && md.ValueKind == JsonValueKind.Object)
            {
                next.MatchDetectorEnabled = GetBool(md, "enabled", true);
                next.MatchDetectorRunning = GetBool(md, "running", false);
                next.CaptureFrozen = GetBool(md, "captureFrozen", false);
                next.MatchState = GetStr(md, "state", "idle");
                next.QueuePhase = GetNullableStr(md, "queuePhase");
                var queueStartedRaw = GetNullableStr(md, "queueStartedAt");
                next.QueueStartedUtc = ParseUtcTimestamp(queueStartedRaw);
                var lastCheckedRaw = GetNullableStr(md, "lastCheckedAt");
                next.MatchDetectorLastCheckedUtc = ParseUtcTimestamp(lastCheckedRaw);
            }

            if (root.TryGetProperty("valorantLogWatcher", out var vlw) && vlw.ValueKind == JsonValueKind.Object)
            {
                if (vlw.TryGetProperty("running", out var vrEl) && (vrEl.ValueKind == JsonValueKind.True || vrEl.ValueKind == JsonValueKind.False))
                {
                    next.ValorantWatcherActive = vrEl.GetBoolean();
                }
                else if (vlw.TryGetProperty("watching", out var vwEl) && (vwEl.ValueKind == JsonValueKind.True || vwEl.ValueKind == JsonValueKind.False))
                {
                    next.ValorantWatcherActive = vwEl.GetBoolean();
                }
            }

            if (root.TryGetProperty("obsStats", out var os) && os.ValueKind == JsonValueKind.Object)
            {
                next.ObsFps = GetDouble(os, "activeFps");
                next.ObsFrameTimeMs = GetDouble(os, "averageFrameTimeMs");
                double rTot = GetDouble(os, "renderTotalFrames");
                double oTot = GetDouble(os, "outputTotalFrames");
                next.ObsLagKnown = rTot > 0 || oTot > 0;
                // Of this recording, counted by the controller: OBS counts since it was opened.
                next.RenderLagPct = GetDouble(os, "renderLagPct");
                next.EncodeLagPct = GetDouble(os, "encodeLagPct");
            }

            if (root.TryGetProperty("storage", out var st) && st.ValueKind == JsonValueKind.Object)
            {
                next.StorageKnown = true;
                next.UsedGb = GetDouble(st, "usedGb");
                next.MaxStorageGb = Math.Max(1, GetDouble(st, "maxStorageGb", 40));
            }

            if (root.TryGetProperty("sessionSummary", out var ss) && ss.ValueKind == JsonValueKind.Object)
            {
                next.TotalClips = (int)GetDouble(ss, "totalClips");
                next.SessionClips = (int)GetDouble(ss, "sessionClips");
                next.LatestClipTitle = GetNullableStr(ss, "latestClipTitle");
                if (ss.TryGetProperty("latestClipMb", out var mbEl) && mbEl.ValueKind == JsonValueKind.Number)
                {
                    next.LatestClipMb = mbEl.GetDouble();
                }
            }

            if (root.TryGetProperty("hype", out var hy) && hy.ValueKind == JsonValueKind.Object)
            {
                next.LastVocalKind = GetNullableStr(hy, "lastKind");
                next.LastVocalLabel = GetNullableStr(hy, "lastLabel");
                string? tsStr = GetNullableStr(hy, "lastTriggeredAt");
                if (!string.IsNullOrWhiteSpace(tsStr) && DateTime.TryParse(tsStr, out var dt))
                {
                    next.LastVocalAtUtc = dt.ToUniversalTime();
                }
            }

            if (root.TryGetProperty("inactivityCountdown", out var ic) && ic.ValueKind == JsonValueKind.Object)
            {
                if (GetBool(ic, "active") && ic.TryGetProperty("kickEpoch", out var ke) && ke.ValueKind == JsonValueKind.Number)
                {
                    long kickEpoch = ke.GetInt64();
                    long nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                    if (kickEpoch >= nowSec - 1)
                    {
                        next.InactivityKickEpoch = kickEpoch;
                    }
                }
            }

            if (root.TryGetProperty("queueAlert", out var qa) && qa.ValueKind == JsonValueKind.Object)
            {
                int seq = (int)GetDouble(qa, "seq");
                // A restarted controller counts from 1 again: its alerts must not be skipped.
                if (seq > 0 && seq != _lastQueueAlertSeq)
                {
                    _lastQueueAlertSeq = seq;
                    string? createdRaw = GetNullableStr(qa, "createdAt");
                    DateTime createdUtc = DateTime.UtcNow;
                    bool fresh = true;
                    if (!string.IsNullOrWhiteSpace(createdRaw) && DateTime.TryParse(createdRaw, out var parsedDt))
                    {
                        createdUtc = parsedDt.ToUniversalTime();
                        // Ignore stale alerts emitted before desktop startup (> 20s old)
                        fresh = (DateTime.UtcNow - createdUtc).TotalSeconds <= 20;
                    }
                    if (fresh)
                    {
                        int? remSec = qa.TryGetProperty("remainingSec", out var rsEl) && rsEl.ValueKind == JsonValueKind.Number
                            ? rsEl.GetInt32()
                            : null;
                        long? kickEp = qa.TryGetProperty("kickEpoch", out var keEl) && keEl.ValueKind == JsonValueKind.Number
                            ? keEl.GetInt64()
                            : null;
                        string? rawFeedbackStyle = GetNullableStr(qa, "feedbackStyle");
                        if (!string.IsNullOrWhiteSpace(rawFeedbackStyle))
                        {
                            _cachedFeedbackStyle = QueueAlertDesktopActions.NormalizeFeedbackStyle(rawFeedbackStyle, _cachedFeedbackStyle);
                        }
                        string resolvedFeedbackStyle = QueueAlertDesktopActions.NormalizeFeedbackStyle(rawFeedbackStyle, _cachedFeedbackStyle);
                        var alertPayload = new DesktopQueueAlertPayload(
                            seq,
                            GetStr(qa, "kind", "match_found"),
                            GetNullableStr(qa, "game"),
                            GetNullableStr(qa, "activeProcess"),
                            GetStr(qa, "title", "ZeroFrame Alert"),
                            GetStr(qa, "body", ""),
                            GetBool(qa, "playChime", true),
                            GetBool(qa, "urgentChime", false),
                            GetNullableStr(qa, "chimeStyle"),
                            GetBool(qa, "showToast", true),
                            GetBool(qa, "autoFocus", false),
                            remSec,
                            kickEp,
                            createdUtc,
                            resolvedFeedbackStyle
                        );
                        if (alertPayload.ShowToast && alertPayload.Kind == "capture_warning")
                        {
                            controllerWarnedNow = true;
                        }
                        try { QueueAlertReceived?.Invoke(alertPayload); } catch { }
                    }
                }
            }

            if (root.TryGetProperty("alertChannels", out var ac) && ac.ValueKind == JsonValueKind.Object)
            {
                next.AlertMasterEnabled = GetBool(ac, "enabled", false);
                next.NtfyEnabled = GetBool(ac, "ntfyEnabled", true);
                next.NtfyConfigured = GetBool(ac, "ntfyConfigured", false);
                next.DiscordEnabled = GetBool(ac, "discordEnabled", true);
                next.DiscordConfigured = GetBool(ac, "discordConfigured", false);
            }

            if (root.TryGetProperty("audioHealth", out var ah) &&
                ah.TryGetProperty("tracks", out var tracksEl) &&
                tracksEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var tr in tracksEl.EnumerateArray())
                {
                    string name = GetStr(tr, "name", "");
                    if (name.Contains("Combined", StringComparison.OrdinalIgnoreCase) ||
                        name.Contains("Mix", StringComparison.OrdinalIgnoreCase)) continue;
                    next.AudioTracks.Add(new AudioTrackLevel
                    {
                        Name = ShortTrackName(name),
                        PeakDb = GetDouble(tr, "peakDb", double.NaN) // NaN: not measured
                    });
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            // Includes HttpClient.Timeout (TaskCanceledException) while Node is booting or busy.
            next.ControllerOnline = false;
        }

        if (next.ControllerOnline)
        {
            _consecutivePollFailures = 0;
        }
        else
        {
            _consecutivePollFailures++;
        }

        // Temporary automatic override: while Studio Diagnostic Watch is armed/recording,
        // force PerfLogger & RTSS telemetry ON without overwriting _telemetryMode or widget-prefs.json.
        // As soon as diagnosticWatchActive transitions back to false (or controller goes offline),
        // immediately restore the user's configured mode and polling cadence.
        bool watchActive = next.DiagnosticWatchActive;
        _diagnosticWatchActive = watchActive;
        _perfLogger.SetEnabled(watchActive || fpsTest || _telemetryMode == "monitor_and_store");

        effectiveMode = watchActive || fpsTest ? "monitor_and_store" : _telemetryMode;
        bool prevReadRtss = readRtss;
        readRtss = effectiveMode != "zero_impact";
        storeMetrics = effectiveMode == "monitor_and_store";
        if (readRtss && !prevReadRtss)
        {
            rtss = _rtssReader.TryReadActiveGame();
            rtssRunning = rtss != null || _rtssReader.IsConnected;
            next.Rtss = rtss;
        }
        else if (!readRtss && prevReadRtss)
        {
            rtss = null;
            rtssRunning = false;
            next.Rtss = null;
        }

        if (next.ControllerOnline)
        {
            long nowMs = Environment.TickCount64;
            bool refreshAux = _controlStateWanted && (nowMs - Interlocked.Read(ref _lastAuxTickMs) >= 10000);
            bool refreshFeedbackSettings = refreshAux || (nowMs - Interlocked.Read(ref _lastFeedbackSettingsTickMs) >= 15000);
            if (refreshFeedbackSettings)
            {
                Interlocked.Exchange(ref _lastFeedbackSettingsTickMs, nowMs);
                try
                {
                    using var sDoc = JsonDocument.Parse(await _http.GetStringAsync($"{_baseUrl}/api/settings", ct));
                    if (sDoc.RootElement.TryGetProperty("settings", out var sObj) && sObj.ValueKind == JsonValueKind.Object)
                    {
                        _auxUltra = GetBool(sObj, "maxFpsSuspendOcrInMatch");
                        string? fs = GetNullableStr(sObj, "captureFeedbackStyle");
                        if (!string.IsNullOrWhiteSpace(fs))
                        {
                            _cachedFeedbackStyle = QueueAlertDesktopActions.NormalizeFeedbackStyle(fs, _cachedFeedbackStyle);
                        }
                        else if (sObj.TryGetProperty("captureFeedbackChimes", out var cfc) && cfc.ValueKind == JsonValueKind.False)
                        {
                            _cachedFeedbackStyle = "off";
                        }
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch { }
            }
            if (refreshAux)
            {
                Interlocked.Exchange(ref _lastAuxTickMs, nowMs);
                try
                {
                    using var wDoc = JsonDocument.Parse(await _http.GetStringAsync($"{_baseUrl}/api/capture/av/webcam", ct));
                    if (wDoc.RootElement.TryGetProperty("config", out var wObj) && wObj.ValueKind == JsonValueKind.Object)
                    {
                        _auxWebcamEnabled = GetBool(wObj, "enabled");
                        _auxWebcamDevice = GetNullableStr(wObj, "deviceName");
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch { }
                try
                {
                    using var vDoc = JsonDocument.Parse(await _http.GetStringAsync($"{_baseUrl}/api/capture/video-settings", ct));
                    string? qp = GetNullableStr(vDoc.RootElement, "qualityPreset");
                    if (!string.IsNullOrWhiteSpace(qp))
                    {
                        _cachedQualityPreset = qp;
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch { }
            }
        }
        next.CaptureMode = next.Mode;
        next.UltraGamingMode = _auxUltra;
        next.WebcamEnabled = _auxWebcamEnabled;
        if (!next.ControllerOnline || !next.ObsConnected)
        {
            next.WebcamActuallyActive = false;
        }
        next.WebcamDevice = _auxWebcamDevice;
        next.QualityPreset = _cachedQualityPreset;

        // Local supported-game fallback: guarantees instant widget auto-show & safeguard tracking
        // even when a game (e.g. Overwatch.exe) was launched BEFORE ZeroFrame, while the Node
        // controller is still booting/offline, or while TelemetryMode == "zero_impact" (no RTSS).
        if (string.IsNullOrEmpty(next.ActiveProcess))
        {
            var (localGame, localPid) = SupportedGameDetector.DetectRunningProcessWithPid();
            if (!string.IsNullOrEmpty(localGame))
            {
                next.ActiveProcess = localGame;
                activePid ??= localPid;
            }
        }

        // Windows' own frame events first: nothing is put into the game, and no other program has to run. RTSS is only
        // asked while they bring nothing. The session runs as long as the game does, also through Alt-Tab.
        bool isOverwatch2 = string.Equals(next.ActiveGame, "overwatch2", StringComparison.OrdinalIgnoreCase)
            || (!string.IsNullOrEmpty(next.ActiveProcess)
                && string.Equals(Path.GetFileNameWithoutExtension(next.ActiveProcess), "Overwatch", StringComparison.OrdinalIgnoreCase));
        bool rtssHasOw2 = rtss != null && (
            string.Equals(rtss.AppName, "Overwatch.exe", StringComparison.OrdinalIgnoreCase)
            || rtss.AppName.Contains("overwatch", StringComparison.OrdinalIgnoreCase));
        // Only worth saying when the other meter was seen working: without RTSS there would be no FPS at all.
        next.RtssOw2Conflict = isOverwatch2 && rtssHasOw2 && _etwDelivered;

        if (!readRtss || string.IsNullOrEmpty(next.ActiveProcess))
        {
            _etwReader.Stop();
        }
        else
        {
            int? targetPid = activePid ?? SupportedGameDetector.FindProcessId(next.ActiveProcess);
            if (targetPid.HasValue && targetPid.Value > 0)
            {
                _etwReader.EnsureStartedForProcess(targetPid.Value, next.ActiveProcess);
                var etwReading = _etwReader.TryReadInFront();
                if (etwReading != null)
                {
                    _etwDelivered = true;
                    next.Rtss = etwReading;
                }
            }
        }
        next.EtwPermissionRequired = _etwReader.PermissionRequired;

        // The controller's status text is shown as it is. Three things are added here:
        // 1) what to say while the controller itself does not answer,
        // 2) "capture_frozen", in standby and while recording,
        // 3) a supported game that runs while nothing would record it, although the controller sees no problem.
        bool gameActive = next.ControllerGameActive
            || (!string.IsNullOrEmpty(next.ActiveProcess) && SupportedGameDetector.IsSupportedProcess(next.ActiveProcess));
        string gameName = SupportedGameDetector.GetDisplayName(next.ActiveProcess, next.ActiveGame);
        bool isUnarmed = !next.RecordingActive && !next.ReplayBufferActive;
        bool isCaptureFrozen = next.ControllerOnline
            && next.CaptureFrozen
            && next.ObsConnected
            && !string.IsNullOrEmpty(next.ActiveGame);
        string? notRecordingReason = null;
        DateTime nowUtc = DateTime.UtcNow;
        bool firstAnswer = false;

        lock (_lock)
        {
            if (next.ControllerOnline)
            {
                firstAnswer = !_everOnline;
                _everOnline = true;
                _offlineSinceUtc = null;
            }
            else if (fpsTest)
            {
                next.SetStatus(
                    "off",
                    "FPS test",
                    gameActive && next.Rtss == null
                        ? "FPS test: no FPS from the game yet."
                        : "FPS test: OBS is closed, nothing is recorded.",
                    needsClick: false);
            }
            else
            {
                _offlineSinceUtc ??= nowUtc;
                recordingAtRisk = nowUtc - _offlineSinceUtc.Value >= ControllerStoppedAfter;
                if (!recordingAtRisk)
                {
                    next.SetStatus(
                        "off",
                        _everOnline ? "Reconnecting…" : "Starting…",
                        _everOnline ? "ZeroFrame is reconnecting." : "ZeroFrame is starting.",
                        needsClick: false);
                }
                else
                {
                    next.SetStatus(
                        gameActive ? "problem" : "off",
                        "No answer from ZeroFrame",
                        gameActive ? $"No answer from ZeroFrame while {gameName} is running." : "No answer from ZeroFrame.",
                        needsClick: true);
                }
            }

            if (isCaptureFrozen)
            {
                next.NotRecordingAlertKind = "capture_frozen";
                if (!next.RecordingActive && next.StatusTone != "problem")
                {
                    next.SetStatus("problem", "Capture frozen", $"OBS gets no new picture from {gameName}. If this stays, restart the game.", needsClick: true);
                }
                if (!_captureFrozenBalloonFiredForSession)
                {
                    _captureFrozenBalloonFiredForSession = true;
                    notRecordingReason = "capture_frozen";
                }
            }
            else
            {
                _captureFrozenBalloonFiredForSession = false;
            }

            if (!gameActive || fpsTest)
            {
                _gameSinceUtc = null;
                _problemSinceUtc = null;
                _lastProblemBalloonUtc = null;
                _notRecordingBalloonFiredForSession = false;
            }
            else
            {
                _gameSinceUtc ??= nowUtc;
                bool waitingForMatch = next.StatusTone == "waiting"
                    && next.ControllerGameActive
                    && string.Equals(next.Mode, "full_match", StringComparison.OrdinalIgnoreCase);
                bool notRecording = next.ControllerOnline && isUnarmed && !waitingForMatch;
                if (next.StatusTone != "problem" && !notRecording)
                {
                    if (next.ControllerOnline) // one missed answer does not mean the problem is solved
                    {
                        _problemSinceUtc = null;
                        _lastProblemBalloonUtc = null;
                    }
                }
                else
                {
                    _problemSinceUtc ??= nowUtc;
                    if (controllerWarnedNow) _lastProblemBalloonUtc = nowUtc; // the player was told a moment ago
                    bool pastGrace = nowUtc - _gameSinceUtc.Value >= NotRecordingGracePeriod
                        && nowUtc - _problemSinceUtc.Value >= NotRecordingGracePeriod;
                    if (pastGrace && _notRecordingAlertEnabled)
                    {
                        if (next.StatusTone == "waiting")
                        {
                            next.SetStatus("problem", "NOT RECORDING", $"{gameName} is running, but it is not being recorded.", needsClick: true);
                        }
                        bool balloonDue = recordingAtRisk
                            ? _lastProblemBalloonUtc == null || nowUtc - _lastProblemBalloonUtc.Value >= ProblemReminderEvery
                            : !isCaptureFrozen && !_notRecordingBalloonFiredForSession;
                        if (balloonDue)
                        {
                            _lastProblemBalloonUtc = nowUtc;
                            if (!recordingAtRisk) _notRecordingBalloonFiredForSession = true;
                            notRecordingReason = "not_recording";
                        }
                    }
                }
            }
        }

        // Honest FPS separation: NEVER substitute OBS's 60 fps canvas rate as game FPS!
        // Only record real game FPS/frametime samples from RTSS shared memory or Vanguard-safe DXGI ETW.
        var activeReading = next.Rtss;
        double sampleFps = activeReading != null ? activeReading.Fps : 0;
        double sampleFt = activeReading != null ? activeReading.FrameTimeMs : 0;
        List<FpsSample>? completedHistory = null;
        double completedDurSec = 0;

        lock (_lock)
        {
            if (next.RecordingActive)
            {
                if (_recStartedUtc == null)
                {
                    _recStartedUtc = DateTime.UtcNow;
                    _recStartSeen = !firstAnswer; // already running when we first looked: start time unknown
                }
                next.RecordingSinceUtc = _recStartSeen ? _recStartedUtc : next.MatchStartedUtc;
                _recRenderLagPct = next.RenderLagPct;
            }
            else if (next.ControllerOnline) // no answer says nothing about the recording
            {
                if (_wasRecording && _recStartedUtc.HasValue)
                {
                    completedDurSec = (DateTime.UtcNow - _recStartedUtc.Value).TotalSeconds;
                    completedHistory = new List<FpsSample>(_history);
                }
                _recStartedUtc = null;
            }
            if (next.ControllerOnline) _wasRecording = next.RecordingActive;

            if (readRtss && activeReading != null && sampleFps > 1.0)
            {
                _history.Add(new FpsSample
                {
                    Fps = sampleFps,
                    FrameTimeMs = sampleFt > 0.05 ? sampleFt : (1000.0 / sampleFps),
                    RecordingActive = next.RecordingActive,
                    FromRtss = true,
                    Source = activeReading.Source
                });
                if (_history.Count > HistoryCapacity)
                {
                    _history.RemoveAt(0);
                }
            }
            _latest = next;
        }

        if (storeMetrics && completedHistory != null)
        {
            PersistCompletedFpsSession(next, completedHistory, completedDurSec, _recRenderLagPct);
        }

        if (storeMetrics && (next.ControllerOnline || _consecutivePollFailures >= 2))
        {
            _perfLogger.UpdateExternalState(
                next.RecordingActive,
                next.RenderLagPct,
                next.ActiveProcess
            );
        }

        bool gameRunning = next.Rtss != null || !string.IsNullOrEmpty(next.ActiveProcess);
        _gameBoost.OnGameStateChanged(gameRunning, next.ActiveProcess, _getControllerPid());

        try
        {
            SnapshotUpdated?.Invoke(next, rtssRunning);
        }
        catch
        {
            // Isolate UI subscriber errors
        }

        if (notRecordingReason != null)
        {
            try
            {
                NotRecordingWarningTriggered?.Invoke(next, notRecordingReason);
            }
            catch
            {
                // Isolate UI subscriber errors
            }
        }

        return gameRunning;
    }

    private void PersistCompletedFpsSession(WidgetTelemetrySnapshot latestSnap, List<FpsSample> history, double durationSec, double renderLagPct)
    {
        // Only persist genuine RTSS game telemetry — never fabricate game FPS from OBS 60 fps canvas!
        var onSamples = history.Where(s => s.FromRtss && s.RecordingActive && s.Fps > 1).ToList();
        if (onSamples.Count < 8 || durationSec < 10) return;

        double recOnAvg = onSamples.Average(s => s.Fps);
        // True 1% low = 1000 / P99(frametime_ms) from real frametime samples
        var sortedFtMs = onSamples
            .Select(s => s.FrameTimeMs > 0.05 ? s.FrameTimeMs : (1000.0 / s.Fps))
            .OrderBy(v => v)
            .ToArray();
        int p99Idx = Math.Min(sortedFtMs.Length - 1, (int)Math.Floor((sortedFtMs.Length - 1) * 0.99));
        double p99FtMs = sortedFtMs[p99Idx];
        double low1 = p99FtMs > 0.05 ? (1000.0 / p99FtMs) : onSamples.Min(s => s.Fps);

        var offSamples = history.Where(s => s.FromRtss && !s.RecordingActive && s.Fps > 1).ToList();
        double? recOffAvg = offSamples.Count >= 4 ? offSamples.Average(s => s.Fps) : null;
        double? deltaPct = recOffAvg.HasValue && recOffAvg.Value > 1
            ? ((recOnAvg - recOffAvg.Value) / recOffAvg.Value) * 100.0
            : null;
        string source = onSamples.Any(s => string.Equals(s.Source, "etw", StringComparison.OrdinalIgnoreCase))
            ? "ETW"
            : "RTSS";

        _ = Task.Run(async () =>
        {
            try
            {
                string body = JsonSerializer.Serialize(new
                {
                    game = latestSnap.Game,
                    source,
                    recOnAvgFps = Math.Round(recOnAvg, 1),
                    recOffAvgFps = recOffAvg.HasValue ? Math.Round(recOffAvg.Value, 1) : (double?)null,
                    low1PctFps = Math.Round(low1, 1),
                    deltaPct = deltaPct.HasValue ? Math.Round(deltaPct.Value, 2) : (double?)null,
                    obsRenderLagPct = Math.Round(renderLagPct, 4),
                    sampleCount = onSamples.Count,
                    durationSec = Math.Round(durationSec, 1)
                });
                using var content = new StringContent(body, Encoding.UTF8, "application/json");
                await _http.PostAsync($"{_baseUrl}/api/system/fps-sessions", content);
            }
            catch
            {
                // non-fatal
            }
        });
    }

    private static string ShortTrackName(string name)
    {
        if (name.Contains("Game", StringComparison.OrdinalIgnoreCase)) return "Game";
        if (name.Contains("Discord", StringComparison.OrdinalIgnoreCase)) return "Discord";
        if (name.Contains("Mic", StringComparison.OrdinalIgnoreCase)) return "Mic";
        return name.Length <= 8 ? name : name[..7] + "…";
    }

    private static DateTime? ParseUtcTimestamp(string? raw) =>
        !string.IsNullOrWhiteSpace(raw)
        && DateTime.TryParse(raw, System.Globalization.CultureInfo.InvariantCulture,
            System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal, out var parsed)
            ? parsed
            : null;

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

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _cts.Cancel();
        try { _loopTask.Wait(800); } catch { }
        _etwReader.Dispose();
        _http.Dispose();
        _cts.Dispose();
    }
}
