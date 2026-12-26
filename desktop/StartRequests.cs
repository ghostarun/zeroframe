using System.IO.Pipes;

namespace ZeroFrameDesktop;

/// <summary>
/// Hears it when ZeroFrame is started a second time. While ZeroFrame closes nobody listens: the new start then waits
/// for the end of this one and opens a ZeroFrame of its own, instead of a window that closes a moment later.
/// </summary>
internal sealed class StartRequests(string pipeName, Action<string> onCommand)
{
    private volatile bool _paused;
    private volatile CancellationTokenSource? _wait;

    internal void Pause()
    {
        _paused = true;
        try { _wait?.Cancel(); }
        catch (ObjectDisposedException) { } // it was not waiting
    }

    internal void Resume() => _paused = false;

    internal async Task ListenAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var wait = CancellationTokenSource.CreateLinkedTokenSource(stop);
                _wait = wait;
                if (_paused)
                {
                    await Task.Delay(100, stop).ConfigureAwait(false);
                    continue;
                }
                using var server = new NamedPipeServerStream(
                    pipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                await server.WaitForConnectionAsync(wait.Token).ConfigureAwait(false);
                using var reader = new StreamReader(server);
                if (await reader.ReadLineAsync(stop).ConfigureAwait(false) is { } command) onCommand(command);
            }
            catch (OperationCanceledException)
            {
                // Closing began, or the player stays after all: the loop looks again.
            }
            catch
            {
                await Task.Delay(250).ConfigureAwait(false);
            }
        }
    }
}
