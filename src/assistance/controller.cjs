'use strict';
const {outgoingEdits}=require('./document.cjs');

const empty=()=>({state:'unavailable',ticket:'',name:'',peer:''});

// A room action can ask to open our isolated sheet. Only that sheet can
// accept, grant or send a bounded edit. No generic input device or OS target.
function boardController({current,show,lang,notify}){
  let active=null,pending=false,prior='';
  const status=()=>current()?.status()||empty();

  function end(item){
    if(!item||active!==item)return;
    active=null;
    item.closed=true;
    item.signature=null;
    item.preview=null;
    const invalidate=item.invalidate;
    item.invalidate=null;
    try{invalidate?.();}finally{
      try{item.channel?.dispose();}finally{
        item.service.cancel(item.ticket);
        item.frame?.close();
        changed();
      }
    }
  }

  function publish(item){
    const c=item.channel;
    if(!c||!item.frame.focused())return end(item);
    const ready=c.ready();
    let phase=c.state().phase;
    if(phase==='closed')return end(item);
    if(phase==='idle'&&item.asked)return end(item);
    if(ready&&phase==='idle'&&item.role==='owner'){
      // The local owner explicitly pressed Invite. This is just an offer.
      if(!c.requestLocal())return end(item);
      item.asked=true;
      phase=c.state().phase;
    }
    if(phase!=='idle')item.asked=true;
    if(phase==='idle')phase='connecting';
    const doc=phase!=='agreed'?null:item.role==='owner'?c.viewLocal():item.preview.preview();
    const signature=JSON.stringify([phase,doc]);
    if(item.signature===signature||active!==item)return;
    item.signature=signature;
    item.phase=phase;
    item.invitation=c.invitation();
    if(phase!=='connecting'&&!item.invitation)return end(item);
    item.frame.paint({lang:lang(),name:item.name,role:item.role,phase,
      revision:++item.revision,document:doc});
  }

  function refresh(){
    const item=active;
    try{
      const s=status();
      const key=s.state+' '+s.ticket;
      if(prior!==key){prior=key;notify();}
      if(!item)return;
      if(current()!==item.service||s.ticket!==item.ticket||s.name!==item.name||
          s.state!==(item.channel?'open':item.initial))return end(item);
      if(item.channel)publish(item);
    }catch{end(item);}
  }

  function changed(){
    // The transport can synchronously close during a local action.
    if(!pending){
      pending=true;
      queueMicrotask(()=>{pending=false;refresh();});
    }
  }

  function handle(item,op,revision,args){
    if(item!==active)return;
    if(op==='stop'||!item.frame.focused())return end(item);
    if(!item.channel){
      if(op!=='ready'||revision!==0||args.length)return end(item);
      const session=Symbol();
      if(current()!==item.service||status().ticket!==item.ticket)return end(item);
      item.channel=item.service.open(item.ticket,{
        readLocal:selection=>{
          if(active!==item||current()!==item.service||!item.frame.focused())return null;
          // The validated peer's window enforces focus on the other end.
          // Its close signal or a lost heartbeat disposes this grant.
          return {...selection,session,kind:'window',focused:true,peerFocused:true,
            sharing:true,system:false,sensitive:false};
        },
        onInvalidate(fn){item.invalidate=fn;return ()=>{item.invalidate=null;};}
      });
      if(!item.channel)return end(item);
      return refresh();
    }
    refresh();
    if(active!==item||item.revision!==revision)return;
    const {role,phase,invitation,channel}=item;
    let ok=false;
    if(role==='owner'&&op==='confirm'&&phase==='awaiting-owner'&&!args.length){
      ok=channel.confirmLocal(invitation);
    }else if(role==='helper'){
      if(op==='accept'&&phase==='awaiting-peer'&&!args.length)ok=channel.replyLocal(invitation,true);
      if(phase==='agreed'&&['point','line','append'].includes(op)&&item.preview(op,...args)){
        ok=channel.editLocal(invitation,op,...args);
      }
    }
    if(!ok)return end(item);
    item.signature=null;
    refresh();
  }

  function command(input){
    if(!input||typeof input!=='object'||Array.isArray(input))return empty();
    const {op,ticket}=input;
    if(op==='status'&&Object.keys(input).length===1)return status();
    if(typeof ticket!=='string'||!ticket||ticket.length>128||Object.keys(input).length!==2)return empty();
    const service=current(),s=service?.status();
    if(!s||s.ticket!==ticket)return empty();
    if(op==='cancel'&&['outgoing','incoming','open'].includes(s.state)){
      if(active?.ticket===ticket)end(active);
      else service.cancel(ticket);
      return status();
    }
    if(active||!(op==='invite'&&s.state==='idle'||op==='join'&&s.state==='incoming'))return empty();
    if(op==='invite'&&!service.invite(ticket))return empty();
    const next=service.status(),initial=op==='invite'?'outgoing':'incoming';
    if(next.state!==initial||s.peer!==next.peer||next.name!==s.name){
      if(next.state==='outgoing')service.cancel(next.ticket);
      return empty();
    }
    const item={service,initial,name:s.name,ticket:next.ticket,role:op==='invite'?'owner':'helper',
      preview:outgoingEdits(),revision:0,asked:false,channel:null,closed:false};
    active=item;
    try{
      item.frame=show({
        invalidate:()=>end(item),
        message:(op,revision,...args)=>{
          try{handle(item,op,revision,args);}catch{end(item);}
        }
      });
      if(!item.frame||item.closed){item.frame?.close();end(item);return empty();}
      return next;
    }catch{end(item);return empty();}
  }
  return {command,changed,clear(){end(active);current()?.clear();prior='';}};
}

module.exports={boardController};
