// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

public partial class App : Application
{
    private Window? window;

    public App() => InitializeComponent();

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        // The core's made-up account, for looking at the screens and testing them.
        var demo = Environment.GetCommandLineArgs().Contains("--demo");
        var main = demo ? new MainWindow(CoreClient.Fake(Dates.Today.ToCivil())) : Open();
        var queue = main.DispatcherQueue;
        if (!demo) SingleInstance.OnSecondStart(() => queue.TryEnqueue(main.BringForward));
        main.Activate();
        window = main;
    }

    private static MainWindow Open()
    {
        // Local, not roaming. The Bridge uses the folder "SilentSuite".
        var folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SilentSuite Desktop");
        try
        {
            if (SingleInstance.Claim(folder))
            {
                var stored = new SessionFile(folder);
                return new MainWindow(CoreClient.Open(folder, stored), stored);
            }
            Environment.Exit(0);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or CoreException)
        {
            SingleInstance.Tell("SilentSuite cannot start.");
            Environment.Exit(1);
        }
        throw new InvalidOperationException(); // Never reached.
    }
}
