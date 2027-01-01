// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

internal sealed record HolidayOptions(string Country, string Region, bool Highlight)
{
    internal const string Key = "calendar.holidays";

    internal static HolidayOptions Read(string? value) => value?.Split('|') is [var country, var region, var highlight]
        ? new(country, region, highlight == "1") : new("", "", false);

    internal string Value => $"{Country}|{Region}|{(Highlight ? 1 : 0)}";
    internal Occurrence[] Days(string language) => Country.Length == 0 ? [] :
        SilentsuiteCoreMethods.PublicHolidays(language, Country, Region);
}

public sealed partial class MainPage
{
    internal HolidayOptions? Holidays { get; private set; }
    internal bool SavingHolidays { get; private set; }
    private int holidayRead;

    private async void ReadHolidays()
    {
        int request = ++holidayRead;
        var owner = session;
        Holidays = null;
        if (IsLocked || owner is not SessionState.SignedIn) return;
        try
        {
            var value = await core.DeviceValue(HolidayOptions.Key);
            if (request != holidayRead || !ReferenceEquals(session, owner) || IsLocked || !IsLoaded) return;
            Holidays = HolidayOptions.Read(value);
            if (SectionArea.Content is SettingsPage settings) settings.ShowHolidays();
            if (Holidays.Country.Length > 0) sections[Place.Calendar].ShowItems();
        }
        catch (CoreException) { } // Leave unreadable preferences unavailable.
    }

    internal async void SetHolidays(HolidayOptions next)
    {
        if (SavingHolidays || Holidays is null || Holidays == next || !IsLoaded || IsLocked ||
            session is not SessionState.SignedIn || SectionArea.Content is not SettingsPage settings) return;
        var owner = session;
        SavingHolidays = true;
        // Let the picker finish committing the selection before changing its enabled state.
        DispatcherQueue.TryEnqueue(() =>
        {
            if (SavingHolidays && ReferenceEquals(SectionArea.Content, settings)) settings.ShowHolidays();
        });
        try
        {
            await core.SetDeviceValue(HolidayOptions.Key, next.Value);
            if (IsLoaded && ReferenceEquals(session, owner) && !IsLocked)
            {
                Holidays = next;
                // Settings is normally current here. The calendar keeps its rendered days across visits.
                sections[Place.Calendar].ShowItems();
            }
        }
        catch (CoreException error)
        {
            if (IsLoaded && ReferenceEquals(session, owner)) Tell(Messages.For(error));
        }
        finally
        {
            SavingHolidays = false;
            DispatcherQueue.TryEnqueue(() =>
            {
                if (SectionArea.Content is SettingsPage current) current.ShowHolidays();
            });
        }
    }
}

public sealed partial class SettingsPage
{
    private bool fillingHolidays;
    private (HolidayOptions? Options, string Language)? shownHolidayOptions;

    internal void ShowHolidays()
    {
        if (Welcome || selected != "Experimental") return;
        var language = page.AppLanguage;
        var options = page.Holidays;
        HolidayCountry.IsEnabled = HolidayRegion.IsEnabled = HolidayHighlight.IsEnabled =
            options is not null && !page.IsLocked && !page.SavingHolidays;
        if (page.SavingHolidays) return;
        var previous = shownHolidayOptions;
        shownHolidayOptions = (options, language);
        fillingHolidays = true;
        try
        {
            var choice = options ?? new HolidayOptions("", "", false);
            var regions = SilentsuiteCoreMethods.HolidayPlaces(language, choice.Country);
            // Never replace the collection that owns a live menu item.
            if (previous?.Language != language)
            {
                var countries = SilentsuiteCoreMethods.HolidayPlaces(language, null);
                Fill(HolidayCountry, "Public holidays", "None", countries.OrderBy(c => c.Name));
            }
            if (previous?.Language != language || previous?.Options?.Country != choice.Country)
                Fill(HolidayRegion, "State or region", "Choose a region", regions);
            Select(HolidayCountry, choice.Country);
            Select(HolidayRegion, choice.Region);
            HolidayRegion.Visibility = regions.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            HolidayHighlight.Content = page.Translate("Highlight public holidays");
            HolidayHighlight.IsChecked = choice.Highlight;
            var rows = choice.Days(language);
            var description = page.Translate("Full days · No local holidays · This device only");
            var years = rows.Select(row => ((EventSpan.AllDay)row.Span).FirstDay.Year).ToArray();
            HolidayInfo.Text = years.Length > 0 ? $"{years.Min()}–{years.Max()} · {description}" :
                regions.Length > 0 ? page.Translate("Choose a state or region to show holidays.") : description;
        }
        finally { fillingHolidays = false; }

        void Fill(ComboBox box, string label, string empty, IEnumerable<HolidayPlace> places)
        {
            box.Header = page.Translate(label);
            AutomationProperties.SetName(box, page.Translate(label));
            box.Items.Clear();
            box.Items.Add(new ComboBoxItem { Content = page.Translate(empty), Tag = "" });
            foreach (var p in places) box.Items.Add(new ComboBoxItem { Content = p.Name, Tag = p.Code });
        }

        static void Select(ComboBox box, string code)
        {
            if (box.SelectedItem is ComboBoxItem { Tag: string selectedCode } && selectedCode == code) return;
            box.SelectedItem = box.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == code) ?? box.Items[0];
        }
    }

    private void OnHolidayPlace(object sender, SelectionChangedEventArgs e)
    {
        if (fillingHolidays || page.Holidays is not { } old ||
            sender is not ComboBox { SelectedItem: ComboBoxItem { Tag: string code } }) return;
        page.SetHolidays(ReferenceEquals(sender, HolidayCountry) ? old with { Country = code, Region = "" }
            : old with { Region = code });
    }

    private void OnHolidayHighlight(object sender, RoutedEventArgs e)
    {
        if (page.Holidays is { } old) page.SetHolidays(old with { Highlight = HolidayHighlight.IsChecked == true });
    }
}
