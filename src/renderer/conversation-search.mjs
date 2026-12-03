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

export function conversationSearch({conversation,before,api,scope,jump}){
  const titleText=localized('Поиск в переписке','Search conversation');
  const find=button('dmFind','icon-button','');
  find.title=titleText;find.setAttribute('aria-label',titleText);
  find.setAttribute('aria-haspopup','dialog');find.setAttribute('aria-controls','dmFindDialog');
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  const icon=document.createElementNS(svg.namespaceURI,'use');icon.setAttribute('href','#icon-search');
  svg.append(icon);find.append(svg);before.before(find);

  const dialog=element('dialog','dmFindDialog','modal dm-find-dialog');
  const header=element('header',null,'dm-find-header'),title=element('h2','dmFindTitle',null,titleText);
  dialog.setAttribute('aria-labelledby',title.id);
  const close=button('dmFindClose','button button-secondary',tr('Закрыть'));
  header.append(title,close);
  const hint=element('p',null,'field-help',localized('Поиск сообщений и имён файлов только в сохранённой истории этого чата на данном ПК.','Search messages and file names in this chat’s saved history on this PC only.'));
  const form=element('form','dmFindForm','dm-find-form'),input=element('input','dmFindQuery');
  input.type='search';input.autocomplete='off';input.spellcheck=false;input.maxLength=256;
  input.placeholder=localized('Введите слово или фразу','Enter a word or phrase');input.setAttribute('aria-label',input.placeholder);
  const submit=button('dmFindSubmit','button button-primary',localized('Найти','Search'),'submit');
  form.append(input,submit);
  const status=element('p','dmFindStatus','dm-find-status');status.setAttribute('role','status');status.tabIndex=-1;
  const results=element('ul','dmFindResults','dm-find-results');results.setAttribute('aria-label',localized('Результаты поиска','Search results'));
  const nav=element('div',null,'dm-find-nav');
  const first=button('dmFindFirst','button button-secondary',localized('К началу поиска','First results'));
  const more=button('dmFindMore','button button-secondary',localized('Искать дальше','Search older messages'));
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
  conversation.addEventListener('keydown',event=>{
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='f'&&scope()&&!document.querySelector('dialog[open]')){
      event.preventDefault();open();
    }
  });
  input.oninput=()=>{
    revision++;busy=false;older=null;olderPage=false;results.replaceChildren();status.textContent='';controls();
  };
  function render(rows,searchTarget){
    for(const row of rows){
      const item=element('li'),pick=button(null,'dm-find-result','');
      const when=new Date(row.time),author=row.direction==='out'?localized('Вы','You'):searchTarget.name;
      const meta=element('span',null,'dm-find-meta',author+(Number.isFinite(when.getTime())?' · '+date.format(when):''));
      const text=element('span',null,'dm-find-excerpt',row.text);text.dir='auto';
      pick.append(meta,text);item.append(pick);results.append(item);
      pick.onclick=()=>{
        if(!current()||!same(searchTarget,target))return;
        const selected=target;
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
        page=await api.direct({op:'chat-search',profileId:requestTarget.profileId,profileDevice:requestTarget.device,id:requestTarget.id,query,...(cursor?{before:cursor}:{})});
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
  },close:dismiss};
}
