'use strict';
const assert=require('node:assert/strict');

// Keep the real file input, FileList and Electron preload, without opening a
// native picker on a live Windows desktop. Browser QA also exercises cancel.
module.exports=async function pick(page,selector,files,{send=true}={}){
  const [dialog]=await Promise.all([page.waitForEvent('filechooser',{timeout:5000}),page.click(selector)]);
  assert(dialog.isMultiple());
  await dialog.setFiles(files);
  await page.locator('#attachmentDraft:modal').waitFor();
  if(send){
    await page.click('#attachmentDraftSend');
    await page.locator('#attachmentDraft').waitFor({state:'hidden',timeout:45000});
  }
};
