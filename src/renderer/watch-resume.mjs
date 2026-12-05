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
export function rememberHostWatch({session,owner,epoch,peer,selected,source,visible,now=Date.now()}){
  const scope=identity(session,owner,epoch);
  if(!scope||!visible||!peer?.sharing||peer.id!==scope.host||peer.slot!==0||selected!==peer.id||source!=='screen')return null;
  return {...scope,slot:peer.slot,expires:now+MAX_RESUME_MS};
}
export function restoreHostWatch(saved,{session,owner,epoch,peer,visible,sources,now=Date.now()}){
  if(!matches(saved,identity(session,owner,epoch))||!visible||now>saved.expires||now<saved.expires-MAX_RESUME_MS||
    peer?.id!==saved.host||peer.slot!==saved.slot||peer.sharing!==true||!Array.isArray(sources))return null;
  // The new authenticated host's validated source list is essential. The
  // browser's default 'screen' lane may still represent a camera until the
  // source is explicitly announced following negotiation.
  const known=sources.find(row=>row.peerId===saved.host&&row.slot===saved.slot);
  return known?.source==='screen'?saved.host:null;
}
