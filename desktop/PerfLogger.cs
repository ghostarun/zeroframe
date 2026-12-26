using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace ZeroFrameDesktop;

internal sealed record PerfCulpritInfo(string Name, int Pid, double CpuPct, double RamMb);

internal sealed record PerfRingTick(string Timestamp, double? Fps, double? FrameTimeMs, double SysCpuPct, bool Foreground);

internal sealed record FocusStealEvent(
    string Timestamp,
    string FromGame,
    string StolenByProcess,
    string WindowTitle
);

internal sealed record PerfDropEvent(
    string Timestamp,
    string Game,
    double BaselineFps,
    double DropFps,
    double DropPct,
    double FrameTimeMs,
    bool RecordingActive,
    double ObsRenderLagPct,
    double SysCpuPct,
    double RamUsedPct,
    List<PerfCulpritInfo> TopCulprits
);

internal sealed record PerfLogSummary(
    bool Active,
    string LogDir,
    string? CurrentLogFile,
    int SamplesLogged,
    int DropCount,
    int FocusStealCount,
    double? LastFps,
    double? BaselineFps,
    double SysCpuPct,
    double RamUsedPct,
    string? ActiveGame,
    bool RecordingActive,
    string UpdatedAt,
    List<PerfDropEvent> RecentDrops,
    List<FocusStealEvent> RecentFocusSteals
);

/// <summary>
/// FPS log: one row per second while a game is open, on a below-normal thread, without starting other programs.
/// - Every second: RTSS shared memory, system CPU, busiest core, memory, GPU load (NVML), program in front.
/// - Every 5 seconds while the game is in front (10 when not), and once when a drop starts: one list of all programs
///   with their CPU time (a single system call of a few milliseconds that opens no program).
/// - From that list, every 5 seconds in front: one row with "kind":"apps", the CPU and memory of each app.
/// - Writes to disk every 30 seconds and when a drop starts.
/// - "fps" is the FPS of the game or null. The 60 FPS of OBS are never written there.
/// - Detects exact offending process + window title whenever the active game loses foreground focus (Alt-Tab autopsy!)
/// </summary>
internal sealed class ZeroFramePerfLogger : IDisposable
{
    private readonly string _logDir;
    private readonly string _summaryPath;
    private readonly string _appTestFlagPath;
    private readonly SharedRtssReader _rtssReader;
    private readonly int _cpuCount = Math.Max(1, Environment.ProcessorCount);
    private readonly CancellationTokenSource _cts = new();
    private readonly Thread _workerThread;
    private readonly object _stateLock = new();

    private readonly Queue<double> _fpsWindow = new(30);
    private readonly Queue<PerfRingTick> _preDropRing = new(8);
    private readonly List<string> _writeBuffer = new(128);
    private readonly List<PerfDropEvent> _recentDrops = new(30);
    private readonly List<FocusStealEvent> _recentFocusSteals = new(20);

    // Listed at a drop even when six other programs used more CPU.
    private static readonly HashSet<string> TrackedSuspectNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Discord", "Battle.net", "Agent", "powershell", "pwsh", "audiodg",
        "SteelSeriesSonar", "wallpaper64", "opera", "nvcontainer", "obs64",
        "node", "t3", "DesktopPossible", "FanControl",
        "ffmpeg", "ZeroFrame", "msedgewebview2"
    };
    // The start time belongs to the key: Windows gives the ID of a closed program to a new one.
    private Dictionary<(int Pid, long Started), long> _cpuPrev = new();
    private long _cpuPrevTickMs;
    private List<PerfCulpritInfo> _latestCulprits = new();
    private double? _latestGameCpuPct;
    /// <summary>The list of this tick; <see cref="_processesTick"/> says which tick, so a tick never makes two.</summary>
    private readonly ProcessList _processes = new();
    private int _processesTick = -1;

    // The apps rows have their own start values: a drop resets _cpuPrev and would cut their 5 seconds short.
    private readonly Dictionary<(int Pid, long Started), long> _appsPrev = new();
    private long _appsPrevTickMs;
    private string? _appsPrevGame; // null: no window is open
    private const double MinAppsSeconds = 3, MaxAppsSeconds = 12;

    /// <summary>
    /// Seconds that look like a drop, but may be a menu or a loading screen held at 60 FPS. Five in a row are one;
    /// a shorter stretch is written as the drop it was.
    /// </summary>
    private readonly List<(Func<bool, string> Row, PerfDropEvent? Event)> _maybeCap = new();
    private const int CapSeconds = 5;
    private bool _atCap;
    private DateTime _lastDropBeforeCapUtc = DateTime.MinValue;
    private int _tickCounter;
    private bool _wasGameRunning;

    // Native system CPU tracking
    private ulong _prevIdle, _prevKernel, _prevUser;
    private bool _hasPrevSysTimes;

    // Dynamic NVML GPU utilization sensor (zero subprocesses; null on non-NVIDIA / failure)
    private readonly object _nvmlLock = new();
    private bool _nvmlInitAttempted;
    private bool _nvmlInitialized;
    private IntPtr _nvmlLibrary;
    private IntPtr _nvmlDevice;
    private NvmlDeviceGetUtilizationRatesDelegate? _nvmlGetUtil;
    private NvmlShutdownDelegate? _nvmlShutdown;

    // Native per-logical-core CPU tracking (ntdll NtQuerySystemInformation class 8; works on AMD/Intel)
    private SystemProcessorPerformanceInformation[]? _prevCoreInfo;
    private int _prevCoreCount;
    private int _coreQueryCapacity;

    // Foreground focus transition tracker (0% CPU)
    private bool _wasGameForeground;
    private string? _lastForegroundGame;

    // Live shared telemetry fed by persistent TelemetryService (independent of widget visibility)
    private volatile bool _recordingActive;
    private double _obsRenderLagPct;
    private string? _controllerActiveGame;
    /// <summary>The FPS from Windows' own frame events. RTSS is only used when this has nothing.</summary>
    public Func<RtssReading?>? WindowsFps { get; set; }

    private int _samplesLogged;
    private int _dropCount;
    private int _focusStealCount;
    private double? _lastFps;
    private double? _baselineFps;
    private double _sysCpuPct;
    private double _ramUsedPct;
    private DateTime _lastDropLoggedUtc = DateTime.MinValue;
    private DateTime _lastFlushUtc = DateTime.UtcNow;
    private DateTime _lastSummaryWriteUtc = DateTime.MinValue;
    private volatile bool _enabled = true;
    /// <summary>v9.0.2: the game's FPS of a running FPS test, one per second in focus; null when there is none.</summary>
    private List<double>? _testFps;
    private bool _disposed;

    public ZeroFramePerfLogger(string appDataDir, SharedRtssReader rtssReader)
    {
        _rtssReader = rtssReader;
        _logDir = Path.Combine(appDataDir, "logs", "perf");
        _summaryPath = Path.Combine(_logDir, "latest-summary.json");
        _appTestFlagPath = Path.Combine(_logDir, "app-test-active");
        Directory.CreateDirectory(_logDir);
        PruneOldLogs();

        _workerThread = new Thread(RunLoop)
        {
            IsBackground = true,
            Name = "ZeroFramePerfLogger",
            Priority = ThreadPriority.BelowNormal
        };
        _workerThread.Start();
    }

    public string LogDirectory => _logDir;

    public bool Enabled => _enabled;

    public void StartFpsTest()
    {
        lock (_stateLock) _testFps = new List<double>();
    }

    /// <summary>Seconds measured, the usual FPS (median) and the FPS that 99 % of the seconds stay above.</summary>
    public (int Seconds, double Usual, double Low) EndFpsTest()
    {
        double[] fps;
        lock (_stateLock)
        {
            fps = _testFps?.ToArray() ?? [];
            _testFps = null;
        }
        if (fps.Length == 0) return (0, 0, 0);
        Array.Sort(fps);
        return (fps.Length, fps[fps.Length / 2], fps[fps.Length / 100]);
    }

    public void SetEnabled(bool enabled)
    {
        if (_enabled == enabled) return;
        _enabled = enabled;
        if (!enabled)
        {
            FlushBufferSync();
        }
    }

    public (int Samples, int Drops, double SysCpuPct, bool LoggingActive) GetCompactStats()
    {
        lock (_stateLock)
        {
            return (_samplesLogged, _dropCount, _sysCpuPct, _lastFps.HasValue || !string.IsNullOrEmpty(_controllerActiveGame));
        }
    }

    public void UpdateExternalState(bool recordingActive, double renderLagPct, string? activeGame)
    {
        _recordingActive = recordingActive;
        lock (_stateLock)
        {
            _obsRenderLagPct = renderLagPct;
            _controllerActiveGame = activeGame;
        }
    }

    private void RunLoop()
    {
        while (!_cts.IsCancellationRequested)
        {
            if (!_enabled)
            {
                if (_maybeCap.Count > 0)
                {
                    SettleMaybeCap(isCap: false);
                    FlushBufferSync();
                }
                if (_cts.Token.WaitHandle.WaitOne(2500)) break;
                continue;
            }
            try
            {
                TickOnce();
            }
            catch
            {
                // Never crash tray host
            }

            if (_cts.Token.WaitHandle.WaitOne(1000))
            {
                break;
            }
        }
        SettleMaybeCap(isCap: false);
        FlushBufferSync();
    }

    private void TickOnce()
    {
        var nowUtc = DateTime.UtcNow;
        RtssReading? activeReading = WindowsFps?.Invoke() ?? _rtssReader.TryReadActiveGame();
        double sysCpu = SampleSystemCpuPct();
        double? busiestCore = SampleBusiestCorePct();
        double ramPct = SampleRamUsedPct();

        string? activeGame;
        double obsRenderLag;
        lock (_stateLock)
        {
            activeGame = activeReading?.AppName ?? _controllerActiveGame;
            obsRenderLag = _obsRenderLagPct;
            _sysCpuPct = sysCpu;
            _ramUsedPct = ramPct;
        }

        bool gameRunning = activeReading != null || !string.IsNullOrEmpty(activeGame);
        if (!gameRunning)
        {
            bool justExited = _wasGameRunning;
            _wasGameRunning = false;
            _wasGameForeground = false;
            _lastForegroundGame = null;
            _cpuPrev.Clear();
            _appsPrevGame = null;
            _latestCulprits = new();
            SettleMaybeCap(isCap: false);
            lock (_stateLock)
            {
                _lastFps = null;
                _fpsWindow.Clear();
                _preDropRing.Clear();
            }
            if (justExited)
            {
                FlushBufferSync();
                _lastFlushUtc = nowUtc;
                WriteSummaryFile(false, null);
                _lastSummaryWriteUtc = nowUtc;
            }
            else if ((nowUtc - _lastSummaryWriteUtc).TotalSeconds >= 15.0)
            {
                WriteSummaryFile(false, null);
                _lastSummaryWriteUtc = nowUtc;
            }
            return;
        }
        _wasGameRunning = true;
        _tickCounter++;

        if (_tickCounter % 10 == 1) UpdateProcessCpu(activeGame);

        // Ultra-fast foreground window check (<0.01 ms) to detect exact Alt-Tab / Focus Steals!
        var (fgProc, fgTitle) = GetForegroundProcessInfo();
        string gameStem = Path.GetFileNameWithoutExtension(activeGame ?? "");
        bool isGameFg = !string.IsNullOrEmpty(gameStem) &&
                        string.Equals(fgProc, gameStem, StringComparison.OrdinalIgnoreCase);

        if (_wasGameForeground && !isGameFg && !string.IsNullOrEmpty(fgProc))
        {
            var stealEv = new FocusStealEvent(
                nowUtc.ToString("O"),
                _lastForegroundGame ?? activeGame ?? "game",
                fgProc,
                fgTitle
            );
            lock (_stateLock)
            {
                _focusStealCount++;
                _recentFocusSteals.Insert(0, stealEv);
                if (_recentFocusSteals.Count > 20) _recentFocusSteals.RemoveAt(_recentFocusSteals.Count - 1);
                _writeBuffer.Add(JsonSerializer.Serialize(new
                {
                    t = stealEv.Timestamp,
                    kind = "focus_steal",
                    from = stealEv.FromGame,
                    by = stealEv.StolenByProcess,
                    title = stealEv.WindowTitle
                }));
            }
            WriteSummaryFile(true, activeGame);
            _lastSummaryWriteUtc = nowUtc;
        }
        _wasGameForeground = isGameFg;
        if (isGameFg) _lastForegroundGame = activeGame;

        if (!isGameFg) _appsPrevGame = null; // A row covers only time with the game in front.
        else if (_tickCounter % 5 == 1) LogApps(activeGame!, gameStem, nowUtc);

        double currentFps = activeReading?.Fps ?? 0;
        double currentFt = activeReading?.FrameTimeMs ?? 0;
        double? gpuUtil = SampleGpuUtilPct();

        double baseline = 0;
        bool isDrop = false;
        bool maybeCap = false;
        double dropPct = 0;

        lock (_stateLock)
        {
            _lastFps = activeReading != null ? Math.Round(currentFps, 1) : null;
            _samplesLogged++;
            if (isGameFg && activeReading != null) _testFps?.Add(currentFps);

            // Only update rolling gameplay baseline and flag FPS drops when the game actually has focus
            // (so intentional Alt-Tab 60fps background cap never pollutes the drop autopsy!)
            if (isGameFg && activeReading != null)
            {
                if (_fpsWindow.Count >= 8)
                {
                    var sorted = _fpsWindow.OrderBy(v => v).ToArray();
                    baseline = sorted[sorted.Length / 2];
                    _baselineFps = Math.Round(baseline, 1);

                    if (baseline >= 70.0)
                    {
                        dropPct = ((baseline - currentFps) / baseline) * 100.0;
                        if (dropPct >= 25.0 || (currentFt >= 22.0 && baseline >= 100.0))
                        {
                            isDrop = true;
                        }
                    }
                }
                else
                {
                    baseline = currentFps;
                    _baselineFps = Math.Round(baseline, 1);
                }

                maybeCap = isDrop && currentFps is >= 57.0 and <= 63.0 && gpuUtil < 50.0;
                // A menu must not become the usual FPS, or the match after it looks fine at any speed.
                if (!maybeCap)
                {
                    _fpsWindow.Enqueue(currentFps);
                    if (_fpsWindow.Count > 25) _fpsWindow.Dequeue();
                }
            }
        }

        string tsIso = nowUtc.ToString("O");
        bool recOn = _recordingActive;
        List<PerfCulpritInfo>? dropCulprits = null;
        List<PerfRingTick>? preDropSnapshot = null;
        double? gameCpu = null;
        PerfDropEvent? dropEvent = null;

        // Only run culprit capture on an actual in-focus FPS drop (max once every 12s!)
        if (isDrop && !_atCap && (nowUtc - _lastDropLoggedUtc).TotalSeconds >= 12.0)
        {
            _lastDropBeforeCapUtc = _lastDropLoggedUtc;
            _lastDropLoggedUtc = nowUtc;
            // Capture pre-drop ring buffer (last ~5s leading into the drop)
            lock (_stateLock)
            {
                preDropSnapshot = new List<PerfRingTick>(_preDropRing);
            }
            UpdateProcessCpu(activeGame);
            dropCulprits = _latestCulprits;
            gameCpu = _latestGameCpuPct;

            dropEvent = new PerfDropEvent(
                tsIso,
                activeGame ?? "Overwatch.exe",
                Math.Round(baseline, 1),
                Math.Round(currentFps, 1),
                Math.Round(dropPct, 1),
                Math.Round(currentFt, 2),
                recOn,
                Math.Round(obsRenderLag, 4),
                Math.Round(sysCpu, 1),
                Math.Round(ramPct, 1),
                dropCulprits
            );
        }
        else if ((nowUtc - _lastSummaryWriteUtc).TotalSeconds >= 30.0)
        {
            // Deferred summary cadence (30s) during active gameplay to minimize file churn
            WriteSummaryFile(true, activeGame);
            _lastSummaryWriteUtc = nowUtc;
        }

        lock (_stateLock)
        {
            _preDropRing.Enqueue(new PerfRingTick(
                tsIso,
                activeReading != null ? Math.Round(currentFps, 1) : null,
                activeReading != null ? Math.Round(currentFt, 2) : null,
                Math.Round(sysCpu, 1),
                isGameFg));
            while (_preDropRing.Count > 6) _preDropRing.Dequeue();
        }

        bool fpsTest = _testFps != null;
        string Row(bool drop) => JsonSerializer.Serialize(new
        {
            t = tsIso,
            game = activeGame ?? "game",
            fg = isGameFg,
            fps = activeReading != null ? Math.Round(currentFps, 1) : (double?)null,
            ftMs = activeReading != null ? Math.Round(currentFt, 2) : (double?)null,
            src = activeReading?.Source ?? "none",
            rec = recOn,
            test = fpsTest,
            lagPct = Math.Round(obsRenderLag, 4),
            cpu = Math.Round(sysCpu, 1),
            core = busiestCore,
            gpu = gpuUtil,
            ram = Math.Round(ramPct, 1),
            drop,
            cap = isDrop && !drop,
            top = dropCulprits,
            gameCpu,
            pre = preDropSnapshot
        });

        bool dropCounted;
        if (maybeCap)
        {
            _maybeCap.Add((Row, dropEvent));
            _atCap |= _maybeCap.Count >= CapSeconds;
            if (_atCap) SettleMaybeCap(isCap: true);
            dropCounted = false;
        }
        else
        {
            _atCap = false;
            dropCounted = SettleMaybeCap(isCap: false);
            dropCounted |= WriteRow(Row, dropEvent, isDrop);
        }

        if (dropCounted)
        {
            WriteSummaryFile(true, activeGame);
            _lastSummaryWriteUtc = nowUtc;
        }
        double sinceFlush = (nowUtc - _lastFlushUtc).TotalSeconds;
        // The controller puts this file here during a guided app test, so its steps can follow the game. A forgotten one counts no more after a day (a missing one is from 1601).
        if (sinceFlush >= 30.0 || dropCounted || (sinceFlush >= 5.0 && nowUtc - File.GetLastWriteTimeUtc(_appTestFlagPath) < TimeSpan.FromDays(1)))
        {
            FlushBufferSync();
            _lastFlushUtc = nowUtc;
        }
    }

    /// <summary>True when the row is the start of a drop.</summary>
    private bool WriteRow(Func<bool, string> row, PerfDropEvent? dropEvent, bool isDrop)
    {
        string line = row(isDrop);
        lock (_stateLock)
        {
            _writeBuffer.Add(line);
            if (!isDrop || dropEvent == null) return false;
            _dropCount++;
            _recentDrops.Insert(0, dropEvent);
            if (_recentDrops.Count > 25) _recentDrops.RemoveAt(_recentDrops.Count - 1);
            return true;
        }
    }

    private bool SettleMaybeCap(bool isCap)
    {
        bool dropCounted = false;
        foreach (var (row, dropEvent) in _maybeCap)
        {
            dropCounted |= WriteRow(row, dropEvent, !isCap);
            // The cap was no drop, so it must not use up the 12 seconds: a real one may follow at once.
            if (isCap && dropEvent != null) _lastDropLoggedUtc = _lastDropBeforeCapUtc;
        }
        _maybeCap.Clear();
        return dropCounted;
    }

    private bool ReadProcesses()
    {
        if (_processesTick == _tickCounter) return true;
        if (!_processes.Read()) return false;
        _processesTick = _tickCounter;
        return true;
    }

    /// <summary>
    /// Writes the CPU use per app since the last call. Writes nothing when the time is not one usual round (game just
    /// came to the front, log was off, PC slept); this call then only starts the next round.
    /// </summary>
    private void LogApps(string activeGame, string gameStem, DateTime nowUtc)
    {
        if (!ReadProcesses()) return;
        double seconds = (_processes.TakenAtMs - _appsPrevTickMs) / 1000.0;
        if (_appsPrevGame == gameStem && seconds is >= MinAppsSeconds and <= MaxAppsSeconds)
        {
            var (gameCpu, apps) = AppGroups.Group(_processes.Items, _appsPrev, gameStem, seconds * 1000.0, _cpuCount);
            string line = JsonSerializer.Serialize(new
            {
                t = nowUtc.ToString("O"),
                kind = "apps",
                game = activeGame,
                fg = true,
                sec = Math.Round(seconds, 1),
                gameCpu,
                apps
            });
            lock (_stateLock) _writeBuffer.Add(line);
        }

        _appsPrev.Clear();
        foreach (var process in _processes.Items) _appsPrev[(process.Pid, process.Started)] = process.CpuTicks;
        _appsPrevTickMs = _processes.TakenAtMs;
        _appsPrevGame = gameStem;
    }

    /// <summary>
    /// CPU share of every program since the last call. Keeps the six busiest of any name plus the tracked ones; the
    /// game itself is kept apart.
    /// </summary>
    private void UpdateProcessCpu(string? activeGameExe)
    {
        if (_cpuPrev.Count > 0 && Environment.TickCount64 - _cpuPrevTickMs < 1000) return;
        if (!ReadProcesses()) return;

        string gameStem = Path.GetFileNameWithoutExtension(activeGameExe ?? "");
        double elapsedMs = Math.Max(1.0, _processes.TakenAtMs - _cpuPrevTickMs);
        var now = new Dictionary<(int, long), long>(_processes.Items.Count);
        var busy = new List<PerfCulpritInfo>();
        double? gameCpu = null;

        foreach (var process in _processes.Items)
        {
            now[(process.Pid, process.Started)] = process.CpuTicks;
            if (!_cpuPrev.TryGetValue((process.Pid, process.Started), out long before)) continue;
            double pct = Math.Clamp((process.CpuTicks - before) / (double)TimeSpan.TicksPerMillisecond / (elapsedMs * _cpuCount) * 100.0, 0, 100);
            if (pct < 0.4) continue;
            if (gameStem.Length > 0 && string.Equals(process.Name, gameStem, StringComparison.OrdinalIgnoreCase))
            {
                gameCpu = Math.Round((gameCpu ?? 0) + pct, 1);
            }
            else
            {
                double ramMb = process.RamBytes / (1024.0 * 1024.0);
                busy.Add(new PerfCulpritInfo(process.Name, process.Pid, Math.Round(pct, 1), Math.Round(ramMb, 0)));
            }
        }

        _cpuPrev = now;
        _cpuPrevTickMs = _processes.TakenAtMs;
        _latestGameCpuPct = gameCpu;
        _latestCulprits = busy
            .OrderByDescending(c => c.CpuPct)
            .Where((c, i) => i < 6 || TrackedSuspectNames.Contains(c.Name))
            .Take(12)
            .ToList();
    }

    private sealed record SeenWindow(IntPtr Window, int Pid, string Name);

    private static volatile SeenWindow? _lastForeground;

    /// <summary>
    /// Name of the program that owns this window. Windows is asked once per window, so a game in front is not opened
    /// again every second. Throws when the program has closed.
    /// </summary>
    internal static string GetProcessName(IntPtr window, int pid)
    {
        if (_lastForeground is { } seen && seen.Window == window && seen.Pid == pid) return seen.Name;
        using var proc = Process.GetProcessById(pid);
        string name = proc.ProcessName;
        _lastForeground = new SeenWindow(window, pid, name);
        return name;
    }

    /// <summary>Name of the program in front, e.g. "Overwatch". Empty when unknown.</summary>
    internal static string GetForegroundProcessName()
    {
        try
        {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return "";
            GetWindowThreadProcessId(hwnd, out uint pid);
            return pid == 0 ? "" : GetProcessName(hwnd, (int)pid);
        }
        catch
        {
            return "";
        }
    }

    /// <summary>
    /// The window in front covers its whole screen and is not just maximised (with a hidden taskbar that covers it too).
    /// </summary>
    internal static bool IsForegroundFullScreen()
    {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero || !GetWindowRect(hwnd, out RECT r)) return false;
        var info = new MONITORINFO { cbSize = (uint)Marshal.SizeOf<MONITORINFO>() };
        if (!GetMonitorInfo(MonitorFromWindow(hwnd, 2 /* MONITOR_DEFAULTTONEAREST */), ref info)) return false;
        RECT m = info.rcMonitor;
        if (r.Left > m.Left || r.Top > m.Top || r.Right < m.Right || r.Bottom < m.Bottom) return false;
        const int GwlStyle = -16;
        const int WsCaption = 0x00C00000;
        return !(IsZoomed(hwnd) && (GetWindowLong(hwnd, GwlStyle) & WsCaption) == WsCaption);
    }

    private static (string ProcessName, string WindowTitle) GetForegroundProcessInfo()
    {
        try
        {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return ("", "");
            GetWindowThreadProcessId(hwnd, out uint pid);
            if (pid == 0) return ("", "");

            var sb = new StringBuilder(160);
            GetWindowText(hwnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();

            return (GetProcessName(hwnd, (int)pid), title);
        }
        catch
        {
            return ("", "");
        }
    }

    private string GetTodayLogPath() =>
        Path.Combine(_logDir, $"perf-{DateTime.Now:yyyy-MM-dd}.jsonl");

    private void FlushBufferSync()
    {
        List<string> lines;
        lock (_stateLock)
        {
            if (_writeBuffer.Count == 0) return;
            lines = new List<string>(_writeBuffer);
            _writeBuffer.Clear();
        }
        try
        {
            Directory.CreateDirectory(_logDir);
            File.AppendAllLines(GetTodayLogPath(), lines, Encoding.UTF8);
        }
        catch { }
    }

    private void WriteSummaryFile(bool active, string? activeGame)
    {
        PerfLogSummary summary;
        lock (_stateLock)
        {
            summary = new PerfLogSummary(
                active,
                _logDir,
                File.Exists(GetTodayLogPath()) ? GetTodayLogPath() : null,
                _samplesLogged,
                _dropCount,
                _focusStealCount,
                _lastFps,
                _baselineFps,
                Math.Round(_sysCpuPct, 1),
                Math.Round(_ramUsedPct, 1),
                activeGame,
                _recordingActive,
                DateTime.UtcNow.ToString("O"),
                new List<PerfDropEvent>(_recentDrops),
                new List<FocusStealEvent>(_recentFocusSteals)
            );
        }
        try
        {
            Directory.CreateDirectory(_logDir);
            string tmp = _summaryPath + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(summary, new JsonSerializerOptions { WriteIndented = true }));
            File.Move(tmp, _summaryPath, overwrite: true);
        }
        catch { }
    }

    private void PruneOldLogs()
    {
        try
        {
            var cutoff = DateTime.UtcNow.AddDays(-14);
            foreach (var f in Directory.GetFiles(_logDir, "perf-*.jsonl"))
            {
                if (File.GetLastWriteTimeUtc(f) < cutoff) File.Delete(f);
            }
        }
        catch { }
    }

    private double SampleSystemCpuPct()
    {
        if (!GetSystemTimes(out var idleFt, out var kernelFt, out var userFt)) return 0;
        ulong idle = FileTimeToUInt64(idleFt);
        ulong kernel = FileTimeToUInt64(kernelFt);
        ulong user = FileTimeToUInt64(userFt);

        if (!_hasPrevSysTimes)
        {
            _prevIdle = idle;
            _prevKernel = kernel;
            _prevUser = user;
            _hasPrevSysTimes = true;
            return 0;
        }

        ulong dIdle = idle - _prevIdle;
        ulong dKernel = kernel - _prevKernel;
        ulong dUser = user - _prevUser;
        _prevIdle = idle;
        _prevKernel = kernel;
        _prevUser = user;

        ulong total = dKernel + dUser;
        if (total == 0) return 0;
        return Math.Clamp((double)(total - dIdle) / total * 100.0, 0, 100);
    }

    private double? SampleGpuUtilPct()
    {
        lock (_nvmlLock)
        {
            if (_disposed) return null;
            try
            {
                EnsureNvmlInitializedLocked();
                if (!_nvmlInitialized || _nvmlGetUtil == null || _nvmlDevice == IntPtr.Zero) return null;
                int rc = _nvmlGetUtil(_nvmlDevice, out var util);
                if (rc != 0 || util.Gpu > 100) return null;
                return Math.Round((double)util.Gpu, 1);
            }
            catch
            {
                return null;
            }
        }
    }

    private void EnsureNvmlInitializedLocked()
    {
        if (_nvmlInitAttempted) return;
        _nvmlInitAttempted = true;

        IntPtr lib = IntPtr.Zero;
        bool initialized = false;
        NvmlShutdownDelegate? shutdownFn = null;
        try
        {
            if (!NativeLibrary.TryLoad("nvml.dll", out lib))
            {
                string nvsmiPath = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    "NVIDIA Corporation",
                    "NVSMI",
                    "nvml.dll");
                if (!NativeLibrary.TryLoad(nvsmiPath, out lib))
                {
                    lib = IntPtr.Zero;
                    return;
                }
            }

            if (!NativeLibrary.TryGetExport(lib, "nvmlInit_v2", out IntPtr initPtr) ||
                !NativeLibrary.TryGetExport(lib, "nvmlDeviceGetHandleByIndex_v2", out IntPtr handlePtr) ||
                !NativeLibrary.TryGetExport(lib, "nvmlDeviceGetUtilizationRates", out IntPtr utilPtr) ||
                !NativeLibrary.TryGetExport(lib, "nvmlShutdown", out IntPtr shutdownPtr))
            {
                NativeLibrary.Free(lib);
                lib = IntPtr.Zero;
                return;
            }

            var initFn = Marshal.GetDelegateForFunctionPointer<NvmlInitDelegate>(initPtr);
            var getHandleFn = Marshal.GetDelegateForFunctionPointer<NvmlDeviceGetHandleByIndexDelegate>(handlePtr);
            var getUtilFn = Marshal.GetDelegateForFunctionPointer<NvmlDeviceGetUtilizationRatesDelegate>(utilPtr);
            shutdownFn = Marshal.GetDelegateForFunctionPointer<NvmlShutdownDelegate>(shutdownPtr);

            if (initFn() != 0)
            {
                NativeLibrary.Free(lib);
                lib = IntPtr.Zero;
                return;
            }
            initialized = true;

            if (getHandleFn(0, out IntPtr device) != 0 || device == IntPtr.Zero)
            {
                try { shutdownFn(); } catch { }
                NativeLibrary.Free(lib);
                lib = IntPtr.Zero;
                return;
            }

            _nvmlLibrary = lib;
            _nvmlDevice = device;
            _nvmlGetUtil = getUtilFn;
            _nvmlShutdown = shutdownFn;
            _nvmlInitialized = true;
        }
        catch
        {
            if (initialized && shutdownFn != null)
            {
                try { shutdownFn(); } catch { }
            }
            if (lib != IntPtr.Zero)
            {
                try { NativeLibrary.Free(lib); } catch { }
            }
            _nvmlInitialized = false;
            _nvmlLibrary = IntPtr.Zero;
            _nvmlDevice = IntPtr.Zero;
            _nvmlGetUtil = null;
            _nvmlShutdown = null;
        }
    }

    private void ShutdownNvml()
    {
        lock (_nvmlLock)
        {
            _nvmlInitAttempted = true;
            if (_nvmlInitialized && _nvmlShutdown != null)
            {
                try { _nvmlShutdown(); } catch { }
            }
            if (_nvmlLibrary != IntPtr.Zero)
            {
                try { NativeLibrary.Free(_nvmlLibrary); } catch { }
            }
            _nvmlInitialized = false;
            _nvmlLibrary = IntPtr.Zero;
            _nvmlDevice = IntPtr.Zero;
            _nvmlGetUtil = null;
            _nvmlShutdown = null;
        }
    }

    private double? SampleBusiestCorePct()
    {
        try
        {
            int structSize = Marshal.SizeOf<SystemProcessorPerformanceInformation>();
            if (_coreQueryCapacity < _cpuCount) _coreQueryCapacity = _cpuCount;

            var current = new SystemProcessorPerformanceInformation[_coreQueryCapacity];
            int status = NtQuerySystemInformation(
                SystemProcessorPerformanceInformationClass,
                current,
                current.Length * structSize,
                out int returnLength);

            if (status == StatusInfoLengthMismatch && returnLength > 0)
            {
                int needed = Math.Max(current.Length * 2, (returnLength + structSize - 1) / structSize);
                _coreQueryCapacity = needed;
                current = new SystemProcessorPerformanceInformation[_coreQueryCapacity];
                status = NtQuerySystemInformation(
                    SystemProcessorPerformanceInformationClass,
                    current,
                    current.Length * structSize,
                    out returnLength);
            }

            if (status != 0 || returnLength < structSize) return null;
            int count = Math.Min(current.Length, returnLength / structSize);
            if (count <= 0) return null;

            if (_prevCoreInfo == null || _prevCoreCount != count)
            {
                _prevCoreInfo = current;
                _prevCoreCount = count;
                return null;
            }

            double maxBusy = -1.0;
            for (int i = 0; i < count; i++)
            {
                long dIdleL = current[i].IdleTime - _prevCoreInfo[i].IdleTime;
                long dKernelL = current[i].KernelTime - _prevCoreInfo[i].KernelTime;
                long dUserL = current[i].UserTime - _prevCoreInfo[i].UserTime;
                if (dIdleL < 0 || dKernelL < 0 || dUserL < 0) continue;

                ulong dIdle = (ulong)dIdleL;
                ulong total = (ulong)dKernelL + (ulong)dUserL;
                if (total == 0) continue;

                double busy = total >= dIdle ? (double)(total - dIdle) : 0.0;
                double pct = Math.Clamp(busy / total * 100.0, 0.0, 100.0);
                if (pct > maxBusy) maxBusy = pct;
            }

            _prevCoreInfo = current;
            _prevCoreCount = count;
            return maxBusy < 0.0 ? null : Math.Round(maxBusy, 1);
        }
        catch
        {
            return null;
        }
    }

    private static double SampleRamUsedPct()
    {
        var mem = new MEMORYSTATUSEX { dwLength = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
        return GlobalMemoryStatusEx(ref mem) ? mem.dwMemoryLoad : 0;
    }

    private static ulong FileTimeToUInt64(FILETIME ft) =>
        ((ulong)ft.dwHighDateTime << 32) | ft.dwLowDateTime;

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    private const int SystemProcessorPerformanceInformationClass = 8;
    private const int StatusInfoLengthMismatch = unchecked((int)0xC0000004);

    [StructLayout(LayoutKind.Sequential)]
    private struct NvmlUtilization
    {
        public uint Gpu;
        public uint Memory;
    }

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlInitDelegate();

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlShutdownDelegate();

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetHandleByIndexDelegate(uint index, out IntPtr device);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int NvmlDeviceGetUtilizationRatesDelegate(IntPtr device, out NvmlUtilization utilization);

    [StructLayout(LayoutKind.Sequential)]
    private struct SystemProcessorPerformanceInformation
    {
        public long IdleTime;
        public long KernelTime;
        public long UserTime;
        public long DpcTime;
        public long InterruptTime;
        public uint InterruptCount;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(
        int systemInformationClass,
        [Out] SystemProcessorPerformanceInformation[] systemInformation,
        int systemInformationLength,
        out int returnLength);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);

    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")]
    private static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out FILETIME idleTime, out FILETIME kernelTime, out FILETIME userTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _cts.Cancel();
        try { _workerThread.Join(1200); } catch { }
        FlushBufferSync();
        ShutdownNvml();
        _cts.Dispose();
    }
}
