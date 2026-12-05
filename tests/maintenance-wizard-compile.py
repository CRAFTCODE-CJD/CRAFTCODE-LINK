"""Compile the actual NSIS maintenance wizard with an isolated tiny payload.

This verifies the native helper and both setup/uninstall sections compile. The
result is deliberately NOT a usable installer: no registry, installed profile,
shortcuts or running LINK process is touched, and the wizard is never executed.
Run with the Go, NSIS and 7-Zip toolchains already available locally.
"""

import argparse
import hashlib
import json
import os
import pathlib
import subprocess
import tempfile


ROOT = pathlib.Path(__file__).resolve().parents[1]


def nsis_quote(value):
    return '"' + str(value).replace('$', '$$').replace('"', '$\\"') + '"'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--go', default='go')
    parser.add_argument('--makensis', default='makensis')
    parser.add_argument('--7z', dest='seven_zip', default='7z')
    tools = parser.parse_args()
    version = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
    with tempfile.TemporaryDirectory(prefix='link-maintenance-compile-') as name:
        work = pathlib.Path(name)
        helper = work / 'care.exe'
        subprocess.run([
            tools.go, 'build', '-p', '1', '-trimpath', '-buildvcs=false',
            '-ldflags=-s -w', '-o', str(helper), '.'
        ], cwd=ROOT / 'installer/care', env=dict(os.environ, GOOS='windows', GOARCH='amd64',
                                                   CGO_ENABLED='0', GOTOOLCHAIN='local', GOPROXY='off'), check=True)
        synthetic = work / 'compile-only.txt'
        synthetic.write_bytes(b'CRAFTCODE LINK maintenance compile test; not an application.\n')
        include = work / 'files.nsh'
        include.write_text(f'SetOutPath "$R9"\nFile /oname=CRAFTCODE-LINK.exe {nsis_quote(synthetic)}\n', encoding='utf-8-sig')
        output = work / 'not-a-real-setup.exe'
        definitions = {
            'HELPER': helper, 'VERSION': version, 'OUTPUT': output, 'PAYLOAD_NSH': include,
            'REQUIRED_KIB': 4096, 'SIDEBAR_BITMAP': ROOT / 'installer/sidebar.bmp',
            'HEADER_BITMAP': ROOT / 'installer/header.bmp', 'ICON': ROOT / 'src/renderer/assets/craftlink.ico'
        }
        switch = '/' if os.name == 'nt' else '-'
        subprocess.run([
            tools.makensis, f'{switch}V3', *[f'{switch}D{k}={v}' for k, v in definitions.items()],
            str(ROOT / 'installer/setup.nsi')
        ], cwd=ROOT, check=True)
        assert output.read_bytes()[:2] == b'MZ', 'compiler did not produce a Windows executable'
        listing = subprocess.check_output([tools.seven_zip, 'l', '-slt', str(output)], text=True, encoding='utf-8')
        members = [line.removeprefix('Path = ') for line in listing.splitlines() if line.startswith('Path = ')]
        # Check the embedded native helper, not just that makensis exited 0.
        care = next((p for p in members if pathlib.PureWindowsPath(p).name == 'care.exe'), None)
        assert care, 'native helper missing from compiled wizard'
        actual = subprocess.check_output([tools.seven_zip, 'x', '-so', str(output), care], stderr=subprocess.DEVNULL)
        assert hashlib.sha256(actual).digest() == hashlib.sha256(helper.read_bytes()).digest(), 'embedded helper differs'
        payload = next((p for p in members if pathlib.PureWindowsPath(p).name == 'CRAFTCODE-LINK.exe'), None)
        assert payload, 'synthetic payload missing from compiled wizard'
        actual = subprocess.check_output([tools.seven_zip, 'x', '-so', str(output), payload], stderr=subprocess.DEVNULL)
        assert actual == synthetic.read_bytes(), 'synthetic payload bytes differ'
        print('PASS native x64 helper and actual NSIS setup/uninstall sections compiled; embedded helper and synthetic payload verified. Wizard NOT RUN.')


if __name__ == '__main__':
    main()
