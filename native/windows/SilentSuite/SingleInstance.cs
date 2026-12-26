// SPDX-License-Identifier: AGPL-3.0-only
using System.Runtime.InteropServices;

namespace SilentSuite;

// The core allows one client per data folder, so the app runs once per user. A second start brings
// the window of the first to the front.
internal static class SingleInstance
{
    private const string ShowEvent = @"Local\SilentSuite.Desktop.Show";
    private const int SharingViolation = unchecked((int)0x80070020);

    // Both are kept until the process ends. Windows then gives them back, also after a crash.
    private static FileStream? held;
    private static EventWaitHandle? show;

    // False if the app already runs for this user.
    public static bool Claim(string folder)
    {
        Directory.CreateDirectory(folder);
        // The other one may be about to end, or not listen yet.
        for (var attempt = 0; attempt < 20; attempt++)
        {
            try
            {
                held = new FileStream(
                    Path.Combine(folder, "lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                return true;
            }
            catch (IOException error) when (error.HResult == SharingViolation)
            {
            }
            if (EventWaitHandle.TryOpenExisting(ShowEvent, out var other))
            {
                // Windows lets only the program the user just started bring a window to the front.
                AllowSetForegroundWindow(-1);
                other.Set();
                other.Dispose();
                return false;
            }
            Thread.Sleep(250);
        }
        // It runs in another Windows session of this user, where this one cannot reach it.
        Tell("SilentSuite is already open.");
        return false;
    }

    public static void OnSecondStart(Action action)
    {
        show = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEvent);
        ThreadPool.RegisterWaitForSingleObject(show, (_, _) => action(), null, Timeout.Infinite, false);
    }

    // For when there is no window yet.
    public static void Tell(string text) => MessageBoxW(0, text, "SilentSuite", 0);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(nint window);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int process);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(nint owner, string text, string caption, uint type);
}
