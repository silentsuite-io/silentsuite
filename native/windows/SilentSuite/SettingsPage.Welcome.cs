// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    internal bool Welcome { get; }
    private bool leaveWelcome;
    private int resumeRequest = -1;
    internal bool CanResumeWelcome => IsLoaded && selected == "Import" && !overview && guide == GuideStep.None &&
        ResumeWelcome.Visibility == Visibility.Visible && ResumeWelcome.IsEnabled;

    internal void ReturnFromWelcome()
    {
        ShowImportAccess();
        if (CanResumeWelcome) ResumeWelcome.Focus(FocusState.Keyboard);
    }

    private void OnResumeWelcome(object sender, RoutedEventArgs e)
    {
        if (CanResumeWelcome) page.ChooseWelcome(true, this);
    }

    private void ShowImportReason(string? reason)
    {
        if (hostedSession && ResumeWelcome.Visibility == Visibility.Visible)
        {
            var restriction = page.ImportRestriction(welcome: true);
            reason = restriction is null ? null : page.Translate(restriction);
        }
        NoticeText(ImportRestrictionText, reason);
    }

    private async void CheckResume(bool syncFinished)
    {
        if (Welcome || !IsLoaded || selected != "Import" || overview || page.ImportOwner is not { } owner) return;
        ResumeWelcome.IsEnabled = !page.IsSaving && page.ImportRestriction(welcome: true) is null;
        if (!ResumeWelcome.IsEnabled || (resumeRequest == detailRequest && !syncFinished)) return;
        var request = resumeRequest = detailRequest;
        try
        {
            var ids = await core.ImportDestinations();
            if (!IsLoaded || request != detailRequest || !ReferenceEquals(page.ImportOwner, owner)) return;
            ResumeWelcome.Content = page.Translate("Bring your data");
            ResumeWelcome.Visibility = ids.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (CoreException)
        {
            if (!IsLoaded || request != detailRequest || !ReferenceEquals(page.ImportOwner, owner)) return;
            ResumeWelcome.Visibility = Visibility.Collapsed;
        }
        ShowImportActions();
        if (owner.Hosted) ShowImportReason(page.ImportRestriction());
    }

    private void SetUpWelcome()
    {
        // Use the same picker and duplicate review on their own, without Settings navigation.
        selected = "Import";
        Detail.Children.Remove(ImportFields);
        Scroll.Content = ImportFields;
        Scroll.VerticalContentAlignment = VerticalAlignment.Center;
        ImportFields.Style = (Style)Resources["GuidePanel"];
        ImportFields.Spacing = 16;
        StandardImport.Visibility = ImportFiles.Visibility = Visibility.Collapsed;
        ImportFields.Visibility = WelcomeHeader.Visibility = WelcomeActions.Visibility = WelcomeLater.Visibility = Visibility.Visible;
        WelcomeTitle.Text = page.Translate("Bring your data");
        WelcomeCopy.Text = page.Translate("Copy calendars, contacts or tasks once. Your originals stay where they are.");
        WelcomeFiles.Content = page.Translate("From a file");
        WelcomeBack.Content = page.Translate("Back");
        WelcomeLater.Content = page.Translate("Not now");
        foreach (var block in ImportReview.Children.OfType<TextBlock>()) block.Text = page.Translate(block.Text);
        foreach (var radio in ImportReview.Children.OfType<RadioButton>())
        {
            var label = page.Translate((string)radio.Content);
            radio.Content = label;
            AutomationProperties.SetName(radio, label);
            AutomationProperties.SetHelpText(radio, page.Translate(AutomationProperties.GetHelpText(radio)));
        }
        AutomationProperties.SetName(ImportTitles, page.Translate("Items to import"));
        ContinueImport.Content = page.Translate("Continue");
        Loaded += (_, _) =>
        {
            ShowImportAccess();
            WelcomeFiles.Focus(FocusState.Keyboard);
        };
        Unloaded += (_, _) =>
        {
            detailRequest++;
            StopImport();
        };
    }

    private void OnWelcomeBack(object sender, RoutedEventArgs e)
    {
        if (!Welcome || page.IsSaving || page.Importing || loadingRows || !destinationsReady) return;
        // Reopening the file step must read the available destinations again.
        destinationsReady = false;
        ImportRows.Children.Clear();
        ImportFiles.Visibility = WelcomeBack.Visibility = Visibility.Collapsed;
        WelcomeCopy.Text = page.Translate("Copy calendars, contacts or tasks once. Your originals stay where they are.");
        WelcomeFiles.Visibility = Visibility.Visible;
        ShowImportAccess();
        (WelcomeFiles.IsEnabled ? WelcomeFiles : WelcomeLater).Focus(FocusState.Keyboard);
    }

    private void OnWelcomeLater(object sender, RoutedEventArgs e) => LeaveWelcome();

    private void LeaveWelcome()
    {
        if (!page.Importing) page.CloseWelcome();
        else
        {
            leaveWelcome = !importApproved;
            StopImport();
        }
    }

    private async void OnWelcomeFiles(object sender, RoutedEventArgs e)
    {
        if (!Welcome || loadingRows || page.Importing || page.ImportOwner is not { } owner ||
            page.ImportRestriction(welcome: true) is not null) return;
        var request = ++detailRequest;
        bool Current() => IsLoaded && request == detailRequest && ReferenceEquals(page.ImportOwner, owner);
        loadingRows = true;
        WelcomeFiles.IsEnabled = false;
        WelcomeCopy.Text = page.Translate("Choose one or more files. All calendar files go into the selected calendar. Originals stay where they are.");
        ImportActivity.Visibility = ImportFiles.Visibility = Visibility.Visible;
        ImportStatus.Text = page.Translate("Loading destinations…");
        try
        {
            var ids = await core.ImportDestinations();
            if (!Current()) return;
            foreach (var kind in new[] { ListKind.Event, ListKind.Contact, ListKind.Task })
            {
                var lists = await FileLists(kind);
                if (!Current()) return;
                var available = lists.Where(list => list.CanWrite && ids.Contains(list.Id) &&
                    !list.Id.StartsWith("caldav:hosted:", StringComparison.Ordinal)).ToArray();
                if (available.Length > 0) AddImportRow(kind, available, ImportReader.DestinationNames(available));
            }
            if (ImportRows.Children.Count == 0)
            {
                ReportImport("No writable destination. Sync and open Import again.");
                return;
            }
            destinationsReady = true;
            WelcomeBack.Visibility = Visibility.Visible;
            WelcomeFiles.Visibility = ImportActivity.Visibility = Visibility.Collapsed;
        }
        catch (CoreException)
        {
            if (Current())
            {
                ImportRows.Children.Clear();
                ReportImport("Could not load destinations. Sync and open Import again.");
            }
        }
        finally
        {
            if (Current())
            {
                loadingRows = false;
                ShowImportAccess();
                if (destinationsReady && FocusManager.FindFirstFocusableElement(ImportOptions) is Control field)
                    field.Focus(FocusState.Keyboard);
            }
        }
    }
}
