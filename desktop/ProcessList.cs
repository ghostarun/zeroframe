using System.Runtime.InteropServices;

namespace ZeroFrameDesktop;

/// <summary>One running program. Times are in 100 ns; Name has no ".exe".</summary>
internal readonly record struct ProcessSample(
    int Pid, int ParentPid, long Started, long CpuTicks, long RamBytes, long PrivateRamBytes, string Name,
    int SessionId = 0);

/// <summary>All programs from one system call that opens none of them. The list and the names are reused.</summary>
internal sealed class ProcessList
{
    private const int SystemProcessInformationClass = 5;
    private const int StatusInfoLengthMismatch = unchecked((int)0xC0000004);

    private readonly HashSet<string> _names = new(StringComparer.Ordinal);
    private readonly char[] _nameChars = new char[512];
    private int _bufferBytes = 1024 * 1024;

    public List<ProcessSample> Items { get; } = new(512);

    /// <summary>Environment.TickCount64 at the last good call.</summary>
    public long TakenAtMs { get; private set; }

    /// <summary>False when Windows gave no list; the last one then stays.</summary>
    public bool Read()
    {
        long takenAt = Environment.TickCount64;
        IntPtr buffer = IntPtr.Zero;
        try
        {
            int status = StatusInfoLengthMismatch;
            for (int attempt = 0; attempt < 3 && status == StatusInfoLengthMismatch; attempt++)
            {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                buffer = IntPtr.Zero;
                buffer = Marshal.AllocHGlobal(_bufferBytes);
                status = NtQuerySystemInformation(SystemProcessInformationClass, buffer, _bufferBytes, out int needed);
                if (status == StatusInfoLengthMismatch) _bufferBytes = Math.Max(_bufferBytes, needed) + 128 * 1024;
            }
            if (status != 0) return false;

            Items.Clear();
            // SYSTEM_PROCESS_INFORMATION, 64-bit offsets.
            for (IntPtr entry = buffer; ; )
            {
                int pid = (int)Marshal.ReadInt64(entry, 80);
                if (pid > 4)
                {
                    Items.Add(new ProcessSample(
                        pid,
                        ParentPid: (int)Marshal.ReadInt64(entry, 88),
                        Started: Marshal.ReadInt64(entry, 32),
                        CpuTicks: Marshal.ReadInt64(entry, 40) + Marshal.ReadInt64(entry, 48),
                        RamBytes: Marshal.ReadInt64(entry, 144),
                        PrivateRamBytes: Marshal.ReadInt64(entry, 8),
                        Name: ReadName(entry),
                        SessionId: Marshal.ReadInt32(entry, 100)));
                }
                int next = Marshal.ReadInt32(entry, 0);
                if (next == 0) break;
                entry = IntPtr.Add(entry, next);
            }
            TakenAtMs = takenAt;
            return true;
        }
        finally
        {
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
        }
    }

    private string ReadName(IntPtr entry)
    {
        int length = Math.Min((ushort)Marshal.ReadInt16(entry, 56) / 2, _nameChars.Length);
        IntPtr source = Marshal.ReadIntPtr(entry, 64);
        if (source == IntPtr.Zero || length == 0) return "";
        Marshal.Copy(source, _nameChars, 0, length);
        ReadOnlySpan<char> name = _nameChars.AsSpan(0, length);
        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name[..^4];

        if (_names.GetAlternateLookup<ReadOnlySpan<char>>().TryGetValue(name, out string? known)) return known;
        string added = name.ToString();
        _names.Add(added);
        return added;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(
        int systemInformationClass,
        IntPtr systemInformation,
        int systemInformationLength,
        out int returnLength);
}

/// <summary>One app in the FPS log. The short names are the JSON names: name, CPU %, memory in MB, programs.</summary>
internal sealed record AppUse(string n, double cpu, long ram, int p);

internal static class AppGroups
{
    public const double MinCpuPct = 0.2;
    public const int MaxApps = 25;
    private const int MaxDepth = 64;

    /// <summary>Windows itself. These start other apps but do not own them.</summary>
    private static readonly HashSet<string> Starters = new(StringComparer.OrdinalIgnoreCase)
    {
        "explorer", "services", "svchost", "wininit", "winlogon", "csrss", "smss", "System"
    };

    /// <summary>Logged even at 0 % CPU: when one is missing from a row, it was closed.</summary>
    public static bool IsAlwaysListed(string name) =>
        name.Equals("Discord", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("Spotify", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("opera", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("Medal", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("Overwolf", StringComparison.OrdinalIgnoreCase) || // Outplayed
        name.StartsWith("T3 Code", StringComparison.OrdinalIgnoreCase); // also "T3 Code (Nightly)"

    /// <summary>
    /// CPU use per app between two lists. An app is a program with everything it started; apps of one name are one app.
    /// A program that is not in <paramref name="before"/> started after that list, so all its CPU time counts.
    /// Limits: a program that started and closed between two lists, or closed before the second one, is not seen. A
    /// program whose parent has closed is an app of its own.
    /// </summary>
    public static (double? GameCpu, List<AppUse> Apps) Group(
        List<ProcessSample> now, Dictionary<(int Pid, long Started), long> before,
        string gameName, double windowMs, int cpuCount)
    {
        var indexByPid = new Dictionary<int, int>(now.Count);
        for (int i = 0; i < now.Count; i++) indexByPid[now[i].Pid] = i;

        double windowTicks = Math.Max(1.0, windowMs) * TimeSpan.TicksPerMillisecond * cpuCount;
        long? gameTicks = null;
        var sums = new Dictionary<string, (long Ticks, long Ram, int Count)>(StringComparer.OrdinalIgnoreCase);
        foreach (var process in now)
        {
            long used = Math.Max(0, process.CpuTicks - before.GetValueOrDefault((process.Pid, process.Started)));
            if (IsGame(process.Name, gameName))
            {
                gameTicks = (gameTicks ?? 0) + used;
                continue;
            }
            string app = AppName(process, now, indexByPid, gameName);
            if (app.Length == 0) continue;
            sums.TryGetValue(app, out var sum);
            sums[app] = (sum.Ticks + used, sum.Ram + process.PrivateRamBytes, sum.Count + 1);
        }

        double Percent(long used) => Math.Min(100.0, used / windowTicks * 100.0);

        // The cut comes after the sum, so an app of many small programs stays.
        var apps = new List<AppUse>();
        foreach (var (name, sum) in sums)
        {
            double pct = Percent(sum.Ticks);
            if (pct < MinCpuPct && !IsAlwaysListed(name)) continue;
            apps.Add(new AppUse(name, Math.Round(pct, 1), sum.Ram / (1024 * 1024), sum.Count));
        }
        apps.Sort((a, b) => b.cpu.CompareTo(a.cpu));
        for (int i = apps.Count - 1; i >= 0 && apps.Count > MaxApps; i--)
        {
            if (!IsAlwaysListed(apps[i].n)) apps.RemoveAt(i);
        }
        double? gameCpu = gameTicks == null ? null : Math.Round(Percent(gameTicks.Value), 1);
        return (gameCpu, apps);
    }

    /// <summary>
    /// Name of the topmost program that started this one. An always-listed app keeps its own name whoever started it
    /// (SpotifyLauncher, or T3 Code itself); otherwise it would look closed.
    /// </summary>
    private static string AppName(
        ProcessSample process, List<ProcessSample> now, Dictionary<int, int> indexByPid, string gameName)
    {
        ProcessSample top = process;
        if (Starters.Contains(top.Name)) return top.Name;
        // The depth limit ends a circle, which reused IDs with equal start times could make.
        for (int depth = 0; depth < MaxDepth && !IsAlwaysListed(top.Name); depth++)
        {
            if (!indexByPid.TryGetValue(top.ParentPid, out int index)) break;
            ProcessSample parent = now[index];
            // Started later than its "child": the real parent has closed and Windows reused its ID.
            if (parent.Pid == top.Pid || parent.Started > top.Started) break;
            if (Starters.Contains(parent.Name) || IsGame(parent.Name, gameName)) break;
            top = parent;
        }
        return top.Name;
    }

    private static bool IsGame(string name, string gameName) =>
        gameName.Length > 0 && name.Equals(gameName, StringComparison.OrdinalIgnoreCase);
}
