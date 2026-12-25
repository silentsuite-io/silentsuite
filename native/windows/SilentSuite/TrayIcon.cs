// SPDX-License-Identifier: AGPL-3.0-only
using System.Runtime.InteropServices;

namespace SilentSuite;

// The icon in the notification area. Nothing else shows that the app runs while its window is closed.
// The Windows App SDK has none.
internal sealed class TrayIcon(nint window, Action open, Action quit)
{
    private const int Message = 0x8001; // WM_APP + 1, which Windows and WinUI leave to the app.
    private const int Add = 0, Delete = 2, SetVersion = 4;
    private const int OpenItem = 1, QuitItem = 2;

    // Windows sends this when the taskbar is new, for example after Explorer has crashed.
    private static readonly uint taskbarCreated = RegisterWindowMessageW("TaskbarCreated");

    private nint icon;
    private bool isShown;

    public void Show(bool show)
    {
        if (show == isShown) return;
        isShown = show;
        if (show) Place();
        else Notify(Delete);
    }

    // True if the message was for this icon.
    public bool OnMessage(uint message, nint w, nint l)
    {
        if (message == taskbarCreated)
        {
            if (isShown) Place();
            return true;
        }
        if (message != Message) return false;
        switch (l & 0xFFFF)
        {
            case 0x400 or 0x401: // NIN_SELECT and NIN_KEYSELECT: a click, Enter or Space.
                open();
                break;
            case 0x7B: // WM_CONTEXTMENU, with the place in `w`.
                ShowMenu((short)(w & 0xFFFF), (short)((w >> 16) & 0xFFFF));
                break;
        }
        return true;
    }

    // At the start of Windows there may be no taskbar yet. Then `TaskbarCreated` comes later.
    private void Place()
    {
        if (icon == 0)
        {
            const int image = 1, fromFile = 0x10, smallWidth = 49, smallHeight = 50;
            icon = LoadImageW(0, Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.ico"), image,
                GetSystemMetrics(smallWidth), GetSystemMetrics(smallHeight), fromFile);
        }
        if (Notify(Add)) Notify(SetVersion);
    }

    private bool Notify(int what)
    {
        var data = new IconData
        {
            Size = Marshal.SizeOf<IconData>(),
            Window = window,
            Id = 1,
            Flags = 1 | 2 | 4 | 0x80, // The message, the icon, the text, and the text as a tooltip.
            Message = Message,
            Icon = icon,
            Tip = Product.Name,
            Info = "",
            InfoTitle = "",
            Version = 4,
        };
        return Shell_NotifyIconW(what, ref data);
    }

    private void ShowMenu(int x, int y)
    {
        const int rightButton = 2, bottom = 0x20, returnsItem = 0x100;
        var menu = CreatePopupMenu();
        AppendMenuW(menu, 0, OpenItem, "Open");
        AppendMenuW(menu, 0, QuitItem, "Quit");
        // Without this the menu stays when the user clicks somewhere else.
        SingleInstance.SetForegroundWindow(window);
        var chosen = TrackPopupMenuEx(menu, rightButton | bottom | returnsItem, x, y, window, 0);
        DestroyMenu(menu);
        if (chosen == OpenItem) open();
        else if (chosen == QuitItem) quit();
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct IconData
    {
        public int Size;
        public nint Window;
        public int Id;
        public int Flags;
        public int Message;
        public nint Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tip;
        public int State;
        public int StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Info;
        public int Version;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string InfoTitle;
        public int InfoFlags;
        public Guid Guid;
        public nint BalloonIcon;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern bool Shell_NotifyIconW(int what, ref IconData data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessageW(string name);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern nint LoadImageW(nint module, string name, int type, int width, int height, int flags);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern nint CreatePopupMenu();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool AppendMenuW(nint menu, int flags, nint id, string text);

    [DllImport("user32.dll")]
    private static extern int TrackPopupMenuEx(nint menu, int flags, int x, int y, nint window, nint area);

    [DllImport("user32.dll")]
    private static extern bool DestroyMenu(nint menu);
}
