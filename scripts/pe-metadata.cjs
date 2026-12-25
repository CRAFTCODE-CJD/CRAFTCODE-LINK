'use strict';

// Shared PE manifest/version-resource helpers for packaging (brand-windows.mjs),
// the packaged-payload audit and tests. Read-only: never modifies binaries.
const fs = require('node:fs');
const { NtExecutable, NtExecutableResource, Resource } = require('resedit');

const MANIFEST_RESOURCE_TYPE = 24;
const PRODUCT = 'CRAFTCODE LINK';
const COMPANY = 'CRAFTCODE';
const COPYRIGHT = 'Copyright (C) 2026 CRAFTCODE';

function manifestInfo(manifest) {
  const text = typeof manifest === 'string' ? manifest : '';
  const level = (text.match(/<requestedExecutionLevel\b[^>]*\blevel="([^"]+)"/) || [])[1] || '';
  const uiAccess = (text.match(/<requestedExecutionLevel\b[^>]*\buiAccess="([^"]+)"/) || [])[1] || '';
  const forbidden = /<(?:requestedExecutionLevel)\b[^>]*\blevel="(?:requireAdministrator|highestAvailable)"/.test(text);
  return {
    hasManifest: text.trim().length > 0,
    executionLevel: level,
    uiAccess,
    forbiddenLevel: forbidden,
    asInvoker: text.trim().length > 0 && level === 'asInvoker' && uiAccess === 'false' && !forbidden,
  };
}

function readPeFacts(file) {
  const exe = NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const manifestEntry = resources.entries.find(entry => entry.type === MANIFEST_RESOURCE_TYPE);
  let manifest = '';
  if (manifestEntry) {
    try { manifest = Buffer.from(manifestEntry.bin).toString('utf8').replace(/^\uFEFF/, ''); } catch { manifest = ''; }
  }
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  const strings = {};
  for (const info of versions) {
    for (const lang of info.getAllLanguagesForStringValues()) {
      const values = info.getStringValues(lang) || {};
      for (const key of Object.keys(values)) if (strings[key] === undefined) strings[key] = values[key];
    }
  }
  let fixed = null;
  try { fixed = versions[0] ? versions[0].fixedInfo : null; } catch { fixed = null; }
  return { file, manifest, ...manifestInfo(manifest), strings, fixed, hasVersionResource: versions.length > 0 };
}

function acceptedVersions(version) {
  const out = new Set();
  if (typeof version !== 'string' || !version) return out;
  out.add(version);
  if (/^\d+\.\d+\.\d+$/.test(version)) out.add(version + '.0');
  if (/^\d+\.\d+\.\d+\.0$/.test(version)) out.add(version.slice(0, -2));
  return out;
}

function validatePeFacts(facts, {
  product = PRODUCT, fileDescription, originalFilename, company = COMPANY, copyright = COPYRIGHT, version,
  requireAsInvoker = true,
} = {}) {
  const errors = [];
  if (!facts || typeof facts !== 'object') return { ok: false, errors: ['PE facts missing'] };
  if (requireAsInvoker && !facts.asInvoker) {
    errors.push(`manifest must request asInvoker/uiAccess=false (got ${facts.executionLevel || 'none'}/${facts.uiAccess || 'none'})`);
  }
  if (!facts.hasVersionResource) errors.push('version resource missing');
  const s = facts.strings || {};
  const expect = (key, value) => {
    if (value !== undefined && s[key] !== value) errors.push(`${key} ${JSON.stringify(s[key] ?? null)} != ${JSON.stringify(value)}`);
  };
  expect('ProductName', product);
  expect('FileDescription', fileDescription);
  expect('CompanyName', company);
  expect('LegalCopyright', copyright);
  expect('OriginalFilename', originalFilename);
  const versions = acceptedVersions(version);
  if (versions.size) {
    if (!versions.has(s.FileVersion)) errors.push(`FileVersion ${JSON.stringify(s.FileVersion ?? null)} not in ${[...versions].join('/')}`);
    if (!versions.has(s.ProductVersion)) errors.push(`ProductVersion ${JSON.stringify(s.ProductVersion ?? null)} not in ${[...versions].join('/')}`);
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  MANIFEST_RESOURCE_TYPE, PRODUCT, COMPANY, COPYRIGHT,
  manifestInfo, readPeFacts, validatePeFacts, acceptedVersions,
};
