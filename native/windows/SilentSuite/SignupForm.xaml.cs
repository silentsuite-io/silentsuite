// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SignupForm : UserControl
{
    private readonly CoreClient core;
    private readonly WindowChoices choices;
    private readonly Action<string?> back;
    private const string Restricted = "Registration must be open. If an installation password is required, use your server’s web app.";
    private const string BadServer = "Enter your own server’s HTTPS address.";
    private const string Unconfirmed = "Account creation wasn’t confirmed. Try signing in with this email. Do not sign up again.";
    internal bool Registering { get; private set; }
    internal string Server => SignupServer.Text.Trim();
    internal string Email => SignupEmail.Text.Trim().ToLowerInvariant();
    internal bool Remember => SignupRemember.IsChecked == true;

    internal SignupForm(CoreClient core, WindowChoices choices, string server, bool remember, Action<string?> back)
    {
        this.core = core;
        this.choices = choices;
        this.back = back;
        InitializeComponent();
        TitleText.Text = choices.Translate("Create your account");
        Guidance.Text = choices.Translate(Restricted);
        SignupServer.Header = choices.Translate("Own server URL");
        SignupServer.Text = server;
        SignupEmail.Header = choices.Translate("Email address");
        ConfirmEmail.Header = choices.Translate("Confirm email");
        SignupPassword.Header = choices.Translate("Password");
        ConfirmPassword.Header = choices.Translate("Confirm password");
        SignupRemember.Content = choices.Translate("Keep me signed in on this device");
        SignupRemember.IsChecked = remember;
        CreateAccountButton.Content = choices.Translate("Create account");
        BackToLogin.Content = choices.Translate("Back to login");
        foreach (var box in new[] { SignupServer, SignupEmail, ConfirmEmail }) box.TextChanged += (_, _) => Validate();
        SignupPassword.PasswordChanged += (_, _) => Validate();
        ConfirmPassword.PasswordChanged += (_, _) => Validate();
        ActualThemeChanged += (_, _) => ShowStrength(SignupPassword.Password);
        Loaded += (_, _) => (Server.Length == 0 ? SignupServer : SignupEmail).Focus(FocusState.Programmatic);
        Unloaded += (_, _) => ClearSecrets();
        Validate();
    }

    private bool ShowStrength(string value)
    {
        (bool Met, string Label)[] rules =
        [
            (value.Length >= 8, "At least 8 characters"),
            (value.Any(c => c is >= 'A' and <= 'Z'), "Uppercase letter"),
            (value.Any(c => c is >= 'a' and <= 'z'), "Lowercase letter"),
            (value.Any(c => c is >= '0' and <= '9'), "Number")
        ];
        static SolidColorBrush Brush(string key) => (SolidColorBrush)Application.Current.Resources[key];
        var score = rules.Count(rule => rule.Met);
        var color = score == 4 ? "success" : score == 3 ? "amber-400" : "red-500";
        Strength.Visibility = value.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        for (var i = 0; i < rules.Length; i++)
        {
            var (met, label) = rules[i];
            var text = (TextBlock)Requirements.Children[i];
            text.Text = (met ? "✓ " : "• ") + choices.Translate(label);
            text.Foreground = Brush(met ? "success-text" : "muted");
            ((Border)Strength.Children[i]).Background = Brush(i < score ? color : "border");
        }
        return score == rules.Length;
    }

    private static bool OwnServer(string address)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var url) || url.Scheme != "https" ||
            url.UserInfo.Length != 0 || url.Query.Length != 0 || url.Fragment.Length != 0) return false;
        string host;
        try { host = url.IdnHost.TrimEnd('.'); }
        catch (UriFormatException) { return false; }
        return host.Length > 0 && !host.Equals("silentsuite.io", StringComparison.OrdinalIgnoreCase) &&
            !host.EndsWith(".silentsuite.io", StringComparison.OrdinalIgnoreCase);
    }

    private bool Validate()
    {
        if (Registering) return false;
        var strong = ShowStrength(SignupPassword.Password);
        var confirm = ConfirmEmail.Text.Trim().ToLowerInvariant();
        var error = Server.Length != 0 && !OwnServer(Server) ? BadServer
            : Email.Length != 0 && !ValidEmail().IsMatch(Email) ? "Enter a valid email address."
            : confirm.Length != 0 && confirm != Email ? "Email addresses do not match."
            : ConfirmPassword.Password.Length != 0 && ConfirmPassword.Password != SignupPassword.Password
                ? "Passwords do not match." : "";
        SignupMessage.Text = choices.Translate(error);
        return CreateAccountButton.IsEnabled = error == "" && strong && ConfirmPassword.Password.Length > 0 &&
            Server.Length > 0 && confirm.Length > 0;
    }

    [System.Text.RegularExpressions.GeneratedRegex(@"^(?!\.)(?!.*\.\.)[a-z0-9_'+.\-]*[a-z0-9_+\-]@(?:[a-z0-9][a-z0-9\-]*\.)+[a-z]{2,}$")]
    private static partial System.Text.RegularExpressions.Regex ValidEmail();

    private void ClearSecrets() => SignupPassword.Password = ConfirmPassword.Password = "";

    private void Cancel()
    {
        if (Registering) return;
        ClearSecrets();
        back(null);
    }

    private void OnBack(object sender, RoutedEventArgs e) => Cancel();

    private void OnEscape(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        args.Handled = true;
        Cancel();
    }

    private async void OnCreate(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded || !Validate()) return;
        Registering = true;
        IsEnabled = false;
        CreateAccountButton.Content = choices.Translate("Creating account…");
        string? failure = null;
        Registration result;
        try
        {
            // Only this explicit action may register. The core verifies signed-out state again.
            var request = core.CreateAccount(Server, Email, SignupPassword.Password, Remember);
            ClearSecrets();
            result = await request;
        }
        catch (Exception error)
        {
            failure = error switch
            {
                CoreException.InvalidServer => BadServer,
                CoreException.InvalidInput => "Check your email address and password requirements.",
                CoreException.WaitingChanges or CoreException.AccessUnconfirmed or CoreException.Unsupported =>
                    "Registration is unavailable. Go back to login.",
                _ => null
            };
            result = Registration.Unconfirmed;
        }
        finally { ClearSecrets(); }

        if (!IsLoaded || result == Registration.SignedIn) return; // Session notification opens the workspace.
        failure ??= result switch
        {
            Registration.Restricted => Restricted,
            Registration.Refused => "The server declined registration.",
            Registration.NotSent => "The registration request was not sent. Check the address and your connection.",
            _ => null
        };
        Registering = false;
        if (failure is null)
        {
            // The account may already exist. Never resubmit or pass the password to login.
            back(choices.Translate(result == Registration.SignInRequired
                ? "Account created. Sign in with your new password." : Unconfirmed));
            return;
        }
        IsEnabled = true;
        CreateAccountButton.Content = choices.Translate("Create account");
        Validate();
        SignupMessage.Text = choices.Translate(failure);
        BackToLogin.Focus(FocusState.Programmatic);
    }
}
