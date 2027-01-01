// SPDX-License-Identifier: AGPL-3.0-only
using System.Security;
using Microsoft.UI.Xaml;
using Microsoft.Win32;

namespace SilentSuite;

// Window choices stay on this device. Theme, language and sidebar changes can last for the
// session alone. Accent and contrast report a failed write and keep the previous palette.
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
        var accent = entry?.GetValue("Accent") as string;
        AccentIndex = Math.Max(0, Array.FindIndex(PaletteData.Accents, option => option.Name == accent));
        IncreaseContrast = entry?.GetValue("IncreaseContrast") is 1;
        if (entry?.GetValue(CollapsedName) is int stored) isCollapsed = stored != 0;
    }

    public event Action? ThemeChanged;
    public event Action? PaletteChanged;

    // Save by name so adding a preset never changes an existing choice.
    public int AccentIndex { get; private set; }
    public bool IncreaseContrast { get; private set; }

    public bool SetAccent(int index)
    {
        if (AccentIndex == index) return true;
        if (!Store("Accent", PaletteData.Accents[index].Name)) return false;
        AccentIndex = index;
        PaletteChanged?.Invoke();
        return true;
    }

    public bool SetContrast(bool more)
    {
        if (IncreaseContrast == more) return true;
        if (!Store("IncreaseContrast", more ? 1 : 0)) return false;
        IncreaseContrast = more;
        PaletteChanged?.Invoke();
        return true;
    }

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
            "Wait for notebook setup to finish before logging out." => german ? "Warte mit dem Abmelden, bis dein Notizbuch eingerichtet ist." : "Prima di uscire, attendi che la configurazione del blocco appunti sia completata.",
            "Public holidays" => german ? "Feiertage" : "Giorni festivi",
            "None" => german ? "Keine" : "Nessuno",
            "State or region" => german ? "Bundesland oder Region" : "Stato o regione",
            "Choose a region" => german ? "Region wählen" : "Scegli una regione",
            "Choose a state or region to show holidays." => german ? "Wähle ein Bundesland oder eine Region, um Feiertage anzuzeigen." : "Scegli uno Stato o una regione per mostrare le festività.",
            "Highlight public holidays" => german ? "Feiertage hervorheben" : "Evidenzia le festività",
            "Full days · No local holidays · This device only" => german ? "Ganztägig · Ohne Ortsfeiertage · Nur auf diesem Gerät" : "Giorni interi · Escluse le feste locali · Solo su questo dispositivo",
            "Your plan" => german ? "Dein Tarif" : "Il tuo piano",
            "Storage" => german ? "Speicher" : "Spazio",
            "Shared with you" => german ? "Mit dir geteilt" : "Condivisi con te",
            "Check storage and collections" => german ? "Speicher und Sammlungen prüfen" : "Controlla spazio e raccolte",
            "Choose which collections to use on Free. Your other collections stay available to read and export. Extra incoming shares are paused." => german ? "Wähle, welche Sammlungen du mit Free nutzt. Deine anderen Sammlungen kannst du weiter lesen und exportieren. Weitere mit dir geteilte Sammlungen pausieren." : "Scegli quali raccolte usare con Free. Le altre restano leggibili ed esportabili. Le altre raccolte condivise con te vengono sospese.",
            "Choose a collection" => german ? "Sammlung wählen" : "Scegli una raccolta",
            "Couldn’t confirm your choices. Check your connection and try again." => german ? "Deine Auswahl konnte nicht bestätigt werden. Prüfe die Verbindung und versuche es erneut." : "Impossibile confermare le tue scelte. Controlla la connessione e riprova.",
            "Choose up to 10 notes to edit on Free. The rest stay readable." => german ? "Wähle bis zu 10 Notizen, die du mit Free bearbeitest. Die übrigen bleiben lesbar." : "Scegli fino a 10 note da modificare con Free. Le altre restano leggibili.",
            "Untitled" => german ? "Ohne Titel" : "Senza titolo",
            "Notebook" => german ? "Notizbuch" : "Blocco appunti",
            "End-to-end encrypted" => german ? "Ende-zu-Ende-verschlüsselt" : "Crittografia end-to-end",
            "Your own fingerprint is under Settings → Security." => german ? "Deinen eigenen Fingerabdruck findest du unter Einstellungen → Sicherheit." : "La tua impronta è in Impostazioni → Sicurezza.",
            "Refresh" => german ? "Aktualisieren" : "Aggiorna",
            "Shared" => german ? "Geteilt" : "Condivisi",
            "Checking who has access…" => german ? "Zugriff wird geprüft…" : "Verifica di chi ha accesso…",
            "Expanded" => german ? "Erweitert" : "Espanso",
            "Collapsed" => german ? "Reduziert" : "Compresso",
            "Not shared ({0})" => german ? "Nicht geteilt ({0})" : "Non condivisi ({0})",
            "Nothing shared yet." => german ? "Noch nichts geteilt." : "Ancora nulla di condiviso.",
            "Generated from your contacts · can’t be shared" => german ? "Entsteht aus deinen Kontakten · nicht teilbar" : "Generato dai tuoi contatti · non condivisibile",
            "Only you" => german ? "Nur du" : "Solo tu",
            "Couldn’t check who has access" => german ? "Zugriff konnte nicht geprüft werden" : "Impossibile verificare chi ha accesso",
            "Couldn’t check who else has access." => german ? "Weitere Zugriffe konnten nicht geprüft werden." : "Impossibile verificare chi altro ha accesso.",
            "Read-only" => german ? "Nur lesen" : "Sola lettura",
            "Read/write" => german ? "Lesen und schreiben" : "Lettura e scrittura",
            "Shared with you · {0}" => german ? "Mit dir geteilt · {0}" : "Condiviso con te · {0}",
            "Invited · {0}" => german ? "Eingeladen · {0}" : "Invitato · {0}",
            "Shared collection" => german ? "Geteilte Sammlung" : "Raccolta condivisa",
            "Sign in before managing shared calendars, task lists, address books, or notebooks." => german ? "Melde dich an, um geteilte Kalender, Aufgabenlisten, Adressbücher oder Notizbücher zu verwalten." : "Accedi per gestire calendari, elenchi di attività, rubriche o blocchi appunti condivisi.",
            "Calendars" => german ? "Kalender" : "Calendari",
            "Address books" => german ? "Adressbücher" : "Rubriche",
            "Task lists" => german ? "Aufgabenlisten" : "Elenchi di attività",
            "Notebooks" => german ? "Notizbücher" : "Blocchi appunti",
            "Couldn’t load sent invitations." => german ? "Gesendete Einladungen konnten nicht geladen werden." : "Impossibile caricare gli inviti inviati.",
            "Couldn’t load collections." => german ? "Sammlungen konnten nicht geladen werden." : "Impossibile caricare le raccolte.",
            "Connect and sync to see sharing details." => german ? "Verbinde dich und synchronisiere, um die Freigaben zu sehen." : "Connettiti e sincronizza per vedere le condivisioni.",
            "Subscription" => german ? "Abonnement" : "Abbonamento",
            "Only the collection with pending changes can be chosen. Other choices are paused until those changes sync." => german ? "Du kannst nur die Sammlung mit ausstehenden Änderungen auswählen. Die anderen Optionen sind verfügbar, sobald diese Änderungen synchronisiert sind." : "Puoi scegliere solo la raccolta con modifiche in sospeso. Le altre opzioni saranno disponibili dopo la sincronizzazione delle modifiche.",
            "Collection and note choices are paused until pending changes sync. Manage your plan or make space in the web app, then sync again." => german ? "Du kannst Sammlungen und Notizen erst wieder auswählen, wenn ausstehende Änderungen synchronisiert sind. Verwalte deinen Tarif oder schaffe Platz in der Web-App und synchronisiere dann erneut." : "Puoi scegliere raccolte e note dopo la sincronizzazione delle modifiche in sospeso. Gestisci il piano o libera spazio nell’app web, poi sincronizza di nuovo.",
            "To manage billing, open Settings in the web app." => german ? "Öffne die Einstellungen in der Web-App, um die Abrechnung zu verwalten." : "Per gestire la fatturazione, apri le impostazioni nell’app web.",
            "Plan & billing" => german ? "Tarif und Abrechnung" : "Piano e fatturazione",
            "Loading…" => german ? "Wird geladen…" : "Caricamento…",
            "Free trial" => german ? "Gratis-Testphase" : "Prova gratuita",
            "1 day left" => german ? "noch 1 Tag" : "resta 1 giorno",
            "{0} days left" => german ? "noch {0} Tage" : "restano {0} giorni",
            "Your free trial ended." => german ? "Dein kostenloser Testzeitraum ist abgelaufen." : "La tua prova gratuita è terminata.",
            "Your access ended." => german ? "Dein Zugriff ist abgelaufen." : "Il tuo accesso è terminato.",
            "Your data is safe and read-only." => german ? "Deine Daten sind sicher und schreibgeschützt." : "I tuoi dati sono al sicuro e in sola lettura.",
            "Subscribe" => german ? "Abonnieren" : "Abbonati",
            "Export data" or "Export Data" => german ? "Daten exportieren" : "Esporta dati",
            "Export your data" => german ? "Deine Daten exportieren" : "Esporta i tuoi dati",
            "Subscription details" => german ? "Details zum Abonnement" : "Dettagli dell’abbonamento",
            "Notes stay read-only in this Windows app." => german ? "In dieser Windows-App bleiben Notizen schreibgeschützt." : "In questa app per Windows le note restano in sola lettura.",
            "Personal Notes" => german ? "Persönliche Notizen" : "Note personali",
            "Connect to create your first notebook." => german ? "Stelle eine Verbindung her, um dein erstes Notizbuch zu erstellen." : "Connettiti per creare il tuo primo taccuino.",
            "Your account is currently read-only, so your first notebook can’t be created yet. Notes creates it once write access is restored." => german ? "Dein Konto ist derzeit schreibgeschützt, daher kann dein erstes Notizbuch noch nicht erstellt werden. Es wird erstellt, sobald der Schreibzugriff wiederhergestellt ist." : "Il tuo account è attualmente in sola lettura, quindi non è ancora possibile creare il tuo primo blocco appunti. Verrà creato quando l’accesso in scrittura sarà ripristinato.",
            "Your first notebook was not created: Notes could not load your notebook list from the server, and it creates one only after checking that you have none." => german ? "Dein erstes Notizbuch wurde nicht erstellt: Die Liste deiner Notizbücher konnte nicht vom Server geladen werden, und ein Notizbuch wird erst erstellt, wenn geprüft ist, dass du noch keines hast." : "Il tuo primo blocco appunti non è stato creato: non è stato possibile caricare dal server l’elenco dei tuoi blocchi appunti, e un blocco appunti viene creato solo dopo aver verificato che non ne hai.",
            "The server did not confirm your first notebook. Notes checks the server for it before it creates another one." => german ? "Der Server hat dein erstes Notizbuch nicht bestätigt. Bevor ein weiteres erstellt wird, wird auf dem Server geprüft, ob es schon existiert." : "Il server non ha confermato il tuo primo blocco appunti. Prima di crearne un altro, viene verificato sul server se esiste già.",
            "Retry" => german ? "Erneut versuchen" : "Riprova",
            "Bring your data" => german ? "Daten mitnehmen" : "Porta i tuoi dati",
            "Back" => german ? "Zurück" : "Indietro",
            "From a file" => german ? "Aus einer Datei" : "Da un file",
            "Not now" => german ? "Jetzt nicht" : "Non ora",
            "Stop" => german ? "Stoppen" : "Interrompi",
            "Copy calendars, contacts or tasks once. Your originals stay where they are." => german ? "Kopiere Kalender, Kontakte oder Aufgaben einmalig. Die Originale bleiben erhalten." : "Copia calendari, contatti o attività una sola volta. Gli originali restano dove sono.",
            "Choose one or more files. All calendar files go into the selected calendar. Originals stay where they are." => german ? "Wähle eine oder mehrere Dateien. Alle Kalenderdateien werden in den gewählten Kalender kopiert. Die Originale bleiben erhalten." : "Scegli uno o più file. Tutti i file di calendario vengono copiati nel calendario selezionato. Gli originali restano dove sono.",
            "Task list" => german ? "Aufgabenliste" : "Elenco attività",
            "Address book" => german ? "Adressbuch" : "Rubrica",
            "Choose files" => german ? "Dateien auswählen" : "Scegli file",
            "iCalendar (.ics), up to 10 MiB per file" => german ? "iCalendar (.ics), bis zu 10 MiB pro Datei" : "iCalendar (.ics), fino a 10 MiB per file",
            "iCalendar (.ics) or Todoist (.csv), up to 10 MiB per file" => german ? "iCalendar (.ics) oder Todoist (.csv), bis zu 10 MiB pro Datei" : "iCalendar (.ics) o Todoist (.csv), fino a 10 MiB per file",
            "vCard (.vcf), up to 50 MiB per file" => german ? "vCard (.vcf), bis zu 50 MiB pro Datei" : "vCard (.vcf), fino a 50 MiB per file",
            "Loading destinations…" => german ? "Ziele werden geladen…" : "Caricamento destinazioni…",
            "Reading files…" => german ? "Dateien werden gelesen…" : "Lettura dei file…",
            "Checking for matches…" => german ? "Suche nach Übereinstimmungen…" : "Ricerca di corrispondenze…",
            "What should happen to the matches?" => german ? "Was soll mit Übereinstimmungen passieren?" : "Come gestire le corrispondenze?",
            "Skip" => german ? "Überspringen" : "Salta",
            "Add copies" => german ? "Kopien hinzufügen" : "Aggiungi copie",
            "Update" => german ? "Aktualisieren" : "Aggiorna",
            "Keep the existing items and import only new ones." => german ? "Vorhandene Einträge behalten und nur neue importieren." : "Mantieni gli elementi esistenti e importa solo quelli nuovi.",
            "Keep both versions of each match." => german ? "Beide Versionen behalten." : "Mantieni entrambe le versioni.",
            "Replace matching items. Changes you made in SilentSuite will be lost. Ambiguous matches are skipped." => german ? "Übereinstimmende Einträge ersetzen. Änderungen in SilentSuite gehen verloren. Unklare Treffer werden übersprungen." : "Sostituisci gli elementi corrispondenti. Le modifiche in SilentSuite andranno perse. Le corrispondenze ambigue saranno ignorate.",
            "Continue" => german ? "Weiter" : "Continua",
            "Update and import" => german ? "Aktualisieren und importieren" : "Aggiorna e importa",
            "This account is read-only." => german ? "Dieses Konto hat nur Lesezugriff." : "Questo account è di sola lettura.",
            "Sync to confirm write access before importing." => german ? "Synchronisiere vor dem Import, um den Schreibzugriff zu bestätigen." : "Sincronizza per confermare l’accesso in scrittura prima di importare.",
            "Connect and sync before importing files." => german ? "Stelle eine Verbindung her und synchronisiere vor dem Import." : "Connettiti e sincronizza prima di importare i file.",
            "Finish syncing before importing files." => german ? "Warte, bis die Synchronisierung abgeschlossen ist." : "Attendi la fine della sincronizzazione.",
            "Reconnect and sync before importing files." => german ? "Stelle die Verbindung wieder her und synchronisiere vor dem Import." : "Riconnettiti e sincronizza prima di importare.",
            "Import cancelled." => german ? "Import abgebrochen." : "Importazione annullata.",
            "Import finished." => german ? "Import abgeschlossen." : "Importazione completata.",
            "Import stopped. Saved changes remain." => german ? "Import gestoppt. Gespeicherte Änderungen bleiben erhalten." : "Importazione interrotta. Le modifiche salvate restano.",
            "Nothing to import." => german ? "Nichts zu importieren." : "Nessun elemento da importare.",
            "Importing…" => german ? "Import läuft…" : "Importazione…",
            "Stopping…" => german ? "Wird gestoppt…" : "Interruzione…",
            "This import is not supported." => german ? "Dieser Import wird nicht unterstützt." : "Questa importazione non è supportata.",
            "Items to import" => german ? "Zu importierende Einträge" : "Elementi da importare",
            "No writable destination. Sync and open Import again." => german ? "Kein beschreibbares Ziel. Synchronisiere und öffne den Import erneut." : "Nessuna destinazione scrivibile. Sincronizza e riapri Importa.",
            "Could not load destinations. Sync and open Import again." => german ? "Ziele konnten nicht geladen werden. Synchronisiere und öffne den Import erneut." : "Impossibile caricare le destinazioni. Sincronizza e riapri Importa.",
            "Sync and choose files again to review this import." => german ? "Synchronisiere und wähle die Dateien erneut aus." : "Sincronizza e scegli di nuovo i file per controllare l’importazione.",
            "Choose local files on this device." => german ? "Wähle lokale Dateien auf diesem Gerät." : "Scegli file locali su questo dispositivo.",
            "Check the file types and sizes. Choose at most 10,000 files and 64 MiB in total." => german ? "Prüfe Dateityp und Größe. Wähle höchstens 10.000 Dateien und insgesamt 64 MiB." : "Controlla tipo e dimensioni. Scegli al massimo 10.000 file e 64 MiB in totale.",
            "Could not read the selected files. Check access and choose them again." => german ? "Dateien nicht lesbar. Prüfe den Zugriff und wähle sie erneut aus." : "Impossibile leggere i file. Controlla l’accesso e selezionali di nuovo.",
            "No files were imported. Check the file format or choose a smaller selection (up to 100,000 items)." => german ? "Nichts importiert. Prüfe das Format oder wähle weniger Einträge (höchstens 100.000)." : "Nessun file importato. Controlla il formato o scegli meno elementi (massimo 100.000).",
            "Resolve pending changes and sync before importing." => german ? "Klär offene Änderungen und synchronisiere vor dem Import." : "Risolvi le modifiche in sospeso e sincronizza prima di importare.",
            "Could not confirm the import. Sync and choose the files again for a new review." => german ? "Import nicht bestätigt. Synchronisiere und wähle die Dateien erneut aus." : "Importazione non confermata. Sincronizza e seleziona di nuovo i file.",
            "Import interrupted. Check the destination before choosing files again. Last confirmed totals ·" => german ? "Import unterbrochen. Prüfe vor dem nächsten Versuch das Ziel. Zuletzt bestätigt ·" : "Importazione interrotta. Controlla la destinazione prima di riprovare. Ultimi totali confermati ·",
            "Sync to confirm pending changes before importing again." => german ? "Synchronisiere vor dem nächsten Import, um ausstehende Änderungen zu bestätigen." : "Sincronizza per confermare le modifiche prima di importare di nuovo.",
            "Import stopped. Review refused changes before importing again." => german ? "Import gestoppt. Prüfe zuerst die abgelehnten Änderungen." : "Importazione interrotta. Controlla le modifiche rifiutate prima di riprovare.",
            "Import stopped. Sync and review changes before importing again." => german ? "Import gestoppt. Synchronisiere und prüfe die Änderungen vor dem nächsten Versuch." : "Importazione interrotta. Sincronizza e controlla le modifiche prima di riprovare.",
            "Sync failed. Check the destination before importing again." => german ? "Synchronisierung fehlgeschlagen. Prüfe das Ziel vor dem nächsten Versuch." : "Sincronizzazione non riuscita. Controlla la destinazione prima di riprovare.",
            "Could not confirm cancellation. Sync and check the destination." => german ? "Abbruch nicht bestätigt. Synchronisiere und prüfe das Ziel." : "Annullamento non confermato. Sincronizza e controlla la destinazione.",
            "Replace matching items. Changes you made in SilentSuite will be lost." => german ? "Ersetze übereinstimmende Einträge. Änderungen in SilentSuite gehen verloren." : "Sostituisci gli elementi corrispondenti. Le modifiche in SilentSuite andranno perse.",
            "Year" => german ? "Jahr" : "Anno",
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
            "Turn on" => german ? "Aktivieren" : "Attiva",
            "Turn off" => german ? "Deaktivieren" : "Disattiva",
            "Enter the 6-digit code from your authenticator app." => german ? "Gib den 6-stelligen Code aus deiner Authenticator-App ein." : "Inserisci il codice di 6 cifre della tua app di autenticazione.",
            "Turning on 2FA signs you out on all your other devices." => german ? "Wenn du 2FA aktivierst, wirst du auf allen anderen Geräten abgemeldet." : "Attivando la 2FA verrai disconnesso da tutti gli altri dispositivi.",
            "Older versions of the Android app and Bridge can't sign in with 2FA. Update them first." => german ? "Ältere Versionen der Android-App und von Bridge können sich mit 2FA nicht anmelden. Aktualisiere sie zuerst." : "Le versioni precedenti dell'app Android e di Bridge non possono accedere con la 2FA. Aggiornale prima.",
            "Save your recovery codes" => german ? "Speichere deine Wiederherstellungscodes" : "Salva i tuoi codici di recupero",
            "Each code works once. Use one when you can't use your authenticator app. You won't see these codes again." => german ? "Jeder Code funktioniert einmal. Nutze einen, wenn du deine Authenticator-App nicht verwenden kannst. Du siehst diese Codes nur jetzt." : "Ogni codice funziona una sola volta. Usane uno quando non puoi usare la tua app di autenticazione. Non vedrai più questi codici.",
            "I've saved my recovery codes" => german ? "Ich habe meine Wiederherstellungscodes gespeichert" : "Ho salvato i miei codici di recupero",
            "Done" => german ? "Fertig" : "Fine",
            "New recovery codes may have replaced your old ones. Create new codes and save them." => german ? "Neue Wiederherstellungscodes haben deine alten eventuell ersetzt. Erstelle neue Codes und speichere sie." : "Nuovi codici di recupero potrebbero aver sostituito quelli vecchi. Crea nuovi codici e salvali.",
            "Recovery codes may have been created without being shown. Create new codes and save them." => german ? "Eventuell wurden Wiederherstellungscodes erstellt, ohne dass sie angezeigt wurden. Erstelle neue Codes und speichere sie." : "Potrebbero essere stati creati codici di recupero senza mostrarli. Crea nuovi codici e salvali.",
            "New recovery codes" => german ? "Neue Wiederherstellungscodes" : "Nuovi codici di recupero",
            "Your old recovery codes stop working, and you are signed out on all your other devices." => german ? "Deine alten Wiederherstellungscodes werden ungültig und du wirst auf allen anderen Geräten abgemeldet." : "I vecchi codici di recupero non funzioneranno più e verrai disconnesso da tutti gli altri dispositivi.",
            "Turning off 2FA signs you out on all your other devices. This also removes any registered security keys." => german ? "Wenn du 2FA deaktivierst, wirst du auf allen anderen Geräten abgemeldet. Dabei werden auch alle registrierten Sicherheitsschlüssel entfernt." : "Disattivando la 2FA verrai disconnesso da tutti gli altri dispositivi. Verranno rimosse anche tutte le chiavi di sicurezza registrate.",
            "Confirm" => german ? "Bestätigen" : "Conferma",
            "Use a recovery code" => german ? "Wiederherstellungscode verwenden" : "Usa un codice di recupero",
            "Use a code from your app instead" => german ? "Stattdessen Code aus der App verwenden" : "Usa invece un codice dall'app",
            "Enter one of your recovery codes." => german ? "Gib einen deiner Wiederherstellungscodes ein." : "Inserisci uno dei tuoi codici di recupero.",
            "That code didn't work. Try again." => german ? "Dieser Code hat nicht funktioniert. Versuch es noch einmal." : "Il codice non è valido. Riprova.",
            "Too many attempts. Wait a moment and try again." => german ? "Zu viele Versuche. Warte kurz und versuch es erneut." : "Troppi tentativi. Attendi un momento e riprova.",
            "Two-factor settings changed. Check the current status before trying again." => german ? "Die Zwei-Faktor-Einstellungen haben sich geändert. Prüfe den aktuellen Status, bevor du es erneut versuchst." : "Le impostazioni a due fattori sono cambiate. Verifica lo stato attuale prima di riprovare.",
            "This setup took too long. Start again." => german ? "Die Einrichtung hat zu lange gedauert. Starte sie neu." : "La configurazione ha richiesto troppo tempo. Ricomincia.",
            "Recovery codes left: {n}. Create new ones." => german ? "Verbleibende Wiederherstellungscodes: {n}. Erstelle neue." : "Codici di recupero rimasti: {n}. Creane di nuovi.",
            "To change your password, open Settings → Security in the web app." => german ? "Öffne in der Web-App Einstellungen → Sicherheit, um dein Passwort zu ändern." : "Per cambiare la password, apri Impostazioni → Sicurezza nell’app web.",
            "Please wait…" => german ? "Bitte warten …" : "Attendi…",
            "Finish syncing all changes before changing two-factor authentication." => german ? "Synchronisiere alle Änderungen, bevor du die Zwei-Faktor-Authentifizierung änderst." : "Completa la sincronizzazione delle modifiche prima di modificare l’autenticazione a due fattori.",
            "You will need to sign in again when this session expires." => german ? "Wenn diese Sitzung abläuft, musst du dich erneut anmelden." : "Alla scadenza di questa sessione dovrai accedere di nuovo.",
            "Couldn’t confirm whether two-factor authentication was turned off. Check the status before trying again." => german ? "Es ist unklar, ob die Zwei-Faktor-Authentifizierung deaktiviert wurde. Prüfe den Status, bevor du es erneut versuchst." : "Impossibile confermare la disattivazione dell’autenticazione a due fattori. Controlla lo stato prima di riprovare.",
            "Couldn’t verify the account and settings. No change was sent." => german ? "Konto und Einstellungen konnten nicht geprüft werden. Es wurde keine Änderung gesendet." : "Impossibile verificare l’account e le impostazioni. Nessuna modifica inviata.",
            "Turn on two-factor authentication?" => german ? "Zwei-Faktor-Authentifizierung aktivieren?" : "Attivare l’autenticazione a due fattori?",
            "Two-factor authentication is off." => german ? "Die Zwei-Faktor-Authentifizierung ist deaktiviert." : "L’autenticazione a due fattori è disattivata.",
            "Two-factor authentication is on." => german ? "Die Zwei-Faktor-Authentifizierung ist aktiviert." : "L’autenticazione a due fattori è attiva.",
            "Your recovery codes have been replaced." => german ? "Deine Wiederherstellungscodes wurden ersetzt." : "I tuoi codici di recupero sono stati sostituiti.",
            "Turn off two-factor authentication?" => german ? "Zwei-Faktor-Authentifizierung deaktivieren?" : "Disattivare l’autenticazione a due fattori?",
            "Enter this key manually in your authenticator app." => german ? "Gib diesen Schlüssel manuell in deine Authenticator-App ein." : "Inserisci manualmente questa chiave nell’app di autenticazione.",
            "Couldn’t start setup. Check your connection and try again." => german ? "Die Einrichtung konnte nicht gestartet werden. Prüfe die Verbindung und versuche es erneut." : "Impossibile avviare la configurazione. Controlla la connessione e riprova.",
            "If you didn’t save the recovery codes, create new ones." => german ? "Wenn du die Wiederherstellungscodes nicht gespeichert hast, erstelle neue." : "Se non hai salvato i codici di recupero, creane di nuovi.",
            "Check whether two-factor authentication is on." => german ? "Prüfe, ob die Zwei-Faktor-Authentifizierung aktiv ist." : "Verifica se l’autenticazione a due fattori è attiva.",
            "Show sync details" => german ? "Sync-Details anzeigen" : "Mostra dettagli sincronizzazione",
            "Hide sync details" => german ? "Sync-Details ausblenden" : "Nascondi dettagli sincronizzazione",
            "Sync details are unavailable." => german ? "Sync-Details sind nicht verfügbar." : "Dettagli della sincronizzazione non disponibili.",
            "You can copy these details into a report. Nothing is sent automatically." => german ? "Du kannst diese Angaben in eine Meldung kopieren. Es wird nichts automatisch gesendet." : "Puoi copiare questi dettagli in una segnalazione. Non viene inviato nulla in automatico.",
            "Open Settings in the web app to report a problem. Leave out passwords, recovery codes and private entries." => german ? "Öffne die Einstellungen in der Web-App, um ein Problem zu melden. Lass Passwörter, Wiederherstellungscodes und private Einträge weg." : "Apri le impostazioni nell’app web per segnalare un problema. Non includere password, codici di recupero o voci private.",
            "Report a problem" => german ? "Problem melden" : "Segnala un problema",
            "Problems & feature requests" => german ? "Probleme und Funktionswünsche" : "Problemi e richieste di funzionalità",
            "Two-factor authentication" => german ? "Zwei-Faktor-Authentifizierung" : "Autenticazione a due fattori",
            "Checking two-factor status…" => german ? "2FA-Status wird geprüft …" : "Verifica dello stato 2FA…",
            "Couldn't check two-factor status." => german ? "Der 2FA-Status konnte nicht geprüft werden." : "Impossibile verificare lo stato 2FA.",
            "On" => german ? "Aktiv" : "Attiva",
            "Recovery codes left: {n}" => german ? "Verbleibende Wiederherstellungscodes: {n}" : "Codici di recupero rimasti: {n}",
            "An authenticator code protects sign-in, and your password still unlocks your encrypted data." => german ? "Ein Code aus deiner Authenticator-App schützt die Anmeldung. Dein Passwort entschlüsselt weiterhin deine Daten." : "Un codice dell’app di autenticazione protegge l’accesso. La password continua a sbloccare i dati cifrati.",
            "Account fingerprint" => german ? "Account-Fingerabdruck" : "Impronta digitale dell'account (Fingerprint)",
            "Reveal fingerprint" => german ? "Fingerabdruck anzeigen" : "Mostra impronta digitale",
            "Hide fingerprint" => german ? "Fingerabdruck verbergen" : "Nascondi impronta digitale",
            "Copy fingerprint" => german ? "Fingerabdruck kopieren" : "Copia impronta digitale",
            "Off" => german ? "Aus" : "Disattivata",
            "Before sharing, compare this fingerprint in person or on a call." => german ? "Vergleicht diesen Fingerabdruck vor der Freigabe persönlich oder am Telefon." : "Prima di condividere, confrontate questa impronta di persona o al telefono.",
            "Could not copy the fingerprint." => german ? "Der Fingerabdruck konnte nicht kopiert werden." : "Impossibile copiare l’impronta.",
            "Refresh two-factor status" => german ? "2FA-Status aktualisieren" : "Aggiorna lo stato 2FA",
            "This server does not report two-factor status." => german ? "Dieser Server meldet keinen 2FA-Status." : "Questo server non comunica lo stato 2FA.",
            "Two-factor setup is unavailable on this server." => german ? "Auf diesem Server lässt sich die Zwei-Faktor-Authentifizierung nicht einrichten." : "La configurazione dell’autenticazione a due fattori non è disponibile su questo server.",
            "Recovery codes left: {n}. Create new ones in the web app." => german ? "Verbleibende Wiederherstellungscodes: {n}. Erstelle neue in der Web-App." : "Codici di recupero rimasti: {n}. Creane di nuovi nell’app web.",
            "To manage two-factor authentication or change your password, open Settings → Security in the web app." => german ? "Öffne in der Web-App Einstellungen → Sicherheit, um die Zwei-Faktor-Authentifizierung zu verwalten oder dein Passwort zu ändern." : "Per gestire l’autenticazione a due fattori o cambiare la password, apri Impostazioni → Sicurezza nell’app web.",
            "Security" => german ? "Sicherheit" : "Sicurezza",
            "Profile" => german ? "Profil" : "Profilo",
            "Preferences" => german ? "Einstellungen" : "Preferenze",
            "Language and time" => german ? "Sprache und Zeit" : "Lingua e ora",
            "Date, time zone and formats" => german ? "Datum, Zeitzone und Formate" : "Data, fuso orario e formati",
            "Day hours and reminders" => german ? "Tageszeiten und Erinnerungen" : "Orari e promemoria",
            "Appearance" => german ? "Darstellung" : "Aspetto",
            "Contrast, colour and sound" => german ? "Kontrast, Farbe und Ton" : "Contrasto, colore e suono",
            "Extras" => german ? "Extras" : "Extra",
            "Birthdays, planning and task lists" => german ? "Geburtstage, Planung und Aufgabenlisten" : "Compleanni, pianificazione ed elenchi attività",
            "Birthdays calendar" => german ? "Geburtstagskalender" : "Calendario dei compleanni",
            "Birthdays state is unavailable." => german ? "Die Einstellung für den Geburtstagskalender ist nicht verfügbar." : "Lo stato del calendario dei compleanni non è disponibile.",
            "The birthday calendar is available on Premium." => german ? "Den Geburtstagskalender gibt es mit Premium." : "Il calendario dei compleanni è disponibile con Premium.",
            "Checking the Birthdays calendar…" => german ? "Geburtstagskalender wird geprüft…" : "Verifica del calendario dei compleanni…",
            "Updating the Birthdays calendar…" => german ? "Geburtstagskalender wird aktualisiert…" : "Aggiornamento del calendario dei compleanni…",
            "To change Birthdays, stay signed in to a writable self-hosted account and finish syncing." => german ? "Bleibe auf deinem eigenen Server mit Schreibzugriff angemeldet und warte, bis die Synchronisierung abgeschlossen ist." : "Per modificare il calendario dei compleanni, mantieni l’accesso a un account sul tuo server con permessi di scrittura e completa la sincronizzazione.",
            "Birthdays changed elsewhere. Sync and check the calendar." => german ? "Die Geburtstage wurden anderswo geändert. Synchronisiere und prüfe den Kalender." : "I compleanni sono cambiati altrove. Sincronizza e controlla il calendario.",
            "Couldn’t change the Birthdays calendar. Sync and check the calendar." => german ? "Der Geburtstagskalender konnte nicht geändert werden. Synchronisiere und prüfe den Kalender." : "Impossibile modificare il calendario dei compleanni. Sincronizza e controlla il calendario.",
            "The birthday update is unconfirmed. Sync and check the calendar before trying again." => german ? "Die Änderung ist nicht bestätigt. Synchronisiere und prüfe den Geburtstagskalender, bevor du es erneut versuchst." : "Aggiornamento dei compleanni non confermato. Sincronizza e controlla il calendario prima di riprovare.",
            "This birthday comes from your contacts. Edit the contact to change it." => german ? "Dieser Geburtstag stammt aus deinen Kontakten. Bearbeite den Kontakt, um ihn zu ändern." : "Questo compleanno proviene dai tuoi contatti. Modifica il contatto per cambiarlo.",
            "The last batch was saved. Sync and check the calendar. Some birthdays may still need updating." => german ? "Der letzte Teil wurde gespeichert. Synchronisiere und prüfe den Kalender. Einige Geburtstage müssen eventuell noch aktualisiert werden." : "L’ultimo gruppo è stato salvato. Sincronizza e controlla il calendario. Alcuni compleanni potrebbero richiedere un aggiornamento.",
            "Link contacts" => german ? "Kontakte verknüpfen" : "Collega contatti",
            "Link contacts…" => german ? "Kontakte verknüpfen…" : "Collega contatti…",
            "Linked contacts" => german ? "Verknüpfte Kontakte" : "Contatti collegati",
            "Linked notes" => german ? "Verknüpfte Notizen" : "Note collegate",
            "These links are private to your account." => german ? "Diese Verknüpfungen sind nur für dein Konto sichtbar." : "Questi collegamenti sono visibili solo nel tuo account.",
            "Search contacts" => german ? "Kontakte durchsuchen" : "Cerca contatti",
            "No matching contacts." => german ? "Keine passenden Kontakte." : "Nessun contatto corrispondente.",
            "No contacts available to link." => german ? "Keine Kontakte zum Verknüpfen verfügbar." : "Nessun contatto disponibile da collegare.",
            "Remove link to {name}" => german ? "Verknüpfung mit {name} entfernen" : "Rimuovi il collegamento a {name}",
            "Could not load links." => german ? "Verknüpfungen konnten nicht geladen werden." : "Impossibile caricare i collegamenti.",
            "Reload links" => german ? "Verknüpfungen neu laden" : "Ricarica collegamenti",
            "This linked note is unavailable." => german ? "Diese verknüpfte Notiz ist nicht verfügbar." : "Questa nota collegata non è disponibile.",
            "Edited {date}" => german ? "Bearbeitet: {date}" : "Modificata il {date}",
            "Unnamed contact" => german ? "Unbenannter Kontakt" : "Contatto senza nome",
            "Link 1 contact" => german ? "1 Kontakt verknüpfen" : "Collega 1 contatto",
            "Link {count} contacts" => german ? "{count} Kontakte verknüpfen" : "Collega {count} contatti",
            "Sync and reload links before making changes." => german ? "Synchronisiere und lade die Verknüpfungen neu, bevor du Änderungen vornimmst." : "Sincronizza e ricarica i collegamenti prima di apportare modifiche.",
            "Link change unconfirmed. Reload links and check before trying again." => german ? "Änderung nicht bestätigt. Lade die Verknüpfungen neu und prüfe sie, bevor du es erneut versuchst." : "Modifica non confermata. Ricarica e verifica i collegamenti prima di riprovare.",
            "Some contacts could not be linked. Reload links and check your selection." => german ? "Einige Kontakte konnten nicht verknüpft werden. Lade die Verknüpfungen neu und prüfe deine Auswahl." : "Impossibile collegare alcuni contatti. Ricarica i collegamenti e controlla la selezione.",
            "Could not remove the link. Reload links and check before trying again." => german ? "Verknüpfung konnte nicht entfernt werden. Lade die Verknüpfungen neu und prüfe sie, bevor du es erneut versuchst." : "Impossibile rimuovere il collegamento. Ricarica e verifica i collegamenti prima di riprovare.",
            "Note moved. Check the contact links after syncing. Do not repeat the move." => german ? "Notiz verschoben. Prüfe nach der Synchronisierung die Kontaktverknüpfungen. Wiederhole das Verschieben nicht." : "Nota spostata. Verifica i collegamenti ai contatti dopo la sincronizzazione. Non ripetere lo spostamento.",
            "Check the contact links after syncing." => german ? "Prüfe nach der Synchronisierung die Kontaktverknüpfungen." : "Verifica i collegamenti ai contatti dopo la sincronizzazione.",
            "Open Contacts" => german ? "Kontakte öffnen" : "Apri Contatti",
            "Open contact" => german ? "Kontakt öffnen" : "Apri contatto",
            "This linked contact is unavailable." => german ? "Dieser verknüpfte Kontakt ist nicht verfügbar." : "Questo contatto collegato non è disponibile.",
            "Task list views" => german ? "Aufgabenlistenansichten" : "Viste degli elenchi attività",
            "Password & account fingerprint" => german ? "Passwort und Konto-Fingerabdruck" : "Password e impronta dell’account",
            "Data" => german ? "Daten" : "Dati",
            "Share" => german ? "Teilen" : "Condividi",
            "Add someone" => german ? "Person hinzufügen" : "Aggiungi una persona",
            "Share with" => german ? "Teilen mit" : "Condividi con",
            "e.g. friend@example.com" => german ? "z. B. friend@example.com" : "es. friend@example.com",
            "Access" => german ? "Zugriff" : "Accesso",
            "Collections" => german ? "Sammlungen" : "Raccolte",
            "Could not check for kept changes. You can still sign in." => german ? "Aufbewahrte Änderungen konnten nicht geprüft werden. Du kannst dich trotzdem anmelden." : "Non è stato possibile verificare le modifiche conservate. Puoi comunque accedere.",
            "Finish reviewing kept changes before closing SilentSuite." => german ? "Schließe die Prüfung der aufbewahrten Änderungen ab, bevor du SilentSuite beendest." : "Completa la verifica delle modifiche conservate prima di chiudere SilentSuite.",
            "No kept changes on this device." => german ? "Keine aufbewahrten Änderungen auf diesem Gerät." : "Nessuna modifica conservata su questo dispositivo.",
            "Changes kept on this device" => german ? "Änderungen auf diesem Gerät aufbewahrt" : "Modifiche conservate su questo dispositivo",
            "Delete now" => german ? "Jetzt löschen" : "Elimina ora",
            "Delete" => german ? "Löschen" : "Elimina",
            "The kept changes couldn't be deleted. Try again." => german ? "Die aufbewahrten Änderungen konnten nicht gelöscht werden. Versuche es erneut." : "Non è stato possibile eliminare le modifiche conservate. Riprova.",
            "The kept changes were deleted from this device." => german ? "Die aufbewahrten Änderungen wurden von diesem Gerät gelöscht." : "Le modifiche conservate sono state eliminate da questo dispositivo.",
            "This device detected the end of your session on {date}." => german ? "Dieses Gerät hat am {date} erkannt, dass deine Sitzung beendet war." : "Questo dispositivo ha rilevato la fine della sessione il {date}.",
            "Sign in to the same account to send 1 unconfirmed change." => german ? "Melde dich mit demselben Konto an, um 1 unbestätigte Änderung zu senden." : "Accedi allo stesso account per inviare 1 modifica non confermata.",
            "Sign in to the same account to send {count} unconfirmed changes." => german ? "Melde dich mit demselben Konto an, um {count} unbestätigte Änderungen zu senden." : "Accedi allo stesso account per inviare {count} modifiche non confermate.",
            "1 change will be lost if you quit before signing in." => german ? "Wenn du die App vor der Anmeldung beendest, geht 1 Änderung verloren." : "Se chiudi l’app prima di accedere, perderai 1 modifica.",
            "{count} changes will be lost if you quit before signing in." => german ? "Wenn du die App vor der Anmeldung beendest, gehen {count} Änderungen verloren." : "Se chiudi l’app prima di accedere, perderai {count} modifiche.",
            "Delete 1 kept change?" => german ? "1 aufbewahrte Änderung löschen?" : "Eliminare 1 modifica conservata?",
            "Delete {count} kept changes?" => german ? "{count} aufbewahrte Änderungen löschen?" : "Eliminare {count} modifiche conservate?",
            "These changes will be deleted from this device. This cannot be undone." => german ? "Diese Änderungen werden von diesem Gerät gelöscht. Das lässt sich nicht rückgängig machen." : "Queste modifiche verranno eliminate dal dispositivo. Questa azione è irreversibile.",
            "Create your account" => german ? "Erstelle dein Konto" : "Crea il tuo account",
            "Sign up on your server" => german ? "Auf deinem Server registrieren" : "Registrati sul tuo server",
            "Registration must be open. If an installation password is required, use your server’s web app." => german ? "Die Registrierung muss offen sein. Wenn ein Installationspasswort nötig ist, nutze die Web-App deines Servers." : "La registrazione deve essere aperta. Se serve una password di installazione, usa l’app web del tuo server.",
            "Own server URL" => german ? "URL deines Servers" : "URL del tuo server",
            "Email address" => german ? "E-Mail-Adresse" : "Indirizzo email",
            "Confirm email" => german ? "E-Mail-Adresse bestätigen" : "Conferma email",
            "Password" => german ? "Passwort" : "Password",
            "Confirm password" => german ? "Passwort bestätigen" : "Conferma password",
            "Keep me signed in on this device" => german ? "Auf diesem Gerät angemeldet bleiben" : "Resta connesso su questo dispositivo",
            "Create account" => german ? "Konto erstellen" : "Crea account",
            "Back to login" => german ? "Zurück zur Anmeldung" : "Torna all’accesso",
            "At least 8 characters" => german ? "Mindestens 8 Zeichen" : "Almeno 8 caratteri",
            "Uppercase letter" => german ? "Großbuchstabe" : "Lettera maiuscola",
            "Lowercase letter" => german ? "Kleinbuchstabe" : "Lettera minuscola",
            "Number" => german ? "Ziffer" : "Numero",
            "Enter your own server’s HTTPS address." => german ? "Gib die HTTPS-Adresse deines eigenen Servers ein." : "Inserisci l’indirizzo HTTPS del tuo server.",
            "Enter a valid email address." => german ? "Gib eine gültige E-Mail-Adresse ein." : "Inserisci un indirizzo email valido.",
            "Email addresses do not match." => german ? "Die E-Mail-Adressen stimmen nicht überein." : "Gli indirizzi email non coincidono.",
            "Passwords do not match." => german ? "Die Passwörter stimmen nicht überein." : "Le password non coincidono.",
            "Creating account…" => german ? "Konto wird erstellt…" : "Creazione account…",
            "Check your email address and password requirements." => german ? "Prüfe deine E-Mail-Adresse und die Passwortanforderungen." : "Verifica l’indirizzo email e i requisiti della password.",
            "Registration is unavailable. Go back to login." => german ? "Die Registrierung ist nicht verfügbar. Kehre zur Anmeldung zurück." : "Registrazione non disponibile. Torna all’accesso.",
            "The server declined registration." => german ? "Der Server hat die Registrierung abgelehnt." : "Il server ha rifiutato la registrazione.",
            "The registration request was not sent. Check the address and your connection." => german ? "Die Registrierung wurde nicht gesendet. Prüfe die Adresse und deine Verbindung." : "Richiesta di registrazione non inviata. Verifica l’indirizzo e la connessione.",
            "Account created. Sign in with your new password." => german ? "Konto erstellt. Melde dich mit deinem neuen Passwort an." : "Account creato. Accedi con la nuova password.",
            "Account creation wasn’t confirmed. Try signing in with this email. Do not sign up again." => german ? "Kontoerstellung nicht bestätigt. Versuche, dich mit dieser E-Mail-Adresse anzumelden. Registriere dich nicht erneut." : "Creazione dell’account non confermata. Prova ad accedere con questa email. Non registrarti di nuovo.",
            "Wait for account creation to finish before closing SilentSuite." => german ? "Warte, bis dein Konto erstellt wurde, bevor du SilentSuite schließt." : "Attendi la fine della creazione dell’account prima di chiudere SilentSuite.",
            "Connected calendar" => german ? "Verbundener Kalender" : "Calendario collegato",
            "Out of date · View only" => german ? "Veraltet · Nur ansehen" : "Non aggiornato · Sola lettura",
            "View only" => german ? "Nur ansehen" : "Sola lettura",
            "Pending changes" => german ? "Ausstehende Änderungen" : "Modifiche in sospeso",
            "Connected event" => german ? "Verbundener Termin" : "Evento collegato",
            "Last confirmed exchange" => german ? "Letzter bestätigter Austausch" : "Ultimo scambio confermato",
            "Awaiting first exchange" => german ? "Warte auf ersten Austausch" : "In attesa del primo scambio",
            "initializing" => german ? "wird eingerichtet" : "inizializzazione",
            "paused" => german ? "pausiert" : "in pausa",
            "disconnected" => german ? "getrennt" : "disconnesso",
            "Keep provider version" => german ? "Version des Anbieters behalten" : "Mantieni la versione del provider",
            "Apply my change" => german ? "Meine Änderung übernehmen" : "Applica la mia modifica",
            "Only this proposal will be discarded. The provider’s event will stay unchanged." => german ? "Nur dieser Vorschlag wird verworfen. Der Termin beim Anbieter bleibt unverändert." : "Verrà scartata solo questa proposta. L’evento del provider resterà invariato.",
            "This will queue your changes for the provider and replace this proposal." => german ? "Deine Änderungen werden zum Senden an den Anbieter vorgemerkt und ersetzen diesen Vorschlag." : "Le modifiche verranno messe in coda per l’invio al provider e sostituiranno questa proposta.",
            "This will queue a request to delete the event from the provider’s calendar." => german ? "Die Löschung des Termins im Kalender des Anbieters wird vorgemerkt." : "Verrà messa in coda una richiesta di eliminazione dell’evento dal calendario del provider.",
            "Discard proposal" => german ? "Vorschlag verwerfen" : "Scarta proposta",
            "The choice was refused. Sync and check calendar access." => german ? "Die Auswahl wurde abgelehnt. Synchronisiere und prüfe den Kalenderzugriff." : "La scelta è stata rifiutata. Sincronizza e controlla l’accesso al calendario.",
            "Do not repeat this choice." => german ? "Wiederhole diese Auswahl nicht." : "Non ripetere questa scelta.",
            "Queue change" => german ? "Änderung vormerken" : "Metti in coda la modifica",
            "Queue deletion" => german ? "Löschung vormerken" : "Metti in coda l’eliminazione",
            "The proposal or sync status changed. Sync and review the proposal again." => german ? "Der Vorschlag oder der Synchronisierungsstatus hat sich geändert. Synchronisiere und prüfe den Vorschlag erneut." : "La proposta o lo stato della sincronizzazione è cambiato. Sincronizza e ricontrolla la proposta.",
            "Could not confirm this choice. Sync and review the current provider version." => german ? "Diese Auswahl konnte nicht bestätigt werden. Synchronisiere und prüfe die aktuelle Version des Anbieters." : "Impossibile confermare questa scelta. Sincronizza e controlla la versione attuale del provider.",
            "Waiting for provider" => german ? "Wartet auf Anbieter" : "In attesa del provider",
            "Conflict" => german ? "Konflikt" : "Conflitto",
            "Permission denied" => german ? "Keine Berechtigung" : "Autorizzazione negata",
            "Unsupported change" => german ? "Nicht unterstützte Änderung" : "Modifica non supportata",
            "Needs confirmation" => german ? "Bestätigung erforderlich" : "Richiede conferma",
            "Paused" => german ? "Pausiert" : "In pausa",
            "create" => german ? "Erstellen" : "creazione",
            "update" => german ? "Ändern" : "modifica",
            "delete" => german ? "Löschen" : "eliminazione",
            "Title" => german ? "Titel" : "Titolo",
            "Location" => german ? "Ort" : "Luogo",
            "Start" => german ? "Beginn" : "Inizio",
            "End" => german ? "Ende" : "Fine",
            "(empty)" => german ? "(leer)" : "(vuoto)",
            "Proposed {0}" => german ? "Vorgeschlagen: {0}" : "Proposta: {0}",
            "Provider {0}" => german ? "Anbieter: {0}" : "Provider: {0}",
            "Occurrence {0}" => german ? "Einzeltermin: {0}" : "Occorrenza: {0}",
            "Cancel" => german ? "Abbrechen" : "Annulla",
            "already shared" => german ? "bereits geteilt" : "già condiviso",
            "Select all" => german ? "Alle auswählen" : "Seleziona tutto",
            "You can’t share with your own account." => german ? "Du kannst nicht mit deinem eigenen Konto teilen." : "Non puoi condividere con il tuo stesso account.",
            "Sharing {0} with {1} as {2}." => german ? "{0} wird mit {1} geteilt: {2}." : "Condivisione di {0} con {1}: {2}.",
            "Ask {0} to open Settings → Security → Account fingerprint and read it to you over a channel other than SilentSuite, such as in person or on a call. Continue only if every character matches." => german ? "Bitte {0}, Einstellungen → Sicherheit → Fingerabdruck des Kontos zu öffnen und dir den Fingerabdruck außerhalb von SilentSuite vorzulesen, etwa persönlich oder am Telefon. Fahre nur fort, wenn alle Zeichen übereinstimmen." : "Chiedi a {0} di aprire Impostazioni → Sicurezza → Impronta dell’account e di leggertela fuori da SilentSuite, per esempio di persona o al telefono. Continua solo se ogni carattere corrisponde.",
            "The username is supplied by the server and is not verified. Confirming without comparing gives no assurance that the right person receives access." => german ? "Der Server liefert den Benutzernamen. Er ist ungeprüft. Ohne Vergleich ist nicht sicher, dass die richtige Person Zugriff erhält." : "Il nome utente proviene dal server e non è verificato. Senza confronto non c’è garanzia che l’accesso vada alla persona giusta.",
            "Verify security fingerprint" => german ? "Fingerabdruck prüfen" : "Verifica l’impronta di sicurezza",
            "Shared {0} with {1}." => german ? "{0} mit {1} geteilt." : "{0}: condivisione con {1} inviata.",
            "Edit" => german ? "Bearbeiten" : "Modifica",
            "Fingerprint matches" => german ? "Fingerabdruck stimmt überein" : "L’impronta corrisponde",
            "Sending invitation…" => german ? "Einladung wird gesendet…" : "Invio dell’invito…",
            "Send invitation" => german ? "Einladung senden" : "Invia invito",
            "Send invitations" => german ? "Einladungen senden" : "Invia inviti",
            "Not sent: {0}." => german ? "Nicht gesendet: {0}." : "Non inviato: {0}.",
            "Couldn’t verify the recipient and collections. Nothing was sent." => german ? "Empfänger und Sammlungen konnten nicht geprüft werden. Es wurde nichts gesendet." : "Impossibile verificare il destinatario e le raccolte. Non è stato inviato nulla.",
            "Sharing requires a server. Nothing was sent." => german ? "Zum Teilen ist ein Server nötig. Es wurde nichts gesendet." : "La condivisione richiede un server. Non è stato inviato nulla.",
            "Invitations sent: {0}. Not sent: {1}. Unconfirmed: {2}." => german ? "Einladungen gesendet: {0}. Nicht gesendet: {1}. Unbestätigt: {2}." : "Inviti inviati: {0}. Non inviati: {1}. Non confermati: {2}.",
            "Delivery unconfirmed. Refresh and check before sending again." => german ? "Zustellung nicht bestätigt. Aktualisiere und prüfe die Liste, bevor du erneut sendest." : "Consegna non confermata. Aggiorna e verifica prima di inviare di nuovo.",
            "Sharing" => german ? "Freigaben" : "Condivisione",
            "Invitation for you" => german ? "Einladung für dich" : "Invito per te",
            "Invitations for you ({0})" => german ? "Einladungen für dich ({0})" : "Inviti per te ({0})",
            "This invitation is for a kind of collection the app does not use." => german ? "Diese Einladung gilt für eine Art von Sammlung, die die App nicht verwendet." : "Questo invito riguarda un tipo di raccolta che l’app non usa.",
            "Decline" => german ? "Ablehnen" : "Rifiuta",
            "Review" => german ? "Prüfen" : "Verifica",
            "Declined the invitation from {0}." => german ? "Einladung von {0} abgelehnt." : "Invito di {0} rifiutato.",
            "Verify sender fingerprint" => german ? "Fingerabdruck des Absenders prüfen" : "Verifica l’impronta del mittente",
            "The sender name is supplied by the server and is not verified. Ask the sender to read you the account fingerprint from Settings → Security in person or on a call. Accept only if every character matches." => german ? "Der Server liefert den Absendernamen. Er ist ungeprüft. Lass dir den Fingerabdruck unter Einstellungen → Sicherheit persönlich oder am Telefon vorlesen. Nimm die Einladung nur an, wenn alle Zeichen übereinstimmen." : "Il nome del mittente proviene dal server e non è verificato. Chiedi al mittente di leggerti l’impronta dell’account in Impostazioni → Sicurezza, di persona o al telefono. Accetta solo se ogni carattere corrisponde.",
            "The invitation was not accepted. Refresh and compare the fingerprint again before retrying." => german ? "Einladung nicht angenommen. Aktualisiere die Liste und prüfe den Fingerabdruck erneut." : "Invito non accettato. Aggiorna l’elenco e verifica di nuovo l’impronta.",
            "Invitation accepted. Shared collections are refreshing now." => german ? "Einladung angenommen. Die geteilten Sammlungen werden aktualisiert." : "Invito accettato. Aggiornamento delle raccolte condivise in corso.",
            "Unknown sender" => german ? "Unbekannter Absender" : "Mittente sconosciuto",
            "The sender’s identity could not be verified." => german ? "Die Identität des Absenders konnte nicht bestätigt werden." : "Impossibile verificare l’identità del mittente.",
            "This invitation cannot be opened." => german ? "Diese Einladung kann nicht geöffnet werden." : "Impossibile aprire questo invito.",
            "This invitation cannot be uniquely identified. No action is available." => german ? "Diese Einladung ist nicht eindeutig zuzuordnen. Es ist keine Aktion möglich." : "Impossibile identificare questo invito in modo univoco. Nessuna azione disponibile.",
            "Decline invitation?" => german ? "Einladung ablehnen?" : "Rifiutare l’invito?",
            "Sender key unavailable" => german ? "Schlüssel des Absenders nicht verfügbar" : "Chiave del mittente non disponibile",
            "Accept" => german ? "Annehmen" : "Accetta",
            "Invitation declined." => german ? "Einladung abgelehnt." : "Invito rifiutato.",
            "Sync to check for invitations." => german ? "Synchronisiere, um nach Einladungen zu suchen." : "Sincronizza per controllare gli inviti.",
            "Couldn’t load invitations. Refresh to try again." => german ? "Einladungen konnten nicht geladen werden. Aktualisiere die Liste, um es erneut zu versuchen." : "Impossibile caricare gli inviti. Aggiorna per riprovare.",
            "The invitation changed or is no longer available." => german ? "Die Einladung hat sich geändert oder ist nicht mehr verfügbar." : "L’invito è cambiato o non è più disponibile.",
            "The invitation was not declined. Refresh and try again." => german ? "Die Einladung wurde nicht abgelehnt. Aktualisiere die Liste und versuche es erneut." : "L’invito non è stato rifiutato. Aggiorna e riprova.",
            "Acceptance unconfirmed. Sync and check your shared collections before trying again." => german ? "Annahme nicht bestätigt. Synchronisiere und prüfe deine geteilten Sammlungen, bevor du es erneut versuchst." : "Accettazione non confermata. Sincronizza e controlla le raccolte condivise prima di riprovare.",
            "Decline unconfirmed. Refresh to check the invitation before trying again." => german ? "Ablehnung nicht bestätigt. Aktualisiere und prüfe die Einladung, bevor du es erneut versuchst." : "Rifiuto non confermato. Aggiorna e controlla l’invito prima di riprovare.",
            "Couldn’t confirm your response. Refresh and check before trying again." => german ? "Deine Antwort konnte nicht bestätigt werden. Aktualisiere und prüfe die Liste, bevor du es erneut versuchst." : "Impossibile confermare la risposta. Aggiorna e verifica prima di riprovare.",
            "Cancel invite for {0}" => german ? "Einladung für {0} zurückziehen" : "Annulla l’invito per {0}",
            "Cancelled the invite for {0} to {1}." => german ? "Einladung für {0} zu {1} zurückgezogen." : "Invito per {0} a {1} annullato.",
            "Remove {0} from {1}? Removing someone does not revoke a key they already received." => german ? "{0} aus {1} entfernen? Einen bereits erhaltenen Schlüssel behält die Person." : "Rimuovere {0} da {1}? La rimozione non revoca una chiave già ricevuta.",
            "Removed {0} from {1}." => german ? "{0} aus {1} entfernt." : "{0} rimosso da {1}.",
            "Make {0} an admin of {1}? Admins can invite and remove people, including you." => german ? "{0} zum Admin von {1} machen? Admins können Personen einladen und entfernen, auch dich." : "Rendere {0} amministratore di {1}? Gli amministratori possono invitare e rimuovere persone, incluso te.",
            "Leave shared {0}? This removes it from this account." => german ? "{0} verlassen? Die geteilte Sammlung wird aus diesem Konto entfernt." : "Abbandonare {0}? La raccolta condivisa verrà rimossa da questo account.",
            "Left {0}." => german ? "{0} verlassen." : "Hai abbandonato {0}.",
            "Access for {0}" => german ? "Zugriff für {0}" : "Accesso per {0}",
            "Remove {0}" => german ? "{0} entfernen" : "Rimuovi {0}",
            "Leave" => german ? "Verlassen" : "Abbandona",
            "People with access" => german ? "Personen mit Zugriff" : "Persone con accesso",
            "You" => german ? "Du" : "Tu",
            "Shared with you · {0}. Only its admins can change who has access." => german ? "Mit dir geteilt · {0}. Nur Admins können den Zugriff ändern." : "Condiviso con te · {0}. Solo gli amministratori possono cambiare chi ha accesso.",
            "Close" => german ? "Schließen" : "Chiudi",
            "Remove" => german ? "Entfernen" : "Rimuovi",
            "{0} is now an admin of {1}." => german ? "{0} ist jetzt Admin von {1}." : "{0} ora è amministratore di {1}.",
            "{0} can now edit {1}." => german ? "{0} kann {1} jetzt bearbeiten." : "{0} ora può modificare {1}.",
            "{0} can now only view {1}." => german ? "{0} kann {1} jetzt nur noch lesen." : "{0} ora può solo leggere {1}.",
            "Make admin" => german ? "Zum Admin machen" : "Rendi amministratore",
            "Sync before changing who has access." => german ? "Synchronisiere, bevor du den Zugriff änderst." : "Sincronizza prima di cambiare l’accesso.",
            "Updating access…" => german ? "Zugriff wird aktualisiert…" : "Aggiornamento dell’accesso…",
            "Sharing updated." => german ? "Freigabe aktualisiert." : "Condivisione aggiornata.",
            "Sharing changed. Refresh and review access again." => german ? "Die Freigabe hat sich geändert. Aktualisiere die Liste und prüfe den Zugriff erneut." : "La condivisione è cambiata. Aggiorna e verifica di nuovo l’accesso.",
            "Couldn’t verify access. No change was sent." => german ? "Der Zugriff konnte nicht geprüft werden. Es wurde keine Änderung gesendet." : "Impossibile verificare l’accesso. Nessuna modifica inviata.",
            "Change unconfirmed. Sync and check access before trying again." => german ? "Änderung nicht bestätigt. Synchronisiere und prüfe den Zugriff, bevor du es erneut versuchst." : "Modifica non confermata. Sincronizza e controlla l’accesso prima di riprovare.",
            "Sharing could not be changed. Refresh and check access." => german ? "Die Freigabe konnte nicht geändert werden. Aktualisiere die Liste und prüfe den Zugriff." : "Impossibile modificare la condivisione. Aggiorna e verifica l’accesso.",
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

    private bool Store(string name, object value)
    {
        try
        {
            using var entry = Registry.CurrentUser.CreateSubKey(key);
            entry.SetValue(name, value);
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or SecurityException)
        {
            return false;
        }
    }
}
