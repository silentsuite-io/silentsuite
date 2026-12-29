// SPDX-License-Identifier: AGPL-3.0-only
// What the checks need from Windows and PowerShell does not have. helpers.ps1 compiles it.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class Native
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int Size; public string Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short Show, Reserved2; public IntPtr Reserved3, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public int ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct Label { public IntPtr Sid; public int Attributes; }

    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int id);
    [DllImport("advapi32", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, byte[] data, int size, out int needed);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("advapi32", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, int access, IntPtr attributes, int level, int type, out IntPtr copy);
    [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref Label data, int size);
    [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSidToSidW(string text, out IntPtr sid);
    [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessWithTokenW(IntPtr token, int logon, string exe, StringBuilder command, int flags, IntPtr environment, string folder, ref StartupInfo start, out ProcessInfo process);

    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
    [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32", SetLastError = true)] static extern bool PostMessageW(IntPtr window, int message, IntPtr w, IntPtr l);
    [DllImport("user32", SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr window, int message, IntPtr w, IntPtr l, int flags, int time, out IntPtr result);
    [DllImport("shell32")] static extern bool Shell_NotifyIconW(int what, byte[] data);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int RegisterWindowMessageW(string name);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowW(string kind, string title);
    [DllImport("user32")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32")] static extern void mouse_event(int flags, int x, int y, int data, IntPtr extra);

    static void Check(bool worked) { if (!worked) throw new Win32Exception(); }

    // This program's rights, lowered to those of a normal one.
    public static int StartNormal(string exe, string arguments)
    {
        IntPtr token, copy, medium;
        Check(OpenProcessToken(GetCurrentProcess(), 0xA, out token));
        Check(DuplicateTokenEx(token, 0x2000000, IntPtr.Zero, 2, 1, out copy));
        Check(ConvertStringSidToSidW("S-1-16-8192", out medium));
        var label = new Label { Sid = medium, Attributes = 0x20 };
        Check(SetTokenInformation(copy, 25, ref label, Marshal.SizeOf<Label>() + 12));
        var start = new StartupInfo { Desktop = "winsta0\\default" };
        start.Size = Marshal.SizeOf<StartupInfo>();
        ProcessInfo process;
        Check(CreateProcessWithTokenW(copy, 1, exe, new StringBuilder("\"" + exe + "\" " + arguments), 0, IntPtr.Zero,
            System.IO.Path.GetDirectoryName(exe), ref start, out process));
        CloseHandle(copy);
        CloseHandle(token);
        CloseHandle(process.Thread);
        return process.ProcessId;
    }

    // Also a hidden one. The name of a page can come before the title. Zero if there is none.
    public static IntPtr FindWindow(int process, string title)
    {
        var found = IntPtr.Zero;
        EnumWindows((window, _) =>
        {
            int id;
            GetWindowThreadProcessId(window, out id);
            var text = new StringBuilder(200);
            if (id == process) GetWindowTextW(window, text, 200);
            if (text.ToString().EndsWith(title)) found = window;
            return found == IntPtr.Zero;
        }, IntPtr.Zero);
        return found;
    }

    // The taskbar takes a change to an icon only if it has that icon. This one changes nothing.
    public static bool HasIcon(IntPtr window) { return NotifyIcon(1, window, 1); }

    public static bool RemoveIcon(IntPtr window) { return NotifyIcon(2, window, 1); }

    // Whether this machine has a taskbar that takes icons, and `HasIcon` can tell.
    public static bool CanTellIcons(IntPtr window)
    {
        var before = NotifyIcon(1, window, 99);
        var added = NotifyIcon(0, window, 99);
        var after = NotifyIcon(1, window, 99);
        NotifyIcon(2, window, 99);
        return !before && added && after;
    }

    static bool NotifyIcon(int what, IntPtr window, int id)
    {
        var data = new byte[976]; // NOTIFYICONDATAW with its size, the window and the number of the icon.
        BitConverter.GetBytes(data.Length).CopyTo(data, 0);
        BitConverter.GetBytes((long)window).CopyTo(data, 8);
        BitConverter.GetBytes(id).CopyTo(data, 16);
        return Shell_NotifyIconW(what, data);
    }

    // The menu of the icon is one of Windows itself, which UI Automation does not show.
    public static bool HasMenu() { return IsWindowVisible(FindWindowW("#32768", null)); }

    // What Windows sends to all windows when there is a new taskbar.
    public static void TellNewTaskbar(IntPtr window)
    {
        Check(PostMessageW(window, RegisterWindowMessageW("TaskbarCreated"), IntPtr.Zero, IntPtr.Zero));
    }

    // The program that gets the keys.
    public static int Foreground()
    {
        int process;
        GetWindowThreadProcessId(GetForegroundWindow(), out process);
        return process;
    }

    // 0x2000 is a normal program, 0x3000 one that runs as administrator.
    public static int Level(int process)
    {
        var handle = OpenProcess(0x1000, false, process);
        Check(handle != IntPtr.Zero);
        IntPtr token;
        Check(OpenProcessToken(handle, 8, out token));
        var data = new byte[100];
        int size;
        Check(GetTokenInformation(token, 25, data, data.Length, out size)); // A pointer and a number, then the label itself.
        CloseHandle(token);
        CloseHandle(handle);
        return BitConverter.ToInt32(data, size - 4);
    }

    public static void ClickIcon(IntPtr window, int what)
    {
        Check(PostMessageW(window, 0x8001, (IntPtr)((300 << 16) | 300), (IntPtr)((1 << 16) | what)));
    }

    // Asks as Windows does before it shuts down. 1: go on.
    public static int AskToEnd(IntPtr window)
    {
        IntPtr answer;
        Check(SendMessageTimeoutW(window, 0x11, IntPtr.Zero, IntPtr.Zero, 2, 10000, out answer) != IntPtr.Zero);
        return (int)answer;
    }

    [StructLayout(LayoutKind.Sequential)] public struct Box { public int Left, Top, Right, Bottom; }

    [DllImport("user32")] static extern bool GetClientRect(IntPtr window, out Box box);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Box box);
    [DllImport("user32")] static extern bool ClientToScreen(IntPtr window, ref Box corner);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, int flags);
    [DllImport("user32")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern int GetDisplayConfigBufferSizes(int flags, out uint paths, out uint modes);
    [DllImport("user32")] static extern int QueryDisplayConfig(int flags, ref uint paths, byte[] path, ref uint modes, byte[] mode, IntPtr topology);
    [DllImport("user32")] static extern int DisplayConfigGetDeviceInfo(byte[] packet);
    [DllImport("user32")] static extern int DisplayConfigSetDeviceInfo(byte[] packet);

    // Gives the inside of the window this size, and says where it is.
    public static Box Resize(IntPtr window, int width, int height)
    {
        Box outer, inner;
        GetWindowRect(window, out outer); GetClientRect(window, out inner);
        SetWindowPos(window, IntPtr.Zero, 100, 40, width + outer.Right - outer.Left - inner.Right, height + outer.Bottom - outer.Top - inner.Bottom, 4);
        var corner = new Box(); // Only its first two numbers, a point, are read and written.
        ClientToScreen(window, ref corner);
        return corner;
    }

    // The last pixel as a mouse moves, or the app does not notice it.
    public static void Point(int x, int y) { SetCursorPos(x - 1, y); System.Threading.Thread.Sleep(50); mouse_event(1, 1, 0, 0, IntPtr.Zero); }

    // Makes everything on the screen larger, as Windows' own settings do it. The two packets are not documented.
    public static int Scale(int percent)
    {
        int[] steps = { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };
        uint paths, modes;
        GetDisplayConfigBufferSizes(2, out paths, out modes);
        var path = new byte[72 * paths]; var mode = new byte[64 * modes];
        QueryDisplayConfig(2, ref paths, path, ref modes, mode, IntPtr.Zero);
        var get = new byte[32];
        BitConverter.GetBytes(-3).CopyTo(get, 0); BitConverter.GetBytes(32).CopyTo(get, 4); Array.Copy(path, 0, get, 8, 12);
        DisplayConfigGetDeviceInfo(get);
        var set = new byte[24];
        BitConverter.GetBytes(-4).CopyTo(set, 0); BitConverter.GetBytes(24).CopyTo(set, 4); Array.Copy(path, 0, set, 8, 12);
        BitConverter.GetBytes(Array.IndexOf(steps, percent) + BitConverter.ToInt32(get, 20)).CopyTo(set, 20);
        return DisplayConfigSetDeviceInfo(set);
    }

    public static void Drag(int x, int y, int deltaY)
    {
        Point(x, y);
        mouse_event(2, 0, 0, 0, IntPtr.Zero);
        try
        {
            for (var i = 1; i <= 6; i++) Point(x, y + deltaY * i / 6);
            System.Threading.Thread.Sleep(100);
        }
        finally { mouse_event(4, 0, 0, 0, IntPtr.Zero); }
    }

    [DllImport("user32")] static extern void keybd_event(byte key, byte scan, uint flags, IntPtr extra);

    public static void ControlClick(int x, int y)
    {
        keybd_event(0x11, 0, 0, IntPtr.Zero);
        try { Click(x, y); }
        finally { keybd_event(0x11, 0, 2, IntPtr.Zero); }
    }

    public static void Click(int x, int y)
    {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(300);
        mouse_event(2, 0, 0, 0, IntPtr.Zero);
        System.Threading.Thread.Sleep(60);
        mouse_event(4, 0, 0, 0, IntPtr.Zero);
    }
}
