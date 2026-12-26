// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

// A page with collections and items. MainPage has everything around them.
public abstract partial class Section : UserControl
{
    // Versions of lines that a click has changed and the list still shows. True once that is saved.
    private readonly Dictionary<(string Id, string Revision), bool> changing = [];
    private bool isStarted;
    private DateOnly loadedOn;

    internal Section(CoreClient core, MainPage page) => (Core, Page) = (core, page);

    private protected CoreClient Core { get; }
    private protected MainPage Page { get; }

    // What the sidebar lists.
    internal Collection[] Collections { get; private set; } = [];

    private protected abstract Button? New { get; }
    private protected abstract CoreChange CollectionsChange { get; }
    private protected abstract CoreChange ItemsChange { get; }

    private protected abstract Task<ItemList[]> ReadCollections();
    private protected abstract Task LoadItems();
    internal abstract void ShowItems();

    // How many are in a list. Null if the sidebar does not say it.
    internal virtual int? CountOf(string collection) => null;

    // Shows this one in the editor, unless another one is open.
    internal abstract Task Open(string id);

    // An editor with what was typed, on top of what is there now.
    internal abstract Task<EditorForm?> FormFor(WaitingChange change);

    // Nothing is read before the user looks at it.
    internal void Start()
    {
        if (isStarted) return;
        isStarted = true;
        Page.Try(LoadCollections);
        Load();
    }

    internal void OnCoreChanged(CoreChange change)
    {
        if (!isStarted) return;
        if (change == CollectionsChange) Page.Try(LoadCollections);
        // The day also changes while the app is open.
        if (change == ItemsChange || (change == CoreChange.Sync && loadedOn != Dates.Today)) Load();
    }

    // All times on screen are in the zone of the device.
    internal void OnTimeChanged()
    {
        if (isStarted) Load();
    }

    internal async Task LoadCollections()
    {
        var read = await ReadCollections();
        var hidden = Collections.Where(c => !c.IsShown).Select(c => c.Id).ToHashSet();
        // If nothing can be changed at all, that is about the account, and a note says it.
        var canWrite = read.Any(c => c.CanWrite);
        Collections = [.. read.Select(c => new Collection(c, !hidden.Contains(c.Id), canWrite && !c.CanWrite))];
        if (New is { } button) button.IsEnabled = canWrite;
        Page.ShowCollections(this);
        ShowItems();
    }

    // One change to a line as the list shows it. A second one before the list was read again would
    // conflict with the first, so it is dropped. True if it was saved.
    private protected async Task<bool> SaveOnce(string id, string revision, string title, Func<Task<SaveResult>> call)
    {
        if (!changing.TryAdd((id, revision), false)) return false;
        var isSaved = await Page.Save(title, call);
        if (isSaved) changing[(id, revision)] = true;
        else changing.Remove((id, revision));
        return isSaved;
    }

    private protected bool IsChanging(string id, string revision) => changing.ContainsKey((id, revision));

    // For a list that is about to be read. If it still shows one of these, the change was taken back,
    // and the line can be changed once more.
    private protected (string, string)[] SavedChanges() =>
        [.. changing.Where(change => change.Value).Select(change => change.Key)];

    private protected void OnRead((string, string)[] savedBefore)
    {
        foreach (var version in savedBefore) changing.Remove(version);
    }

    // A kept draft for a collection that became read-only can be saved in another one as something new.
    private protected bool MustMove(string collection, bool canWrite) => !canWrite
        && Collections.Any(c => c.CanWrite) && Collections.FirstOrDefault(c => c.Id == collection)?.CanWrite != true;

    // Back to where the user was, or to a place that is always there.
    internal virtual void OnEditorClosed() => New?.Focus(FocusState.Programmatic);

    private void Load()
    {
        loadedOn = Dates.Today;
        Page.Try(LoadItems);
    }

    // Where something new goes. Null if nothing can be changed.
    private protected string? DefaultCollection => (Collections.FirstOrDefault(c => c.CanWrite && c.IsShown)
        ?? Collections.FirstOrDefault(c => c.CanWrite))?.Id;

    private protected static Visibility VisibleIf(bool visible) =>
        visible ? Visibility.Visible : Visibility.Collapsed;
}

// One line of a list. The text of `ToString` is its name for a screen reader.
internal interface ILine
{
    string Id { get; }
}

internal static class Lines
{
    // Shows `now` in place of `shown`. Lines that did not change stay as they are, so the list keeps
    // its place on screen.
    public static void Update<T>(ObservableCollection<T> shown, IReadOnlyList<T> now) where T : ILine
    {
        var ids = now.Select(line => line.Id).ToHashSet();
        for (var i = shown.Count - 1; i >= 0; i--)
        {
            if (!ids.Contains(shown[i].Id)) shown.RemoveAt(i);
        }
        for (var i = 0; i < now.Count; i++)
        {
            var old = i;
            while (old < shown.Count && shown[old].Id != now[i].Id) old++;
            if (old == i)
            {
                if (old == shown.Count) shown.Add(now[i]);
                else if (!shown[i].Equals(now[i])) shown[i] = now[i];
                continue;
            }
            if (old < shown.Count) shown.RemoveAt(old);
            shown.Insert(i, now[i]);
        }
    }

    // Runs `update`. A keyboard user stays on the same line, or on the one that takes its place.
    public static void KeepFocus(ListView list, Action update)
    {
        var line = Focused(list);
        var index = line is null ? -1 : list.Items.IndexOf(line);
        update();
        if (line is null) return;
        list.UpdateLayout();
        if (Focused(list) is null && !Focus(list, line.Id) && list.Items.Count > 0)
        {
            Focus(list, list.Items[Math.Min(index, list.Items.Count - 1)] as ILine);
        }
    }

    // False if there is no such line any more.
    public static bool Focus(ListView list, string? id) =>
        Focus(list, list.Items.OfType<ILine>().FirstOrDefault(line => line.Id == id));

    private static bool Focus(ListView list, ILine? line)
    {
        if (line is null) return false;
        list.ScrollIntoView(line);
        list.UpdateLayout();
        return (list.ContainerFromItem(line) as ListViewItem)?.Focus(FocusState.Programmatic) == true;
    }

    // The line that has the focus, itself or something in it.
    private static ILine? Focused(ListView list)
    {
        if (list.XamlRoot is null) return null;
        var element = FocusManager.GetFocusedElement(list.XamlRoot) as DependencyObject;
        while (element is not null and not ListViewItem) element = VisualTreeHelper.GetParent(element);
        return element is ListViewItem container ? list.ItemFromContainer(container) as ILine : null;
    }
}
