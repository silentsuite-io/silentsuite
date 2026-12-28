// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private int settingsRequest;
    private bool savingSettings;
    internal WindowChoices WindowPreferences => choices;
    internal bool HasDayBounds { get; private set; }

    internal void OpenAdministration()
    {
        if (!IsLocked && session is SessionState.SignedIn { Hosted: false }) Side.Choose(Place.Admin);
    }

    internal void ReadSettings() => Try(async () =>
    {
        if (savingSettings || IsLocked || session is not SessionState.SignedIn) return;
        var request = ++settingsRequest;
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
