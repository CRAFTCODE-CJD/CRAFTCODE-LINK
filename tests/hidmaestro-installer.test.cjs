'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  hidmaestroInstallerPaths, summarizeDriverProbe, backendStatusFromProbe,
  powerShellLiteral, validConsentReference, buildHidmaestroActionScript,
  summarizeHidmaestroOperation, DEVICEHOST_EXE, packagedDeviceHostPaths,
  packagedDeviceHostLaunch, resolveDeviceHostLaunch,
} = require('../src/play/device-host.cjs');
const {playIPC} = require('../src/play/ipc.cjs');
const {
  copyHidmaestroInstaller, HIDMAESTRO_PACKAGE_FILES, copyDeviceHost, DEVICEHOST_PACKAGE_FILES,
} = require('../scripts/package-win.cjs');

const READY_PLAN = {mode: 'plan', readOnly: true, probe: {
  status: 'READY', driverInstalled: true, installedDriverVersion: '2.4.2.2005',
  signatureStatus: 'Trusted', needsInstall: false,
}};
const MISSING_PLAN = {mode: 'plan', readOnly: true, probe: {
  status: 'NEEDS_INSTALL', driverInstalled: false, installedDriverVersion: null,
  signatureStatus: 'NotSigned', needsInstall: true,
}};

test('HIDMaestro installer paths and probe mapping: READY is distinct from runtime AVAILABLE', () => {
  const p = hidmaestroInstallerPaths('C:\\LINK');
  assert.equal(p.installer, path.join('C:\\LINK', 'bin', 'hidmaestro', 'CraftCodeLink.HIDMaestro.Installer.exe'));
  assert.equal(p.uninstaller, path.join('C:\\LINK', 'bin', 'hidmaestro', 'uninstall-hidmaestro.ps1'));
  assert.throws(() => hidmaestroInstallerPaths(''), /appRoot/);
  // READY belongs to the read-only driver probe only. It must never leak into
  // pad/keyboard/mouse, which prove DeviceHost runtime readiness.
  assert.deepEqual(backendStatusFromProbe(READY_PLAN), {driver: 'READY', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE'});
  assert.deepEqual(backendStatusFromProbe(MISSING_PLAN), {driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL'});
  assert.equal(backendStatusFromProbe({probe: {...READY_PLAN.probe, signatureStatus: 'NotSigned'}}).driver, 'DRIVER_SIGNATURE_INVALID');
  assert.equal(backendStatusFromProbe({probe: {...READY_PLAN.probe, status: 'INCOMPATIBLE'}}).driver, 'INCOMPATIBLE');
  assert.equal(backendStatusFromProbe({probe: {...READY_PLAN.probe, status: 'READY', driverInstalled: false}}).driver, 'NEEDS_INSTALL');
  assert.equal(backendStatusFromProbe(null), null);
  assert.equal(summarizeDriverProbe(READY_PLAN).status, 'READY');
  assert.equal(summarizeDriverProbe(READY_PLAN).installedDriverVersion, '2.4.2.2005');
  assert.equal(summarizeDriverProbe({}).status, 'UNKNOWN');
});

test('elevated installer/uninstaller scripts: UAC, strict gates, result path and safe quoting', () => {
  assert.equal(powerShellLiteral("C:\\A B\\x's.ps1"), "'C:\\A B\\x''s.ps1'");
  assert.equal(validConsentReference('link-ui:2026-12-25T12:00:00Z:abc'), true);
  assert.equal(validConsentReference('bad\nref'), false);
  assert.equal(validConsentReference(''), false);
  const installerPath = "C:\\Program Files\\LINK's\\bin\\hidmaestro\\CraftCodeLink.HIDMaestro.Installer.exe";
  const uninstallerPath = 'C:\\Program Files\\LINK\\bin\\hidmaestro\\uninstall-hidmaestro.ps1';
  const resultPath = 'C:\\Users\\Test\\Temp\\link-hidmaestro-123\\result.json';
  const install = buildHidmaestroActionScript({
    action: 'install', installerPath, uninstallerPath,
    consentRef: 'link-ui:2026-12-25T12:00:00Z:abc', resultPath,
    powerShellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  });
  assert.match(install.innerScript, /\$env:HM_INSTALL_VM = '1'/);
  assert.match(install.innerScript, /install --vm-install-approved --consent-ref 'link-ui:2026-12-25T12:00:00Z:abc' --result-path/);
  assert.match(install.innerScript, /LINK''s/);
  assert.match(install.innerScript, /exit \$LASTEXITCODE/);
  assert.match(install.launcherScript, /-Verb RunAs/);
  assert.match(install.launcherScript, /-EncodedCommand/);
  assert.match(install.launcherScript, /exit 1223/);
  assert.match(install.launcherScript, /canceled\|cancelled/);
  assert.doesNotMatch(install.innerScript, /prewarm/i, 'PrewarmGameInputService=false is enforced inside Program.cs, not by a renderer-controlled flag');
  const uninstall = buildHidmaestroActionScript({
    action: 'uninstall', installerPath, uninstallerPath, resultPath,
    powerShellPath: 'powershell.exe',
  });
  assert.match(uninstall.innerScript, /-ExecutionPolicy Bypass -File 'C:\\Program Files\\LINK\\bin\\hidmaestro\\uninstall-hidmaestro\.ps1' -ResultPath/);
  assert.match(uninstall.innerScript, /-NoProfile -NonInteractive/);
  assert.throws(() => buildHidmaestroActionScript({action: 'other', resultPath}), /action/);
  assert.throws(() => buildHidmaestroActionScript({action: 'install', installerPath, consentRef: 'bad\nref', resultPath}), /consentRef/);
  assert.throws(() => buildHidmaestroActionScript({action: 'uninstall', uninstallerPath, resultPath: ''}), /resultPath/);
});

test('operation summaries accept only PASS + PrewarmGameInputService=false + READY probe, and clean uninstall', () => {
  const installPayload = {
    mode: 'install', status: 'PASS', exitCode: 0, prewarmGameInputService: false,
    installOutcome: 'Installed', probeAfter: {status: 'READY'},
    deviations: {gameInputSvc: {changed: false}, gameInputSvcStartRecord: {changed: false}},
  };
  const installed = summarizeHidmaestroOperation({action: 'install', exitCode: 0, result: installPayload, probe: READY_PLAN});
  assert.equal(installed.ok, true);
  assert.equal(installed.code, 'INSTALLED');
  assert.equal(installed.status, 'READY');
  assert.equal(installed.details.prewarmGameInputService, false);
  assert.equal(installed.details.gameInputSvcChanged, false);
  const wrongPrewarm = summarizeHidmaestroOperation({
    action: 'install', exitCode: 0, result: {...installPayload, prewarmGameInputService: true}, probe: READY_PLAN,
  });
  assert.equal(wrongPrewarm.ok, false);
  assert.equal(wrongPrewarm.code, 'INSTALL_FAILED');
  // TD-A06: a GameInputSvc deviation is a refused install, never "INSTALLED".
  const gameInputChanged = summarizeHidmaestroOperation({
    action: 'install', exitCode: 0, probe: READY_PLAN,
    result: {...installPayload, deviations: {gameInputSvc: {changed: true}, gameInputSvcStartRecord: {changed: false}}},
  });
  assert.equal(gameInputChanged.ok, false);
  assert.equal(gameInputChanged.code, 'GAMEINPUT_CHANGED');
  assert.equal(gameInputChanged.details.gameInputSvcChanged, true);
  const startRecordChanged = summarizeHidmaestroOperation({
    action: 'install', exitCode: 0, probe: READY_PLAN,
    result: {...installPayload, deviations: {gameInputSvc: {changed: false}, gameInputSvcStartRecord: {changed: true}}},
  });
  assert.equal(startRecordChanged.ok, false);
  assert.equal(startRecordChanged.code, 'GAMEINPUT_CHANGED');
  const deviationsMissing = summarizeHidmaestroOperation({
    action: 'install', exitCode: 0, probe: READY_PLAN,
    result: {...installPayload, deviations: undefined},
  });
  assert.equal(deviationsMissing.ok, false, 'missing GameInputSvc evidence must not count as INSTALLED');
  const prewarmMissing = summarizeHidmaestroOperation({
    action: 'install', exitCode: 0, result: {...installPayload, prewarmGameInputService: undefined}, probe: READY_PLAN,
  });
  assert.equal(prewarmMissing.ok, false);
  const notReady = summarizeHidmaestroOperation({action: 'install', exitCode: 0, result: installPayload, probe: MISSING_PLAN});
  assert.equal(notReady.ok, false);
  assert.equal(notReady.code, 'INSTALL_FAILED');
  const canceled = summarizeHidmaestroOperation({action: 'install', exitCode: 1223, result: null, probe: MISSING_PLAN});
  assert.equal(canceled.ok, false);
  assert.equal(canceled.code, 'UAC_CANCELLED');
  assert.equal(canceled.status, 'NEEDS_INSTALL');
  const declined = summarizeHidmaestroOperation({action: 'install', exitCode: 2, result: {status: 'REFUSED', statusCode: 'CONSENT_DECLINED'}, probe: MISSING_PLAN});
  assert.equal(declined.code, 'CONSENT_DECLINED');
  const uninstallPayload = {verified: true, errors: [], verificationChecks: {noHidMaestroPhantom: true}};
  const removed = summarizeHidmaestroOperation({action: 'uninstall', exitCode: 0, result: uninstallPayload, probe: MISSING_PLAN});
  assert.equal(removed.ok, true);
  assert.equal(removed.code, 'UNINSTALLED');
  assert.equal(removed.status, 'NEEDS_INSTALL');
  assert.equal(removed.details.verified, true);
  assert.equal(removed.details.errors, 0);
  const stillInstalled = summarizeHidmaestroOperation({action: 'uninstall', exitCode: 0, result: uninstallPayload, probe: READY_PLAN});
  assert.equal(stillInstalled.ok, false);
  assert.equal(stillInstalled.code, 'UNINSTALL_FAILED');
  const uninstallCanceled = summarizeHidmaestroOperation({action: 'uninstall', exitCode: 1223, result: null, probe: READY_PLAN});
  assert.equal(uninstallCanceled.code, 'UAC_CANCELLED');
});

test('playIPC exposes driver-probe/install/uninstall with live backend updates and no device control', async t => {
  let handler, status = {driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL'};
  const calls = [], notes = [];
  const hidmaestro = {
    status: () => ({...status}),
    probe: async () => { calls.push('probe'); status = {driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL'}; return {ok: true, backend: {...status}}; },
    install: async () => { calls.push('install'); status = {driver: 'READY', pad: 'READY', keyboard: 'READY', mouse: 'READY'}; return {ok: true, code: 'INSTALLED', status: 'READY', details: {prewarmGameInputService: false, gameInputSvcChanged: false}}; },
    uninstall: async () => { calls.push('uninstall'); status = {driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL'}; return {ok: true, code: 'UNINSTALLED', status: 'NEEDS_INSTALL', details: {verified: true, errors: 0}}; },
  };
  const adapter = playIPC({
    handle: (_, fn) => { handler = fn; }, route: () => null, now: () => 1, focused: () => true,
    shortcut: {register: () => true, unregister: () => {}}, emit: event => { if (event.snapshot) notes.push(event.snapshot); },
    hidmaestro,
  });
  t.after(() => adapter.reset());
  const before = await handler({op: 'status'});
  assert.equal(before.backend.driver, 'NEEDS_INSTALL');
  const probed = await handler({op: 'driver-probe'});
  assert.equal(calls.at(-1), 'probe');
  assert.equal(probed.backend.driver, 'NEEDS_INSTALL');
  const installed = await handler({op: 'driver-install'});
  assert.equal(calls.at(-1), 'install');
  assert.equal(installed.ok, true);
  assert.equal(installed.backend.driver, 'READY');
  assert.equal(notes.at(-1).backend.driver, 'READY');
  const after = await handler({op: 'status'});
  assert.equal(after.backend.driver, 'READY');
  // A driver being READY never grants legacy input or bypasses the v2/DeviceHost runtime.
  const refused = await handler({op: 'offer', peer: 'guest', mode: 'pad', slot: 1});
  assert.equal(refused, false);
  const removed = await handler({op: 'driver-uninstall'});
  assert.equal(calls.at(-1), 'uninstall');
  assert.equal(removed.ok, true);
  assert.equal(removed.backend.driver, 'NEEDS_INSTALL');
  let noDriverHandler;
  const noDriverAdapter = playIPC({
    handle: (_, fn) => { noDriverHandler = fn; }, route: () => null, now: () => 1, focused: () => true,
    shortcut: {register: () => true, unregister: () => {}}, emit: () => {},
  });
  t.after(() => noDriverAdapter.reset());
  const missing = await noDriverHandler({op: 'driver-probe'});
  assert.equal(missing.code, 'INSTALLER_MISSING');
  assert.equal(missing.backend.driver, 'NEEDS_INSTALL');
});

test('package-win copies the folder-based installer payload and reports code+file when a module is missing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'link-hidmaestro-package-'));
  t.after(() => fs.rm(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const source = path.join(root, 'source'), app = path.join(root, 'app');
  await fs.mkdir(source, {recursive: true});
  await fs.mkdir(app, {recursive: true});
  for (const required of ['CraftCodeLink.HIDMaestro.Installer.exe', 'CraftCodeLink.HIDMaestro.Installer.dll',
    'CraftCodeLink.HIDMaestro.Installer.runtimeconfig.json', 'CraftCodeLink.HIDMaestro.Installer.deps.json',
    'HIDMaestro.Core.dll', 'coreclr.dll', 'hostfxr.dll', 'hostpolicy.dll', 'uninstall-hidmaestro.ps1']) {
    assert.ok(HIDMAESTRO_PACKAGE_FILES.includes(required), 'missing required package file ' + required);
  }
  await assert.rejects(copyHidmaestroInstaller(app, source), error => {
    assert.equal(error.code, 'LINK_PACKAGE_FILE_MISSING');
    assert.match(error.message, /HIDMaestro installer file missing/);
    assert.match(error.message, /bin\/hidmaestro\/CraftCodeLink\.HIDMaestro\.Installer\.exe/);
    return true;
  });
  for (const name of HIDMAESTRO_PACKAGE_FILES) {
    await fs.writeFile(path.join(source, name), name === 'uninstall-hidmaestro.ps1' ? '#requires -Version 5.1\n' : 'MZ synthetic installer');
  }
  const target = await copyHidmaestroInstaller(app, source);
  assert.equal(target, path.join(app, 'bin', 'hidmaestro'));
  for (const name of HIDMAESTRO_PACKAGE_FILES) {
    assert.deepEqual(await fs.readFile(path.join(target, name)), await fs.readFile(path.join(source, name)));
  }
  await fs.unlink(path.join(source, 'CraftCodeLink.HIDMaestro.Installer.runtimeconfig.json'));
  await assert.rejects(copyHidmaestroInstaller(path.join(root, 'app2'), source), error => {
    assert.equal(error.code, 'LINK_PACKAGE_FILE_MISSING');
    assert.match(error.message, /HIDMaestro installer file missing/);
    assert.match(error.message, /CraftCodeLink\.HIDMaestro\.Installer\.runtimeconfig\.json/);
    return true;
  });
});

test('packaged launch always selects bundled self-contained DeviceHost with real backend and elevated-parent opt-in', () => {
  const appRoot = 'C:\\Program Files\\CRAFTCODE LINK\\resources\\app';
  const files = packagedDeviceHostPaths(appRoot);
  assert.equal(files.executable, path.join(appRoot, 'bin', 'devicehost', DEVICEHOST_EXE));
  assert.throws(() => packagedDeviceHostPaths(''), /appRoot/);
  const packagedLaunch = packagedDeviceHostLaunch({ appRoot });
  assert.equal(packagedLaunch.launch.command, files.executable);
  assert.deepEqual(packagedLaunch.launch.args, ['--allow-real-backend', '--lease-ms', '400']);
  assert.equal(packagedLaunch.launch.mode, 'real');

  // A packaged app ignores CRAFTCODE_PLAY_DEVICEHOST_* overrides completely.
  const packaged = resolveDeviceHostLaunch({
    isPackaged: true, platform: 'win32', appRoot,
    env: {
      CRAFTCODE_PLAY_DOTNET: 'C:\\dev\\dotnet.exe', CRAFTCODE_PLAY_DEVICEHOST_DLL: 'C:\\dev\\host.dll',
      CRAFTCODE_PLAY_DEVICEHOST_MODE: 'mock',
    },
  });
  assert.equal(packaged.source, 'packaged');
  assert.equal(packaged.launch.command, files.executable);
  assert.deepEqual(packaged.launch.args, ['--allow-real-backend', '--lease-ms', '400']);
  assert.equal(packaged.allowMock, false);
  assert.equal(packaged.supervisorOptions.allowElevatedParent, true, 'elevated LINK may launch the real backend host');
  assert.equal(packaged.supervisorOptions.allowMock, undefined);

  // Non-Windows packaged builds stay on the honest unavailable backend.
  assert.equal(resolveDeviceHostLaunch({ isPackaged: true, platform: 'linux', appRoot }).launch, null);
  assert.equal(resolveDeviceHostLaunch({ isPackaged: true, platform: 'win32', appRoot: '' }).launch, null);

  // Dev checkout: explicit env only; real backend opts in to elevated parent too.
  const devMock = resolveDeviceHostLaunch({
    isPackaged: false, platform: 'win32', appRoot,
    env: { CRAFTCODE_PLAY_DOTNET: 'C:\\dev\\dotnet.exe', CRAFTCODE_PLAY_DEVICEHOST_DLL: 'C:\\dev\\host.dll', CRAFTCODE_PLAY_DEVICEHOST_MODE: 'mock' },
  });
  assert.equal(devMock.source, 'dev-env');
  assert.equal(devMock.launch.command, 'C:\\dev\\dotnet.exe');
  assert.deepEqual(devMock.launch.args, ['C:\\dev\\host.dll', '--mock', '--lease-ms', '400']);
  assert.equal(devMock.allowMock, true);
  assert.equal(devMock.supervisorOptions.allowMock, true);
  const devReal = resolveDeviceHostLaunch({
    isPackaged: false, platform: 'win32', appRoot,
    env: { CRAFTCODE_PLAY_DOTNET: 'C:\\dev\\dotnet.exe', CRAFTCODE_PLAY_DEVICEHOST_DLL: 'C:\\dev\\host.dll', CRAFTCODE_PLAY_DEVICEHOST_MODE: 'real' },
  });
  assert.equal(devReal.source, 'dev-env');
  assert.equal(devReal.allowMock, false);
  assert.deepEqual(devReal.launch.args, ['C:\\dev\\host.dll', '--allow-real-backend', '--lease-ms', '400']);
  assert.equal(devReal.supervisorOptions.allowElevatedParent, true);
  assert.equal(resolveDeviceHostLaunch({ isPackaged: false, platform: 'win32', appRoot, env: {} }).launch, null);
  assert.equal(resolveDeviceHostLaunch({
    isPackaged: false, platform: 'win32', appRoot,
    env: { CRAFTCODE_PLAY_DOTNET: 'dotnet', CRAFTCODE_PLAY_DEVICEHOST_DLL: 'host.dll', CRAFTCODE_PLAY_DEVICEHOST_MODE: 'other' },
  }).launch, null);
});

test('package-win copies the folder-based DeviceHost payload and reports code+file when a runtime module is missing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'link-devicehost-package-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = path.join(root, 'source'), app = path.join(root, 'app');
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(app, { recursive: true });
  for (const required of ['CraftCodeLink.DeviceHost.exe', 'CraftCodeLink.DeviceHost.dll',
    'CraftCodeLink.DeviceHost.runtimeconfig.json', 'CraftCodeLink.DeviceHost.deps.json',
    'HIDMaestro.Core.dll', 'coreclr.dll', 'hostfxr.dll', 'hostpolicy.dll']) {
    assert.ok(DEVICEHOST_PACKAGE_FILES.includes(required), 'missing required DeviceHost package file ' + required);
  }
  await assert.rejects(copyDeviceHost(app, source), error => {
    assert.equal(error.code, 'LINK_PACKAGE_FILE_MISSING');
    assert.match(error.message, /DeviceHost file missing/);
    assert.match(error.message, /bin\/devicehost\/CraftCodeLink\.DeviceHost\.exe/);
    return true;
  });
  for (const name of DEVICEHOST_PACKAGE_FILES) {
    await fs.writeFile(path.join(source, name), name === DEVICEHOST_EXE ? 'MZ synthetic devicehost' : 'synthetic runtime module ' + name);
  }
  const target = await copyDeviceHost(app, source);
  assert.equal(target, path.join(app, 'bin', 'devicehost'));
  assert.equal(path.join(target, DEVICEHOST_EXE), path.join(app, 'bin', 'devicehost', 'CraftCodeLink.DeviceHost.exe'));
  for (const name of DEVICEHOST_PACKAGE_FILES) {
    assert.deepEqual(await fs.readFile(path.join(target, name)), await fs.readFile(path.join(source, name)));
  }
  await fs.unlink(path.join(source, 'hostfxr.dll'));
  await assert.rejects(copyDeviceHost(path.join(root, 'app2'), source), error => {
    assert.equal(error.code, 'LINK_PACKAGE_FILE_MISSING');
    assert.match(error.message, /DeviceHost file missing/);
    assert.match(error.message, /hostfxr\.dll/);
    return true;
  });
});

test('uninstaller never removes physical Xbox HID children, stops packaged DeviceHost and fails on enumeration errors', async () => {
  const script = await fs.readFile(path.join(__dirname, '..', 'native', 'virtual-input', 'hidmaestro-installer', 'uninstall-hidmaestro.ps1'), 'utf8');
  // Root-owned HIDMaestro patterns only: ROOT\VID_045E... for the virtual Xbox
  // pad, never HID\VID_045E... (real Xbox controllers use that prefix too).
  const rootFn = script.slice(script.indexOf('function Test-HmRootInstanceId'), script.indexOf('function Get-HmParentInstanceId'));
  assert.ok(rootFn.length > 0);
  assert.doesNotMatch(rootFn, /HID\\+VID_045E/, 'HID\\VID_045E... must not be treated as HIDMaestro-owned by instance id alone');
  assert.match(rootFn, /\^ROOT\\+VID_045E&PID_\(028E\|0291\|0719\)&IG_00/);
  // HID\VID_045E... children are accepted only with a HIDMaestro-owned parent.
  const idFn = script.slice(script.indexOf('function Test-HmInstanceId'), script.indexOf('function Get-HmHostProcesses'));
  assert.match(idFn, /HID\\+VID_045E&PID_\(028E\|0291\|0719\)&IG_00/);
  assert.match(idFn, /Get-HmParentInstanceId/);
  assert.match(idFn, /Test-HmRootInstanceId \$ParentId/);
  assert.match(script, /DEVPKEY_Device_Parent/);
  // Packaged apphost as well as dotnet ...dll is detected and stopped.
  const procFn = script.slice(script.indexOf('function Get-HmHostProcesses'), script.indexOf('function Get-HmPublishedNames'));
  assert.match(procFn, /CraftCodeLink\\\.DeviceHost\\\.dll/);
  assert.match(procFn, /CraftCodeLink\\\.DeviceHost\\\.exe/);
  assert.match(script, /\$ourHostProcs = @\(Get-HmHostProcesses\)/);
  assert.match(script, /\$leftoverHost = @\(Get-HmHostProcesses/);
  // Enumeration failures must fail verification instead of looking like "clean".
  assert.match(script, /pnputil-enum-drivers-failed/);
  assert.match(script, /device-enumeration-failed/);
  assert.match(script, /cert-store-read-failed/);
  assert.match(script, /registry-enum-failed/);
  assert.match(script, /noEnumerationErrors\s*=\s*\(\$enumErrors\.Count -eq 0\)/);
  assert.match(script, /\(\$enumErrors\.Count -eq 0\)/);
  assert.match(script, /\$result\.errors \+= \$enumErrors/);
});

test('elevated installer scripts verify installer/uninstaller SHA-256 before running (INTEGRITY_MISMATCH)', async () => {
  const {buildHidmaestroActionScript, summarizeHidmaestroOperation, sha256File} = require('../src/play/device-host.cjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'link-hm-hash-'));
  try {
    const installer = path.join(dir, 'installer.exe');
    const uninstaller = path.join(dir, 'uninstall.ps1');
    await fs.writeFile(installer, 'MZ synthetic installer bytes');
    await fs.writeFile(uninstaller, '# uninstaller bytes\n');
    const ih = sha256File(installer), uh = sha256File(uninstaller);
    assert.match(ih, /^[a-f0-9]{64}$/);
    assert.match(uh, /^[a-f0-9]{64}$/);
    const inst = buildHidmaestroActionScript({action: 'install', installerPath: installer, uninstallerPath: uninstaller,
      consentRef: 'ref-1', resultPath: path.join(dir, 'r.json')});
    assert.match(inst.innerScript, new RegExp(`\\$expectedSha = '${ih}'`), 'hash computed from installer file');
    assert.match(inst.innerScript, /Get-FileHash -LiteralPath '.*installer\.exe' -Algorithm SHA256/);
    assert.match(inst.innerScript, /INTEGRITY_MISMATCH/);
    assert.match(inst.innerScript, /exit 21/);
    const un = buildHidmaestroActionScript({action: 'uninstall', installerPath: installer, uninstallerPath: uninstaller,
      consentRef: 'ref-1', resultPath: path.join(dir, 'r2.json')});
    assert.match(un.innerScript, new RegExp(`\\$expectedSha = '${uh}'`), 'hash computed from uninstaller file');
    assert.match(un.innerScript, /uninstall\.ps1' -Algorithm SHA256/);
    assert.ok(un.innerScript.indexOf('INTEGRITY_MISMATCH') < un.innerScript.indexOf('-File '), 'hash check runs before the uninstaller');
    const mismatch = summarizeHidmaestroOperation({action: 'install', exitCode: 21, result: null, probe: MISSING_PLAN});
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'INTEGRITY_MISMATCH');
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});
