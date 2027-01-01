// SPDX-License-Identifier: AGPL-3.0-only
// Checks the boundary between C# and the Rust core with the core's made-up account: text, typed
// errors, callbacks and object lifetimes. What the core itself does is tested in native/core.
// Also the pieces of the app that are not screen.
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using SilentSuite.Core;
using ExportWriter = SilentSuite.ExportWriter;
using FreeChoice = SilentSuite.FreeChoice;
using NoteDocument = SilentSuite.NoteDocument;

var today = new CivilDate(2026, 12, 24);
var failed = 0;

await Check("contact initials follow given and family names", async () =>
{
    using var core = CoreClient.Fake(today);
    var grace = (await core.Contacts("Grace")).Single();
    var avatar = SilentsuiteCoreMethods.ContactAvatarStyle(grace.Name, grace.Given, grace.Family);
    Equal("GH", avatar.Initials);
    Equal("#B45309", avatar.Background);
});

await Check("preferences affect calendar dates and task groups and can be sent", async () =>
{
    using var core = CoreClient.Fake(today);
    try
    {
        var settings = await core.Settings();
        Equal("15", settings.DefaultReminder);
        Equal(true, settings.Loaded);
        await core.ChangeSetting("firstDayOfWeek", "sunday");
        await core.ChangeSetting("timeFormat", "24h");
        await core.ChangeSetting("tasksCancelledExpanded", "true");
        SilentSuite.Dates.Settings = await core.ChangeSetting("dateFormat", "DD.MM.YYYY");
        Equal(true, SilentSuite.Dates.Settings.TasksCancelledExpanded);
        Equal(true, SilentSuite.Dates.Settings.Unsent);
        Equal(new DateOnly(2026, 12, 20), SilentSuite.Dates.StartOfWeek(new DateOnly(2026, 12, 24)));
        Equal("24.12.2026", SilentSuite.Dates.Date(new DateOnly(2026, 12, 24), "d"));
        Equal("13:05", SilentSuite.Dates.Time(new DateTime(2026, 12, 24, 13, 5, 0)));
        Equal(ListStatus.Done, await core.SendSettings());
        Equal(false, (await core.Settings()).Unsent);
    }
    finally { SilentSuite.Dates.Settings = null; }
});

await Check("task clocks accept explicit afternoon times and reject ambiguous input", () =>
{
    foreach (var text in new[] { "4 PM", "4:00 p.m.", "16:00" })
    {
        Equal(true, SilentSuite.Dates.TryTaskTime(text, false, out var time));
        Equal(new TimeOnly(16, 0), time);
    }
    Equal(false, SilentSuite.Dates.TryTaskTime("4:30", false, out _));
    Equal(true, SilentSuite.Dates.TryTaskTime("4:30", true, out _));
    Equal(false, SilentSuite.Dates.TryTaskTime("25:10", true, out _));
    return Task.CompletedTask;
});

await Check("native note layout preserves structure and never exposes image targets", () =>
{
    var document = NoteDocument.Read("""
        ## Plan

        A **bold _word_** and ~~old~~ `code`
        soft\
        hard

        3. First
        4. Second

        - [x] Done
        - [ ] Still open

        > [site][ref] [local](/file) ![bird](https://images.invalid/private)

        <div>**literal**</div>

        [ref]: https://example.org/a
        """);
    var blocks = document.Pages.Single();
    var pieces = blocks.SelectMany(b => b.Pieces).ToArray();
    Equal(2, blocks[0].Heading);
    True(pieces.Any(p => p.Text == "word" && p.Style.Bold && p.Style.Italic), "nested styles");
    True(pieces.Any(p => p.Text == "old" && p.Style.Strike), "strike");
    True(pieces.Any(p => p.Text == "code" && p.Style.Mono), "inline code");
    True(string.Concat(pieces.Select(p => p.Text)).Contains("code soft\nhard"), "soft and hard breaks");
    True(blocks.Any(b => b.Marker == "3.") && blocks.Any(b => b.Marker == "4."), "list start");
    True(blocks.Any(b => b.Check == true) && blocks.Any(b => b.Check == false), "read-only tasks");
    Equal("https://example.org/a", pieces.Single(p => p.Style.Target is not null).Style.Target);
    True(blocks.Any(b => b.Quote && b.Pieces.Any(p => p.Text == "Image not shown: bird")), "image placeholder");
    True(!pieces.Any(p => p.Text.Contains("images.invalid")), "hidden image address");
    True(pieces.Any(p => p.Text.Contains("<div>**literal**</div>")), "HTML stays literal");
    return Task.CompletedTask;
});

await Check("note table pages preserve 10000 padded cells and fall back above the limit", () =>
{
    var header = string.Concat(Enumerable.Repeat("|head", 100)) + "\n";
    var columns = string.Concat(Enumerable.Repeat("|---:", 100)) + "\n";
    var source = header + columns + string.Concat(Enumerable.Repeat("|body|\n", 99));
    var document = NoteDocument.Read(source);
    True(!document.Plain && document.Pages.Count > 1, "bounded display");
    var seen = new HashSet<(int, int)>();
    foreach (var block in document.Pages.SelectMany(p => p))
    {
        var table = block.Table!;
        Equal(NoteAlignment.Right, table.Alignment[0]);
        True((table.Rows + 1) * table.Columns <= 240, "bounded grid");
        for (int c = table.FirstColumn; c < table.FirstColumn + table.Columns; c++)
        {
            seen.Add((0, c));
            for (int r = table.FirstRow; r < table.FirstRow + table.Rows; r++)
                True(seen.Add((r, c)), "one location for each body cell");
        }
    }
    Equal(10000, seen.Count);
    var numbered = NoteDocument.Read("3. |Day|Place|\n   |---|---|\n   |Sat|Castle|").Pages.Single().Single();
    Equal("3.", numbered.Marker);
    True(numbered.Table is { } grid && grid.Cells[0].Marker is null, "list marker belongs to the table");
    var above = source + "|extra|\n";
    var fallback = NoteDocument.Read(above);
    True(fallback.Plain, "above cell budget");
    Equal(above, string.Concat(fallback.Pages.SelectMany(p => p).SelectMany(b => b.Pieces).Select(p => p.Text)));
    var large = new string('a', 1024 * 1024);
    var watch = Stopwatch.StartNew();
    var plain = NoteDocument.Read(large);
    Console.WriteLine($"1 MiB note layout plan took {watch.ElapsedMilliseconds} ms");
    True(plain.Plain && plain.Pages.Count > 1, "long paragraph uses bounded pages");
    Equal(large.Length, plain.Pages.Sum(p => p.Sum(b => b.Pieces.Sum(t => t.Text.Length))));
    var nested = NoteDocument.Read(string.Concat(Enumerable.Repeat("> ", 100)) + "inside");
    True(!nested.Plain && nested.Pages.Single().Single().Quote, "100 levels without recursive controls");
    return Task.CompletedTask;
});

await Check("text and lists arrive intact", async () =>
{
    using var core = CoreClient.Fake(today);
    var calendars = await core.Calendars();
    Equal("Personal,Work,Familie,Team holidays", string.Join(',', calendars.Select(c => c.Name)));
    Equal(false, calendars.Single(c => c.Id == "holidays").CanWrite);
    var days = await core.Days(new CivilDate(2026, 11, 30), 42, "Europe/Berlin");
    Equal(42, days.Length);
    var titles = days.SelectMany(d => d.Occurrences).Select(o => o.Title).ToHashSet();
    foreach (var title in new[] { "Zahnarzt Müller", "日本語レッスン", "🎂 Zoë" })
    {
        True(titles.Contains(title), title);
    }
});

await Check("search returns an editable occurrence in the display zone", async () =>
{
    using var core = CoreClient.Fake(today);
    var result = (await core.SearchEvents("Room 2", today, "Europe/Berlin")).Single();
    Equal("Planning", result.Title);
    var start = ((EventSpan.Timed)result.Span).Start;
    Equal(new CivilDate(2027, 1, 5), start.Date);
    var details = await core.EventDetails(result.Id);
    Equal(result.Revision, details.Revision);
    Equal(start, ((EventSpan.Timed)details.Draft.Span).Start);
});

await Check("text goes both ways", async () =>
{
    using var core = CoreClient.Fake(today);
    foreach (var title in new[]
    {
        "Grüße 日本語 👩‍👩‍👧 é", "עברית العربية", "a\0b", "line\r\nline", new string('ü', 1_000_000),
    })
    {
        Equal(title, await SaveAndRead(core, title));
    }
    // Half of a surrogate pair is not valid Unicode, so it cannot arrive as it was.
    Equal("a�b", await SaveAndRead(core, "a\uD83Db"));
});

await Check("errors keep their type and fields", async () =>
{
    Throws<CoreException.InvalidInput>(() => CoreClient.Fake(new CivilDate(2026, 13, 1)));
    using var core = CoreClient.Fake(today);
    var error = await ThrowsAsync<CoreException.InvalidInput>(core.Days(today, 0, "Europe/Berlin"));
    True(error.detail.Length > 0, "the detail text");
    await ThrowsAsync<CoreException.NotFound>(core.EventDetails("missing"));
    await core.SignOut(discardWaitingChanges: true);
    await ThrowsAsync<CoreException.NotSignedIn>(core.Calendars());
    // The core still works after an error.
    Equal(SignInStep.TwoFactorNeeded,
        await core.SignIn(new ServerChoice.Hosted(), "two-factor", "synthetic", remember: false));
    await ThrowsAsync<CoreException.WrongTwoFactorCode>(
        core.ConfirmTwoFactor(TwoFactorMethod.AuthenticatorCode, "000000"));
    await core.ConfirmTwoFactor(TwoFactorMethod.AuthenticatorCode, "123456");
    True((await core.Calendars()).Length > 0, "calendars after signing in");
});

await Check("trial countdown belongs only to the current hosted session", async () =>
{
    using var core = CoreClient.Fake(today);
    var own = await core.SessionState();
    True(await core.TrialCountdown(own) is null, "own server");
    await core.SignOut(discardWaitingChanges: false);
    await core.SignIn(new ServerChoice.Hosted(), "trial", "synthetic", remember: false);
    var trial = await core.SessionState();
    True(await core.TrialCountdown(trial) is { DaysLeft: 3, RefreshAfterMs: > 0 }, "demo countdown");
    True(await core.TrialCountdown(own) is null, "old session");
    await core.SignOut(discardWaitingChanges: false);
    await core.SignIn(new ServerChoice.Hosted(), "another", "synthetic", remember: false);
    True(await core.TrialCountdown(trial) is null, "stale trial");
    True(await core.TrialCountdown(await core.SessionState()) is null, "no trial for the next account");
});

await Check("each save result arrives", async () =>
{
    using var core = CoreClient.Fake(today);
    True(await core.CreateEvent(Draft("plain"), null) is SaveResult.Saved, "saved");
    True(await core.CreateEvent(Draft("conflict"), null) is SaveResult.Conflict, "conflict");
    True(await core.CreateEvent(Draft("refused"), null) is SaveResult.Refused { Detail.Length: > 0 }, "refused");
    var result = await core.CreateEvent(Draft("unconfirmed"), null);
    True(result is SaveResult.Waiting, "waiting");
    var kept = (await core.WaitingChanges()).Single();
    Equal(((SaveResult.Waiting)result).ChangeId, kept.ChangeId);
    True(kept is { State: WaitingState.Waiting, Stored: true, Title: "unconfirmed" }, "the entry");
    True(kept.Content is WaitingContent.ForEvent
        { OccurrenceId: null, Revision: null, Draft.Title: "unconfirmed", ScheduleReplaced: false }, "the draft");
    True(await core.RetryChange(kept.ChangeId) is SaveResult.Saved, "retried");
});

await Check("moving a demo task keeps its identity and changes only the requested fields", async () =>
{
    using var core = CoreClient.Fake(today);
    var found = (await core.Tasks("Tax return", today, "Europe/Berlin")).Single();
    var before = await core.TaskDetails(found.Id);
    True(!before.HasRelations, "unlinked task");
    foreach (var list in new[] { "work-tasks", found.ListId })
    {
        var draft = before.Draft with { ListId = list };
        if (list == found.ListId) draft = draft with { Title = "Work receipts" };
        var result = await core.MoveTask(found.Id, before.Revision, draft);
        True(result is MoveResult.Saved saved && saved.ItemId == found.Id, "same demo task");
        var after = await core.TaskDetails(found.Id);
        Equal(draft, after.Draft with { Labels = draft.Labels });
        True(after.Draft.Labels.SequenceEqual(draft.Labels), "same labels");
        before = after;
    }
});

await Check("a task is found by its notes and kept with its version", async () =>
{
    using var core = CoreClient.Fake(today);
    var found = (await core.Tasks("BLUE folder", today, "Europe/Berlin")).Single();
    Equal("Tax return", found.Title);
    var opened = await core.TaskDetails(found.Id);
    var result = await core.UpdateTask(found.Id, opened.Revision, opened.Draft with { Title = "unconfirmed" }, null);
    True(result is SaveResult.Waiting, "waiting");
    var kept = (await core.WaitingChanges()).Single().Content as WaitingContent.ForTask;
    Equal(found.Id, kept?.TaskId);
    Equal((await core.TaskDetails(found.Id)).Revision, kept?.Revision);
    Equal("unconfirmed", kept?.Draft?.Title);
});

await Check("a callback runs on another thread and can call the core", async () =>
{
    using var core = CoreClient.Fake(today);
    var caller = Environment.CurrentManagedThreadId;
    var heard = Signal<(int Thread, int Calendars)>();
    core.SetListener(new Listener(change =>
    {
        if (change != CoreChange.Events) return;
        // Waiting here is on purpose: the core must be able to answer during a callback.
        heard.TrySetResult((Environment.CurrentManagedThreadId, core.Calendars().Result.Length));
    }));
    await core.CreateEvent(Draft("heard"), null);
    var (thread, calendars) = await heard.Task.WaitAsync(TimeSpan.FromSeconds(10));
    True(thread != caller, "another thread");
    Equal(4, calendars);

    var phases = new List<SyncPhase>();
    var idle = Signal<bool>();
    core.SetListener(new Listener(change =>
    {
        if (change != CoreChange.Sync) return;
        phases.Add(core.SyncStatus().Result.Phase);
        if (phases[^1] == SyncPhase.Idle) idle.TrySetResult(true);
    }));
    await core.SyncNow();
    await idle.Task.WaitAsync(TimeSpan.FromSeconds(10));
    core.ClearListener();
});

await Check("a listener that throws does not end the callbacks", async () =>
{
    using var core = CoreClient.Fake(today);
    var threw = Signal<bool>();
    core.SetListener(new Listener(_ =>
    {
        threw.TrySetResult(true);
        throw new InvalidOperationException("synthetic");
    }));
    await core.CreateEvent(Draft("throws"), null);
    await threw.Task.WaitAsync(TimeSpan.FromSeconds(10));
    var heard = Signal<bool>();
    core.SetListener(new Listener(_ => heard.TrySetResult(true)));
    await core.CreateEvent(Draft("heard"), null);
    await heard.Task.WaitAsync(TimeSpan.FromSeconds(10));
});

await Check("many calls at once", async () =>
{
    using var core = CoreClient.Fake(today);
    var answers = await Task.WhenAll(Enumerable.Range(0, 500)
        .Select(i => Task.Run(() => core.Days(today, 1 + i % 42, "Asia/Tokyo"))));
    for (var i = 0; i < answers.Length; i++) Equal(1 + i % 42, answers[i].Length);
});

await Check("closed objects are refused and freed", async () =>
{
    var core = CoreClient.Fake(today);
    var listener = Listen(core);
    core.Dispose();
    core.Dispose();
    await ThrowsAsync<ObjectDisposedException>(Task.Run(core.Calendars));
    await Eventually("the listener is freed with the core", () =>
    {
        Collect();
        return !listener.IsAlive;
    });

    using var process = Process.GetCurrentProcess();
    var before = process.Threads.Count;
    for (var i = 0; i < 300; i++)
    {
        using var closed = CoreClient.Fake(today);
        await closed.Calendars();
        Forget(today);
    }
    // Each core has two threads. The ones that were not closed end with garbage collection.
    await Eventually("the threads of 600 cores end", () =>
    {
        Collect();
        process.Refresh();
        return process.Threads.Count < before + 40;
    });
});

await Check("a timed event ending at midnight stays on its last occupied day", () =>
{
    var midnight = new DateTime(2027, 1, 1);
    var start = midnight.AddHours(-2);
    var restore = false;
    DateTime Toggle(DateTime from, DateTime end, bool allDay) =>
        SilentSuite.Dates.ToggleAllDayEnd(from, end, allDay, ref restore);

    var lastDay = Toggle(start, midnight, true);
    Equal(new DateTime(2026, 12, 31), lastDay);
    Equal(midnight, Toggle(start, lastDay, false));
    Equal(midnight, Toggle(midnight, midnight, true));
    Equal(midnight, Toggle(midnight, midnight, false));
    Equal(midnight.AddSeconds(1), Toggle(start, midnight.AddSeconds(1), true));
    Equal(midnight.AddSeconds(1), Toggle(start, midnight.AddSeconds(1), false));

    // A point at midnight gains a second day while All day is checked.
    Equal(midnight, Toggle(midnight, midnight, true));
    var extended = Toggle(midnight, midnight.AddDays(1), false);
    Equal(midnight.AddDays(2), extended);
    Equal(midnight.AddDays(1), Toggle(midnight, extended, true));
    Equal(extended, Toggle(midnight, midnight.AddDays(1), false));

    // A date change keeps the seconds that the picker does not show.
    var imported = start.AddSeconds(30);
    var picked = SilentSuite.Dates.PickedTime(DateOnly.FromDateTime(start.AddDays(1)),
        start.TimeOfDay, imported.Second);
    var moved = SilentSuite.Dates.ToDateTime(picked);
    Equal(imported.AddDays(1), moved);
    var inclusive = Toggle(imported, midnight, true);
    var movedEnd = inclusive + SilentSuite.Dates.StartDelta(imported, moved, true);
    Equal(moved.Date, movedEnd);
    Equal(midnight.AddDays(1), Toggle(moved, movedEnd, false));
    Equal(TimeSpan.FromDays(1), SilentSuite.Dates.StartDelta(imported, moved, false));

    // The user can change the inclusive end date while All day is checked.
    Equal(lastDay, Toggle(start, midnight, true));
    Equal(DateTime.MaxValue.Date, Toggle(start, DateTime.MaxValue.Date, false));
    return Task.CompletedTask;
});

await Check("month density follows the pane, week count and Windows text size", () =>
{
    foreach (var (height, weeks, scale, limit, compact) in new[]
    {
        (0, 6, 1.0, 4, false),
        (582, 4, 1.0, 4, true),
        (582, 5, 1.0, 4, true),
        (582, 6, 1.0, 3, true),
        (502, 6, 1.0, 2, true),
        (702, 6, 1.0, 4, true),
        (864, 5, 1.0, 4, true),
        (865, 5, 1.0, 4, false),
        (300, 6, 1.5, 1, true),
        (702, 6, 2.0, 1, true),
        (900, 6, 2.0, 2, true),
    })
    {
        var layout = SilentSuite.MonthLayout.Fit(height, weeks, scale);
        Equal(limit, layout.Limit);
        Equal(compact, layout.Compact);
    }
    for (var weeks = 4; weeks <= 6; weeks++)
    {
        foreach (var scale in new[] { 1, 1.25, 1.5, 2 })
        {
            for (var height = 250; height <= 1400; height++)
            {
                var layout = SilentSuite.MonthLayout.Fit(height, weeks, scale);
                var row = Math.Max(layout.Minimum, (double)height / weeks);
                var bottom = layout.Top(true) + (layout.Limit - 1) * layout.Pitch + layout.ChipHeight;
                True(bottom + 2 <= row, "first week contains the final chip and both borders");
                if (layout.Minimum > (double)height / weeks) Equal(1, layout.Limit);
            }
        }
    }
    return Task.CompletedTask;
});

await Check("calendar rows, midnight boundaries and half-hour selections", async () =>
{
    using var core = CoreClient.Fake(today);
    var days = await core.Days(new CivilDate(2026, 12, 14), 14, "Europe/Berlin");
    var bars = SilentSuite.DayLayout.Bars(days[..7].Select(day => day.Occurrences).ToArray()).ToArray();
    var trip = bars.Single(bar => bar.Item.Title == "Lisbon");
    Equal((4, 3, 0), (trip.Column, trip.Width, trip.Row));
    Equal(false, trip.Item.CanMove);
    True(trip.Item.OwnZone is null, "all-day dates have no time zone");
    var stand = bars.First(bar => bar.Item.Title == "Stand-up");
    Equal(true, stand.Item.CanMove);
    Equal("Europe/Berlin", stand.Item.OwnZone);
    var rest = SilentSuite.DayLayout.Bars(days[7..].Select(day => day.Occurrences).ToArray());
    Equal(2, rest.Single(bar => bar.Item.Title == "Lisbon").Width);
    var train = bars.Single(bar => bar.Item.Title == "Late train");
    Equal((4, 2, 1), (train.Column, train.Width, train.Row));
    Equal(false, train.Item.CanMove);
    var span = (EventSpan.Timed)train.Item.Span;
    Equal((1360, 1440), SilentSuite.DayLayout.MinutesOn(span, days[4].Date));
    Equal((0, 70), SilentSuite.DayLayout.MinutesOn(span, days[5].Date));
    var longBlock = new EventSpan.Timed(new CivilDateTime(today, 7, 0, 0),
        new CivilDateTime(today, 23, 0, 1), "Europe/Berlin");
    Equal((420, 1381), SilentSuite.DayLayout.MinutesOn(longBlock, today));
    Equal(555, SilentSuite.DayLayout.MovedStart(555, 0));
    Equal(585, SilentSuite.DayLayout.MovedStart(555, 16));
    Equal(525, SilentSuite.DayLayout.MovedStart(555, -16));
    Equal(540, SilentSuite.DayLayout.Snap(554));
    Equal(570, SilentSuite.DayLayout.Snap(555));
    Equal(600, SilentSuite.DayLayout.Snap(585));
});

await Check("moving a task date preserves the clock, seconds and zone", () =>
{
    var tomorrow = new CivilDate(2026, 12, 25);
    foreach (var zone in new string?[] { null, "Europe/Berlin" })
    {
        var original = new TaskDate.Timed(new CivilDateTime(today, 16, 5, 37), zone);
        var moved = (TaskDate.Timed)SilentSuite.Dates.TaskOnDay(original, tomorrow);
        Equal(new CivilDateTime(tomorrow, 16, 5, 37), moved.At);
        Equal(zone, moved.Zone);
        Equal<TaskDate>(original, SilentSuite.Dates.TaskOnDay(moved, today));
    }
    Equal<TaskDate>(new TaskDate.Day(tomorrow), SilentSuite.Dates.TaskOnDay(null, tomorrow));
    return Task.CompletedTask;
});

await Check("overlapping events share the width of the day", () =>
{
    // Two that overlap, a third that fits below the first, one alone, then two that only touch.
    var places = SilentSuite.DayLayout.Arrange(
        [(540, 600), (570, 720), (600, 660), (780, 840), (900, 930), (930, 960)]);
    Equal("0/2 1/2 0/2 0/1 0/1 0/1", string.Join(' ', places.Select(p => $"{p.Lane}/{p.Lanes}")));
    Equal(0, SilentSuite.DayLayout.Arrange([]).Length);
    return Task.CompletedTask;
});

await Check("a number typed in the digits of the region counts", () =>
{
    var invariant = CultureInfo.InvariantCulture;
    foreach (var typed in new[] { "12", " 12 ", "١٢", "۱۲" }) Equal<double?>(12, SilentSuite.Numbers.Parse(typed, invariant));
    foreach (var typed in new[] { "", "two", "1-2" }) Equal<double?>(null, SilentSuite.Numbers.Parse(typed, invariant));
    return Task.CompletedTask;
});

await Check("a real client starts signed out if its store fails", async () =>
{
    var folder = Directory.CreateTempSubdirectory("client-").FullName;
    var store = new FailingStore();
    using (var client = CoreClient.Open(folder, store))
    {
        var state = await client.SessionState();
        for (var wait = 0; state is SessionState.Opening && wait < 100; wait++)
        {
            await Task.Delay(100);
            state = await client.SessionState();
        }
        True(state is SessionState.SignedOut, "signed out");
        Equal(1, store.Loads);
    }
    Directory.Delete(folder, recursive: true);
});

await Check("the session file keeps a session that only Windows can read", () =>
{
    var folder = Directory.CreateTempSubdirectory("session-").FullName;
    try
    {
        var store = new SilentSuite.SessionFile(folder);
        Equal(true, store.Load() is null);
        store.Delete(); // Nothing to delete is no error.
        var secret = "synthetic session"u8.ToArray();
        store.Save([.. secret, 1]);
        store.Save(secret);
        True(secret.SequenceEqual(new SilentSuite.SessionFile(folder).Load() ?? []), "the last one saved");
        var file = Directory.GetFiles(folder).Single();
        var stored = File.ReadAllBytes(file);
        True(stored.AsSpan().IndexOf("synthetic"u8) < 0, "not readable in the file");

        stored[stored.Length / 2] ^= 1;
        File.WriteAllBytes(file, stored);
        try
        {
            store.Load();
            throw new InvalidOperationException("a damaged file was accepted");
        }
        catch (System.ComponentModel.Win32Exception)
        {
        }
        True(store.IsUnreadable, "known as unreadable");

        // A folder in the place of the new file, so that nothing can be written.
        var blocked = Directory.CreateDirectory(Path.Combine(folder, "session.new"));
        try
        {
            store.Save(secret);
            throw new InvalidOperationException("a blocked file was written");
        }
        catch (UnauthorizedAccessException)
        {
        }
        True(store.IsNotStored && !store.IsUnreadable, "known as not stored");
        blocked.Delete();
        store.Save(secret);
        True(!store.IsNotStored, "stored again");

        // No folder, and one that cannot be made because a file has its name.
        foreach (var nowhere in new[] { Path.Combine(folder, "missing"), Path.Combine(folder, "session") })
        {
            var none = new SilentSuite.SessionFile(nowhere);
            True(none.Load() is null && !none.IsUnreadable, "nothing stored without a folder");
            none.Delete();
        }
        store.Delete();
        Equal(0, Directory.GetFiles(folder).Length);
    }
    finally
    {
        Directory.Delete(folder, recursive: true);
    }
    return Task.CompletedTask;
});

await Check("label suggestions span tasks and contacts and exclude the current chips", async () =>
{
    using var core = CoreClient.Fake(today);
    Equal("Friends", string.Join(",", await core.LabelSuggestions("", [" money ", "ZUHAUSE"])));
    await core.RefreshLabelSuggestions();
    Equal("Money", string.Join(",", await core.LabelSuggestions(" ON ", ["Friends"])));
    Equal(0, (await core.LabelSuggestions("iEn", ["friends"])).Length);
});

await Check("label colors are keyed by the shared style and damaged preferences cannot be replaced", () =>
{
    var colors = SilentSuite.LabelData.Read("""{"money":"#FEF08A"}""");
    var key = SilentsuiteCoreMethods.LabelStyle(" Money ", null).Key;
    var style = SilentsuiteCoreMethods.LabelStyle("MONEY", colors[key]);
    Equal("#fef08a", style.Background);
    Equal("#0f172a", style.Foreground);
    foreach (var invalid in new[] { "null", "[]", "{", """{"money":null}""", """{"money":"#gggggg"}""",
        """{"money":"#ffffff","money":"#000000"}""" })
        Throws<System.Text.Json.JsonException>(() => SilentSuite.LabelData.Read(invalid));
    return Task.CompletedTask;
});

await Check("event label changes distinguish untouched, removed and kept labels", () =>
{
    string[] stored = ["With, comma", "Money", "MONEY"];
    var value = SilentSuite.LabelData.Append([.. stored], "money, Spring, spring");
    True(value.SequenceEqual([.. stored, "Spring"]), "keep order, casing and imported commas");
    True(SilentSuite.LabelData.EventChange(stored, stored, [.. stored], false) is null, "no label edit");
    True(SilentSuite.LabelData.EventChange(stored, null, stored, true) is null, "keep a remote edit");
    True(SilentSuite.LabelData.EventChange(stored, stored, [], false) is [], "remove all");
    True(SilentSuite.LabelData.EventChange(stored, [], [], true) is [], "keep removal");
    True(SilentSuite.LabelData.EventChange(stored, value, value, true)!.SequenceEqual(value), "keep additions");
    Equal(-540, SilentsuiteCoreMethods.SwitchReminder(15, true));
    Equal(900, SilentsuiteCoreMethods.SwitchReminder(1440, true));
    Throws<CoreException.InvalidInput>(() => SilentsuiteCoreMethods.SwitchReminder(-1, true));
    return Task.CompletedTask;
});

await Check("reminder edits preserve stored alarm indexes, read-only alarms and retry intent", () =>
{
    ReminderRow[] stored = [new(0, 15), new(1, null), new(2, 30)];
    var draft = new SilentSuite.ReminderDraft(stored, false);
    True(draft.Read(false) is null, "leave untouched alarms alone");
    draft.Rows.RemoveAt(0);
    draft.Rows[0].Set(5);
    draft.Rows[1].Custom("45");
    draft.Add();
    var changed = draft.Read(false)!;
    True(changed.SequenceEqual([new ReminderRow(1, null), new ReminderRow(2, 45), new ReminderRow(null, 15)]),
        "only new rows lack an index");
    var kept = new SilentSuite.ReminderDraft(changed, false);
    True(kept.Read(true)!.SequenceEqual(changed), "reapply kept edits");
    var cleared = new SilentSuite.ReminderDraft([], false);
    True(cleared.Read(true) is [], "keep an explicit removal");
    True(cleared.Read(false) is null, "leave a stored event without reminders unchanged");
    var defaults = SilentSuite.ReminderDraft.Defaults("15");
    True(defaults is [{ StoredRow: null, Minutes: 15 }], "fresh default");
    True(SilentSuite.ReminderDraft.Defaults("none") is [], "no default");
    var fresh = new SilentSuite.ReminderDraft(defaults, false);
    fresh.Rows.RemoveAt(0);
    True(fresh.Read(true) is [], "remove the initial default");
    var full = new SilentSuite.ReminderDraft([.. Enumerable.Range(0, 17).Select(i => new ReminderRow(i, null))], false);
    full.Add();
    True(!full.CanAdd && full.Rows.Count == 17, "retain all imported alarms over the limit");
    return Task.CompletedTask;
});

await Check("reminder conversion restores individual choices until they are edited", () =>
{
    var draft = new SilentSuite.ReminderDraft([new(0, 45), new(1, null), new(2, 1440)], false);
    True(draft.Switch(true), "switch to all day");
    True(draft.Matches([new(0, -540), new(1, null), new(2, 900)]), "local morning and untouched import");
    draft.Rows[2].Set(2 * 1440 - 480);
    True(draft.Switch(false), "switch back");
    True(draft.Matches([new(0, 45), new(1, null), new(2, 2880)]), "restore only the unchanged rows");
    foreach (var text in new[] { "", "-1", "1.5", "525601", "999999999999" })
    {
        draft.Rows[0].Custom(text);
        True(!draft.Valid && !draft.Switch(true) && !draft.AllDay, "refuse invalid minutes");
    }
    foreach (var minutes in new[] { -1439, -540, 0, 1, 900, 1440, 3 * 1440 - 5, 525600 })
    {
        var (days, clock) = SilentSuite.ReminderDraft.DayAndTime(minutes);
        True(days >= 0 && clock is >= 0 and < 1440, "valid local time");
        Equal(minutes, days * 1440 - clock);
    }
    draft.Rows[0].Custom("525600");
    True(draft.Valid && draft.Switch(true), "maximum offset");
    draft.Add();
    Equal<int?>(-540, draft.Rows[^1].Value.Minutes);
    while (draft.CanAdd) draft.Add();
    draft.Add();
    Equal(16, draft.Rows.Count);
    return Task.CompletedTask;
});

await Check("the Windows event draft sends explicit reminder rows once and can clear them", async () =>
{
    using var core = CoreClient.Fake(today);
    var draft = Draft("Reminder sample") with { Reminders = [new(null, -540), new(null, 900)] };
    True(await core.CreateEvent(draft, null) is SaveResult.Saved, "create with reminders");
    var item = (await core.SearchEvents(draft.Title, today, "Europe/Berlin")).Single();
    var opened = await core.EventDetails(item.Id);
    True(opened.Draft.Reminders is [{ StoredRow: 0, Minutes: -540 }, { StoredRow: 1, Minutes: 900 }], "two alarms");
    True(await core.UpdateEvent(item.Id, opened.Revision, opened.Draft with { Reminders = [] },
        EditScope.AllOccurrences, null) is SaveResult.Saved, "clear alarms");
    True((await core.EventDetails(item.Id)).Draft.Reminders is null or [], "no default when reopening");
});

await Check("queued Free choices allow only the exact destination approved by the core", () =>
{
    var idle = new SyncStatus(SyncPhase.Idle, DateTime.UtcNow, 0, OfflineCopy.Kept);
    var queued = idle with { WaitingChanges = 2 };
    var work = new PlanList("work", "Work", ListKind.Event, false);
    var other = work with { Id = "Work" }; // Same display name, different opaque ID.
    Equal(true, FreeChoice.CanReadLists(queued));
    Equal(false, FreeChoice.CanChooseNotes(queued));
    Equal(false, FreeChoice.CanChooseList(queued, null, work));
    Equal(false, FreeChoice.CanChooseList(queued, "", work));
    Equal(false, FreeChoice.CanChooseList(queued, work.Id, other));
    Equal(false, FreeChoice.CanChooseList(queued, work.Id, work with { Selected = true }));
    Equal(true, FreeChoice.CanChooseList(queued, work.Id, work));
    Equal(true, FreeChoice.CanChooseList(queued, work.Id, work with { OwnedKind = null }));

    // A changed queue needs a fresh snapshot in either direction.
    Equal(false, FreeChoice.CanChooseList(idle, work.Id, work));
    Equal(true, FreeChoice.CanChooseList(idle, null, other));
    Equal(true, FreeChoice.CanChooseNotes(idle));
    foreach (var blocked in new SyncStatus?[]
    {
        null, idle with { Phase = SyncPhase.Syncing }, queued with { Phase = SyncPhase.Syncing },
        queued with { Phase = SyncPhase.Offline }, queued with { Phase = SyncPhase.Failed },
        queued with { LastSynced = null }, queued with { CopyState = OfflineCopy.Locked },
        queued with { CopyState = OfflineCopy.Failed },
    })
    {
        Equal(false, FreeChoice.CanReadLists(blocked));
        Equal(false, FreeChoice.CanChooseList(blocked, work.Id, work));
        Equal(false, FreeChoice.CanChooseNotes(blocked));
    }
    return Task.CompletedTask;
});

await Check("incomplete managed lists refresh once when the queue drains or a sync completes", () =>
{
    var time = DateTime.UtcNow;
    var ready = new SyncStatus(SyncPhase.Idle, time, 0, OfflineCopy.Kept);
    var queued = new SyncStatus(SyncPhase.Idle, time, 1, OfflineCopy.Kept);
    var syncing = new SyncStatus(SyncPhase.Syncing, time, 0, OfflineCopy.Kept);
    Equal(false, SilentSuite.ManagedList.SyncFinished(ready, queued));
    Equal(false, SilentSuite.ManagedList.SyncFinished(queued, syncing));
    Equal(true, SilentSuite.ManagedList.SyncFinished(queued, ready));
    Equal(true, SilentSuite.ManagedList.SyncFinished(syncing, ready));
    Equal(false, SilentSuite.ManagedList.SyncFinished(ready, ready));
    Equal(true, SilentSuite.ManagedList.SyncFinished(ready,
        new SyncStatus(SyncPhase.Idle, time.AddSeconds(1), 0, OfflineCopy.Kept)));
    return Task.CompletedTask;
});

await Check("clearing keeps the last list and refuses protected or empty contents", () =>
{
    SilentSuite.ManagedList Row(ListBlock? block, uint count = 1, bool writable = true, bool admin = true) =>
        new(new ItemList("id", "Work", "#123456", writable), new ListControls("revision", count, admin, block));
    Equal(true, Row(null).CanDelete);
    Equal(true, Row(null, 0).CanDelete);
    Equal(false, Row(null, 0).CanClear);
    Equal(false, Row(null, writable: false).CanClear);
    Equal(false, Row(null, admin: false).CanDelete);
    foreach (var block in Enum.GetValues<ListBlock>())
    {
        Equal(false, Row(block).CanDelete);
        Equal(block == ListBlock.LastOne, Row(block).CanClear);
    }
    return Task.CompletedTask;
});

await Check("clear yields to sync, follows only confirmed revisions and never repeats a failure", async () =>
{
    foreach (var final in Enum.GetValues<ListStatus>())
    {
        var revisions = new Queue<string>(["review", "review", "next"]);
        var totals = new List<uint>();
        var status = await SilentSuite.ManagedList.Clear("review", () => Task.FromResult(true), revision =>
        {
            Equal(revisions.Dequeue(), revision);
            return Task.FromResult(revisions.Count switch
            {
                2 => new ClearBatch(ListStatus.Done, 0, "review"),
                1 => new ClearBatch(ListStatus.Done, 20, "next"),
                _ => new ClearBatch(final, final == ListStatus.Done ? 1u : 0u, final == ListStatus.Done ? null : "ignored"),
            });
        }, totals.Add);
        Equal((ListStatus?)final, status);
        Equal(0, revisions.Count);
        Equal(final == ListStatus.Done ? 21u : 20u, totals.Last());
    }
    uint deleted = 0;
    var stopped = await SilentSuite.ManagedList.Clear("review", () => Task.FromResult(deleted == 0),
        _ => Task.FromResult(new ClearBatch(ListStatus.Done, 20, "next")), count => deleted = count);
    Equal((ListStatus?)null, stopped);
    Equal(20u, deleted);
});

await Check("only an approved import can continue across periodic sync", () =>
{
    bool Ready(SyncPhase phase, bool approved, bool synced = true) =>
        SilentSuite.ImportReader.CanProceed(
            new SyncStatus(phase, synced ? DateTime.UtcNow : null, 0, OfflineCopy.Kept), approved);
    Equal(true, Ready(SyncPhase.Idle, false));
    Equal(false, Ready(SyncPhase.Syncing, false));
    Equal(true, Ready(SyncPhase.Syncing, true));
    Equal(false, Ready(SyncPhase.Syncing, true, synced: false));
    Equal(false, Ready(SyncPhase.Offline, true));
    Equal(false, Ready(SyncPhase.Failed, true));
    Equal(false, SilentSuite.ImportReader.CanProceed(null, true));
    return Task.CompletedTask;
});

await Check("same-name import destinations stay distinct even with identical colors and reordered lists", () =>
{
    ItemList[] lists = [
        new("b", "Work", "#123456", true),
        new("a", "Work", "#123456", false),
        new("c", "Home", "#123456", true),
    ];
    var names = SilentSuite.ImportReader.DestinationNames(lists);
    Equal("2 of 2 · #123456 · Work", names[lists.First(list => list.CanWrite).Id]);
    Equal("1 of 2 · #123456 · Work", names["a"]);
    Equal("Home", names["c"]);
    Array.Reverse(lists);
    var reordered = SilentSuite.ImportReader.DestinationNames(lists);
    foreach (var list in lists) Equal(names[list.Id], reordered[list.Id]);
    return Task.CompletedTask;
});

await Check("import reads basenames and timestamps and enforces limits before preview", async () =>
{
    var folder = Directory.CreateTempSubdirectory("imports-").FullName;
    try
    {
        var path = Path.Combine(folder, "Grüße.MD");
        var csv = Path.Combine(folder, "tasks.csv");
        var ics = Path.Combine(folder, "tasks.ics");
        File.WriteAllBytes(path, [65, 66]);
        var file = (await SilentSuite.ImportReader.Read(ListKind.Note, [path], default)).Single();
        Equal("Grüße.MD", file.Name);
        True(file.Bytes.SequenceEqual(new byte[] { 65, 66 }), "unchanged bytes");
        Equal((long?)new DateTimeOffset(File.GetLastWriteTimeUtc(path)).ToUnixTimeMilliseconds(), file.ModifiedMs);
        File.WriteAllText(csv, "TYPE,CONTENT");
        File.WriteAllText(ics, "BEGIN:VCALENDAR");
        var tasks = await SilentSuite.ImportReader.Read(ListKind.Task, [csv, ics], default);
        Equal("tasks.csv", tasks[0].Name);
        Equal("tasks.ics", tasks[1].Name);

        async Task Reject(ListKind kind, string[] paths)
        {
            try
            {
                await SilentSuite.ImportReader.Read(kind, paths, default);
                throw new Exception("accepted invalid import");
            }
            catch (InvalidDataException) { }
        }
        await Reject(ListKind.Event, [csv]);
        await Reject(ListKind.Contact, [ics]);
        await Reject(ListKind.Note, Enumerable.Repeat(path, 10_001).ToArray());
        using (var stream = File.OpenWrite(path)) stream.SetLength(512 * 1024 + 1);
        await Reject(ListKind.Note, [path]);
        using (var stream = File.OpenWrite(ics)) stream.SetLength(10 * 1024 * 1024 + 1);
        await Reject(ListKind.Task, [ics]);
        var vcf = Path.Combine(folder, "contacts.vcf");
        using (var stream = File.OpenWrite(vcf)) stream.SetLength(50 * 1024 * 1024 + 1);
        await Reject(ListKind.Contact, [vcf]);
        try
        {
            await SilentSuite.ImportReader.Read(ListKind.Task, [csv], new CancellationToken(true));
            throw new Exception("continued a cancelled import");
        }
        catch (OperationCanceledException) { }
    }
    finally { Directory.Delete(folder, recursive: true); }
});

await Check("export includes every demo list and uses flat Markdown names within notebook folders", async () =>
{
    using var core = CoreClient.Fake(today);
    foreach (var kind in Enum.GetValues<ListKind>())
    {
        var result = await core.ExportData(kind, null);
        True(result.Count > 0, "included items");
        string[] ids = kind switch
        {
            ListKind.Event => [.. (await core.Calendars()).Select(c => c.Id)],
            ListKind.Task => [.. (await core.TaskLists()).Select(c => c.Id)],
            ListKind.Contact => [.. (await core.AddressBooks()).Select(c => c.Id)],
            _ => [.. (await core.Notebooks()).Select(c => c.Id)],
        };
        uint count = 0;
        foreach (var id in ids) count += (await core.ListControls(id)).Count;
        Equal(count, result.Count + result.Skipped);
        if (kind == ListKind.Note)
        {
            Equal("silentsuite-notes.zip", result.SuggestedName);
            Equal(ids.Length, result.Folders.Length);
            True(result.Files.All(f => f.Folder is { } folder && result.Folders.Contains(folder)), "every note in a declared folder");
            Equal((int)result.Count, result.Files.Length);
            True(result.Files.All(f => f.Name == Path.GetFileName(f.Name) && f.Name.EndsWith(".md")), "flat note names");
        }
        else
        {
            Equal(1, result.Files.Length);
            Equal(0, result.Folders.Length);
            True(result.Files[0].Folder is null, "calendar, tasks and contacts stay at the root");
            Equal(result.SuggestedName, result.Files[0].Name);
        }
    }
    await core.CreateList(ListKind.Note, "Empty Book", "#10B981");
    var books = await core.Notebooks();
    True(books.Any(book => book.Name == "Empty Book"), "empty notebook created");
    foreach (var book in books)
    {
        var listed = await core.ListControls(book.Id);
        var notes = await core.ExportData(ListKind.Note, book.Id);
        Equal(listed.Count, notes.Count);
        Equal(book.Name, notes.Folders.Single());
        True(notes.Files.All(f => f.Folder == book.Name), "only the selected notebook");
        if (book.Name == "Empty Book")
        {
            Equal("silentsuite-notes-empty-book.zip", notes.SuggestedName);
            Equal(0, notes.Files.Length);
        }
    }
});

await Check("export preserves earlier files and removes incomplete archives", async () =>
{
    var folder = Directory.CreateTempSubdirectory("exports-").FullName;
    try
    {
        var path = Path.Combine(folder, "notes.zip");
        File.WriteAllText(path, "previous");
        ExportFile[] files = [new("Work", "Grüße.md", "Hello"u8.ToArray()), new("Work", "Other.md", [65])];
        Task<bool> Current() => Task.FromResult(true);
        Task<bool> Notes(ExportFile[] entries, string[] books) =>
            ExportWriter.Write(path, true, ListKind.Note, entries, books, Current);
        Equal(false, await ExportWriter.Write(path, true, ListKind.Note, files, ["Work"], () => Task.FromResult(false)));
        await ThrowsAsync<IOException>(ExportWriter.Write(path, false, ListKind.Note, files, ["Work"], Current));
        foreach (var bad in new[] { "", ".", "..", "../outside", "a/b", @"a\b", "C:", "a:b", "end.", "end ", "NUL", "a／b" })
            await ThrowsAsync<InvalidDataException>(Notes([], [bad]));
        await ThrowsAsync<InvalidDataException>(Notes([new("Work", "../outside.md", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes([new("Work", @"a\b.md", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes([new("Work", "a:b.md", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes([new(null, "outside.md", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes([new("../Work", "safe.md", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes([new("Work", "other.exe", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes(files, ["work"]));
        await ThrowsAsync<InvalidDataException>(Notes(files, ["Work", "work"]));
        await ThrowsAsync<InvalidDataException>(Notes([.. files, new("Work", "OTHER.md", [1])], ["Work"]));
        await ThrowsAsync<InvalidDataException>(Notes([], []));
        Throws<InvalidDataException>(() => ExportWriter.Extension(ListKind.Note, "../outside.zip"));
        Throws<InvalidDataException>(() => ExportWriter.Extension(ListKind.Note, "notes.exe"));
        Equal("previous", File.ReadAllText(path));
        Equal(1, Directory.GetFiles(folder).Length);
        Equal(true, await Notes(files, ["Work"]));
        Equal(1, Directory.GetFiles(folder).Length);
        using (var archive = System.IO.Compression.ZipFile.OpenRead(path))
        {
            Equal(2, archive.Entries.Count(e => e.Name.Length > 0));
            Equal(3, archive.Entries.Count);
            True(archive.GetEntry("Work/") is not null, "notebook folder");
            using var reader = new StreamReader(archive.GetEntry("Work/Grüße.md")!.Open());
            Equal("Hello", reader.ReadToEnd());
        }
        Equal(true, await Notes([], ["Empty"]));
        using (var empty = System.IO.Compression.ZipFile.OpenRead(path))
            Equal("Empty/", empty.Entries.Single().FullName);

        ExportFile[] all =
        [
            new(null, "silentsuite-calendar.ics", [1]), new(null, "silentsuite-tasks.ics", [2]),
            new(null, "silentsuite-contacts.vcf", []), .. files, new("Personal", "Other.md", [66]),
        ];
        string[] folders = ["Empty", "Personal", "Work"];
        await ThrowsAsync<InvalidDataException>(ExportWriter.Write(path, true, null, files, folders, Current));
        await ThrowsAsync<InvalidDataException>(ExportWriter.Write(path, true, null, [.. all, all[0]], folders, Current));
        await ThrowsAsync<InvalidDataException>(ExportWriter.Write(path, true, null,
            [.. all, new(null, "../other.md", [1])], folders, Current));
        Equal(true, await ExportWriter.Write(path, true, null, all, folders, Current));
        using var combined = System.IO.Compression.ZipFile.OpenRead(path);
        string[] expected =
        [
            "silentsuite-calendar.ics", "silentsuite-tasks.ics", "silentsuite-contacts.vcf", "silentsuite-notes/",
            "silentsuite-notes/Empty/", "silentsuite-notes/Work/", "silentsuite-notes/Personal/",
            "silentsuite-notes/Work/Grüße.md", "silentsuite-notes/Work/Other.md", "silentsuite-notes/Personal/Other.md",
        ];
        Equal(expected.Length, combined.Entries.Count);
        foreach (var name in expected) True(combined.GetEntry(name) is not null, name);
        Equal(1, Directory.GetFiles(folder).Length);

        var calendar = Path.Combine(folder, all[0].Name);
        await ThrowsAsync<InvalidDataException>(ExportWriter.Write(calendar, false, ListKind.Event, files, [], Current));
        Equal(false, await ExportWriter.Write(calendar, false, ListKind.Event, [all[0]], [], () => Task.FromResult(false)));
        True(!File.Exists(calendar), "no file after an account change");
        Equal(true, await ExportWriter.Write(calendar, false, ListKind.Event, [all[0]], [], Current));
        True(File.ReadAllBytes(calendar).SequenceEqual(all[0].Bytes), "uncompressed calendar bytes");
        Equal(2, Directory.GetFiles(folder).Length);
    }
    finally { Directory.Delete(folder, recursive: true); }
});

return failed == 0 ? 0 : 1;

async Task Check(string name, Func<Task> test)
{
    try
    {
        // A lost wake-up at the boundary would otherwise wait forever.
        await test().WaitAsync(TimeSpan.FromMinutes(1));
        Console.WriteLine($"ok - {name}");
    }
    catch (Exception error)
    {
        failed++;
        Console.WriteLine($"FAILED - {name}\n{error}");
    }
}

EventDraft Draft(string title) => new(
    CalendarId: "personal", Title: title, Location: "", Description: "",
    Span: new EventSpan.AllDay(today, today), Repeat: new RepeatRule.Never(), Labels: null, Reminders: null);

async Task<string> SaveAndRead(CoreClient core, string title)
{
    var before = (await core.Days(today, 1, "Europe/Berlin"))[0].Occurrences.Select(o => o.Id).ToHashSet();
    True(await core.CreateEvent(Draft(title), null) is SaveResult.Saved, "saved");
    var after = (await core.Days(today, 1, "Europe/Berlin"))[0].Occurrences;
    return after.Single(o => !before.Contains(o.Id)).Title;
}

// Set from a callback. The waiting test must not go on inside that callback, on the core's thread.
static TaskCompletionSource<T> Signal<T>() => new(TaskCreationOptions.RunContinuationsAsynchronously);

// In methods of their own, so that no local variable keeps the object alive.
[MethodImpl(MethodImplOptions.NoInlining)]
static WeakReference Listen(CoreClient core)
{
    var listener = new Listener(_ => { });
    core.SetListener(listener);
    return new WeakReference(listener);
}

[MethodImpl(MethodImplOptions.NoInlining)]
static void Forget(CivilDate today) => CoreClient.Fake(today).ClearListener();

static void Collect()
{
    GC.Collect();
    GC.WaitForPendingFinalizers();
    GC.Collect();
}

static async Task Eventually(string what, Func<bool> test)
{
    for (var i = 0; i < 100; i++)
    {
        if (test()) return;
        await Task.Delay(100);
    }
    throw new InvalidOperationException($"Never happened: {what}");
}

static void True(bool value, string what)
{
    if (!value) throw new InvalidOperationException($"Expected: {what}");
}

static void Equal<T>(T expected, T actual)
{
    if (!EqualityComparer<T>.Default.Equals(expected, actual))
    {
        throw new InvalidOperationException($"Expected {expected}, got {actual}");
    }
}

static T Throws<T>(Func<object> action) where T : Exception
{
    try
    {
        action();
    }
    catch (T error)
    {
        return error;
    }
    throw new InvalidOperationException($"Expected {typeof(T)}");
}

static async Task<T> ThrowsAsync<T>(Task call) where T : Exception
{
    try
    {
        await call;
    }
    catch (T error)
    {
        return error;
    }
    throw new InvalidOperationException($"Expected {typeof(T)}");
}

internal sealed class Listener(Action<CoreChange> changed) : ChangeListener
{
    public void Changed(CoreChange change) => changed(change);
}

internal sealed class FailingStore : SecretStore
{
    public int Loads { get; private set; }

    public byte[]? Load()
    {
        Loads++;
        throw new IOException("synthetic");
    }

    public void Save(byte[] secret) => throw new IOException("synthetic");

    public void Delete() => throw new IOException("synthetic");
}
