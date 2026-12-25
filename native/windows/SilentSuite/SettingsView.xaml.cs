// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace SilentSuite;

public sealed partial class SettingsView : UserControl
{
    private readonly Reminders reminders;

    internal SettingsView(Reminders reminders)
    {
        this.reminders = reminders;
        InitializeComponent();
        About.Text = $"{Product.Name} {Product.Version}";
        Show(isStored: true);
    }

    // The switches show what is stored, also if a change could not be. Setting one here also raises its event.
    private void Show(bool isStored)
    {
        var isOn = reminders.IsOn;
        RemindersSwitch.IsOn = isOn;
        StartSwitch.IsOn = reminders.StartsWithWindows;
        TitlesSwitch.IsOn = reminders.ShowsTitles;
        StartSwitch.IsEnabled = TitlesSwitch.IsEnabled = isOn;
        Problem.Message = isStored ? Messages.NoNotifications : "Windows did not store this setting.";
        WindowsSettings.Visibility = isStored ? Visibility.Visible : Visibility.Collapsed;
        Problem.Visibility = !isStored || (isOn && reminders.IsBlocked) ? Visibility.Visible : Visibility.Collapsed;
    }

    private async void OnReminders(object sender, RoutedEventArgs e)
    {
        if (RemindersSwitch.IsOn != reminders.IsOn) Show(await reminders.Turn(RemindersSwitch.IsOn));
    }

    private void OnTitles(object sender, RoutedEventArgs e)
    {
        if (TitlesSwitch.IsOn != reminders.ShowsTitles) Show(reminders.TurnTitles(TitlesSwitch.IsOn));
    }

    private void OnStart(object sender, RoutedEventArgs e)
    {
        if (StartSwitch.IsOn != reminders.StartsWithWindows) Show(reminders.TurnStart(StartSwitch.IsOn));
    }
}
