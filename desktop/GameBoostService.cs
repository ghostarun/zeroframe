using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace ZeroFrameDesktop;

internal sealed class BoostedProcessEntry
{
    public int Pid { get; set; }
    public string Name { get; set; } = "";
    public long StartTimeUtcTicks { get; set; }
    public int OriginalPriorityClass { get; set; }
    public bool EcoQosApplied { get; set; }
}

internal sealed class GameBoostJournal
{
    public string ActiveSinceUtc { get; set; } = "";
    public string? TriggerGame { get; set; }
    public bool WallpaperPaused { get; set; }
    public string? WallpaperExePath { get; set; }
    public List<BoostedProcessEntry> Processes { get; set; } = new();
}

/// <summary>
/// Safe, reversible, zero-admin Max-FPS Game Boost engine with crash-recovery journal.
/// - Triggered automatically when a game starts and fully restored when it exits (or on next startup after a crash).
/// - Lowers non-essential background launchers/browsers/dev-tools to BelowNormal (plus EcoQoS on launchers/browsers)
///   and pauses Wallpaper Engine while gaming.
/// - STRICTLY NEVER touches audiodg, SteelSeries Sonar, OBS, Discord, RTSS, Afterburner, or game processes.
/// </summary>
internal sealed class GameBoostService : IDisposable
{
    private const int ProcessPowerThrottlingInfoClass = 4;
    private const uint ProcessPowerThrottlingCurrentVersion = 1;
    private const uint ProcessPowerThrottlingExecutionSpeed = 0x1;

    // Non-essential background apps safe to lower to BelowNormal while gaming
    private static readonly HashSet<string> BelowNormalTargets = new(StringComparer.OrdinalIgnoreCase)
    {
        "Battle.net",
        "Agent",
        "RiotClientServices",
        "RiotClientUx",
        "RiotClientUxRender",
        "opera",
        "DesktopPossible",
        "DesktopOK",
        "agy",
        "codex-switcher",
        "t3",
        "Code",
        "msedgewebview2"
    };

    // Launchers & browsers ONLY for Windows EcoQoS efficiency throttling
    private static readonly HashSet<string> EcoQosTargets = new(StringComparer.OrdinalIgnoreCase)
    {
        "Battle.net",
        "Agent",
        "RiotClientServices",
        "RiotClientUx",
        "RiotClientUxRender",
        "opera"
    };

    // Hard denylist: NEVER touch audio, capture, voice, FPS readers, anti-cheat (Vanguard), or games
    private static readonly HashSet<string> ProtectedProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "audiodg",
        "SteelSeriesSonar",
        "SteelSeriesGG",
        "SteelSeriesGGClient",
        "obs64",
        "Overwatch",
        "VALORANT-Win64-Shipping",
        "Discovery",
        "Discovery-e",
        "Discovery-d",
        "Discovery-Win64-Shipping",
        "EasyAntiCheat_EOS",
        "Marvel-Win64-Shipping",
        "Discord",
        "RTSS",
        "RTSSHooksLoader64",
        "MSIAfterburner",
        "vgtray",
        "vgc"
    };

    private static readonly HashSet<string> RiotLauncherProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "RiotClientServices",
        "RiotClientUx",
        "RiotClientUxRender"
    };

    private readonly string _journalPath;
    private readonly object _lock = new();
    private bool _enabled = false;
    private bool _boostActive;
    private GameBoostJournal? _activeJournal;
    private bool _disposed;

    public GameBoostService(string appDataDir, bool enabled = false)
    {
        _journalPath = Path.Combine(appDataDir, "boost-journal.json");
        _enabled = enabled;
        RecoverFromCrashIfNeeded();
    }

    public bool Enabled => _enabled;
    public bool BoostActive => _boostActive;

    public void SetEnabled(bool enabled)
    {
        lock (_lock)
        {
            _enabled = enabled;
            if (!_enabled && _boostActive)
            {
                RestoreLocked();
            }
        }
    }

    public void OnGameStateChanged(bool gameRunning, string? activeProcess, int? controllerPid)
    {
        lock (_lock)
        {
            if (_disposed || !_enabled) return;

            if (gameRunning && !_boostActive)
            {
                ApplyBoostLocked(activeProcess, controllerPid);
            }
            else if (!gameRunning && _boostActive)
            {
                RestoreLocked();
            }
        }
    }

    /// <summary>
    /// Read-only inspection of OW2 Settings_v0.ini for high-impact FPS/capture conflicts.
    /// Never modifies the INI file.
    /// </summary>
    public static List<string> CheckOw2SettingsWarnings()
    {
        var warnings = new List<string>();
        try
        {
            string? oneDrive = Environment.GetEnvironmentVariable("OneDrive");
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string[] candidates =
            {
                !string.IsNullOrEmpty(oneDrive) ? Path.Combine(oneDrive, "Documents", "Overwatch", "Settings", "Settings_v0.ini") : "",
                Path.Combine(userProfile, "OneDrive", "Documents", "Overwatch", "Settings", "Settings_v0.ini"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "Overwatch", "Settings", "Settings_v0.ini")
            };
            string? iniPath = candidates.FirstOrDefault(p => !string.IsNullOrEmpty(p) && File.Exists(p));
            if (string.IsNullOrEmpty(iniPath)) return warnings;

            string text = File.ReadAllText(iniPath);
            bool hdrOn = text.Contains("HDR = \"1\"", StringComparison.OrdinalIgnoreCase);
            bool reduceBufOn = text.Contains("CpuForceSyncEnabled = \"1\"", StringComparison.OrdinalIgnoreCase);
            bool reflexBoost = text.Contains("ReflexMode = \"2\"", StringComparison.OrdinalIgnoreCase) ||
                               text.Contains("ReflexMode = \"1\"", StringComparison.OrdinalIgnoreCase);

            if (hdrOn)
            {
                warnings.Add("OW2 HDR=1 detected while OBS records SDR 709 (forces per-frame HDR->SDR tone-mapping & 10-bit backbuffer).");
            }
            if (reduceBufOn && reflexBoost)
            {
                warnings.Add("OW2 CpuForceSyncEnabled=1 (Reduce Buffering) is active alongside NVIDIA Reflex — disable Reduce Buffering to prevent CPU/GPU pipeline serialization.");
            }
        }
        catch
        {
            // Non-fatal read-only check
        }
        return warnings;
    }

    private void RecoverFromCrashIfNeeded()
    {
        lock (_lock)
        {
            try
            {
                if (!File.Exists(_journalPath)) return;
                var loaded = JsonSerializer.Deserialize<GameBoostJournal>(File.ReadAllText(_journalPath));
                if (loaded != null)
                {
                    _activeJournal = loaded;
                    RestoreLocked();
                }
                else
                {
                    DeleteJournalQuietly();
                }
            }
            catch
            {
                DeleteJournalQuietly();
            }
        }
    }

    private void ApplyBoostLocked(string? triggerGame, int? controllerPid)
    {
        var journal = new GameBoostJournal
        {
            ActiveSinceUtc = DateTime.UtcNow.ToString("O"),
            TriggerGame = triggerGame
        };

        var seenPids = new HashSet<int>();

        // 1. Lower ZeroFrame's own Node controller process to BelowNormal while gaming
        if (controllerPid.HasValue && controllerPid.Value > 4)
        {
            TryLowerProcess(controllerPid.Value, "node", applyEcoQos: false, journal, seenPids);
        }

        // 2. Lower non-essential launchers/browsers/dev apps (strictly skipping ProtectedProcesses;
        //    never throttle Riot Client IPC while Valorant is the active game!)
        bool isValorantActive = !string.IsNullOrEmpty(triggerGame) &&
                                triggerGame.Contains("valorant", StringComparison.OrdinalIgnoreCase);
        foreach (string targetName in BelowNormalTargets)
        {
            if (ProtectedProcesses.Contains(targetName)) continue;
            if (isValorantActive && RiotLauncherProcesses.Contains(targetName)) continue;
            Process[] procs;
            try
            {
                procs = Process.GetProcessesByName(targetName);
            }
            catch
            {
                continue;
            }

            foreach (var p in procs)
            {
                try
                {
                    if (p.Id <= 4 || ProtectedProcesses.Contains(p.ProcessName)) continue;
                    bool wantEco = EcoQosTargets.Contains(p.ProcessName);
                    TryLowerProcess(p, wantEco, journal, seenPids);
                }
                catch { }
                finally { p.Dispose(); }
            }
        }

        // 3. Pause Wallpaper Engine cleanly if running
        try
        {
            var wpProcs = Process.GetProcessesByName("wallpaper64");
            string? wpPath = null;
            foreach (var wp in wpProcs)
            {
                try
                {
                    wpPath ??= wp.MainModule?.FileName;
                }
                catch { }
                finally { wp.Dispose(); }
            }
            if (!string.IsNullOrEmpty(wpPath) && File.Exists(wpPath))
            {
                journal.WallpaperExePath = wpPath;
                journal.WallpaperPaused = true;
                PersistJournalLocked(journal);
                RunDetachedControl(wpPath, "-control pause");
            }
        }
        catch { }

        PersistJournalLocked(journal);
        _activeJournal = journal;
        _boostActive = true;
    }

    private void TryLowerProcess(int pid, string fallbackName, bool applyEcoQos, GameBoostJournal journal, HashSet<int> seenPids)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            if (ProtectedProcesses.Contains(p.ProcessName)) return;
            TryLowerProcess(p, applyEcoQos, journal, seenPids, fallbackName);
        }
        catch { }
    }

    private void TryLowerProcess(Process p, bool applyEcoQos, GameBoostJournal journal, HashSet<int> seenPids, string? fallbackName = null)
    {
        if (!seenPids.Add(p.Id)) return;
        try
        {
            var origPriority = p.PriorityClass;
            long startTicks = p.StartTime.ToUniversalTime().Ticks;
            bool ecoApplied = false;

            bool needPriorityChange = origPriority != ProcessPriorityClass.BelowNormal &&
                                      origPriority != ProcessPriorityClass.Idle;

            if (!needPriorityChange && !applyEcoQos) return;

            var entry = new BoostedProcessEntry
            {
                Pid = p.Id,
                Name = fallbackName ?? p.ProcessName,
                StartTimeUtcTicks = startTicks,
                OriginalPriorityClass = (int)origPriority,
                EcoQosApplied = false
            };

            if (needPriorityChange)
            {
                p.PriorityClass = ProcessPriorityClass.BelowNormal;
            }
            if (applyEcoQos)
            {
                ecoApplied = TrySetEcoQos(p.Handle, enable: true);
                entry.EcoQosApplied = ecoApplied;
            }

            if (needPriorityChange || ecoApplied)
            {
                journal.Processes.Add(entry);
            }
        }
        catch
        {
            // Access denied or exited process — skip safely
        }
    }

    private void RestoreLocked()
    {
        var journal = _activeJournal;
        _activeJournal = null;
        _boostActive = false;

        if (journal != null)
        {
            foreach (var entry in journal.Processes)
            {
                try
                {
                    using var p = Process.GetProcessById(entry.Pid);
                    // Verify start time matches so a recycled PID is NEVER touched
                    if (Math.Abs(p.StartTime.ToUniversalTime().Ticks - entry.StartTimeUtcTicks) > TimeSpan.FromSeconds(2).Ticks)
                    {
                        continue;
                    }
                    if (entry.EcoQosApplied)
                    {
                        TrySetEcoQos(p.Handle, enable: false);
                    }
                    var orig = (ProcessPriorityClass)entry.OriginalPriorityClass;
                    if (p.PriorityClass != orig)
                    {
                        p.PriorityClass = orig;
                    }
                }
                catch
                {
                    // Process already exited — nothing to restore
                }
            }

            if (journal.WallpaperPaused && !string.IsNullOrEmpty(journal.WallpaperExePath) && File.Exists(journal.WallpaperExePath))
            {
                RunDetachedControl(journal.WallpaperExePath, "-control play");
            }
        }

        DeleteJournalQuietly();
    }

    private void PersistJournalLocked(GameBoostJournal journal)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_journalPath)!);
            string tmp = _journalPath + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(journal, new JsonSerializerOptions { WriteIndented = true }));
            File.Move(tmp, _journalPath, overwrite: true);
        }
        catch { }
    }

    private void DeleteJournalQuietly()
    {
        try
        {
            if (File.Exists(_journalPath)) File.Delete(_journalPath);
        }
        catch { }
    }

    private static void RunDetachedControl(string exePath, string arguments)
    {
        try
        {
            using var proc = Process.Start(new ProcessStartInfo
            {
                FileName = exePath,
                Arguments = arguments,
                UseShellExecute = false,
                CreateNoWindow = true
            });
        }
        catch { }
    }

    private static bool TrySetEcoQos(IntPtr processHandle, bool enable)
    {
        try
        {
            var state = new PROCESS_POWER_THROTTLING_STATE
            {
                Version = ProcessPowerThrottlingCurrentVersion,
                ControlMask = ProcessPowerThrottlingExecutionSpeed,
                StateMask = enable ? ProcessPowerThrottlingExecutionSpeed : 0u
            };
            int size = Marshal.SizeOf<PROCESS_POWER_THROTTLING_STATE>();
            IntPtr ptr = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(state, ptr, false);
                return SetProcessInformation(processHandle, ProcessPowerThrottlingInfoClass, ptr, (uint)size);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }
        catch
        {
            return false;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_POWER_THROTTLING_STATE
    {
        public uint Version;
        public uint ControlMask;
        public uint StateMask;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetProcessInformation(
        IntPtr hProcess,
        int processInformationClass,
        IntPtr processInformation,
        uint processInformationSize
    );

    public void Dispose()
    {
        lock (_lock)
        {
            if (_disposed) return;
            _disposed = true;
            if (_boostActive || _activeJournal != null)
            {
                RestoreLocked();
            }
        }
    }
}
