// Only for the trial on Windows. Starts the app, uses it as a person does and writes down what it sees.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

static class Probe
{
    delegate bool Each(IntPtr window, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] struct Box { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] struct Key { public ushort Vk, Scan; public uint Flags, Time; public IntPtr Extra; public long Pad; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public uint Gap; public Key Key; }
    [DllImport("user32")] static extern bool EnumWindows(Each each, IntPtr data);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern bool IsZoomed(IntPtr window);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr window, int how);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Box box);
    [DllImport("user32")] static extern bool GetClientRect(IntPtr window, out Box box);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr LoadKeyboardLayout(string name, uint flags);
    [DllImport("user32")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32")] static extern void mouse_event(uint flags, int x, int y, uint data, IntPtr extra);
    [DllImport("user32", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
    [DllImport("user32")] static extern int QueryDisplayConfig(uint flags, ref uint paths, byte[] path, ref uint modes, byte[] mode, IntPtr topology);
    [DllImport("user32")] static extern int DisplayConfigGetDeviceInfo(byte[] packet);
    [DllImport("user32")] static extern int DisplayConfigSetDeviceInfo(byte[] packet);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int what, out Box box, int size);

    static Process app;
    static IntPtr window;
    static string folder = ".";
    static StreamWriter log;

    static void Say(string text) { Console.WriteLine(text); if (log != null) { log.WriteLine(text); log.Flush(); } }

    static void Step(string name, Action action)
    {
        try { action(); }
        catch (Exception error) { Say("FAILED " + name + ": " + error.GetType().Name + " " + error.Message); }
    }

    [STAThread]
    static int Main(string[] args)
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args[0] == "scale") return Scale(int.Parse(args[1]));
        folder = args[2];
        Directory.CreateDirectory(folder);
        log = new StreamWriter(Path.Combine(folder, args[0] + ".txt"), true, new UTF8Encoding(false));
        Say("== " + args[0] + " " + args[1] + " renderer=" + Environment.GetEnvironmentVariable("GSK_RENDERER")
            + " fonts=" + Environment.GetEnvironmentVariable("PANGOCAIRO_BACKEND") + " screen=" + Screen.PrimaryScreen.Bounds);
        try
        {
            if (args[0] == "time") for (int i = 0; i < 5; i++) { Start(args[1], true); Stop(); Thread.Sleep(500); }
            if (args[0] == "brief") { Start(args[1], true); Brief(); Modules(); Stop(); }
            if (args[0] == "look") { Start(args[1], true); Look(); Stop(); }
        }
        catch (Exception error) { Say("FAILED " + error); Whole("failed"); Stop(); return 1; }
        return 0;
    }

    static void Start(string path, bool measured)
    {
        var info = new ProcessStartInfo(path, "--demo") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true };
        var watch = Stopwatch.StartNew();
        app = Process.Start(info);
        var errors = new StreamWriter(Path.Combine(folder, "app.txt"), true, new UTF8Encoding(false)) { AutoFlush = true };
        errors.WriteLine("== a start");
        DataReceivedEventHandler keep = (s, e) => { if (e.Data != null) lock (errors) errors.WriteLine(e.Data); };
        app.ErrorDataReceived += keep; app.OutputDataReceived += keep;
        app.BeginErrorReadLine(); app.BeginOutputReadLine();
        window = IntPtr.Zero;
        while (window == IntPtr.Zero)
        {
            if (app.HasExited) throw new Exception("the app ended with " + app.ExitCode.ToString("x"));
            if (watch.ElapsedMilliseconds > 60000) throw new Exception("no window");
            window = Find();
            Thread.Sleep(5);
        }
        long shown = watch.ElapsedMilliseconds;
        var times = new List<long>(); var samples = new List<int[]>();
        Rectangle place = Bounds();
        while (watch.ElapsedMilliseconds < shown + 9000)
        {
            Rectangle now = Bounds();
            if (now != place) { place = now; times.Clear(); samples.Clear(); }
            times.Add(watch.ElapsedMilliseconds);
            using (var picture = Capture(place)) samples.Add(Sample(picture));
            Thread.Sleep(samples.Count < 150 ? 5 : 60);
        }
        // Drawn: nine of ten points that are not background are as they are in the end.
        int[] last = samples[samples.Count - 1];
        var counts = new Dictionary<int, int>();
        foreach (int color in last) { int n; counts.TryGetValue(color, out n); counts[color] = n + 1; }
        int common = 0; foreach (var pair in counts) if (!counts.ContainsKey(common) || pair.Value > counts[common]) common = pair.Key;
        int drawn = -1;
        for (int i = 0; i < samples.Count && drawn < 0; i++)
        {
            int same = 0, all = 0;
            for (int j = 0; j < last.Length; j++) if (last[j] != common) { all++; if (samples[i][j] == last[j]) same++; }
            if (all > 0 && same >= all * 0.9) drawn = i;
        }
        Say("start: window " + shown + " ms, drawn " + (drawn < 0 ? "?" : times[drawn].ToString()) + " ms (looked first at "
            + times[0] + " ms, colours in the end " + counts.Count + ", window " + place + ")");
    }

    static void Stop()
    {
        if (app != null && !app.HasExited) { app.Kill(); app.WaitForExit(); }
    }

    static IntPtr Find()
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((w, d) =>
        {
            uint process; Box box;
            GetWindowThreadProcessId(w, out process);
            if (process == app.Id && IsWindowVisible(w) && GetWindowRect(w, out box) && box.R - box.L > 300) { found = w; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static Rectangle Bounds()
    {
        Box box;
        if (DwmGetWindowAttribute(window, 9, out box, 16) != 0) GetWindowRect(window, out box);
        return Rectangle.FromLTRB(box.L, box.T, box.R, box.B);
    }

    static Bitmap Capture(Rectangle place)
    {
        var picture = new Bitmap(Math.Max(1, place.Width), Math.Max(1, place.Height), PixelFormat.Format32bppRgb);
        using (var graphics = Graphics.FromImage(picture)) graphics.CopyFromScreen(place.Location, Point.Empty, place.Size);
        return picture;
    }

    static int[] Sample(Bitmap picture)
    {
        var data = picture.LockBits(new Rectangle(Point.Empty, picture.Size), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        var row = new int[picture.Width]; var result = new List<int>();
        for (int y = 45; y < picture.Height - 10; y += 5)
        {
            Marshal.Copy(data.Scan0 + y * data.Stride, row, 0, row.Length);
            for (int x = 10; x < row.Length - 10; x += 5) result.Add(row[x] & 0xFFFFFF);
        }
        picture.UnlockBits(data);
        return result.ToArray();
    }

    static void Shot(string name)
    {
        Thread.Sleep(900);
        using (var picture = Capture(Bounds())) picture.Save(Path.Combine(folder, name + ".png"));
    }

    static void Whole(string name)
    {
        using (var picture = Capture(Screen.PrimaryScreen.Bounds)) picture.Save(Path.Combine(folder, name + ".png"));
    }

    static void Click(int x, int y, int times)
    {
        SetCursorPos(x, y); Thread.Sleep(60);
        for (int i = 0; i < times; i++) { mouse_event(2, 0, 0, 0, IntPtr.Zero); Thread.Sleep(30); mouse_event(4, 0, 0, 0, IntPtr.Zero); Thread.Sleep(50); }
    }

    static void Front()
    {
        SetWindowPos(window, IntPtr.Zero, 120, 60, 0, 0, 0x5);
        SetForegroundWindow(window); Thread.Sleep(300);
        if (GetForegroundWindow() != window) { var b = Bounds(); Click(b.Left + 300, b.Top + 15, 1); Thread.Sleep(300); }
        Say("in front: " + (GetForegroundWindow() == window));
    }

    static void Away() { var b = Bounds(); SetCursorPos(b.Right + 30, b.Bottom + 20); }
    static void Send(string keys) { SendKeys.SendWait(keys); Thread.Sleep(350); }

    static void Press(ushort key, ushort scan, uint flags)
    {
        var input = new Input { Type = 1, Key = new Key { Vk = key, Scan = scan, Flags = flags } };
        if (SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input))) != 1) Say("FAILED SendInput " + Marshal.GetLastWin32Error());
        Thread.Sleep(30);
    }
    static void Tap(ushort key, ushort scan) { Press(key, scan, 0); Press(key, scan, 2); }

    static void Layout(string name)
    {
        PostMessage(window, 0x50, IntPtr.Zero, LoadKeyboardLayout(name, 1));
        Thread.Sleep(600);
    }

    static string Copied()
    {
        Clipboard.SetText("nothing was copied");
        Thread.Sleep(200);
        Send("^a"); Send("^c"); Thread.Sleep(400);
        return Clipboard.GetText();
    }

    static void Brief()
    {
        Front(); Away();
        Send("^1"); Shot("month"); Send("^2"); Shot("week"); Send("^n"); Shot("editor"); Whole("whole");
        Say("dpi " + GetDpiForWindow(window) + ", window " + Bounds());
        Numbers();
    }

    static void Numbers()
    {
        app.Refresh();
        var before = app.TotalProcessorTime; Thread.Sleep(5000); app.Refresh();
        Say(string.Format("memory: working set {0:0.0} MB, private {1:0.0} MB; at rest {2:0.0} % CPU; {3} threads",
            app.WorkingSet64 / 1e6, app.PrivateMemorySize64 / 1e6, (app.TotalProcessorTime - before).TotalSeconds * 20, app.Threads.Count));
    }

    static void Modules()
    {
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows).ToLowerInvariant();
        int own = 0;
        foreach (ProcessModule module in app.Modules)
        {
            string path = module.FileName, name = module.ModuleName.ToLowerInvariant();
            if (!path.ToLowerInvariant().StartsWith(windows)) own++;
            if (!path.ToLowerInvariant().StartsWith(windows) || name.Contains("vcruntime") || name.Contains("msvcp") || name.Contains("opengl")
                || name.Contains("d3d") || name.Contains("ucrt")) Say("module " + path);
        }
        Say("modules not from Windows: " + own);
    }

    static void Tree(string name)
    {
        var lines = new List<string>(); int named = 0;
        var walker = TreeWalker.RawViewWalker;
        AutomationElement root = AutomationElement.FromHandle(window);
        walker.GetFirstChild(root); Thread.Sleep(1500);
        var stack = new Stack<KeyValuePair<AutomationElement, int>>();
        stack.Push(new KeyValuePair<AutomationElement, int>(root, 0));
        while (stack.Count > 0 && lines.Count < 900)
        {
            var pair = stack.Pop();
            try
            {
                var now = pair.Key.Current;
                if (now.Name.Length > 0) named++;
                object value;
                string text = pair.Key.TryGetCurrentPattern(ValuePattern.Pattern, out value) ? " value='" + ((ValuePattern)value).Current.Value + "'" : "";
                if (pair.Key.TryGetCurrentPattern(TogglePattern.Pattern, out value)) text += " toggle=" + ((TogglePattern)value).Current.ToggleState;
                lines.Add(new string(' ', pair.Value * 2) + now.ControlType.ProgrammaticName.Replace("ControlType.", "") + " '" + now.Name + "'" + text
                    + " " + now.BoundingRectangle + (now.HasKeyboardFocus ? " FOCUS" : ""));
                var children = new List<AutomationElement>();
                for (var child = walker.GetFirstChild(pair.Key); child != null; child = walker.GetNextSibling(child)) children.Add(child);
                children.Reverse();
                foreach (var child in children) stack.Push(new KeyValuePair<AutomationElement, int>(child, pair.Value + 1));
            }
            catch (Exception error) { lines.Add(new string(' ', pair.Value * 2) + "gone: " + error.GetType().Name); }
        }
        File.WriteAllLines(Path.Combine(folder, "tree-" + name + ".txt"), lines);
        Say("screen reader tree of the " + name + ": " + lines.Count + " elements, " + named + " with a name");
    }

    static void Look()
    {
        Step("frame", () =>
        {
            Box outer, inner; GetWindowRect(window, out outer); GetClientRect(window, out inner);
            Say("window " + Bounds() + ", with its border " + (outer.R - outer.L) + "x" + (outer.B - outer.T) + ", client " + inner.R + "x" + inner.B
                + ", style " + GetWindowLong(window, -16).ToString("x8") + ", ex " + GetWindowLong(window, -20).ToString("x8") + ", dpi " + GetDpiForWindow(window));
        });
        Front();
        Step("week", () => { Away(); Send("^2"); Shot("week"); Whole("whole"); Tree("week"); });
        Step("month", () => { Send("^1"); Shot("month"); Tree("month"); });
        Step("editor", () => { Send("^2"); Send("^n"); Thread.Sleep(700); Shot("editor-empty"); });
        Step("typing", () =>
        {
            Send("Plain "); Say("typed plain: '" + Copied() + "'"); Send("{END}");
            foreach (char letter in "éüçł€") { Press(0, letter, 4); Press(0, letter, 6); }
            Say("typed as characters: '" + Copied() + "'"); Send("{END}");
            Layout("00020409"); // United States-International: ' and then e.
            Tap(0xDE, 0x28); Tap(0x45, 0x12); Tap(0xDE, 0x28); Tap(0x43, 0x2E); Thread.Sleep(300);
            Say("typed with dead keys (wanted e and c with accents): '" + Copied() + "'"); Send("{END}");
            Layout("00000407"); // German: u with dots, and AltGr+Q.
            Tap(0xBA, 0x1A); Press(0xA5, 0x38, 1); Tap(0x51, 0x10); Press(0xA5, 0x38, 3); Thread.Sleep(300);
            Say("typed in German (wanted u with dots and @): '" + Copied() + "'"); Send("{END}");
            Shot("editor-typed");
        });
        Step("layout", () => Layout("00000409"));
        Step("paste", () =>
        {
            Clipboard.SetText("Grüße aus Łódź €"); Thread.Sleep(400);
            Send("^a"); Send("^v"); Thread.Sleep(500); Shot("editor-pasted");
            Say("pasted and copied again: '" + Copied() + "'");
        });
        Step("editor tree", () => Tree("editor"));
        Step("focus", () =>
        {
            for (int i = 0; i < 3; i++)
            {
                Send("{TAB}"); var now = AutomationElement.FocusedElement.Current;
                Say("after Tab: " + now.ControlType.ProgrammaticName + " '" + now.Name + "' " + now.BoundingRectangle);
            }
        });
        Step("numbers", Numbers);
        Step("modules", Modules);
        Step("frame use", () =>
        {
            Send("{ESC}"); Thread.Sleep(500); Shot("after-escape");
            var b = Bounds();
            foreach (int back in new[] { 20, 60, 100, 140, 600 })
                Say("hit test " + back + " from the right: " + SendMessage(window, 0x84, IntPtr.Zero, new IntPtr(((b.Top + 18) << 16) | (b.Right - back))));
            Click(b.Left + 300, b.Top + 15, 2); Thread.Sleep(900); Say("double click on the title: maximized " + IsZoomed(window)); Whole("maximized");
            ShowWindow(window, 9); Thread.Sleep(700);
            SetForegroundWindow(window); Thread.Sleep(200);
            Press(0x5B, 0x5B, 1); Press(0x25, 0x4B, 1); Press(0x25, 0x4B, 3); Press(0x5B, 0x5B, 3); Thread.Sleep(1200);
            Say("Win+Left: window " + Bounds()); Whole("snapped");
            Send("{ESC}"); b = Bounds(); Click(b.Right - 20, b.Top + 18, 1);
            Say("click on the last button: ended " + app.WaitForExit(5000)); Whole("closed");
        });
    }

    // As Windows' own settings do it; the two packets are not documented.
    static int Scale(int percent)
    {
        int[] steps = { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };
        uint paths, modes; GetDisplayConfigBufferSizes(2, out paths, out modes);
        var path = new byte[72 * paths]; var mode = new byte[64 * modes];
        int answer = QueryDisplayConfig(2, ref paths, path, ref modes, mode, IntPtr.Zero);
        var get = new byte[32]; BitConverter.GetBytes(-3).CopyTo(get, 0); BitConverter.GetBytes(32).CopyTo(get, 4); Array.Copy(path, 0, get, 8, 12);
        int read = DisplayConfigGetDeviceInfo(get);
        int least = BitConverter.ToInt32(get, 20), most = BitConverter.ToInt32(get, 28);
        int wanted = Math.Min(Array.IndexOf(steps, percent) + least, most);
        var set = new byte[24]; BitConverter.GetBytes(-4).CopyTo(set, 0); BitConverter.GetBytes(24).CopyTo(set, 4); Array.Copy(path, 0, set, 8, 12);
        BitConverter.GetBytes(wanted).CopyTo(set, 20);
        int done = DisplayConfigSetDeviceInfo(set);
        Console.WriteLine("scale: query " + answer + ", get " + read + ", least " + least + ", most " + most + ", set to step " + wanted + ": " + done);
        return 0;
    }
}
