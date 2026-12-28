// SPDX-License-Identifier: AGPL-3.0-only
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    internal bool CanSuggest(LabelEditor field) => Editor?.Labels == field && IsLoaded && !IsLocked &&
        !IsSaving && session is SessionState.SignedIn { Access: AccountAccess.ReadWrite };

    internal Task<string[]> LabelSuggestions(string text, string[] chosen) => core.LabelSuggestions(text, chosen);
    internal Task RefreshLabelSuggestions() => core.RefreshLabelSuggestions();

    private const string LabelKey = "label.colors";
    private readonly Dictionary<string, (SolidColorBrush Fill, SolidColorBrush Ink)> labelBrushes = [];
    private Dictionary<string, string>? labelColors;
    private Task labelLoad = Task.CompletedTask;
    internal bool SavingLabel { get; private set; }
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
            brushes = (new SolidColorBrush(Collection.ParseColor(style.Background)),
                new SolidColorBrush(Collection.ParseColor(style.Foreground)));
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
            brushes.Fill.Color = Collection.ParseColor(style.Background);
            brushes.Ink.Color = Collection.ParseColor(style.Foreground);
        }
        LabelColorsChanged?.Invoke();
    }

    private void LoadLabelColors()
    {
        var generation = ++labelGeneration;
        // This page belongs to one account. Keep its last colors during reauthentication.
        if (IsLocked) PaintLabels(null);
        else if (!SavingLabel && session is SessionState.SignedIn) labelLoad = Read();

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
        if (IsSaving || IsLocked) return;
        if (session is not SessionState.SignedIn { Access: AccountAccess.ReadWrite } owner)
        {
            await Messages.Show(XamlRoot, "Label colors unavailable",
                new TextBlock { Text = "Sign in with write access to change label colors." });
            return;
        }
        if (SavingLabel)
        {
            await Messages.Show(XamlRoot, "Saving label color",
                new TextBlock { Text = "Wait for the previous color to finish saving." });
            return;
        }
        if (labelLoad.IsCompleted && labelColors is null) LoadLabelColors();
        var generation = labelGeneration;
        bool Current() => generation == labelGeneration && ReferenceEquals(session, owner) && IsLoaded && !IsLocked;
        await labelLoad;
        if (!Current() || !anchor.IsLoaded || IsSaving || SavingLabel) return;
        if (labelColors is not { } previous)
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
            if (LabelData.IsColor(hex.Text)) picker.Color = Collection.ParseColor(hex.Text);
        };
        var content = new StackPanel { Spacing = 8, Children = { picker, hex } };
        var apply = await Messages.Choose(XamlRoot, "Change label color", content, applyOnEnter: true);
        if (!Current() || !anchor.IsLoaded) return;
        anchor.Focus(FocusState.Keyboard);
        if (!apply) return;
        var chosen = hex.Text.ToLowerInvariant();
        if (chosen == original) return;
        if (!LabelData.IsColor(chosen))
        {
            await Messages.Show(XamlRoot, "Invalid color", new TextBlock { Text = "Enter a color like #fef08a." });
            return;
        }

        // Apply is independent of the editor from now on. A sync can delay device
        // storage while the user continues typing, rebuilds the chips or closes the form.
        var key = SilentsuiteCoreMethods.LabelStyle(text, null).Key;
        if (key.Length == 0) return;
        SavingLabel = true;
        PaintLabels(new Dictionary<string, string>(previous) { [key] = chosen });
        var saved = false;
        try
        {
            var next = LabelData.Read(await core.DeviceValue(LabelKey));
            var state = await core.SessionState();
            if (Current() && state is SessionState.SignedIn { Access: AccountAccess.ReadWrite } user &&
                user.Username == owner.Username && user.ServerUrl == owner.ServerUrl &&
                user.Hosted == owner.Hosted && user.Remembered == owner.Remembered)
            {
                next[key] = chosen;
                await core.SetDeviceValue(LabelKey, JsonSerializer.Serialize(next));
                saved = true;
                if (Current()) PaintLabels(next);
            }
        }
        catch (Exception error) when (error is JsonException or CoreException) { }
        finally
        {
            SavingLabel = false;
            if (!saved && !IsLocked) PaintLabels(previous);
            if (generation != labelGeneration && IsLoaded) LoadLabelColors();
        }
        if (!saved && IsLoaded && !IsLocked)
            await Messages.Show(XamlRoot, "Color not saved",
                new TextBlock { Text = "Windows could not save this label color." });
    }
}
