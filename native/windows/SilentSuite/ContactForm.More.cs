// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class ContactForm
{
    // Stable keys and display order shared with contact-fields.ts.
    private static readonly Dictionary<string, string> fieldNames = new()
    {
        ["nickname"] = "Nickname",
        ["phoneticGiven"] = "Phonetic given name",
        ["phoneticMiddle"] = "Phonetic middle name",
        ["phoneticFamily"] = "Phonetic family name",
        ["role"] = "Role",
        ["website"] = "Website",
        ["social"] = "Social profile",
        ["im"] = "Instant messaging",
        ["anniversary"] = "Anniversary",
        ["gender"] = "Gender",
        ["relationship"] = "Related person",
        ["language"] = "Language",
        ["timezone"] = "Time zone",
        ["coordinates"] = "Coordinates",
        ["date"] = "Custom date",
        ["calendar"] = "Calendar URL",
        ["availability"] = "Free/busy URL",
        ["calendarAddress"] = "Calendar address",
        ["kind"] = "Contact kind",
        ["member"] = "Group member",
        ["pronouns"] = "Pronouns",
        ["expertise"] = "Expertise",
        ["hobby"] = "Hobby",
        ["interest"] = "Interest",
        ["birthplace"] = "Birthplace",
        ["deathplace"] = "Place of death",
        ["deathdate"] = "Date of death",
        ["directory"] = "Organization directory",
        ["mailer"] = "Email program",
        ["sortName"] = "Sort name",
        ["agent"] = "Representative",
        ["deliveryLabel"] = "Mailing label",
    };

    private static readonly (string Id, string Name)[] relationships =
    [
        ("spouse", "Spouse"), ("child", "Child"), ("parent", "Parent"), ("sibling", "Sibling"),
        ("friend", "Friend"), ("partner", "Partner"), ("kin", "Relative"), ("co-worker", "Co-worker"),
        ("colleague", "Colleague"), ("emergency", "Emergency contact"), ("contact", "Contact"),
        ("acquaintance", "Acquaintance"), ("met", "Met in person"), ("co-resident", "Household member"),
        ("neighbor", "Neighbor"), ("muse", "Muse"), ("crush", "Crush"), ("date", "Date"),
        ("sweetheart", "Sweetheart"), ("me", "Me"), ("agent", "Agent"), ("other", "Other"),
    ];

    private readonly List<(UIElement Line, Func<ContactField> Read)> more = [];

    internal MenuFlyout? FieldMenu { get; private set; }

    private void OnMore(object sender, RoutedEventArgs e)
    {
        if (!CanWrite || FieldMenu is not null) return;
        var menu = new MenuFlyout { MenuFlyoutPresenterStyle = (Style)Resources["FieldPicker"] };
        var style = (Style)Application.Current.Resources["SmallMenuItem"];
        TextBox? next = null;
        foreach (var (key, title) in fieldNames)
        {
            if ((key is "kind" or "anniversary" or "gender") && more.Any(row => row.Read().Field == key)) continue;
            var item = new SilentSuite.MenuItem { Text = title, Style = style };
            item.Click += (_, _) =>
            {
                if (!IsLoaded || !MoreButton.IsEnabled || EditPanel.Visibility != Visibility.Visible) return;
                next = AddMore(new ContactField(null, key, "", ""));
                if (FieldMenu is null) Focus(next);
            };
            menu.Items.Add(item);
        }
        SilentSuite.MenuItem.EnableNavigation(menu, MoreButton);
        menu.Closed += (_, _) =>
        {
            FieldMenu = null;
            // Wait until the flyout has returned focus to the button.
            if (next is not null && IsLoaded) Focus(next);
        };
        FieldMenu = menu;
        menu.ShowAt(MoreButton);
    }

    private TextBox AddMore(ContactField row)
    {
        var title = fieldNames.GetValueOrDefault(row.Field, row.Field);
        var line = new StackPanel { Spacing = 4 };
        var inputs = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var label = new TextBlock { Text = title, TextWrapping = TextWrapping.Wrap };
        line.Children.Add(label);
        line.Children.Add(inputs);
        Func<string> readKind = () => row.Kind;
        TextBox? first = null;
        if (row.Field is "website" or "relationship")
        {
            var options = row.Field == "website" ? places : relationships;
            // Keep custom labels on copied drafts too, even though their stored row is now null.
            var (choice, read) = KindBox(row.Kind, true, title, [("", "Label"), .. options]);
            AutomationProperties.SetName(choice, $"{title} label");
            inputs.Children.Add(choice);
            readKind = read;
        }
        else if (row.Field is "date" or "social")
        {
            var caption = row.Field == "date" ? "Label" : "Social network";
            first = Box(caption, 144, out var kind, row.Kind);
            inputs.Children.Add(first);
            readKind = () => kind.Value;
        }
        else if (!IsBlank(row.Kind))
        {
            label.Text = $"{title} ({row.Kind})";
        }

        var box = Box(title, inputs.Children.Count == 0 ? 496 : 344, out var value, row.Value);
        if (row.Field == "kind")
        {
            box.PlaceholderText = "individual, group, org";
            AutomationProperties.SetHelpText(box, "Enter group for a group contact.");
        }
        inputs.Children.Add(box);
        // Only the value and label can change. The core needs the original key and position.
        Add(MoreRows, more, line, inputs, () => row with { Kind = readKind(), Value = value.Value }, title);
        return first ?? box;
    }

    private static (string Label, string Value) Describe(ContactField row)
    {
        var title = fieldNames.GetValueOrDefault(row.Field, row.Field);
        if (!IsBlank(row.Kind))
        {
            var kind = row.Field switch
            {
                "website" => places.FirstOrDefault(k => k.Id == row.Kind).Name,
                "relationship" => relationships.FirstOrDefault(k => k.Id == row.Kind).Name,
                _ => null,
            } ?? row.Kind;
            title += $" ({kind})";
        }
        return (title, row.Field == "kind" && row.Value.Equals("org", StringComparison.OrdinalIgnoreCase)
            ? "Organization" : row.Value);
    }

    private string? CheckMore(IEnumerable<ContactField> rows)
    {
        foreach (var row in rows)
        {
            if (IsBlank(row.Value))
                return $"Enter a value for {fieldNames.GetValueOrDefault(row.Field, row.Field)} or remove the field.";
            // A legacy username may have no network. Do not block unrelated edits to that card.
            if (row.Field != "social" || !IsBlank(row.Kind) || original.More.Contains(row)) continue;
            var colon = row.Value.IndexOf(':');
            if (colon < 1 || !Uri.CheckSchemeName(row.Value[..colon]))
                return "Enter a profile URL or fill in the social network first to use a username.";
        }
        return null;
    }
}
