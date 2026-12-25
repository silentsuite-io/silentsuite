// SPDX-License-Identifier: AGPL-3.0-only
using System.Runtime.InteropServices;

namespace SilentSuite;

// The icon in the notification area. Nothing else shows that the app runs while its window is closed.
// The Windows App SDK has none.
internal sealed class TrayIcon
{
    private const int Message = 0x8001; // WM_APP + 1, which Windows and WinUI leave to the app.
    private const int Add = 0, Modify = 1, Delete = 2, SetVersion = 4;
    private const int OpenItem = 1, QuitItem = 2;

    // Windows sends this when the taskbar is new, for example after Explorer has crashed.
    private static readonly uint taskbarCreated = RegisterWindowMessageW("TaskbarCreated");

    private readonly nint window;
    private readonly Action open;
    private readonly Action quit;
    private nint icon;
    private bool isShown;
    private bool isPlaced;

    public TrayIcon(nint window, Action open, Action quit)
    {
        (this.window, this.open, this.quit) = (window, open, quit);
        // If the app runs as administrator, Windows would keep these messages of the taskbar from it.
        const int allow = 1;
        ChangeWindowMessageFilterEx(window, taskbarCreated, allow, 0);
        ChangeWindowMessageFilterEx(window, Message, allow, 0);
    }

    // Also tries once more if the taskbar has not taken the icon yet.
    public void Show(bool show)
    {
        var wasShown = isShown;
        isShown = show;
        if (show && !isPlaced) Place();
        if (show || !wasShown) return;
        Notify(Delete); // Also if the taskbar has not said that it took it.
        isPlaced = false;
    }

    // True if the message was for this icon.
    public bool OnMessage(uint message, nint w, nint l)
    {
        if (message == taskbarCreated)
        {
            isPlaced = false;
            Show(isShown);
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

    // At the start of Windows there may be no taskbar yet, or a busy one. That one can have taken the icon
    // and still not have answered in time, and then it takes only a change.
    private void Place()
    {
        if (icon == 0)
        {
            const int image = 1, fromFile = 0x10, smallWidth = 49, smallHeight = 50;
            icon = LoadImageW(0, Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.ico"), image,
                GetSystemMetrics(smallWidth), GetSystemMetrics(smallHeight), fromFile);
        }
        isPlaced = Notify(Add) || Notify(Modify);
        if (isPlaced) Notify(SetVersion);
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

    [DllImport("user32.dll")]
    private static extern bool ChangeWindowMessageFilterEx(nint window, uint message, int action, nint status);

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
