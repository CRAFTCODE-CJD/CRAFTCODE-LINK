import {language} from './locale.mjs';
import {helpText as t,guideSteps,helpTopics,tutorials} from './help-content.mjs';

export function bindHelpCenter({$,showDialog,closeDialog}){
  const node=(tag,text,className)=>{const el=document.createElement(tag);if(text)el.textContent=text;if(className)el.className=className;return el;};
  let step=0,guideOpener=null;
  $('guideTitle').tabIndex=-1;$('guideTitle').setAttribute('aria-describedby','guideText');
  function renderGuide(){
    const item=guideSteps[step];
    $('guideTitle').textContent=t(item.title);$('guideText').textContent=t(item.body);
    $('guideStep').textContent=(step+1)+' / '+guideSteps.length;
    $('guideBack').disabled=step===0;$('guideNext').textContent=t(step===guideSteps.length-1?['Готово','Done']:['Далее','Next']);
    $('guideIcon').setAttribute('href','#icon-'+item.icon);
    if($('linkGuide').open)$('guideTitle').focus({preventScroll:true});
  }
  function openGuide(){guideOpener=document.activeElement;$('helpVideo').pause();step=0;renderGuide();showDialog('linkGuide');$('guideTitle').focus({preventScroll:true});}
  for(const id of ['guideSettings','guideIntro','helpTutorial'])$(id).onclick=openGuide;
  $('guideBack').onclick=()=>{if(step>0)step--;renderGuide();};
  $('guideNext').onclick=()=>{if(step===guideSteps.length-1)closeDialog('linkGuide');else{step++;renderGuide();}};
  $('guideClose').onclick=$('guideSkip').onclick=()=>closeDialog('linkGuide');
  $('linkGuide').addEventListener('close',()=>{
    const target=guideOpener?.getClientRects().length?guideOpener:$('bookQuery');
    if(target?.getClientRects().length)target.focus({preventScroll:true});
    guideOpener=null;
  });
  $('guideSkip').textContent=t(['Пропустить','Skip']);
  $('firstStepsTitle').textContent=t(['Освойтесь за минуту','Get started in a minute']);
  $('firstStepsText').textContent=t(['Как добавить друга, написать сообщение и встретиться в звонке или игре. Обучение всегда доступно через «?».','Learn to add a friend, send a message and meet in a call or game. You can always open this guide from ?.']);
  $('firstStepsOpen').textContent=t(['Показать первые шаги','Show first steps']);
  $('firstStepsSkip').textContent=t(['Позже','Later']);
  $('helpIntro').textContent=t(['Друзья, разговоры и игры — в одном месте. Найдите ответ или посмотрите короткий пример.','Friends, conversations and games in one place. Find an answer or watch a short example.']);
  $('helpTutorial').textContent=t(['Первые шаги','First steps']);
  $('helpSearch').placeholder=t(['Найти в справке: микрофон, файлы, LAN…','Search help: microphone, files, LAN…']);
  $('helpSearch').ariaLabel=t(['Поиск по справке','Search help']);
  $('helpNothing').textContent=t(['Попробуйте другое слово или откройте диагностику связи.','Try another word or open connection diagnostics.']);
  $('helpExamplesTitle').textContent=t(['Короткие примеры','Short examples']);
  $('helpExamplesNote').textContent=t(['Записано в LINK с демонстрационными профилями. Видео без звука, запускаются только по нажатию.','Recorded in LINK with demonstration profiles. Videos are silent and only play when you choose.']);
  $('helpVideos').ariaLabel=t(['Выберите пример','Choose an example']);
  function fillArticle(details,topic){
    details.append(node('summary',t(topic.title)));
    for(const paragraph of topic.paragraphs)details.append(node('p',t(paragraph)));
  }
  for(const topic of helpTopics){
    const details=node('details');details.dataset.helpTopic=topic.id;
    fillArticle(details,topic);
    if(topic.id==='discovery')fillArticle($('connectionFriendHelp'),topic);
    $('helpArticles').append(details);
  }
  const articles=[$('helpFriendArticle'),...$('helpArticles').children];
  const search=$('helpSearch'),dialog=$('networkDialog'),examples=$('helpExamples');
  const pages=$('helpArticles'),findBar=$('helpFindBar');
  const byId=id=>articles.find(item=>item.dataset.helpTopic===id);
  const related={messages:'chat',attachments:'chat',calls:'call',groups:'group',lan:'lan',play:'play',library:'library'};
  const sections=[];
  for(const [name,ids] of [
    [['Друзья и общение','Friends and chats'],['contacts','messages','attachments','links','groups']],
    [['Звонки и игры','Calls and games'],['calls','screen','play','library','lan']],
    [['Профиль и приложение','Profile and app'],['profile','privacy','notifications','storage','releases','diagnostics','discovery']]
  ]){
    const heading=node('h3',t(name),'help-section-name');
    sections.push(heading);pages.append(heading);
    for(const id of ids){
      const article=byId(id);if(!article)continue;
      pages.append(article);
      const item=tutorials.find(clip=>clip.id===related[id]);
      if(!item)continue;
      const link=node('button','▷  '+t(item.title),'button button-secondary help-watch');
      link.type='button';
      link.onclick=()=>{
        selectClip(item);examples.open=true;
        $('helpExamplesTitle').focus({preventScroll:true});
        examples.scrollIntoView({block:'start'});
      };
      article.querySelector('summary').after(link);
    }
  }
  function openArticle(id){
    const target=byId(id);if(!target)return;
    if(search.value){search.value='';filter();}
    examples.open=false;
    target.open=true;
    target.querySelector('summary').focus({preventScroll:true});
    target.scrollIntoView({block:'start'});
  }
  for(const [id,label,icon] of [
    ['discovery',['Связь','Connection'],'diagnostics'],['calls',['Звонки','Calls'],'receiver'],
    ['screen',['Трансляции','Streaming'],'stream'],['play',['Играть вместе','Play together'],'controller'],
    ['library',['Игры','Games'],'storage'],['lan',['Игровая LAN','Game LAN'],'network'],
    ['messages',['Сообщения','Messages'],'send'],['groups',['Группы','Groups'],'profile']
  ]){
    const jump=node('button',t(label),'button button-secondary');
    const glyph=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const use=document.createElementNS(glyph.namespaceURI,'use');
    use.setAttribute('href','#icon-'+icon);glyph.append(use);glyph.setAttribute('class','icon');
    glyph.setAttribute('aria-hidden','true');jump.prepend(glyph);
    jump.type='button';jump.onclick=()=>openArticle(id);$('helpJumps').append(jump);
  }
  const fold=value=>value.toLocaleLowerCase(language).replaceAll('ё','е');
  let hits=[],position=-1;
  function showHit(index){
    if(!hits.length)return;
    hits[position]?.classList.remove('help-hit');
    position=(index+hits.length)%hits.length;
    const target=hits[position];target.closest('details').open=true;
    target.classList.add('help-hit');
    $('helpMatches').removeAttribute('aria-label');
    $('helpMatches').textContent=(position+1)+' / '+hits.length;
    target.scrollIntoView({block:'start'});
  }
  function filter(){
    const words=[...new Set(fold(search.value.trim()).split(/\s+/u).filter(Boolean))];
    const active=!!words.length;
    hits[position]?.classList.remove('help-hit');hits=[];position=-1;
    $('helpJumps').hidden=active;findBar.hidden=!active;
    for(const heading of sections)heading.hidden=active;
    if(active)examples.open=false;
    examples.hidden=active;
    // Keep authored controls and listeners intact. Only decorate plain article text.
    for(const article of articles){
      const fields=[...article.querySelectorAll('summary,p:not([role=status])')];
      const text=fold(fields.map(el=>el.textContent).join(' '));
      const match=words.every(word=>text.includes(word));
      article.hidden=!match;article.open=active&&match;
      for(const field of fields){
        for(const mark of field.querySelectorAll('mark'))mark.replaceWith(mark.textContent);
        field.normalize();
        if(!active||!match)continue;
        const value=field.textContent,normalized=fold(value);
        let cursor=0;
        const parts=document.createDocumentFragment();
        while(cursor<value.length){
          let index=value.length,size=0;
          for(const word of words){
            const start=normalized.indexOf(word,cursor);
            if(start>=0&&(start<index||start===index&&word.length>size)){index=start;size=word.length;}
          }
          if(!size)break;
          parts.append(value.slice(cursor,index),node('mark',value.slice(index,index+size)));
          cursor=index+size;
        }
        if(cursor){
          parts.append(value.slice(cursor));field.replaceChildren(parts);hits.push(field);
        }
      }
    }
    $('helpNothing').hidden=!active||!!hits.length;
    $('helpMatches').textContent=hits.length?String(hits.length):'';
    $('helpMatches').ariaLabel=t(['Найдено фрагментов','Matching passages'])+' · '+hits.length;
    $('helpNext').disabled=$('helpPrev').disabled=!hits.length;
    $('helpTopics').scrollTop=0;
  }
  function clearSearch(){search.value='';filter();search.focus({preventScroll:true});}
  search.oninput=filter;
  $('helpPrev').onclick=()=>showHit(position<0?hits.length-1:position-1);
  $('helpNext').onclick=()=>showHit(position+1);
  $('helpReset').onclick=clearSearch;
  dialog.addEventListener('keydown',event=>{
    if(event.isComposing||$('helpTopics').hidden)return;
    if(event.ctrlKey&&event.code==='KeyF'&&!event.altKey&&!event.shiftKey){
      event.preventDefault();search.focus();search.select();
    }else if(event.key==='Escape'&&search.value){
      event.preventDefault();event.stopPropagation();clearSearch();
    }else if(hits.length&&(event.key==='F3'||event.key==='Enter'&&event.target===search)){
      event.preventDefault();showHit(event.shiftKey?(position<0?hits.length-1:position-1):position+1);
    }
  });
  search.title=t(['Ctrl+F · Enter для перехода к совпадению, Shift+Enter для возврата','Ctrl+F · Enter for next match, Shift+Enter for previous']);
  const video=$('helpVideo');
  const stop=()=>video.pause();
  function selectClip(item){
    stop();video.removeAttribute('src');video.replaceChildren();
    video.poster='assets/tutorials/'+item.id+'.jpg';
    video.src='assets/tutorials/'+item.id+'.mp4';
    const track=node('track');track.kind='captions';track.srclang=language;track.label=language==='en'?'English':'Русский';
    track.src='assets/tutorials/'+item.id+'.'+language+'.vtt';track.default=true;video.append(track);
    video.load();$('helpVideoTitle').textContent=t(item.title);$('helpVideoDescription').textContent=t(item.description);
    $('helpVideoError').hidden=true;
    for(const button of $('helpVideos').children)button.setAttribute('aria-pressed',String(button.dataset.clip===item.id));
  }
  for(const item of tutorials){
    const button=node('button',t(item.title),'button button-secondary');button.type='button';button.dataset.clip=item.id;
    button.onclick=()=>selectClip(item);$('helpVideos').append(button);
  }
  $('helpVideoError').textContent=t(['Не удалось открыть пример. Инструкция под видео и разделы справки остаются доступны.','This example could not be opened. The description below and help articles are still available.']);
  video.addEventListener('error',()=>{$('helpVideoError').hidden=false;});
  $('helpExamplesTitle').addEventListener('click',()=>{if($('helpExamples').open)stop();});
  $('helpExamples').addEventListener('toggle',()=>{if(!$('helpExamples').open)stop();});
  $('helpConnectivity').addEventListener('click',stop);
  $('helpOpenUpdates').addEventListener('click',stop);
  $('networkDialog').addEventListener('close',()=>{
    stop();search.value='';examples.open=false;filter();
  });
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  // No autoplay: reduced motion, opening Help and switching clips all stay still.
  selectClip(tutorials[0]);
  return {openGuide,openArticle};
}
