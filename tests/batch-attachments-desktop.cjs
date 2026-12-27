'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto'),pick=require('./pick-attachments.cjs');

module.exports=async({sender,recipient,owner,scope})=>{
  const files=['level-pack.zip','controls.txt'].map((name,i)=>({name,source:path.join(sender.base,name),bytes:randomBytes(165123+i)}));
  for(const file of files)await fs.writeFile(file.source,file.bytes);
  const dir=path.join(recipient.base,'Downloads');
  const saved=async name=>(await fs.readdir(dir,{recursive:true})).find(f=>path.basename(f)===name);
  if(!owner)await sender.page.click('#'+scope+'Attach summary');
  const paths=files.map(f=>f.source);
  await pick(sender.page,owner?'#groupAttach':'#'+scope+'File',paths,{send:false});
  await sender.page.fill('#attachmentCaption','Карта и управление');
  await sender.page.click('#attachmentDraftSend');
  await sender.page.locator('#attachmentDraft').waitFor({state:'hidden',timeout:30000});
  if(owner){
    for(const {page} of [owner,recipient])if(!await page.locator('#groupShelf').evaluate(el=>el.open))await page.click('#groupShelf summary');
  }
  for(const {name,bytes} of files){
    const row=page=>page.locator(owner?'#groupFiles .group-file':scope==='dm'?'#dmLog article':'#gameHistory article').filter({hasText:name});
    const action=(operation,label)=>owner?row(recipient.page).getByRole('button',{name:label,exact:true}):row(recipient.page).locator('[data-action='+operation+']');
    if(owner){
      const accept=row(owner.page).getByRole('button',{name:'Принять файл',exact:true});
      await accept.waitFor();
      assert.equal(await row(recipient.page).count(),0);
      await accept.click();
    }
    await action('download','Скачать').waitFor();
    assert.equal(await saved(name),undefined);
    await action('download','Скачать').click();
    await action('reveal','Показать в папке').waitFor();
    const relative=await saved(name);
    assert(relative);assert.deepEqual(await fs.readFile(path.join(dir,relative)),bytes);
  }
  console.log('PASS',scope,'Electron multi-select, explicit download, two complete verified files');
};
