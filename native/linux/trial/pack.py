"""Only for the trial on Windows: a folder that starts without the GTK installation."""
import glob, pathlib, shutil, struct, sys

program, gtk, target = map(pathlib.Path, sys.argv[1:4])


def imports(data):
    header = struct.unpack_from('<I', data, 60)[0]
    count, = struct.unpack_from('<H', data, header + 6)
    size, = struct.unpack_from('<H', data, header + 20)
    start = header + 24
    sections = [struct.unpack_from('<8sIIII', data, start + size + 40 * i) for i in range(count)]

    def place(address):
        for _, virtual, begin, raw, offset in sections:
            if begin <= address < begin + max(virtual, raw):
                return address - begin + offset

    for directory, step, field in ((1, 20, 12), (13, 32, 4)):
        address, = struct.unpack_from('<I', data, start + 112 + 8 * directory)
        at = place(address) if address else None
        while at is not None:
            name, = struct.unpack_from('<I', data, at + field)
            if not name:
                break
            begin = place(name)
            yield data[begin:data.index(b'\0', begin)].decode().lower()
            at += step


target.mkdir(parents=True)
shutil.copy(program, target)
have = {path.name.lower(): path for path in (gtk / 'bin').glob('*.dll')}
runtime = {pathlib.Path(path).name.lower(): pathlib.Path(path) for path in glob.glob(
    r'C:\Program Files*\Microsoft Visual Studio\*\*\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT\*.dll')}
seen, system, waiting = {}, set(), [program]
while waiting:
    for name in imports(waiting.pop().read_bytes()):
        source = have.get(name) or runtime.get(name)
        if source is None:
            system.add(name)
        elif name not in seen:
            seen[name] = source
            shutil.copy(source, target)
            waiting.append(source)
for folder in ('share/glib-2.0/schemas', 'share/icons/Adwaita', 'share/icons/hicolor'):
    if (gtk / folder).exists():
        shutil.copytree(gtk / folder, target / folder)
for name, source in sorted(seen.items(), key=lambda item: -item[1].stat().st_size):
    print(f'{source.stat().st_size / 1e6:8.2f} MB  {name}  from {source.parent}')
print('program', round(program.stat().st_size / 1e6, 1), 'MB')
print('from Windows:', ' '.join(sorted(system)))
print('folder', round(sum(p.stat().st_size for p in target.rglob('*') if p.is_file()) / 1e6, 1), 'MB')
