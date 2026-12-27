import {language,tr} from './locale.mjs';
import {chatLinks} from './chat-links.mjs';
import {chatContext} from './chat-context.mjs';
import {appendChatText,singleEmoji} from './chat-glyphs.mjs';
import {bindChatTools} from './chat-record.mjs';
import {conversationSearch} from './conversation-search.mjs';

const clock=new Intl.DateTimeFormat(language,{hour:'2-digit',minute:'2-digit'});
const dayAndTime=new Intl.DateTimeFormat(language,{dateStyle:'medium',timeStyle:'short'});
const calendarDay=new Intl.DateTimeFormat(language,{dateStyle:'long'});
export {bindChatEmoji} from './chat-emoji.mjs';

export function chatTimestamp(time){
  const date=time==null?null:new Date(time);
  if(!date||!Number.isFinite(date.getTime()))return null;
  const stamp=document.createElement('time');stamp.className='link-chat-time chat-time';
  stamp.dataset.day=calendarDay.format(date);stamp.dateTime=date.toISOString();
  stamp.textContent=clock.format(date);stamp.title=dayAndTime.format(date);return stamp;
}

function frame(card,{id,author,own=false,time,status}){
  card.tabIndex=0;
  card.classList.add('link-chat-message');
  if(own)card.classList.add('is-own','self');
  if(id!=null)card.dataset.id=String(id);
  if(author){
    const name=document.createElement('strong');
    name.className='link-chat-author chat-author';name.textContent=author;
    if(card.classList.contains('chat-attachment'))name.classList.add('file-author');
    card.prepend(name);
  }
  const meta=document.createElement('footer');
  meta.className='link-chat-meta';
  const stamp=chatTimestamp(time);
  if(stamp){card.dataset.day=stamp.dataset.day;meta.append(stamp);}
  card.append(meta);
  if(own&&status)updateReceipt(meta,status);
  return card;
}
function messageCard(message,links){
  const {text,attachment,file,replyTo}=message;
  const card=document.createElement('article');
  card.className='chat-message';
  if(attachment)card.dataset.filename=attachment.name;
  const body=document.createElement('p');
  body.className='link-chat-body chat-body';
  if(attachment)appendChatText(body,text);
  if(!attachment&&!file&&!replyTo&&text&&singleEmoji(text))card.classList.add('emoji-message');
  const preview=attachment?null:links.render(body,text||'');
  if(!attachment&&!file&&!preview&&!replyTo)card.classList.add('text-message');
  card.append(body);
  if(preview)card.append(preview);
  return frame(card,message);
}
function updateReceipt(meta,status){
  const old=meta.querySelector('.link-chat-status');
  if(old?.dataset.state===status)return;
  if(['pending','delivered','read'].includes(status)){
    const label=document.createElement('span'),icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    label.className='link-chat-status';label.dataset.state=status;
    const meaning=tr(status==='read'?'Прочитано':status==='delivered'?'Доставлено':'Ожидает доставки');
    label.setAttribute('role','img');label.setAttribute('aria-label',meaning);label.title=meaning;
    icon.setAttribute('viewBox','0 0 20 16');icon.setAttribute('aria-hidden','true');
    const path=document.createElementNS(icon.namespaceURI,'path');
    path.setAttribute('d',status==='pending'?'M16 8A6 6 0 1 1 4 8a6 6 0 1 1 12 0 M10 4.5v4l2.5 1.5':status==='read'?'M1 8l4 4L15 2 M9.5 10.5l1.5 1.5L20 3':'M3 8l4 4L17 2');
    icon.append(path);label.append(icon);
    const name=document.createElement('span');name.className='chat-accessible-label';name.textContent=meaning;label.append(name);
    if(old)old.replaceWith(label);else meta.append(label);
  }else old?.remove();
}

export function createChatView({log,input,form,send,onSend,maxLength=600,onError,empty,scroll=log,maxMessages=300,dayDividers=false,decorate,rowVersion,updateRow,messageActions,tools,searchOptions,quoteText=false}){
  const events=new AbortController();
  const options={signal:events.signal};
  const links=chatLinks(log,onError,options);
  const controls=tools&&bindChatTools({...tools,...options,form,input,onError});
  const search=searchOptions&&conversationSearch({...searchOptions,log:searchOptions.local?log:null,prefix:tools.prefix});
  // Session transports carry plain text, never a trusted reference to another user's message.
  function quoteAction(card,add){
    if(input.disabled)return;
    const text=card.querySelector('.attachment-caption,.link-chat-body:not([hidden])')?.textContent||
      card.querySelector('.file-name')?.textContent||card.dataset.filename;
    if(!text)return;
    const author=card.querySelector('.link-chat-author')?.textContent;
    const excerpt=Array.from(text.trim().replace(/\s+/gu,' '));
    const quote='› '+(author?author+' · ':'')+excerpt.slice(0,160).join('')+(excerpt.length>160?'…':'')+'\n';
    add(tr('Вставить цитату'),()=>{
      if(input.disabled)return;
      if(input.value.length+quote.length>maxLength)throw Error(tr('Для цитаты не хватает места. Сократите черновик.'));
      input.setRangeText(quote,0,0,'end');
      input.dispatchEvent(new Event('input',{bubbles:true}));input.focus({preventScroll:true});
    });
  }
  const context=chatContext(log,onError,options,messageActions??(quoteText?quoteAction:undefined));
  const metadataSize=new ResizeObserver(entries=>{
    for(const {target} of entries)target.closest('article')?.style.setProperty('--chat-meta-width',Math.ceil(target.getBoundingClientRect().width)+'px');
  });
  function observeCard(card){const meta=card.querySelector('.link-chat-meta');if(meta)metadataSize.observe(meta);}
  function forgetCard(card){const meta=card.querySelector('.link-chat-meta');if(meta)metadataSize.unobserve(meta);}
  let cached=new Map();
  const blankDraft=()=>({text:'',clientId:null,pending:false});
  let draft=blankDraft();
  input.maxLength=maxLength;
  log.classList.add('link-chat-log');
  scroll.classList.add('chat-wallpaper');
  form.classList.add('link-chat-compose');
  const nearBottom=()=>scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<72;
  // Return to the end of the current page. Earlier history has its own server-backed action.
  const down=document.createElement('button');
  down.type='button';down.className='chat-to-bottom';down.hidden=true;
  down.title=down.ariaLabel=language==='en'?'Scroll to bottom':'В конец чата';
  const arrow=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const path=document.createElementNS(arrow.namespaceURI,'path');
  arrow.setAttribute('viewBox','0 0 24 24');arrow.setAttribute('aria-hidden','true');
  path.setAttribute('d','M12 4v15m-7-7 7 7 7-7');arrow.append(path);
  down.append(arrow);form.append(down);
  function showJump(){
    const remaining=scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop;
    down.hidden=!scroll.clientHeight||!log.childElementCount||remaining<Math.max(100,Math.min(260,scroll.clientHeight*.45));
  }
  down.addEventListener('click',()=>{
    scroll.scrollTop=scroll.scrollHeight;
    if(!input.disabled)input.focus({preventScroll:true});
    showJump();
  },options);
  const positionObserver=new ResizeObserver(showJump);
  positionObserver.observe(scroll);positionObserver.observe(log);
  scroll.addEventListener('scroll',showJump,{passive:true,...options});
  const renderEmpty=()=>{if(empty)empty.hidden=!!log.childElementCount;context.refresh();};
  function refresh(){
    if(draft.text!==input.value){draft.text=input.value;draft.clientId=null;}
    const text=input.value.trim();
    form.classList.toggle('chat-draft',!!text);
    send.disabled=input.disabled||draft.pending||!text||input.value.length>maxLength;
    renderEmpty();
  }
  function place(parent,card,previous){
    observeCard(card);
    if(previous?.parentElement===parent){
      forgetCard(previous);previous.replaceWith(card);return card;
    }
    const day=card.dataset.day;
    if(dayDividers&&day&&parent.lastElementChild?.dataset.day!==day){
      const line=document.createElement('div');
      line.className='link-chat-day';line.textContent=day;
      parent.append(line);
    }
    parent.append(card);
    return card;
  }
  function addCard(parent,message){
    const card=messageCard(message,links);
    decorate?.(card,message);
    return place(parent,card);
  }
  function removeCard(card){
    const before=card.previousElementSibling,next=card.nextElementSibling;
    forgetCard(card);card.remove();
    if(before?.classList.contains('link-chat-day')&&next?.dataset.day!==card.dataset.day)before.remove();
  }
  function append(message){
    const follow=nearBottom()||message.own;
    const card=addCard(log,message);
    // Files live as long as their session shelf and do not evict text messages.
    const messages=log.querySelectorAll(':scope > .chat-message');
    if(messages.length>maxMessages)removeCard(messages[0]);
    renderEmpty();
    if(follow)scroll.scrollTop=scroll.scrollHeight;
    return card;
  }
  function replace(messages){
    const follow=nearBottom(),top=scroll.scrollTop;
    const visible=follow?null:[...log.children].find(row=>row.dataset.id&&row.getBoundingClientRect().bottom>scroll.getBoundingClientRect().top);
    const offset=visible?.getBoundingClientRect().top;
    const page=messages.slice(-maxMessages);
    if(rowVersion){
      const next=new Map(),nodes=[];
      let previousDay;
      for(const message of page){
        const key=rowVersion(message),old=cached.get(message.id);
        let card=old?.card;
        if(!card || old.key!==key){card=messageCard(message,links);decorate?.(card,message);observeCard(card);}
        if(old?.card===card&&old.status!==message.status&&message.own)updateReceipt(card.querySelector('.link-chat-meta'),message.status);
        updateRow?.(card,message);
        const day=card.dataset.day;
        let divider;
        if(dayDividers && day && day!==previousDay){
          divider=old?.divider || document.createElement('div');
          divider.className='link-chat-day';divider.textContent=day;nodes.push(divider);
        }
        previousDay=day;next.set(message.id,{key,card,divider,status:message.status});nodes.push(card);
      }
      const retained=new Set(nodes);
      for(const node of [...log.children])if(!retained.has(node)){forgetCard(node);node.remove();}
      nodes.forEach((node,i)=>{if(log.children[i]!==node)log.insertBefore(node,log.children[i]||null);});
      cached=next;
    }else{
      metadataSize.disconnect();
      const list=document.createDocumentFragment();
      for(const message of page)addCard(list,message);
      log.replaceChildren(list);
    }
    renderEmpty();
    if(follow)scroll.scrollTop=scroll.scrollHeight;
    else{
      scroll.scrollTop=top;
      const anchor=visible&&[...log.children].find(row=>row.dataset.id===visible.dataset.id);
      if(anchor)scroll.scrollTop+=anchor.getBoundingClientRect().top-offset;
    }
  }
  // The caller can keep this draft in memory and restore it on return to its conversation.
  function reset(next){
    closeTools();
    refresh();
    const previous=draft;
    draft=next||blankDraft();
    down.hidden=true;
    cached.clear();links.clear();metadataSize.disconnect();input.value=draft.text;log.replaceChildren();refresh();
    return previous.text||previous.pending?previous:null;
  }
  async function submit(){
    refresh();
    if(send.disabled)return;
    const submitted=draft,clientId=(submitted.clientId??=crypto.randomUUID());
    submitted.pending=true;refresh();
    try{
      const result=await onSend(submitted.text.trim(),clientId);
      if(result===false)return;
      if(submitted===draft)refresh();
      if(submitted.clientId===clientId){
        submitted.text='';
        submitted.clientId=null;
        if(submitted===draft)input.value='';
      }
      if(submitted===draft&&document.activeElement===send)input.focus({preventScroll:true});
    }catch(error){if(submitted===draft)onError?.(error);}
    finally{submitted.pending=false;if(submitted===draft)refresh();}
  }
  input.addEventListener('input',refresh,options);
  input.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&event.keyCode!==229){
      event.preventDefault();
      void submit();
    }
  },options);
  form.addEventListener('submit',event=>{event.preventDefault();void submit();},options);
  function closeTools(){context.close();controls?.close();search?.close();}
  refresh();
  return {append,replace,reset,refresh,closeTools,
    placeFile(card,message,previous){
      card.classList.add('chat-attachment');
      place(log,frame(card,message),previous);renderEmpty();
    },
    removeFile(card){removeCard(card);renderEmpty();},
    pickFiles(){controls?.pick();},
    validateTools(){controls?.validate();search?.sync();},
    invalidateDraft(){draft.clientId=null;},
    setEnabled(enabled,canAttach){input.disabled=!enabled;controls?.setEnabled(enabled&&canAttach);refresh();},
    destroy(){closeTools();search?.destroy();draft=blankDraft();events.abort();metadataSize.disconnect();positionObserver.disconnect();down.remove();},
  };
}
