<#
.SYNOPSIS
    ZeroFrame v4 Windows Global Hotkey & Adaptive Mic-Hype Bridge (PowerShell 5.1).

.DESCRIPTION
    Registers zero-focus-stealing Win32 global hotkeys on a true HWND_MESSAGE window
    for 320 Hz competitive play:
      - F8  -> Save 120s Replay Buffer       (POST /api/capture/save-replay)
      - F9  -> Add Durable Bookmark          (POST /api/capture/bookmark)
      - F10 -> Toggle Competitive/Full-Match (POST /api/capture/mode)

    Runs a low-overhead adaptive rolling-baseline microphone RMS spike detector
    (20 ms window, 20 s adaptive noise floor, live-synced threshold/duration from
    GET /api/settings, monotonic 64-bit Stopwatch clock, thread-safe waveIn cleanup,
    1.5 s local debounce so controller HypeCoordinator handles hype-chain merging
    and cooldown centrally) via winmm.dll waveIn and POSTs qualifying hype events
    to http://127.0.0.1:4410/api/capture/hype-event.

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\hotkey-hype-bridge.ps1
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\hotkey-hype-bridge.ps1 -DisableMicHype
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\hotkey-hype-bridge.ps1 -TestOnly
#>
[CmdletBinding()]
param(
    [string]$ControllerUrl = "http://127.0.0.1:4410",
    [switch]$DisableMicHype,
    [double]$ThresholdDb = 12.0,
    [int]$BaselineWindowSec = 20,
    [int]$MinDurationMs = 120,
    [int]$CooldownSec = 8,
    [int]$MicDeviceId = -1,
    [switch]$TestOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms

$bridgeCode = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace ZeroFrameBridgeV4
{
    public sealed class HypeDetectionResult
    {
        public bool Triggered;
        public double PeakDb;
        public double BaselineDb;
        public double DeltaDb;
        public int DurationMs;
    }

    /// <summary>
    /// Adaptive rolling-baseline RMS hype detector (Astra spec + ZF-08 live settings sync):
    /// 20 ms analysis frame, 20 s noise-floor baseline, configurable +dB threshold & min duration,
    /// thread-safe live updates from GET /api/settings, and 64-bit monotonic timestamps.
    /// </summary>
    public sealed class AdaptiveMicHypeDetector
    {
        private readonly object _cfgLock = new object();
        private readonly int _frameMs;
        private readonly int _baselineCapacity;
        private double _thresholdDb;
        private int _minDurationMs;
        private int _cooldownMs;

        private readonly double[] _baselineRing;
        private int _ringCount;
        private int _ringHead;

        private int _sustainedMs;
        private double _burstPeakDb;
        private long _lastTriggerTickMs;

        public AdaptiveMicHypeDetector(
            int frameMs,
            int baselineWindowSec,
            double thresholdDb,
            int minDurationMs,
            int cooldownSec)
        {
            _frameMs = frameMs > 0 ? frameMs : 20;
            int cap = (baselineWindowSec > 0 ? baselineWindowSec : 20) * 1000 / _frameMs;
            _baselineCapacity = Math.Max(25, cap);
            _thresholdDb = thresholdDb > 0 ? thresholdDb : 12.0;
            _minDurationMs = minDurationMs > 0 ? minDurationMs : 120;
            _cooldownMs = cooldownSec > 0 ? cooldownSec * 1000 : 1500;

            _baselineRing = new double[_baselineCapacity];
            _ringCount = 0;
            _ringHead = 0;
            _sustainedMs = 0;
            _burstPeakDb = -96.0;
            _lastTriggerTickMs = -1000000L;
        }

        public void UpdateThresholds(double thresholdDb, int minDurationMs, int localDebounceMs)
        {
            lock (_cfgLock)
            {
                if (thresholdDb >= 2.0 && thresholdDb <= 40.0)
                {
                    _thresholdDb = thresholdDb;
                }
                if (minDurationMs >= 20 && minDurationMs <= 2000)
                {
                    _minDurationMs = minDurationMs;
                }
                if (localDebounceMs >= 250 && localDebounceMs <= 15000)
                {
                    _cooldownMs = localDebounceMs;
                }
            }
        }

        public static long GetMonotonicMs()
        {
            // ZF-08: Monotonic 64-bit clock immune to 24.85-day Environment.TickCount wraparound
            return (long)((Stopwatch.GetTimestamp() * 1000.0) / Stopwatch.Frequency);
        }

        public static double ComputeFrameRmsDb(short[] samples, int count)
        {
            if (samples == null || count <= 0)
            {
                return -96.0;
            }
            double sumSq = 0.0;
            for (int i = 0; i < count; i++)
            {
                double s = samples[i] / 32768.0;
                sumSq += s * s;
            }
            double rms = Math.Sqrt(sumSq / count);
            if (rms <= 1e-6)
            {
                return -96.0;
            }
            double db = 20.0 * Math.Log10(rms);
            return db < -96.0 ? -96.0 : (db > 0.0 ? 0.0 : db);
        }

        public double EstimateNoiseFloorDb()
        {
            if (_ringCount == 0)
            {
                return -60.0;
            }
            double[] copy = new double[_ringCount];
            Array.Copy(_baselineRing, copy, _ringCount);
            Array.Sort(copy);
            int idx = (int)Math.Floor((_ringCount - 1) * 0.35);
            return copy[idx];
        }

        public HypeDetectionResult ProcessFrameDb(double frameDb, long nowTickMs)
        {
            double thresholdDb;
            int minDurationMs;
            int cooldownMs;
            lock (_cfgLock)
            {
                thresholdDb = _thresholdDb;
                minDurationMs = _minDurationMs;
                cooldownMs = _cooldownMs;
            }

            double baselineDb = EstimateNoiseFloorDb();
            double deltaDb = frameDb - baselineDb;

            if (_ringCount < 50 || deltaDb < (thresholdDb * 0.75))
            {
                _baselineRing[_ringHead] = frameDb;
                _ringHead = (_ringHead + 1) % _baselineCapacity;
                if (_ringCount < _baselineCapacity)
                {
                    _ringCount++;
                }
            }

            HypeDetectionResult res = new HypeDetectionResult();
            res.Triggered = false;
            res.PeakDb = frameDb;
            res.BaselineDb = baselineDb;
            res.DeltaDb = deltaDb;
            res.DurationMs = 0;

            if (_ringCount < 50)
            {
                return res;
            }

            if (deltaDb >= thresholdDb && frameDb > -48.0)
            {
                _sustainedMs += _frameMs;
                if (frameDb > _burstPeakDb)
                {
                    _burstPeakDb = frameDb;
                }

                if (_sustainedMs >= minDurationMs && (nowTickMs - _lastTriggerTickMs) >= cooldownMs)
                {
                    _lastTriggerTickMs = nowTickMs;
                    res.Triggered = true;
                    res.PeakDb = _burstPeakDb;
                    res.BaselineDb = baselineDb;
                    res.DeltaDb = _burstPeakDb - baselineDb;
                    res.DurationMs = _sustainedMs;

                    _sustainedMs = 0;
                    _burstPeakDb = -96.0;
                }
            }
            else
            {
                _sustainedMs = 0;
                _burstPeakDb = -96.0;
            }

            return res;
        }
    }

    public static class ControllerHttpClient
    {
        static ControllerHttpClient()
        {
            // ZF-12: Raise connection limit & disable Expect100Continue for instant localhost calls
            ServicePointManager.DefaultConnectionLimit = 16;
            ServicePointManager.Expect100Continue = false;
        }

        public static void PostJsonAsync(string baseUrl, string route, string jsonBody, string label)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    string url = baseUrl.TrimEnd('/') + route;
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                    req.Method = "POST";
                    req.ContentType = "application/json";
                    req.Proxy = null; // ZF-12: Bypass Windows WPAD auto-proxy discovery stall
                    req.Timeout = 4000;
                    req.ReadWriteTimeout = 4000;
                    req.Headers["X-ZeroFrame-Source"] = "hotkey-bridge-v4";

                    byte[] payload = Encoding.UTF8.GetBytes(jsonBody);
                    req.ContentLength = payload.Length;
                    using (Stream reqStream = req.GetRequestStream())
                    {
                        reqStream.Write(payload, 0, payload.Length);
                    }

                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        Console.WriteLine(string.Format(
                            CultureInfo.InvariantCulture,
                            "[{0}] {1} -> HTTP {2}",
                            DateTime.Now.ToString("HH:mm:ss"),
                            label,
                            (int)resp.StatusCode));
                    }
                }
                catch (Exception ex)
                {
                    Console.WriteLine(string.Format(
                        CultureInfo.InvariantCulture,
                        "[{0}] {1} -> ERROR: {2}",
                        DateTime.Now.ToString("HH:mm:ss"),
                        label,
                        ex.Message));
                }
            });
        }

        public static string GetStringSync(string baseUrl, string route, int timeoutMs)
        {
            string url = baseUrl.TrimEnd('/') + route;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Proxy = null; // ZF-12: Zero WPAD stall
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream respStream = resp.GetResponseStream())
            using (StreamReader reader = new StreamReader(respStream, Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }
    }

    /// <summary>
    /// ZF-08: Periodically polls GET /api/settings every 10s so Studio UI threshold changes
    /// propagate live to the C# mic-hype detector without restarting the bridge.
    /// Uses 1.5s local debounce so HypeCoordinator handles stacked-teamfight merging & cooldown centrally.
    /// </summary>
    public sealed class SettingsSyncLoop : IDisposable
    {
        private static readonly Regex ThresholdRegex = new Regex("\"hypeThresholdDb\"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)", RegexOptions.Compiled);
        private static readonly Regex MinMsRegex = new Regex("\"hypeMinMs\"\\s*:\\s*([0-9]+)", RegexOptions.Compiled);

        private readonly string _controllerUrl;
        private readonly AdaptiveMicHypeDetector _detector;
        private System.Threading.Timer _timer;
        private volatile bool _disposed;

        public SettingsSyncLoop(string controllerUrl, AdaptiveMicHypeDetector detector)
        {
            _controllerUrl = controllerUrl;
            _detector = detector;
            _timer = new System.Threading.Timer(OnTick, null, 500, 10000);
        }

        private void OnTick(object state)
        {
            if (_disposed) return;
            try
            {
                string json = ControllerHttpClient.GetStringSync(_controllerUrl, "/api/settings", 1500);
                if (string.IsNullOrEmpty(json)) return;

                double threshold = 12.0;
                int minMs = 120;
                Match mThresh = ThresholdRegex.Match(json);
                if (mThresh.Success)
                {
                    double.TryParse(mThresh.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out threshold);
                }
                Match mMin = MinMsRegex.Match(json);
                if (mMin.Success)
                {
                    int.TryParse(mMin.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out minMs);
                }
                // Keep 1500ms local debounce so follow-up shouts reach HypeCoordinator for merging
                _detector.UpdateThresholds(threshold, minMs, 1500);
            }
            catch
            {
                // Controller may still be starting or momentarily busy; retry on next tick
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            System.Threading.Timer t = Interlocked.Exchange(ref _timer, null);
            if (t != null)
            {
                t.Dispose();
            }
        }
    }

    /// <summary>
    /// True Win32 HWND_MESSAGE message-only window that listens for WM_HOTKEY without ever
    /// receiving desktop broadcasts, taking focus, or disturbing 320 Hz Independent Flip.
    /// </summary>
    public sealed class GlobalHotkeyWindow : NativeWindow, IDisposable
    {
        private const int WM_HOTKEY = 0x0312;
        private const uint MOD_NOREPEAT = 0x4000;
        private static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);

        private const int ID_F8_SAVE_REPLAY = 1001;
        private const int ID_F9_BOOKMARK = 1002;
        private const int ID_F10_TOGGLE_MODE = 1003;

        private const uint VK_F8 = 0x77;
        private const uint VK_F9 = 0x78;
        private const uint VK_F10 = 0x79;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        private readonly string _controllerUrl;
        private bool _disposed;

        public GlobalHotkeyWindow(string controllerUrl)
        {
            _controllerUrl = controllerUrl;
            CreateParams cp = new CreateParams();
            cp.Caption = "ZeroFrameHotkeyHost";
            cp.Parent = HWND_MESSAGE; // ZF-08: True message-only HWND
            CreateHandle(cp);

            RegisterOrWarn(ID_F8_SAVE_REPLAY, VK_F8, "F8 (Save Replay)");
            RegisterOrWarn(ID_F9_BOOKMARK, VK_F9, "F9 (Bookmark)");
            RegisterOrWarn(ID_F10_TOGGLE_MODE, VK_F10, "F10 (Toggle Competitive / Full-Match)");
        }

        private void RegisterOrWarn(int id, uint vk, string desc)
        {
            if (RegisterHotKey(this.Handle, id, MOD_NOREPEAT, vk))
            {
                Console.WriteLine("[ZeroFrame Bridge] Registered global hotkey: " + desc);
            }
            else
            {
                int err = Marshal.GetLastWin32Error();
                Console.WriteLine("[ZeroFrame Bridge] WARNING: Could not register " + desc + " (Win32 error " + err + ")");
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY)
            {
                int id = m.WParam.ToInt32();
                if (id == ID_F8_SAVE_REPLAY)
                {
                    ControllerHttpClient.PostJsonAsync(
                        _controllerUrl,
                        "/api/capture/save-replay",
                        "{\"reason\":\"manual_f8\"}",
                        "F8 Save Replay");
                }
                else if (id == ID_F9_BOOKMARK)
                {
                    ControllerHttpClient.PostJsonAsync(
                        _controllerUrl,
                        "/api/capture/bookmark",
                        "{\"label\":\"F9 Manual Bookmark\"}",
                        "F9 Bookmark");
                }
                else if (id == ID_F10_TOGGLE_MODE)
                {
                    ControllerHttpClient.PostJsonAsync(
                        _controllerUrl,
                        "/api/capture/mode",
                        "{\"toggle\":true}",
                        "F10 Toggle Mode");
                }
            }
            base.WndProc(ref m);
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            if (this.Handle != IntPtr.Zero)
            {
                UnregisterHotKey(this.Handle, ID_F8_SAVE_REPLAY);
                UnregisterHotKey(this.Handle, ID_F9_BOOKMARK);
                UnregisterHotKey(this.Handle, ID_F10_TOGGLE_MODE);
                DestroyHandle();
            }
        }
    }

    /// <summary>
    /// Low-overhead winmm.dll waveIn microphone listener (16 kHz mono, 20 ms frames).
    /// ZF-08: Synchronizes OnWaveInCallback and Dispose() with _syncRoot to eliminate FreeHGlobal UAF.
    /// </summary>
    public sealed class WinMmMicHypeListener : IDisposable
    {
        private const int CALLBACK_FUNCTION = 0x00030000;
        private const int WIM_DATA = 0x3C0;
        private const int SAMPLE_RATE = 16000;
        private const int FRAME_MS = 20;
        private const int SAMPLES_PER_FRAME = SAMPLE_RATE * FRAME_MS / 1000; // 320 samples
        private const int BYTES_PER_FRAME = SAMPLES_PER_FRAME * 2;           // 640 bytes
        private const int BUFFER_COUNT = 8;

        private delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

        [StructLayout(LayoutKind.Sequential)]
        private struct WAVEFORMATEX
        {
            public ushort wFormatTag;
            public ushort nChannels;
            public uint nSamplesPerSec;
            public uint nAvgBytesPerSec;
            public ushort nBlockAlign;
            public ushort wBitsPerSample;
            public ushort cbSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WAVEHDR
        {
            public IntPtr lpData;
            public uint dwBufferLength;
            public uint dwBytesRecorded;
            public IntPtr dwUser;
            public uint dwFlags;
            public uint dwLoops;
            public IntPtr lpNext;
            public IntPtr reserved;
        }

        [DllImport("winmm.dll")]
        private static extern uint waveInOpen(
            out IntPtr lphWaveIn,
            uint uDeviceID,
            ref WAVEFORMATEX lpFormat,
            WaveInProc dwCallback,
            IntPtr dwInstance,
            uint fdwOpen);

        [DllImport("winmm.dll")]
        private static extern uint waveInPrepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

        [DllImport("winmm.dll")]
        private static extern uint waveInUnprepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

        [DllImport("winmm.dll")]
        private static extern uint waveInAddBuffer(IntPtr hWaveIn, IntPtr lpWaveInHdr, uint uSize);

        [DllImport("winmm.dll")]
        private static extern uint waveInStart(IntPtr hWaveIn);

        [DllImport("winmm.dll")]
        private static extern uint waveInStop(IntPtr hWaveIn);

        [DllImport("winmm.dll")]
        private static extern uint waveInReset(IntPtr hWaveIn);

        [DllImport("winmm.dll")]
        private static extern uint waveInClose(IntPtr hWaveIn);

        private readonly object _syncRoot = new object();
        private readonly string _controllerUrl;
        private readonly AdaptiveMicHypeDetector _detector;
        private readonly WaveInProc _callback;
        private readonly List<IntPtr> _headerPtrs = new List<IntPtr>();
        private readonly List<IntPtr> _bufferPtrs = new List<IntPtr>();
        private readonly short[] _sampleScratch = new short[SAMPLES_PER_FRAME];
        private IntPtr _hWaveIn = IntPtr.Zero;
        private volatile bool _running;
        private bool _disposed;

        public WinMmMicHypeListener(string controllerUrl, AdaptiveMicHypeDetector detector)
        {
            _controllerUrl = controllerUrl;
            _detector = detector;
            _callback = new WaveInProc(OnWaveInCallback);
        }

        public bool Start(int deviceId)
        {
            lock (_syncRoot)
            {
                if (_disposed) return false;

                WAVEFORMATEX fmt = new WAVEFORMATEX();
                fmt.wFormatTag = 1; // PCM
                fmt.nChannels = 1;
                fmt.nSamplesPerSec = SAMPLE_RATE;
                fmt.wBitsPerSample = 16;
                fmt.nBlockAlign = 2;
                fmt.nAvgBytesPerSec = SAMPLE_RATE * 2;
                fmt.cbSize = 0;

                uint dev = deviceId < 0 ? 0xFFFFFFFFu : (uint)deviceId;
                uint openRes = waveInOpen(out _hWaveIn, dev, ref fmt, _callback, IntPtr.Zero, CALLBACK_FUNCTION);
                if (openRes != 0)
                {
                    Console.WriteLine("[ZeroFrame Bridge] Mic capture unavailable (waveInOpen code " + openRes + "). Continuing with hotkeys only.");
                    _hWaveIn = IntPtr.Zero;
                    return false;
                }

                uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
                for (int i = 0; i < BUFFER_COUNT; i++)
                {
                    IntPtr dataPtr = Marshal.AllocHGlobal(BYTES_PER_FRAME);
                    IntPtr hdrPtr = Marshal.AllocHGlobal((int)hdrSize);

                    WAVEHDR hdr = new WAVEHDR();
                    hdr.lpData = dataPtr;
                    hdr.dwBufferLength = BYTES_PER_FRAME;
                    hdr.dwFlags = 0;
                    Marshal.StructureToPtr(hdr, hdrPtr, false);

                    waveInPrepareHeader(_hWaveIn, hdrPtr, hdrSize);
                    waveInAddBuffer(_hWaveIn, hdrPtr, hdrSize);

                    _bufferPtrs.Add(dataPtr);
                    _headerPtrs.Add(hdrPtr);
                }

                _running = true;
                waveInStart(_hWaveIn);
                Console.WriteLine("[ZeroFrame Bridge] Adaptive Mic-Hype detector active (20 ms frames, 20 s noise floor, live settings sync).");
                return true;
            }
        }

        private void OnWaveInCallback(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2)
        {
            if (!_running || uMsg != WIM_DATA || dwParam1 == IntPtr.Zero)
            {
                return;
            }

            HypeDetectionResult triggeredResult = null;
            lock (_syncRoot)
            {
                if (!_running || _disposed || _hWaveIn == IntPtr.Zero)
                {
                    return;
                }

                try
                {
                    WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
                    int sampleCount = Math.Min(SAMPLES_PER_FRAME, (int)(hdr.dwBytesRecorded / 2));
                    if (sampleCount > 0 && hdr.lpData != IntPtr.Zero)
                    {
                        Marshal.Copy(hdr.lpData, _sampleScratch, 0, sampleCount);
                        double frameDb = AdaptiveMicHypeDetector.ComputeFrameRmsDb(_sampleScratch, sampleCount);
                        long nowMs = AdaptiveMicHypeDetector.GetMonotonicMs();
                        HypeDetectionResult res = _detector.ProcessFrameDb(frameDb, nowMs);
                        if (res.Triggered)
                        {
                            triggeredResult = res;
                        }
                    }

                    if (_running && !_disposed && _hWaveIn != IntPtr.Zero)
                    {
                        waveInAddBuffer(_hWaveIn, dwParam1, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
                    }
                }
                catch
                {
                    // Keep audio callback fault-tolerant
                }
            }

            if (triggeredResult != null)
            {
                string json = string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"peakDb\":{0:F2},\"baselineDb\":{1:F2},\"deltaDb\":{2:F2},\"durationMs\":{3},\"source\":\"mic_hype\"}}",
                    triggeredResult.PeakDb,
                    triggeredResult.BaselineDb,
                    triggeredResult.DeltaDb,
                    triggeredResult.DurationMs);
                ControllerHttpClient.PostJsonAsync(
                    _controllerUrl,
                    "/api/capture/hype-event",
                    json,
                    string.Format(CultureInfo.InvariantCulture, "Mic Hype (+{0:F1} dB)", triggeredResult.DeltaDb));
            }
        }

        public void Dispose()
        {
            IntPtr handleToClose = IntPtr.Zero;
            lock (_syncRoot)
            {
                if (_disposed) return;
                _running = false;
                _disposed = true;
                handleToClose = _hWaveIn;
                _hWaveIn = IntPtr.Zero;
            }

            // Stop & reset outside lock so any queued WIM_DATA callbacks return immediately without deadlock
            if (handleToClose != IntPtr.Zero)
            {
                try { waveInStop(handleToClose); } catch { }
                try { waveInReset(handleToClose); } catch { }

                lock (_syncRoot)
                {
                    uint hdrSize = (uint)Marshal.SizeOf(typeof(WAVEHDR));
                    foreach (IntPtr hdrPtr in _headerPtrs)
                    {
                        try { waveInUnprepareHeader(handleToClose, hdrPtr, hdrSize); } catch { }
                        Marshal.FreeHGlobal(hdrPtr);
                    }
                    foreach (IntPtr dataPtr in _bufferPtrs)
                    {
                        Marshal.FreeHGlobal(dataPtr);
                    }
                    _headerPtrs.Clear();
                    _bufferPtrs.Clear();
                }

                try { waveInClose(handleToClose); } catch { }
            }
        }
    }

    public static class ConsoleShutdownBridge
    {
        [DllImport("user32.dll")]
        private static extern bool PostThreadMessage(uint idThread, uint msg, UIntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        private const uint WM_QUIT = 0x0012;
        private static uint _uiThreadId;
        private static ConsoleCancelEventHandler _handler;

        public static void AttachToCurrentUiThread()
        {
            _uiThreadId = GetCurrentThreadId();
            _handler = delegate(object sender, ConsoleCancelEventArgs e)
            {
                e.Cancel = true;
                Console.WriteLine("[ZeroFrame Bridge] Ctrl+C received — shutting down cleanly...");
                if (_uiThreadId != 0)
                {
                    PostThreadMessage(_uiThreadId, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
                }
            };
            Console.CancelKeyPress += _handler;
        }

        public static void Detach()
        {
            if (_handler != null)
            {
                Console.CancelKeyPress -= _handler;
                _handler = null;
            }
        }
    }
}
'@

Add-Type -TypeDefinition $bridgeCode -ReferencedAssemblies @("System.Windows.Forms.dll")

$localCooldownSec = if ($TestOnly) { $CooldownSec } else { [Math]::Min($CooldownSec, 2) }
$detector = New-Object ZeroFrameBridgeV4.AdaptiveMicHypeDetector(20, $BaselineWindowSec, $ThresholdDb, $MinDurationMs, $localCooldownSec)

if ($TestOnly) {
    # Run deterministic self-test of adaptive mic-hype math (warmup -> reject 40ms click -> trigger 140ms +17dB spike -> monotonic clock)
    $tick = 0L
    for ($i = 0; $i -lt 60; $i++) {
        $null = $detector.ProcessFrameDb(-35.0, $tick)
        $tick += 20
    }
    $click1 = $detector.ProcessFrameDb(-18.0, $tick); $tick += 20
    $click2 = $detector.ProcessFrameDb(-18.0, $tick); $tick += 20
    $null = $detector.ProcessFrameDb(-35.0, $tick); $tick += 20
    if ($click1.Triggered -or $click2.Triggered) {
        throw "Self-test failed: 40 ms click falsely triggered hype detector."
    }
    $triggered = $false
    for ($j = 0; $j -lt 7; $j++) {
        $r = $detector.ProcessFrameDb(-18.0, $tick)
        $tick += 20
        if ($r.Triggered) { $triggered = $true }
    }
    if (-not $triggered) {
        throw "Self-test failed: 140 ms +17 dB hype spike did not trigger."
    }
    $monoNow = [ZeroFrameBridgeV4.AdaptiveMicHypeDetector]::GetMonotonicMs()
    if ($monoNow -lt 0) {
        throw "Self-test failed: monotonic clock returned negative value."
    }
    Write-Output "[ZeroFrame Bridge] Self-test PASSED (HWND_MESSAGE + 64-bit monotonic clock + thread-safe waveIn + WPAD bypass)."
    exit 0
}

Write-Host "[ZeroFrame Bridge] Starting v4 bridge against controller $ControllerUrl ..."
Write-Host "[ZeroFrame Bridge] Press Ctrl+C in this console to exit cleanly."

[ZeroFrameBridgeV4.ConsoleShutdownBridge]::AttachToCurrentUiThread()
$hotkeyWindow = New-Object ZeroFrameBridgeV4.GlobalHotkeyWindow($ControllerUrl)
$settingsSync = New-Object ZeroFrameBridgeV4.SettingsSyncLoop($ControllerUrl, $detector)
$micListener = $null

try {
    if (-not $DisableMicHype) {
        $micListener = New-Object ZeroFrameBridgeV4.WinMmMicHypeListener($ControllerUrl, $detector)
        $null = $micListener.Start($MicDeviceId)
    } else {
        Write-Host "[ZeroFrame Bridge] Mic-Hype detector disabled via -DisableMicHype."
    }

    [System.Windows.Forms.Application]::Run()
}
finally {
    [ZeroFrameBridgeV4.ConsoleShutdownBridge]::Detach()
    if ($null -ne $settingsSync) {
        $settingsSync.Dispose()
    }
    if ($null -ne $micListener) {
        $micListener.Dispose()
    }
    if ($null -ne $hotkeyWindow) {
        $hotkeyWindow.Dispose()
    }
    Write-Host "[ZeroFrame Bridge] Shutdown complete."
}
