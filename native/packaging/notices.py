#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Writes the licence files for a packed app, and fails if a library in it has no licence text.

It reads what the build really used: `cargo metadata` for the crates, and the file that NuGet writes
for the packages and the .NET runtime.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

LICENCE = re.compile(r'(un)?licen[cs]es?|copying', re.I)
NOTICE = re.compile(r'(un)?licen[cs]es?|copying|copyright|notices?|third[-_ ]?party[-_ ]?notices?', re.I)
SOURCE_CODE = {'.c', '.cc', '.cs', '.go', '.h', '.js', '.json', '.pl', '.py', '.rs', '.sh', '.toml', '.xml'}
# Where a crate has the C code of others, with a licence of its own. `.` is for one that names it in its own.
INSIDE = {'aws-lc-sys': 'aws-lc', 'libsodium-sys': 'libsodium', 'libsqlite3-sys': 'sqlite3', 'ring': '.'}
C_CODE = {'.asm', '.c', '.cc', '.cpp', '.s'}
# For what comes without a text: by the name of the library, a file in `licences`.
SUPPLIED = Path(__file__).parent / 'licences'
# These only build the app and put nothing in it.
BUILD_ONLY = ('microsoft.windows.sdk.buildtools',)


def is_named(path, names):
    """Whether it is `LICENSE`, `LICENSE-MIT`, `license.txt` or a file in `licenses`."""
    word = re.split(r'[-_. ](?!party|notices)', path.name, maxsplit=1, flags=re.I)[0]
    in_folder = re.fullmatch(r'licen[cs]es', path.parent.name, re.I)
    return path.suffix.lower() not in SOURCE_CODE and bool(names.fullmatch(word) or in_folder)


def has_licence(folder, files):
    """Whether one of the files is its own licence, and not that of something further down."""
    def is_own(path):
        above = path.parent
        return above == folder or above.parent == folder and re.fullmatch(r'licen[cs]es', above.name, re.I)
    return any(is_own(path) and is_named(path, LICENCE) for path in files)


def read(path):
    data = path.read_bytes()
    for encoding in ('utf-16',) if data[:2] in (b'\xff\xfe', b'\xfe\xff') else ('utf-8-sig', 'cp1252'):
        try:
            return '\n'.join(line.rstrip() for line in data.decode(encoding).splitlines()).strip()
        except UnicodeDecodeError:
            pass
    sys.exit(f'{path} is not text')


class Notices:
    def __init__(self):
        self.texts = {}
        self.missing = []

    def add(self, name, title, folder):
        """All the texts in the folder of one library."""
        files = [path for path in sorted(folder.rglob('*'))
                 if path.is_file() and is_named(path, NOTICE) and read(path)]
        if not has_licence(folder, files):
            files += self.supplied(name, title)
        inside = INSIDE.get(name)
        if inside and not has_licence(folder / inside, files):
            files += self.supplied(inside, f'{inside} in {title}')
        self.add_files(files, title)

    def add_files(self, files, title):
        for path in files:
            titles = self.texts.setdefault(read(path), [])
            if title not in titles:
                titles.append(title)

    def supplied(self, name, title):
        # `uniffi` is also for `uniffi_core`, `libsecret` for `libsecret-sys`.
        names = [name, re.split('[-_]', name)[0]]
        found = [path for path in (SUPPLIED / f'{one}.txt' for one in names) if path.is_file()][:1]
        if not found:
            self.missing.append(title)
        return found

    def write(self, path):
        if self.missing:
            sys.exit('No licence text:\n' + '\n'.join(sorted(self.missing)))
        parts = ['SilentSuite contains these libraries. Each text applies to those named above it.']
        for text, titles in self.texts.items():
            parts.append('\n'.join(titles) + '\n' + '-' * 80 + '\n' + text)
        print('\n'.join(sorted({title for titles in self.texts.values() for title in titles})))
        path.write_text(('\n\n' + '=' * 80 + '\n').join(parts) + '\n', encoding='utf-8')


def add_crates(notices, manifest, target):
    command = ['cargo', 'metadata', '--locked', '--format-version', '1', '--filter-platform', target,
               '--manifest-path', manifest]
    data = json.loads(subprocess.run(command, check=True, stdout=subprocess.PIPE).stdout)
    packages = {package['id']: package for package in data['packages']}
    nodes = {node['id']: node for node in data['resolve']['nodes']}
    found, left = set(), [data['resolve']['root']]
    while left:
        crate = left.pop()
        if crate in found:
            continue
        found.add(crate)
        for dependency in nodes[crate]['deps']:
            # Not what only builds or tests it.
            if any(kind['kind'] is None for kind in dependency['dep_kinds']):
                left.append(dependency['pkg'])
    crates = [packages[crate] for crate in found]
    for crate in sorted(crates, key=lambda crate: (crate['name'], crate['version'])):
        if crate['name'].startswith('silentsuite-'):
            continue
        name, version = crate['name'], crate['version']
        source = f'https://crates.io/crates/{name}/{version}' if crate['source'] else crate['repository']
        title = f'{name} {version} ({crate["license"]}) {source}'
        folder = Path(crate['manifest_path']).parent
        notices.add(name, title, folder)
        c_code = [path for path in folder.rglob('*') if path.suffix.lower() in C_CODE]
        if name not in INSIDE and any('tests' not in path.relative_to(folder).parts for path in c_code):
            notices.missing.append(f'C code in {title}, which INSIDE does not name')


def add_packages(notices, assets):
    data = json.loads(Path(assets).read_text(encoding='utf-8-sig'))
    packages = {item['path'] for item in data['libraries'].values() if item['type'] == 'package'}
    for framework in data['project']['frameworks'].values():
        # The .NET runtime is not in the list of libraries.
        for item in framework.get('downloadDependencies', []):
            version = item['version'].strip('[]').split(',')[0].strip()
            packages.add(f'{item["name"]}/{version}'.lower())
    for part in ('microsoft.netcore.app.runtime.', 'microsoft.windowsappsdk.winui/'):
        if not any(package.startswith(part) for package in packages):
            sys.exit(f'{part} is in the app, but not in the list of packages')
    # The linker puts them into the core, see native/windows/make-core.ps1.
    runtime = 'Microsoft Visual C++ runtime, from Visual Studio 2026'
    notices.add_files(notices.supplied('microsoft.visual-studio', runtime), runtime)
    runtime = 'Microsoft Universal C runtime, from the Windows SDK'
    notices.add_files(notices.supplied('microsoft.windows.sdk.net.ref', runtime), runtime)
    for package in sorted(packages):
        if package.startswith(BUILD_ONLY):
            continue
        folders = [Path(folder) / package for folder in data['packageFolders']]
        folder = next((folder for folder in folders if folder.is_dir()), None)
        if folder is None:
            sys.exit(f'{package} is not in the NuGet folder')
        name, version = package.split('/')
        notices.add(name, f'{name} {version} https://www.nuget.org/packages/{package}', folder)


def main():
    arguments = argparse.ArgumentParser()
    arguments.add_argument('--source', type=Path, required=True, help='the checkout the app was built from')
    arguments.add_argument('--commit', required=True)
    arguments.add_argument('--crates', nargs=2, required=True, metavar=('MANIFEST', 'TARGET'))
    arguments.add_argument('--packages', metavar='ASSETS', help='project.assets.json')
    arguments.add_argument('--generator', help='what wrote the bindings of the core, with parts of UniFFI in them')
    arguments.add_argument('out', type=Path)
    given = arguments.parse_args()

    notices = Notices()
    add_crates(notices, *given.crates)
    if given.packages:
        add_packages(notices, given.packages)
    if given.generator:
        notices.add_files(notices.supplied('uniffi', given.generator), given.generator)
    notices.write(given.out / 'THIRD-PARTY-NOTICES.txt')

    # The standard library is in each Rust program, with parts of others.
    sysroot = subprocess.run(['rustc', '--print', 'sysroot'], check=True, stdout=subprocess.PIPE, text=True)
    rust = Path(sysroot.stdout.strip()) / 'share/doc/rust/COPYRIGHT-library.html'
    shutil.copyfile(rust, given.out / 'RUST-NOTICES.html')
    for name in ('LICENSE', 'NOTICE'):
        shutil.copyfile(given.source / name, given.out / f'{name}.txt')
    source = f'https://github.com/silentsuite-io/silentsuite/tree/{given.commit}\n'
    (given.out / 'SOURCE.txt').write_text(source, encoding='utf-8')


main()
