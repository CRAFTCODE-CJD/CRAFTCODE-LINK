'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const api = window.linkBoard;
  const rows = [$('line0'), $('line1'), $('line2')];
  let lang = 'ru', phase = 'connecting', role = null, revision = 0;
  let selected = null, caret = null, point = null, lastRevision = -1;
  let finished = false, pending = false;
  const t = (ru, en) => lang === 'ru' ? ru : en;
  const helper = () => role === 'helper' && phase === 'agreed' && !finished;
  const lineLength = () => selected === null ? 0 : rows[selected].lastElementChild.textContent.length;
  const validText = s => /^[\p{L}\p{Nd} .,!?-]+$/u.test(s);

  function labels() {
    document.documentElement.lang = lang;
    $('boardTitle').textContent = t('Доска помощи', 'Help board');
    document.title = $('boardTitle').textContent + ' · LINK';
    $('peerLabel').textContent = role === 'owner' ? t('Помощник', 'Helper') : t('Владелец', 'Owner');
    $('accept').textContent = t('Принять приглашение', 'Accept invitation');
    $('confirm').textContent = t('Разрешить правки', 'Allow edits');
    $('notesTitle').textContent = t('Заметки', 'Notes');
    $('roleLabel').textContent = helper() ? t('Выберите строку для правки', 'Choose a line to edit')
      : t('Помощник может дополнять строки', 'Your helper can add text');
    $('text').setAttribute('aria-label', t('Текст для выбранной строки', 'Text for the selected line'));
    $('append').textContent = t('Добавить', 'Add');
    $('markTitle').textContent = t('Отметка', 'Marker');
    $('markHint').textContent = helper() ? t('Щелчок или стрелки и Enter', 'Click, or use arrow keys and Enter')
      : t('Место указывает помощник', 'Your helper places the marker');
    $('privacy').textContent = finished ? t('Содержимое доски удалено.', 'Board content cleared.')
      : t('Если кто-то переключится в другое окно, доступ прекратится и доска очистится.',
          'If either of you switches windows, access ends and the board clears.');
    $('stopLabel').textContent = finished ? t('Закрыть', 'Close')
      : phase === 'agreed' ? t('Остановить', 'Stop')
      : phase === 'awaiting-peer' && role === 'helper' ? t('Отказаться', 'Decline') : t('Отменить', 'Cancel');
  }

  function gate() {
    const invited = phase === 'awaiting-peer' && role === 'helper';
    const confirming = phase === 'awaiting-owner' && role === 'owner';
    $('gate').hidden = phase === 'agreed';
    $('work').hidden = !$('gate').hidden;
    $('accept').hidden = !invited;
    $('confirm').hidden = !confirming;
    $('accept').disabled = $('confirm').disabled = pending;
    const [status, title] = {
      connecting: [t('Подключение', 'Connecting'), t('Открываем доску…', 'Opening the board…')],
      'awaiting-peer': invited
        ? [t('Приглашение', 'Invitation'), t('Помочь на доске?', 'Help on this board?')]
        : [t('Ожидание', 'Waiting'), t('Ждём ответа помощника', 'Waiting for your helper')],
      'awaiting-owner': confirming
        ? [t('Подтверждение', 'Confirmation'), t('Разрешить правки на этой доске?', 'Allow edits on this board?')]
        : [t('Ожидание', 'Waiting'), t('Ждём разрешения владельца', 'Waiting for the owner’s approval')],
      agreed: [t('На связи', 'Connected'), ''],
      closed: [t('Доступ закрыт', 'Access ended'), t('Работа на доске завершена', 'Board session ended')]
    }[phase];
    if ($('status').textContent !== status) $('status').textContent = status;
    $('gateTitle').textContent = title;
    $('scope').textContent = finished
      ? t('Чтобы продолжить, отправьте новое приглашение из комнаты.',
          'To continue, send a new invitation from the room.')
      : role === 'helper'
        ? t('После разрешения владельца вы сможете добавлять текст и ставить отметку только на этой доске. Доступа к другим окнам и файлам нет.',
            'Once the owner approves, you can add text and place a marker on this board only. This board grants no access to other windows or files.')
        : t('Помощник сможет добавлять текст и ставить отметку только на этой доске. Доска не даёт доступа к другим окнам и файлам.',
            'Your helper will be able to add text and place a marker on this board only. This board grants no access to other windows or files.');
  }

  function validate() {
    const input = $('text'), value = input.value, remaining = Math.min(64, 256-lineLength());
    const error = value.length > remaining ? t('Сократите текст до ' + remaining + ' знаков.', 'Shorten the text to ' + remaining + ' characters.')
      : value && !validText(value) ? t('Допустимы буквы, цифры, пробел и . , ! ? -', 'Use letters, numbers, spaces and . , ! ? -')
      : '';
    input.disabled = !helper() || selected === null || !remaining;
    input.placeholder = selected === null ? t('Сначала выберите строку', 'Select a line first')
      : !remaining ? t('Строка заполнена', 'Line full')
      : t('Дополнить строку ' + (selected+1), 'Add to line ' + (selected+1));
    input.setAttribute('aria-invalid', String(!!error));
    $('feedback').toggleAttribute('data-error', !!error);
    $('feedback').textContent = error || (!remaining
      ? t('Выберите другую строку.', 'Select another line.')
      : t('Не вводите пароли и личные данные.', 'Keep passwords and personal data private.'));
    $('count').textContent = selected === null || !remaining ? '' : value.length + ' / ' + remaining;
    $('append').disabled = input.disabled || !!error || !value || pending;
  }

  function drawPoint() {
    const p = caret || point;
    $('marker').setAttribute('visibility', p ? 'visible' : 'hidden');
    $('marker').classList.toggle('preview', !!caret);
    const x = ((p?.x ?? 0) / 1023 * 100) + '%', y = ((p?.y ?? 0) / 255 * 100) + '%';
    for (const c of $('marker').querySelectorAll('circle')) {
      c.setAttribute('cx', x);
      c.setAttribute('cy', y);
    }
    for (const n of [1,2]) {
      $('vertical').setAttribute('x'+n, x);
      $('horizontal').setAttribute('y'+n, y);
    }
    $('coordinates').classList.toggle('left', !!p && p.x >= 512);
    $('coordinates').textContent = p ? p.x + ' × ' + p.y : '';
  }

  function paint(doc) {
    const previous = selected;
    selected = doc.selected;
    for (let i=0; i<rows.length; i++) {
      const row = rows[i], content = row.lastElementChild;
      const empty = t('Пустая строка', 'Empty line');
      content.dataset.empty = empty;
      if (content.textContent !== doc.lines[i]) {
        content.textContent = doc.lines[i];
        if (selected === i) row.scrollIntoView({block:'nearest'});
      }
      row.setAttribute('aria-disabled', String(!helper()));
      row.setAttribute('aria-pressed', String(i === selected));
      row.setAttribute('aria-label', t('Строка ', 'Line ') + (i+1) + '. ' + (doc.lines[i] || empty));
    }
    if (selected !== null && previous !== selected) rows[selected].scrollIntoView({block:'nearest'});
    $('editor').hidden = !helper();
    $('point').disabled = !helper();
    point = doc.point;
    caret = null;
    drawPoint();
    validate();
  }

  function clear() {
    finished = true;
    phase = 'closed';
    document.body.dataset.phase = phase;
    role = null;
    $('peer').hidden = true;
    $('peerName').textContent = '';
    $('text').value = '';
    for (const row of rows) {
      row.lastElementChild.textContent = '';
      row.removeAttribute('aria-label');
      row.removeAttribute('aria-pressed');
    }
    selected = point = caret = null;
    drawPoint();
    labels();
    gate();
    validate();
  }

  function present(state) {
    if (!state || !Number.isSafeInteger(state.revision) || state.revision < lastRevision) return;
    if (finished && state.phase !== 'closed') return;
    lang = state.lang === 'en' ? 'en' : 'ru';
    revision = state.revision;
    if (lastRevision !== revision) pending = false;
    lastRevision = revision;
    if (!['helper','owner'].includes(state.role) ||
        !['connecting','awaiting-peer','awaiting-owner','agreed'].includes(state.phase)) return clear();
    role = state.role;
    phase = state.phase;
    document.body.dataset.phase = phase;
    $('peerName').textContent = state.name;
    $('peer').hidden = false;
    labels();
    gate();
    if (phase === 'agreed') {
      if (!state.document) return clear();
      paint(state.document);
    }
  }

  function send(action, ...args) {
    try { api.send(action,revision,...args); }
    catch { clear(); }
  }

  // One owner-authorized revision per change. In particular, never accept
  // a text submission while a different line is still being selected.
  function edit(action,...args) {
    if (pending || !helper()) return;
    pending = true;
    validate();
    send(action,...args);
  }

  function stop(event) {
    if (!event.isTrusted) return;
    clear();
    send('stop');
  }
  $('stop').addEventListener('click', stop);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && event.isTrusted && !event.repeat) {
      event.preventDefault();
      stop(event);
    }
  }, true);
  for (const op of ['accept','confirm']) $(op).addEventListener('click', event => {
    if (!event.isTrusted || pending || finished || $(op).hidden) return;
    pending = true;
    $(op).disabled = true;
    send(op);
  });
  rows.forEach((row,index) => {
    row.addEventListener('click', event => {
      if (event.isTrusted && helper() && index !== selected) edit('line',index);
    });
    row.addEventListener('keydown', event => {
      const list = $('lines');
      if (!event.isTrusted || list.scrollHeight <= list.clientHeight) return;
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        list.scrollBy(0, event.key === 'ArrowUp' ? -18 : 18);
      }
    });
  });
  function add(event) {
    if (!event.isTrusted || !helper() || pending || event.isComposing || event.repeat) return;
    validate();
    if ($('append').disabled) return;
    const value = $('text').value;
    $('text').value = '';
    edit('append',value);
  }
  $('text').addEventListener('input',validate);
  $('text').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      add(event);
    }
  });
  $('append').addEventListener('click',add);
  const clamp = (n,max) => Math.min(max, Math.max(0,n));
  $('point').addEventListener('keydown', event => {
    if (!event.isTrusted || !helper()) return;
    const offset = {ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[event.key];
    if (!offset) return;
    event.preventDefault();
    const p = caret || point || {x:512,y:128};
    caret = {x:clamp(p.x+offset[0]*(event.shiftKey?1:16),1023),y:clamp(p.y+offset[1]*(event.shiftKey?1:8),255)};
    drawPoint();
  });
  $('point').addEventListener('blur', () => {caret=null;drawPoint();});
  $('point').addEventListener('click', event => {
    if (!event.isTrusted || !helper()) return;
    const rect = $('map').getBoundingClientRect();
    const p = event.detail ? {
      x:clamp(Math.floor((event.clientX-rect.left)*1024/rect.width),1023),
      y:clamp(Math.floor((event.clientY-rect.top)*256/rect.height),255)
    } : caret || point || {x:512,y:128};
    edit('point',p.x,p.y);
  });
  for (const key of ['dragstart','dragover','drop','contextmenu']) {
    window.addEventListener(key, event => event.preventDefault(), true);
  }
  window.addEventListener('pagehide',clear);
  window.addEventListener('blur',() => {if (lastRevision >= 0) clear();});
  document.addEventListener('visibilitychange',() => {if (lastRevision >= 0 && document.hidden) clear();});
  if (api) {
    api.listen(present);
    api.send('ready',0);
  } else clear();
})();
