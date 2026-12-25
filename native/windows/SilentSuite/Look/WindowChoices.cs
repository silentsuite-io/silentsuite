// SPDX-License-Identifier: AGPL-3.0-only
using System.Security;
using Microsoft.UI.Xaml;
using Microsoft.Win32;

namespace SilentSuite;

// What the user has chosen about the window, on this device only. If Windows does not store it, it counts
// until the app ends.
internal sealed class WindowChoices
{
    private const string ThemeName = "Theme", CollapsedName = "SidebarCollapsed";

    private readonly string key;
    private ElementTheme theme; // Default is that of Windows.
    private bool? isCollapsed;

    public WindowChoices(string id)
    {
        key = $@"Software\{id}";
        using var entry = Registry.CurrentUser.OpenSubKey(key);
        _ = Enum.TryParse(entry?.GetValue(ThemeName) as string, out theme);
        if (entry?.GetValue(CollapsedName) is int stored) isCollapsed = stored != 0;
    }

    public event Action? ThemeChanged;

    public ElementTheme Theme
    {
        get => theme;
        set
        {
            theme = value;
            Store(ThemeName, value.ToString());
            ThemeChanged?.Invoke();
        }
    }

    // Nothing until the user chooses. Until then it depends on how wide the window is.
    public bool? IsCollapsed
    {
        get => isCollapsed;
        set
        {
            isCollapsed = value;
            Store(CollapsedName, value == true ? 1 : 0);
        }
    }

    private void Store(string name, object value)
    {
        try
        {
            using var entry = Registry.CurrentUser.CreateSubKey(key);
            entry.SetValue(name, value);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or SecurityException)
        {
            // See above.
        }
    }
}
