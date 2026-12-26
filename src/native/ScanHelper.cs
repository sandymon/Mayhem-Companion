// A small helper for Mayhem Companion. Finds the League window, copies one strip of the
// screen, scales it down and reads it with the text recognition built into Windows, all in
// memory. It only looks at the screen: it never opens or touches the game's process.
//
// One command per line on stdin, one JSON line per command on stdout, in order. Exits when
// stdin closes, so it can't outlive the app.
//
//   game fx fy fw fh width        -> read part of the game's window (fractions of the window)
//   scan x y w h width            -> read a rectangle of the screen (physical pixels)
//   file fx fy fw fh width path   -> read part of an image file, for tests
//   save path                     -> the strip that was read last, as a PNG
//   behind hwnd                   -> put the app's own window right under the one in front
//   stats                         -> { ok, scans, cpuMs, privateMB, workingSetMB, gdi, handles }
//   exit
//
// Reply: { ok, lines: [{ text, x, y, w, h }], blank, ms }, in pixels of the screen (or file).
// "game" adds { found, foreground, window: { x, y, w, h } }.
//
// Without being asked it also writes { event: "focus", window: "game" | "client" | "other", game }
// when League comes to the front or leaves it, or the game's window moves, opens or closes.
// game: { x, y, w, h }, null when there is no game window, left out while it is minimized.
// While the game is in front: { event: "key", key: "Ctrl+X" | "Ctrl+Z" | "Alt+Shift+A" }. The usual
// global shortcuts don't arrive while the game has the keyboard. Only these three are looked
// at, nothing else that is typed is kept or passed on, and the game still gets every key.
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

static class ScanHelper
{
    [MTAThread]
    static int Main()
    {
        var utf8 = new UTF8Encoding(false);
        var input = new StreamReader(Console.OpenStandardInput(), utf8);
        var output = new StreamWriter(Console.OpenStandardOutput(), utf8);
        output.NewLine = "\n";
        output.AutoFlush = true;
        try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { } // manifest already does it

        Reader reader;
        try { reader = new Reader(); }
        catch (Exception e)
        {
            output.WriteLine("{\"ready\":false,\"error\":" + Json(e.Message) + "}");
            return 1;
        }
        using (reader)
        {
            output.WriteLine("{\"ready\":true,\"language\":" + Json(reader.Language) + "}");
            var focus = new Thread(() => WatchFocus(output)) { IsBackground = true };
            focus.Start();
            string line;
            while ((line = input.ReadLine()) != null)
            {
                line = line.Trim();
                if (line == "exit") break;
                string reply;
                try { reply = Handle(reader, line); }
                catch (Exception e)
                {
                    var agg = e as AggregateException;
                    if (agg != null && agg.InnerException != null) e = agg.InnerException;
                    reply = "{\"ok\":false,\"error\":" + Json(e.Message) + "}";
                }
                try { lock (output) output.WriteLine(reply); } catch (IOException) { break; } // the app is gone
            }
        }
        return 0;
    }

    // Windows calls back when another window comes to the front. The game's window can come up
    // before it has its title, so it is also checked every second.
    static void WatchFocus(StreamWriter output)
    {
        string last = null;
        IntPtr sink = Native.CreateWindowExW(0, "Static", "", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); // gets messages only
        bool listening = false;
        Action report = () =>
        {
            GameWindow g = GameWindow.Find();
            string front = GameWindow.InFront();
            if ((front == "game") != listening) { listening = !listening; Native.ListenToKeys(listening, sink); }
            string now = "\"" + front + "\"" + (g.Minimized ? "" : ",\"game\":" + (g.Found ? g.Rect() : "null"));
            if (now == last) return;
            last = now;
            try { lock (output) output.WriteLine("{\"event\":\"focus\",\"window\":" + now + "}"); } catch (IOException) { }
        };
        Native.WinEventProc onChange = (hook, ev, hwnd, obj, child, thread, time) => report();
        Native.SetWinEventHook(3, 3, IntPtr.Zero, onChange, 0, 0, 0); // EVENT_SYSTEM_FOREGROUND, out of context
        Native.SetTimer(IntPtr.Zero, IntPtr.Zero, 1000, IntPtr.Zero);
        report();
        int held = 0;
        Native.MSG msg;
        while (Native.GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            if (msg.Message == 0x113) { report(); continue; } // WM_TIMER
            if (msg.Message == 0xFF && listening) // WM_INPUT
            {
                string key = Shortcut(msg.L, ref held);
                if (key != null) try { lock (output) output.WriteLine("{\"event\":\"key\",\"key\":\"" + key + "\"}"); } catch (IOException) { }
            }
            Native.DispatchMessageW(ref msg);
        }
        GC.KeepAlive(onChange);
    }

    // One of the app's shortcuts, once per press: holding a key down repeats it.
    static string Shortcut(IntPtr input, ref int held)
    {
        Native.RAWKEY k;
        uint size = (uint)Marshal.SizeOf(typeof(Native.RAWKEY));
        if (Native.GetRawInputData(input, 0x10000003, out k, ref size, (uint)(8 + 2 * IntPtr.Size)) == uint.MaxValue || k.Type != 1) return null;
        if (k.VKey != 'X' && k.VKey != 'Z' && k.VKey != 'A') return null;
        if ((k.Flags & 1) != 0) { if (held == k.VKey) held = 0; return null; } // let go
        if (held == k.VKey) return null;
        held = k.VKey;
        bool ctrl = Native.GetAsyncKeyState(0x11) < 0, alt = Native.GetAsyncKeyState(0x12) < 0, shift = Native.GetAsyncKeyState(0x10) < 0;
        if (k.VKey == 'A') return alt && shift && !ctrl ? "Alt+Shift+A" : null;
        return ctrl && !alt && !shift ? "Ctrl+" + (char)k.VKey : null;
    }

    static string Handle(Reader r, string line)
    {
        int sp = line.IndexOf(' ');
        string cmd = sp < 0 ? line : line.Substring(0, sp);
        string rest = sp < 0 ? "" : line.Substring(sp + 1);
        switch (cmd)
        {
            case "scan":
            {
                double[] n = Numbers(rest, 5);
                return r.Scan((int)n[0], (int)n[1], (int)n[2], (int)n[3], (int)n[4], "");
            }
            case "game":
            {
                double[] n = Numbers(rest, 5);
                GameWindow g = GameWindow.Find();
                if (!g.Found || g.Minimized) return "{\"ok\":true,\"found\":false,\"minimized\":" + (g.Minimized ? "true" : "false") + ",\"lines\":[]}";
                return r.Scan(g.X + (int)Math.Round(g.W * n[0]), g.Y + (int)Math.Round(g.H * n[1]),
                    (int)Math.Round(g.W * n[2]), (int)Math.Round(g.H * n[3]), (int)n[4],
                    ",\"found\":true,\"foreground\":" + (g.Foreground ? "true" : "false")
                    + ",\"window\":" + g.Rect());
            }
            case "file":
            {
                string[] p = rest.Split(new[] { ' ' }, 6);
                if (p.Length != 6) throw new ArgumentException("file needs: fx fy fw fh width path");
                double[] n = Numbers(string.Join(" ", p, 0, 5), 5);
                return r.ScanFile(p[5], n);
            }
            case "save": r.Save(rest); return "{\"ok\":true}";
            case "behind": Behind(new IntPtr(long.Parse(rest, CultureInfo.InvariantCulture))); return "{\"ok\":true}";
            case "stats": return r.Stats();
            default: throw new ArgumentException("unknown command");
        }
    }

    // Nothing to do under a window that is always on top: the others are below it already.
    static void Behind(IntPtr hwnd)
    {
        IntPtr front = Native.GetForegroundWindow();
        if (front == IntPtr.Zero || front == hwnd || (Native.GetWindowLongW(front, -20) & 8) != 0) return; // WS_EX_TOPMOST
        Native.SetWindowPos(hwnd, front, 0, 0, 0, 0, 0x13); // no size, move or activation
    }

    static double[] Numbers(string s, int count)
    {
        string[] parts = s.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length != count) throw new ArgumentException("expected " + count + " numbers");
        var n = new double[count];
        for (int i = 0; i < count; i++)
        {
            if (!double.TryParse(parts[i], NumberStyles.Float, CultureInfo.InvariantCulture, out n[i])
                || double.IsNaN(n[i]) || Math.Abs(n[i]) > 1000000) throw new ArgumentException("bad number");
        }
        return n;
    }

    internal static string Json(string s)
    {
        var b = new StringBuilder("\"");
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < ' ' || c == '\u2028' || c == '\u2029') b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    internal static string Num(double d) { return d.ToString("0.##", CultureInfo.InvariantCulture); }
}

// The window of a running game, found by class and title only. The process is never opened.
struct GameWindow
{
    public bool Found, Foreground, Minimized;
    public int X, Y, W, H;

    static IntPtr Game() { return Native.FindWindowW("RiotWindowClass", "League of Legends (TM) Client"); }

    public string Rect() { return "{\"x\":" + X + ",\"y\":" + Y + ",\"w\":" + W + ",\"h\":" + H + "}"; }

    public static GameWindow Find()
    {
        var g = new GameWindow();
        IntPtr hwnd = Game();
        Native.RECT client;
        if (hwnd == IntPtr.Zero || !Native.GetClientRect(hwnd, out client)) return g;
        var origin = new Native.POINT();
        Native.ClientToScreen(hwnd, ref origin);
        g.Found = true;
        g.Foreground = Native.GetForegroundWindow() == hwnd;
        g.Minimized = Native.IsIconic(hwnd) || client.Right < 8 || client.Bottom < 8;
        g.X = origin.X; g.Y = origin.Y; g.W = client.Right; g.H = client.Bottom;
        return g;
    }

    public static string InFront()
    {
        IntPtr front = Native.GetForegroundWindow();
        if (front == IntPtr.Zero) return "other";
        if (front == Game()) return "game";
        return front == Native.FindWindowW("RCLIENT", "League of Legends") ? "client" : "other";
    }
}

// A top-down 32-bit bitmap GDI can draw into and we can read directly.
sealed class Surface : IDisposable
{
    public IntPtr Dc, Bits;
    IntPtr bitmap, old;
    public int W, H;

    public void Resize(int w, int h)
    {
        if (Dc != IntPtr.Zero && W == w && H == h) return;
        Dispose();
        var bi = new Native.BITMAPINFOHEADER { Size = 40, Width = w, Height = -h, Planes = 1, BitCount = 32 };
        Dc = Native.CreateCompatibleDC(IntPtr.Zero);
        if (Dc != IntPtr.Zero) bitmap = Native.CreateDIBSection(Dc, ref bi, 0, out Bits, IntPtr.Zero, 0);
        if (bitmap == IntPtr.Zero) { Dispose(); throw new InvalidOperationException("could not create the capture bitmap"); }
        old = Native.SelectObject(Dc, bitmap);
        W = w; H = h;
    }

    public void Dispose()
    {
        if (Dc != IntPtr.Zero && old != IntPtr.Zero) Native.SelectObject(Dc, old);
        if (bitmap != IntPtr.Zero) Native.DeleteObject(bitmap);
        if (Dc != IntPtr.Zero) Native.DeleteDC(Dc);
        Dc = Bits = bitmap = old = IntPtr.Zero;
        W = H = 0;
    }
}

sealed class Reader : IDisposable
{
    readonly OcrEngine engine;
    readonly Surface screen = new Surface();
    readonly Scaler scaler = new Scaler();
    SoftwareBitmap bitmap;   // reused while the size stays the same
    int scans;
    public string Language { get { return engine.RecognizerLanguage.LanguageTag; } }

    public Reader()
    {
        foreach (string tag in new[] { "en-US", "en-GB", "en" })
        {
            var lang = new Language(tag);
            if (OcrEngine.IsLanguageSupported(lang)) { engine = OcrEngine.TryCreateFromLanguage(lang); break; }
        }
        if (engine == null) engine = OcrEngine.TryCreateFromUserProfileLanguages();
        if (engine == null) throw new InvalidOperationException("No Windows OCR language is installed");
    }

    public unsafe string Scan(int x, int y, int w, int h, int width, string extra)
    {
        if (w < 8 || h < 8 || w > 16384 || h > 16384 || width < 8) throw new ArgumentException("bad rectangle");
        // Only the part that is on a monitor (a rectangle fully off screen is an error, not a black image).
        int vx = Native.GetSystemMetrics(76), vy = Native.GetSystemMetrics(77);
        if (x < vx || y < vy || x + w > vx + Native.GetSystemMetrics(78) || y + h > vy + Native.GetSystemMetrics(79))
            throw new ArgumentException("rectangle is not on the screen");

        long t0 = Stopwatch.GetTimestamp();
        screen.Resize(w, h);
        IntPtr desktop = Native.GetDC(IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new InvalidOperationException("no access to the screen");
        try
        {
            if (!Native.BitBlt(screen.Dc, 0, 0, w, h, desktop, x, y, 0x00CC0020)) // SRCCOPY
                throw new InvalidOperationException("screen capture failed (" + Marshal.GetLastWin32Error() + ")");
            Native.GdiFlush();
        }
        finally { Native.ReleaseDC(IntPtr.Zero, desktop); }
        long t1 = Stopwatch.GetTimestamp();
        return Read((byte*)screen.Bits, w, h, w * 4, x, y, width, Ms(t0, t1), extra);
    }

    // Decodes the file, then takes the same path as a screen capture.
    public unsafe string ScanFile(string path, double[] n)
    {
        long t0 = Stopwatch.GetTimestamp();
        using (var stream = new InMemoryRandomAccessStream())
        {
            using (var writer = new DataWriter(stream))
            {
                writer.WriteBytes(File.ReadAllBytes(path));
                Await(writer.StoreAsync());
                writer.DetachStream();
            }
            stream.Seek(0);
            BitmapDecoder decoder = Await(BitmapDecoder.CreateAsync(stream));
            using (SoftwareBitmap decoded = Await(decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore)))
            using (BitmapBuffer buffer = decoded.LockBuffer(BitmapBufferAccessMode.Read))
            using (IMemoryBufferReference memory = buffer.CreateReference())
            {
                BitmapPlaneDescription plane = buffer.GetPlaneDescription(0);
                int x = (int)Math.Round(plane.Width * n[0]), y = (int)Math.Round(plane.Height * n[1]);
                int w = (int)Math.Round(plane.Width * n[2]), h = (int)Math.Round(plane.Height * n[3]);
                if (x < 0 || y < 0 || w < 8 || h < 8 || x + w > plane.Width || y + h > plane.Height) throw new ArgumentException("bad rectangle");
                byte* src = Pointer(memory) + plane.StartIndex + (long)y * plane.Stride + x * 4;
                double ms = Ms(t0, Stopwatch.GetTimestamp());
                return Read(src, w, h, plane.Stride, x, y, (int)n[4], ms,
                    ",\"window\":{\"x\":0,\"y\":0,\"w\":" + plane.Width + ",\"h\":" + plane.Height + "}");
            }
        }
    }

    unsafe string Read(byte* src, int w, int h, int stride, int left, int top, int width, double captureMs, string extra)
    {
        long t0 = Stopwatch.GetTimestamp();
        double scale = Math.Min(1.0, width / (double)w);
        int dw = Math.Max(1, (int)Math.Round(w * scale)), dh = Math.Max(1, (int)Math.Round(h * scale));
        if (dw > OcrEngine.MaxImageDimension || dh > OcrEngine.MaxImageDimension) throw new ArgumentException("image too large for OCR");
        if (bitmap != null && (bitmap.PixelWidth != dw || bitmap.PixelHeight != dh)) DropBitmap();
        // The text engine can hold on to the last picture a moment longer; then use a new one.
        BitmapBuffer buffer = null;
        if (bitmap != null)
        {
            try { buffer = bitmap.LockBuffer(BitmapBufferAccessMode.Write); }
            catch (Exception) { DropBitmap(); }
        }
        if (buffer == null)
        {
            bitmap = new SoftwareBitmap(BitmapPixelFormat.Bgra8, dw, dh, BitmapAlphaMode.Ignore);
            buffer = bitmap.LockBuffer(BitmapBufferAccessMode.Write);
        }
        // Scale straight into the bitmap's own memory.
        using (buffer)
        using (IMemoryBufferReference memory = buffer.CreateReference())
        {
            BitmapPlaneDescription plane = buffer.GetPlaneDescription(0);
            scaler.Run(src, w, h, stride, Pointer(memory) + plane.StartIndex, dw, dh, plane.Stride);
        }
        bool blank = Blank(src, w, h, stride);
        long t1 = Stopwatch.GetTimestamp();

        var b = new StringBuilder(2048);
        OcrResult result = Await(engine.RecognizeAsync(bitmap));
        double k = w / (double)dw; // back to screen pixels
        b.Append("{\"ok\":true,\"blank\":").Append(blank ? "true" : "false").Append(",\"lines\":[");
        bool firstLine = true;
        foreach (OcrLine line in result.Lines)
        {
            double minX = double.MaxValue, minY = double.MaxValue, maxX = 0, maxY = 0;
            foreach (OcrWord word in line.Words)
            {
                Windows.Foundation.Rect r = word.BoundingRect;
                minX = Math.Min(minX, r.X); minY = Math.Min(minY, r.Y);
                maxX = Math.Max(maxX, r.X + r.Width); maxY = Math.Max(maxY, r.Y + r.Height);
                Marshal.ReleaseComObject(word);
            }
            if (!firstLine) b.Append(',');
            firstLine = false;
            b.Append("{\"text\":").Append(ScanHelper.Json(line.Text))
                .Append(",\"x\":").Append(Convert.ToInt32(left + minX * k)).Append(",\"y\":").Append(Convert.ToInt32(top + minY * k))
                .Append(",\"w\":").Append(Convert.ToInt32((maxX - minX) * k)).Append(",\"h\":").Append(Convert.ToInt32((maxY - minY) * k)).Append('}');
            Marshal.ReleaseComObject(line);
        }
        Marshal.ReleaseComObject(result);
        long t2 = Stopwatch.GetTimestamp();
        // The engine's result objects are native memory the GC cannot see, so nudge it now and then.
        if (++scans % 50 == 0) { GC.Collect(); GC.WaitForPendingFinalizers(); }
        return b.Append("],\"ms\":{\"capture\":").Append(ScanHelper.Num(captureMs))
            .Append(",\"scale\":").Append(ScanHelper.Num(Ms(t0, t1)))
            .Append(",\"ocr\":").Append(ScanHelper.Num(Ms(t1, t2))).Append('}').Append(extra).Append('}').ToString();
    }

    void DropBitmap()
    {
        bitmap.Dispose();
        bitmap = null;
    }

    // One flat colour: the game can't be captured this way (exclusive fullscreen, for one).
    static unsafe bool Blank(byte* src, int w, int h, int stride)
    {
        byte* first = src;
        for (int i = 1; i < 32; i++)
            for (int j = 1; j < 32; j++)
            {
                byte* p = src + (long)(h * i / 32) * stride + (long)(w * j / 32) * 4;
                if (Math.Abs(p[0] - first[0]) + Math.Abs(p[1] - first[1]) + Math.Abs(p[2] - first[2]) > 12) return false;
            }
        return true;
    }

    public void Save(string path)
    {
        if (bitmap == null) throw new InvalidOperationException("nothing has been read yet");
        using (var stream = new InMemoryRandomAccessStream())
        {
            BitmapEncoder encoder = Await(BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream));
            encoder.SetSoftwareBitmap(bitmap);
            Await(encoder.FlushAsync());
            var bytes = new byte[stream.Size];
            using (var reader = new DataReader(stream.GetInputStreamAt(0)))
            {
                Await(reader.LoadAsync((uint)bytes.Length));
                reader.ReadBytes(bytes);
            }
            File.WriteAllBytes(path, bytes);
        }
    }

    public string Stats()
    {
        using (Process p = Process.GetCurrentProcess())
            return "{\"ok\":true,\"scans\":" + scans + ",\"cpuMs\":" + ScanHelper.Num(p.TotalProcessorTime.TotalMilliseconds)
                + ",\"privateMB\":" + ScanHelper.Num(p.PrivateMemorySize64 / 1048576.0)
                + ",\"workingSetMB\":" + ScanHelper.Num(p.WorkingSet64 / 1048576.0)
                + ",\"gdi\":" + Native.GetGuiResources(p.Handle, 0) + ",\"handles\":" + p.HandleCount + "}";
    }

    static T Await<T>(IAsyncOperation<T> op)
    {
        using (var done = new ManualResetEventSlim())
        {
            op.Completed = (o, status) => done.Set();
            done.Wait();
        }
        try { return op.GetResults(); } // throws if it failed
        finally { op.Close(); Marshal.ReleaseComObject(op); }
    }

    static void Await(IAsyncAction op)
    {
        using (var done = new ManualResetEventSlim())
        {
            op.Completed = (o, status) => done.Set();
            done.Wait();
        }
        try { op.GetResults(); }
        finally { op.Close(); Marshal.ReleaseComObject(op); }
    }

    static unsafe byte* Pointer(IMemoryBufferReference reference)
    {
        IntPtr data; uint capacity;
        ((IMemoryBufferByteAccess)reference).GetBuffer(out data, out capacity);
        return (byte*)data;
    }

    static double Ms(long a, long b) { return (b - a) * 1000.0 / Stopwatch.Frequency; }

    public void Dispose()
    {
        if (bitmap != null) bitmap.Dispose();
        screen.Dispose();
    }
}

[ComImport, Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMemoryBufferByteAccess { void GetBuffer(out IntPtr buffer, out uint capacity); }

// Area-average downscale (each output pixel is the weighted mean of the source pixels under
// it), in two passes with 16-bit weights. BGRA in, BGRA out.
sealed class Scaler
{
    int[] rowSum = new int[0];
    int[] line = new int[0];

    public unsafe void Run(byte* src, int w, int h, int stride, byte* dst, int dw, int dh, int dstStride)
    {
        int n = dw * 4;
        if (rowSum.Length != n) { rowSum = new int[n]; line = new int[n]; }
        int[] x0, xn; ushort[] xw; int[] xo;
        int[] y0, yn; ushort[] yw; int[] yo;
        Weights(w, dw, out x0, out xn, out xo, out xw);
        Weights(h, dh, out y0, out yn, out yo, out yw);
        int cachedRow = -1;
        fixed (int* sum = rowSum) fixed (int* cur = line) fixed (ushort* wx = xw)
        {
            for (int y = 0; y < dh; y++)
            {
                for (int i = 0; i < n; i++) sum[i] = 1 << 21; // rounding for the final >> 22
                for (int k = 0; k < yn[y]; k++)
                {
                    int sy = y0[y] + k;
                    if (sy != cachedRow) { Row(src + (long)sy * stride, cur, dw, x0, xn, xo, wx); cachedRow = sy; }
                    int weight = yw[yo[y] + k]; // 0..4096
                    for (int i = 0; i < n; i++) sum[i] += cur[i] * weight;
                }
                byte* d = dst + (long)y * dstStride;
                for (int i = 0; i < n; i++) d[i] = (byte)(sum[i] >> 22);
            }
        }
    }

    // One source row, scaled horizontally. Values are 8-bit samples times 1024.
    static unsafe void Row(byte* s, int* cur, int dw, int[] x0, int[] xn, int[] xo, ushort* wx)
    {
        for (int x = 0; x < dw; x++)
        {
            byte* p = s + x0[x] * 4;
            int count = xn[x], o = xo[x];
            int b = 0, g = 0, r = 0;
            for (int k = 0; k < count; k++, p += 4)
            {
                int weight = wx[o + k];
                b += p[0] * weight; g += p[1] * weight; r += p[2] * weight;
            }
            cur[x * 4] = b >> 2; cur[x * 4 + 1] = g >> 2; cur[x * 4 + 2] = r >> 2; cur[x * 4 + 3] = 255 << 10;
        }
    }

    // For each output position: first source index, how many, and their weights (sum 4096).
    static void Weights(int src, int dst, out int[] first, out int[] count, out int[] offset, out ushort[] weights)
    {
        double step = src / (double)dst;
        int max = (int)Math.Ceiling(step) + 1;
        first = new int[dst]; count = new int[dst]; offset = new int[dst]; weights = new ushort[dst * max];
        for (int i = 0; i < dst; i++)
        {
            double a = i * step, z = Math.Min(src, a + step);
            int f = (int)a, l = Math.Min(src - 1, (int)Math.Ceiling(z) - 1);
            int total = 0, best = 0;
            first[i] = f; offset[i] = i * max; count[i] = l - f + 1;
            for (int k = f; k <= l; k++)
            {
                double cover = Math.Min(z, k + 1) - Math.Max(a, k);
                int q = (int)Math.Round(cover / (z - a) * 4096);
                weights[i * max + k - f] = (ushort)q;
                total += q;
                if (q > weights[i * max + best]) best = k - f;
            }
            weights[i * max + best] = (ushort)(weights[i * max + best] + 4096 - total);
        }
    }
}

static class Native
{
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr Hwnd; public uint Message; public IntPtr W, L; public uint Time; public POINT Pt; }
    [StructLayout(LayoutKind.Sequential)] public struct RAWDEVICE { public ushort Page, Usage; public uint Flags; public IntPtr Target; }
    [StructLayout(LayoutKind.Sequential)] public struct RAWKEY { public uint Type, Size; public IntPtr Device, W; public ushort Make, Flags, Reserved, VKey; public uint Message, Extra; }
    [DllImport("user32")] static extern bool RegisterRawInputDevices(RAWDEVICE[] devices, uint count, uint size);
    [DllImport("user32")] public static extern uint GetRawInputData(IntPtr input, uint command, out RAWKEY data, ref uint size, uint header);
    [DllImport("user32")] public static extern short GetAsyncKeyState(int key);
    [DllImport("user32", CharSet = CharSet.Unicode)] public static extern IntPtr CreateWindowExW(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    public static void ListenToKeys(bool on, IntPtr window)
    {
        var keyboard = new RAWDEVICE { Page = 1, Usage = 6, Flags = on ? 0x100u : 1u, Target = on ? window : IntPtr.Zero }; // also in the background, or not at all
        RegisterRawInputDevices(new[] { keyboard }, 1, (uint)Marshal.SizeOf(typeof(RAWDEVICE)));
    }
    public delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [StructLayout(LayoutKind.Sequential)]
    public struct BITMAPINFOHEADER
    {
        public int Size, Width, Height; public short Planes, BitCount;
        public int Compression, SizeImage, XPels, YPels, ClrUsed, ClrImportant;
    }
    [DllImport("user32", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
    [DllImport("user32")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32")] public static extern int GetWindowLongW(IntPtr h, int i);
    [DllImport("user32")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int g, uint flags);
    [DllImport("user32")] public static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint process, uint thread, uint flags);
    [DllImport("user32")] public static extern IntPtr SetTimer(IntPtr h, IntPtr id, uint ms, IntPtr proc);
    [DllImport("user32")] public static extern int GetMessageW(out MSG m, IntPtr h, uint min, uint max);
    [DllImport("user32")] public static extern IntPtr DispatchMessageW(ref MSG m);
    [DllImport("user32")] public static extern int GetSystemMetrics(int i);
    [DllImport("user32")] public static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("user32")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32")] public static extern int GetGuiResources(IntPtr process, int flags);
    [DllImport("gdi32")] public static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32")] public static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFOHEADER bi, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32")] public static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
    [DllImport("gdi32")] public static extern bool DeleteObject(IntPtr o);
    [DllImport("gdi32")] public static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32")] public static extern bool GdiFlush();
    [DllImport("gdi32", SetLastError = true)] public static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);
}
