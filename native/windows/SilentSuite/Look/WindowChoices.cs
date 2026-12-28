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
    private string language;

    public WindowChoices(string id)
    {
        key = $@"Software\{id}";
        using var entry = Registry.CurrentUser.OpenSubKey(key);
        language = entry?.GetValue("Language") as string ?? "en";
        _ = Enum.TryParse(entry?.GetValue(ThemeName) as string, out theme);
        if (entry?.GetValue(CollapsedName) is int stored) isCollapsed = stored != 0;
    }

    public event Action? ThemeChanged;

    public string Language
    {
        get => language;
        set
        {
            language = value;
            Store("Language", value);
        }
    }

    // Navigation and Settings strings shared with apps/web/messages.
    public string Translate(string text)
    {
        if (language is not ("de" or "it")) return text;
        var german = language == "de";
        return text switch
        {
            "Calendar" => german ? "Kalender" : "Calendario",
            "Tasks" => german ? "Aufgaben" : "Attività",
            "Contacts" => german ? "Kontakte" : "Contatti",
            "Notes" => german ? "Notizen" : "Note",
            "Admin" => german ? "Admin" : "Amministratore",
            "Settings" => german ? "Einstellungen" : "Impostazioni",
            "Collapse" => german ? "Einklappen" : "Riduci",
            "Collapse sidebar" => german ? "Seitenleiste einklappen" : "Riduci la barra laterale",
            "Expand sidebar" => german ? "Seitenleiste ausklappen" : "Espandi la barra laterale",
            "Skip to content" => german ? "Zum Inhalt springen" : "Passa al contenuto",
            "Security" => german ? "Sicherheit" : "Sicurezza",
            "Profile" => german ? "Profil" : "Profilo",
            "Preferences" => german ? "Einstellungen" : "Preferenze",
            "Language and time" => german ? "Sprache und Zeit" : "Lingua e ora",
            "Date, time zone and formats" => german ? "Datum, Zeitzone und Formate" : "Data, fuso orario e formati",
            "Day hours and reminders" => german ? "Tageszeiten und Erinnerungen" : "Orari e promemoria",
            "Appearance" => german ? "Darstellung" : "Aspetto",
            "Theme and reminders" => german ? "Design und Erinnerungen" : "Tema e promemoria",
            "Extras" => german ? "Extras" : "Extra",
            "Task list views" => german ? "Aufgabenlistenansichten" : "Viste degli elenchi attività",
            "Password & account fingerprint" => german ? "Passwort und Konto-Fingerabdruck" : "Password e impronta dell’account",
            "Data" => german ? "Daten" : "Dati",
            "Sharing" => german ? "Freigaben" : "Condivisione",
            "Invitations & members" => german ? "Einladungen und Mitglieder" : "Inviti e membri",
            "Advanced" => german ? "Erweitert" : "Avanzate",
            "Experimental" => german ? "Experimentell" : "Sperimentali",
            "Optional features in development" => german ? "Optionale Funktionen in Entwicklung" : "Funzionalità facoltative in sviluppo",
            "Language" => german ? "Sprache" : "Lingua",
            "German and Italian are partial; some screens stay in English. Saved in this app." => german ? "Die Übersetzungen ins Deutsche und Italienische sind unvollständig. Einige Ansichten bleiben auf Englisch. Die Auswahl wird in dieser App gespeichert." : "Le traduzioni in tedesco e in italiano sono parziali. Alcune schermate restano in inglese. La scelta viene salvata in questa app.",
            _ => text,
        };
    }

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
