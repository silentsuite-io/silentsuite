# SPDX-License-Identifier: AGPL-3.0-only
"""Puts the app and every library it needs into an app bundle that does not need Homebrew.

    bundle.py <program> <bundle> <identifier> [folder with other builds of the libraries]
"""
import json
import pathlib
import plistlib
import shutil
import subprocess
import sys

program, bundle = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
others = pathlib.Path(sys.argv[4]) if len(sys.argv) > 4 else None
brew = pathlib.Path('/opt/homebrew')
contents = bundle / 'Contents'
frameworks = contents / 'Frameworks'
share = contents / 'Resources/share'
for folder in (contents / 'MacOS', frameworks, share / 'glib-2.0/schemas'):
    folder.mkdir(parents=True)


def run(*command):
    return subprocess.run(command, check=True, capture_output=True, text=True).stdout


def needs(file):
    """What it is linked with, apart from macOS's own."""
    for line in run('otool', '-L', str(file)).splitlines()[1:]:
        name = line.split(' (')[0].strip()
        if not name.startswith(('/usr/lib/', '/System/')):
            yield name


def find(name, used_by):
    if name.startswith('@'):
        leaf = name.split('/', 1)[1]
        places = [used_by.parent / leaf, brew / 'lib' / leaf, *brew.glob(f'opt/*/lib/{leaf}')]
        return next((place.resolve() for place in places if place.exists()), None)
    return pathlib.Path(name).resolve()


copied, formulas, missing = {}, set(), set()


def take(source, target):
    shutil.copy(source, target)
    target.chmod(0o755)
    for name in list(needs(source)):
        leaf = pathlib.Path(name).name
        if leaf == pathlib.Path(source).name:
            continue
        if leaf not in copied:
            found = find(name, pathlib.Path(source))
            if others and (others / leaf).exists():
                found = (others / leaf).resolve()
            if not found or not found.exists():
                missing.add(name)
                continue
            copied[leaf] = found
            if found.is_relative_to(brew / 'Cellar'):
                formulas.add(found.relative_to(brew / 'Cellar').parts[0])
            take(found, frameworks / leaf)
        run('install_name_tool', '-change', name, f'@executable_path/../Frameworks/{leaf}', str(target))
    if target.parent == frameworks:
        run('install_name_tool', '-id', f'@executable_path/../Frameworks/{target.name}', str(target))


take(program, contents / 'MacOS' / program.name)
for schema in (brew / 'share/glib-2.0/schemas').glob('org.gtk.gtk4*.xml'):
    shutil.copy(schema, share / 'glib-2.0/schemas')
run('glib-compile-schemas', str(share / 'glib-2.0/schemas'))
for theme in ('hicolor', 'Adwaita'):
    source = brew / 'share/icons' / theme
    if (source / 'index.theme').exists():
        (share / 'icons' / theme).mkdir(parents=True)
        shutil.copy(source / 'index.theme', share / 'icons' / theme)
    if (source / 'symbolic').exists():
        shutil.copytree(source / 'symbolic', share / 'icons' / theme / 'symbolic')
(contents / 'Info.plist').write_bytes(plistlib.dumps({
    'CFBundleIdentifier': sys.argv[3], 'CFBundleName': bundle.stem, 'CFBundleExecutable': program.name,
    'CFBundlePackageType': 'APPL', 'CFBundleShortVersionString': '0.1.0', 'CFBundleVersion': '1',
    'LSMinimumSystemVersion': '15.0', 'NSHighResolutionCapable': True}))
for library in frameworks.iterdir():
    run('codesign', '--force', '--sign', '-', str(library))
run('codesign', '--force', '--sign', '-', str(bundle))

print('missing:', sorted(missing))
sizes = sorted(((file.stat().st_size, file.name) for file in frameworks.iterdir()), reverse=True)
print(f'{len(sizes)} libraries, {sum(size for size, _ in sizes) / 1e6:.1f} MB')
for size, name in sizes:
    minimum = [line.split()[1] for line in run('otool', '-l', str(frameworks / name)).splitlines() if 'minos' in line]
    print(f'  {size / 1e6:6.2f} MB  {name}  needs macOS {minimum}')
print('program', (contents / 'MacOS' / program.name).stat().st_size / 1e6, 'MB')
if formulas:
    for formula in json.loads(run('brew', 'info', '--json=v2', *sorted(formulas)))['formulae']:
        print(f"  {formula['name']} {formula['versions']['stable']}: {formula['license']}")
