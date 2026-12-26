using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace ZeroFrameDesktop;

/// <summary>
/// v9.0.2: closes OBS the way its own X button does. It is never killed: OBS would then ask about safe mode on its next
/// start. If OBS wants to ask something first, it stays open and the caller says so.
/// </summary>
internal static class ObsCloser
{
    private const uint WmClose = 0x0010;
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] private static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    /// <returns>True when no OBS is running any more.</returns>
    internal static async Task<bool> CloseAsync(TimeSpan timeout, int? onlyPid = null)
    {
        Process[] running = Process.GetProcessesByName("obs64");
        try
        {
            var targets = running.Where(p => onlyPid == null || p.Id == onlyPid).ToList();
            foreach (var p in targets) AskToClose(p.Id);
            var sw = Stopwatch.StartNew();
            while (targets.Any(IsRunning))
            {
                if (sw.Elapsed >= timeout) return false;
                await Task.Delay(250).ConfigureAwait(false);
            }
            return true;
        }
        finally
        {
            foreach (var p in running) p.Dispose();
        }
    }

    private static bool IsRunning(Process p)
    {
        try { return !p.HasExited; }
        catch { return true; } // not allowed to look: OBS runs as administrator
    }

    /// <summary>The main window exists while OBS sits in the tray too; it is only hidden then.</summary>
    private static void AskToClose(int pid)
    {
        EnumWindows((hWnd, _) =>
        {
            GetWindowThreadProcessId(hWnd, out uint owner);
            if (owner != pid) return true;
            var cls = new StringBuilder(128);
            var title = new StringBuilder(256);
            GetClassNameW(hWnd, cls, cls.Capacity);
            GetWindowTextW(hWnd, title, title.Capacity);
            if (cls.ToString().StartsWith("Qt", StringComparison.Ordinal) && title.ToString().StartsWith("OBS ", StringComparison.Ordinal))
            {
                PostMessageW(hWnd, WmClose, IntPtr.Zero, IntPtr.Zero);
            }
            return true;
        }, IntPtr.Zero);
    }
}
