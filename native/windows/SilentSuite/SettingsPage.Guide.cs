// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private enum GuideStep { None, Source, Android, Calendar, Contacts, Tasks, Apps }
    private GuideStep guide;
    private Button? guideSource;

    private ListKind? GuidedKind => guide switch
    {
        GuideStep.Calendar => ListKind.Event,
        GuideStep.Contacts => ListKind.Contact,
        GuideStep.Tasks => ListKind.Task,
        _ => null,
    };

    private bool CanGuide => selected == "Import" && !overview && page.CanManageLists && !page.IsLocked;
    private bool CanChangeStep => IsLoaded && CanGuide && !page.Importing && importStop is null;

    private void GuideAccess(string? restriction)
    {
        ImportGuide.Visibility = CanGuide ? Visibility.Visible : Visibility.Collapsed;
        ImportGuide.IsEnabled = GuideLater.IsEnabled = GuideNext.IsEnabled = GuideBack.IsEnabled = !page.Importing;
        NoticeText(GuideRestriction, GuidedKind is not null && GuideCopy.Visibility == Visibility.Visible ? restriction : null);
    }

    private void OnGuideStart(object sender, RoutedEventArgs e)
    {
        if (CanChangeStep) ShowGuide(GuideStep.Source);
    }

    private void OnGuideSource(object sender, RoutedEventArgs e)
    {
        if (!CanChangeStep || guide != GuideStep.Source) return;
        guideSource = (Button)sender;
        ShowGuide(guideSource == GuideAndroid ? GuideStep.Android : GuideStep.Calendar);
    }

    private void OnGuideEmpty(object sender, RoutedEventArgs e)
    {
        if (CanChangeStep && guide == GuideStep.Source) ShowGuide(GuideStep.Apps);
    }

    private void OnGuideNext(object sender, RoutedEventArgs e)
    {
        if (!CanChangeStep || GuidedKind is null) return;
        ShowGuide(guide switch
        {
            GuideStep.Calendar => GuideStep.Contacts,
            GuideStep.Contacts => GuideStep.Tasks,
            _ => GuideStep.Apps,
        });
    }

    private void OnGuideExit(object sender, RoutedEventArgs e)
    {
        if (CanChangeStep) ShowGuide(GuideStep.None);
    }

    private void OnGuideCalendar(object sender, RoutedEventArgs e)
    {
        if (CanChangeStep && guide == GuideStep.Calendar && GuideCalendar.Visibility == Visibility.Visible) page.OpenCalendar();
    }

    // Filter the existing rows in place so the same selection, picker, review and
    // account guards apply whether the user starts from the guide or the full list.
    private void ShowGuide(GuideStep step, bool saved = false, bool reset = false)
    {
        guide = step;
        var active = step != GuideStep.None;
        var file = GuidedKind is not null;
        static Visibility ShowIf(bool value) => value ? Visibility.Visible : Visibility.Collapsed;
        if (!active || step == GuideStep.Source) guideSource = null;
        StandardImport.Visibility = ShowIf(!active);
        GuideHeader.Visibility = ShowIf(active);
        GuideFooter.Visibility = ShowIf(file || step == GuideStep.Android);
        ImportFields.Style = active ? (Style)Resources["GuidePanel"] : null;
        ImportFields.Spacing = active ? 16 : 24;
        ImportFiles.Visibility = ShowIf(!active || file);
        ImportOptions.Visibility = ShowIf(!saved);
        if (!saved && destinationsReady) ImportActivity.Visibility = Visibility.Collapsed;
        foreach (var row in ImportRows.Children.OfType<StackPanel>())
            row.Visibility = ShowIf(!active || (string)row.Tag == GuidedKind?.ToString());
        if (reset) return;
        Scroll.ChangeView(null, 0, null, true);
        if (!active)
        {
            ImportGuide.Focus(FocusState.Keyboard);
            return;
        }

        GuideSources.Visibility = GuideEmpty.Visibility = ShowIf(step == GuideStep.Source);
        GuideInstall.Visibility = ShowIf(step == GuideStep.Android);
        GuideApps.Visibility = ShowIf(step == GuideStep.Apps);
        GuideCalendar.Visibility = ShowIf(saved && step == GuideStep.Calendar);
        GuideCopy.Visibility = ShowIf(file && !saved);
        GuideBack.Visibility = ShowIf(!saved);
        GuideNext.Visibility = ShowIf(file);
        GuideNext.Style = saved ? (Style)Application.Current.Resources["MainButton"] : (Style)Resources["GuideLink"];
        var action = step switch
        {
            GuideStep.Calendar => saved ? "Continue to contacts" : "Skip to contacts",
            GuideStep.Contacts => saved ? "Continue to tasks" : "Skip to tasks",
            _ => saved ? "Set up your apps" : "Skip to apps",
        };
        GuideNext.Content = saved ? action : new TextBlock { Text = action, TextDecorations = Windows.UI.Text.TextDecorations.Underline };
        AutomationProperties.SetName(GuideNext, action);
        GuideTitle.Text = step switch
        {
            GuideStep.Source => "Where is your calendar now?",
            GuideStep.Android => "Continue on Android",
            GuideStep.Calendar => "Import your calendar",
            GuideStep.Contacts => "Import your contacts",
            GuideStep.Tasks => "Import your tasks",
            _ => "Your apps",
        };
        GuideHelp.Text = GuideText(step, saved);
        GuideAccess(page.ImportRestriction());
        AutomationProperties.SetName(GuideHeading, GuideTitle.Text);
        GuideHeading.Focus(FocusState.Keyboard);
    }

    private string GuideText(GuideStep step, bool saved) => step switch
    {
        GuideStep.Source => "Start with your events. Contacts and tasks come next.",
        GuideStep.Android => "Install SilentSuite and sign in with the same account. Open Settings → Import and export. Tap Import beside your calendar or address book, then From an account on this phone. In Sync overview, open the calendar or address book and tap ⋮ → Import instead.",
        GuideStep.Calendar when saved => "Events imported. Open your calendar and check the original dates.",
        GuideStep.Contacts when saved => "Contacts imported.",
        GuideStep.Tasks when saved => "Tasks imported.",
        GuideStep.Calendar when guideSource == GuideGoogle =>
            "In Google Calendar, open Settings → Import & export → Export. Unzip the download and select the .ics files below.",
        GuideStep.Calendar when guideSource == GuideApple =>
            "On your Mac, select a calendar in Calendar, choose File → Export → Export and select the .ics file below.",
        GuideStep.Calendar when guideSource == GuideOutlook => "Save your Outlook calendar as an .ics file and choose it below.",
        GuideStep.Calendar => "Select the .ics files from your old calendar app.",
        GuideStep.Contacts when guideSource == GuideGoogle =>
            "In Google Contacts, export as vCard and choose the .vcf file below.",
        GuideStep.Contacts when guideSource == GuideApple =>
            "In Contacts on your Mac, select contacts and choose File → Export → Export vCard. Choose the .vcf file below.",
        GuideStep.Contacts when guideSource == GuideOutlook => "Choose a vCard (.vcf). Outlook CSV files won’t work here.",
        GuideStep.Contacts => "Choose a vCard (.vcf) from your contacts app.",
        GuideStep.Tasks => "Choose an .ics file containing tasks (VTODO) or a Todoist CSV export. Google Tasks JSON files aren’t supported.",
        _ => "Use the same account on each device. Save new entries in SilentSuite to sync them.",
    };
}
