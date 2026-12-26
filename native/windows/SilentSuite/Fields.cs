// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

// A text box changes line ends, and a single-line one cuts at the first. Text the user did not
// touch must go back exactly as it came.
internal sealed class TextField
{
    private readonly TextBox box;
    private readonly string original;
    private readonly string shown;

    public TextField(TextBox box, string original)
    {
        this.box = box;
        this.original = original;
        box.Text = original;
        shown = box.Text;
    }

    public string Value => box.Text == shown
        ? original
        : box.Text.Replace("\r\n", "\n").Replace('\r', '\n');
}

// Labels in one text box, with commas between them as in the web app.
internal sealed class LabelsField
{
    private readonly TextBox box;
    private readonly string[] original;
    private readonly string shown;

    public LabelsField(TextBox box, string[] original)
    {
        this.box = box;
        this.original = original;
        box.Text = string.Join(", ", original);
        shown = box.Text;
    }

    // A label from another app can have a comma of its own, so untouched ones go back as they came.
    public string[] Value => box.Text == shown ? original
        : [.. box.Text.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).Distinct()];
}

// A date and a time picker for one moment. The pickers have no seconds and a limited range of
// years, so an untouched moment goes back as it came.
internal sealed class MomentField
{
    private readonly CalendarDatePicker date;
    private readonly TimePicker time;
    private readonly CivilDateTime original;
    private readonly (DateTimeOffset?, TimeSpan?) shown;

    public MomentField(CalendarDatePicker date, TimePicker time, CivilDateTime original)
    {
        this.date = date;
        this.time = time;
        time.ClockIdentifier = Dates.Uses24Hours ? "24HourClock" : "12HourClock";
        this.original = original;
        Show(original.ToDateTime());
        shown = (date.Date, time.SelectedTime);
        KeepDate(date);
    }

    public CivilDateTime Value
    {
        get
        {
            if ((date.Date, time.SelectedTime) == shown) return original;
            var day = date.Date is { } picked ? FromPicker(picked) : original.Date.ToDate();
            var clock = time.SelectedTime ?? TimeSpan.Zero;
            return new CivilDateTime(day.ToCivil(), clock.Hours, clock.Minutes, 0);
        }
    }

    public void Move(TimeSpan by) => Show(Value.ToDateTime() + by);

    // Choosing the chosen day again would clear a picker.
    public static void KeepDate(CalendarDatePicker date) => date.DateChanged += (picker, change) =>
    {
        if (change.NewDate is null) picker.Date = change.OldDate;
    };

    // Noon, because some zones skip midnight when the clocks change.
    public static DateTimeOffset ToPicker(DateOnly day) => new(day.ToDateTime(new TimeOnly(12, 0)));

    public static DateOnly FromPicker(DateTimeOffset picked) => DateOnly.FromDateTime(picked.LocalDateTime);

    private void Show(DateTime moment)
    {
        date.Date = ToPicker(DateOnly.FromDateTime(moment));
        time.SelectedTime = new TimeSpan(moment.Hour, moment.Minute, 0);
    }
}

internal static class NumberField
{
    // `Value` is what was typed only after the box has lost the focus, and Ctrl+S and Escape do not
    // move it. An emptied box has no number.
    public static int Read(NumberBox box)
    {
        var value = TypedText(box) is not { } typed ? box.Value
            : string.IsNullOrWhiteSpace(typed) ? box.Minimum
            : Numbers.Parse(typed, CultureInfo.CurrentCulture) ?? box.Value;
        return double.IsNaN(value)
            ? (int)box.Minimum : (int)Math.Clamp(value, box.Minimum, Math.Min(box.Maximum, int.MaxValue));
    }

    // Null as long as the box was never on screen.
    private static string? TypedText(DependencyObject parent)
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(parent); i++)
        {
            var child = VisualTreeHelper.GetChild(parent, i);
            var text = child is TextBox box ? box.Text : TypedText(child);
            if (text is not null) return text;
        }
        return null;
    }
}
