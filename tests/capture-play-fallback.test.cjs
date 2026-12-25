'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { validateEvent } = require('../src/diag/schema.cjs');
const { DiagnosticsManager } = require('../src/diag/manager.cjs');
const { GameCapture } = require('../src/game-capture.cjs');

const PROFILE = { width: 1920, height: 1080, fps: 60 };

async function loadCaptureMedia() {
  return import('../src/renderer/capture-media.mjs');
}

test('stream.capture diagnostic schema accepts bounded constraints/sourceId/error and rejects paths', () => {
  const fields = {
    sourceKind: 'game', stage: 'display-media', result: 'failed', errorName: 'InvalidCaptureConstraints',
    handlerReason: 'none', error: 'AbortError: Invalid capture constraints',
    constraints: JSON.stringify({ width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 } }),
    sourceId: 'window:123456:0', width: 1920, height: 1080, fps: 60, together: true,
  };
  assert.equal(validateEvent({ event: 'stream.capture', fields }).ok, true, JSON.stringify(validateEvent({ event: 'stream.capture', fields })));
  assert.equal(validateEvent({ event: 'stream.capture', fields: { ...fields, error: 'C:/Users/Private/secret' } }).ok, false);
  assert.equal(validateEvent({ event: 'stream.capture', fields: { ...fields, sourceId: 'window:LINK secret title' } }).ok, false);
  assert.equal(validateEvent({ event: 'stream.capture', fields: { ...fields, constraints: 'x'.repeat(241) } }).ok, false);
  assert.equal(validateEvent({ event: 'stream.capture', fields: { ...fields, handlerReason: 'wgc_active' } }).ok, false);
});

test('play-together fallback: basic constraints first, then re-armed selection and basic retry after Invalid capture constraints', async () => {
  const { acquireDisplayStream, captureErrorName, captureErrorText, isCaptureConstraintsError, displayMediaOptions } = await loadCaptureMedia();
  const calls = [], logs = [], selections = [];
  const error = Object.assign(new Error('Invalid capture constraints'), { name: 'AbortError' });
  assert.equal(isCaptureConstraintsError(error), true);
  assert.equal(captureErrorName(error), 'InvalidCaptureConstraints');
  assert.equal(captureErrorText(error), 'AbortError: Invalid capture constraints');
  const stream = { id: 'stream-basic' };
  let attempt = 0;
  const result = await acquireDisplayStream({
    getDisplayMedia: async options => {
      calls.push(options);
      attempt += 1;
      if (attempt === 1) throw error;
      return stream;
    },
    selectSource: async () => { selections.push('reselect'); return { token: 'new-token' }; },
    profile: PROFILE, play: true, source: { id: 'window:777:0', type: 'window' },
    log: event => logs.push(event),
  });
  assert.equal(result.stream, stream);
  assert.equal(result.basic, true);
  assert.equal(result.token, 'new-token');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].video, true, 'Play together must not send hard width/height/frameRate constraints first');
  assert.equal(calls[1].video, true);
  assert.equal(calls[0].audio, false);
  assert.equal(selections.length, 1, 'selection is re-armed exactly once after the consumed request');
  assert.equal(logs.length, 3);
  assert.equal(logs[0].stage, 'display-media');
  assert.equal(logs[0].result, 'failed');
  assert.equal(logs[0].sourceId, 'window:777:0');
  assert.equal(logs[0].sourceKind, 'game');
  assert.equal(logs[0].errorName, 'InvalidCaptureConstraints');
  assert.match(logs[0].error, /Invalid capture constraints/);
  assert.match(logs[0].constraints, /^true$/);
  assert.equal(logs[1].stage, 'fallback');
  assert.equal(logs[1].result, 'fallback');
  assert.equal(logs[2].stage, 'fallback');
  assert.equal(logs[2].result, 'ok');
  // Options are renderer-controlled plain values; no arbitrary mandatory flags.
  assert.deepEqual(displayMediaOptions(PROFILE, { basic: true }), { video: true, audio: false, systemAudio: 'exclude', selfBrowserSurface: 'exclude' });
  assert.deepEqual(displayMediaOptions(PROFILE).video, { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 } });
});

test('normal capture keeps profile constraints first and falls back to basic constraints only for constraints errors', async () => {
  const { acquireDisplayStream } = await loadCaptureMedia();
  const calls = [], selections = [];
  const error = Object.assign(new Error('Invalid capture constraints'), { name: 'AbortError' });
  let attempt = 0;
  const stream = { id: 'stream-normal' };
  const result = await acquireDisplayStream({
    getDisplayMedia: async options => { calls.push(options); attempt += 1; if (attempt === 1) throw error; return stream; },
    selectSource: async () => { selections.push('reselect'); return { token: 'normal-token' }; },
    profile: PROFILE, play: false, source: { id: 'window:777:0', type: 'window' },
  });
  assert.equal(result.stream, stream);
  assert.equal(result.basic, true);
  assert.equal(result.token, 'normal-token');
  assert.deepEqual(calls[0].video, { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 } });
  assert.equal(calls[1].video, true);
  assert.equal(selections.length, 1);

  // User denial is not a constraints error: no re-selection or retry.
  const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  let deniedCalls = 0, deniedSelections = 0;
  await assert.rejects(acquireDisplayStream({
    getDisplayMedia: async () => { deniedCalls += 1; throw denied; },
    selectSource: async () => { deniedSelections += 1; return { token: 'x' }; },
    profile: PROFILE, play: true, source: { id: 'window:777:0', type: 'window' },
  }), error => error === denied);
  assert.equal(deniedCalls, 1);
  assert.equal(deniedSelections, 0);
});

test('GameCapture: stop/timeout during pending owner inspection cancels stale WGC start', async () => {
  const owner = { window: 55, process: 22, thread: 44, started: '134180035109452818' };
  const selection = { together: true, token: 'cancel-token', id: 'window:55:0', owner };
  const frame = { send() {} };
  let releaseInspect;
  const inspect = () => new Promise(resolve => { releaseInspect = () => resolve(owner); });
  const calls = [];
  const native = { start() { calls.push('start'); return 1; }, stop() { calls.push('stop'); } };
  const capture = new GameCapture({
    textures: { importSharedTexture() {}, sendSharedTexture() {} }, inspect, load: () => native,
    authorized: () => true, commit() {},
  });
  const pending = capture.start({ op: 'start', token: 'cancel-token', width: 1920, height: 1080 }, selection, frame);
  assert.equal(capture.command({ op: 'stop', token: 'cancel-token' }), false, 'no active session yet, but cancellation is recorded');
  releaseInspect();
  assert.equal(await pending, false);
  assert.equal(capture.active, null);
  assert.deepEqual(calls, [], 'stale WGC worker must never start after renderer timeout/stop');
});

test('diagnostics record stream.capture with the active correlationId', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'link-capture-diag-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const manager = new DiagnosticsManager({
    directory: dir,
    appInfo: { version: '0.9.1', platform: 'win32', arch: 'x64', osBuild: 22631, electron: '45.2.3', node: '26.15.0' },
    now: () => 1766500000000, monotonic: () => 1000,
  });
  await manager.start({ correlationId: 'abcdef0123456789' });
  const fields = {
    sourceKind: 'game', stage: 'display-media', result: 'failed', errorName: 'InvalidCaptureConstraints',
    error: 'AbortError: Invalid capture constraints', constraints: '{"width":{"ideal":1920,"max":1920}}',
    sourceId: 'window:777:0', width: 1920, height: 1080, fps: 60, together: true,
  };
  assert.equal(manager.record({ event: 'stream.capture', fields, severity: 'error' }), true);
  if (manager.flushing) await manager.flushing;
  const file = path.join(manager.active.dir, 'events', 'events-0001.jsonl');
  const lines = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const event = lines.find(item => item.event === 'stream.capture');
  assert.ok(event, 'stream.capture event written');
  assert.equal(event.correlationId, 'abcdef0123456789');
  assert.equal(event.severity, 'error');
  assert.equal(event.fields.sourceId, 'window:777:0');
  assert.match(event.fields.constraints, /1920/);
  assert.equal(event.fields.error, 'AbortError: Invalid capture constraints');
  await manager.stop('user');
  assert.equal(manager.last.counts.errors, 1);
  assert.equal(manager.last.counts.bySeverity.error, 1);
  const sessions = await fs.readdir(path.join(dir, 'sessions'));
  const sessionDir = path.join(dir, 'sessions', sessions[0]);
  const summary = JSON.parse(await fs.readFile(path.join(sessionDir, 'summary.json'), 'utf8'));
  const manifest = JSON.parse(await fs.readFile(path.join(sessionDir, 'manifest.json'), 'utf8'));
  assert.equal(summary.counts.errors, 1);
  assert.equal(summary.counts.bySeverity.error, 1);
  assert.equal(summary.firstError?.event, 'stream.capture');
  assert.equal(summary.lastError?.event, 'stream.capture');
  assert.equal(manifest.counts.errors, 1);
  assert.equal(manifest.counts.bySeverity.error, 1);
});

test('transient NotReadableError retries once with basic constraints and reports the re-armed token', async () => {
  const { acquireDisplayStream } = await loadCaptureMedia();
  const calls = [], logs = [], tokens = [], constraintsSeen = [];
  const playError = Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' });
  let attempt = 0;
  const stream = { id: 'stream-after-not-readable' };
  const result = await acquireDisplayStream({
    getDisplayMedia: async options => { calls.push(options); attempt += 1; if (attempt === 1) throw playError; return stream; },
    selectSource: async () => ({ token: 'rearmed-token' }),
    onToken: value => tokens.push(value),
    onConstraints: value => constraintsSeen.push(value),
    profile: PROFILE, play: false, source: { id: 'window:777:0', type: 'window' },
    log: event => logs.push(event),
  });
  assert.equal(result.stream, stream);
  assert.equal(result.basic, true);
  assert.equal(result.token, 'rearmed-token');
  assert.deepEqual(tokens, ['rearmed-token'], 'cleanup learns the latest re-armed token even before the retry result');
  assert.deepEqual(constraintsSeen, [JSON.stringify({ width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 } }), 'true']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].video, { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 } });
  assert.equal(calls[1].video, true);
  assert.equal(logs[0].stage, 'display-media');
  assert.equal(logs[0].result, 'failed');
  assert.equal(logs[0].errorName, 'NotReadableError');
  assert.match(logs[0].error, /Could not start video source/);
  assert.equal(logs[1].stage, 'fallback');
  assert.equal(logs[1].result, 'fallback');
  assert.equal(logs[2].stage, 'fallback');
  assert.equal(logs[2].result, 'ok');
});

test('regression: play capture failure releases selection/WGC, then normal window share retries with clean state', async () => {
  const { acquireDisplayStream, releaseFailedCapture, captureErrorName } = await loadCaptureMedia();
  assert.equal(captureErrorName(Object.assign(new Error('Could not start video source'), { name: 'TrackStartError' })), 'NotReadableError');
  const logs = [], resets = [], aborted = [];
  const playError = Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' });
  const controller = new AbortController();
  controller.signal.addEventListener('abort', () => aborted.push(true));
  let playCalls = 0, playReselects = 0;
  // 1) Play-together attempt fails with NotReadableError on both the first
  // basic request and the single bounded retry after re-arming selection.
  await assert.rejects(acquireDisplayStream({
    getDisplayMedia: async () => { playCalls += 1; throw playError; },
    selectSource: async () => { playReselects += 1; return { token: 'play-rearm-token' }; },
    profile: PROFILE, play: true, source: { id: 'window:777:0', type: 'window' }, signal: controller.signal,
    log: event => logs.push(event),
  }), error => error === playError);
  assert.equal(playCalls, 2, 'NotReadableError is retried exactly once, never looped');
  assert.equal(playReselects, 1, 'the consumed one-time selection is re-armed once');
  assert.equal(logs[0].stage, 'display-media');
  assert.equal(logs[0].result, 'failed');
  assert.equal(logs[0].errorName, 'NotReadableError');
  assert.match(logs[0].error, /Could not start video source/);
  assert.equal(logs[0].sourceId, 'window:777:0');
  assert.equal(logs[1].stage, 'fallback');
  assert.equal(logs[1].result, 'fallback');
  assert.equal(logs[2].stage, 'fallback');
  assert.equal(logs[2].result, 'failed');
  assert.equal(logs[2].errorName, 'NotReadableError');
  assert.equal(logs[2].sourceId, 'window:777:0');
  // 2) Failure cleanup aborts pending work and clears the main-process selection/token.
  let stopped = 0;
  await releaseFailedCapture({
    controller, stream: { getTracks: () => [] }, stopVisual: () => { stopped += 1; },
    resetCapture: async token => { resets.push(token); }, token: 'play-token-1',
  });
  assert.equal(aborted.length, 1);
  assert.equal(stopped, 1);
  assert.deepEqual(resets, ['play-token-1']);
  // Cleanup is idempotent-safe when called again by finally.
  await releaseFailedCapture({ controller, stream: null, stopVisual: () => { stopped += 1; }, resetCapture: async token => { resets.push(token); }, token: 'play-token-1' });
  assert.deepEqual(resets, ['play-token-1', 'play-token-1']);
  // 3) Subsequent normal window share acquires with full profile constraints and no play token.
  const calls = [], normalStream = { id: 'normal-window-stream' };
  const normal = await acquireDisplayStream({
    getDisplayMedia: async options => { calls.push(options); return normalStream; },
    selectSource: async () => { throw new Error('normal success must not re-arm'); },
    profile: PROFILE, play: false, source: { id: 'window:888:0', type: 'window' },
    log: event => logs.push(event),
  });
  assert.equal(normal.stream, normalStream);
  assert.equal(normal.basic, false);
  assert.equal(normal.token, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].video, { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 } });
  assert.equal(calls[0].audio, false);
  assert.equal(logs.at(-1).sourceKind, 'window');
  assert.equal(logs.at(-1).sourceId, 'window:888:0');
  assert.equal(logs.at(-1).result, 'ok');
});

test('regression seq5-11: WGC refusal skips Chromium fallback; together handler/fallback keep game kind and constraints', async () => {
  const { captureSourceKind, captureEventSeverity, captureConstraintsValue } = require('../src/capture-events.cjs');
  assert.equal(captureSourceKind({ id: 'window:132072:0', together: true }), 'game');
  assert.equal(captureSourceKind({ id: 'window:132072:0', together: false }), 'window');
  assert.equal(captureSourceKind({ id: 'screen:0:0', together: false }), 'screen');
  assert.equal(captureEventSeverity({ result: 'failed' }), 'error');
  assert.equal(captureEventSeverity({ result: 'fallback' }), 'info');
  assert.equal(captureEventSeverity({ result: 'ok' }), 'info');
  assert.equal(captureConstraintsValue('true'), 'true');
  assert.equal(captureConstraintsValue('bad\u0000'), 'none');

  // 1) WGC OS refusal records a denial and clears the one-time selection.
  const owner = { window: 55, process: 22, thread: 44, started: '134180035109452818' };
  const selection = { together: true, token: 'seq-token', id: 'window:132072:0', owner };
  const frame = { send() {} };
  const native = { start(...args) { native.callback = args.pop(); return 1; }, stop() {} };
  const denied = [];
  const capture = new GameCapture({
    textures: { importSharedTexture() {}, sendSharedTexture() {} }, inspect: async () => owner,
    load: () => native, authorized: () => true, commit() {}, deny: value => denied.push(value),
  });
  assert.equal(await capture.start({ op: 'start', token: 'seq-token', width: 1280, height: 720 }, selection, frame), true);
  await capture.frame(capture.active, 0, 0x80070005, 0, null, 0);
  assert.equal(denied.length, 1);
  assert.equal(capture.active, null);
  assert.deepEqual(capture.denial('seq-token'), { denied: true, code: 0x80070005, reason: 'os_refusal' });
  assert.equal(capture.denial('seq-token'), null);

  // 2) The renderer receives the denial and throws before any Chromium fallback.
  const { captureGame } = await import('../src/renderer/game-capture.mjs');
  const prevGenerator = globalThis.MediaStreamTrackGenerator, prevVideoFrame = globalThis.VideoFrame;
  globalThis.MediaStreamTrackGenerator = class {
    constructor() { this.writable = { getWriter: () => ({ write: async () => {}, abort: async () => {} }) }; }
    stop() {}
  };
  globalThis.VideoFrame = class {};
  try {
    const ops = [];
    const deniedApi = {
      gameCapture: async options => {
        ops.push(options.op);
        if (options.op === 'start') return false;
        if (options.op === 'stop') return true;
        if (options.op === 'denial') return { denied: true, code: 0x80070005, reason: 'os_refusal' };
        return false;
      },
    };
    await assert.rejects(captureGame(deniedApi, 'seq-token', { width: 1280, height: 720 }, new AbortController().signal), error => {
      assert.equal(error.name, 'NotReadableError');
      assert.equal(error.wgcDenied, true);
      assert.equal(error.wgcCode, 0x80070005);
      assert.equal(error.wgcReason, 'os_refusal');
      assert.match(error.message, /Could not start video source \(WGC 0x80070005\)/);
      return true;
    });
    assert.deepEqual(ops, ['start', 'stop', 'denial']);
    // A non-denial WGC failure still returns null so Chromium fallback can run.
    ops.length = 0;
    const fallbackApi = {
      gameCapture: async options => {
        ops.push(options.op);
        if (options.op === 'start') return false;
        if (options.op === 'stop') return true;
        if (options.op === 'denial') return null;
        return false;
      },
    };
    assert.equal(await captureGame(fallbackApi, 'seq-token-fallback', { width: 1280, height: 720 }, new AbortController().signal), null);
    assert.deepEqual(ops, ['start', 'stop', 'denial']);
  } finally {
    if (prevGenerator === undefined) delete globalThis.MediaStreamTrackGenerator; else globalThis.MediaStreamTrackGenerator = prevGenerator;
    if (prevVideoFrame === undefined) delete globalThis.VideoFrame; else globalThis.VideoFrame = prevVideoFrame;
  }

  // 3) Non-denial together fallback keeps game sourceKind and basic constraints at every stage.
  const { acquireDisplayStream } = await loadCaptureMedia();
  const logs = [], constraints = [];
  const stream = { id: 'fallback-stream' };
  let attempts = 0;
  const result = await acquireDisplayStream({
    getDisplayMedia: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('Invalid capture constraints'), { name: 'AbortError' });
      return stream;
    },
    selectSource: async () => ({ token: 'seq-token-2' }),
    onConstraints: value => constraints.push(value),
    profile: { width: 1280, height: 720, fps: 60 }, play: true,
    source: { id: 'window:132072:0', type: 'window' },
    log: event => logs.push(event),
  });
  assert.equal(result.stream, stream);
  assert.deepEqual(constraints, ['true', 'true']);
  assert.deepEqual(logs.map(item => item.sourceKind), ['game', 'game', 'game']);
  assert.deepEqual(logs.map(item => item.constraints), ['true', 'true', 'true']);
  assert.deepEqual(logs.map(item => item.stage), ['display-media', 'fallback', 'fallback']);
  assert.deepEqual(logs.map(item => item.result), ['failed', 'fallback', 'ok']);
});

test('GameCapture.cancel stops an active session and cancels a pending start token', async () => {
  const owner = { window: 55, process: 22, thread: 44, started: '134180035109452818' };
  const selection = { together: true, token: 'cancel-2', id: 'window:55:0', owner };
  const frame = { send() {} };
  let releaseInspect;
  const inspect = () => new Promise(resolve => { releaseInspect = () => resolve(owner); });
  const calls = [];
  const native = { start() { calls.push('start'); return 1; }, stop() { calls.push('stop'); } };
  const capture = new GameCapture({ textures: { importSharedTexture() {}, sendSharedTexture() {} }, inspect, load: () => native, authorized: () => true, commit() {} });
  const pending = capture.start({ op: 'start', token: 'cancel-2', width: 1280, height: 720 }, selection, frame);
  assert.equal(capture.cancel('cancel-2'), false, 'pending start is marked cancelled');
  releaseInspect();
  assert.equal(await pending, false);
  assert.deepEqual(calls, [], 'native WGC never starts after cancel');
  // Active uncommitted session is stopped by cancel().
  const owner2 = { ...owner };
  const selection2 = { together: true, token: 'cancel-3', id: 'window:55:0', owner: owner2 };
  const capture2 = new GameCapture({ textures: { importSharedTexture() {}, sendSharedTexture() {} }, inspect: async () => owner2, load: () => native, authorized: () => true, commit() {} });
  assert.equal(await capture2.start({ op: 'start', token: 'cancel-3', width: 1280, height: 720 }, selection2, frame), true);
  assert.equal(capture2.cancel('cancel-3'), true);
  assert.equal(capture2.active, null);
  assert.deepEqual(calls, ['start', 'stop']);
  // A stopped marker never skips native.stop(): a retry/error flag must not leak WGC.
  calls.length = 0;
  const capture3 = new GameCapture({ textures: { importSharedTexture() {}, sendSharedTexture() {} }, inspect: async () => owner2, load: () => native, authorized: () => true, commit() {} });
  assert.equal(await capture3.start({ op: 'start', token: 'cancel-4', width: 1280, height: 720 }, { ...selection2, token: 'cancel-4' }, frame), true);
  capture3.active.stopped = true;
  capture3.stop(capture3.active, false);
  assert.equal(capture3.active, null);
  assert.deepEqual(calls, ['start', 'stop']);
});
