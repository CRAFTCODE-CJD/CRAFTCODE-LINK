// Replace the pinned Electron distribution's application resources before distributing.
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { NtExecutable, NtExecutableResource, Data, Resource } from 'resedit';
const require = createRequire(import.meta.url);
const { readPeFacts, manifestInfo, COPYRIGHT } = require('./pe-metadata.cjs');
export async function brandWindows(file, iconFile, version) {
  const exe = NtExecutable.from(await fs.readFile(file), {ignoreCert:true});
  const resources = NtExecutableResource.from(exe);
  const icons = Data.IconFile.from(await fs.readFile(iconFile)).icons.map(i=>i.data);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  if (!groups.length || !versions.length) throw new Error('Missing Windows icon or version resource (LINK_PE_RESOURCE_MISSING).');
  for (const group of groups) Resource.IconGroupEntry.replaceIconsForResource(resources.entries,group.id,group.lang,icons);
  for (const info of versions) {
    for (const lang of info.getAllLanguagesForStringValues()) {
      info.setProductVersion(version,lang.lang); info.setFileVersion(version,lang.lang);
      // Drop Electron's Squirrel marker and GitHub copyright; keep CRAFTCODE identity.
      try { info.removeStringValue(lang, 'SquirrelAwareVersion'); } catch {}
      info.setStringValues(lang,{ProductName:'CRAFTCODE LINK',FileDescription:'CRAFTCODE LINK',CompanyName:'CRAFTCODE',
        LegalCopyright:COPYRIGHT,OriginalFilename:'CRAFTCODE-LINK.exe',InternalName:'CRAFTCODE LINK'});
    }
    info.outputToResourceEntries(resources.entries);
  }
  // The client must stay asInvoker: elevation is requested only by the
  // explicit HIDMaestro installer UAC step, never by the main application.
  const manifest = manifestInfo(Buffer.from(resources.entries.find(entry => entry.type === 24)?.bin || []).toString('utf8').replace(/^\uFEFF/, ''));
  if (!manifest.asInvoker) throw new Error('CRAFTCODE-LINK.exe manifest must request asInvoker/uiAccess=false (LINK_MANIFEST_LEVEL).');
  resources.outputResource(exe);
  await fs.writeFile(file,Buffer.from(exe.generate()));
  const facts = readPeFacts(file);
  if (!facts.asInvoker) throw new Error('Branded CRAFTCODE-LINK.exe lost asInvoker manifest (LINK_MANIFEST_LEVEL).');
}
