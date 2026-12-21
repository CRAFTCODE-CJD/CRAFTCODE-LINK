import {language} from './locale.mjs';
import {contactStatusLabel} from './contact-list.mjs';
import {paintAvatar} from './profile-appearance.mjs';
import {paintGroupMark} from './group-mark.mjs';

const label=(ru,en)=>language==='en'?en:ru;
const fold=s=>s.trim().toLocaleLowerCase(language).replaceAll('ё','е');
function append(parent,tag,cls,content){
  const n=document.createElement(tag);n.className=cls;
  if(content)n.textContent=content;
  parent.append(n);return n;
}

// This is an in-window switcher, never a global hotkey or a launcher.
export function bindQuickSwitch({$,shell,openGroup,openPerson,closeDrawer}){
  let current,active,choices=[],cursor=-1,games=[],sequence=0;
  const trigger=append($('sidebarSearch'),'button','jump-trigger');
  trigger.type='button';trigger.id='quickSwitch';trigger.ariaKeyShortcuts='Control+K';
  trigger.ariaHasPopup='dialog';
  trigger.title=trigger.ariaLabel=label('Быстрый переход','Quick switch')+'  ·  Ctrl+K';
  const glass=$('friendContextSearch').closest('label').querySelector('svg');
  trigger.append(glass.cloneNode(true));
  const keycap=append(trigger,'kbd','jump-key','Ctrl+K');
  keycap.ariaHidden='true';
  const dialog=append(document.body,'dialog','jump-dialog');
  dialog.ariaLabel=label('Быстрый переход','Quick switch');
  const head=append(dialog,'div','jump-header');
  head.append(glass.cloneNode(true));
  const input=append(head,'input','jump-query');
  input.type='search';input.autocomplete='off';input.spellcheck=false;input.maxLength=100;
  input.placeholder=input.ariaLabel=label('Друзья, группы, игры и разделы','Friends, groups, games and sections');
  input.setAttribute('role','combobox');input.ariaExpanded='true';input.setAttribute('aria-controls','jumpChoices');
  input.setAttribute('aria-autocomplete','list');
  const esc=append(head,'button','jump-esc','Esc');esc.ariaLabel=label('Закрыть','Close');
  esc.onclick=()=>dialog.close();
  const results=append(dialog,'div','jump-results');results.id='jumpChoices';
  results.setAttribute('role','listbox');results.ariaLabel=input.ariaLabel;
  const empty=append(dialog,'p','jump-empty',label('Совпадений нет. Измените запрос.','No matches. Try a different search.'));
  const foot=append(dialog,'footer','jump-foot');
  append(foot,'span','',label('↑ ↓  Выбрать','↑ ↓  Select'));
  append(foot,'span','',label('Enter  Открыть','Enter  Open'));
  const count=append(foot,'span','');count.setAttribute('role','status');

  function highlight(index){
    if(cursor>=0&&results.children[cursor])results.children[cursor].ariaSelected='false';
    cursor=index;
    const row=results.children[cursor];
    if(!row){input.removeAttribute('aria-activedescendant');return;}
    row.ariaSelected='true';input.setAttribute('aria-activedescendant',row.id);
    row.scrollIntoView({block:'nearest'});
  }
  function choose(i){
    const item=choices[i];
    if(!item||!dialog.open||current.identity!==active)return;
    dialog.close();closeDrawer();item.open();
  }
  function render(keep=false){
    const previous=keep?choices[cursor]?.id:null;
    const q=fold(input.value),tokens=q.split(/\s+/u);
    const all=[];
    function add(id,kind,title,open,paint,extra=''){
      if(!title)return;
      const name=fold(title),search=name+' '+fold(kind+' '+extra);
      if(!tokens.every(token=>search.includes(token)))return;
      all.push({id,title,kind,open,paint,rank:name===q?0:name.startsWith(q)?1:2});
    }
    const addSections=()=>{
      for(const id of ['homeDirectory','navChats','navRequests','navRoom','navRooms','navLibrary','navGame','profileBtn','settingsBtn','networkHelpBtn','transferRail','releaseRail']){
        const b=$(id);
        if(!b||b.hidden||b.disabled||!b.checkVisibility())continue;
        add(id,label('Раздел','Section'),b.ariaLabel||b.title,()=>b.click(),icon=>{
          const svg=b.querySelector('svg');
          if(svg)icon.append(svg.cloneNode(true));
          else if(id==='profileBtn')icon.textContent=$('profileLabel').textContent.trim().slice(0,1);
        });
      }
    };
    if(!q)addSections();
    const contacts=current.contacts.filter(c=>c.state==='friend');
    for(const c of contacts){
      add('friend/'+c.id,contactStatusLabel(c),c.name,()=>{
        if(current.contacts.some(person=>person.id===c.id&&person.state==='friend'))openPerson(c.id);
      },icon=>{icon.classList.add('dm-avatar');paintAvatar(icon,c.name,c.avatar);},label('Друзья','Friends'));
    }
    for(const g of current.items)add('group/'+g.id,label('Группа','Group'),g.name,()=>{
      if(current.items.some(group=>group.id===g.id))openGroup(g.id);
    },icon=>paintGroupMark(icon,g));
    for(const g of games)add('game/'+g.key,label('Игра','Game'),g.title,()=>{
      window.dispatchEvent(new CustomEvent('link-game-invite',{detail:{key:g.key,buildId:g.installedBuildId||g.buildId}}));
    },icon=>icon.append($('navLibrary').querySelector('svg').cloneNode(true)),g.author||'');
    if(q)addSections();
    all.sort((a,b)=>a.rank-b.rank);
    choices=all.slice(0,60);
    results.replaceChildren();cursor=-1;
    choices.forEach((item,index)=>{
      const row=append(results,'div','jump-option');
      row.setAttribute('role','option');row.id='jump-'+index;
      const icon=append(row,'span','jump-icon');icon.ariaHidden='true';item.paint(icon);
      append(row,'strong','',item.title);append(row,'small','',item.kind);
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>choose(index);
    });
    count.textContent=choices.length===all.length?String(all.length):choices.length+' / '+all.length;
    empty.hidden=!!choices.length;
    highlight(choices.length?Math.max(0,choices.findIndex(c=>c.id===previous)):-1);
  }
  input.oninput=()=>render();
  input.onkeydown=e=>{
    if(e.isComposing)return;
    if(e.key==='Enter'){e.preventDefault();choose(cursor);}
    if(['ArrowDown','ArrowUp'].includes(e.key)&&choices.length){
      e.preventDefault();highlight((cursor+(e.key==='ArrowDown'?1:-1)+choices.length)%choices.length);
    }
    if(e.key==='Escape'){e.preventDefault();dialog.close();}
  };
  function allowed(){
    return current&&!current.cinema&&shell.checkVisibility()&&!document.fullscreenElement&&
      !document.querySelector('dialog[open],:popover-open');
  }
  function open(){
    if(!allowed())return;
    const id=++sequence;
    active=current.identity;games=[];input.value='';
    dialog.showModal();input.focus();render();
    if(current.local&&window.craftlink?.library&&!$('navLibrary').hidden){
      Promise.resolve().then(()=>window.craftlink.library({op:'list',visible:[]})).then(data=>{
        if(id!==sequence||!dialog.open||!data?.active||'link/'+data.me!==current.identity)return;
        games=data.games.filter(g=>!g.revoked);render(true);
      }).catch(()=>{}); // Contacts and navigation are still usable without a local library.
    }
  }
  trigger.onclick=open;
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||!e.ctrlKey||e.altKey||e.shiftKey||e.metaKey||e.code!=='KeyK'||e.repeat||e.isComposing||!allowed())return;
    e.preventDefault();open();
  });
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    sequence++;active=null;games=[];choices=[];results.replaceChildren();input.value='';
  });
  return state=>{
    current=state;
    if(!dialog.open)return;
    if(state.identity!==active||state.cinema||!shell.checkVisibility())dialog.close();
    else if(choices.some(item=>item.id.startsWith('friend/')&&!state.contacts.some(c=>c.state==='friend'&&item.id==='friend/'+c.id)||
      item.id.startsWith('group/')&&!state.items.some(g=>item.id==='group/'+g.id)))render(true);
  };
}
