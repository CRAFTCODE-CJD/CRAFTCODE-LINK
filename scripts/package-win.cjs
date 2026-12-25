'use strict';

// Portable packaging without installer, administrator rights, or code signing.
// The official Electron runtime is authenticated against its pinned SHA-256.
// The application may reconnect enabled contact services at launch.
// Downloading runtime and build dependencies is a separate build step.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const appPackage = require(path.join(root, 'package.json'));

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  if (!process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
    throw new Error(`Missing value after ${name}.`);
  }
  return process.argv[index + 1];
}

async function sha256(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function packageError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

// A release can be assembled from an existing Windows build. Refuse stale,
// missing or damaged application files before that build goes into an archive.
async function verifyAppSource(source, packaged) {
  async function compare(relative) {
    const expected = await fsp.readdir(path.join(source, relative), { withFileTypes: true });
    const entries = await fsp.readdir(path.join(packaged, relative), { withFileTypes: true });
    const actual = new Map(entries.map(entry => [entry.name, entry]));
    for (const entry of expected) {
      const name = path.join(relative, entry.name);
      const copy = actual.get(entry.name);
      actual.delete(entry.name);
      if (!copy) throw packageError('LINK_PACKAGE_FILE_MISSING', 'Packaged application file is missing: ' + name);
      if (entry.isDirectory() && copy.isDirectory()) {
        await compare(name);
      } else if (entry.isFile() && copy.isFile()) {
        let original, staged;
        try {
          [original, staged] = await Promise.all([
            fsp.readFile(path.join(source, name)), fsp.readFile(path.join(packaged, name)),
          ]);
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : 'LINK_PACKAGE_FILE_UNREADABLE';
          throw packageError(code, `Packaged application file is blocked or unreadable: ${name} (${code})`);
        }
        if (!original.equals(staged)) throw packageError('LINK_PACKAGE_FILE_DIFFERS', 'Packaged application file differs: ' + name);
      } else throw packageError('LINK_PACKAGE_FILE_TYPE', 'Unexpected application file type: ' + name);
    }
    if (actual.size) throw packageError('LINK_PACKAGE_FILE_UNEXPECTED', 'Unexpected packaged application file: ' + path.join(relative, actual.keys().next().value));
  }
  await compare('');
}

async function copyProductionDependencies(appDirectory,arch) {
  const copied = new Set();
  async function copyDependency(name, parentDirectory) {
    // Packages in this project are trusted, locked build inputs. Resolving from
    // their parent mirrors Node resolution rather than copying devDependencies.
    const scopedRequire = createRequire(path.join(parentDirectory, 'package.json'));
    const packageFile = scopedRequire.resolve.paths(name).map(dir=>path.join(dir,name,'package.json')).find(f=>fs.existsSync(f));
    if(!packageFile)throw packageError('LINK_PACKAGE_DEPENDENCY_MISSING', 'Missing production dependency: '+name);
    const packageDirectory = path.dirname(packageFile);
    const metadata = JSON.parse(await fsp.readFile(packageFile, 'utf8'));
    const key = `${name}@${metadata.version}`;
    if (copied.has(key)) return;
    copied.add(key);
    const destination = path.join(appDirectory, 'node_modules', name);
    if (fs.existsSync(destination)) throw packageError('LINK_PACKAGE_DEPENDENCY_CONFLICT', `Conflicting production dependency versions for ${name}.`);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    await fsp.cp(packageDirectory, destination, {recursive:true,dereference:true,filter(source){
      const parts=path.relative(packageDirectory,source).split(path.sep);
      if(parts.includes('node_modules'))return false;
      const pre=parts.indexOf('prebuilds');
      return pre<0 || !parts[pre+1] || (parts[pre+1]==='win32-'+arch && !source.endsWith('.bare'));
    }});
    for (const childName of Object.keys(metadata.dependencies || {})) await copyDependency(childName, packageDirectory);
  }
  for (const name of Object.keys(appPackage.dependencies || {})) await copyDependency(name, root);
}

// The shipped integrity reader intentionally accepts only hardcoded paths.
// Refuse to package a new library or play module until the source inventory covers it.
async function verifyLibraryInventory(applicationDirectory){
  const known=new Set(require('../src/install-integrity.cjs').integrityComponentNames);
  for(const [folder,pattern] of [['src/library',/\.cjs$/],['src/play',/\.cjs$/],['src',/^capture-[a-z-]+\.cjs$/],
    ['src/renderer',/^(?:library|play(?=[.-])|capture-[a-z-]+).*\.(?:mjs|css)$/]]){
    const files=await fsp.readdir(path.join(applicationDirectory,folder),{recursive:true});
    for(const file of files){
      const name=file.split(path.sep).join('/');
      if(pattern.test(name)&&!known.has('resources/app/'+folder+'/'+name))
        throw packageError('LINK_PACKAGE_INVENTORY_MISSING', 'Source file missing from installation inventory: '+name);
    }
  }
}

// Folder-based self-contained .NET publish (no PublishSingleFile): the
// apphost exe needs its managed DLL, runtimeconfig/deps and the bundled .NET
// runtime beside it. These files are verified before and after copying.
const HIDMAESTRO_PACKAGE_FILES=Object.freeze([
  'CraftCodeLink.HIDMaestro.Installer.exe','CraftCodeLink.HIDMaestro.Installer.dll',
  'CraftCodeLink.HIDMaestro.Installer.runtimeconfig.json','CraftCodeLink.HIDMaestro.Installer.deps.json',
  'HIDMaestro.Core.dll','coreclr.dll','hostfxr.dll','hostpolicy.dll','uninstall-hidmaestro.ps1',
]);
async function copyHidmaestroInstaller(applicationDirectory,sourceDirectory){
  const source=sourceDirectory||path.join(root,'bin','hidmaestro');
  for(const name of HIDMAESTRO_PACKAGE_FILES){
    let stat=null;
    try{stat=await fsp.stat(path.join(source,name));}catch{}
    if(!stat||!stat.isFile()||stat.size<1)
      throw packageError('LINK_PACKAGE_FILE_MISSING', `HIDMaestro installer file missing: bin/hidmaestro/${name}. Run npm run build:hidmaestro first.`);
  }
  const target=path.join(applicationDirectory,'bin','hidmaestro');
  await fsp.mkdir(path.dirname(target),{recursive:true});
  await fsp.cp(source,target,{recursive:true});
  for(const name of HIDMAESTRO_PACKAGE_FILES){
    let stat=null;
    try{stat=await fsp.stat(path.join(target,name));}catch{}
    if(!stat||!stat.isFile()||stat.size<1)throw packageError('LINK_PACKAGE_COPY_FAILED', `HIDMaestro installer copy failed: bin/hidmaestro/${name}`);
  }
  return target;
}

// Bundled self-contained real-backend DeviceHost folder (no single-file).
// `npm run build:devicehost` publishes the apphost exe plus runtime DLLs; the
// app launches resources/app/bin/devicehost/CraftCodeLink.DeviceHost.exe.
const DEVICEHOST_PACKAGE_FILES=Object.freeze([
  'CraftCodeLink.DeviceHost.exe','CraftCodeLink.DeviceHost.dll',
  'CraftCodeLink.DeviceHost.runtimeconfig.json','CraftCodeLink.DeviceHost.deps.json',
  'HIDMaestro.Core.dll','coreclr.dll','hostfxr.dll','hostpolicy.dll',
]);
async function copyDeviceHost(applicationDirectory,sourceDirectory){
  const source=sourceDirectory||path.join(root,'bin','devicehost');
  for(const name of DEVICEHOST_PACKAGE_FILES){
    let stat=null;
    try{stat=await fsp.stat(path.join(source,name));}catch{}
    if(!stat||!stat.isFile()||stat.size<1)
      throw packageError('LINK_PACKAGE_FILE_MISSING', `DeviceHost file missing: bin/devicehost/${name}. Run npm run build:devicehost first.`);
  }
  const target=path.join(applicationDirectory,'bin','devicehost');
  await fsp.mkdir(path.dirname(target),{recursive:true});
  await fsp.cp(source,target,{recursive:true});
  for(const name of DEVICEHOST_PACKAGE_FILES){
    let stat=null;
    try{stat=await fsp.stat(path.join(target,name));}catch{}
    if(!stat||!stat.isFile()||stat.size<1)throw packageError('LINK_PACKAGE_COPY_FAILED', `DeviceHost copy failed: bin/devicehost/${name}`);
  }
  return target;
}

async function main() {
  const version = appPackage.devDependencies.electron;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Electron must be pinned to one exact stable version.');
  const arch = argument('--arch') || 'x64';
  if (!['x64', 'arm64'].includes(arch)) throw new Error('Supported Windows architectures: x64 or arm64.');
  const filename = `electron-v${version}-win32-${arch}.zip`;
  const checksums = require(path.join(root, 'node_modules', 'electron', 'checksums.json'));
  const expectedHash = checksums[filename];
  if (!/^[a-f0-9]{64}$/.test(expectedHash || '')) throw new Error(`No trusted checksum for ${filename}.`);

  let runtimeZip = argument('--runtime-zip');
  if (runtimeZip) runtimeZip = path.resolve(runtimeZip);
  else {
    const { downloadArtifact } = await import('@electron/get');
    process.stdout.write(`Downloading/caching official Electron ${version} for Windows ${arch}...\n`);
    runtimeZip = await downloadArtifact({
      version,
      artifactName: 'electron',
      platform: 'win32',
      arch,
      checksums,
    });
  }
  const actualHash = await sha256(runtimeZip);
  if (actualHash !== expectedHash) throw new Error('Electron ZIP SHA-256 mismatch. Packaging stopped.');
  process.stdout.write(`Electron SHA-256 verified: ${actualHash}\n`);

  const output = argument('--output')
    ? path.resolve(argument('--output'))
    : path.join(root, 'out', `CRAFTCODE-LINK-${appPackage.version}-win-${arch}`);
  if (fs.existsSync(output)) throw new Error(`Output already exists; choose a new --output directory: ${output}`);
  await fsp.mkdir(path.dirname(output), { recursive: true });
  await fsp.mkdir(output);
  const { default: extract } = await import('@electron-internal/extract-zip');
  await extract(runtimeZip, { dir: output });
  await fsp.rename(path.join(output, 'electron.exe'), path.join(output, 'CRAFTCODE-LINK.exe'));
  const { brandWindows } = await import('./brand-windows.mjs');
  await brandWindows(path.join(output,'CRAFTCODE-LINK.exe'),path.join(root,'src/renderer/assets/craftlink.ico'),appPackage.version);
  const applicationDirectory = path.join(output, 'resources', 'app');
  await fsp.mkdir(applicationDirectory, { recursive: true });
  await fsp.cp(path.join(root, 'src'), path.join(applicationDirectory, 'src'), { recursive: true });
  await copyHidmaestroInstaller(applicationDirectory);
  await copyDeviceHost(applicationDirectory);
  require('./build-play.cjs').buildPlay(path.join(applicationDirectory,'bin'),arch);
  require('./build-wgc.cjs').buildWgc(path.join(applicationDirectory,'bin'),arch);
  require('./build-audio.cjs').buildAudio(path.join(applicationDirectory,'bin'),arch);
  require('./build-game.cjs').buildGame(path.join(applicationDirectory,'bin'),arch);
  require('./build-peer-turn.cjs').buildPeerTurn(path.join(applicationDirectory,'bin'),arch);
  require('./build-route-watch.cjs').buildRouteWatch(path.join(applicationDirectory,'bin'),arch);
  const testDirectory = path.join(applicationDirectory, 'tests');
  await fsp.mkdir(testDirectory);
  for (const name of ['qa-main.cjs', 'qa-preload.cjs', 'qa-media.html', 'qa-renderer.mjs', 'rtp-local.cjs', 'rtp-evidence.cjs']) {
    await fsp.copyFile(path.join(root, 'tests', name), path.join(testDirectory, name));
  }
  const runtimePackage = { ...appPackage };
  if(process.argv.includes('--isolated-playtest')){
    if(!argument('--output'))throw Error('Provide a separate test directory.');
    runtimePackage.linkPlaytest=true;
    runtimePackage.productName='CRAFTCODE LINK Playtest';
  }
  delete runtimePackage.devDependencies;
  delete runtimePackage.scripts;
  await fsp.writeFile(path.join(applicationDirectory, 'package.json'), JSON.stringify(runtimePackage, null, 2) + '\n');
  await verifyLibraryInventory(applicationDirectory);
  await copyProductionDependencies(applicationDirectory,arch);
  await require('./third-party-notices.cjs').writeNotices(applicationDirectory,output);
  // The source distribution keeps copies here, and Electron already provides
  // the same notices at the top of the Windows distribution.
  const runtimeNotices = new Set(['Electron-LICENSE.txt', 'LICENSES.chromium.html']);
  await fsp.cp(path.join(root, 'licenses'), path.join(output, 'licenses'), {
    recursive: true,
    filter: source => !runtimeNotices.has(path.basename(source)),
  });
  for (const docName of ['README_RU.md', 'README.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md', 'LICENSE', 'QA_REPORT.md', 'FIRST_START_RU.txt', 'START.cmd', 'TEST-RTP.cmd', 'CHECK-STREAM-AUDIO.cmd', 'WINDOWS_TEST_RU.md', 'FRIENDS_RU.md']) {
    const source = path.join(root, docName);
    // Preserve Electron's own LICENSE instead of overwriting it with ours.
    const targetName = docName === 'LICENSE' ? 'CRAFTCODE-LINK-LICENSE.txt' : docName;
    if (fs.existsSync(source)) await fsp.copyFile(source, path.join(output, targetName));
  }
  await fsp.copyFile(path.join(root, 'tests', 'windows-processes.ps1'), path.join(output, 'CHECK-PROCESSES.ps1'));
  await fsp.copyFile(path.join(root, 'tests', 'windows-game-lan.ps1'), path.join(output, 'CHECK-GAME-LAN.ps1'));
  const manifest = {
    application: 'CRAFTCODE LINK',
    version: appPackage.version,
    platform: 'win32',
    arch,
    electron: version,
    electronRuntimeSHA256: expectedHash,
    integrity: await require('../src/install-integrity.cjs').buildIntegrityManifest(output),
    builtAt: new Date().toISOString(),
    signedByCRAFTCODE: false,
    updateChecks: 'Packaged Windows x64 only: public GitHub release metadata once a day by default after network policy is loaded; adjustable in Help / Updates. Relay-only mode suppresses all GitHub checks. Installer downloads require a user action.',
    servicesByMode: {manual:[],localFriends:['Selected LAN interface only'],directInternet:['HyperDHT (opt-in)','STUN when enabled',...(require('../src/relay-endpoints.json').relays.length?['Build-configured WSS fallback and temporary TURN']:[])],friends: ['Selected XMPP account provider', 'STUN/TURN announced by that provider'] },
    note: 'Windows capture and WAN connectivity require verification on actual user machines.',
  };
  await fsp.writeFile(path.join(output, 'BUILD-INFO.json'), JSON.stringify(manifest, null, 2) + '\n');
  await verifyAppSource(path.join(root, 'src'), path.join(applicationDirectory, 'src'));
  await require('./verify-windows-payload.cjs').verifyWindowsPayload(output,arch);
  const peAudit = require('./verify-pe-metadata.cjs').verifyPeMetadata(output, appPackage.version);
  if (!peAudit.ok) {
    const details = peAudit.checks.filter(check => !check.ok).map(check => `${check.id} (${check.file}): ${check.errors.join('; ')}`).join(' | ');
    throw packageError('LINK_PE_METADATA_INVALID', 'PE metadata/manifest check failed: ' + details);
  }
  process.stdout.write(`PE metadata/manifest audit: PASS (${peAudit.checks.length} artifacts: ${peAudit.checks.map(check => check.id).join(', ')})\n`);
  process.stdout.write(`Portable application ready: ${output}\nRun CRAFTCODE-LINK.exe; Node.js is not required on the receiving computer.\n`);
}

module.exports = { verifyAppSource, copyProductionDependencies, verifyLibraryInventory, copyHidmaestroInstaller, HIDMAESTRO_PACKAGE_FILES, copyDeviceHost, DEVICEHOST_PACKAGE_FILES, packageError };

if (require.main === module) main().catch((error) => {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'LINK_PACKAGE_FAILED';
  process.stderr.write(`Packaging failed (${code}): ${error?.message || error}\n`);
  process.exitCode = 1;
});
