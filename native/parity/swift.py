# SPDX-License-Identifier: AGPL-3.0-only
"""Makes the colours, sizes and icons of the macOS app from tokens.json, which holds the web app's values.

    python3 native/parity/swift.py           writes them
    python3 native/parity/swift.py --check   fails if a committed file is not what it would write
"""
import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).parent
MACOS = HERE.parent / 'macos' / 'SilentSuite'
TOKENS = json.loads((HERE / 'tokens.json').read_text())
COLOURS = TOKENS['colours']
HEAD = '// SPDX-License-Identifier: AGPL-3.0-only\n// Made by native/parity/swift.py from tokens.json. Do not edit.\nimport SwiftUI\n'
WORDS = {'DEFAULT': 'base', '2xl': 'xxl', '3xl': 'xxxl', '0.9375rem': 'px15'}


def name(text):
    """The name in Swift: focus-ring is focusRing, text-[10px] is px10 and 2xl is xxl."""
    text = re.sub(r'^\[?(\d+)px\]?$', r'px\1', text)
    text = WORDS.get(text.strip('[]'), text)
    first, *rest = re.split(r'[-_]', text)
    return first + ''.join(part.capitalize() for part in rest)


def constants(values, kind='CGFloat'):
    return [f'        static let {name(key)}: {kind} = {value}' for key, value in values.items()]


def shadows():
    lines = []
    for key, layers in TOKENS['shadow'].items():
        if key == 'note':
            continue
        parts = []
        for y, blur, spread, tone in layers:
            black, _, alpha = tone.partition(' @ ')
            assert black == '#000000'
            parts.append(f'Shadow(y: {y}, blur: {blur}, spread: {spread}, opacity: {alpha})')
        lines.append(f"        static let {name(key)} = [{', '.join(parts)}]")
    return lines


def look():
    light, dark = (COLOURS['resolved']['emerald']['normal'][theme] for theme in ('light', 'dark'))
    # The others are opacities for the contrast setting, which the app does not have.
    tokens = [key for key, value in light.items() if str(value).startswith('#')]
    palettes = {'accent': COLOURS['accent_scales']['emerald'], **COLOURS['fixed_palettes_used']}
    layout = {key: value for key, value in TOKENS['layout'].items() if isinstance(value, (int, float))}
    lines = [HEAD, '/// What the web app looks like. A colour has a value for the light theme and one for the dark one.', 'enum Look {']
    lines += [f'    static let {name(key)} = Color(light: 0x{light[key][1:]}, dark: 0x{dark[key][1:]})' for key in tokens]
    lines += ['', '    /// The same in both themes.', '    enum Shade {']
    for palette, shades in palettes.items():
        # Black and white have names in SwiftUI.
        if 'DEFAULT' not in shades:
            lines += [f'        static let {palette}{shade} = Color(0x{value[1:]})' for shade, value in shades.items()]
    lines += ['    }', '', '    /// Of the corners.', '    enum Radius {', *constants(TOKENS['radius'])]
    lines += ['    }', '', '    enum Layout {', *constants(layout), '    }', '', '    enum Shadows {', *shadows(), '    }', '}', '']
    sizes = {name(key.removeprefix('text-')): value for key, value in TOKENS['type']['sizes'].items()}
    lines += ['/// The size of a text and the height of its line.', 'enum TextSize: CaseIterable {', f"    case {', '.join(sizes)}", '']
    for part, about in [('size', 'points'), ('line', 'height')]:
        lines += [f'    var {about}: CGFloat {{', '        switch self {']
        lines += [f'        case .{key}: {value[part]}' for key, value in sizes.items()]
        lines += ['        }', '    }', '']
    lines[-1] = '}\n'
    return '\n'.join(lines)


def icons():
    lines = [HEAD, '/// Lucide 0.400.0, the shapes in a square of 24.', 'enum Lucide: String {']
    for icon in sorted({icon['file']: icon for icon in TOKENS['icons']['list'].values()}.values(), key=lambda icon: icon['file']):
        shapes = []
        for shape in icon['nodes']:
            sizes = ' '.join(f"{key}='{value}'" for key, value in shape.items() if key != 'tag')
            shapes.append(f"<{shape['tag']} {sizes}/>")
        word = name(icon['file'])
        word = f'`{word}`' if word == 'repeat' else word
        lines.append(f"    case {word} = \"{''.join(shapes)}\"")
    return '\n'.join([*lines, '}', ''])


def accent():
    """What macOS gives its own controls in the app in place of blue."""
    def part(theme):
        colour = COLOURS['resolved']['emerald']['normal'][theme]['primary-strong']
        red, green, blue = (f'0x{colour[at:at + 2].upper()}' for at in (1, 3, 5))
        return {'color': {'color-space': 'srgb', 'components': {'alpha': '1.000', 'blue': blue, 'green': green, 'red': red}},
                'idiom': 'universal'}
    dark = {'appearances': [{'appearance': 'luminosity', 'value': 'dark'}], **part('dark')}
    return json.dumps({'colors': [part('light'), dark], 'info': {'author': 'xcode', 'version': 1}}, indent=2) + '\n'


def files():
    return {
        MACOS / 'Look.swift': look(),
        MACOS / 'Lucide.swift': icons(),
        MACOS / 'Assets.xcassets' / 'AccentColor.colorset' / 'Contents.json': accent(),
    }


def main():
    made = files()
    if '--check' in sys.argv:
        wrong = [path for path, text in made.items() if not path.exists() or path.read_text() != text]
        for path in wrong:
            print(f'not current: {path.relative_to(HERE.parent)}')
        return 1 if wrong else 0
    for path, text in made.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return 0


if __name__ == '__main__':
    sys.exit(main())
