// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.Foundation;
using Windows.System;

namespace SilentSuite;

// The window leaves this view when the core says that the session changed.
public sealed partial class SignInView : UserControl
{
    private readonly CoreClient core;
    private readonly SessionState.Ended? editorSession;
    private readonly Action? cancel;
    private TwoFactorMethod method = TwoFactorMethod.AuthenticatorCode;

    // With `ended`, signs in again to a session that ended. `cancel` goes back to its calendar, where
    // an editor may still have text.
    internal SignInView(
        CoreClient core, WindowChoices choices, SessionState.Ended? ended = null, Action? cancel = null, bool editorOpen = false,
        bool isUnreadable = false, Func<bool>? canDeleteKept = null)
    {
        this.core = core;
        editorSession = editorOpen ? ended : null;
        this.cancel = cancel;
        InitializeComponent();
        if (ended is null && !choices.IncreaseContrast && !new Windows.UI.ViewManagement.AccessibilitySettings().HighContrast)
        {
            Backdrop.Visibility = Visibility.Visible;
            Tagline.Margin = new Thickness(0, 12, 0, 32);
            SignInTheme.RenderTransform = new TranslateTransform { X = 16, Y = 8 };
            var shadow = new ThemeShadow();
            shadow.Receivers.Add(Backdrop);
            Card.Shadow = shadow;
            Card.Translation = new System.Numerics.Vector3(0, 0, 48);
            foreach (var mark in decorations)
            {
                Marks.Children.Add(new Icon
                {
                    Symbol = mark.Symbol, FontSize = mark.Size,
                    RenderTransformOrigin = new Point(0.5, 0.5),
                    RenderTransform = new RotateTransform { Angle = mark.Angle },
                });
            }
        }
        void ShowTheme()
        {
            var dark = ActualTheme == ElementTheme.Dark;
            if (Backdrop.Visibility == Visibility.Visible) ColorBackdrop(dark);
            SignInTheme.Tag = dark ? "sun" : "moon";
            var label = dark ? "Switch to light mode" : "Switch to dark mode";
            AutomationProperties.SetName(SignInTheme, label);
            ToolTipService.SetToolTip(SignInTheme, label);
        }
        ActualThemeChanged += (_, _) => ShowTheme();
        ShowTheme();
        SignInTheme.Click += (_, _) =>
            choices.Theme = ActualTheme == ElementTheme.Dark ? ElementTheme.Light : ElementTheme.Dark;
        CancelButton.Visibility = VisibleIf(cancel is not null);
        Problem.Message = "Your session could not be read. Sign in again.";
        Problem.IsOpen = isUnreadable;
        if (ended is not null)
        {
            AdvancedSettings.Visibility = Visibility.Collapsed;
            OwnServer.Visibility = Visibility.Visible;
            ServerField.Header = null;
            NameField.Text = ended.Username;
            if (!ended.Hosted) (OwnServer.IsChecked, ServerField.Text) = (true, ended.ServerUrl);
            ConnectKept(ended, choices, canDeleteKept);
        }
        else
        {
            var hostedSignup = SignUpLink.NavigateUri;
            void UpdateLink(object sender, RoutedEventArgs args)
            {
                var own = OwnServer.IsChecked == true;
                SignUpLink.NavigateUri = own ? null : hostedSignup;
                SignUpLink.Content = own ? choices.Translate("Sign up on your server") : "Sign up";
            }
            OwnServer.Checked += UpdateLink;
            OwnServer.Unchecked += UpdateLink;
            SignUpLink.Click += (_, _) =>
            {
                if (OwnServer.IsChecked == true && SignUpLink.NavigateUri is null && SignInButton.IsEnabled &&
                    PasswordStep.Visibility == Visibility.Visible && Card.Child is not SignupForm) OpenSignup(choices);
            };
            AutomationProperties.SetName(ServerField, "Own server URL");
            NameField.Header = "Email address";
            PageWarning.Visibility = Visibility.Visible;
            SessionWarning.Visibility = Visibility.Collapsed;
            // Balance the warning above the logo while keeping it scrollable on short screens.
            SignInPanel.Margin = new Thickness(0, 12, 0, 42);
            PasswordStep.Margin = new Thickness(0, 10, 0, 0);
            PasswordRow.Margin = new Thickness(0, 24, 0, 24);
            SignUpRow.Margin = new Thickness(0, 8, 0, 0);
            PasswordField.Padding = new Thickness(11, 8, 48, 5);
            RevealPassword.Template = (ControlTemplate)Resources["RevealTemplate"];
            RevealPassword.UseSystemFocusVisuals = true;
            RevealPassword.Margin = new Thickness(0, 0, 0, 3);
            SizeChanged += (_, e) =>
            {
                var size = e.NewSize.Width <= 768 ? 16 : 14;
                NameField.FontSize = PasswordField.FontSize = ServerField.FontSize = CodeField.FontSize = size;
            };
        }
        Control first = ended is null ? NameField : PasswordField;
        first.Loaded += (_, _) => first.Focus(FocusState.Programmatic);
    }

    internal bool Registering => Card.Child is SignupForm { Registering: true };

    private void OpenSignup(WindowChoices choices)
    {
        RevealPassword.IsChecked = false;
        PasswordField.Password = CodeField.Text = "";
        Problem.IsOpen = false;
        var login = Card.Child;
        TrustRow.Visibility = Tagline.Visibility = Visibility.Collapsed;
        Card.Margin = new Thickness(0, 16, 0, 0);
        Card.Child = new SignupForm(core, choices, ServerField.Text, RememberBox.IsChecked == true, message =>
        {
            if (!IsLoaded || Card.Child is not SignupForm form || form.Registering) return;
            if (message is not null)
            {
                ServerField.Text = form.Server;
                NameField.Text = form.Email;
                RememberBox.IsChecked = form.Remember;
                Tell(message);
            }
            TrustRow.Visibility = Tagline.Visibility = Visibility.Visible;
            Card.Margin = new Thickness(0);
            Card.Child = login;
            UpdateLayout();
            if (message is null) SignUpLink.Focus(FocusState.Programmatic);
            else PasswordField.Focus(FocusState.Programmatic);
        });
    }

    // The auth layout anchors each mark to the nearest edge. Negative fractions measure from the right or bottom.
    private static readonly (string Symbol, int Size, double X, double Y, int Angle, string Light, string Dark)[] decorations =
    [
        ("calendar", 32, .08, .12, -15, "#059669", "#10B981"),
        ("square-check-big", 28, -.12, .18, 10, "#3B82F6", "#60A5FA"),
        ("users", 28, .10, -.20, 8, "#A855F7", "#C084FC"),
        ("calendar", 24, -.08, -.15, -8, "#10B981", "#34D399"),
        ("shield-check", 24, .05, .40, 12, "#10B981", "#34D399"),
        ("square-check-big", 20, -.06, .55, -12, "#8B5CF6", "#A78BFA"),
        ("users", 20, .45, .08, 20, "#3B82F6", "#60A5FA"),
        ("shield", 24, -.40, -.08, -5, "#10B981", "#34D399"),
    ];

    private void ColorBackdrop(bool dark)
    {
        var middle = Collection.BrushFor(dark ? "#111B27" : "#FFFFFF").Color;
        var wash = new LinearGradientBrush { StartPoint = new Point(0, 0), EndPoint = new Point(1, 1) };
        wash.GradientStops.Add(new GradientStop { Color = Collection.BrushFor(dark ? "#0A1018" : "#F9FAFB").Color });
        wash.GradientStops.Add(new GradientStop { Color = middle, Offset = .5 });
        wash.GradientStops.Add(new GradientStop { Color = Collection.BrushFor(dark ? "#0B191B" : "#FAFFFD").Color, Offset = 1 });
        Backdrop.Background = wash;
        Card.Background = new SolidColorBrush(middle) { Opacity = .8 };
        Card.BorderBrush = Collection.BrushFor(dark ? "#1B2838" : "#E5E7EB");
        GridLines.Stroke = Collection.BrushFor(dark ? "#34D399" : "#10B981");
        GridLines.Opacity = dark ? .009 : .0045;
        Marks.Opacity = dark ? .08 : .12;
        for (var i = 0; i < decorations.Length; i++)
        {
            var mark = decorations[i];
            ((Icon)Marks.Children[i]).Foreground = Collection.BrushFor(dark ? mark.Dark : mark.Light);
        }
    }

    private void OnBackdropSizeChanged(object sender, SizeChangedEventArgs e)
    {
        var (width, height) = (e.NewSize.Width, e.NewSize.Height);
        Backdrop.Clip = new RectangleGeometry { Rect = new Rect(0, 0, width, height) };
        var grid = new GeometryGroup();
        for (double x = .5; x < width; x += 40)
            grid.Children.Add(new LineGeometry { StartPoint = new Point(x, 0), EndPoint = new Point(x, height) });
        for (double y = .5; y < height; y += 40)
            grid.Children.Add(new LineGeometry { StartPoint = new Point(0, y), EndPoint = new Point(width, y) });
        GridLines.Data = grid;
        for (var i = 0; i < Marks.Children.Count; i++)
        {
            var mark = decorations[i];
            Canvas.SetLeft(Marks.Children[i], mark.X < 0 ? width * (1 + mark.X) - mark.Size : width * mark.X);
            Canvas.SetTop(Marks.Children[i], mark.Y < 0 ? height * (1 + mark.Y) - mark.Size : height * mark.Y);
        }
    }

    private void OnRevealChanged(object sender, RoutedEventArgs e)
    {
        var visible = RevealPassword.IsChecked == true;
        PasswordField.PasswordRevealMode = visible ? PasswordRevealMode.Visible : PasswordRevealMode.Hidden;
        RevealIcon.Symbol = visible ? "eye" : "eye-off";
        var label = visible ? "Hide password" : "Show password";
        AutomationProperties.SetName(RevealPassword, label);
        ToolTipService.SetToolTip(RevealPassword, label);
    }

    private void OnSignIn(object sender, RoutedEventArgs e) => Run(async () =>
    {
        RevealPassword.IsChecked = false;
        var username = NameField.Text.Trim();
        var ownServer = OwnServer.IsChecked == true;
        var url = ServerField.Text.Trim();
        // Even an unchanged editor holds account-specific items. Server paths are case-sensitive.
        if (editorSession is { } previous && (username != previous.Username || ownServer == previous.Hosted
            || (ownServer && url != previous.ServerUrl)))
        {
            Tell("Use the same account and server to continue editing. Close the editor to switch accounts.");
            return;
        }
        ServerChoice server = ownServer ? new ServerChoice.SelfHosted(url) : new ServerChoice.Hosted();
        var step = await core.SignIn(
            server, username, PasswordField.Password, remember: RememberBox.IsChecked == true);
        PasswordField.Password = "";
        if (step == SignInStep.TwoFactorNeeded) ShowCodeStep(true);
        else ClearKept();
    });

    private void OnConfirm(object sender, RoutedEventArgs e) => Run(async () =>
    {
        try
        {
            await core.ConfirmTwoFactor(method, CodeField.Text.Trim());
            ClearKept();
        }
        catch (CoreException error) when (error is CoreException.NoSignInWaiting or CoreException.NoHostedAccess)
        {
            ShowCodeStep(false);
            throw;
        }
    });

    private async void Run(Func<Task> work)
    {
        if (Card.Child is SignupForm || HoldingKept || !SignInButton.IsEnabled) return;
        SetBusy(true);
        Problem.IsOpen = false;
        try
        {
            await work();
        }
        catch (CoreException error)
        {
            Tell(Messages.For(error));
        }
        SetBusy(false);
    }

    private void Tell(string problem)
    {
        Problem.Message = problem;
        Problem.IsOpen = true;
    }

    private void SetBusy(bool busy)
    {
        SignUpLink.IsEnabled = !busy;
        DeleteKept.IsEnabled = !busy;
        RevealPassword.IsEnabled = !busy;
        AdvancedSettings.IsEnabled = !busy;
        if (AdvancedSettings.Visibility == Visibility.Visible) ServerField.IsEnabled = !busy;
        foreach (var button in new[] { SignInButton, ConfirmButton, BackButton, CancelButton })
        {
            button.IsEnabled = !busy;
        }
    }

    private void ShowCodeStep(bool show)
    {
        if (AdvancedSettings.Visibility == Visibility.Visible) SignUpRow.Visibility = VisibleIf(!show);
        PasswordStep.Visibility = VisibleIf(!show);
        CodeStep.Visibility = VisibleIf(show);
        CodeField.Text = "";
        // A collapsed control takes no focus until it has been laid out.
        UpdateLayout();
        if (show) CodeField.Focus(FocusState.Programmatic);
        else PasswordField.Focus(FocusState.Programmatic);
    }

    private void OnMethodChanged(object sender, RoutedEventArgs e)
    {
        var recovery = method == TwoFactorMethod.AuthenticatorCode;
        method = recovery ? TwoFactorMethod.RecoveryCode : TwoFactorMethod.AuthenticatorCode;
        CodeField.Header = recovery ? "Recovery code" : "Code from your authenticator app";
        MethodButton.Content = recovery ? "Use an authenticator app" : "Use a recovery code";
        CodeField.Focus(FocusState.Programmatic);
    }

    private void OnBack(object sender, RoutedEventArgs e)
    {
        Problem.IsOpen = false;
        ShowCodeStep(false);
    }

    private void OnCancel(object sender, RoutedEventArgs e)
    {
        if (!HoldingKept && CancelButton.IsEnabled) cancel?.Invoke();
    }

    private void OnAdvancedSettings(object sender, RoutedEventArgs e)
    {
        // Closing the disclosure explicitly returns to hosted sign-in. Never hide an active server.
        OwnServer.IsChecked = OwnServer.IsChecked != true;
        UpdateLayout();
        (OwnServer.IsChecked == true ? ServerField : NameField).Focus(FocusState.Programmatic);
    }

    private void OnOwnServerChanged(object sender, RoutedEventArgs e)
    {
        var own = OwnServer.IsChecked == true;
        ServerField.Visibility = VisibleIf(own);
        if (AdvancedSettings.Visibility == Visibility.Collapsed) return;

        NameField.Header = own ? "Email or username" : "Email address";
        ServerChevron.Symbol = own ? "chevron-down" : "chevron-right";
        ServerAction.Text = own ? "Use SilentSuite instead" : "Advanced Settings";
        AutomationProperties.SetName(AdvancedSettings, ServerAction.Text);
        ToolTipService.SetToolTip(AdvancedSettings, own ? "Use SilentSuite" : "Sign in to your own server");
        SignInButton.Content = own ? "Log in to own server" : "Log in";
    }

    private void OnPasswordStepKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter) OnSignIn(sender, e);
    }

    private void OnCodeStepKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter) OnConfirm(sender, e);
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;
}
