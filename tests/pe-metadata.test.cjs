'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  manifestInfo, readPeFacts, validatePeFacts, acceptedVersions, PRODUCT, COMPANY, COPYRIGHT,
} = require('../scripts/pe-metadata.cjs');
const { verifyPeMetadata } = require('../scripts/verify-pe-metadata.cjs');

const AS_INVOKER = '<assembly><trustInfo><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>';

test('PE manifest parser accepts only explicit asInvoker/uiAccess=false and rejects elevation levels', () => {
  assert.equal(manifestInfo(AS_INVOKER).asInvoker, true);
  assert.equal(manifestInfo(AS_INVOKER).executionLevel, 'asInvoker');
  assert.equal(manifestInfo(AS_INVOKER).uiAccess, 'false');
  for (const bad of [
    '<requestedExecutionLevel level="requireAdministrator" uiAccess="false"/>',
    '<requestedExecutionLevel level="highestAvailable" uiAccess="false"/>',
    '<requestedExecutionLevel level="asInvoker" uiAccess="true"/>',
    '<requestedExecutionLevel level="asInvoker"/>',
    '',
  ]) {
    const info = manifestInfo('<assembly>' + bad + '</assembly>');
    assert.equal(info.asInvoker, false, bad);
  }
});

test('PE metadata validator requires CRAFTCODE identity, copyright and release version', () => {
  const good = {
    asInvoker: true, executionLevel: 'asInvoker', uiAccess: 'false', hasVersionResource: true,
    strings: {
      ProductName: PRODUCT, FileDescription: 'CRAFTCODE LINK DeviceHost', CompanyName: COMPANY,
      LegalCopyright: COPYRIGHT, OriginalFilename: 'CraftCodeLink.DeviceHost.exe',
      FileVersion: '0.9.1.0', ProductVersion: '0.9.1.0',
    },
  };
  const options = { fileDescription: 'CRAFTCODE LINK DeviceHost', originalFilename: 'CraftCodeLink.DeviceHost.exe', version: '0.9.1' };
  assert.deepEqual(validatePeFacts(good, options), { ok: true, errors: [] });
  assert.deepEqual(validatePeFacts({ ...good, strings: { ...good.strings, FileVersion: '0.9.1', ProductVersion: '0.9.1' } }, options), { ok: true, errors: [] });
  const bad = validatePeFacts({ ...good, asInvoker: false, strings: { ...good.strings, LegalCopyright: 'Copyright (C) 2015 GitHub, Inc. All rights reserved.', CompanyName: 'CraftCodeLink.DeviceHost', FileVersion: '1.0.0.0' } }, options);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some(error => error.includes('asInvoker')));
  assert.ok(bad.errors.some(error => error.includes('LegalCopyright')));
  assert.ok(bad.errors.some(error => error.includes('CompanyName')));
  assert.ok(bad.errors.some(error => error.includes('FileVersion')));
  assert.deepEqual([...acceptedVersions('0.9.1')].sort(), ['0.9.1', '0.9.1.0']);
});

const repoRoot = path.resolve(__dirname, '..');
const deviceHost = path.join(repoRoot, 'bin', 'devicehost', 'CraftCodeLink.DeviceHost.exe');
const installer = path.join(repoRoot, 'bin', 'hidmaestro', 'CraftCodeLink.HIDMaestro.Installer.exe');
const pkgVersion = require('../package.json').version;

test('published DeviceHost and HIDMaestro installer carry asInvoker manifest and CRAFTCODE PE metadata', { skip: !fs.existsSync(deviceHost) || !fs.existsSync(installer) }, () => {
  const device = readPeFacts(deviceHost);
  assert.equal(device.asInvoker, true);
  assert.equal(device.executionLevel, 'asInvoker');
  assert.equal(device.uiAccess, 'false');
  assert.equal(validatePeFacts(device, { fileDescription: 'CRAFTCODE LINK DeviceHost', originalFilename: 'CraftCodeLink.DeviceHost.exe', version: pkgVersion }).ok, true, JSON.stringify(device.strings));
  assert.equal(device.strings.ProductName, PRODUCT);
  assert.equal(device.strings.CompanyName, COMPANY);
  assert.equal(device.strings.LegalCopyright, COPYRIGHT);
  const setup = readPeFacts(installer);
  assert.equal(setup.asInvoker, true);
  assert.equal(validatePeFacts(setup, { fileDescription: 'CRAFTCODE LINK HIDMaestro Installer', originalFilename: 'CraftCodeLink.HIDMaestro.Installer.exe', version: pkgVersion }).ok, true, JSON.stringify(setup.strings));
  // The uninstaller is a PowerShell script, not a PE: verifyPeMetadata checks presence separately.
  const audit = verifyPeMetadata(path.join(repoRoot, 'out', 'missing-fixture'), pkgVersion);
  assert.equal(audit.ok, false);
  assert.ok(audit.checks.filter(check => !check.ok).every(check => check.errors.some(error => error.includes('LINK_PE_FILE_MISSING'))));
});
