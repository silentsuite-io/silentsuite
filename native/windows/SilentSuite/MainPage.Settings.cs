// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private int settingsRequest;
    private bool savingSettings;
    internal WindowChoices WindowPreferences => choices;
    internal bool HasDayBounds { get; private set; }

    private bool checkWelcome;
    private SettingsPage? WelcomePage => EditorArea.Content as SettingsPage;
    private SettingsPage? ImportPage => WelcomePage ?? SectionArea.Content as SettingsPage;

    private int welcomeRequest;

    private bool WelcomeReady => IsLoaded && !IsEditing && !IsSaving && !SavingLabel && !writingList &&
        !Messages.IsAsking && deferredReminder is null && ImportRestriction(welcome: true) is null;

    private bool CanOfferWelcome => WelcomeReady && waiting.Length == 0 && CopyStatus?.WaitingChanges == 0 &&
        Dates.Settings?.Unsent != true;

    private async void CheckWelcome()
    {
        if (!checkWelcome || !IsLoaded || place != Place.Calendar) return;
        var request = ++welcomeRequest;
        if (!CanOfferWelcome || ImportOwner is not { } owner)
        {
            WelcomeEntry.Visibility = Visibility.Collapsed;
            return;
        }
        try
        {
            var eligible = await core.FirstImport();
            if (request != welcomeRequest || !checkWelcome || !ReferenceEquals(session, owner)) return;
            if (!eligible || !CanOfferWelcome)
            {
                WelcomeEntry.Visibility = Visibility.Collapsed;
                return;
            }
            BringData.Content = Translate("Bring your data");
            SkipWelcome.Content = Translate("Not now");
            WelcomeEntry.Visibility = Visibility.Visible;
        }
        catch (CoreException)
        {
            if (request == welcomeRequest) WelcomeEntry.Visibility = Visibility.Collapsed;
        }
    }

    private void HideWelcomeEntry()
    {
        checkWelcome = false;
        welcomeRequest++;
        WelcomeEntry.Visibility = Visibility.Collapsed;
    }

    private void OnBringData(object sender, RoutedEventArgs e) => ChooseWelcome(ReferenceEquals(sender, BringData));

    internal async void ChooseWelcome(bool open, SettingsPage? source = null)
    {
        if (!WelcomeReady || ImportOwner is not { } owner ||
            (source is null ? !checkWelcome || !CanOfferWelcome : !ReferenceEquals(SectionArea.Content, source))) return;
        HideWelcomeEntry();
        var request = welcomeRequest;
        try
        {
            if (await core.SessionState() != owner || !ReferenceEquals(session, owner) ||
                request != welcomeRequest || !WelcomeReady || (source is not null && !source.CanResumeWelcome)) return;
            if (open)
            {
                EditorArea.Content = new SettingsPage(core, this, owner, OpenReminders, welcome: true);
                ShowPane(false);
            }
            else Side.FocusOn(place);
            await core.SetDeviceValue("import.welcome", "seen");
        }
        catch (CoreException) { } // If the marker cannot be saved the entry may be offered again.
    }

    internal void CloseWelcome()
    {
        if (WelcomePage is not { } welcome) return;
        welcome.StopImport();
        CloseEditor();
        if (SectionArea.Content is SettingsPage settings) settings.ReturnFromWelcome();
        else Side.FocusOn(place);
    }

    internal bool Importing { get; private set; }
    internal bool ChoosingFree { get; private set; }
    internal bool SendingInvite { get; private set; }
    internal bool IsDemo { get; init; }
    internal bool ChangingTwoFactor { get; private set; }
    // MainPage lives for just one account. Keep the last reading across
    // Settings visits, never permission to write.
    internal bool? LastBirthdays { get; set; }
    internal bool ChangingBirthdays { get; private set; }
    internal bool HoldingSettings => ChangingOfflineCopy || Importing || ChoosingFree || PlanningBusy ||
        SendingInvite || ChangingTwoFactor || ChangingBirthdays || writingNoteLinks;

    internal bool BirthdayOwner(SettingsPage source, SessionState.SignedIn owner) =>
        ReferenceEquals(SectionArea.Content, source) && ReferenceEquals(session, owner) &&
        IsLoaded && !IsDemo && !IsEditing && !IsLocked && !writingList && !SavingLabel && !savingSettings &&
        isStored && owner is { Hosted: false, Remembered: true, Access: AccountAccess.ReadWrite } &&
        waiting.Length == 0 && CopyStatus is { LastSynced: not null, WaitingChanges: 0,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed), Phase: SyncPhase.Idle or SyncPhase.Syncing };

    internal bool BeginBirthdays(SettingsPage source, SessionState.SignedIn owner)
    {
        if (IsSaving || !BirthdayOwner(source, owner) || CopyStatus?.Phase != SyncPhase.Idle) return false;
        ChangingBirthdays = true;
        return HoldSettings(source);
    }

    internal bool EndBirthdays(SettingsPage source, SessionState.SignedIn owner)
    {
        ChangingBirthdays = false;
        return ReleaseSettings(source, owner);
    }

    private bool ReadyForAccountChange => CanManageLists && !IsLocked && !IsSaving && !SavingLabel && !writingList &&
        CopyStatus is { Phase: SyncPhase.Idle, WaitingChanges: 0 };

    internal bool CanInvite => ReadyForAccountChange;
    internal bool CanChangeTwoFactor => !IsDemo && ReadyForAccountChange && !IsEditing && CopyStatus?.LastSynced is not null;

    internal bool BeginTwoFactor(SettingsPage source)
    {
        if (!CanChangeTwoFactor || !ReferenceEquals(SectionArea.Content, source)) return false;
        ChangingTwoFactor = true;
        return HoldSettings(source);
    }

    internal bool EndTwoFactor(SettingsPage source, SessionState.SignedIn owner)
    {
        ChangingTwoFactor = false;
        return ReleaseSettings(source, owner);
    }

    internal bool InterceptSecurityClose()
    {
        if (!ChangingTwoFactor) return false;
        (SectionArea.Content as SettingsPage)?.DismissSecurityPrompt();
        return true;
    }

    internal bool DismissInvite() => (SectionArea.Content as SettingsPage)?.DismissInvite() == true;

    internal bool BeginInvite(SettingsPage source)
    {
        if (!CanInvite || !ReferenceEquals(SectionArea.Content, source)) return false;
        SendingInvite = true;
        return HoldSettings(source);
    }

    internal bool EndInvite(SettingsPage source, SessionState.SignedIn owner)
    {
        SendingInvite = false;
        return ReleaseSettings(source, owner);
    }

    internal string? ImportRestriction(bool approved = false, bool welcome = false) => session switch
    {
        SessionState.SignedIn { Hosted: true } when !welcome => "Use the web app to import files for this account.",
        SessionState.SignedIn { Access: AccountAccess.ReadOnly } => "This account is read-only.",
        SessionState.SignedIn { Access: AccountAccess.Unconfirmed } => "Sync to confirm write access before importing.",
        _ when IsLocked => "Connect and sync before importing files.",
        not SessionState.SignedIn => "Sign in again before importing files.",
        SessionState.SignedIn { Remembered: false } => "Choose “Keep me signed in on this device” when signing in to import files.",
        _ when !isStored || copyState == OfflineCopy.Failed => "Windows could not store your data. Check device storage and sign in again.",
        _ when CopyStatus?.Phase == SyncPhase.Offline => "Reconnect and sync before importing files.",
        _ when !ImportReader.CanProceed(CopyStatus, approved) => "Finish syncing before importing files.",
        _ => null,
    };

    internal SessionState.SignedIn? ImportOwner => session as SessionState.SignedIn;

    internal bool BeginImport(SettingsPage source)
    {
        if (IsSaving || ImportRestriction(welcome: source.Welcome) is not null ||
            !ReferenceEquals(ImportPage, source)) return false;
        ImportSummary.IsOpen = false;
        Importing = true;
        return HoldSettings(source);
    }

    internal bool BeginFreeChoice(SettingsPage source)
    {
        if (IsSaving || SavingLabel || !ReferenceEquals(SectionArea.Content, source)) return false;
        ChoosingFree = true;
        return HoldSettings(source);
    }

    private bool HoldSettings(SettingsPage source)
    {
        Top.IsEnabled = Side.IsEnabled = Waiting.IsEnabled = SignInButton.IsEnabled = false;
        source.SettingsBusy(true);
        return true;
    }

    internal bool EndImport(SettingsPage source, SessionState.SignedIn owner)
    {
        Importing = false;
        return ReleaseSettings(source, owner);
    }

    internal bool EndFreeChoice(SettingsPage source, SessionState.SignedIn owner)
    {
        ChoosingFree = false;
        return ReleaseSettings(source, owner);
    }

    private bool ReleaseSettings(SettingsPage source, SessionState.SignedIn owner)
    {
        Top.IsEnabled = Side.IsEnabled = Waiting.IsEnabled = SignInButton.IsEnabled = true;
        if (ReferenceEquals(ImportPage, source)) source.SettingsBusy(false);
        return !ResumeReminder(owner) && ReferenceEquals(ImportPage, source);
    }

    private bool ResumeReminder(SessionState.SignedIn owner)
    {
        var target = deferredReminder;
        deferredReminder = null;
        if (target is not null && IsLoaded && !IsLocked && ReferenceEquals(session, owner))
        {
            Open(target);
            return true;
        }
        return false;
    }

    // MainPage belongs to one account and server. Keep only the outcome and counts
    // when a lock, session refresh or reminder has replaced the review.
    internal void ShowImportSummary(string result)
    {
        ImportSummary.Message = result;
        ImportSummary.IsOpen = true;
    }

    internal void StopImport()
    {
        if (Importing && ImportPage is { } settings) settings.StopImport();
    }

    internal bool ChangingOfflineCopy { get; private set; }
    private ReminderTarget? deferredReminder;
    private bool deferredSync;
    internal bool ClosingAfterCopy { get; private set; }

    internal void NotifyCopyClosing()
    {
        if (!ChangingOfflineCopy || SectionArea.Content is not SettingsPage settings) return;
        ClosingAfterCopy = true;
        settings.ShowOfflineCopy();
    }

    internal string? CopyRestriction => session switch
    {
        not SessionState.SignedIn => "Sign in again to change the offline copy.",
        _ when IsLocked => "Connect to the internet to change the offline copy.",
        _ when !isStored || copyState == OfflineCopy.Failed => "Windows could not store your data. Check device storage and sign in again.",
        SessionState.SignedIn { Remembered: false } => "Choose “Keep me signed in on this device” when signing in to use an offline copy.",
        _ when CopyStatus is null => "Sync to check the offline copy.",
        _ => null,
    };

    internal void ChangeOfflineCopy(SettingsPage source, bool keep) => Try(async () =>
    {
        if (IsSaving || CopyRestriction is not null || session is not SessionState.SignedIn owner) return;
        bool Current() => IsLoaded && source.IsLoaded && ReferenceEquals(SectionArea.Content, source) && ReferenceEquals(session, owner);
        if (!Current()) return;

        var restoreFocus = source.CopyHasFocus;
        ChangingOfflineCopy = true;
        Side.IsEnabled = Waiting.IsEnabled = SignInButton.IsEnabled = false;
        try
        {
            source.SettingsBusy(true);
            // The core applies this operation to its current account. Keep navigation
            // closed from the identity check until the new storage state is known.
            var state = await core.SessionState();
            if (!Current() || CopyRestriction is not null ||
                state is not SessionState.SignedIn { Remembered: true } user ||
                user.Username != owner.Username || user.ServerUrl != owner.ServerUrl) return;
            try
            {
                await core.SetOfflineCopy(keep);
            }
            catch (CoreException)
            {
                if (Current()) Tell(keep ? "Could not save an offline copy. Check device storage and try again."
                    : "Could not confirm removal. Close and reopen SilentSuite.");
            }
            // Even a failed write may have changed the storage state.
            if (!Current()) return;
            CopyStatus = null;
            await RefreshSync();
        }
        finally
        {
            ChangingOfflineCopy = false;
            ClosingAfterCopy = false;
            Side.IsEnabled = Waiting.IsEnabled = SignInButton.IsEnabled = true;
            var reminder = deferredReminder;
            deferredReminder = null;
            if (ReferenceEquals(SectionArea.Content, source)) source.SettingsBusy(false);
            if (Current() && reminder is not null && !IsLocked) Open(reminder);
            else if (Current() && restoreFocus) source.RestoreCopyFocus();
            if (deferredSync)
            {
                deferredSync = false;
                if (IsLoaded) LoadSync();
            }
        }
    });

    internal void OpenCalendar()
    {
        if (!IsLocked && !HoldingSettings) Side.Choose(Place.Calendar);
    }

    internal void OpenAdministration()
    {
        if (!IsLocked && session is SessionState.SignedIn { Hosted: false }) Side.Choose(Place.Admin);
    }

    internal void ReadSettings() => Try(async () =>
    {
        if (savingSettings || IsLocked || session is not SessionState.SignedIn) return;
        var request = ++settingsRequest;
        if (Dates.Settings is null)
        {
            // What this device holds counts at once. The server can take long to answer.
            try
            {
                var kept = await core.KeptSettings();
                if (request != settingsRequest || !IsLoaded || session is not SessionState.SignedIn) return;
                ApplySettings(kept.Settings);
            }
            catch (CoreException) { }
        }
        var values = await core.Settings();
        if (request == settingsRequest && IsLoaded && session is SessionState.SignedIn) ApplySettings(values);
    });

    internal void ChangeSetting(string key, string value) =>
        SaveSettings(() => core.ChangeSetting(key, value));

    internal void SendSettings()
    {
        if (IsLocked || !CanManageLists) return;
        SaveSettings(async () =>
        {
            var result = await core.SendSettings();
            if (result != ListStatus.Done)
                Tell(result == ListStatus.Unconfirmed ? "Settings sync was not confirmed. Check again after syncing."
                    : "Settings could not be sent. Your changes are still on this device.");
            return await core.Settings();
        });
    }

    private void SaveSettings(Func<Task<DesktopSettings>> save) => Try(async () =>
    {
        if (savingSettings || IsLocked || !IsLoaded || session is not SessionState.SignedIn) return;
        savingSettings = true;
        settingsRequest++;
        var page = SectionArea.Content as SettingsPage;
        page?.Busy(true);
        var tasks = (TaskSection)sections[Place.Tasks];
        tasks.SavingPreferences(true);
        try
        {
            var values = await save();
            if (IsLoaded) ApplySettings(values);
        }
        finally
        {
            savingSettings = false;
            tasks.SavingPreferences(false);
            page?.Busy(false);
            if (SectionArea.Content is SettingsPage current) current.ShowValues();
        }
    });

    private void ApplySettings(DesktopSettings values)
    {
        // Local edits return Loaded=false even after a successful initial merge.
        HasDayBounds |= values.Loaded;
        var before = Dates.Settings;
        var today = Dates.Today;
        Dates.Settings = values;
        if (before != values)
        {
            ((CalendarSection)sections[Place.Calendar]).ApplySettings(today);
            ((TaskSection)sections[Place.Tasks]).ApplySettings(values);
            sections[Place.Notes].OnTimeChanged();
        }
        if (SectionArea.Content is SettingsPage page) page.ShowValues();
    }
}
