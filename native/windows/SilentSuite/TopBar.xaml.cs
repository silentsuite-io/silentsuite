// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using SilentSuite.Core;
using Windows.UI;

namespace SilentSuite;

// The name of the page, the state of the sync, the theme and the account.
public sealed partial class TopBar : UserControl
{
    private static readonly (ElementTheme Theme, string Symbol, string Title)[] themes =
        [(ElementTheme.Light, "sun", "Light"), (ElementTheme.Dark, "moon", "Dark"), (ElementTheme.Default, "monitor", "System")];

    private SyncStatus? status;

    public TopBar()
    {
        InitializeComponent();
        AccountMenu.MenuFlyoutPresenterStyle = (Style)Application.Current.Resources["AccountMenu"];
        foreach (var (theme, symbol, title) in themes)
        {
            var item = new MenuItem { Symbol = symbol, Text = title };
            item.Click += (_, _) => ThemeChosen?.Invoke(theme);
            ThemeMenu.Items.Add(item);
        }
        MenuItem.EnableNavigation(ThemeMenu, ThemeButton);
        MenuItem.EnableNavigation(AccountMenu, AccountButton);
        Hint.Add(SyncButton, PlacementMode.Bottom, 4, "SyncHint", StatusText);
    }

    internal event Action? SyncRequested;

    internal event Action<ElementTheme>? ThemeChosen;

    internal event Action? SettingsRequested;

    internal event Action? SignOutRequested;

    internal string Title { set => PageName.Text = value; }

    internal void SetAccount(string name)
    {
        AccountName.Text = name;
        FitHeader();
        AutomationProperties.SetHelpText(AccountButton, name);
    }

    internal void SetTheme(ElementTheme chosen)
    {
        for (var i = 0; i < themes.Length; i++)
        {
            var (item, isChosen) = ((MenuItem)ThemeMenu.Items[i], themes[i].Theme == chosen);
            item.EndSymbol = isChosen ? "check" : "";
            AutomationProperties.SetItemStatus(item, isChosen ? "Selected" : "");
        }
    }

    // `needsAnswer` says that a change needs a decision of the user.
    internal void ShowSync(SyncStatus now, bool needsAnswer)
    {
        status = now;
        var waiting = now.WaitingChanges;
        var (color, light, name) = now.Phase switch
        {
            SyncPhase.Syncing => ("amber-400", 0, "syncing"),
            SyncPhase.Offline => ("gray-400", 0, "offline"),
            SyncPhase.Failed => ("red-500", 0.5, "error"),
            _ when needsAnswer => ("amber-400", 0.45, "changes need your attention"),
            _ => ("success-500", 0.5, "synced"),
        };
        var brush = BrushFor(color);
        DotFill.Fill = brush;
        Glow.Fill = GlowOf(brush.Color, light);
        AutomationProperties.SetName(Dot, $"Sync status: {name}");
        Count.Text = waiting > 9 ? "9+" : $"{waiting}";
        CountBadge.Visibility = waiting > 0 ? Visibility.Visible : Visibility.Collapsed;
        var hasFailed = now.Phase == SyncPhase.Failed;
        Words.Text = hasFailed ? "Sync error" : waiting > 0 ? $"{waiting} pending" : "";
        Words.Foreground = BrushFor(hasFailed ? "rose-400" : "amber-400");
        FitHeader();
        // It stays on, so that it does not lose the focus and one can always try.
        SyncButton.Opacity = now.Phase is SyncPhase.Syncing or SyncPhase.Offline ? 0.4 : 1;
        var turning = (Storyboard)SyncButton.Resources["Turning"];
        if (now.Phase == SyncPhase.Syncing) turning.Begin();
        else turning.Stop();
        AutomationProperties.SetHelpText(SyncButton, StatusText());
    }

    private string StatusText()
    {
        if (status is null) return "Not synced yet";
        var last = status.LastSynced is { } time ? $"Synced {Ago(DateTimeOffset.UtcNow - time)}" : null;
        var queued = status.WaitingChanges > 0 ? $" ({status.WaitingChanges} queued)" : "";
        var then = last is null ? "" : $" · {last}";
        return status.Phase switch
        {
            SyncPhase.Syncing => "Syncing...",
            SyncPhase.Offline => $"Offline{queued}{then}",
            SyncPhase.Failed => $"Sync failed{queued}{then}",
            _ => $"{last ?? "Not synced yet"}{queued}",
        };
    }

    private static string Ago(TimeSpan time) => time.TotalSeconds switch
    {
        < 5 => "just now",
        < 60 => $"{(int)time.TotalSeconds}s ago",
        < 3600 => $"{(int)time.TotalMinutes} min ago",
        < 86400 => $"{(int)time.TotalHours} hr ago",
        _ => $"{(int)time.TotalDays}d ago",
    };

    // These are the same in both themes.
    private static SolidColorBrush BrushFor(string name) => (SolidColorBrush)Application.Current.Resources[name];

    // What a shadow of six pixels around the dot looks like. It is strongest under its edge.
    private static RadialGradientBrush GlowOf(Color color, double light)
    {
        var brush = new RadialGradientBrush();
        foreach (var (part, at) in new[] { (0.75, 0.0), (0.5, 0.4), (0.12, 0.7), (0, 1) })
        {
            var alpha = (byte)(255 * light * part);
            brush.GradientStops.Add(new GradientStop { Color = Color.FromArgb(alpha, color.R, color.G, color.B), Offset = at });
        }
        return brush;
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e) => FitHeader();

    // The available space changes with the sidebar, even when the window stays the same size.
    private void FitHeader()
    {
        EncryptionBadge.Visibility = ActualWidth >= 640 ? Visibility.Visible : Visibility.Collapsed;
        AccountButton.Tag = ActualWidth >= 640 ? AccountName.Text : "";
        Words.Visibility = ActualWidth >= 768 && Words.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void OnSync(object sender, RoutedEventArgs e) => SyncRequested?.Invoke();

    private void OnSettings(object sender, RoutedEventArgs e) => SettingsRequested?.Invoke();

    private void OnSignOut(object sender, RoutedEventArgs e) => SignOutRequested?.Invoke();
}
