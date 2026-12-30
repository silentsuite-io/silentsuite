// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml.Automation;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private DispatcherQueueTimer? trialTimer;
    private int noticeRequest;
    private uint trialDays;
    private long trialDeadline;
    private EndedNotice? ended;

    // Access alone tells us nothing about a particular subscription or payment.
    internal string? EndedTitle => IsLocked || session is not SessionState.SignedIn
        { Hosted: true, Access: AccountAccess.ReadOnly } ? null : ended switch
        {
            EndedNotice.Trial => Translate("Your free trial ended."),
            EndedNotice.Access => Translate("Your access ended."),
            _ => null,
        };

    internal void ShowEndedBanner()
    {
        var title = EndedTitle;
        if (session is SessionState.SignedIn { Access: AccountAccess.ReadOnly })
        {
            AccountNote.Message = title is null ? Translate("This account is read-only.") : null;
            AccountNote.IsOpen = title is null;
        }
        var show = title is not null && SectionArea.Content is not SettingsPage { ShowsEndedCard: true };
        EndedText.Text = show ? $"{title} {Translate("Your data is safe and read-only.")}" : "";
        EndedPlan.Content = Translate(ended == EndedNotice.Trial ? "Subscribe" : "Subscription");
        AutomationProperties.SetHelpText(EndedPlan, Translate("Subscription details"));
        EndedExport.Content = Translate("Export data");
        EndedBanner.Visibility = VisibleIf(show);
    }

    // Both surfaces use this local notice. It never grants access or decides that a trial ended.
    private bool TrialActive => trialDays > 0 && Environment.TickCount64 < trialDeadline &&
        !IsLocked && session is SessionState.SignedIn { Hosted: true, Access: AccountAccess.ReadWrite };

    private string DaysLeft => trialDays == 1 ? Translate("1 day left") :
        string.Format(Translate("{0} days left"), trialDays);

    internal string? TrialLabel => TrialActive ? $"{Translate("Free trial")} · {DaysLeft}" : null;

    private void ShowAccountNotice()
    {
        Side.ShowTrial(TrialLabel, TrialActive
            ? $"{Translate("Free trial")}, {DaysLeft}. {Translate("Subscription details")}" : "");
        if (SectionArea.Content is SettingsPage settings) settings.ShowAccountNotice();
        else ShowEndedBanner();
    }

    // On teardown invalidate timer callbacks and reads without repainting detached XAML.
    internal void StopAccountNotice()
    {
        noticeRequest++;
        trialTimer?.Stop();
        trialTimer = null;
        trialDays = 0;
        ended = null;
    }

    internal void ClearAccountNotice()
    {
        StopAccountNotice();
        ShowAccountNotice();
    }

    internal async void RefreshAccountNotice()
    {
        if (!IsLoaded || IsLocked || session is not SessionState.SignedIn
            { Hosted: true, Access: AccountAccess.ReadOnly or AccountAccess.ReadWrite } owner)
        {
            ClearAccountNotice();
            return;
        }
        if (!TrialActive && trialDays > 0) ClearAccountNotice();
        var request = ++noticeRequest;
        bool Current() => request == noticeRequest && IsLoaded && ReferenceEquals(session, owner);
        if (owner.Access == AccountAccess.ReadOnly)
        {
            EndedNotice? notice;
            try { notice = await core.EndedNotice(owner); }
            catch (CoreException) { notice = null; }
            if (!Current()) return;
            ended = IsLocked ? null : notice;
            ShowAccountNotice();
            return;
        }
        var started = Environment.TickCount64;
        TrialCountdown? value;
        try { value = await core.TrialCountdown(owner); }
        catch (CoreException) { value = null; }
        if (!Current()) return;
        if (IsLocked || value is not { DaysLeft: > 0, RefreshAfterMs: > 0 })
        {
            ClearAccountNotice();
            return;
        }

        // Do not extend the notice by the time spent waiting for the UI thread.
        trialTimer?.Stop();
        trialDeadline = started + value.RefreshAfterMs;
        trialDays = value.DaysLeft;
        ShowAccountNotice();
        var timer = DispatcherQueue.CreateTimer();
        trialTimer = timer;
        timer.IsRepeating = false;
        timer.Interval = TimeSpan.FromMilliseconds(Math.Max(1, trialDeadline - Environment.TickCount64));
        timer.Tick += (sender, _) =>
        {
            if (trialTimer != sender) return;
            ClearAccountNotice();
            RefreshAccountNotice();
        };
        timer.Start();
    }

    internal async void OpenNoticeSettings(bool export = false, bool fromTrial = false)
    {
        var owner = session;
        var source = SectionArea.Content;
        var notice = ended;
        bool Current() => IsLoaded && ReferenceEquals(session, owner) && ReferenceEquals(SectionArea.Content, source)
            && (fromTrial ? TrialActive : EndedTitle is not null && ended == notice)
            && !IsSaving && !SavingLabel && !writingList && WelcomePage is null && !Messages.IsAsking
            && source is not SettingsPage { BlockingNoticeNavigation: true };
        if (!Current() || !Tasks.LeaveRow() || !await LeaveNote() || !Current() || IsEditing) return;
        Side.Choose(Place.Settings);
        if (SectionArea.Content is SettingsPage settings) settings.OpenNoticeSection(export);
    }
}
