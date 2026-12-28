# SPDX-License-Identifier: AGPL-3.0-only
"""Makes the colours, sizes and icons of the Windows app from tokens.json, which holds the web app's values.

    python3 native/parity/winui.py           writes Tokens.xaml and PaletteData.cs in native/windows/SilentSuite/Look
    python3 native/parity/winui.py --check   checks both generated files

A colour is a name from tokens.json, `border`, or one at some percent, `primary/10`. A pair is for the
light and the dark theme. The brushes have the same names, with `-` in place of `/`.
"""
import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).parent
OUT = HERE.parent / 'windows/SilentSuite/Look/Tokens.xaml'
TOKENS = json.loads((HERE / 'tokens.json').read_text())
COLOURS = TOKENS['colours']
# Windows calls the dark theme "Default".
THEMES = {'Light': 'light', 'Default': 'dark'}

# Those the app uses besides the ones that the web has as variables.
MORE = '''primary/10 primary/20 primary-text/60 border/50 muted/20 muted/35 success-500 success-500/10 success-500/50
    success-800 amber-400 amber-500 amber-600/40 amber-500/20 red-500 red-500/10 red-600 rose-400 gray-400 accent-600'''.split()
OWN = {
    'open-row': 'border/open',
    'border/50': 'border/grid',
    'selected-day-text': ('accent-800', 'primary-text'),
    'default-star': ('amber-800', 'amber-400'),
    'smoke': 'black/50',
    'banner-warning-text': ('amber-800', 'amber-200'), 'banner-warning-icon': ('amber-600', 'amber-400'),
    'banner-warning-line': 'amber-500/30', 'banner-warning-fill': 'amber-500/10',
    'banner-error-text': ('red-800', 'red-200'), 'banner-error-line': 'red-500/30', 'banner-error-fill': 'red-500/10',
    'banner-note-text': ('blue-800', 'blue-200'), 'banner-note-icon': ('blue-600', 'blue-400'),
    'banner-note-line': 'blue-500/30', 'banner-note-fill': 'blue-500/10',
}

# What WinUI calls the colours in its own controls, for those the app does not draw itself. First the ones
# that it makes most others from, then those that it has resolved before the app can say anything.
ACCENT = '''SystemAccentColor SystemAccentColorLight1 SystemAccentColorLight2 SystemAccentColorLight3
    SystemAccentColorDark1 SystemAccentColorDark2 SystemAccentColorDark3'''.split()
STATES = ['', 'PointerOver', 'Pressed', 'Disabled']
FIELD = ['', 'PointerOver', 'Focused', 'Disabled']
CHECKED = ['Checked', 'CheckedPointerOver', 'CheckedPressed', 'CheckedDisabled']
ITEM = ['', 'PointerOver', 'Pressed', 'Selected', 'SelectedPointerOver', 'SelectedPressed']


def each(name, states, *colours):
    """The last colour is for all states that are left."""
    return {name + state: colours[min(at, len(colours) - 1)] for at, state in enumerate(states)}


WINUI = {
    **dict.fromkeys('''TextFillColorPrimaryBrush SubtleButtonForeground SubtleButtonForegroundPointerOver
        SubtleButtonForegroundPressed'''.split(), 'foreground'),
    **dict.fromkeys('TextFillColorSecondaryBrush TextFillColorTertiaryBrush'.split(), 'muted'),
    'TextFillColorDisabledBrush': 'muted/50',
    'TextOnAccentFillColorPrimaryBrush': 'white',
    **dict.fromkeys('AccentTextFillColorPrimaryBrush AccentTextFillColorSecondaryBrush AccentTextFillColorTertiaryBrush'.split(), 'primary-text'),
    **dict.fromkeys('AccentFillColorDefaultBrush AccentFillColorSecondaryBrush AccentFillColorTertiaryBrush'.split(), 'primary-strong'),
    **dict.fromkeys('DividerStrokeColorDefaultBrush CardStrokeColorDefaultBrush ControlStrokeColorDefaultBrush SurfaceStrokeColorFlyoutBrush'.split(), 'border'),
    'LayerFillColorDefaultBrush': 'background',
    'SystemFillColorCautionBrush': ('amber-800', 'amber-400'),
    # The ring around what has the keyboard, and none inside it.
    **dict.fromkeys('FocusStrokeColorOuterBrush SystemControlFocusVisualPrimaryBrush'.split(), 'focus-ring'),
    **dict.fromkeys('FocusStrokeColorInnerBrush SystemControlFocusVisualSecondaryBrush'.split(), 'black/0'),
    **each('ButtonBackground', STATES, 'black/0', 'surface', 'surface', 'black/0'),
    **each('ButtonForeground', STATES, 'foreground', 'foreground', 'foreground', 'foreground/50'),
    **each('ButtonBorderBrush', STATES, 'border', 'border', 'border', 'border/50'),
    **each('SubtleButtonBackground', STATES, 'black/0', 'surface', 'surface', 'black/0'),
    'SubtleButtonForegroundDisabled': 'foreground/50',
    **each('AccentButtonBackground', STATES, 'primary-strong', 'primary-strong-hover', 'primary-strong-hover', 'primary-strong/50'),
    **each('AccentButtonForeground', STATES, 'white', 'white', 'white', 'white/70'),
    **each('AccentButtonBorderBrush', STATES, 'black/0'),
    **each('ToggleButtonBackground', [*STATES, *CHECKED], 'black/0', 'surface', 'surface', 'black/0', 'primary-strong',
           'primary-strong-hover', 'primary-strong-hover', 'primary-strong/50'),
    **each('ToggleButtonForeground', [*STATES, *CHECKED], 'foreground', 'foreground', 'foreground', 'foreground/50', 'white'),
    **each('ToggleButtonBorderBrush', [*STATES, *CHECKED], 'border', 'border', 'border', 'border/50', 'black/0'),
    **each('HyperlinkButtonForeground', STATES, 'primary-text', 'foreground', 'foreground', 'primary-text/50'),
    **each('HyperlinkButtonBackground', STATES, 'black/0'),
    **each('TextControlBackground', FIELD, 'surface'),
    **each('TextControlForeground', FIELD, 'foreground', 'foreground', 'foreground', 'foreground/50'),
    **each('TextControlBorderBrush', FIELD, 'border', 'border', 'accent-line-500', 'border/50'),
    **each('TextControlPlaceholderForeground', FIELD, 'muted', 'muted', 'muted', 'muted/50'),
    'TextControlSelectionHighlightColor': 'primary-strong',
    **each('ComboBoxBackground', [*STATES, 'Unfocused', 'Focused'], 'surface'),
    **each('ComboBoxBorderBrush', STATES, 'border', 'border', 'border', 'border/50'),
    **each('ComboBoxForeground', [*STATES, 'Focused', 'FocusedPressed'], 'foreground', 'foreground', 'foreground', 'foreground/50', 'foreground'),
    **each('ComboBoxDropDownGlyphForeground', ['', 'Focused', 'FocusedPressed', 'Disabled'], 'muted', 'muted', 'muted', 'muted/50'),
    'ComboBoxDropDownBackground': 'background',
    'ComboBoxDropDownBorderBrush': 'border',
    **each('ComboBoxItemBackground', ITEM, 'black/0', 'surface', 'surface', 'surface'),
    **each('ComboBoxItemForeground', ITEM, 'foreground'),
    'ComboBoxItemPillFillBrush': 'primary-text',
    **each('CheckBoxCheckBackgroundFill', [f'Unchecked{state}' for state in STATES] + CHECKED, 'background', 'background',
           'background', 'background', 'accent-600', 'accent-600', 'accent-600', 'accent-600/50'),
    **each('CheckBoxCheckBackgroundStroke', [f'Unchecked{state}' for state in STATES] + CHECKED, 'muted', 'muted', 'muted',
           'muted/50', 'accent-600', 'accent-600', 'accent-600', 'black/0'),
    **each('CheckBoxCheckGlyphForeground', CHECKED, 'white'),
    **each('CheckBoxForeground', [f'Unchecked{state}' for state in STATES] + CHECKED, 'foreground', 'foreground',
           'foreground', 'foreground/50', 'foreground', 'foreground', 'foreground', 'foreground/50'),
    **each('ListViewItemBackground', ITEM, 'black/0', 'primary/10'),
    **each('ListViewItemForeground', ITEM, 'foreground'),
    'FlyoutPresenterBackground': 'background',
    'FlyoutBorderThemeBrush': 'border',
    **each('CalendarDatePickerBackground', [*STATES, 'Focused'], 'surface'),
    **each('CalendarDatePickerBorderBrush', STATES, 'border'),
    **each('TimePickerButtonBackground', [*STATES, 'Focused'], 'surface'),
    **each('TimePickerButtonBorderBrush', STATES, 'border'),
}


def colour(name, theme, accent='emerald', contrast='normal'):
    name, _, percent = name.partition('/')
    tokens = COLOURS['resolved'][accent][contrast][theme]
    if percent == 'open':
        percent = round(tokens['open-row-alpha'] * 100)
    elif percent == 'grid':
        percent = max(50, tokens['line-alpha-floor'] * 100)
    elif name == 'muted' and percent in ('20', '35') and contrast == 'more':
        percent = TOKENS['scrollbar']['increased_contrast_alpha'] * 100
    palette, _, shade = name.rpartition('-')
    fixed = COLOURS['fixed_palettes_used']
    found = (tokens.get(name)
             or {'white': '#ffffff', 'black': '#000000'}.get(name)
             or (COLOURS['accent_scales'][accent] if palette == 'accent' else fixed.get(palette, {})).get(shade))
    if not isinstance(found, str):
        raise SystemExit(f'there is no colour {name} in tokens.json')
    alpha = f'{round(int(percent) * 2.55):02X}' if percent else 'FF'
    return f'#{alpha}{found[1:].upper()}'


def brushes():
    variables = [name for name, value in COLOURS['resolved']['emerald']['normal']['light'].items() if isinstance(value, str)]
    return {**{name: name for name in [*variables, *MORE]}, **OWN, **WINUI}


def spaced(data):
    """With an absolute start, so that it can follow another path, and with a space between all numbers."""
    parts = re.findall(r'[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)', data)
    if parts[0] == 'm':
        parts[0] = 'M'
        if not parts[3].isalpha():
            parts.insert(3, 'l')
    return ' '.join(parts)


def path(shape):
    """What a shape of an SVG file is as the data of a path."""
    tag = shape['tag']
    if tag == 'path':
        return spaced(shape['d'])
    if tag in ('polyline', 'polygon'):
        return f"M{shape['points']}{'Z' if tag == 'polygon' else ''}"
    size = {key: float(value) for key, value in shape.items() if key not in ('tag', 'fill')}
    if tag == 'line':
        return 'M{x1:g} {y1:g}L{x2:g} {y2:g}'.format(**size)
    if tag == 'circle':
        cx, cy, r = size['cx'], size['cy'], size['r']
        return f'M{cx - r:g} {cy:g}a{r:g} {r:g} 0 1 0 {2 * r:g} 0a{r:g} {r:g} 0 1 0 {-2 * r:g} 0'
    x, y, wide, high, r = (size.get(key, 0) for key in ('x', 'y', 'width', 'height', 'rx'))
    turn = f'a{r:g} {r:g} 0 0 1'
    return (f'M{x + r:g} {y:g}h{wide - 2 * r:g}{turn} {r:g} {r:g}v{high - 2 * r:g}{turn} {-r:g} {r:g}'
            f'h{2 * r - wide:g}{turn} {-r:g} {-r:g}v{2 * r - high:g}{turn} {r:g} {-r:g}z')


def tokens():
    lines = [
        '<!-- Made by native/parity/winui.py from tokens.json. Do not edit. -->',
        '<ResourceDictionary',
        '    xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"',
        '    xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">',
        '  <ResourceDictionary.ThemeDictionaries>',
    ]
    for key, theme in THEMES.items():
        lines.append(f'    <ResourceDictionary x:Key="{key}">')
        lines += [f'      <Color x:Key="{name}">{colour("primary-strong", theme)}</Color>' for name in ACCENT]
        for name, value in brushes().items():
            value = value[list(THEMES).index(key)] if isinstance(value, tuple) else value
            lines.append(f'      <SolidColorBrush x:Key="{name.replace("/", "-")}" Color="{colour(value, theme)}" />')
        lines.append('    </ResourceDictionary>')
    lines.append('  </ResourceDictionary.ThemeDictionaries>')
    lines += [f'  <CornerRadius x:Key="radius-{name}">{value}</CornerRadius>' for name, value in TOKENS['radius'].items()]
    for name, size in TOKENS['type']['sizes'].items():
        name = name.replace('[', '').replace(']', '')
        lines.append(f'  <Style x:Key="{name}" TargetType="TextBlock">')
        lines.append(f'    <Setter Property="FontSize" Value="{size["size"]}" />')
        lines.append('  </Style>')
    icons = {icon['file']: icon['nodes'] for icon in TOKENS['icons']['list'].values()}
    lines += [f'  <x:String x:Key="lucide-{name}">{" ".join(map(path, shapes))}</x:String>'
              for name, shapes in sorted(icons.items())]
    return '\n'.join([*lines, '</ResourceDictionary>', ''])


def palettes():
    """Group WinUI aliases by their full set of colours, not by their default shade."""
    swatches = COLOURS['accent_swatches_in_settings']
    groups = {}
    for key, token in brushes().items():
        values = tuple(colour(token[i] if isinstance(token, tuple) else token, theme, accent, contrast)
                       for accent in swatches for contrast in ('normal', 'more')
                       for i, theme in enumerate(THEMES.values()))
        # Fixed colours (including status icons) already come from Tokens.xaml.
        if values == values[:2] * (len(values) // 2):
            continue
        groups.setdefault(values, []).append(key.replace('/', '-'))
    lines = [
        '// SPDX-License-Identifier: AGPL-3.0-only',
        '// Made by native/parity/winui.py from tokens.json. Do not edit.',
        'namespace SilentSuite;',
        '',
        'internal static class PaletteData',
        '{',
        '    internal static readonly (string Name, string Swatch)[] Accents =',
        '    [',
        *[f'        ("{name}", "{swatch}"),' for name, swatch in swatches.items()],
        '    ];',
        '',
        f'    internal static readonly string[] SystemColors = {json.dumps(ACCENT)};',
        '',
        '    // For each accent: normal light, normal dark, increased light, increased dark.',
        '    internal static readonly (string[] Keys, uint[] Colors)[] Brushes =',
        '    [',
    ]
    for values, keys in groups.items():
        lines.append(f'        ({json.dumps(keys)},')
        lines.append('         [' + ', '.join('0x' + value[1:] for value in values) + ']),')
    return '\n'.join([*lines, '    ];', '}', ''])


def main():
    for path, content in [(OUT, tokens()), (OUT.with_name('PaletteData.cs'), palettes())]:
        if '--check' not in sys.argv:
            path.parent.mkdir(exist_ok=True)
            path.write_text(content)
        elif not path.exists() or path.read_text() != content:
            print(f'not current: {path.name}')
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
