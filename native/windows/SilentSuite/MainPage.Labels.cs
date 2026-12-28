// SPDX-License-Identifier: AGPL-3.0-only
using System.Text.Json;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private const string LabelKey = "label.colors";
    private readonly Dictionary<string, (SolidColorBrush Fill, SolidColorBrush Ink)> labelBrushes = [];
    private Dictionary<string, string>? labelColors;
    private Task labelLoad = Task.CompletedTask;
    private bool savingLabel;
    private int labelGeneration;
    internal event Action? LabelColorsChanged;

    // Share only within this account. Recolor existing rows and the open draft in place.
    internal TaskChip LabelChip(string text)
    {
        var style = SilentsuiteCoreMethods.LabelStyle(text, null);
        if (!labelBrushes.TryGetValue(style.Key, out var brushes))
        {
            if (labelColors?.GetValueOrDefault(style.Key) is { } color)
                style = SilentsuiteCoreMethods.LabelStyle(text, color);
            brushes = (new SolidColorBrush(Collection.BrushFor(style.Background).Color),
                new SolidColorBrush(Collection.BrushFor(style.Foreground).Color));
            labelBrushes.Add(style.Key, brushes);
        }
        return new TaskChip(text, brushes.Fill, brushes.Ink);
    }

    private void PaintLabels(Dictionary<string, string>? colors)
    {
        labelColors = colors;
        foreach (var (key, brushes) in labelBrushes)
        {
            var style = SilentsuiteCoreMethods.LabelStyle(key, colors?.GetValueOrDefault(key));
            brushes.Fill.Color = Collection.BrushFor(style.Background).Color;
            brushes.Ink.Color = Collection.BrushFor(style.Foreground).Color;
        }
        LabelColorsChanged?.Invoke();
    }

    private void LoadLabelColors()
    {
        var generation = ++labelGeneration;
        PaintLabels(null);
        if (!savingLabel && !IsLocked && session is SessionState.SignedIn) labelLoad = Read();

        async Task Read()
        {
            try
            {
                var colors = LabelData.Read(await core.DeviceValue(LabelKey));
                if (generation == labelGeneration) PaintLabels(colors);
            }
            // Keep the defaults visible, but never save over an unreadable table.
            catch (Exception error) when (error is JsonException or CoreException) { }
        }
    }

    internal async Task ChangeLabelColor(string text, Button anchor)
    {
        if (session is not SessionState.SignedIn { Access: AccountAccess.ReadWrite } owner || IsSaving) return;
        var generation = labelGeneration;
        bool Current() => generation == labelGeneration && ReferenceEquals(session, owner)
            && IsLoaded && anchor.IsLoaded && !IsLocked;
        await labelLoad;
        if (!Current() || IsSaving) return;
        if (labelColors is null)
        {
            await Messages.Show(XamlRoot, "Label colors unavailable",
                new TextBlock { Text = "Windows could not read your saved label colors." });
            return;
        }

        var chip = LabelChip(text);
        var original = LabelEditor.Hex(chip.Fill.Color);
        var picker = new ColorPicker
        {
            Color = chip.Fill.Color, IsAlphaEnabled = false, IsMoreButtonVisible = false,
            IsColorChannelTextInputVisible = false, IsHexInputVisible = false,
        };
        var hex = new TextBox { Header = "Hex color", Text = original, MaxLength = 7 };
        AutomationProperties.SetAutomationId(hex, "LabelColorHex");
        picker.ColorChanged += (_, e) => hex.Text = LabelEditor.Hex(e.NewColor);
        hex.TextChanged += (_, _) =>
        {
            if (LabelData.IsColor(hex.Text)) picker.Color = Collection.BrushFor(hex.Text).Color;
        };
        var content = new StackPanel { Spacing = 8, Children = { picker, hex } };
        if (!await Messages.Choose(XamlRoot, "Change label color", content) || !Current() || IsSaving) return;
        var chosen = hex.Text.ToLowerInvariant();
        if (chosen == original) return;
        if (!LabelData.IsColor(chosen))
        {
            await Messages.Show(XamlRoot, "Invalid color", new TextBlock { Text = "Enter a color like #fef08a." });
            return;
        }

        savingLabel = true;
        try
        {
            // Merge with the current table even if another window saved a color.
            var next = LabelData.Read(await core.DeviceValue(LabelKey));
            var state = await core.SessionState();
            if (!Current() || state is not SessionState.SignedIn { Access: AccountAccess.ReadWrite } user ||
                user.Username != owner.Username || user.ServerUrl != owner.ServerUrl ||
                user.Hosted != owner.Hosted || user.Remembered != owner.Remembered) return;
            var key = SilentsuiteCoreMethods.LabelStyle(text, null).Key;
            if (key.Length == 0) return;
            next[key] = chosen;
            await core.SetDeviceValue(LabelKey, JsonSerializer.Serialize(next));
            if (generation == labelGeneration) PaintLabels(next);
        }
        catch (Exception error) when (error is JsonException or CoreException)
        {
            if (Current()) await Messages.Show(XamlRoot, "Color not saved",
                new TextBlock { Text = "Windows could not save this label color." });
        }
        finally
        {
            savingLabel = false;
            // A session or lock notification during the write deferred its read.
            if (generation != labelGeneration && IsLoaded) LoadLabelColors();
        }
    }
}
