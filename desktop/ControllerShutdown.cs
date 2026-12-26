using System.Net;
using System.Text;
using System.Text.Json;

namespace ZeroFrameDesktop;

internal enum ShutdownAnswer
{
    /// <summary>It stopped its recording (or had none) and is closing itself.</summary>
    Closing,
    /// <summary>It stays open: OBS still records a match, or it could not find out.</summary>
    RecordingStillRunning,
    /// <summary>Nothing listens on the port.</summary>
    NotRunning,
    /// <summary>It is stuck.</summary>
    NoAnswer
}

internal enum QuitChoice { TryAgain, QuitAnyway, Cancel }

/// <summary>Quitting never leaves OBS recording without telling the player: the controller stops it first and says so.</summary>
internal static class ControllerShutdown
{
    /// <summary>The controller tries for up to 12 seconds to stop the recording before it answers; filing it comes on top.</summary>
    internal static readonly TimeSpan AnswerTimeout = TimeSpan.FromSeconds(20);
    internal const string DefaultMessage = "OBS is still recording and could not be stopped.";

    internal static async Task<(ShutdownAnswer Answer, string Message)> AskAsync(string baseUrl, bool leaveRecording, TimeSpan timeout, bool forFpsTest = false)
    {
        try
        {
            using var http = new HttpClient { Timeout = timeout };
            using var body = new StringContent(forFpsTest ? "{\"forFpsTest\":true}" : leaveRecording ? "{\"leaveRecording\":true}" : "{}", Encoding.UTF8, "application/json");
            using var resp = await http.PostAsync($"{baseUrl}/api/system/shutdown", body).ConfigureAwait(false);
            if (resp.IsSuccessStatusCode) return (ShutdownAnswer.Closing, "");
            // 503: it is still starting. 404: an old one without this request. Neither records anything it could tell about.
            if (resp.StatusCode is HttpStatusCode.ServiceUnavailable or HttpStatusCode.NotFound) return (ShutdownAnswer.NoAnswer, "");
            return (ShutdownAnswer.RecordingStillRunning, ReadMessage(await resp.Content.ReadAsStringAsync().ConfigureAwait(false)));
        }
        catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConnectionError)
        {
            return (ShutdownAnswer.NotRunning, "");
        }
        catch (OperationCanceledException) when (!leaveRecording)
        {
            return await IsAliveAsync(baseUrl).ConfigureAwait(false)
                ? (ShutdownAnswer.RecordingStillRunning, "ZeroFrame could not find out whether OBS is still recording.")
                : (ShutdownAnswer.NoAnswer, "");
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException)
        {
            return (ShutdownAnswer.NoAnswer, "");
        }
    }

    /// <summary>Slow is not stuck: a controller that still works may be watching a recording.</summary>
    private static async Task<bool> IsAliveAsync(string baseUrl)
    {
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(1) };
            using var resp = await http.GetAsync($"{baseUrl}/api/health").ConfigureAwait(false);
            return resp.IsSuccessStatusCode;
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException)
        {
            return false;
        }
    }

    /// <summary>Asks until the controller closes or the player decides. Null: the player wants to stay.</summary>
    internal static async Task<ShutdownAnswer?> RunAsync(
        Func<bool, Task<(ShutdownAnswer Answer, string Message)>> ask,
        Func<string, QuitChoice> question,
        Func<bool> windowsIsClosing)
    {
        while (true)
        {
            var (answer, message) = await ask(false);
            if (answer != ShutdownAnswer.RecordingStillRunning || windowsIsClosing()) return answer;
            QuitChoice choice = question(message);
            if (windowsIsClosing()) return answer;
            if (choice == QuitChoice.Cancel) return null;
            if (choice == QuitChoice.QuitAnyway) return (await ask(true)).Answer;
        }
    }

    private static string ReadMessage(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("message", out var m)
                && m.ValueKind == JsonValueKind.String
                && !string.IsNullOrWhiteSpace(m.GetString()))
            {
                return m.GetString()!;
            }
        }
        catch (JsonException)
        {
            // no usable text
        }
        return DefaultMessage;
    }
}
