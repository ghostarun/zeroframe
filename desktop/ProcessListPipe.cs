using System.IO.Pipes;
using System.Text;

namespace ZeroFrameDesktop;

/// <summary>
/// Gives the controller the list of running programs, so it does not have to start tasklist (about 250 ms of CPU a
/// time) while a game runs. One call to Windows makes the list and no program is opened for it.
/// Lines: "name.exe","process number","","session number", then a line with one dot.
/// </summary>
internal static class ProcessListPipe
{
    internal const string EndLine = ".";
    private const int Listeners = 2; // one answers while the other already waits
    private static readonly TimeSpan ClientTimeout = TimeSpan.FromSeconds(2);

    internal static readonly string Name = $"ZeroFrame-programs-{Guid.NewGuid():N}";

    internal static void Start(CancellationToken stop)
    {
        for (int i = 0; i < Listeners; i++) _ = Task.Run(() => ListenAsync(stop));
    }

    private static async Task ListenAsync(CancellationToken stop)
    {
        var list = new ProcessList();
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var server = new NamedPipeServerStream(
                    Name, PipeDirection.InOut, Listeners, PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly, 0, 64 * 1024);
                await server.WaitForConnectionAsync(stop).ConfigureAwait(false);
                if (!list.Read()) continue; // the controller then asks tasklist
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
                limit.CancelAfter(ClientTimeout);
                await server.WriteAsync(Encoding.UTF8.GetBytes(ToCsv(list.Items)), limit.Token).ConfigureAwait(false);
                // Closing at once would throw away what was not read yet: the controller closes first.
                await server.ReadAsync(new byte[1], limit.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // ZeroFrame closes, or the other side did not read: the loop looks again.
            }
            catch
            {
                try { await Task.Delay(250, stop).ConfigureAwait(false); }
                catch (OperationCanceledException) { }
            }
        }
    }

    private static string ToCsv(List<ProcessSample> programs)
    {
        var csv = new StringBuilder(programs.Count * 40);
        foreach (var p in programs)
            csv.Append('"').Append(p.Name).Append(".exe\",\"").Append(p.Pid).Append("\",\"\",\"").Append(p.SessionId).Append("\"\n");
        return csv.Append(EndLine).Append('\n').ToString();
    }
}
