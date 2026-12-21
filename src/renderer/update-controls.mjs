import {language,tr} from './locale.mjs';
import {transferMeter} from './transfer-progress.mjs';

export function updateControls($,api,errorMessage){
  if(!api?.releases)return {draw(){},refresh(){}};
  const rail=$('releaseRail');
  const retryFormat=new Intl.DateTimeFormat(language,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const retryTime=new Intl.DateTimeFormat(language,{hour:'2-digit',minute:'2-digit',second:'2-digit'});
  let cooldownTimer;
  function draw(s){
    if(!s)return;
    clearTimeout(cooldownTimer);
    const delay=Math.max(0,(s.retryAt||0)-Date.now());
    if(delay)cooldownTimer=setTimeout(()=>draw(s),delay+1);
    $('githubUpdates').hidden=false;
    $('coffeeSupport').hidden=!s.donation;
    $('releaseAutomatic').checked=s.automatic;
    $('releaseAutomatic').disabled=!s.supported;
    const fetching=['checking','downloading'].includes(s.phase);
    const waiting=s.phase==='waiting';
    const downloading=s.phase==='downloading';
    const offered=waiting||downloading||s.phase==='available'||s.phase==='ready';
    $('githubUpdates').dataset.phase=s.error?'error':s.phase;
    $('releaseVersions').textContent='CRAFTCODE LINK '+(s.installed||'')+
      (offered&&s.version&&s.version!==s.installed?'  →  '+s.version:'');
    const version=$('supportVersion');
    if(version){
      version.textContent=s.installed||'';
      version.dataset.offered=String(!!offered);
    }
    rail.hidden=!offered;
    rail.dataset.phase=s.phase;
    const percent=Math.max(0,Math.min(100,Math.floor(100*(s.received||0)/Math.max(1,s.bytes||0))));
    rail.style.setProperty('--update-progress',percent+'%');
    const label=downloading?tr('Загрузка обновления')+' '+s.version+' · '+percent+'%':
      waiting?tr('Загрузка приостановлена.'):s.phase==='ready'?tr('Обновление готово к установке'):tr('Доступна версия');
    rail.title=downloading?label:label+' '+s.version;
    if(version&&offered)version.textContent=[s.installed,rail.title].filter(Boolean).join(' · ');
    rail.setAttribute('aria-label',tr('Открыть обновления')+' · '+rail.title);
    $('githubCheck').disabled=!s.supported||!s.networkAllowed||fetching||waiting||s.phase==='ready'||delay>0;
    const cancel=$('githubCancel');
    cancel.hidden=!fetching&&!waiting;
    cancel.textContent=tr(downloading||waiting?'Отменить загрузку':'Отмена');
    cancel.title=downloading||waiting?tr('Удалить скачанную часть обновления'):'';
    $('githubDownload').hidden=s.phase!=='available'&&!waiting;
    $('githubDownload').disabled=!s.networkAllowed||delay>0;
    $('githubDownload').textContent=tr(waiting?'Продолжить сейчас':s.error?'Повторить загрузку':'Скачать обновление');
    $('githubInstall').hidden=s.phase!=='ready';
    const progress=$('githubProgress');
    progress.hidden=!downloading&&!waiting;
    if(!progress.hidden)transferMeter(progress,s.received,s.bytes,waiting?0:s.bytesPerSecond,tr('Загрузка обновления'));
    const messages={
      idle:tr('Установлена версия')+' '+s.installed+'.',
      checking:tr('Проверяем выпуск на GitHub…'),current:tr('Установлена актуальная версия')+' '+s.installed+'.',
      unpublished:tr('Публичный выпуск на GitHub пока недоступен.'),
      available:tr('Доступна версия')+' '+s.version+' · '+Math.ceil(s.bytes/1048576)+' '+tr('МиБ'),
      downloading:tr(s.resumeFrom>0?'Продолжаем загрузку обновления…':'Скачиваем установщик с GitHub…'),
      waiting:s.nextAttemptAt?tr('Загрузка приостановлена. Следующая попытка в')+' '+retryTime.format(s.nextAttemptAt)+'.':
        tr('Ожидаем соединения для продолжения загрузки.'),
      ready:tr('Установщик скачан. SHA-256 совпал с данными выпуска.')+' '+s.version,
    };
    const text=!s.supported?tr('Этот установщик предназначен для Windows x64.'):
      waiting&&!s.networkAllowed?tr('Загрузка приостановлена в режиме «Только через ретранслятор». Она продолжится, когда вы разрешите прямое подключение.'):
      !s.networkAllowed&&s.phase!=='ready'?tr('Проверка GitHub недоступна в режиме «Только через ретранслятор».'):
      delay?tr('GitHub ограничил запросы. Повтор будет доступен после')+' '+retryFormat.format(s.retryAt)+'.':
      waiting?messages.waiting:
      s.error||messages[s.phase]||'';
    const status=$('githubReleaseStatus');
    if(status.textContent!==text)status.textContent=text;
  }
  const error=$('releaseActionError'),install=$('githubInstall');
  async function request(op,extra={}){
    error.hidden=true;
    if(op==='install')install.disabled=true;
    try{draw(await api.releases({op,...extra}));}
    catch(e){error.textContent=errorMessage(e);error.hidden=false;}
    finally{if(op==='install')install.disabled=false;}
  }
  $('releaseAutomatic').onchange=()=>request('automatic',{enabled:$('releaseAutomatic').checked});
  for(const [id,op] of [['githubCheck','check'],['githubDownload','download'],['githubCancel','cancel'],['githubInstall','install']])
    $(id).onclick=()=>request(op);
  return {draw,refresh:()=>request('state')};
}
