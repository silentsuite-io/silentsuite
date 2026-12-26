// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class AdminPage : UserControl
{
    private readonly CoreClient core;
    private readonly MainPage page;
    private readonly Uri? address;

    internal AdminPage(CoreClient core, MainPage page, string server)
    {
        this.core = core;
        this.page = page;
        InitializeComponent();
        if (Uri.TryCreate(server, UriKind.Absolute, out var url) && url.Scheme is "http" or "https"
            && url.UserInfo.Length == 0 && url.Host.Length != 0)
            address = new Uri(url.GetLeftPart(UriPartial.Path).TrimEnd('/') + "/admin/");
        OpenPanel.IsEnabled = address is not null;
        Loaded += OnCheck;
    }

    private void OnCheck(object sender, RoutedEventArgs e) => page.Try(async () =>
    {
        if (!CheckButton.IsEnabled) return;
        CheckButton.IsEnabled = false;
        Status.Text = "Checking…";
        Status.Style = (Style)Resources["Checking"];
        var ok = false;
        try { ok = await core.CheckServer(); }
        finally
        {
            if (IsLoaded)
            {
                Status.Text = ok ? "Server responded" : "Server unreachable";
                Status.Style = (Style)Resources[ok ? "Reached" : "Failed"];
                LastCheck.Text = $"Last check {Dates.Now.ToString(Dates.Uses24Hours ? "HH:mm:ss" : "h:mm:ss tt")}";
                CheckButton.IsEnabled = true;
            }
        }
    });

    private async void OnOpen(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded || address is null) return;
        try { if (await Launcher.LaunchUriAsync(address)) return; }
        catch (Exception) { }
        if (IsLoaded) page.Tell("Could not open the admin panel.");
    }
}
