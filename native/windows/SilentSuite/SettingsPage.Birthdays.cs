// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private int birthdayRequest;
    private bool checkingBirthdays;
    private bool birthdayPremium;
    private SessionState.SignedIn? birthdayOwner;

    private bool BirthdayPage => IsLoaded && !overview && selected == "Extras" && !Welcome;

    private void ClearBirthdayCheck()
    {
        birthdayRequest++;
        checkingBirthdays = birthdayPremium = false;
        birthdayOwner = null;
        BirthdayOutcome.Visibility = Visibility.Collapsed;
    }

    internal void OnBirthdaySync(SyncStatus? previous, SyncStatus status)
    {
        if (!BirthdayPage || page.ChangingBirthdays) return;
        if (ManagedList.SyncFinished(previous, status)) CheckBirthdays();
        else if (status.Phase != SyncPhase.Idle)
        {
            birthdayOwner = null;
            ShowBirthdayAccess();
        }
    }

    internal void ShowBirthdayAccess()
    {
        if (!BirthdayPage) return;
        var available = signedIn && !page.IsLocked;
        var fresh = available && birthdayOwner is not null && ReferenceEquals(birthdayOwner, page.TaskSession);
        BirthdaysCalendar.Content = page.Translate("Birthdays calendar");
        BirthdaysCalendar.IsChecked = available && !birthdayPremium ? page.LastBirthdays : null;
        BirthdaysCalendar.IsEnabled = fresh && !page.IsSaving && page.BirthdayOwner(this, birthdayOwner!) &&
            page.CopyStatus?.Phase == SyncPhase.Idle;
        RefreshBirthdays.Content = page.Translate("Refresh");
        RefreshBirthdays.IsEnabled = available && !checkingBirthdays && !page.IsSaving;
        BirthdayStatus.Text = page.Translate(page.ChangingBirthdays ? "Updating the Birthdays calendar…"
            : checkingBirthdays ? "Checking the Birthdays calendar…"
            : birthdayPremium && available ? "The birthday calendar is available on Premium."
            : !fresh ? "Birthdays state is unavailable."
            : !BirthdaysCalendar.IsEnabled ? "To change Birthdays, stay signed in to a writable self-hosted account and finish syncing."
            : "");
        BirthdayStatus.Visibility = BirthdayStatus.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    private void OnRefreshBirthdays(object sender, RoutedEventArgs e)
    {
        if (!RefreshBirthdays.IsEnabled) return;
        BirthdayOutcome.Visibility = Visibility.Collapsed;
        CheckBirthdays();
    }

    private async void CheckBirthdays()
    {
        if (!BirthdayPage || page.ChangingBirthdays) return;
        var request = ++birthdayRequest;
        birthdayOwner = null;
        checkingBirthdays = birthdayPremium = false;
        if (!signedIn || page.IsLocked || page.TaskSession is not SessionState.SignedIn owner)
        {
            ShowBirthdayAccess();
            return;
        }
        bool Current() => request == birthdayRequest && BirthdayPage && !page.IsLocked &&
            ReferenceEquals(page.TaskSession, owner);
        checkingBirthdays = true;
        ShowBirthdayAccess();
        try
        {
            if (owner.Hosted)
            {
                var account = await core.AccountDetails();
                if (!Current() || (await core.SyncStatus()).CopyState == OfflineCopy.Locked ||
                    await core.SessionState() != owner || !Current()) return;
                if (account.Plan == "free")
                {
                    birthdayPremium = true;
                    return;
                }
            }
            var value = await core.Birthdays(owner);
            if (!Current() || (await core.SyncStatus()).CopyState == OfflineCopy.Locked ||
                await core.SessionState() != owner || !Current()) return;
            page.LastBirthdays = value;
            birthdayOwner = owner;
        }
        catch (CoreException)
        {
            // An incomplete listing says nothing about whether the calendar exists.
        }
        finally
        {
            if (request == birthdayRequest)
            {
                checkingBirthdays = false;
                ShowBirthdayAccess();
            }
        }
    }

    private async void OnBirthdays(object sender, RoutedEventArgs e)
    {
        // Click is user-only. Neither restoring the old value nor reading back a
        // new one may start another write.
        BirthdaysCalendar.IsChecked = page.LastBirthdays;
        if (!BirthdayPage || !BirthdaysCalendar.IsEnabled || page.LastBirthdays is not bool enabled ||
            birthdayOwner is not { } owner || !page.BeginBirthdays(this, owner)) return;
        birthdayRequest++;
        birthdayOwner = null;
        BirthdayOutcome.Visibility = Visibility.Collapsed;
        ShowBirthdayAccess();
        var result = BirthdayProgress.Unconfirmed;
        try
        {
            result = await ChangeBirthdays(owner, enabled);
        }
        catch (CoreException)
        {
            // The server might already have accepted a batch. Only read back.
        }
        finally
        {
            if (page.EndBirthdays(this, owner) && BirthdayPage)
            {
                if (ReferenceEquals(page.TaskSession, owner) && !page.IsLocked)
                {
                    BirthdayOutcome.Text = page.Translate(result switch
                    {
                        BirthdayProgress.Done => "",
                        BirthdayProgress.More => "The last batch was saved. Sync and check the calendar. Some birthdays may still need updating.",
                        BirthdayProgress.Changed => "Birthdays changed elsewhere. Sync and check the calendar.",
                        BirthdayProgress.Refused => "Couldn’t change the Birthdays calendar. Sync and check the calendar.",
                        _ => "The birthday update is unconfirmed. Sync and check the calendar before trying again.",
                    });
                    BirthdayOutcome.Visibility = result == BirthdayProgress.Done ? Visibility.Collapsed : Visibility.Visible;
                }
                CheckBirthdays();
            }
        }
    }

    private async Task<BirthdayProgress> ChangeBirthdays(SessionState.SignedIn owner, bool disabling)
    {
        bool Current() => BirthdayPage && page.ChangingBirthdays && page.BirthdayOwner(this, owner);
        var action = disabling ? BirthdayAction.Disable : BirthdayAction.Enable;
        var continuing = false;
        while (Current())
        {
            var status = await core.SyncStatus();
            // The previous batch can start a sync. Wait only between confirmed
            // batches, never to initiate an action the user requested while busy.
            for (var poll = 0; continuing && poll < 240 && Current() &&
                status is { Phase: SyncPhase.Syncing or SyncPhase.Idle, WaitingChanges: 0, LastSynced: not null,
                    CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) } &&
                (status.Phase == SyncPhase.Syncing || page.CopyStatus?.Phase == SyncPhase.Syncing); poll++)
            {
                await Task.Delay(250);
                if (!Current()) return BirthdayProgress.More;
                status = await core.SyncStatus();
            }
            if (!Current() || status is not { Phase: SyncPhase.Idle, WaitingChanges: 0, LastSynced: not null,
                CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) } ||
                (await core.WaitingChanges()).Length != 0 || await core.SessionState() != owner || !Current() ||
                page.CopyStatus?.Phase != SyncPhase.Idle)
                return continuing ? BirthdayProgress.More : BirthdayProgress.Unconfirmed;
            var result = await core.SetBirthdays(owner, action);
            if (result != BirthdayProgress.More) return result;
            continuing = true;
            action = disabling ? BirthdayAction.Disable : BirthdayAction.Refresh;
            await Task.Yield();
        }
        return continuing ? BirthdayProgress.More : BirthdayProgress.Unconfirmed;
    }
}
