import {language,tr} from './locale.mjs';

const localized=(ru,en)=>language==='en'?en:ru;
const date=new Intl.DateTimeFormat(language,{dateStyle:'medium',timeStyle:'short'});
function element(tag,id,style,text){
  const node=document.createElement(tag);
  if(id)node.id=id;
  if(style)node.className=style;
  if(text)node.textContent=text;
  return node;
}
function button(id,style,text,type='button'){
  const node=element('button',id,style,text);node.type=type;return node;
}
function same(a,b){
  return !!a&&!!b&&a.profileId===b.profileId&&a.device===b.device&&a.id===b.id;
}

// Room and LAN keep the search bounded to the live log. A result refers to its
// actual card, so switching sessions cannot resolve an old id in another chat.
function localPage(log,query,before){
  const normalize=text=>text.replace(/\s+/gu,' ').toLocaleLowerCase().replaceAll('ё','е');
  const matches=[],needle=normalize(query);
  let card=before?(log.contains(before)?before.previousElementSibling:null):log.lastElementChild;
  for(;card;card=card.previousElementSibling){
    if(!card.matches('article.link-chat-message'))continue;
    const body=card.querySelector('.attachment-caption,.link-chat-body')?.textContent;
    const text=[...new Set([body,card.dataset.filename].filter(Boolean))].join(' · ').replace(/\s+/gu,' ');
    const index=normalize(text).indexOf(needle);if(index===-1)continue;
    if(matches.length===24)return {matches,nextBefore:matches.at(-1).id};
    const start=Math.max(0,index-54),end=index+query.length+96;
    matches.push({id:card,author:card.querySelector('.link-chat-author')?.textContent,
      time:card.querySelector('time')?.dateTime,direction:card.classList.contains('is-own')?'out':'in',
      text:(start?'…':'')+text.slice(start,end)+(end<text.length?'…':'')});
  }
  return {matches,nextBefore:null};
}

export function conversationSearch({conversation,before,api,scope,jump,log,prefix='dm'}){
  const titleText=localized('Поиск в переписке','Search conversation');
  const find=button(prefix+'Find','icon-button','');
  find.title=titleText+' · Ctrl+F';find.setAttribute('aria-label',titleText);find.setAttribute('aria-keyshortcuts','Control+F');
  find.setAttribute('aria-haspopup','dialog');find.setAttribute('aria-controls',prefix+'FindDialog');
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  const icon=document.createElementNS(svg.namespaceURI,'use');icon.setAttribute('href','#icon-search');
  svg.append(icon);find.append(svg);before.before(find);

  const dialog=element('dialog',prefix+'FindDialog','modal dm-find-dialog');
  const header=element('header',null,'dm-find-header'),title=element('h2',prefix+'FindTitle',null,titleText);
  dialog.setAttribute('aria-labelledby',title.id);
  const close=button(prefix+'FindClose','button button-secondary',tr('Закрыть'));
  header.append(title,close);
  const hint=element('p',null,'field-help',log?
    localized('Поиск по тексту и именам файлов в сообщениях, загруженных в этот чат.','Search text and file names in the messages loaded in this chat.'):
    localized('Поиск сообщений и имён файлов только в сохранённой истории этого чата на данном ПК.','Search messages and file names in this chat’s saved history on this PC only.'));
  const form=element('form',prefix+'FindForm','dm-find-form'),input=element('input',prefix+'FindQuery');
  input.type='search';input.autocomplete='off';input.spellcheck=false;input.maxLength=256;
  input.placeholder=localized('Введите слово или фразу','Enter a word or phrase');input.setAttribute('aria-label',input.placeholder);
  const submit=button(prefix+'FindSubmit','button button-primary',localized('Найти','Search'),'submit');
  form.append(input,submit);
  const status=element('p',prefix+'FindStatus','dm-find-status');status.setAttribute('role','status');status.tabIndex=-1;
  const results=element('ul',prefix+'FindResults','dm-find-results');results.setAttribute('aria-label',localized('Результаты поиска','Search results'));
  const nav=element('div',null,'dm-find-nav');
  const first=button(prefix+'FindFirst','button button-secondary',localized('К началу поиска','First results'));
  const more=button(prefix+'FindMore','button button-secondary',localized('Искать дальше','Search older messages'));
  nav.append(first,more);dialog.append(header,hint,form,status,results,nav);document.body.append(dialog);
  let target=null,revision=0,busy=false,older=null,olderPage=false;
  const current=()=>dialog.open&&same(target,scope());
  function controls(){
    submit.disabled=busy||!input.value.trim();
    first.hidden=!olderPage;more.hidden=!older;first.disabled=more.disabled=busy;
    results.setAttribute('aria-busy',String(busy));
  }
  function discard(){
    revision++;target=null;busy=false;older=null;olderPage=false;
    input.value='';results.replaceChildren();status.textContent='';title.textContent=titleText;controls();
  }
  function dismiss(focus=false){
    discard();
    if(dialog.open)dialog.close();
    if(focus&&scope())find.focus({preventScroll:true});
  }
  close.onclick=()=>dismiss(true);
  dialog.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();dismiss(true);}
  });
  dialog.addEventListener('cancel',event=>{event.preventDefault();dismiss(true);});
  dialog.addEventListener('close',()=>{if(!dialog.open)discard();});
  function open(){
    const active=scope();if(!active||document.querySelector('dialog[open]'))return;
    discard();target=active;title.textContent=titleText+' · '+active.name;
    dialog.showModal();input.focus();
  }
  find.onclick=open;
  function shortcut(event){
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&(event.code==='KeyF'||event.key.toLowerCase()==='f')&&scope()&&!document.querySelector('dialog[open]')){
      event.preventDefault();open();
    }
  }
  conversation.addEventListener('keydown',shortcut);
  input.oninput=()=>{
    revision++;busy=false;older=null;olderPage=false;results.replaceChildren();status.textContent='';controls();
  };
  function render(rows,searchTarget){
    for(const row of rows){
      const item=element('li'),pick=button(null,'dm-find-result','');
      const when=new Date(row.time),author=row.direction==='out'?localized('Вы','You'):row.author||searchTarget.name;
      const meta=element('span',null,'dm-find-meta',author+(Number.isFinite(when.getTime())?' · '+date.format(when):''));
      const text=element('span',null,'dm-find-excerpt',row.text);text.dir='auto';
      pick.append(meta,text);item.append(pick);results.append(item);
      pick.onclick=()=>{
        if(!current()||!same(searchTarget,target))return;
        const selected=target;
        if(log){
          if(!log.contains(row.id)){item.remove();status.textContent=localized('Сообщение уже недоступно.','This message is no longer available.');return;}
          dismiss(false);
          const card=row.id;card.scrollIntoView({block:'center',inline:'nearest'});
          card.classList.add('chat-search-hit');card.addEventListener('blur',()=>card.classList.remove('chat-search-hit'),{once:true});
          card.focus({preventScroll:true});return;
        }
        dismiss(false);void jump(row.id,selected);
      };
    }
  }
  async function search(beforeId){
    if(!current()||busy)return;
    const query=input.value.trim();if(!query)return;
    const requestTarget=target,attempt=++revision;
    const navFocus=document.activeElement===more||document.activeElement===first||document.activeElement===submit;
    busy=true;older=null;olderPage=!!beforeId;
    results.replaceChildren();status.textContent=localized('Поиск…','Searching…');controls();
    let cursor=beforeId;
    try{
      let page;
      // Scan a bounded number of empty batches per explicit action. Yield to
      // the renderer/main process between batches and stop on edit or close.
      for(let n=0;n<8;n++){
        page=log?localPage(log,query,cursor):await api.direct({op:'chat-search',profileId:requestTarget.profileId,profileDevice:requestTarget.device,id:requestTarget.id,query,...(cursor?{before:cursor}:{})});
        if(revision!==attempt||!current())return;
        if(page.matches.length||!page.nextBefore)break;
        cursor=page.nextBefore;
      }
      older=page.nextBefore;
      render(page.matches,requestTarget);
      status.textContent=page.matches.length?localized('Совпадений в этой части истории: ','Matches in this part of the history: ')+page.matches.length:
        older?localized('В просмотренной части совпадений нет. Можно продолжить поиск.','No matches in the scanned part. You can continue searching.'):
        olderPage?localized('Более ранних совпадений нет.','No earlier matches.'):
          localized('Совпадений нет.','No matches found.');
    }catch{
      if(revision===attempt&&current())status.textContent=localized('Не удалось выполнить поиск. Попробуйте снова.','Could not search the history. Please try again.');
    }finally{
      if(revision===attempt){
        busy=false;controls();
        if(navFocus&&current()&&(!document.activeElement||document.activeElement===document.body||[more,first,submit].includes(document.activeElement))){
          (results.querySelector('button')||status).focus({preventScroll:true});
        }
      }
    }
  }
  form.onsubmit=event=>{event.preventDefault();void search();};
  first.onclick=()=>void search();
  more.onclick=()=>void search(older);
  controls();
  return {sync(){
    if(dialog.open&&!current())dismiss();
    find.disabled=!scope();
  },close:dismiss,destroy(){dismiss();conversation.removeEventListener('keydown',shortcut);dialog.remove();find.remove();}};
}
