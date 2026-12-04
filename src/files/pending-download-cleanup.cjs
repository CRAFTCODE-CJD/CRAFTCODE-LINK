'use strict';
const {PartialJournal}=require('./partial-journal.cjs');
const {tr}=require('../native-language.cjs');

// Only the already verified StorageLocation can supply profile and download
// roots. Neither the renderer nor a peer can choose a target for this action.
// The same journal ownership checks as ordinary application recovery apply.
async function pendingDownloads(location,discard=false){
  const {roots,unverified}=location.partialJournalRoots();
  let count=0,unsafe=unverified;
  for(const root of roots){
    const journal=new PartialJournal(root);
    const state=discard?await journal.discardAll(location.downloadRoots()):await journal.pendingSummary();
    count+=state.pendingDownloads;unsafe||=state.unverifiedPartials;
  }
  return {pendingDownloads:count,unverifiedPartials:unsafe};
}
function unresolved(state){return !!(state.pendingDownloads||state.unverifiedPartials);}
async function eraseProfileAfterCleanup({stop,cleanup,erase,resume}){
  try{
    await stop();
    const state=await cleanup();
    if(unresolved(state))throw Error(tr('Не удалось проверить все незавершённые загрузки. Профиль сохранён. Подключите прежние диски, завершите переносы и повторите очистку в настройках хранилища.'));
  }catch(error){
    // Do not keep a valid local profile offline merely because a previous
    // download disk is unavailable. The explicitly cancelled downloads stay
    // cancelled, and their unresolved receipts remain available for retry.
    try{await resume();}catch{}
    throw error;
  }
  // Only after every precondition succeeds enter the irreversible erase step.
  erase();
}
module.exports={pendingDownloads,unresolved,eraseProfileAfterCleanup};
