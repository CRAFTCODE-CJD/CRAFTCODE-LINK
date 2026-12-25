import {nativeGame} from './game-capture.mjs';
import {isFastGameTrack} from './stream-profile.mjs';
import {tr} from './locale.mjs';
import {journalLines} from './network-journal.mjs';
import {videoImplementation} from './video-stats.mjs';

const INSTALL_STATUS={ok:'Важные компоненты установки согласованы',mismatch:'Компоненты установки не совпадают. Восстановите приложение официальным установщиком.',
  unavailable:'Не удалось проверить компоненты установки. Проверьте установку перед обращением в поддержку.'};
const INSTALL_ISSUES={'build-info':'сведения о сборке','build-version':'версия сборки','build-runtime':'версия среды выполнения',
  'package-version':'версия приложения','catalog-invalid':'список компонентов','app-executable':'исполняемый файл','application-source':'файлы приложения',
  'play-helper':'управление в игре','media-helper':'помощник медиа','audio-helper':'помощник звука','route-helper':'помощник сетевых маршрутов','lan-helper':'помощник игровой LAN','lan-driver':'драйвер игровой LAN',
  'read-failed':'чтение компонентов','package-metadata':'метаданные приложения'};
const INSTALL_FAILURE_KINDS={missing:'файл отсутствует или удалён',blocked:'файл заблокирован или доступ запрещён',
  invalid:'файл повреждён или имеет недопустимый тип',unreadable:'не удалось прочитать файл'};
const INSTALL_FAILURE_FILE=/^(?:CRAFTCODE-LINK\.exe|BUILD-INFO\.json|resources\/app\/[A-Za-z0-9_.\-/]+)$/;
function installFailureText(failure){
  if(!failure||typeof failure!=='object')return '';
  const file=typeof failure.file==='string'&&failure.file.length<=200&&INSTALL_FAILURE_FILE.test(failure.file)&&!failure.file.includes('..')?failure.file:'';
  const code=typeof failure.code==='string'&&/^[A-Z0-9_]{1,48}$/.test(failure.code)?failure.code:'';
  const kind=typeof failure.kind==='string'&&Object.hasOwn(INSTALL_FAILURE_KINDS,failure.kind)?tr(INSTALL_FAILURE_KINDS[failure.kind]):'';
  if(!file&&!code)return '';
  const parts=[];
  if(code)parts.push(tr('код ')+code);
  if(file)parts.push(tr('файл ')+file);
  if(kind)parts.push(kind);
  return parts.join(', ');
}
export function installationMessage(installation){
  if(!installation||typeof installation.status!=='string'||!Object.hasOwn(INSTALL_STATUS,installation.status))return '';
  const failures=Array.isArray(installation.failures)?installation.failures.filter(item=>item&&typeof item==='object').map(installFailureText).filter(Boolean).slice(0,4):[];
  const issues=Array.isArray(installation.issues)?[...new Set(installation.issues.filter(issue=>typeof issue==='string'&&Object.hasOwn(INSTALL_ISSUES,issue)))].map(issue=>tr(INSTALL_ISSUES[issue])):[];
  if(failures.length)return tr(INSTALL_STATUS[installation.status])+' · '+failures.join('; ');
  return tr(INSTALL_STATUS[installation.status])+(issues.length?' · '+issues.join(', '):'');
}
export function routeProblem(samples, { publicStun, proxyOnly }) {
  const stalled = samples.filter(sample => sample.remoteSdp && !sample.candidateType &&
    sample.state !== 'connected' && sample.routeAge >= 12000 &&
    (sample.gatheringState === 'complete' || sample.routeAge >= 25000));
  const hostOnly = stalled.some(({ localTypes, remoteTypes }) => localTypes.length && remoteTypes.length &&
    [...localTypes, ...remoteTypes].every(type => type === 'host'));
  const offerStun = !proxyOnly && !publicStun && stalled.some(sample => !sample.servers.length);
  const noRelay = stalled.some(sample => !['preparing','ready','active','standby'].includes(sample.linkRelayState) && !sample.servers.some(type=>type==='turn'||type==='turns') &&
    !sample.localTypes.includes('relay') && !sample.remoteTypes.includes('relay'));
  return { stalled: stalled.length > 0, hostOnly, offerStun, noRelay };
}

export function roomReport({ media, selectedPeerId, playback, graphics, environment, session, peers, stats, screenStream, protectedSound, captureSoundMode, audioLost, micMuted, deafened, micInput, micGain, outputLatency, lastCallRecovery, routeTimeline }) {
  const audio = protectedSound?.track?.readyState === 'live';
  const localSlot = peers.find(p => p.id === session?.selfId)?.slot;
  const lines = [
    'CRAFTCODE LINK ' + environment.version + ' · ' + new Date().toISOString(),
    [environment.platform, environment.osRelease, environment.arch, 'Electron', environment.electron].join(' '),
    session ? tr('Мой слот ') + localSlot + (session.role === 'host' ? tr(' (создатель)') : tr(' (гость)')) : tr('Вне комнаты'),
    tr('Микрофон ') + (micMuted ? tr('выключен') : tr('включён')) + tr(' · входящий звук ') + (deafened ? tr('выключен') : tr('включён')),
    tr('Мой экран ') + (screenStream ? tr('включён') : tr('выключен')) + tr(' · системный звук ') +
      (audio ? captureSoundMode==='application'||captureSoundMode==='game'?tr('WASAPI, только выбранное приложение'):tr('WASAPI, процессы звонка исключены') : audioLost ? tr('недоступен, только изображение') : tr('выключен')),
  ];
  const consistency=installationMessage(environment.installation);
  if(consistency)lines.push(tr('Проверка установки')+' · '+consistency);
  if(lastCallRecovery){
    const cause=lastCallRecovery.timedOut?tr('Нет ответа от создателя комнаты'):tr('Канал связи с комнатой прервался');
    lines.push(cause+' · '+new Date(lastCallRecovery.lost).toISOString());
    if(lastCallRecovery.restored)lines.push(tr('Связь с комнатой восстановлена')+' · '+new Date(lastCallRecovery.restored).toISOString());
  }
  lines.push(...journalLines(routeTimeline));
  const timing=protectedSound?.timing;
  if(audio && Number.isFinite(timing?.peakQueueMs)){
    lines.push(tr('Очередь звука перед отправкой, пик за секунду')+' · '+timing.peakQueueMs+tr(' мс'));
    if(Number.isFinite(timing.reservoirTargetMs)&&timing.reservoirTargetMs>=24&&timing.reservoirTargetMs<=80)lines.push(tr('Целевой запас PCM перед кодированием')+' · '+timing.reservoirTargetMs+tr(' мс'));
    lines.push(tr('Опустошения очереди за трансляцию')+' · '+timing.underruns+' · '+tr('пропущено при переполнении')+' '+timing.droppedMs+tr(' мс'));
    if(Number.isFinite(timing.underrunMs))lines.push(tr('Заполнение без новых PCM за трансляцию')+' · '+timing.underrunMs+tr(' мс'));
    if(Number.isFinite(timing.nativePeakQueueMs)&&Number.isFinite(timing.nativeDroppedMs))lines.push(tr('Очередь помощника захвата, пик за секунду')+' · '+timing.nativePeakQueueMs+tr(' мс')+' · '+tr('пропущено при переполнении')+' '+timing.nativeDroppedMs+tr(' мс'));
    if(Number.isFinite(timing.clockCorrectionPpm))lines.push(tr('Плавная коррекция темпа захвата')+' · '+Math.round(timing.clockCorrectionPpm)+' ppm');
    const w=timing.wasapi,valid=v=>Number.isSafeInteger(v)&&v>=0;
    if(w&&[0,1].includes(w.mmcssActive)&&[w.packetCount,w.discontinuityCount,w.timestampErrorCount,
      w.positionSamples,w.positionGapFrames,w.clockSamples,w.clockBackstepCount,w.writePeakUs,w.slowWriteCount].every(valid)){
      lines.push(tr('Планировщик звука Windows (MMCSS)')+' · '+tr(w.mmcssActive?'включён':'недоступен'));
      lines.push(tr('Сигналы разрывов WASAPI')+' · '+w.discontinuityCount+' · '+tr('ошибок меток времени')+' '+w.timestampErrorCount+' · '+tr('пакетов захвата')+' '+w.packetCount);
      lines.push(tr('Позиция захвата')+' · '+(w.positionSamples>0?tr('проверено переходов')+' '+w.positionSamples+' · '+tr('суммарный положительный разрыв позиции')+' '+Math.round(w.positionGapFrames/48)+tr(' мс'):tr('нет данных')));
      lines.push(tr('Часы захвата (QPC)')+' · '+(w.clockSamples>0?tr('проверено переходов')+' '+w.clockSamples+' · '+tr('обратных скачков')+' '+w.clockBackstepCount:tr('нет данных')));
      lines.push(tr('Запись PCM в канал помощника')+' · '+tr('пиковое ожидание за трансляцию')+' '+(w.writePeakUs/1000).toFixed(1)+tr(' мс')+' · '+tr('записей от 10 мс')+' '+w.slowWriteCount);
    }
  }
  if (micInput) {
    const flag = v => typeof v === 'boolean' ? (v ? tr('включён') : tr('выключен')) : tr('нет данных');
    lines.push(tr('Обработка микрофона') + ' · AEC ' + flag(micInput.echoCancellation) + ' · NS ' + flag(micInput.noiseSuppression) +
      ' · AGC ' + flag(micInput.autoGainControl) + ' · ' + tr('Громкость вашего голоса') + ' ' + micGain + '%');
  }
  const watched=peers.find(p=>p.id===selectedPeerId && p.sharing && p.slot!==localSlot);
  if (watched && Number.isFinite(outputLatency) && outputLatency >= 0) {
    lines.push(tr('Устройство вывода · оценка задержки звука ')+Math.round(outputLatency*1000)+tr(' мс'));
  }
  if(watched && media?.watchBuffer){
    const requested=media.watchBuffer.preferences.get(watched.id)||0;
    const forwarding=media.isHost && peers.length>2;
    lines.push(tr('Буфер просмотра')+' · '+tr('слот ')+watched.slot+' · '+(!forwarding && requested?requested+tr(' мс'):tr('Авто')));
  }
  if(graphics){
    const g=graphics;
    if(g.early)lines.push(tr('Игровой приём видео включён'));
    lines.push(tr('Кодирование экрана · ')+(g.applied?tr('GPU при доступности'):'CPU')+tr(' · аппаратный кодировщик Chromium: ')+(g.encode||tr('нет данных')));
  }
  const track=screenStream?.getVideoTracks()[0],capture=track?.getSettings();
  if(isFastGameTrack(track))lines.push(tr('Захват игры')+' · '+(nativeGame(track)?'Windows Graphics Capture · D3D11 · NV12':'Chromium'));
  if(capture)lines.push(tr('Настройки захвата ')+(capture.width??'—')+'×'+(capture.height??'—')+' · '+(Number.isFinite(capture.frameRate)?Math.round(capture.frameRate*10)/10:'—')+' FPS');
  const metric=(v,digits=1)=>Number.isFinite(v)?v.toFixed(digits):'—';
  const nonnegative=v=>Number.isFinite(v)&&v>=0;
  const shown=peers.find(p=>p.id===selectedPeerId&&p.sharing);
  if(shown&&playback?.slot===shown.slot&&Number.isInteger(playback.slot)&&playback.slot>=0&&playback.slot<=7&&
    nonnegative(playback.fps)&&Number.isSafeInteger(playback.dropped)&&playback.dropped>=0&&nonnegative(playback.seconds)&&playback.seconds>=1&&playback.seconds<=10){
    lines.push(tr('Отображение проигрывателем (оценка)')+' · '+tr('слот ')+playback.slot+' · '+metric(playback.fps)+' FPS · '+tr('пропущено проигрывателем')+' '+playback.dropped+' · '+tr('за интервал')+' '+metric(playback.seconds)+tr(' с'));
  }
  const reasons={cpu:tr('процессор'),bandwidth:tr('сеть'),none:tr('нет'),other:tr('другое')};
  const remotes = peers.filter(p => p.slot !== localSlot);
  const endpoints = session?.role === 'host' ? remotes : remotes.filter(p => p.id === session?.hostId);
  for (const ep of endpoints) {
    const sample = stats.get(ep.id);
    lines.push('', tr('Соединение со слотом ') + ep.slot + ' · ' + (sample?.state ?? tr('ожидание статистики')));
    if (!sample) continue;
    lines.push(tr('Замер ') + sample.sampledAt + ' · ICE ' + sample.iceState + ' / ' + sample.gatheringState +
      tr(' · локальных кандидатов ') + sample.localCandidates + (sample.rttMs === null ? '' : ' · RTT ' + sample.rttMs + tr(' мс')));
    if(sample.localTypes)lines.push(tr('Сервисы ICE: ')+([...new Set(sample.servers)].join(', ') || tr('не выданы'))+tr(' · локальные типы: ')+(sample.localTypes.join(', ')||tr('нет'))+tr(' · удалённые: ')+(sample.remoteTypes.join(', ')||tr('нет')),
      tr('Согласование ')+sample.sdpState+tr(' · удалённое описание ')+(sample.remoteSdp?tr('получено'):tr('ожидается'))+tr(' · канал данных ')+sample.chatState+tr(' · попыток восстановления ')+sample.attempts);
    if(sample.tcpFallback)lines.push(tr('Резервный режим: TURN по TCP/TLS'));
    const linkRelay={preparing:tr('подготовка'),ready:tr('маршрут подготовлен'),active:tr('используется'),standby:tr('в резерве'),unavailable:tr('недоступен')};
    if(linkRelay[sample.linkRelayState])lines.push(tr('Резервный канал LINK')+' · '+linkRelay[sample.linkRelayState]+' · '+tr('попыток')+' '+(sample.linkRelayAttempts||0));
    if(sample.iceFailures || sample.iceTimeouts)lines.push(tr('Сбои ICE')+' '+(sample.iceFailures||0)+' · '+tr('истечения времени ожидания')+' '+(sample.iceTimeouts||0));
    if(routeProblem([sample],{publicStun:true,proxyOnly:false}).noRelay)
      lines.push(tr('Прямой медиамаршрут пока не установлен. TURN не настроен, кандидатов ретранслятора нет.'));
    if(sample.iceErrors?.length)lines.push(tr('Коды ошибок сбора ICE: ')+sample.iceErrors.join(', '));
    lines.push(tr('Маршрут ')+(sample.linkRelayState==='active'?'LINK':sample.candidateType==='relay'?'TURN':sample.candidateType?tr('прямой'):'—')+
      tr(' · транспорт ')+(sample.protocol || '—')+(sample.relayProtocol?tr(' · до TURN ')+sample.relayProtocol:'')+
      tr(' · оценка доступной отдачи этого ПК ')+metric(sample.available>0?sample.available/1e6:null,2)+tr(' Мбит/с'));
    if(sample.adaptiveHeight||Number.isFinite(sample.adaptiveRate))lines.push(tr('Предел видео при адаптации · ')+(sample.adaptiveHeight?sample.adaptiveHeight+'p':tr('Исходные размеры'))+' / '+sample.adaptiveFps+' FPS'+(Number.isFinite(sample.adaptiveRate)?' / '+metric(sample.adaptiveRate/1e6,2)+tr(' Мбит/с'):''));
    if(Number.isFinite(sample.audioReserveBps)&&sample.audioReserveBps>0&&sample.audioReserveBps<=2464000)
      lines.push(tr('Расчётный резерв полосы для звука')+' · '+Math.round(sample.audioReserveBps/1000)+tr(' кбит/с'));
    if(sample.voicePressure===true)lines.push(tr('Голос: получен сигнал ухудшения воспроизведения'));
    if(sample.systemPressure===true)lines.push(tr('Звук экрана: получен сигнал ухудшения воспроизведения'));
    for(const a of sample.audio || []){
      const role=Number(a.mid)%3===0?tr('Голос'):tr('Звук экрана');
      lines.push(role+tr(' · слот ')+Math.floor(Number(a.mid)/3)+tr(' · маскирование потерь ')+metric(a.concealedPct)+tr('% · джиттер ')+metric(a.jitterMs)+tr(' мс · буфер ')+metric(a.bufferMs)+tr(' мс'));
      if([a.targetMs,a.minimumMs].some(Number.isFinite))lines.push(tr('  Цель буфера ')+metric(a.targetMs)+tr(' мс · сетевой минимум ')+metric(a.minimumMs)+tr(' мс'));
      if([a.acceleratedPct,a.deceleratedPct,a.lostPackets,a.discardedPackets,a.concealmentEvents].some(Number.isFinite)){
        lines.push(tr('  За интервал ')+metric(a.intervalSeconds)+tr(' с · коррекция темпа: ускорение ')+metric(a.acceleratedPct,2)+tr('% · замедление ')+metric(a.deceleratedPct,2)+'%');
        lines.push(tr('  Потери аудиопакетов ')+metric(a.lostPackets,0)+tr(' · отброшено ')+metric(a.discardedPackets,0)+tr(' · событий маскирования ')+metric(a.concealmentEvents,0));
      }
    }
    for(const a of sample.audioTx||[]){
      if(!['voice','system'].includes(a.role)||!Number.isInteger(a.slot)||a.slot<0||a.slot>7)continue;
      lines.push(tr('Отправка')+' · '+tr(a.role==='voice'?'Голос':'Звук экрана')+tr(' · слот ')+a.slot+tr(' · полезный битрейт ')+metric(Number.isFinite(a.bitrate)?a.bitrate/1000:null,0)+tr(' кбит/с')+tr(' · лимит ')+metric(Number.isFinite(a.cap)?a.cap/1000:null,0)+tr(' кбит/с'));
    }
    for(const v of sample.video || []){
      const out=v.direction==='out';
      lines.push((out?tr('Отправка'):tr('Приём'))+tr(' видео · слот ')+Math.floor(Number(v.mid)/3)+' · '+(v.codec || '—')+
        ' · '+(v.width || '—')+'×'+(v.height || '—')+' · '+metric(v.fps)+' FPS · '+metric(v.mbps,2)+tr(' Мбит/с'));
      const family=videoImplementation(out?v.encoder:v.decoder),pipe=v.pipeline;
      if(family)lines.push(tr(out?'  Кодировщик WebRTC · ':'  Декодер WebRTC · ')+(family==='other'?tr('другой'):family));
      if(typeof pipe?.powerEfficient==='boolean')lines.push(tr(out?'Энергоэффективный кодировщик WebRTC':'Энергоэффективный декодер WebRTC')+' · '+tr(pipe.powerEfficient?'да':'не отмечен'));
      if(out){
        const slot=Math.floor(Number(v.mid)/3);
        const profile=slot===localSlot?{fps:sample.fpsLimit,bitrate:sample.bitrateLimit}:media?.endpoints?.get(peers.find(p=>p.slot===slot)?.id)?.shareProfile;
        const size=v.sourceWidth>0 && v.sourceHeight>0?v.sourceWidth+'×'+v.sourceHeight+' · ':'';
        lines.push(tr('  Источник ')+size+metric(v.sourceFps)+tr(' FPS · настройки до адаптации ')+metric(profile?.fps,0)+' FPS / '+metric(profile?.bitrate/1e6)+tr(' Мбит/с · ограничение ')+(reasons[v.reason] || '—'));
        if(Number.isFinite(v.targetBitrate))lines.push(tr('  Целевой битрейт кодировщика · ')+metric(v.targetBitrate/1e6,2)+tr(' Мбит/с'));
      }
      else if(v.recent){
        const w=v.recent;
        lines.push(tr('  За последние ')+metric(w.seconds,0)+tr(' с · потеряно пакетов ')+metric(w.lost,0)+' ('+metric(w.lossPct)+'%)'+
          tr(' · замираний ')+metric(w.freezes,0)+tr(' · время замираний ')+metric(w.freezeSeconds)+tr(' с'));
      }
      if(!out)lines.push(tr('  За весь поток · пропущено кадров ')+metric(v.dropped,0)+tr(' · замираний ')+metric(v.freezes,0));
      if(pipe&&nonnegative(pipe.seconds)&&pipe.seconds>0&&pipe.seconds<=10){
        const rates=out?[[tr('захват'),pipe.captureFps],[tr('кодирование кадров'),pipe.encodedFps],[tr('отправка кадров'),pipe.sentFps]]:
          [[tr('получено кадров'),pipe.receivedFps],[tr('декодировано кадров'),pipe.decodedFps]];
        if(rates.some(([,rate])=>nonnegative(rate)))lines.push(tr('  Кадровый конвейер за интервал')+' '+metric(pipe.seconds)+tr(' с')+' · '+rates.map(([label,rate])=>label+' '+metric(nonnegative(rate)?rate:null)+' FPS').join(' · '));
        if(!out&&nonnegative(pipe.droppedFrames))lines.push(tr('  Пропущено кадров WebRTC за интервал')+' · '+metric(pipe.droppedFrames,0));
        if(out){
          if(nonnegative(pipe.sendQueueMs))lines.push(tr('  Очередь пакетов до сокета')+' · '+metric(pipe.sendQueueMs,2)+tr(' мс/пакет'));
          if(nonnegative(pipe.keyFrames)||nonnegative(pipe.resolutionChanges))lines.push(tr('  Ключевых кадров за интервал')+' '+metric(nonnegative(pipe.keyFrames)?pipe.keyFrames:null,0)+' · '+tr('изменений разрешения')+' '+metric(nonnegative(pipe.resolutionChanges)?pipe.resolutionChanges:null,0));
          const limits=pipe.limitationSeconds;
          if(limits&&['none','cpu','bandwidth','other'].some(key=>nonnegative(limits[key])))lines.push(tr('  Состояния ограничения за интервал')+' · '+['none','cpu','bandwidth','other'].map(key=>reasons[key]+' '+metric(nonnegative(limits[key])?limits[key]:null)+tr(' с')).join(' · '));
        }
      }
      if(!out && Number.isFinite(v.bufferMs))lines.push(tr('  Видео в буфере · ')+metric(v.bufferMs,0)+tr(' мс'));
      lines.push('  '+(out?tr('Кодирование'):tr('Декодирование'))+' '+metric(v.workMs)+tr(' мс/кадр'));
      lines.push(tr('  За весь поток · потери пакетов ')+metric(v.lost,0)+tr(' · джиттер ')+metric(v.jitterMs)+tr(' мс'));
    }
    for (const peer of session.role === 'host' ? [ep] : remotes) {
      const row = sample.inbound.find(r => r.slot === peer.slot);
      if (peer.sharing && Number.isFinite(row?.estimatedScreenSkewMs)) {
        lines.push(tr('Оценка WebRTC · звук минус видео · слот ')+peer.slot+' · '+row.estimatedScreenSkewMs+tr(' мс'));
      }
      lines.push(tr('Источник ') + peer.slot + tr(' · голос ') + (row?.voiceBytes ?? 0) + tr(' Б · экран ') + (row?.screenBytes ?? 0) +
        tr(' Б · звук стрима ') + (row?.systemBytes ?? 0) + tr(' Б · кадров декодировано ') + (row?.framesDecoded ?? 0));
    }
  }
  return lines.join('\n');
}
