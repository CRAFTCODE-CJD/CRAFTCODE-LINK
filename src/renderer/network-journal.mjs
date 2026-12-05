import {tr} from './locale.mjs';

const PHASES=Object.freeze({
  'room-start':'Комната открыта','room-end':'Комната закрыта','system-resume':'Система вышла из сна',
  'interfaces':'Изменились интерфейсы','route-table':'Изменилась таблица сетевых маршрутов','dht-refresh-soft':'Мягкое обновление поиска LINK',
  'dht-refresh-hard':'Полное обновление поиска LINK','control-lost':'Потерян канал управления комнатой',
  'control-restored':'Восстановлен канал управления комнатой',
  'network-hint':'Проверяем медиамаршрут','probe-sent':'Проверка отклика отправлена',
  'probe-ok':'Рабочий медиамаршрут подтверждён','probe-missed':'Нет ответа на проверку',
  'probe-busy':'Проверка отложена: канал занят','media-progress':'Получение медиа продолжается',
  'media-recovery-wait':'Канал связи отвечает, ждём голос и кадры',
  'media-recovery-partial':'Связь есть, часть медиапотоков ещё не подтверждена',
  'ice-disconnected':'ICE: временная потеря связи','ice-failed':'ICE: соединение не удалось',
  'ice-connected':'ICE: соединение установлено','restart-start':'Восстановление медиа начато',
  'restart-offer':'Отправлено предложение восстановления','restart-request':'Запрошено восстановление у создателя',
  'restart-answer':'Получено согласование восстановления','bridge-preparing':'Подготовка резервного канала LINK',
  'bridge-ready':'Резервный канал LINK готов','bridge-unavailable':'Резервный канал LINK недоступен',
  'bridge-selected':'Выбран резервный канал LINK','restored':'Медиасвязь восстановлена',
  'direct-check-start':'Проверяем прямое соединение отдельно от звонка',
  'direct-check-verified':'Прямой маршрут подтверждён проверкой данных',
  'direct-check-unconfirmed':'Прямой маршрут не подтверждён проверкой',
  'direct-upgrade-start':'Пробуем прямой медиамаршрут, сохраняя резерв',
  'direct-upgrade-restored':'Прямой медиамаршрут подтверждён обеими сторонами',
  'direct-upgrade-kept':'Сохраняем резервный медиамаршрут',
  'direct-upgrade-revoked':'Прямое медиасоединение закрыто: изменились настройки приватности',
  'observe-end':'Наблюдение за маршрутом завершено',
});
const REASONS=Object.freeze({network:'смена сети',remote:'запрос участника',retry:'ручной повтор',
  'ice-failed':'сбой ICE',timeout:'истекло время ожидания',probe:'нет отклика',initial:'первичное соединение',outage:'обрыв медиа',
  interface:'смена интерфейсов',nat:'смена внешнего маршрута',wakeup:'выход из сна','route-table':'смена таблицы маршрутов'});
const safeCount=value=>Number.isSafeInteger(value)&&value>=0?Math.min(value,64):0;
const validSlot=value=>Number.isInteger(value)&&value>=0&&value<8;

// Only sanitized local events are retained. The bounded timeline is never
// persisted, and only the user-triggered technical report can export it.
export class NetworkJournal {
  constructor({clock=()=>performance.now(),wall=()=>Date.now()}={}){
    this.clock=clock;this.origin=clock();this.started=new Date(wall()).toISOString();this.events=[];
  }
  add(event){
    if(!event||typeof event.phase!=='string'||!Object.hasOwn(PHASES,event.phase))return false;
    const row={phase:event.phase,at:Math.max(0,Math.min(2592000000,Math.round(this.clock()-this.origin))),
      ...(validSlot(event.slot)?{slot:event.slot}:{}),
      ...(typeof event.reason==='string'&&Object.hasOwn(REASONS,event.reason)?{reason:event.reason}:{})};
    if(event.phase==='interfaces')Object.assign(row,{added:safeCount(event.added),removed:safeCount(event.removed),changed:safeCount(event.changed)});
    if(!Number.isFinite(row.at))return false;
    const last=this.events.at(-1);
    if(last&&row.at-last.at<1200&&last.phase===row.phase&&last.slot===row.slot&&last.reason===row.reason&&
      last.added===row.added&&last.removed===row.removed&&last.changed===row.changed){
      last.repeats=Math.min(255,(last.repeats||1)+1);return true;
    }
    if(this.events.length>=80)this.events.shift();
    this.events.push(row);return true;
  }
  snapshot(){return {started:this.started,events:this.events.map(row=>({...row}))};}
}

export function journalLines(journal){
  if(!journal||!Array.isArray(journal.events)||!journal.events.length)return [];
  const started=typeof journal.started==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(journal.started)?journal.started:'—';
  const rows=['',tr('Хронология связи')+' · '+started+' · '+tr('время от начала комнаты')];
  for(const event of journal.events.slice(-80)){
    if(!event||typeof event.phase!=='string'||!Object.hasOwn(PHASES,event.phase)||!Number.isFinite(event.at)||event.at<0||event.at>2592000000)continue;
    let row='+'+(event.at/1000).toFixed(1)+' '+tr('с')+' · '+tr(PHASES[event.phase]);
    if(validSlot(event.slot))row+=' · '+tr('слот ')+event.slot;
    if(typeof event.reason==='string'&&Object.hasOwn(REASONS,event.reason))row+=' · '+tr(REASONS[event.reason]);
    if(event.phase==='interfaces')row+=' · '+tr('добавлено')+' '+safeCount(event.added)+' / '+tr('удалено')+' '+safeCount(event.removed)+' / '+tr('изменено')+' '+safeCount(event.changed);
    if(Number.isSafeInteger(event.repeats)&&event.repeats>1)row+=' ×'+Math.min(255,event.repeats);
    rows.push(row);
  }
  return rows;
}
