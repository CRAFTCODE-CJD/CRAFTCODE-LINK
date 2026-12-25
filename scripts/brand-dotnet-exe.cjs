'use strict';

// Post-publish PE metadata pass for .NET apphost executables. The SDK apphost
// inherits the managed assembly's OriginalFilename/InternalName (*.dll) and
// we normalize them to the actual published .exe while keeping the explicit
// asInvoker manifest untouched. Used by both native publish.ps1 scripts.
const fs = require('node:fs');
const path = require('node:path');
const { NtExecutable, NtExecutableResource, Resource } = require('resedit');
const { readPeFacts, PRODUCT, COMPANY, COPYRIGHT } = require('./pe-metadata.cjs');

function brandDotnetHost(file, {
  product = PRODUCT, description, company = COMPANY, copyright = COPYRIGHT, version,
} = {}) {
  const filename = path.basename(file);
  const before = readPeFacts(file);
  if (!before.asInvoker) throw new Error('Published host manifest must be asInvoker/uiAccess=false (LINK_MANIFEST_LEVEL): ' + filename);
  const exe = NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  if (!versions.length) throw new Error('Missing Windows version resource (LINK_PE_RESOURCE_MISSING): ' + filename);
  for (const info of versions) {
    for (const lang of info.getAllLanguagesForStringValues()) {
      if (version) {
        info.setProductVersion(version, lang.lang);
        info.setFileVersion(version, lang.lang);
      }
      info.setStringValues(lang, {
        ProductName: product,
        FileDescription: description || product,
        CompanyName: company,
        LegalCopyright: copyright,
        OriginalFilename: filename,
        InternalName: filename.replace(/\.exe$/i, ''),
      });
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
  const after = readPeFacts(file);
  if (!after.asInvoker) throw new Error('Branded host lost asInvoker manifest (LINK_MANIFEST_LEVEL): ' + filename);
  if (after.strings.OriginalFilename !== filename) throw new Error('OriginalFilename was not updated (LINK_PE_METADATA_INVALID): ' + filename);
  if (after.strings.ProductName !== product || after.strings.CompanyName !== company || after.strings.LegalCopyright !== copyright) {
    throw new Error('Branded host metadata is incomplete (LINK_PE_METADATA_INVALID): ' + filename);
  }
  return after;
}

if (require.main === module) {
  const [file, description, version] = process.argv.slice(2);
  if (!file || !description) {
    process.stderr.write('Usage: node scripts/brand-dotnet-exe.cjs <exe> <fileDescription> <version>\n');
    process.exitCode = 2;
  } else {
    try {
      const facts = brandDotnetHost(path.resolve(file), { description, version });
      process.stdout.write(`${path.basename(file)}: ProductName=${facts.strings.ProductName} FileDescription=${facts.strings.FileDescription} CompanyName=${facts.strings.CompanyName} OriginalFilename=${facts.strings.OriginalFilename} manifest=${facts.executionLevel}/${facts.uiAccess}\n`);
    } catch (error) {
      process.stderr.write(String(error?.message || error) + '\n');
      process.exitCode = 1;
    }
  }
}

module.exports = { brandDotnetHost };
