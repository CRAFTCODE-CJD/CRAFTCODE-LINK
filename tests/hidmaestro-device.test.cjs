'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

test('offline PnP audit pairs only the wired virtual profile, never grants access or exposes device identities',
  {skip: process.platform !== 'win32'}, context => {
    const args = ['-NoLogo','-NoProfile','-NonInteractive','-Command'];
    const {spawnSync} = require('node:child_process');
    const policy = candidate=>spawnSync(candidate,[...args,'Get-ExecutionPolicy'],{encoding:'utf8', windowsHide:true, timeout:8000});
    const system = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const probe = policy('pwsh.exe');
    const shell = probe.error?.code === 'ENOENT' ? system : 'pwsh.exe';
    const result = shell === system ? policy(system) : probe;
    assert.equal(result.status,0);
    if (/^(Restricted|AllSigned)$/i.test(result.stdout.trim())) return context.skip('Local script execution is restricted');
    // Dot-sourcing loads the classifier, without querying the machine. Even
    // unexpected CIM calls in this test must never access the local inventory.
    const script = String.raw`
      $ErrorActionPreference = 'Stop'
      function Get-CimInstance { throw 'Unexpected inventory' }
      . .\scripts\check-hidmaestro-device.ps1
      function Read-Fixture([string]$token) {
        $base = 'ROOT\VID_045E&PID_028E&IG_00'
        $hid = @{ PNPDeviceID="$base\$token"; HardwareID=@($base, 'ROOT\HIDMaestro')
            ClassGuid='{745A17A0-74D3-11D0-B6FE-00A0C90F57DA}'; ConfigManagerErrorCode=0 }
        $xusb = @{ PNPDeviceID="swd\hidmaestro\$token"; HardwareID=@('Root\Vid_045E&Pid_028E&XI_00','ROOT\HIDMaestroXUSB')
            ClassGuid='{4d36e97d-e325-11ce-bfc1-08002be10318}'; ConfigManagerErrorCode=0 }
        $d = @{ DeviceID=$hid.PNPDeviceID; DriverProviderName='HIDMaestro'; DriverVersion='2.4.2.1345'; InfName='oem12.inf' }
        $x = @{ DeviceID=$xusb.PNPDeviceID; DriverProviderName='HIDMaestro'; DriverVersion='2.4.2.1345'; InfName='hidmaestro_xusb.inf' }
        return @{ Nodes=@($hid,$xusb); Drivers=@($d,$x) }
      }
      $a = Read-Fixture 'fixture-private-a'
      $b = Read-Fixture 'fixture-private-b'
      $both = $a.Drivers + $b.Drivers
      Get-LinkControllerSummary @() @()
      Get-LinkControllerSummary @(@{PNPDeviceID='USB\VID_045E&PID_028E\fixture-private-usb'}) @()
      Get-LinkControllerSummary @($a.Nodes[0]) $both
      Get-LinkControllerSummary @($a.Nodes[1],$b.Nodes[0]) $both
      Get-LinkControllerSummary @a
      Get-LinkControllerSummary ($a.Nodes + $b.Nodes) $both
      Get-LinkControllerSummary ($a.Nodes + $b.Nodes[1]) $both
      Get-LinkControllerSummary $a.Nodes @()
      Get-LinkControllerSummary $a.Nodes ($both + $a.Drivers[1])
      $a.Drivers[0].DriverVersion='2.4.2.1411'
      Get-LinkControllerSummary @a
      $a.Drivers[1].DriverVersion='2.4.2.1411'
      $a.Nodes[0].ConfigManagerErrorCode=22
      Get-LinkControllerSummary @a
      $a.Nodes[0].ConfigManagerErrorCode=0
      $a.Drivers[0].DriverProviderName='Other'
      Get-LinkControllerSummary @a
      $b.Nodes[0].HardwareID=@('ROOT\HIDMaestro')
      Get-LinkControllerSummary @b
    `;
    const raw = execFileSync(shell, [...args,
      '& {' + script + '} | ConvertTo-Json -Compress'], {cwd:path.resolve(__dirname,'..'), encoding:'utf8', windowsHide:true, timeout:15000});
    assert.doesNotMatch(raw,/private|oem|driver|VID_/i);
    const expected = (status,matchingPairs=0)=>({status,matchingPairs,canActivate:false});
    assert.deepEqual(JSON.parse(raw), [
      expected('not-detected'),expected('not-detected'),expected('incomplete'),expected('incomplete'),
      expected('present-unverified',1),expected('present-unverified',2),expected('incomplete',1),
      ...Array.from({length:6},()=>expected('incompatible'))
    ]);
  });
