import {tr, language} from './locale.mjs';

const STATE_TEXT = {
  idle: 'Запись выключена',
  recording: 'Идёт запись',
  ready: 'Запись остановлена',
  partial: 'Запись остановлена, отчёт частичный',
};
const ERROR_TEXT = {
  RECORDING_ACTIVE: 'Сначала остановите запись.',
  NO_REPORT: 'Готового отчёта пока нет.',
  NO_INCOMPLETE_SESSION: 'Незавершённых отчётов нет.',
  NOT_RECORDING: 'Запись уже остановлена.',
  INVALID_MARKER: 'Выберите причину отметки.',
  INVALID_CORRELATION_ID: 'ID корреляции должен содержать 16–32 символа: латинские цифры и буквы a–f.',
  INVALID_COMMAND: 'Некорректная команда.',
  OPEN_FOLDER_FAILED: 'Не удалось открыть папку логов. Проверьте доступ к диску.',
  ARCHIVE_TOO_LARGE: 'Отчёт слишком большой для экспорта.',
  INTERNAL_ERROR: 'Не удалось выполнить действие. Повторите попытку.',
};

function errorText(error) {
  const raw = String(error?.message || '');
  const match = /([A-Z][A-Z0-9_]{2,})\s*$/.exec(raw);
  return tr(ERROR_TEXT[match?.[1]] || 'Не удалось выполнить действие. Повторите попытку.');
}

export function bindDiagnosticsControls($, api) {
  const panel = $('pref-diagnostics');
  const feedback = $('diagFeedback');
  const ids = ['diagStart', 'diagStop', 'diagOpen', 'diagMarker', 'diagExport', 'diagRecover', 'diagDelete',
    'diagMarkerKind', 'diagMarkerNote', 'diagIncludeNote', 'diagCorrelationInput'];
  let state = null, busy = false, pollTimer = null;

  const number = (value, digits = 0) => new Intl.NumberFormat(language, {maximumFractionDigits: digits}).format(value);
  const size = value => {
    if (!Number.isFinite(value) || value < 0) return '—';
    const units = ['Б', 'КиБ', 'МиБ', 'ГиБ'];
    let n = value, i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    return number(n, i ? 1 : 0) + ' ' + tr(units[i]);
  };
  const duration = ms => {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    const two = v => String(v).padStart(2, '0');
    return h ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
  };

  function render() {
    const s = state;
    const recording = !!s?.recording;
    const currentState = recording ? 'recording' : s?.state || 'idle';
    $('diagState').textContent = tr(STATE_TEXT[currentState] || STATE_TEXT.idle);
    $('diagState').dataset.state = currentState;
    $('diagCorrelation').hidden = !s?.correlationId;
    $('diagCorrelation').textContent = s?.correlationId ? tr('ID корреляции: ') + s.correlationId : '';
    $('diagDuration').textContent = duration(s?.durationMs);
    $('diagSize').textContent = size(s?.bytes);
    $('diagEvents').textContent = number(s?.events || 0);
    $('diagErrors').textContent = number(s?.errors || 0);
    $('diagMarkers').textContent = number(s?.markers || 0);
    $('diagFree').textContent = Number.isFinite(s?.freeBytes) ? size(s.freeBytes) : '—';
    const incomplete = Array.isArray(s?.incomplete) ? s.incomplete.length : 0;
    $('diagRecover').hidden = recording || !incomplete;
    $('diagRecover').textContent = incomplete > 1
      ? tr('Восстановить незавершённый отчёт') + ' (' + number(incomplete) + ')'
      : tr('Восстановить незавершённый отчёт');
    const report = s?.lastReport;
    $('diagReportInfo').textContent = report
      ? tr('Последний отчёт: ') + report.name + ' · ' + size(report.bytes) +
        (report.sha256 ? ' · SHA-256 ' + report.sha256.slice(0, 16) + '…' : '') +
        (report.partial ? ' · ' + tr('частичный') : '') + (report.recovered ? ' · ' + tr('восстановлен') : '')
      : '';
    const blocked = busy || !s;
    $('diagStart').hidden = recording;
    $('diagStop').hidden = !recording;
    for (const id of ids) {
      const el = $(id);
      if (el && 'disabled' in el) el.disabled = blocked;
    }
    if (!recording) $('diagMarker').disabled = true;
    else $('diagMarker').disabled = blocked;
    $('diagStart').disabled = blocked || s?.state === 'recording';
    $('diagExport').disabled = blocked || recording || !report;
    $('diagDelete').disabled = blocked || (recording && !report && !incomplete && !s?.reports);
    $('diagOpen').disabled = blocked;
    $('diagRecover').disabled = blocked;
    $('diagCorrelationInput').disabled = blocked || recording;
    panel.setAttribute('aria-busy', String(busy));
  }

  async function call(op, extra = {}) {
    if (busy || !api?.diagnostics) return null;
    busy = true;
    render();
    try {
      const result = await api.diagnostics({op, ...extra});
      if (result?.status) state = result.status;
      return result;
    } catch (error) {
      feedback.textContent = errorText(error);
      return null;
    } finally {
      busy = false;
      render();
    }
  }

  async function refresh() {
    if (!api?.diagnostics) return;
    if (busy) return;
    try {
      const result = await api.diagnostics({op: 'status'});
      if (result?.status) { state = result.status; render(); }
    } catch (error) { feedback.textContent = errorText(error); }
  }

  async function action(op, extra, success) {
    feedback.textContent = '';
    const result = await call(op, extra);
    if (!result) return;
    if (result.cancelled) { feedback.textContent = tr('Удаление отменено.'); return; }
    if (typeof success === 'function') feedback.textContent = success(result);
    else if (success) feedback.textContent = tr(success);
  }

  $('diagStart').onclick = () => {
    const correlationId = $('diagCorrelationInput').value.trim().toLowerCase();
    if (correlationId && !/^[a-f0-9]{16,32}$/.test(correlationId)) {
      feedback.textContent = tr('ID корреляции должен содержать 16–32 символа: латинские цифры и буквы a–f.');
      return;
    }
    return action('start', correlationId ? {correlationId} : {}, 'Запись начата. Воспроизведите проблему и добавьте отметку.');
  };
  $('diagStop').onclick = () => action('stop', {}, result =>
    result.status?.state === 'partial'
      ? tr('Запись остановлена, но отчёт сохранён частично. Откройте папку логов и проверьте файлы.')
      : tr('Запись остановлена. Отчёт готов.'));
  $('diagOpen').onclick = () => action('open-folder', {}, 'Папка логов открыта.');
  $('diagMarker').onclick = () => {
    const kind = $('diagMarkerKind').value;
    const includeNote = $('diagIncludeNote').checked;
    const note = includeNote ? $('diagMarkerNote').value : '';
    return action('marker', {markerKind: kind, note, includeNote}, result => {
      $('diagMarkerNote').value = '';
      $('diagIncludeNote').checked = false;
      if (kind === 'INPUT_STOPPED') {
        try { window.dispatchEvent(new Event('craftlink:input-stopped')); } catch {}
      }
      return result.marker?.noteIncluded
        ? tr('Отметка добавлена вместе с заметкой.')
        : tr('Отметка добавлена.');
    });
  };
  $('diagExport').onclick = () => action('export', {}, result =>
    result.report ? tr('Отчёт готов: ') + result.report.name + ' · ' + size(result.report.bytes) : 'Отчёт готов.');
  $('diagRecover').onclick = () => action('recover', {}, result =>
    result.status?.state === 'partial'
      ? tr('Незавершённый отчёт восстановлен как частичный.')
      : tr('Незавершённый отчёт восстановлен.'));
  $('diagDelete').onclick = () => action('delete', {}, result =>
    tr('Локальные записи удалены. Сеансов: ') + (result.deleted?.sessions ?? 0) + tr(', отчётов: ') + (result.deleted?.reports ?? 0));

  pollTimer = setInterval(() => {
    if (!panel || panel.hidden || busy) return;
    const dialog = $('settingsDialog');
    if (dialog && !dialog.open) return;
    refresh();
  }, 1200);

  return {
    refresh,
    stop() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } },
  };
}
