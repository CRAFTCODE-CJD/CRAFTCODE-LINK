// Preserve a deliberate viewing choice only across a short control rejoin
// of the same authenticated direct room. This is not a new subscription to
// another person, device, session or camera. No preference is persisted or
// sent to another room.
const MAX_RESUME_MS=120000;
function identity(session,owner,epoch){
  if(!session?.direct||session.role!=='guest'||session.groupVoice||session.internet||
    !owner||typeof session.mixRoom!=='string'||!session.mixRoom||!session.hostPerson||!session.hostDevice||!session.hostId)return null;
  return {owner,epoch,room:session.mixRoom,person:session.hostPerson,device:session.hostDevice,host:session.hostId};
}
function matches(a,b){return !!a&&!!b&&['owner','epoch','room','person','device','host'].every(key=>a[key]===b[key]);}
function current(saved,{session,owner,epoch,now=Date.now()}){
  return matches(saved,identity(session,owner,epoch))&&now<=saved.expires&&now>=saved.expires-MAX_RESUME_MS;
}
export function rememberHostWatch({session,owner,epoch,peer,selected,source,visible,now=Date.now()}){
  const scope=identity(session,owner,epoch);
  if(!scope||!visible||!peer?.sharing||peer.id!==scope.host||peer.slot!==0||selected!==peer.id||source!=='screen')return null;
  return {...scope,slot:peer.slot,expires:now+MAX_RESUME_MS};
}
// Roster (sharing), validated source list and window visibility can arrive
// in any order. Keep only the host's confirmation for this exact rejoin.
// The default screen lane alone cannot distinguish a screen from a camera.
export function reconcileHostWatch(pending,context){
  const {session,peer,visible,sources,source,selected}=context;
  const saved=pending?.saved;
  if(!current(saved,context)||pending.rejoinedSession!==session||source==='camera'||
     (selected&&selected!==saved.host)||(peer&&(peer.id!==saved.host||peer.slot!==saved.slot)))return null;
  let confirmed=pending.confirmed;
  if(sources!==undefined){
    if(!Array.isArray(sources))return null;
    const row=sources.find(item=>item?.peerId===saved.host||item?.slot===saved.slot);
    if(row&&(row.peerId!==saved.host||row.slot!==saved.slot||row.source!=='screen'))return null;
    confirmed=!!row;
  }
  const restored=confirmed&&visible&&peer?.sharing===true?saved.host:null;
  return {saved,rejoinedSession:session,confirmed,restored};
}
export function restoreHostWatch(saved,context){
  return reconcileHostWatch({saved,rejoinedSession:context.session},context)?.restored??null;
}

// A delegated game host can acquire a different room peer ID and slot.
// Only the main process can correlate them, via its local delegation ID.
export function rememberDelegatedWatch({session,owner,epoch,delegation,peer,selected,source,visible,now=Date.now()}){
  if(!session?.direct||session.role!=='host'||session.groupVoice||session.internet||!session.mixRoom||!owner||
     !delegation?.id||delegation.host!==false||!peer?.sharing||peer.slot===0||peer.id!==delegation.peer||
     !visible||selected!==peer.id||source!=='screen')return null;
  return {saved:{owner,epoch,room:session.mixRoom,delegation:delegation.id,expires:now+MAX_RESUME_MS},rejoinedSession:session};
}

export function reconcileDelegatedWatch(pending,{session,owner,epoch,delegation,peer,selected,source,visible,now=Date.now()}){
  const saved=pending?.saved;
  if(!saved?.delegation||pending.rejoinedSession!==session||session?.role!=='host'||!session.direct||session.groupVoice||session.internet||
     saved.room!==session.mixRoom||owner!==saved.owner||epoch!==saved.epoch||saved.delegation!==delegation?.id||delegation.host!==false||
     now>saved.expires||now<saved.expires-MAX_RESUME_MS||source==='camera'||selected&&selected!==delegation.peer||
     peer&&(peer.id!==delegation.peer||peer.slot===0))return null;
  const restored=delegation.waiting===false&&visible&&peer?.sharing===true&&source==='screen'?peer.id:null;
  return {saved,rejoinedSession:session,restored};
}

// For two guests the room creator only confirms which screen is shared.
// The accepted seat on the independent pair authorizes following a new ID.
export function rememberDirectWatch({session,owner,epoch,direct,selected,peer,source,visible,now=Date.now()}){
  const scope=identity(session,owner,epoch);
  if(!scope||!direct?.grant||!direct.slot||!visible||!peer?.sharing||peer.slot===0||
     direct.peer!==peer.id||selected!==peer.id||source!=='screen')return null;
  return {saved:{...scope,direct:direct.grant,peer:peer.id,seat:direct.slot,expires:now+MAX_RESUME_MS},rejoinedSession:session};
}

export function reconcileDirectWatch(pending,context){
  const {session,direct,peer,selected,visible,linked,source}=context;
  let saved=pending?.saved;
  if(!saved?.direct||!current(saved,context)||session!==pending.rejoinedSession||
     !direct?.grant||saved.seat!==direct.slot||selected&&selected!==direct.peer||
     direct.peer===session.hostId||direct.peer===session.selfId||source==='camera'||
     peer&&(peer.id!==direct.peer||peer.slot===0))return null;
  if(saved.direct!==direct.grant){
    if(direct.resumedFrom!==saved.direct||direct.waiting)return null;
    // A second interruption can occur before the roster or video arrives.
    saved={...saved,direct:direct.grant,peer:direct.peer,renewed:true};
  }
  if(saved.peer!==direct.peer)return null;
  const restored=saved.renewed&&!direct.waiting&&linked&&visible&&peer?.sharing===true&&source==='screen'?peer.id:null;
  return {saved,rejoinedSession:session,restored};
}

// Recovery may reattach an already captured window, never acquire a new one.
export function rememberGuestShare({session,owner,epoch,delegation,sharing,kind,token,track,now=Date.now()}){
  const scope=identity(session,owner,epoch);
  if(!scope||!delegation?.id||delegation.host!==true||delegation.peer!==scope.host||
     !sharing||kind!=='screen'||!token||track?.kind!=='video'||track.readyState!=='live'||track.getSettings?.()?.facingMode)return null;
  return {...scope,delegation:delegation.id,token,track,expires:now+MAX_RESUME_MS};
}

export function guestShareStatus(saved,context){
  const present=rememberGuestShare(context);
  if(!present||!current(saved,context)||saved.delegation!==present.delegation||
     saved.token!==present.token||saved.track!==present.track)return 'stop';
  return context.delegation.waiting===false?'ready':'wait';
}
