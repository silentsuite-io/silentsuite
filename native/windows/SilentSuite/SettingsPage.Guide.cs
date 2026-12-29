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

    private ListKind? GuidedKind => guide switch
    {
        GuideStep.Calendar => ListKind.Event,
        GuideStep.Contacts => ListKind.Contact,
        GuideStep.Tasks => ListKind.Task,
        _ => null,
    };

    private bool CanGuide => selected == "Import" && !overview && page.CanManageLists && !page.IsLocked;
    private bool CanChangeStep => IsLoaded && CanGuide && !page.Importing && importStop is null;

    private void OnImportActionsSizeChanged(object sender, SizeChangedEventArgs e) => FitImportActions();

    private void FitImportActions()
    {
        // Measure the translated labels at the user's text scale before laying them side by side.
        var unlimited = new Windows.Foundation.Size(float.PositiveInfinity, float.PositiveInfinity);
        ImportGuide.Measure(unlimited);
        ResumeWelcome.Measure(unlimited);
        var needed = ImportGuide.DesiredSize.Width + ResumeWelcome.DesiredSize.Width + ImportActions.Spacing;
        // A horizontal stack can report its full desired width even when clipped.
        ImportActions.Orientation = needed <= StandardImport.ActualWidth ? Orientation.Horizontal : Orientation.Vertical;
    }

    private void ShowImportActions()
    {
        var visible = ImportGuide.Visibility == Visibility.Visible || ResumeWelcome.Visibility == Visibility.Visible;
        ImportActions.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
        // A newly visible action can keep its old size after an account refresh.
        if (visible) FitImportActions();
    }

    private void GuideAccess(string? restriction)
    {
        ImportGuide.Visibility = CanGuide ? Visibility.Visible : Visibility.Collapsed;
        ShowImportActions();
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
        ShowGuide(ReferenceEquals(sender, GuideAndroid) ? GuideStep.Android : GuideStep.Calendar);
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
        GuideLater.Visibility = ShowIf(active);
        GuideExportHelp.Visibility = ShowIf(!saved && step is GuideStep.Calendar or GuideStep.Contacts);
        GuideExportHelp.IsExpanded = false;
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

        GuideSources.Visibility = ShowIf(step == GuideStep.Source);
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
            GuideStep.Source => "Bring your data",
            GuideStep.Android => "Continue on Android",
            GuideStep.Calendar => "Import your calendar",
            GuideStep.Contacts => "Import your contacts",
            GuideStep.Tasks => "Import your tasks",
            _ => "Your apps",
        };
        GuideHelp.Text = GuideText(step, saved);
        if (GuideExportHelp.Visibility == Visibility.Visible)
        {
            var calendar = step == GuideStep.Calendar;
            GuideGoogle.Text = calendar
                ? "Google · In Google Calendar, open Settings → Import & export → Export. Unzip the download and select the .ics files below."
                : "Google · In Google Contacts, export as vCard and choose the .vcf file below.";
            GuideApple.Text = calendar
                ? "Apple · On your Mac, select a calendar in Calendar, choose File → Export → Export and select the .ics file below."
                : "Apple · In Contacts on your Mac, select contacts and choose File → Export → Export vCard. Choose the .vcf file below.";
            GuideOutlook.Text = calendar
                ? "Outlook · Save your Outlook calendar as an .ics file and choose it below."
                : "Outlook · Choose a vCard (.vcf). Outlook CSV files won’t work here.";
        }
        GuideAccess(page.ImportRestriction());
        AutomationProperties.SetName(GuideHeading, GuideTitle.Text);
        GuideHeading.Focus(FocusState.Keyboard);
    }

    private static string GuideText(GuideStep step, bool saved) => step switch
    {
        GuideStep.Source => "This is a one-time copy. Your originals stay where they are.",
        GuideStep.Android => "Install SilentSuite and sign in with the same account. Open Settings → Import and export. Tap Import beside your calendar or address book, then From an account on this phone. In Sync overview, open the calendar or address book and tap ⋮ → Import instead.",
        GuideStep.Calendar when saved => "Events imported. Open your calendar and check the original dates.",
        GuideStep.Contacts when saved => "Contacts imported.",
        GuideStep.Tasks when saved => "Tasks imported.",
        GuideStep.Calendar => "Select the .ics files from your old calendar app.",
        GuideStep.Contacts => "Choose a vCard (.vcf) from your contacts app.",
        GuideStep.Tasks => "Choose an .ics file containing tasks (VTODO) or a Todoist CSV export. Google Tasks JSON files aren’t supported.",
        _ => "Use the same account on each device. Save new entries in SilentSuite to sync them.",
    };
}
