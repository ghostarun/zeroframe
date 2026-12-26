using System.Diagnostics;
using System.Media;
using System.Reflection;
using System.Runtime.InteropServices;

namespace ZeroFrameDesktop;

internal sealed record DesktopQueueAlertPayload(
    int Seq,
    string Kind,
    string? Game,
    string? ActiveProcess,
    string Title,
    string Body,
    bool PlayChime,
    bool UrgentChime,
    string? ChimeStyle,
    bool ShowToast,
    bool AutoFocus,
    int? RemainingSec,
    long? KickEpoch,
    DateTime CreatedAtUtc,
    string? FeedbackStyle = null
);

/// <summary>
/// 100% Read-Only Desktop Alert Actions for Match Found & OW2 Inactivity Warnings.
/// - Synthesizes crisp Windows audio chimes in memory (plays even when game audio is muted).
/// - Zero-dependency spoken cues via built-in Windows SAPI COM (background thread, zero focus steal).
/// - Opt-in Auto-Focus uses standard Win32 ShowWindow/SetForegroundWindow/FlashWindowEx ONLY
///   (strictly ZERO keyboard/mouse input injection and ZERO game memory hooks).
/// </summary>
internal static class QueueAlertDesktopActions
{
    private const int SwRestore = 9;
    private const uint FlashwAll = 3;
    private const uint FlashwTimerNoFg = 12;
    private const int SvsFlagsAsync = 1;
    private const int SvsfPurgeBeforeSpeak = 2;

    private readonly record struct SpeechRequest(string Phrase, string? FallbackChimeStyle);

    private static readonly object _speechQueueLock = new();
    private static readonly Queue<SpeechRequest> _speechQueue = new();
    private static Thread? _speechWorker;
    private static bool _sapiUnavailable;

    [StructLayout(LayoutKind.Sequential)]
    private struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlashWindowEx(ref FLASHWINFO pwfi);

    public static string NormalizeFeedbackStyle(string? raw, string fallback = "voice")
    {
        if (string.IsNullOrWhiteSpace(raw)) return fallback;
        return raw.Trim().ToLowerInvariant() switch
        {
            "voice" => "voice",
            "chimes" or "chime" => "chimes",
            "off" or "none" or "mute" or "muted" => "off",
            _ => fallback,
        };
    }

    public static void SpeakAsync(string phrase)
    {
        EnqueueSpeech(phrase, InferFallbackChimeStyle(phrase));
    }

    private static string? InferFallbackChimeStyle(string phrase)
    {
        string normalized = phrase.Trim().ToLowerInvariant();
        if (normalized == "recording started") return "rec_start";
        if (normalized == "recording ended") return "rec_stop";
        return null;
    }

    private static void EnqueueSpeech(string phrase, string? fallbackChimeStyle)
    {
        if (string.IsNullOrWhiteSpace(phrase)) return;
        lock (_speechQueueLock)
        {
            // Drain older queued phrases so rapid toggles speak only the latest cue cleanly.
            _speechQueue.Clear();
            _speechQueue.Enqueue(new SpeechRequest(phrase, fallbackChimeStyle));
            if (_speechWorker is not { IsAlive: true })
            {
                var worker = new Thread(RunSpeechWorker)
                {
                    IsBackground = true,
                    Name = "ZeroFrameSapiSpeech"
                };
                worker.SetApartmentState(ApartmentState.STA);
                _speechWorker = worker;
                worker.Start();
            }
            Monitor.Pulse(_speechQueueLock);
        }
    }

    private static void RunSpeechWorker()
    {
        // Owned exclusively by this STA thread — never touched from ThreadPool/MTA threads.
        object? sapiVoice = null;
        while (true)
        {
            SpeechRequest request;
            lock (_speechQueueLock)
            {
                while (_speechQueue.Count == 0)
                {
                    Monitor.Wait(_speechQueueLock);
                }
                request = _speechQueue.Dequeue();
                while (_speechQueue.Count > 0)
                {
                    request = _speechQueue.Dequeue();
                }
            }

            if (!TrySpeakOnStaThread(ref sapiVoice, request.Phrase) && !string.IsNullOrEmpty(request.FallbackChimeStyle))
            {
                PlayLocalChimeAsync(urgent: false, chimeStyle: request.FallbackChimeStyle);
            }
        }
    }

    private static bool TrySpeakOnStaThread(ref object? sapiVoice, string phrase)
    {
        if (_sapiUnavailable) return false;

        for (int attempt = 0; attempt < 2; attempt++)
        {
            try
            {
                if (sapiVoice == null)
                {
                    var sapiType = Type.GetTypeFromProgID("SAPI.SpVoice");
                    if (sapiType == null)
                    {
                        _sapiUnavailable = true;
                        return false;
                    }
                    sapiVoice = Activator.CreateInstance(sapiType);
                    if (sapiVoice == null)
                    {
                        _sapiUnavailable = true;
                        return false;
                    }
                    sapiType.InvokeMember("Rate", BindingFlags.SetProperty, null, sapiVoice, new object[] { 1 });
                    sapiType.InvokeMember("Volume", BindingFlags.SetProperty, null, sapiVoice, new object[] { 85 });
                }

                sapiVoice.GetType().InvokeMember(
                    "Speak",
                    BindingFlags.InvokeMethod,
                    null,
                    sapiVoice,
                    new object[] { phrase, SvsFlagsAsync | SvsfPurgeBeforeSpeak }
                );
                return true;
            }
            catch
            {
                ReleaseSapiVoice(ref sapiVoice);
            }
        }

        return false;
    }

    private static void ReleaseSapiVoice(ref object? sapiVoice)
    {
        if (sapiVoice == null) return;
        try
        {
            if (Marshal.IsComObject(sapiVoice))
            {
                Marshal.FinalReleaseComObject(sapiVoice);
            }
        }
        catch
        {
            // ignore cleanup failure on faulted COM proxy
        }
        finally
        {
            sapiVoice = null;
        }
    }

    public static void PlayCaptureFeedbackAsync(
        string? chimeStyle,
        string? feedbackStyle,
        bool urgent = false,
        bool playChimeFlag = true,
        string? kind = null)
    {
        string resolvedFeedback = NormalizeFeedbackStyle(feedbackStyle, "voice");
        string normalizedStyle = (chimeStyle ?? "").Trim().ToLowerInvariant();
        string normalizedKind = (kind ?? "").Trim().ToLowerInvariant();
        // "Off" silences the confirmations, never a recording problem.
        if (resolvedFeedback == "off" && normalizedKind != "capture_warning") return;
        if (!playChimeFlag) return;
        bool isRecStart = normalizedStyle == "rec_start" || normalizedKind == "recording_started";
        bool isRecStop = normalizedStyle == "rec_stop" || normalizedKind == "recording_stopped";

        if (resolvedFeedback == "voice")
        {
            if (isRecStart)
            {
                EnqueueSpeech("Recording started", "rec_start");
                return;
            }
            if (isRecStop)
            {
                EnqueueSpeech("Recording ended", "rec_stop");
                return;
            }
        }

        PlayLocalChimeAsync(urgent, chimeStyle);
    }

    public static void PlayLocalChimeAsync(bool urgent, string? chimeStyle = null)
    {
        _ = Task.Run(() =>
        {
            try
            {
                string style = (chimeStyle ?? (urgent ? "urgent" : "match_found")).Trim().ToLowerInvariant();
                byte[] wav = style switch
                {
                    "rec_start" => BuildRecordingStartedChimeWav(),
                    "rec_stop" => BuildRecordingStoppedChimeWav(),
                    "clip_saved" => BuildClipSavedChimeWav(),
                    "warning" => BuildCaptureWarningChimeWav(),
                    "urgent" => BuildUrgentInactivityChimeWav(),
                    _ => BuildMatchFoundChimeWav(),
                };
                using var ms = new MemoryStream(wav);
                using var player = new SoundPlayer(ms);
                player.PlaySync();
            }
            catch
            {
                try { SystemSounds.Exclamation.Play(); } catch { }
            }
        });
    }

    public static bool TryAutoFocusGameWindow(string? activeProcess)
    {
        if (string.IsNullOrWhiteSpace(activeProcess)) return false;
        string procName = Path.GetFileNameWithoutExtension(activeProcess.Trim());
        if (string.IsNullOrWhiteSpace(procName)) return false;

        // Strictly allow-list supported competitive game windows only
        if (!procName.Equals("Overwatch", StringComparison.OrdinalIgnoreCase) &&
            !procName.Equals("VALORANT-Win64-Shipping", StringComparison.OrdinalIgnoreCase) &&
            !procName.Equals("Discovery-e", StringComparison.OrdinalIgnoreCase) &&
            !procName.Equals("Discovery-d", StringComparison.OrdinalIgnoreCase) &&
            !procName.Equals("Discovery-Win64-Shipping", StringComparison.OrdinalIgnoreCase) &&
            !procName.Equals("Discovery", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        try
        {
            var procs = Process.GetProcessesByName(procName);
            foreach (var p in procs)
            {
                try
                {
                    IntPtr hwnd = p.MainWindowHandle;
                    if (hwnd == IntPtr.Zero) continue;

                    if (GetForegroundWindow() == hwnd)
                    {
                        return true;
                    }

                    if (IsIconic(hwnd))
                    {
                        ShowWindow(hwnd, SwRestore);
                    }

                    bool focused = SetForegroundWindow(hwnd);
                    if (!focused)
                    {
                        var fwi = new FLASHWINFO
                        {
                            cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(),
                            hwnd = hwnd,
                            dwFlags = FlashwAll | FlashwTimerNoFg,
                            uCount = 4,
                            dwTimeout = 0
                        };
                        FlashWindowEx(ref fwi);
                    }
                    return true;
                }
                finally
                {
                    p.Dispose();
                }
            }
        }
        catch
        {
            // non-fatal
        }
        return false;
    }

    private static byte[] BuildMatchFoundChimeWav() =>
        SynthesizeTonesWav(new (double FreqHz, int DurationMs, int GapMs)[]
        {
            (587.33, 130, 35),  // D5
            (880.00, 240, 0),   // A5
        }, amplitude: 0.42);

    // Subtle, non-jarring rising two-note ping confirming recording started mid-game (C5 -> G5)
    private static byte[] BuildRecordingStartedChimeWav() =>
        SynthesizeTonesWav(new (double FreqHz, int DurationMs, int GapMs)[]
        {
            (523.25, 70, 25),   // C5
            (783.99, 115, 0),   // G5
        }, amplitude: 0.28);

    // Gentle falling two-note confirmation that recording stopped & saved (G5 -> C5)
    private static byte[] BuildRecordingStoppedChimeWav() =>
        SynthesizeTonesWav(new (double FreqHz, int DurationMs, int GapMs)[]
        {
            (783.99, 65, 25),   // G5
            (523.25, 105, 0),   // C5
        }, amplitude: 0.26);

    // Crisp bright double-ping confirming F8 instant replay or F10 bookmark saved (E5 -> B5)
    private static byte[] BuildClipSavedChimeWav() =>
        SynthesizeTonesWav(new (double FreqHz, int DurationMs, int GapMs)[]
        {
            (659.25, 55, 22),   // E5
            (987.77, 100, 0),   // B5
        }, amplitude: 0.30);

    // Low double-pulse warning if OBS disconnects or recording fails mid-game (E4 -> C4)
    private static byte[] BuildCaptureWarningChimeWav() =>
        SynthesizeTonesWav(new (double FreqHz, int DurationMs, int GapMs)[]
        {
            (329.63, 95, 35),   // E4
            (261.63, 145, 0),   // C4
        }, amplitude: 0.36);

    private static byte[] BuildUrgentInactivityChimeWav() =>
        SynthesizeTonesWav(new (double FreqHz, int DurationMs, int GapMs)[]
        {
            (880.00, 110, 45),   // A5
            (1046.50, 110, 45),  // C6
            (1318.51, 220, 0),   // E6
        }, amplitude: 0.55);

    private static byte[] SynthesizeTonesWav((double FreqHz, int DurationMs, int GapMs)[] notes, double amplitude)
    {
        const int sampleRate = 44100;
        int totalSamples = notes.Sum(n => (sampleRate * (n.DurationMs + n.GapMs)) / 1000);
        int dataBytes = totalSamples * 2;

        using var ms = new MemoryStream(44 + dataBytes);
        using var bw = new BinaryWriter(ms);

        // RIFF WAV header (16-bit PCM mono 44.1 kHz)
        bw.Write("RIFF".ToCharArray());
        bw.Write(36 + dataBytes);
        bw.Write("WAVE".ToCharArray());
        bw.Write("fmt ".ToCharArray());
        bw.Write(16);               // PCM chunk size
        bw.Write((short)1);         // PCM format
        bw.Write((short)1);         // Mono
        bw.Write(sampleRate);
        bw.Write(sampleRate * 2);   // Byte rate
        bw.Write((short)2);         // Block align
        bw.Write((short)16);        // Bits per sample
        bw.Write("data".ToCharArray());
        bw.Write(dataBytes);

        foreach (var note in notes)
        {
            int toneSamples = (sampleRate * note.DurationMs) / 1000;
            int gapSamples = (sampleRate * note.GapMs) / 1000;
            int fadeSamples = Math.Max(1, Math.Min(toneSamples / 5, sampleRate * 12 / 1000));

            for (int i = 0; i < toneSamples; i++)
            {
                double t = (double)i / sampleRate;
                double env = 1.0;
                if (i < fadeSamples) env = (double)i / fadeSamples;
                else if (i > toneSamples - fadeSamples) env = (double)(toneSamples - i) / fadeSamples;

                double wave = 0.80 * Math.Sin(2.0 * Math.PI * note.FreqHz * t)
                            + 0.20 * Math.Sin(2.0 * Math.PI * note.FreqHz * 2.0 * t);
                short sample = (short)Math.Clamp(wave * env * amplitude * 32767.0, short.MinValue, short.MaxValue);
                bw.Write(sample);
            }

            for (int i = 0; i < gapSamples; i++)
            {
                bw.Write((short)0);
            }
        }

        bw.Flush();
        return ms.ToArray();
    }
}
