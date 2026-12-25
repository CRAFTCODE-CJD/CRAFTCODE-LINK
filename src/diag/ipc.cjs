'use strict';

const fs = require('node:fs/promises');
const { DiagnosticsManager } = require('./manager.cjs');

// Main-process diagnostics IPC. The caller (main.cjs) verifies that every
// command comes from the trusted renderer frame. This layer additionally
// accepts only a fixed command shape; no paths, URLs or arbitrary options are
// ever taken from the renderer.

const ACTION_BY_OP = Object.freeze({
  start: 'diagnostics.start', stop: 'diagnostics.stop', marker: 'diagnostics.marker',
  export: 'diagnostics.export', 'open-folder': 'diagnostics.open_folder',
  delete: 'diagnostics.delete', recover: 'diagnostics.recover',
});

function hasOnly(object, allowed) {
  return Object.keys(object).every(key => allowed.includes(key));
}

function createDiagnostics({
  directory, appInfo, limits, openFolder = async () => false,
  confirmDelete = async () => false, onError = () => {}, now, monotonic, uuid, randomBytes,
} = {}) {
  const manager = new DiagnosticsManager({ directory, appInfo, limits, onError, now, monotonic, uuid, randomBytes });
  let ready = null;
  const init = () => (ready ??= manager.init().catch(error => { ready = null; throw error; }));

  async function command(raw) {
    await init();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.op !== 'string') throw new Error('INVALID_COMMAND');
    const { op } = raw;
    const action = ACTION_BY_OP[op];
    let result;
    try {
      switch (op) {
        case 'status':
          if (!hasOnly(raw, ['op'])) throw new Error('INVALID_COMMAND');
          return { ok: true, status: await manager.status() };
        case 'start':
          if (!hasOnly(raw, ['op', 'correlationId'])) throw new Error('INVALID_COMMAND');
          if (raw.correlationId !== undefined && !/^[a-f0-9]{16,32}$/.test(String(raw.correlationId))) throw new Error('INVALID_CORRELATION_ID');
          result = await manager.start(raw.correlationId ? { correlationId: String(raw.correlationId) } : {});
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true, status: result };
        case 'stop':
          if (!hasOnly(raw, ['op'])) throw new Error('INVALID_COMMAND');
          result = await manager.stop('user');
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true, status: result };
        case 'marker': {
          if (!hasOnly(raw, ['op', 'markerKind', 'note', 'includeNote'])) throw new Error('INVALID_COMMAND');
          if (raw.note !== undefined && typeof raw.note !== 'string') throw new Error('INVALID_MARKER');
          if (raw.includeNote !== undefined && typeof raw.includeNote !== 'boolean') throw new Error('INVALID_MARKER');
          result = await manager.marker(raw.markerKind, { note: raw.note || '', includeNote: raw.includeNote === true });
          if (!result.ok) throw new Error('NOT_RECORDING');
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true, marker: result, status: await manager.status() };
        }
        case 'export': {
          if (!hasOnly(raw, ['op'])) throw new Error('INVALID_COMMAND');
          try {
            result = await manager.exportLatest();
          } catch (error) {
            if (error?.message === 'RECORDING_ACTIVE' || error?.message === 'NO_REPORT') {
              manager.record({ event: 'ui.action', fields: { action, result: 'error' } });
            }
            throw error;
          }
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true, report: result, status: await manager.status() };
        }
        case 'open-folder': {
          if (!hasOnly(raw, ['op'])) throw new Error('INVALID_COMMAND');
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          const opened = await openFolder(directory);
          if (opened) throw new Error('OPEN_FOLDER_FAILED');
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true };
        }
        case 'delete': {
          if (!hasOnly(raw, ['op'])) throw new Error('INVALID_COMMAND');
          const confirmed = await confirmDelete();
          if (!confirmed) {
            manager.record({ event: 'ui.action', fields: { action, result: 'cancelled' } });
            return { ok: false, cancelled: true, status: await manager.status() };
          }
          result = await manager.deleteRecordings();
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true, deleted: result, status: await manager.status() };
        }
        case 'recover':
          if (!hasOnly(raw, ['op'])) throw new Error('INVALID_COMMAND');
          result = await manager.recover();
          manager.record({ event: 'ui.action', fields: { action, result: 'ok' } });
          return { ok: true, status: result };
        default:
          throw new Error('INVALID_COMMAND');
      }
    } catch (error) {
      const code = typeof error?.message === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.message) ? error.message : 'INTERNAL_ERROR';
      const safe = new Error(code);
      safe.code = code;
      throw safe;
    }
  }

  return { manager, init, command };
}

module.exports = { createDiagnostics, ACTION_BY_OP };
