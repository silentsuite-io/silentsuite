// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

public partial class App : Application
{
    private const string Demo = "--demo", Background = "--background";
    private Window? window;

    public App() => InitializeComponent();

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        var words = Environment.GetCommandLineArgs();
        // The core's made-up account, for looking at the screens and testing them. It has its own settings.
        var isDemo = words.Contains(Demo);
        var main = isDemo ? OpenDemo() : Open();
        var queue = main.DispatcherQueue;
        if (!isDemo) SingleInstance.OnSecondStart(() => queue.TryEnqueue(main.BringForward));
        window = main;
        // Windows starts it that way when the user signs in. Without reminders there is no icon to open it.
        if (!words.Contains(Background) || !main.StaysWithoutWindow) main.Activate();
    }

    private static MainWindow OpenDemo()
    {
        Dates.StopTheClock(
            Environment.GetEnvironmentVariable("SILENTSUITE_DEMO_NOW"), Environment.GetEnvironmentVariable("SILENTSUITE_DEMO_ZONE"));
        var core = CoreClient.Fake(Dates.Today.ToCivil());
        const string id = Product.Id + ".Demo";
        return new MainWindow(core, new Reminders(core, id, $"{Demo} {Background}"), new WindowChoices(id));
    }

    private static MainWindow Open()
    {
        var folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Product.Folder);
        try
        {
            if (SingleInstance.Claim(folder))
            {
                var stored = new SessionFile(folder);
                var core = CoreClient.Open(folder, stored);
                return new MainWindow(core, new Reminders(core, Product.Id, Background), new WindowChoices(Product.Id), stored);
            }
            Environment.Exit(0);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or CoreException)
        {
            SingleInstance.Tell($"{Product.Name} cannot start.");
            Environment.Exit(1);
        }
        throw new InvalidOperationException(); // Never reached.
    }
}
