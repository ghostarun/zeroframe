using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;

namespace ZeroFrameDesktop;

/// <summary>
/// How the widget looks. Compose() is the only place that knows the order and the heights: without a Graphics it only
/// measures, so the window can never be higher or lower than what is drawn in it.
/// </summary>
internal sealed partial class ZeroFrameMonitorWidget
{
    // The colours of ZeroFrame 10 (studio/src/next/next.css).
    private static readonly Color ColBg = Color.FromArgb(15, 17, 18);
    private static readonly Color ColText = Color.FromArgb(245, 241, 232);
    private static readonly Color ColMuted = Color.FromArgb(189, 185, 176);
    private static readonly Color ColFaint = Color.FromArgb(138, 135, 127);
    private static readonly Color ColButton = Color.FromArgb(52, 54, 55);
    private static readonly Color ColButtonHover = Color.FromArgb(72, 74, 75);
    private static readonly Color ColTrack = Color.FromArgb(46, 48, 49);
    private static readonly Color ColAccent = Color.FromArgb(242, 164, 116);
    private static readonly Color ColOnAccent = Color.FromArgb(26, 16, 8);
    private static readonly Color ColRec = Color.FromArgb(255, 95, 76);
    private static readonly Color ColGood = Color.FromArgb(163, 217, 164);
    private static readonly Color ColWarn = Color.FromArgb(238, 201, 122);
    private static readonly Color ColProblem = Color.FromArgb(140, 42, 34);
    private static readonly Color ColProblemHover = Color.FromArgb(166, 52, 42);

    // In pixels: points would be scaled a second time by OnPaint.
    private readonly Font _fTitle = new("Segoe UI Semibold", 15f, FontStyle.Regular, GraphicsUnit.Pixel);
    private readonly Font _fBody = new("Segoe UI", 13f, FontStyle.Regular, GraphicsUnit.Pixel);
    private readonly Font _fNote = new("Segoe UI", 12f, FontStyle.Regular, GraphicsUnit.Pixel);
    private readonly Font _fHero = new("Bahnschrift SemiBold", 36f, FontStyle.Regular, GraphicsUnit.Pixel);

    private const int Pad = 18;
    private const string Unknown = "–";

    private int WidgetWidth => _prefs.CompactMode ? 272 : 344;

    /// <summary>The switches under "More" are open.</summary>
    private bool _more;
    private int? _topBeforeMore;

    private int ComputeDesiredHeight() => Compose(null);

    private void DisposeLook()
    {
        _fTitle.Dispose();
        _fBody.Dispose();
        _fNote.Dispose();
        _fHero.Dispose();
    }

    private void ToggleMore()
    {
        _more = !_more;
        var screen = Screen.FromControl(this);
        if (_more) _topBeforeMore = Top;
        FitToScreen(screen);
        // Opened near the bottom of the screen it moves up, and back down when it is closed again.
        int lowest = Math.Max(screen.WorkingArea.Top, screen.WorkingArea.Bottom - Height);
        Top = Math.Min(!_more && _topBeforeMore is int before ? before : Top, lowest);
        if (!_more) _topBeforeMore = null;
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.Clear(ColBg);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        g.ScaleTransform(_scale, _scale); // everything below is in 100 % units
        _hitboxes.Clear();
        Compose(g);
    }

    private int Compose(Graphics? g)
    {
        int w = WidgetWidth - Pad * 2;
        int y = Header(g, 16, w);
        y = Status(g, y, w);

        bool measures = !IsZeroImpact();
        if (measures && (_prefs.CompactMode || _prefs.ShowFpsGraph)) y = FpsPart(g, y + 12, w);
        if (!_prefs.CompactMode)
        {
            if (_prefs.ShowAudioMeters) y = SoundPart(g, y + 14, w);
            if (_prefs.ShowCaptureStats || _prefs.ShowSessionStrip) y += 10;
            if (_prefs.ShowCaptureStats) y = RecordingPart(g, y, w);
            if (_prefs.ShowSessionStrip) y = LibraryPart(g, y, w);
        }
        else if (!measures)
        {
            y = InfoRow(g, y + 8, w, "Clips", ClipCount(), ColText);
        }

        if (_prefs.ShowQuickActions)
        {
            y = Buttons(g, y + 14, w);
            if (_more) y = MorePart(g, y + 12, w);
            y = Footer(g, y + 6, w);
            return y + 8;
        }
        return y + 16;
    }

    // ─── Parts ──────────────────────────────────────────────────────────

    private int Header(Graphics? g, int y, int w)
    {
        if (g == null) return y + 22;

        string label = _snap.StatusLabel;
        if (_snap.StatusTone == "recording" && _snap.RecordingActive)
        {
            label = "Recording";
            if (_snap.RecordingSinceUtc is DateTime since) label += "  " + Clock(DateTime.UtcNow - since);
        }
        else if (label == "NOT RECORDING")
        {
            label = "Not recording";
        }
        Color led = _snap.StatusTone switch
        {
            "recording" or "problem" => ColRec,
            "waiting" => ColGood,
            _ => ColFaint
        };
        using (var dot = new SolidBrush(led)) g.FillEllipse(dot, Pad, y + 6, 10, 10);

        int right = Pad + w;
        IconButton(g, new Rectangle(right - 20, y - 1, 24, 24), "hide");
        right -= 26;
        if (_cachedScreenCount > 1)
        {
            IconButton(g, new Rectangle(right - 20, y - 1, 24, 24), "next_monitor");
            right -= 26;
        }
        Say(g, label, _fTitle, ColText, new Rectangle(Pad + 18, y, right - Pad - 18, 22));
        return y + 22;
    }

    /// <summary>One quiet line about the game. When something is wrong it becomes a banner that can be clicked.</summary>
    private int Status(Graphics? g, int y, int w)
    {
        bool answer = DateTime.UtcNow < _statusFeedbackUntilUtc && !string.IsNullOrEmpty(_statusFeedbackText);
        if (!HasStatusBanner)
        {
            y += 4;
            if (g != null)
            {
                _statusRect = new Rectangle(Pad, y, w, 18);
                Say(g, answer ? _statusFeedbackText! : GameLine(), _fBody, ColMuted, _statusRect);
            }
            y += 18;
        }
        else
        {
            y += 10;
            if (g != null)
            {
                _statusRect = new Rectangle(Pad, y, w, 58);
                _hitboxes.Add((_statusRect, "status_action"));
                bool over = _hoveredAction == "status_action";
                bool bad = _snap.StatusTone == "problem" || IsCaptureFrozen;
                Fill(g, _statusRect, 6, bad ? (over ? ColProblemHover : ColProblem) : (over ? ColButtonHover : ColButton));
                using var ink = new SolidBrush(ColText);
                using var lines = new StringFormat(StringFormatFlags.LineLimit)
                {
                    LineAlignment = StringAlignment.Center,
                    Trimming = StringTrimming.EllipsisWord
                };
                g.DrawString(answer ? _statusFeedbackText : StatusSentence(), _fNote, ink, Rectangle.Inflate(_statusRect, -10, -3), lines);
            }
            y += 58;
        }

        if (HasActiveInactivityBanner())
        {
            y += 8;
            if (g != null)
            {
                long left = _snap.InactivityKickEpoch!.Value - DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                var rect = new Rectangle(Pad, y, w, 34);
                Fill(g, rect, 6, ColRec);
                Say(g, $"Move in your game: kick in {Math.Max(0, left)} s", _fTitle, ColOnAccent, rect, StringAlignment.Center);
            }
            y += 34;
        }
        return y;
    }

    private int FpsPart(Graphics? g, int y, int w)
    {
        bool old = _snap.Rtss == null && _lastRtss != null && !string.IsNullOrEmpty(_snap.ActiveProcess)
            && (DateTime.UtcNow - _lastRtssAtUtc).TotalMinutes < 5;
        var reading = _snap.Rtss ?? (old ? _lastRtss : null);
        // Windows asks in a window of its own, so never over a game.
        bool canAllow = reading == null && FpsPermission.Missing && string.IsNullOrEmpty(_snap.ActiveProcess);
        string? note = FpsNote(out bool warn);
        int h = 42 + (_prefs.CompactMode ? 0 : 48) + (note != null ? 20 : 0);
        if (g == null) return y + h;

        double fps = reading?.Fps ?? 0;
        string hero = fps > 0.1 ? $"{fps:F0}" : Unknown;
        Say(g, hero, _fHero, old ? ColFaint : ColText, new Rectangle(Pad - 3, y, 120, 42));
        int at = Pad + (int)Math.Ceiling(Wide(g, hero, _fHero)) + 4;
        Say(g, old ? "FPS before" : "FPS", _fBody, ColMuted, new Rectangle(at, y + 15, 90, 20));

        if (canAllow)
        {
            TextButton(g, new Rectangle(Pad + w - 92, y + 7, 92, 28), "Allow FPS", null, "allow_fps");
        }
        else if (_history.Count > 1)
        {
            var sorted = _history.Select(s => s.Fps).OrderBy(v => v).ToArray();
            int x = Pad + w - 130;
            Say(g, $"Average {_history.Average(s => s.Fps):F0}", _fNote, ColMuted, new Rectangle(x, y + 5, 130, 17), StringAlignment.Far);
            Say(g, $"Slowest 5 % {sorted[(int)Math.Floor(sorted.Length * 0.05)]:F0}", _fNote, ColMuted, new Rectangle(x, y + 21, 130, 17), StringAlignment.Far);
        }
        y += 42;
        if (!_prefs.CompactMode)
        {
            Curve(g, new Rectangle(Pad, y + 6, w, 40));
            y += 48;
        }
        if (note != null)
        {
            Say(g, note, _fNote, warn ? ColWarn : ColFaint, new Rectangle(Pad, y + 2, w, 18));
            y += 20;
        }
        return y;
    }

    /// <summary>Only when there is something to say: what recording costs, or why there are no FPS.</summary>
    private string? FpsNote(out bool warn)
    {
        warn = false;
        if (_snap.RtssOw2Conflict && !HasStatusBanner)
        {
            warn = true;
            return _prefs.CompactMode ? "Close RTSS" : "RTSS is not needed and can freeze Overwatch.";
        }
        if (_snap.Rtss == null && !FpsPermission.Granted)
        {
            warn = true;
            return FpsPermission.SignOutNeeded ? "Sign out of Windows once to see the FPS"
                : string.IsNullOrEmpty(_snap.ActiveProcess) ? "Windows asks once before FPS can be read"
                : "FPS: press “Allow FPS” here after your game";
        }
        if (_prefs.CompactMode) return null;
        var on = _history.Where(s => s.RecordingActive).Select(s => s.Fps).ToList();
        var off = _history.Where(s => !s.RecordingActive).Select(s => s.Fps).ToList();
        return on.Count >= 2 && off.Count >= 2 ? $"Recording {on.Average():F0} FPS, without {off.Average():F0}" : null;
    }

    /// <summary>The last minutes: in the accent colour while recording, grey without.</summary>
    private void Curve(Graphics g, Rectangle plot)
    {
        if (_history.Count < 2)
        {
            using var pen = new Pen(ColTrack, 1.5f);
            g.DrawLine(pen, plot.Left, plot.Bottom - 1, plot.Right, plot.Bottom - 1);
            return;
        }
        double low = Math.Max(0, _history.Min(s => s.Fps) * 0.9);
        double span = Math.Max(20, _history.Max(s => s.Fps) * 1.05 - low);
        float step = plot.Width / (float)(HistoryCapacity - 1);
        int first = HistoryCapacity - _history.Count;
        PointF At(int i) => new(plot.Left + (first + i) * step, plot.Bottom - 1 - (float)((_history[i].Fps - low) / span) * (plot.Height - 2));

        for (int from = 0; from < _history.Count - 1;)
        {
            bool rec = _history[from + 1].RecordingActive;
            int to = from + 1;
            while (to < _history.Count - 1 && _history[to + 1].RecordingActive == rec) to++;
            var line = Enumerable.Range(from, to - from + 1).Select(At).ToArray();
            Color col = rec ? ColAccent : ColFaint;
            using var area = new SolidBrush(Color.FromArgb(28, col));
            g.FillPolygon(area, [.. line, new PointF(line[^1].X, plot.Bottom), new PointF(line[0].X, plot.Bottom)]);
            using var pen = new Pen(col, 1.8f) { LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round };
            g.DrawLines(pen, line);
            from = to;
        }
    }

    private int SoundPart(Graphics? g, int y, int w)
    {
        if (g == null) return y + 30;
        var tracks = _snap.AudioTracks.Count > 0
            ? _snap.AudioTracks.Take(3).ToList()
            : new[] { "Game", "Discord", "Mic" }.Select(n => new AudioTrackLevel { Name = n, PeakDb = double.NaN }).ToList();
        const int gap = 14;
        int each = (w - gap * (tracks.Count - 1)) / tracks.Count;
        for (int i = 0; i < tracks.Count; i++)
        {
            int x = Pad + i * (each + gap);
            double db = tracks[i].PeakDb;
            bool heard = !double.IsNaN(db) && db > -75;
            Say(g, tracks[i].Name, _fNote, heard ? ColMuted : ColFaint, new Rectangle(x, y, each, 17));
            var bar = new Rectangle(x, y + 22, each, 6);
            Fill(g, bar, 3, ColTrack);
            int filled = heard ? (int)Math.Round(each * Math.Clamp((db + 80) / 80, 0, 1)) : 0;
            if (filled >= 6) Fill(g, bar with { Width = filled }, 3, db > -6 ? ColRec : ColAccent);
        }
        return y + 30;
    }

    private int RecordingPart(Graphics? g, int y, int w)
    {
        double lag = Math.Max(_snap.RenderLagPct, _snap.EncodeLagPct);
        bool slow = _snap.ObsLagKnown && lag >= 1.0;
        string text = !_snap.ObsConnected
            ? "Not connected"
            : _snap.ObsFps < 0.1
                ? "Connected"
                : $"{_snap.ObsFps:F0} per second" + (slow ? $", {lag:F1} % lost" : "");
        y = InfoRow(g, y, w, "Picture", text, slow || !_snap.ObsConnected ? ColWarn : ColText);

        var (samples, drops, _, logs) = _perfLogger.GetCompactStats();
        if (logs && !IsZeroImpact()) y = InfoRow(g, y, w, "FPS history", drops > 0 ? $"{drops} {(drops == 1 ? "drop" : "drops")}" : samples > 0 ? "No drops" : "Waiting", drops > 0 ? ColWarn : ColText);
        return y;
    }

    private int LibraryPart(Graphics? g, int y, int w)
    {
        y = InfoRow(g, y, w, "Clips", ClipCount(), ColText);
        bool full = _snap.StorageKnown && _snap.UsedGb >= _snap.MaxStorageGb;
        y = InfoRow(g, y, w, "Storage", _snap.StorageKnown ? $"{_snap.UsedGb:F0} of {_snap.MaxStorageGb:F0} GB" : Unknown, full ? ColWarn : ColText);
        if (_snap.LastVocalAtUtc is DateTime heard && (DateTime.UtcNow - heard).TotalSeconds < 45 && !string.IsNullOrWhiteSpace(_snap.LastVocalLabel))
        {
            return InfoRow(g, y, w, "Heard", _snap.LastVocalLabel!, ColAccent);
        }
        return string.IsNullOrWhiteSpace(_snap.LatestClipTitle) ? y : InfoRow(g, y, w, "Last clip", _snap.LatestClipTitle!, ColText);
    }

    private int Buttons(Graphics? g, int y, int w)
    {
        if (g == null) return y + 36;
        var keys = _telemetry.Hotkeys;
        const int gap = 8;
        int each = (w - gap * 2) / 3;
        TextButton(g, new Rectangle(Pad, y, each, 36), _snap.RecordingActive ? "Stop" : "Record", keys.Record, "toggle_rec");
        TextButton(g, new Rectangle(Pad + each + gap, y, each, 36), "Clip", keys.Clip, "save_replay");
        TextButton(g, new Rectangle(Pad + (each + gap) * 2, y, each, 36), "Mark", keys.Bookmark, "bookmark");
        return y + 36;
    }

    private int MorePart(Graphics? g, int y, int w)
    {
        bool on = _snap.ControllerOnline; // without an answer the state of these switches is not known
        y = ChoiceRow(g, y, w, "Records", on ? ModeName(_snap.CaptureMode) : Unknown, "cycle_clip_mode");
        y = ChoiceRow(g, y, w, "Quality", !on ? Unknown : _snap.QualityPreset switch
        {
            "balanced" => "Balanced",
            "high" => "High",
            "compact" => "Compact",
            "low" => "Low",
            _ => "Ultra-light"
        }, "cycle_quality");
        y = ChoiceRow(g, y, w, "Measures", _prefs.TelemetryMode switch
        {
            "zero_impact" => _snap.DiagnosticWatchActive ? "Watching now" : "Recording only",
            "live_metrics" => "Live FPS",
            _ => "Live FPS and history"
        }, "cycle_fps");
        bool cam = _snap.WebcamActuallyActive && _snap.ObsConnected;
        y = SwitchRow(g, y, w, "Webcam", _camTogglePending ? "…" : cam ? "On air" : on && _snap.WebcamEnabled ? "Ready" : null, on ? cam || _snap.WebcamEnabled : null, "toggle_cam");
        y = SwitchRow(g, y, w, "Max-FPS mode", null, on ? _snap.UltraGamingMode : null, "toggle_ultra");
        y = SwitchRow(g, y, w, "Phone alerts", null, on ? _snap.AlertMasterEnabled && _snap.NtfyEnabled : null, "toggle_ntfy");
        y = SwitchRow(g, y, w, "Discord alerts", null, on ? _snap.AlertMasterEnabled && _snap.DiscordEnabled : null, "toggle_discord");
        return SwitchRow(g, y, w, "FPS test, OBS closed", null, _telemetry.FpsTestActive, "toggle_fps_test");
    }

    private int Footer(Graphics? g, int y, int w)
    {
        if (g == null) return y + 28;
        LinkText(g, new Rectangle(Pad, y, 60, 28), _more ? "Less" : "More", "toggle_more", StringAlignment.Near);
        LinkText(g, new Rectangle(Pad + w - 120, y, 120, 28), "Open ZeroFrame", "open_studio", StringAlignment.Far);
        return y + 28;
    }

    // ─── Pieces ─────────────────────────────────────────────────────────

    private int InfoRow(Graphics? g, int y, int w, string name, string value, Color ink)
    {
        if (g != null)
        {
            Say(g, name, _fBody, ColMuted, new Rectangle(Pad, y, 90, 24));
            Say(g, value, _fBody, ink, new Rectangle(Pad + 90, y, w - 90, 24), StringAlignment.Far);
        }
        return y + 24;
    }

    private bool OverRow(Graphics g, int y, int w, string action)
    {
        var row = new Rectangle(Pad - 8, y, w + 16, 30);
        _hitboxes.Add((row, action));
        bool over = _hoveredAction == action;
        if (over) Fill(g, row, 6, ColTrack);
        return over;
    }

    private int ChoiceRow(Graphics? g, int y, int w, string name, string value, string action)
    {
        if (g != null)
        {
            bool over = OverRow(g, y, w, action);
            Say(g, name, _fBody, ColMuted, new Rectangle(Pad, y, 90, 30));
            Say(g, value, _fBody, ColText, new Rectangle(Pad + 80, y, w - 94, 30), StringAlignment.Far);
            using var pen = new Pen(over ? ColText : ColFaint, 1.5f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round };
            int x = Pad + w - 6;
            g.DrawLines(pen, new[] { new PointF(x, y + 11), new PointF(x + 4, y + 15), new PointF(x, y + 19) });
        }
        return y + 30;
    }

    /// <param name="on">Null: not known.</param>
    private int SwitchRow(Graphics? g, int y, int w, string name, string? extra, bool? on, string action)
    {
        if (g != null)
        {
            OverRow(g, y, w, action);
            Say(g, name, _fBody, ColMuted, new Rectangle(Pad, y, w - 40, 30));
            if (extra != null) Say(g, extra, _fNote, ColMuted, new Rectangle(Pad + w - 130, y, 88, 30), StringAlignment.Far);
            var body = new Rectangle(Pad + w - 32, y + 6, 32, 18);
            Fill(g, body, 9, on == true ? ColAccent : ColButton);
            if (on != null)
            {
                using var knob = new SolidBrush(on == true ? ColOnAccent : ColMuted);
                g.FillEllipse(knob, on == true ? body.Right - 15 : body.Left + 3, body.Top + 3, 12, 12);
            }
        }
        return y + 30;
    }

    private void TextButton(Graphics g, Rectangle rect, string label, string? key, string action)
    {
        _hitboxes.Add((rect, action));
        Fill(g, rect, 6, _hoveredAction == action ? ColButtonHover : ColButton);
        float labelW = Wide(g, label, _fBody);
        float keyW = string.IsNullOrWhiteSpace(key) ? 0 : Wide(g, key!, _fNote) + 6;
        if (keyW == 0 || labelW + keyW > rect.Width - 12)
        {
            Say(g, label, _fBody, ColText, rect, StringAlignment.Center);
            return;
        }
        int x = rect.X + (int)((rect.Width - labelW - keyW) / 2);
        Say(g, label, _fBody, ColText, new Rectangle(x, rect.Y, (int)labelW + 6, rect.Height));
        Say(g, key!, _fNote, ColMuted, new Rectangle(x + (int)labelW + 6, rect.Y + 1, (int)keyW + 6, rect.Height));
    }

    private void LinkText(Graphics g, Rectangle rect, string label, string action, StringAlignment side)
    {
        _hitboxes.Add((rect, action));
        Say(g, label, _fNote, _hoveredAction == action ? ColText : ColMuted, rect, side);
    }

    private void IconButton(Graphics g, Rectangle rect, string action)
    {
        _hitboxes.Add((rect, action));
        bool over = _hoveredAction == action;
        if (over) Fill(g, rect, 6, ColTrack);
        using var pen = new Pen(over ? ColText : ColFaint, 1.5f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round };
        float x = rect.X + rect.Width / 2f, y = rect.Y + rect.Height / 2f;
        if (action == "hide")
        {
            g.DrawLine(pen, x - 4, y - 4, x + 4, y + 4);
            g.DrawLine(pen, x + 4, y - 4, x - 4, y + 4);
            return;
        }
        // To the other screen: one arrow each way.
        g.DrawLine(pen, x - 6, y - 3, x + 6, y - 3);
        g.DrawLines(pen, new[] { new PointF(x + 3, y - 6), new PointF(x + 6, y - 3), new PointF(x + 3, y) });
        g.DrawLine(pen, x - 6, y + 4, x + 6, y + 4);
        g.DrawLines(pen, new[] { new PointF(x - 3, y + 1), new PointF(x - 6, y + 4), new PointF(x - 3, y + 7) });
    }

    private static void Fill(Graphics g, Rectangle rect, int radius, Color color)
    {
        using var brush = new SolidBrush(color);
        using var path = CreateRoundedRect(rect, radius);
        g.FillPath(brush, path);
    }

    private static float Wide(Graphics g, string text, Font font) =>
        g.MeasureString(text, font, PointF.Empty, StringFormat.GenericTypographic).Width;

    /// <summary>Text in one line, cut with "…" when it is too long.</summary>
    private static void Say(Graphics g, string text, Font font, Color color, Rectangle rect, StringAlignment side = StringAlignment.Near)
    {
        using var brush = new SolidBrush(color);
        using var line = new StringFormat(StringFormat.GenericTypographic)
        {
            Alignment = side,
            LineAlignment = StringAlignment.Center,
            Trimming = StringTrimming.EllipsisCharacter
        };
        line.FormatFlags |= StringFormatFlags.NoWrap;
        g.DrawString(text, font, brush, rect, line);
    }

    // ─── Words ──────────────────────────────────────────────────────────

    private string ClipCount() => !_snap.ControllerOnline
        ? Unknown
        : _snap.SessionClips > 0 ? $"{_snap.SessionClips} new, {_snap.TotalClips} in all" : $"{_snap.TotalClips}";

    /// <summary>The clock only moves on when ZeroFrame is asked again; in the quiet mode that is every few seconds.</summary>
    private string Clock(TimeSpan t)
    {
        if (t < TimeSpan.Zero) t = TimeSpan.Zero;
        return IsZeroImpact() ? $"{(int)t.TotalMinutes} min" : $"{(int)t.TotalMinutes}:{t.Seconds:D2}";
    }

    /// <summary>The game and what happens in it, or without a game what ZeroFrame is doing.</summary>
    private string GameLine()
    {
        if (string.IsNullOrWhiteSpace(_snap.ActiveProcess)) return StatusSentence();
        string game = GameName();
        // Only a search the controller has seen gets a clock; plain menus never do.
        bool queue = _snap.MatchState == "menu_or_queue" && string.Equals(_snap.QueuePhase, "searching", StringComparison.OrdinalIgnoreCase);
        // While recording the clock is in the line above. None when nobody knows when the match began (recording stopped by the player).
        DateTime? since = _snap.MatchState == "in_match" ? (_snap.RecordingActive ? null : _snap.MatchStartedUtc) : queue ? _snap.QueueStartedUtc ?? _stateStartedUtc : null;
        string clock = since is DateTime s ? ", " + Clock(DateTime.UtcNow - s) : "";
        return _snap.MatchState switch
        {
            "in_match" => $"{game}, in a match{clock}",
            "match_ending" => $"{game}, match over",
            "practice_range" => $"{game}, practice",
            "menu_or_queue" => queue ? $"{game}, in the queue{clock}" : $"{game}, in the menu",
            _ => game
        };
    }

    /// <summary>The same names as in Studio.</summary>
    private static string ModeName(string mode) => mode switch
    {
        "full_match" => "Every match",
        "session_continuous" => "Whole sessions",
        _ => "Only clips"
    };
}
