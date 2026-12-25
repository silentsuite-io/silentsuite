# SPDX-License-Identifier: AGPL-3.0-only
"""Puts pictures of the web app and of a native app side by side and measures the difference.

    python3 native/parity/compare.py <web folder> <app folder> <folder for the pairs> [name...]

Pictures with the same name belong together. index.json in the web folder says where each element of
the web page is. For each region it prints how many of its pixels differ visibly, and which elements
stand elsewhere in the app or are not found near their place. It needs nothing but Python.
"""
import json
import pathlib
import struct
import sys
import zlib

# A difference in one colour channel that a person sees. Text is smoothed differently, so its edges differ.
VISIBLE = 40
# How far an element is looked for.
REACH = 4


class Picture:
    """Three bytes for each pixel."""

    def __init__(self, width, height, rows):
        self.width, self.height, self.rows = width, height, rows

    @classmethod
    def read(cls, path):
        data = path.read_bytes()
        at, packed = 8, b''
        while at < len(data):
            length, kind = struct.unpack('>I4s', data[at:at + 8])
            body = data[at + 8:at + 8 + length]
            if kind == b'IHDR':
                width, height, depth, colours, _, _, interlaced = struct.unpack('>IIBBBBB', body)
            elif kind == b'IDAT':
                packed += body
            at += length + 12
        size = {2: 3, 6: 4}.get(colours)
        if depth != 8 or interlaced or not size:
            raise SystemExit(f'{path}: save it as an RGB picture with 8 bits')
        raw, stride = zlib.decompress(packed), width * size
        rows, before = [], bytearray(stride)
        for y in range(height):
            start = y * (stride + 1)
            row = bytearray(raw[start + 1:start + 1 + stride])
            unfilter(raw[start], row, before, size)
            before = row
            rows.append(row if size == 3 else without_alpha(row))
        return cls(width, height, rows)

    def write(self, path):
        def chunk(kind, body):
            return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))
        raw = b''.join(b'\0' + bytes(row) for row in self.rows)
        path.write_bytes(b'\x89PNG\r\n\x1a\n'
                         + chunk(b'IHDR', struct.pack('>IIBBBBB', self.width, self.height, 8, 2, 0, 0, 0))
                         + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


def unfilter(kind, row, before, size):
    if kind == 1:
        for x in range(size, len(row)):
            row[x] = (row[x] + row[x - size]) & 255
    elif kind == 2:
        for x, above in enumerate(before):
            row[x] = (row[x] + above) & 255
    elif kind == 3:
        for x, above in enumerate(before):
            row[x] = (row[x] + ((row[x - size] if x >= size else 0) + above >> 1)) & 255
    elif kind == 4:
        for x, above in enumerate(before):
            left, corner = (row[x - size], before[x - size]) if x >= size else (0, 0)
            guess = left + above - corner
            far = abs(guess - left), abs(guess - above), abs(guess - corner)
            nearest = left if far[0] <= far[1] and far[0] <= far[2] else above if far[1] <= far[2] else corner
            row[x] = (row[x] + nearest) & 255


def without_alpha(row):
    opaque = bytearray(len(row) // 4 * 3)
    for channel in range(3):
        opaque[channel::3] = row[channel::4]
    return opaque


def difference(web, app):
    """The largest difference of the three channels, for each pixel."""
    rows = []
    for ours, theirs in zip(web.rows, app.rows):
        if ours == theirs:
            rows.append(bytes(web.width))
            continue
        apart = [abs(a - b) for a, b in zip(ours, theirs)]
        rows.append(bytes(map(max, apart[0::3], apart[1::3], apart[2::3])))
    return rows


def share(apart, box):
    left, top, right, bottom = box
    seen = sum(value > VISIBLE for row in apart[top:bottom] for value in row[left:right])
    return 100 * seen / max(1, (right - left) * (bottom - top))


def edges(box, picture, spare=0):
    x, y, width, height = box
    left, top = max(spare, int(x)), max(spare, int(y))
    right = min(picture.width - spare, int(x + width + 0.99))
    return left, top, right, min(picture.height - spare, int(y + height + 0.99))


def shift(web, app, box):
    """Where in the app the picture of the element fits best, and how far it is from the same there."""
    left, top, right, bottom = edges(box, web, REACH)
    if right <= left or bottom <= top:
        return 0, 0, 0
    ours = [web.rows[y][left * 3:right * 3] for y in range(top, bottom)]
    best = None
    steps = sorted((abs(dx) + abs(dy), dx, dy) for dx in range(-REACH, REACH + 1) for dy in range(-REACH, REACH + 1))
    for _, dx, dy in steps:
        off = 0
        for at, row in enumerate(ours):
            theirs = app.rows[top + at + dy][(left + dx) * 3:(right + dx) * 3]
            if row != theirs:
                off += sum(abs(a - b) for a, b in zip(row[::2], theirs[::2]))
        if best is None or off < best[0]:
            best = off, dx, dy
    return best[1], best[2], best[0] / max(1, sum(len(row[::2]) for row in ours))


def regions(elements, picture):
    """The sidebar and its parts, the bar above the page, open menus and the page."""
    found, page = [], [0, 0, picture.width, picture.height]
    parts = ['sidebar: calendar and lists', 'sidebar: bottom']
    for number, element in enumerate(elements):
        if element.get('name') == 'Main navigation':
            found.append(('sidebar', element['box']))
            page[0] = element['box'][2]
            blocks = [other['box'] for other in elements if other.get('in') == number and other['tag'] == 'div']
            found += zip(parts if len(blocks) == 2 else parts[1:], blocks)
        elif element['tag'] == 'header':
            found.append(('bar above the page', element['box']))
            page[1] = element['box'][3]
        elif element.get('role') in ('menu', 'dialog'):
            found.append((element['role'], element['box']))
    found.append(('page', [page[0], page[1], picture.width - page[0], picture.height - page[1]]))
    return found


def is_leaf(element):
    return 'text' in element or 'icon' in element


def beside(web, app, apart):
    line = b'\xd0\x30\x30' * 4
    seen = [b''.join(bytes([255 - min(255, 3 * value)]) * 3 for value in row) for row in apart]
    rows = [bytes(ours) + line + bytes(theirs) + line + third for ours, theirs, third in zip(web.rows, app.rows, seen)]
    return Picture(web.width * 3 + 8, web.height, rows)


def compare(entry, web, app):
    apart = difference(web, app)
    lines = []
    for name, box in regions(entry['elements'], web):
        lines.append(f'  {name}: {share(apart, edges(box, web)):.1f} % of the pixels differ')
    menus = [element['box'] for element in entry['elements'] if element.get('role') in ('menu', 'dialog')]
    for element in entry['elements']:
        x, y = element['box'][:2]
        in_shell = x < 240 and entry['elements'][0]['box'][2] or y < 48
        in_menu = any(left <= x <= left + width and top <= y <= top + height for left, top, width, height in menus)
        if not is_leaf(element) or not (in_shell or in_menu):
            continue
        dx, dy, rest = shift(web, app, element['box'])
        name = element.get('text') or element.get('name') or element['icon']
        if (dx, dy) != (0, 0) or rest > 12:
            lines.append(f'    {name}: moved by {dx}, {dy}; rest {rest:.0f}' if rest <= 25 else f'    {name}: not found ({rest:.0f})')
    return apart, lines


def main():
    web_folder, app_folder, out = map(pathlib.Path, sys.argv[1:4])
    index = {entry['file']: entry for entry in json.loads((web_folder / 'index.json').read_text())['pictures']}
    out.mkdir(parents=True, exist_ok=True)
    for path in sorted(app_folder.glob('*.png')):
        entry = index.get(path.name)
        if entry is None or sys.argv[4:] and path.stem not in sys.argv[4:]:
            continue
        web, app = Picture.read(web_folder / path.name), Picture.read(path)
        if (web.width, web.height) != (app.width, app.height):
            raise SystemExit(f'{path.name}: the app is {app.width} x {app.height}, the web {web.width} x {web.height}')
        apart, lines = compare(entry, web, app)
        beside(web, app, apart).write(out / path.name)
        print('\n'.join([path.stem, *lines]))


if __name__ == '__main__':
    main()
