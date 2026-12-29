// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage
{
    private PlanningOptions? shownPlanning;
    private bool fillingPlanning;
    private const string UnconfirmedPlanning = "Could not confirm the change. Reopen Experimental to check.";

    private void OnPlanningExtras(object sender, RoutedEventArgs e)
    {
        if (page.HoldingSettings) return;
        selected = "Experimental";
        overview = false;
        Show();
        PlanningCard.StartBringIntoView();
        if (PlanningEnabled.IsEnabled) PlanningEnabled.Focus(FocusState.Keyboard);
        else Back.Focus(FocusState.Keyboard);
    }

    internal void ShowPlanning()
    {
        if (Welcome || selected != "Experimental") return;
        var options = page.Planning;
        var wasReady = PlanningEnabled.IsEnabled;
        var ready = options is not null && page.PlanningControlsReady && !page.IsSaving;
        PlanningEnabled.IsEnabled = PlanningChoices.IsEnabled = ready;
        // Reading back the stored choice must not erase a failed save notice.
        if (PlanningStatus.Text != UnconfirmedPlanning)
        {
            if (!ready) PlanningStatus.Text = "Use a remembered, writable self-hosted account and finish syncing to change planning.";
            else if (!wasReady || !ReferenceEquals(options, shownPlanning)) PlanningStatus.Text = "";
        }
        if (options is not null && ReferenceEquals(options, shownPlanning)) return;
        fillingPlanning = true;
        try { FillPlanning(options); }
        finally { fillingPlanning = false; }
    }

    private void FillPlanning(PlanningOptions? options)
    {
        shownPlanning = options;
        PlanningEnabled.IsChecked = options?.Enabled == true;
        PlanningChoices.Visibility = options?.Enabled == true ? Visibility.Visible : Visibility.Collapsed;
        if (options is null) return;
        PlanTen.IsChecked = options.Minutes == 10;
        PlanThirty.IsChecked = options.Minutes == 30;
        PlanHour.IsChecked = options.Minutes == 60;
        PlanCustom.IsChecked = options.Minutes is not (10 or 30 or 60);
        CustomMinutes.Text = options.Minutes.ToString(CultureInfo.InvariantCulture);
        PlanLabel.IsChecked = options.Action == PlannedTaskAction.Label;
        PlanComplete.IsChecked = options.Action == PlannedTaskAction.Complete;
        PlanDelete.IsChecked = options.Action == PlannedTaskAction.Delete;
    }

    private void OnCustomLength(object sender, RoutedEventArgs e)
    {
        CustomMinutes.Focus(FocusState.Keyboard);
        CustomMinutes.SelectAll();
    }

    private async void OnPlanningChoice(object sender, RoutedEventArgs e)
    {
        if (fillingPlanning || !IsLoaded || page.PlanningBusy || selected != "Experimental") return;
        string key, value;
        if (ReferenceEquals(sender, PlanningEnabled))
            (key, value) = ("", PlanningEnabled.IsChecked == true ? "true" : "false");
        else if (sender is RadioButton radio)
            (key, value) = (radio.GroupName == "PlanLength" ? ".minutes" : ".action", (string)radio.Tag);
        else
        {
            if (!int.TryParse(CustomMinutes.Text, out var minutes) || minutes is < 5 or > 1440)
            {
                PlanningStatus.Text = PlanningOptions.DurationError;
                CustomMinutes.Focus(FocusState.Keyboard);
                return;
            }
            (key, value) = (".minutes", minutes.ToString(CultureInfo.InvariantCulture));
        }

        PlanningStatus.Text = "";
        var saved = await page.SavePlanning(this, key, value);
        if (!IsLoaded || selected != "Experimental") return;
        shownPlanning = null;
        ShowPlanning();
        if (!saved) PlanningStatus.Text = UnconfirmedPlanning;
        if (sender is Control { IsEnabled: true } choice) choice.Focus(FocusState.Keyboard);
        if (ReferenceEquals(sender, PlanningEnabled) && saved) PlanningCard.StartBringIntoView();
    }
}
