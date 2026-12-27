import {language,tr} from './locale.mjs';

const t=(ru,en)=>language==='en'?en:ru;
const phases={
  idle:t('Запись выключена','Recording off'),
  recording:tr('Идёт запись'),
  stopping:t('Завершаем запись…','Finishing recording…'),
  ready:t('Отчёт готов','Report ready'),
  partial:t('Запись прервана','Recording interrupted'),
  failed:t('Ошибка записи','Recording failed')
};
// Never expose raw IPC or operating system exceptions (which can include paths).
const errors={
  storage:t('Проверьте свободное место и доступ к папке профиля.','Check available space and access to your profile folder.'),
  busy:t('Дождитесь завершения операции и повторите попытку.','Wait for the current operation to finish and try again.'),
  unavailable:t('Диагностика недоступна. Повторите попытку.','Diagnostics are unavailable. Try again.'),
  invalid:t('Состояние записи изменилось. Обновите сведения.','Recording status changed. Refresh to check again.'),
  open:t('Не удалось открыть папку логов. Проверьте доступ к диску.','Could not open the log folder. Check drive access.'),
  export:t('Не удалось подготовить ZIP. Проверьте доступ к диску и повторите экспорт.','Could not create the ZIP. Check drive access and retry the export.'),
  clear:t('Не удалось удалить все записи. Проверьте, не открыты ли они в других программах.','Could not remove all recordings. Check whether any files are open in other apps.'),
  limit:t('Достигнут предел размера отчёта. Начните новую запись, если нужно продолжить.','The report reached its size limit. Start a new recording to continue.')
};
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const numeric=n=>valid(n)?n.toLocaleString(language):'—';
function size(n){
  if(!valid(n))return '—';
  const units=['Б','КиБ','МиБ','ГиБ'];
  let unit=0;
  while(n>=1024&&unit<units.length-1){n/=1024;unit++;}
  return n.toLocaleString(language,{maximumFractionDigits:1})+' '+tr(units[unit]);
}
function duration(ms){
  const seconds=Math.floor(Math.max(0,Number.isFinite(ms)?ms:0)/1000);
  const parts=[Math.floor(seconds/60)%60,seconds%60];
  if(seconds>=3600)parts.unshift(Math.floor(seconds/3600));
  return parts.map(n=>String(n).padStart(2,'0')).join(':');
}

// All labels are local. Never interpolate an IPC-provided reason or note.
const issueLabels={
  INPUT_STOPPED:tr('Пропало управление'),SCREEN_FROZEN:tr('Зависла трансляция'),
  AUDIO_ISSUE:tr('Проблема со звуком'),OTHER:tr('Другой сбой'),
  hostFailed:t('Не удалось сменить ведущего','Host change failed'),
  renderer:t('Сбой интерфейса LINK','LINK interface crashed'),gpu:t('Сбой графического процесса','Graphics process crashed'),
  unresponsive:t('Окно LINK не отвечает','LINK window not responding'),
  network:t('Сетевая пауза управления','Controls paused by the network'),
  input:t('Ошибка ввода','Input error'),device:t('Устройство недоступно','Device unavailable'),
  timeout:t('Истекло время ожидания','Response timed out'),sequence:t('Нарушен порядок ввода','Input out of sequence'),
  rate:t('Превышена частота ввода','Input rate exceeded'),unsupported:t('Управление не поддерживается','Unsupported controls'),
  disconnected:t('Связь прервалась','Connection lost')
};
function issueText(point){
  if(!valid(point?.atMs)||typeof point.kind!=='string'||!Object.hasOwn(issueLabels,point.kind))return '—';
  const marker=['INPUT_STOPPED','SCREEN_FROZEN','AUDIO_ISSUE','OTHER'].includes(point.kind);
  return duration(point.atMs)+' · '+(marker?t('Отметка · ','Marker · '):'')+issueLabels[point.kind];
}

export function bindDiagnosticRecorder($,api,confirmAction){
  const panel=$('pref-diagnostics'),settings=$('settingsBtn'),tab=$('diagnosticTab');
  const originalLabel=settings.getAttribute('aria-label'),status=$('diagnosticMessage');
  const intro=$('diagnosticIntro'),initialText=intro.textContent;
  const actions={start:'Start',stop:'Stop',marker:'Marker',export:'Export',open:'Open',clear:'Clear',status:'Retry'};
  let state,pending='',timer,reading=false,revision=0,unreachable=false;
  const recording=()=>state?.phase==='recording'||state?.phase==='stopping';
  const setText=(el,value)=>{if(el.textContent!==value)el.textContent=value;};
  function message(value='',error=false){
    status.hidden=!value;
    status.classList.toggle('diagnostic-warning',error);
    setText(status,value);
  }
  function drawActivity(){
    const activity=state?.activity,counts=activity?.transitions;
    const visible=!unreachable&&pending!=='start'&&(recording()||state?.canExport)&&counts&&valid(activity.issues);
    $('diagnosticActivity').hidden=!visible;
    const multiple=visible&&activity.issues>1;
    $('diagnosticLastRow').hidden=!multiple;
    setText($('diagnosticTransitions'),visible?[
      t('Звонок','Call')+' '+numeric(counts.room),t('Сеть','Network')+' '+numeric(counts.network),
      t('Ведущий','Host')+' '+numeric(counts.host),t('Управление','Controls')+' '+numeric(counts.control)
    ].join(' · '):'');
    setText($('diagnosticFirstLabel'),multiple?t('Первый сбой','First issue'):t('Сбои и отметки','Issues and markers'));
    setText($('diagnosticFirstIssue'),!visible?'':activity.issues?issueText(activity.first):t('Нет в записи','None recorded'));
    setText($('diagnosticLastIssue'),multiple?issueText(activity.last):'');
  }
  function draw(){
    const active=recording(),stopping=state?.phase==='stopping'||pending==='stop';
    const badge=active?t('Настройки · идёт запись диагностики','Settings · recording diagnostics'):originalLabel;
    settings.toggleAttribute('data-recording',active);tab.toggleAttribute('data-recording',active);
    settings.setAttribute('aria-label',badge);settings.title=badge;
    $('diagnosticCard').toggleAttribute('data-recording',active);
    const phase=unreachable?t('Статус недоступен','Status unavailable'):stopping?phases.stopping:
      pending==='start'?t('Начинаем запись…','Starting recording…'):state?phases[state.phase]:tr('Проверяем состояние…');
    setText($('diagnosticPhase'),phase);
    setText(intro,active?t('При сбое выберите, что произошло, и нажмите «Добавить отметку».','When the issue occurs, select what happened and choose Add marker.'):
      state?.phase==='partial'?t('В отчёте сохранилась только часть событий. Проверьте его перед отправкой.','Only some events were saved. Review the incomplete report before sharing.'):
      state?.canExport?t('Здесь показана последняя запись на этом ПК.','This is the most recent recording on this PC.'):initialText);
    setText($('diagnosticDuration'),duration(state?.elapsedMs));
    setText($('diagnosticBytes'),size(state?.bytes));
    setText($('diagnosticEvents'),numeric(state?.eventCount));
    setText($('diagnosticFree'),size(state?.freeBytes));
    setText($('diagnosticMarkers'),numeric(state?.markers));
    drawActivity();
    $('diagnosticDroppedRow').hidden=!state?.dropped;
    setText($('diagnosticDropped'),numeric(state?.dropped));
    $('diagnosticStart').hidden=active||unreachable;
    $('diagnosticStart').classList.toggle('button-primary',!state?.canExport);
    $('diagnosticStart').classList.toggle('button-secondary',!!state?.canExport);
    $('diagnosticStop').hidden=!active;
    $('diagnosticRetry').hidden=!unreachable;
    $('diagnosticMark').hidden=!active||stopping;
    $('diagnosticExport').hidden=active||!state?.canExport||unreachable;
    $('diagnosticClear').hidden=active||!state?.canClear||unreachable;
    const hint=active?t('Закрытие настроек не остановит запись. Нажмите на значок настроек с точкой, чтобы вернуться.','Recording continues when you close Settings. Select the Settings icon with a dot to return.'):
      state?.exported?t('ZIP сохранён в папке логов. Перед отправкой проверьте его содержимое.','ZIP saved in the log folder. Review it before sharing.'):
      state?.canExport?t('Сохраните отчёт в ZIP, чтобы поделиться им вручную.','Export a ZIP to share the report yourself.'):
      tr('После остановки записи можно сохранить последний отчёт в ZIP.');
    setText($('diagnosticReportHint'),hint);
    panel.setAttribute('aria-busy',String(!!pending));
    for(const id of Object.values(actions))$('diagnostic'+id).disabled=!!pending||stopping;
    $('diagnosticKind').disabled=!!pending;
    $('diagnosticStart').disabled=!!pending||!state;
    $('diagnosticOpen').disabled=!!pending;
    $('diagnosticRetry').disabled=!!pending;
  }
  function schedule(){
    clearTimeout(timer);
    if(recording())timer=setTimeout(refresh,panel.hidden||!$('settingsDialog').open||unreachable?5000:1000);
  }
  function apply(next){
    if(!next||!Object.hasOwn(phases,next.phase))throw Error('Missing recorder state');
    const changed=state?.phase!==next.phase||state?.error!==next.error||unreachable;
    state=next;unreachable=false;
    if(next.error)message(Object.hasOwn(errors,next.error)?errors[next.error]:errors.unavailable,true);
    else if(changed)message();
  }
  async function refresh(){
    if(reading||pending)return;
    const version=revision;
    reading=true;
    try{
      const current=await api.diagnostics({op:'status'});
      if(version===revision)apply(current);
    }catch{
      if(version===revision){unreachable=true;message(errors.unavailable,true);}
    }finally{
      reading=false;
      if(version===revision){draw();schedule();}
    }
  }
  async function act(op){
    if(pending)return;
    if(op==='status')return refresh();
    ++revision;clearTimeout(timer);pending=op;
    const trigger=$('diagnostic'+actions[op]),focused=trigger===document.activeElement;
    try{
      if(op==='clear'&&!await confirmAction(t('Удалить локальные записи?','Delete local recordings?'),
        t('Все записи диагностики и их ZIP в папке логов этого профиля будут удалены без возможности восстановления.',
          'This permanently removes all diagnostic recordings and ZIP files from this profile’s log folder.'),
        tr('Удалить локальные записи'),true))return;
      if(op==='export'&&!await confirmAction(t('Сохранить отчёт в ZIP?','Save report as ZIP?'),
        t('В папке логов появится ZIP со сводкой, техническими событиями, отметками и контрольными суммами. Проверьте архив перед передачей. LINK не отправляет его автоматически.',
          'The ZIP in your log folder includes a summary, technical events, markers and checksums. Review it before sharing. LINK will not send it automatically.')+
        ' '+tr('Размер записи')+' · '+size(state?.bytes),tr('Экспортировать последний отчёт')))return;
      draw();
      message(op==='export'?t('Создаём ZIP…','Creating ZIP…'):op==='clear'?t('Удаляем записи…','Deleting recordings…'):'');
      const next=await api.diagnostics(op==='marker'?{op,kind:$('diagnosticKind').value}:{op});
      apply(next);
      if(!next.error){
        if(op==='marker')message(t('Отметка добавлена','Marker added')+' · '+duration(next.elapsedMs));
        if(op==='clear')message(t('Локальные записи удалены.','Local recordings deleted.'));
        if(op==='export')message(t('Отчёт сохранён. Нажмите «Открыть папку логов».','Report saved. Select Open log folder.'));
      }
    }catch{
      unreachable=true;message(errors.unavailable,true);
    }finally{
      pending='';draw();schedule();
      if(focused&&panel.checkVisibility()&&document.hasFocus()&&document.activeElement===document.body){
        const target=trigger.checkVisibility()?trigger:unreachable?$('diagnosticRetry'):recording()?$('diagnosticStop'):$('diagnosticStart');
        target.focus({preventScroll:true});
      }
    }
  }
  for(const [op,id] of Object.entries(actions))$('diagnostic'+id).onclick=()=>act(op);
  void refresh();
  return {refresh,recording};
}
