// SPDX-License-Identifier: AGPL-3.0-only
using System.Security;
using System.Security.Cryptography;
using System.Text;
using Microsoft.UI.Dispatching;
using Microsoft.Win32;
using SilentSuite.Core;
using Windows.Data.Xml.Dom;
using Windows.UI.Notifications;

namespace SilentSuite;

// Shows what the core says is due. The core has the clock, and nothing is queued with Windows, which
// would keep the titles outside the encrypted copy for days.
//
// This is the notification API of Windows and not the one of the Windows App SDK, which records its use
// and does nothing in an app that runs as administrator.
internal sealed class Reminders(CoreClient core, string id, string arguments)
{
    private const string HidesTitles = "HidesTitles"; // Not there while titles are shown.
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    private readonly string key = $@"Software\Classes\AppUserModelId\{id}";
    private readonly DispatcherQueue queue = DispatcherQueue.GetForCurrentThread();
    private readonly Dictionary<string, ToastNotification> shown = []; // A click is only heard while they are kept.
    // Keep postponements in memory only. Switching accounts or quitting cancels them.
    private readonly HashSet<DispatcherQueueTimer> snoozed = [];

    public bool ReminderSound
    {
        get
        {
            using var entry = Registry.CurrentUser.OpenSubKey($@"Software\{id}");
            return entry?.GetValue("ReminderSound") is not 0;
        }
    }

    public bool SetReminderSound(bool enabled) => Store(() =>
    {
        using var entry = Registry.CurrentUser.CreateSubKey($@"Software\{id}");
        entry.SetValue("ReminderSound", enabled ? 1 : 0);
    });

    public int SnoozeMinutes
    {
        get
        {
            using var entry = Registry.CurrentUser.OpenSubKey($@"Software\{id}");
            return entry?.GetValue("SnoozeMinutes") is int minutes and (10 or 60) ? minutes : 5;
        }
    }

    public bool SetSnoozeMinutes(int minutes) => minutes is (5 or 10 or 60) && Store(() =>
    {
        using var entry = Registry.CurrentUser.CreateSubKey($@"Software\{id}");
        entry.SetValue("SnoozeMinutes", minutes);
    });

    private bool isLooking; // The core looks for reminders once it was asked.
    private bool isStopped;
    private int generation;
    private Task<bool>? asking;

    // The user clicked on one.
    public event Action<ReminderTarget>? Opened;

    // Turned on or off.
    public event Action? Changed;

    // Windows shows notifications only for an app that has this key, so it also says whether they are on.
    public bool IsOn
    {
        get
        {
            using var entry = Registry.CurrentUser.OpenSubKey(key);
            return entry is not null;
        }
    }

    public bool StartsWithWindows
    {
        get
        {
            using var run = Registry.CurrentUser.OpenSubKey(RunKey);
            return run?.GetValue(id) is not null;
        }
    }

    // On a locked screen and in the files of Windows a title can be read.
    public bool ShowsTitles
    {
        get
        {
            using var entry = Registry.CurrentUser.OpenSubKey(key);
            return entry?.GetValue(HidesTitles) is null;
        }
    }

    // Off in the settings of Windows, or nobody knows. Then none is taken from the core, which gives each
    // only once.
    public bool IsBlocked => Setting != NotificationSetting.Enabled;

    private NotificationSetting? Setting
    {
        get
        {
            try
            {
                return ToastNotificationManager.CreateToastNotifier(id).Setting;
            }
            catch (Exception)
            {
                return null; // Always so before the first notification of the app.
            }
        }
    }

    // These three are false if it could not be stored.
    public async Task<bool> Turn(bool on)
    {
        var isStored = Store(on ? Register : () =>
        {
            SetStart(false);
            Clear();
            Registry.CurrentUser.DeleteSubKeyTree(key, throwOnMissingSubKey: false);
            isLooking = false;
        });
        Changed?.Invoke();
        if (!isStored) return false;
        // What fell due before is of no interest.
        if (on) await Take(show: false);
        return true;
    }

    public bool TurnStart(bool on) => Store(() => SetStart(on));

    public bool TurnTitles(bool on) => Store(() =>
    {
        using var entry = Registry.CurrentUser.CreateSubKey(key);
        if (on) entry.DeleteValue(HidesTitles, throwOnMissingValue: false);
        else entry.SetValue(HidesTitles, 1);
        if (!on) ClearVisible(); // A snooze reads the new title preference when it fires.
    });

    // At the start of the app. Its folder may have moved, and a click on a notification of an earlier run
    // would do nothing.
    public void Resume()
    {
        if (!IsOn) return;
        Store(() =>
        {
            Register();
            if (StartsWithWindows) SetStart(true);
        });
        Clear();
    }

    // Once an account is there, and whenever something can have changed: the user can also allow
    // notifications again while the app runs.
    public Task Look() => isLooking ? Task.CompletedTask : Take(show: true);

    public Task ShowDue() => Take(show: true);

    // Removes what is shown.
    public void Clear()
    {
        generation++;
        foreach (var timer in snoozed) timer.Stop();
        snoozed.Clear();
        ClearVisible();
    }

    private void ClearVisible()
    {
        shown.Clear();
        try
        {
            ToastNotificationManager.History.Clear(id);
        }
        catch (Exception)
        {
            // There was none yet.
        }
    }

    // The app ends, and a click on what is shown would do nothing.
    public void Stop()
    {
        isStopped = true;
        if (IsOn) Clear();
    }

    // All wait for the same answer: a second one that comes later would remove what is shown by then.
    public Task<bool> FindOutIfBlocked() => asking is { IsCompleted: false } ? asking : asking = AskWindows();

    // Windows says whether it shows notifications of an app only once it has had one. This one goes to
    // the notification center without a sign on the screen, and is removed at once.
    private async Task<bool> AskWindows()
    {
        if (Setting is not null) return IsBlocked;
        try
        {
            var first = new ToastNotification(Content(Product.Name, "")) { SuppressPopup = true };
            ToastNotificationManager.CreateToastNotifier(id).Show(first);
        }
        catch (Exception)
        {
            return true;
        }
        for (var wait = 0; Setting is null && wait < 20; wait++) await Task.Delay(100);
        Clear();
        return IsBlocked;
    }

    private async Task Take(bool show)
    {
        if (!IsOn || await FindOutIfBlocked() || !IsOn || isStopped) return;
        isLooking = true;
        try
        {
            var started = generation;
            foreach (var reminder in await core.TakeDueReminders(Dates.Zone))
            {
                if (show && IsOn && !isStopped && started == generation) Show(reminder);
            }
        }
        catch (CoreException)
        {
            isLooking = false; // Signed out meanwhile, or the data is not there yet.
        }
    }

    private void Show(Reminder reminder)
    {
        var isTask = reminder.Target is ReminderTarget.ForTask;
        var (title, when) = (reminder.Title, Dates.Text(reminder.When));
        if (!ShowsTitles)
        {
            title = isTask ? "Task due" : "Event";
            if (!isTask && reminder.When is TaskDate.Timed timed)
            {
                (title, when) = ($"Event at {Dates.Time(timed.At)}", Dates.Name(timed.At.Date.ToDate()));
            }
        }
        else if (string.IsNullOrWhiteSpace(title))
        {
            title = isTask ? "Untitled task" : "(No title)";
        }
        // The ID can be longer than a tag, and says more than Windows has to know.
        var tag = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(reminder.Id)));
        var toast = new ToastNotification(Content(title, when, ReminderSound)) { Tag = tag };
        toast.Activated += (_, e) =>
        {
            // The Dismiss button of Windows comes as a click, too.
            var action = (e as ToastActivatedEventArgs)?.Arguments;
            queue.TryEnqueue(() =>
            {
                if (!shown.TryGetValue(tag, out var current) || !ReferenceEquals(current, toast)) return;
                shown.Remove(tag);
                if (action == "snooze") Snooze(reminder);
                else if (action != "dismiss") Opened?.Invoke(reminder.Target);
            });
        };
        shown[tag] = toast;
        try
        {
            ToastNotificationManager.CreateToastNotifier(id).Show(toast);
        }
        catch (Exception)
        {
            shown.Remove(tag); // Without this one the app still goes on.
        }
    }

    private void Snooze(Reminder reminder)
    {
        var timer = queue.CreateTimer();
        timer.IsRepeating = false;
        timer.Interval = TimeSpan.FromMinutes(SnoozeMinutes);
        timer.Tick += (_, _) =>
        {
            if (!snoozed.Contains(timer)) return;
            if (IsOn && !isStopped && IsBlocked)
            {
                timer.Interval = TimeSpan.FromMinutes(1);
                timer.Start();
                return;
            }
            snoozed.Remove(timer);
            if (IsOn && !isStopped) Show(reminder);
        };
        snoozed.Add(timer);
        timer.Start();
    }

    // With a button of its own it stays until the user dismisses it, and not for a few seconds only.
    private static XmlDocument Content(string title, string text, bool sound = false)
    {
        var content = new XmlDocument();
        var audio = sound ? "" : "<audio silent=\"true\"/>";
        content.LoadXml(
            $"""
            <toast scenario="reminder" launch="open">
              <visual><binding template="ToastGeneric"><text>{Escape(title)}</text><text>{Escape(text)}</text></binding></visual>
              {audio}
              <actions>
                <action activationType="foreground" arguments="snooze" content="Snooze"/>
                <action activationType="system" arguments="dismiss" content=""/>
              </actions>
            </toast>
            """);
        return content;
    }

    // XML has no place for control characters.
    private static string Escape(string text) => SecurityElement.Escape(string.Concat(
        text.EnumerateRunes().Where(rune => !Rune.IsControl(rune) && rune.Value is not (0xFFFE or 0xFFFF))));

    // False if Windows does not let the app write there.
    private static bool Store(Action write)
    {
        try
        {
            write();
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or SecurityException)
        {
            return false;
        }
    }

    private void Register()
    {
        using var entry = Registry.CurrentUser.CreateSubKey(key);
        entry.SetValue("DisplayName", Product.Name);
        entry.SetValue("IconUri", Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.png"));
    }

    private void SetStart(bool on)
    {
        using var run = Registry.CurrentUser.CreateSubKey(RunKey);
        if (on) run.SetValue(id, $"\"{Environment.ProcessPath}\" {arguments}");
        else run.DeleteValue(id, throwOnMissingValue: false);
    }
}
