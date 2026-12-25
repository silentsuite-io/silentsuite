# SPDX-License-Identifier: AGPL-3.0-only
"""Makes the stylesheets and icons of the Linux app from tokens.json, which holds the web app's values.

    python3 native/parity/gtk.py           writes them
    python3 native/parity/gtk.py --check   fails if a committed file is not what it would write

The template is native/linux/style/app.css. In it, $name is a value from tokens.json:

    $border  $primary/10       a colour of the theme, the second one at 10 %
    $accent-700  $red-600      a shade of the accent or of a fixed palette
    $text-sm                   font-size and line-height of that class
    $radius-lg  $shadow-lg     the numbers alone
    light-dark($a, $b)         the first in the light theme, the second in the dark one
"""
import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).parent
LINUX = HERE.parent / 'linux'
ICONS = LINUX / 'icons'
TOKENS = json.loads((HERE / 'tokens.json').read_text())
COLOURS = TOKENS['colours']
# GTK 4.14 has no variables in stylesheets, so each theme gets a file of its own.
THEMES = ['light', 'dark']
# A part of the app can have one of its own.
TEMPLATES = ['app.css', 'calendar.css']


def rgba(colour, percent):
    red, green, blue = (int(colour[at:at + 2], 16) for at in (1, 3, 5))
    return f'rgba({red},{green},{blue},{int(percent) / 100:g})'


def colour(name, theme):
    tokens = COLOURS['resolved']['emerald']['normal'][theme]
    if name in tokens:
        return tokens[name]
    palette, _, shade = name.rpartition('-')
    shades = COLOURS['accent_scales']['emerald'] if palette == 'accent' else COLOURS['fixed_palettes_used'].get(palette, {})
    return shades.get(shade)


def shadow(name):
    parts = []
    for y, blur, spread, tone in TOKENS['shadow'][name]:
        base, _, alpha = tone.partition(' @ ')
        parts.append(f'0 {y}px {blur}px {spread}px {rgba(base, float(alpha) * 100)}')
    return ', '.join(parts)


def value(name, percent, theme):
    kind, _, rest = name.partition('-')
    if kind == 'text' and name in TOKENS['type']['sizes']:
        size = TOKENS['type']['sizes'][name]
        # GTK rounds half a pixel down the page and the browser up, which a line of 16 comes to.
        line = 15.98 if size['line'] == 16 else size['line']
        return f"font-size: {size['size']}px; line-height: {line}px"
    if kind == 'radius':
        return f"{TOKENS['radius'][rest]}px"
    if kind == 'shadow':
        return shadow(rest)
    found = colour(name, theme)
    if found is None:
        raise SystemExit(f'there is no ${name} in tokens.json')
    return rgba(found, percent) if percent else found


def style(template, theme):
    template = re.sub(r'/\*.*?\*/\n?', '', template, flags=re.S)
    template = re.sub(r'light-dark\(([^,()]*), ([^,()]*)\)', r'\1' if theme == 'light' else r'\2', template)
    text = re.sub(r'\$([\w-]+(?:\[[^\]]+\])?)(?:/(\d+))?', lambda found: value(found[1], found[2], theme), template)
    return f'/* Made by native/parity/gtk.py from the other files here and tokens.json. Do not edit. */\n{text}'


def icon(shapes, is_filled=False):
    """GTK colours the fill of every shape in a symbolic icon, so the lines stay lines only if the
    fill cannot be seen."""
    lines = []
    for shape in shapes:
        sizes = [f'{key}="{value}"' for key, value in shape.items() if key not in ('tag', 'fill')]
        # A dot that the web fills as well.
        sizes += ['fill-opacity="1"'] if 'fill' in shape else []
        lines.append(f"    <{shape['tag']} {' '.join(sizes)}/>")
    fill = '1' if is_filled else '0'
    return '\n'.join([
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">',
        f'  <g fill="#000" fill-opacity="{fill}" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">',
        *lines, '  </g>', '</svg>', ''])


def files():
    template = '\n'.join((LINUX / 'style' / name).read_text() for name in TEMPLATES)
    made = {LINUX / f'style/{theme}.css': style(template, theme) for theme in THEMES}
    icons = {f"lucide-{icon['file']}": icon['nodes'] for icon in TOKENS['icons']['list'].values()}
    names = []
    for name, shapes in sorted(icons.items()):
        names.append(name)
        made[ICONS / f'{name}-symbolic.svg'] = icon(shapes)
    names.append('lucide-star-filled')
    made[ICONS / 'lucide-star-filled-symbolic.svg'] = icon(icons['lucide-star'], is_filled=True)
    listed = '\n'.join(
        f'    <file alias="scalable/actions/{name}-symbolic.svg">{name}-symbolic.svg</file>'
        for name in names)
    made[ICONS / 'icons.gresource.xml'] = (
        '<?xml version="1.0" encoding="UTF-8"?>\n<gresources>\n'
        f'  <gresource prefix="/io/silentsuite/icons">\n{listed}\n'
        '    <file alias="scalable/actions/silentsuite-logo.svg">logo-shield.svg</file>\n'
        '  </gresource>\n</gresources>\n')
    return made


def main():
    made = files()
    left_over = {path for path in ICONS.glob('*.svg') if path not in made}
    if '--check' in sys.argv:
        wrong = [path for path, text in made.items() if not path.exists() or path.read_text() != text]
        for path in [*wrong, *left_over]:
            print(f'not current: {path.relative_to(HERE.parent)}')
        return 1 if wrong or left_over else 0
    ICONS.mkdir(exist_ok=True)
    for path in left_over:
        path.unlink()
    for path, text in made.items():
        path.write_text(text)
    return 0


if __name__ == '__main__':
    sys.exit(main())
