'use strict';

// SmartScreen/reputation pre-signing audit: verify that the packaged client is
// asInvoker and that every PE artifact carries the CRAFTCODE product identity,
// file description, copyright and release version. Read-only.
const fs = require('node:fs');
const path = require('node:path');
const { readPeFacts, validatePeFacts, PRODUCT, COMPANY, COPYRIGHT } = require('./pe-metadata.cjs');

const PE_TARGETS = Object.freeze([
  {
    id: 'client', file: 'CRAFTCODE-LINK.exe',
    expect: { fileDescription: 'CRAFTCODE LINK', originalFilename: 'CRAFTCODE-LINK.exe', requireAsInvoker: true },
  },
  {
    id: 'devicehost', file: 'resources/app/bin/devicehost/CraftCodeLink.DeviceHost.exe',
    expect: { fileDescription: 'CRAFTCODE LINK DeviceHost', originalFilename: 'CraftCodeLink.DeviceHost.exe', requireAsInvoker: true },
  },
  {
    id: 'hidmaestro-installer', file: 'resources/app/bin/hidmaestro/CraftCodeLink.HIDMaestro.Installer.exe',
    expect: { fileDescription: 'CRAFTCODE LINK HIDMaestro Installer', originalFilename: 'CraftCodeLink.HIDMaestro.Installer.exe', requireAsInvoker: true },
  },
]);

function verifyPeMetadata(root, version, { extraFiles = [] } = {}) {
  const checks = [];
  for (const target of PE_TARGETS) {
    const full = path.join(root, target.file);
    if (!fs.existsSync(full)) {
      checks.push({ id: target.id, file: target.file, ok: false, errors: ['missing file (LINK_PE_FILE_MISSING)'] });
      continue;
    }
    let facts;
    try { facts = readPeFacts(full); } catch (error) {
      checks.push({ id: target.id, file: target.file, ok: false, errors: ['unreadable PE (LINK_PE_UNREADABLE): ' + String(error?.message || error).slice(0, 120)] });
      continue;
    }
    const verdict = validatePeFacts(facts, { product: PRODUCT, company: COMPANY, copyright: COPYRIGHT, version, ...target.expect });
    checks.push({
      id: target.id, file: target.file, ok: verdict.ok, errors: verdict.errors,
      executionLevel: facts.executionLevel, uiAccess: facts.uiAccess,
      manifest: facts.hasManifest, asInvoker: facts.asInvoker,
      productName: facts.strings.ProductName || null, fileDescription: facts.strings.FileDescription || null,
      companyName: facts.strings.CompanyName || null, legalCopyright: facts.strings.LegalCopyright || null,
      originalFilename: facts.strings.OriginalFilename || null,
      fileVersion: facts.strings.FileVersion || null, productVersion: facts.strings.ProductVersion || null,
    });
  }
  // Non-PE artifacts shipped beside the installer still need an explicit presence check.
  const ps1 = path.join(root, 'resources/app/bin/hidmaestro/uninstall-hidmaestro.ps1');
  const ps1Ok = fs.existsSync(ps1) && fs.statSync(ps1).isFile() && fs.statSync(ps1).size > 0;
  checks.push({
    id: 'hidmaestro-uninstaller', file: 'resources/app/bin/hidmaestro/uninstall-hidmaestro.ps1',
    kind: 'powershell', ok: ps1Ok, errors: ps1Ok ? [] : ['missing file (LINK_PE_FILE_MISSING)'],
  });
  for (const relative of extraFiles) {
    const full = path.join(root, relative);
    const ok = fs.existsSync(full) && fs.statSync(full).isFile() && fs.statSync(full).size > 0;
    checks.push({ id: path.basename(relative), file: relative, kind: 'payload', ok, errors: ok ? [] : ['missing file (LINK_PE_FILE_MISSING)'] });
  }
  return { ok: checks.every(check => check.ok), checks };
}

function formatReport(report) {
  const lines = [];
  for (const check of report.checks) {
    const status = check.ok ? 'PASS' : 'FAIL';
    if (check.kind === 'powershell' || check.kind === 'payload') {
      lines.push(`${status} ${check.id} ${check.file}${check.ok ? '' : ' :: ' + check.errors.join('; ')}`);
      continue;
    }
    lines.push(`${status} ${check.id} ${check.file} :: manifest=${check.manifest ? `${check.executionLevel}/${check.uiAccess}` : 'none'} asInvoker=${check.asInvoker}`);
    lines.push(`     ProductName=${JSON.stringify(check.productName)} FileDescription=${JSON.stringify(check.fileDescription)} CompanyName=${JSON.stringify(check.companyName)}`);
    lines.push(`     LegalCopyright=${JSON.stringify(check.legalCopyright)} OriginalFilename=${JSON.stringify(check.originalFilename)} FileVersion=${JSON.stringify(check.fileVersion)} ProductVersion=${JSON.stringify(check.productVersion)}`);
    if (!check.ok) lines.push('     errors: ' + check.errors.join('; '));
  }
  lines.push(report.ok ? 'PE metadata/manifest audit: PASS' : 'PE metadata/manifest audit: FAIL');
  return lines.join('\n');
}

function main() {
  const root = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : null;
  if (!root) throw Error('Usage: node scripts/verify-pe-metadata.cjs <packaged-output-root> [--json]');
  const packageFile = path.join(root, 'resources/app/package.json');
  const repoPackage = path.join(__dirname, '..', 'package.json');
  const version = JSON.parse(fs.readFileSync(fs.existsSync(packageFile) ? packageFile : repoPackage, 'utf8')).version;
  const report = verifyPeMetadata(root, version);
  if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else process.stdout.write(formatReport(report) + '\n');
  if (!report.ok) process.exitCode = 1;
}

module.exports = { PE_TARGETS, verifyPeMetadata, formatReport };
if (require.main === module) {
  try { main(); } catch (error) { process.stderr.write(String(error?.message || error) + '\n'); process.exitCode = 1; }
}
