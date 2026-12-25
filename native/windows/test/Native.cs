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
    [StructLayout(LayoutKind.Sequential)] struct IconName { public int Size; public IntPtr Window; public int Id; public Guid Guid; }
    [StructLayout(LayoutKind.Sequential)] struct Box { public int Left, Top, Right, Bottom; }

    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("advapi32", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, int access, IntPtr attributes, int level, int type, out IntPtr copy);
    [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref Label data, int size);
    [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSidToSidW(string text, out IntPtr sid);
    [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessWithTokenW(IntPtr token, int logon, string exe, StringBuilder command, int flags, IntPtr environment, string folder, ref StartupInfo start, out ProcessInfo process);

    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
    [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32", SetLastError = true)] static extern bool PostMessageW(IntPtr window, int message, IntPtr w, IntPtr l);
    [DllImport("user32", SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr window, int message, IntPtr w, IntPtr l, int flags, int time, out IntPtr result);
    [DllImport("shell32")] static extern int Shell_NotifyIconGetRect(ref IconName icon, out Box box);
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

    // Also a hidden one. Zero if there is none.
    public static IntPtr FindWindow(int process, string title)
    {
        var found = IntPtr.Zero;
        EnumWindows((window, _) =>
        {
            int id;
            GetWindowThreadProcessId(window, out id);
            var text = new StringBuilder(200);
            if (id == process) GetWindowTextW(window, text, 200);
            if (text.ToString() == title) found = window;
            return found == IntPtr.Zero;
        }, IntPtr.Zero);
        return found;
    }

    public static bool HasIcon(IntPtr window)
    {
        var icon = new IconName { Window = window, Id = 1 };
        icon.Size = Marshal.SizeOf<IconName>();
        Box box;
        return Shell_NotifyIconGetRect(ref icon, out box) == 0;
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

    public static void Click(int x, int y)
    {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(300);
        mouse_event(2, 0, 0, 0, IntPtr.Zero);
        System.Threading.Thread.Sleep(60);
        mouse_event(4, 0, 0, 0, IntPtr.Zero);
    }
}
