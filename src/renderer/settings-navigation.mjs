import {language} from './locale.mjs';

export function bindSettingsNavigation($){
  const search=$('settingsSearch'),nav=search.closest('nav'),dialog=$('settingsDialog');
  const buttons=[...nav.querySelectorAll('button[data-pane]')];
  const content=dialog.querySelector('.pref-content');
  const box=document.createElement('section'),title=document.createElement('h3'),list=document.createElement('div');
  box.id='prefMatches';box.hidden=true;
  const heading=language==='en'?'Search results':'Результаты поиска';
  list.id='prefMatchesList';list.setAttribute('role','listbox');list.ariaLabel=heading;
  title.setAttribute('role','status');
  box.append(title,list);content.prepend(box);
  search.setAttribute('role','combobox');search.ariaExpanded='false';
  search.setAttribute('aria-controls',list.id);search.setAttribute('aria-autocomplete','list');
  search.setAttribute('aria-keyshortcuts','Control+F');search.title=search.placeholder+' · Ctrl+F';
  const fold=s=>s.trim().toLocaleLowerCase().replaceAll('ё','е');
  // Only index authored captions. Never include a device name, user value or selectable option.
  function caption(el){
    const copy=el.cloneNode(true);
    for(const n of copy.querySelectorAll('input,textarea,select,option,output,small,svg,[hidden],.sr-only,[role=status]'))n.remove();
    return copy.textContent.trim().replace(/\s+/gu,' ');
  }
  const terms=buttons.flatMap(button=>{
    const section=$('pref-'+button.dataset.pane),pane=caption(button);
    const entries=[{button,el:button,text:pane,pane}];
    const seen=new Set([pane]);
    for(const el of section.querySelectorAll('h3,h4,label,summary,button')){
      const text=caption(el);
      if(!text||seen.has(text))continue;
      seen.add(text);entries.push({el,button,pane,text});
    }
    return entries;
  });
  let matches=[],cursor=-1,highlight;
  function select(index){
    list.children[cursor]?.setAttribute('aria-selected','false');
    cursor=index;
    const selected=list.children[index];
    if(!selected){search.removeAttribute('aria-activedescendant');return;}
    selected.ariaSelected='true';search.setAttribute('aria-activedescendant',selected.id);
    selected.scrollIntoView({block:'nearest'});
  }
  function reset(){
    search.value='';box.hidden=true;list.replaceChildren();matches=[];select(-1);
    search.ariaExpanded='false';$('settingsNoMatch').hidden=true;
    for(const b of buttons)b.hidden=false;
    highlight?.classList.remove('pref-hit');highlight=null;
  }
  function openMatch(item){
    if(!item)return;
    const {button}=item;
    const el=item.el.dataset.prefFocus?$(item.el.dataset.prefFocus):item.el;
    reset();button.click();
    // Reveal the section containing the result, without activating the setting itself.
    for(let parent=el.parentElement;parent&&parent!==dialog;parent=parent.parentElement){
      if(parent.matches('details'))parent.open=true;
    }
    if(el!==button&&el.checkVisibility()){
      const control=el.querySelector('input:not([type=hidden]),select,textarea')||el.control||el;
      if(!control.matches('input,select,button,textarea,summary'))control.tabIndex=-1;
      if(control.matches(':disabled')){
        el.tabIndex=-1;el.focus({preventScroll:true});
      }else control.focus({preventScroll:true});
      highlight=el.closest('.field,.switch-row')||el;
      highlight.classList.add('pref-hit');
      highlight.scrollIntoView({block:'center'});
    }else if(button.checkVisibility())button.focus();
  }
  function results(){
    const query=fold(search.value);
    if(!query){reset();return;}
    const tokens=query.split(/\s+/u);
    matches=terms.filter(({button,el,text,pane})=>{
      const section=$('pref-'+button.dataset.pane);
      const hidden=el.closest('[hidden]');
      if(el!==button&&hidden&&hidden!==section)return false;
      const hint=el.getAttribute('aria-describedby');
      const name=fold(text)+(hint?.startsWith('support')?' '+fold($(hint).textContent):''),full=fold(pane)+' '+name;
      return tokens.every(word=>full.includes(word))&&tokens.some(word=>name.includes(word));
    });
    const rank=item=>fold(item.text)===query?0:fold(item.text).startsWith(query)?1:2;
    matches.sort((a,b)=>rank(a)-rank(b));
    for(const b of buttons)b.hidden=!matches.some(m=>m.button===b);
    box.hidden=false;search.ariaExpanded='true';content.scrollTop=0;
    title.textContent=matches.length?heading+' · '+matches.length:$('settingsNoMatch').textContent;
    list.replaceChildren();cursor=-1;
    matches.forEach((item,index)=>{
      const row=document.createElement('div'),label=document.createElement('strong');
      row.id='pref-result-'+index;row.setAttribute('role','option');
      label.textContent=item.text;row.append(label);
      if(item.text!==item.pane){
        const note=document.createElement('small');note.textContent=item.pane;row.append(note);
      }
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>openMatch(item);list.append(row);
    });
    select(matches.length?0:-1);
  }
  search.oninput=results;
  search.onkeydown=event=>{
    if(event.isComposing)return;
    if(event.key==='Escape'&&search.value){event.preventDefault();event.stopPropagation();reset();return;}
    if(event.key==='Enter'){event.preventDefault();openMatch(matches[cursor]);}
    if(matches.length&&['ArrowDown','ArrowUp'].includes(event.key)){
      event.preventDefault();select((cursor+(event.key==='ArrowDown'?1:-1)+matches.length)%matches.length);
    }
  };
  nav.addEventListener('click',event=>{
    if(event.target.closest('button[data-pane]'))reset();
  },true);
  dialog.addEventListener('keydown',event=>{
    if(event.ctrlKey&&event.code==='KeyF'&&!event.altKey&&!event.shiftKey&&search.checkVisibility()){
      event.preventDefault();search.focus();search.select();
    }
  });
  dialog.addEventListener('focusin',event=>{
    if(highlight&&!highlight.contains(event.target)){
      highlight.classList.remove('pref-hit');highlight=null;
    }
  });
  dialog.addEventListener('close',reset);
  const root=document.documentElement;
  function bind(id,apply){
    const el=$(id),toggle=el.type==='checkbox',key='craftlink.appearance.'+id;
    try{
      const value=localStorage.getItem(key);
      if(value!==null){if(toggle)el.checked=value==='true';else if(/^(1[2-9]|2[0-4])$/.test(value))el.value=value;}
    }catch{}
    const read=()=>toggle?el.checked:el.value;
    apply(read());el.oninput=()=>apply(read());
    el.onchange=()=>{try{localStorage.setItem(key,String(read()));}catch{}};
  }
  bind('chatFontSize',size=>{
    root.style.setProperty('--chat-text-size',size+'px');$('chatFontValue').value=size+' px';
  });
  bind('compactMessages',enabled=>root.classList.toggle('compact-messages',enabled));
  bind('reduceMotion',enabled=>root.classList.toggle('reduce-motion',enabled));
}
