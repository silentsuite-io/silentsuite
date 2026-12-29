// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Dispatching;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private DispatcherQueueTimer? trialTimer;
    private int trialRequest;
    private uint trialDays;
    private long trialDeadline;

    // Both surfaces use this local notice. It never grants access or decides that a trial ended.
    private bool TrialActive => trialDays > 0 && Environment.TickCount64 < trialDeadline &&
        !IsLocked && session is SessionState.SignedIn { Hosted: true, Access: AccountAccess.ReadWrite };

    private string DaysLeft => trialDays == 1 ? Translate("1 day left") :
        string.Format(Translate("{0} days left"), trialDays);

    internal string? TrialLabel => TrialActive ? $"{Translate("Free trial")} · {DaysLeft}" : null;

    private void ShowTrial()
    {
        Side.ShowTrial(TrialLabel, TrialActive
            ? $"{Translate("Free trial")}, {DaysLeft}. {Translate("Subscription details")}" : "");
        if (SectionArea.Content is SettingsPage settings) settings.ShowTrial();
    }

    internal void ClearTrial()
    {
        trialRequest++;
        trialTimer?.Stop();
        trialTimer = null;
        trialDays = 0;
        ShowTrial();
    }

    internal async void RefreshTrial()
    {
        if (!IsLoaded || IsLocked || session is not SessionState.SignedIn { Hosted: true, Access: AccountAccess.ReadWrite } owner)
        {
            ClearTrial();
            return;
        }
        if (!TrialActive && trialDays > 0) ClearTrial();
        var request = ++trialRequest;
        var started = Environment.TickCount64;
        TrialCountdown? value;
        try { value = await core.TrialCountdown(owner); }
        catch (CoreException) { value = null; }
        if (request != trialRequest || !IsLoaded || !ReferenceEquals(session, owner)) return;
        if (IsLocked || value is not { DaysLeft: > 0, RefreshAfterMs: > 0 })
        {
            ClearTrial();
            return;
        }

        // Do not extend the notice by the time spent waiting for the UI thread.
        trialTimer?.Stop();
        trialDeadline = started + value.RefreshAfterMs;
        trialDays = value.DaysLeft;
        ShowTrial();
        var timer = DispatcherQueue.CreateTimer();
        trialTimer = timer;
        timer.IsRepeating = false;
        timer.Interval = TimeSpan.FromMilliseconds(Math.Max(1, trialDeadline - Environment.TickCount64));
        timer.Tick += (sender, _) =>
        {
            if (trialTimer != sender) return;
            ClearTrial();
            RefreshTrial();
        };
        timer.Start();
    }

    private async void OpenTrial()
    {
        var owner = session;
        var source = SectionArea.Content;
        bool Current() => IsLoaded && TrialActive && ReferenceEquals(session, owner) &&
            ReferenceEquals(SectionArea.Content, source) && !IsSaving && !SavingLabel && WelcomePage is null;
        if (!Current() || !Tasks.LeaveRow() || !await LeaveNote() || !Current()) return;
        Side.Choose(Place.Settings);
        if (SectionArea.Content is SettingsPage settings) settings.OpenSubscription();
    }
}
