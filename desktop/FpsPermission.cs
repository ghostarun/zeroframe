using System.ComponentModel;
using System.Diagnostics;
using System.Security.Principal;

namespace ZeroFrameDesktop;

/// <summary>
/// Windows shows the frames of a game only to members of "Performance Log Users". This asks for that once, with the
/// question of Windows itself. It counts from the next sign-in on.
/// </summary>
internal static class FpsPermission
{
    private const string GroupSid = "S-1-5-32-559";
    private static readonly string AskedPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ZeroFrame", "fps-permission.txt");

    /// <summary>What this program may do now. A new membership shows up here only after signing in again.</summary>
    public static bool Granted { get; } = ReadGranted();
    /// <summary>The permission was given, but Windows was not signed out of since.</summary>
    public static bool SignOutNeeded { get; private set; } = !Granted && File.Exists(AskedPath);
    public static bool Missing => !Granted && !SignOutNeeded;

    private static bool ReadGranted()
    {
        try
        {
            using var me = WindowsIdentity.GetCurrent();
            var principal = new WindowsPrincipal(me);
            return principal.IsInRole(new SecurityIdentifier(GroupSid)) || principal.IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch
        {
            return true; // then the reader itself finds out
        }
    }

    /// <summary>Returns what to tell the player.</summary>
    public static async Task<string> AskAsync()
    {
        try
        {
            using var me = WindowsIdentity.GetCurrent();
            string user = me.User!.Value;
            string script = $"try {{ Add-LocalGroupMember -SID '{GroupSid}' -Member '{user}' -ErrorAction Stop; exit 0 }} "
                + "catch { if ($_.FullyQualifiedErrorId -like 'MemberExists*') { exit 0 } exit 1 }";
            string shell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            using var p = Process.Start(new ProcessStartInfo(shell, $"-NoProfile -NonInteractive -WindowStyle Hidden -Command \"{script}\"")
            {
                UseShellExecute = true,
                Verb = "runas",
                WindowStyle = ProcessWindowStyle.Hidden
            });
            if (p == null) return "Windows did not start it. Try again.";
            await p.WaitForExitAsync();
            if (p.ExitCode != 0) return "Windows did not allow it.";
            Directory.CreateDirectory(Path.GetDirectoryName(AskedPath)!);
            await File.WriteAllTextAsync(AskedPath, DateTime.UtcNow.ToString("O"));
            SignOutNeeded = true;
            return "Done. Sign out of Windows once.";
        }
        catch (Win32Exception e) when (e.NativeErrorCode == 1223)
        {
            return "Not changed.";
        }
        catch
        {
            return "Windows did not allow it.";
        }
    }
}
