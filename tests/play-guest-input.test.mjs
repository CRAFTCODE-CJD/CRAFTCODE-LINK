import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  neutralSnapshot, padSnapshot, keyboardSnapshot, mouseSnapshot,
  armGuestInput, isSafeKeyCode, isSupportedKeyCode, SUPPORTED_KEY_CODES,
} from '../src/renderer/play-input.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function fakeEnv({pads = []} = {}) {
  const pointerCaptures = new Set();
  const captureCalls = [];
  const doc = {
    hidden: false,
    activeElement: null,
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (list) this.listeners.set(type, list.filter(item => item !== fn));
    },
    dispatchEvent(event) {
      event.target = this;
      for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
      return true;
    },
    hasFocus() { return true; },
  };
  const win = {
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (list) this.listeners.set(type, list.filter(item => item !== fn));
    },
    dispatchEvent(event) {
      for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
      return true;
    },
  };
  const element = {
    hidden: true,
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (list) this.listeners.set(type, list.filter(item => item !== fn));
    },
    dispatchEvent(event) {
      event.target = this;
      event.preventDefault = () => {};
      event.stopPropagation = () => {};
      for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
      return true;
    },
    focus() { doc.activeElement = this; },
    contains() { return false; },
    setPointerCapture(id) { captureCalls.push(['set', id]); pointerCaptures.add(id); },
    releasePointerCapture(id) { captureCalls.push(['release', id]); pointerCaptures.delete(id); },
    hasPointerCapture(id) { return pointerCaptures.has(id); },
  };
  const nav = { getGamepads: () => pads };
  return { doc, win, element, nav, pointerCaptures, captureCalls };
}

test('guest input snapshots follow RP-02 limits and clamp every untrusted value', () => {
  assert.deepEqual(neutralSnapshot('keyboard'), { type: 'keyboard', keys: [], modifiers: 0 });
  assert.deepEqual(neutralSnapshot('mouse'), { type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0 });
  assert.equal(isSafeKeyCode('KeyA'), true);
  assert.equal(isSafeKeyCode('Space'), true);
  assert.equal(isSafeKeyCode('bad code'), false);
  assert.equal(isSafeKeyCode('A'.repeat(30)), false);
  assert.equal(isSupportedKeyCode('KeyA'), true);
  assert.equal(isSupportedKeyCode('Numpad1'), true);
  assert.equal(isSupportedKeyCode('IntlBackslash'), true);
  assert.equal(isSupportedKeyCode('F13'), true);
  assert.equal(isSupportedKeyCode('MetaLeft'), false);
  assert.equal(isSupportedKeyCode('UnknownKey'), false);

  const pad = {
    connected: true, mapping: 'standard', id: 'Xbox', index: 0,
    axes: [0.5, -0.25, 1, -1],
    buttons: Array.from({ length: 17 }, (_, i) => ({
      pressed: i === 0 || i === 7,
      value: i === 6 ? 0.75 : i === 7 ? 1 : 0,
    })),
  };
  const snap = padSnapshot(pad);
  assert.equal(snap.type, 'pad');
  assert.equal(snap.buttons.length, 16);
  assert.equal(snap.buttons[0], 1);
  assert.equal(snap.buttons[7], 1);
  assert.equal(snap.axes.length, 4);
  assert.ok(Math.abs(snap.axes[0] - 0.5) < 0.001);
  assert.ok(Math.abs(snap.axes[1] + 0.25) < 0.001);
  assert.ok(Math.abs(snap.triggers[1] - 1) < 0.001);
  assert.equal(padSnapshot({ ...pad, connected: false }), null);
  assert.equal(padSnapshot({ ...pad, mapping: '' }), null);

  const keys = keyboardSnapshot(
    ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyJ', 'KeyK', 'KeyL', 'ShiftLeft', 'bad code', 'KeyA', 'F9'],
    0x02 | 0x01 | 0x10,
  );
  assert.deepEqual(keys.keys, ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyJ', 'KeyK']);
  assert.equal(keys.modifiers, 0x13);
  assert.equal(keys.keys.includes('ShiftLeft'), false);
  assert.equal(keys.keys.includes('F9'), false, 'Ctrl+Shift+F9 must never enter a snapshot');
  const noF9 = keyboardSnapshot(['KeyA', 'F9'], 0x03);
  assert.deepEqual(noF9.keys, ['KeyA']);
  assert.equal(keyboardSnapshot(['KeyA'], 0x1ff).modifiers, 0xff);
  assert.equal(keyboardSnapshot(['KeyA'], -5).modifiers, 0);
  // Numpad/ISO/extra keys the host MapKey supports stay; codes outside the
  // shared allowlist are dropped instead of reaching the backend as KEY_CODE.
  const extended = keyboardSnapshot(['Numpad1', 'IntlBackslash', 'F13', 'ContextMenu', 'UnknownKey', 'MetaLeft', 'KeyB'], 0);
  assert.deepEqual(extended.keys, ['Numpad1', 'IntlBackslash', 'F13', 'ContextMenu', 'KeyB']);
  for (const code of SUPPORTED_KEY_CODES) assert.equal(isSafeKeyCode(code), true, code);

  assert.deepEqual(mouseSnapshot({ buttons: 0xff, dx: 999999, dy: -999999, wheel: 999 }), {
    type: 'mouse', buttons: 0x1f, dx: 32767, dy: -32767, wheel: 127,
  });
  assert.deepEqual(mouseSnapshot({ buttons: -1, dx: 'x', dy: NaN, wheel: -999 }), {
    type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: -127,
  });
});

test('guest keyboard capture sends safe snapshots, blocks emergency combo and releases all on blur', () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'keyboard',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  assert.ok(surface);
  assert.equal(env.doc.activeElement, env.element);
  env.element.dispatchEvent({ type: 'keydown', code: 'ShiftLeft', shiftKey: true, isTrusted: true });
  env.element.dispatchEvent({ type: 'keydown', code: 'KeyA', shiftKey: true, isTrusted: true });
  env.element.dispatchEvent({ type: 'keydown', code: 'Space', isTrusted: true });
  assert.deepEqual(samples.at(-1), {
    type: 'keyboard', keys: ['KeyA', 'Space'], modifiers: 0x02,
  });
  env.element.dispatchEvent({ type: 'keyup', code: 'KeyA', isTrusted: true });
  assert.deepEqual(samples.at(-1).keys, ['Space']);
  // Blur must release held keys and stop the turn.
  env.element.dispatchEvent({ type: 'blur', relatedTarget: null });
  assert.equal(stops.at(-1), 'focus');
  assert.deepEqual(samples.at(-1), { type: 'keyboard', keys: [], modifiers: 0 });
  assert.equal(env.element.hidden, true);
  surface.close();

  // Emergency Ctrl+Shift+F9 stops locally, never sends F9, and sends neutral.
  const env2 = fakeEnv();
  const samples2 = [], stops2 = [];
  const surface2 = armGuestInput({
    element: env2.element, mode: 'keyboard',
    sample: snapshot => samples2.push(snapshot),
    stop: reason => stops2.push(reason),
    live: () => true, doc: env2.doc, win: env2.win, nav: env2.nav,
  });
  env2.element.dispatchEvent({ type: 'keydown', code: 'KeyW', isTrusted: true });
  env2.element.dispatchEvent({ type: 'keydown', code: 'ControlLeft', ctrlKey: true, isTrusted: true });
  env2.element.dispatchEvent({ type: 'keydown', code: 'F9', ctrlKey: true, shiftKey: true, isTrusted: true });
  assert.equal(stops2.at(-1), 'INPUT_STOPPED');
  assert.equal(samples2.some(snapshot => snapshot.keys?.includes('F9')), false);
  assert.deepEqual(samples2.at(-1), { type: 'keyboard', keys: [], modifiers: 0 });
  surface2.close();
});

test('guest mouse capture clamps movement/wheel, tracks buttons and releases on close', async () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'mouse',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  env.element.dispatchEvent({ type: 'pointermove', movementX: 50000, movementY: -50000, isTrusted: true });
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 0, dx: 32767, dy: -32767, wheel: 0 });
  env.element.dispatchEvent({ type: 'pointermove', movementX: 3, movementY: 4, isTrusted: true });
  await wait(25);
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 0, dx: 3, dy: 4, wheel: 0 });
  env.element.dispatchEvent({ type: 'pointerdown', button: 0, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 1);
  // Browser WheelEvent.deltaY > 0 is scroll down; HID wheel is positive up.
  // 1000 px = 10 notches -> 10 detents up = -10.
  env.element.dispatchEvent({ type: 'wheel', deltaY: 1000, isTrusted: true });
  assert.equal(samples.at(-1).wheel, -10);
  await wait(25);
  // A single Windows notch (~100 px, deltaMode 0) is one detent, not 100.
  env.element.dispatchEvent({ type: 'wheel', deltaY: 100, isTrusted: true });
  assert.equal(samples.at(-1).wheel, -1);
  await wait(25);
  env.element.dispatchEvent({ type: 'wheel', deltaY: -100, isTrusted: true });
  assert.equal(samples.at(-1).wheel, 1);
  await wait(25);
  // Line mode: three lines = three detents; fractional pixels accumulate.
  env.element.dispatchEvent({ type: 'wheel', deltaY: 3, deltaMode: 1, isTrusted: true });
  assert.equal(samples.at(-1).wheel, -3);
  await wait(25);
  env.element.dispatchEvent({ type: 'wheel', deltaY: 40, isTrusted: true });
  await wait(25);
  env.element.dispatchEvent({ type: 'wheel', deltaY: 40, isTrusted: true });
  await wait(25);
  assert.equal(samples.at(-1).wheel, 0, '80 px is not a full detent yet');
  env.element.dispatchEvent({ type: 'wheel', deltaY: 30, isTrusted: true });
  assert.equal(samples.at(-1).wheel, -1, '40+40+30 px accumulate to one detent');
  await wait(25);
  env.element.dispatchEvent({ type: 'pointerup', button: 0, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 0);
  surface.close();
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0 });
  assert.equal(stops.length, 0, 'panel-driven close must not call the stop callback');
});

test('guest mouse maps browser buttons to HID bits and keeps pointer capture for chorded buttons', () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'mouse',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  // HID: bit0 left, bit1 right, bit2 middle, bit3 back, bit4 forward.
  // Browser PointerEvent.button: 0 left, 1 middle, 2 right, 3 back, 4 forward.
  const expected = [[0, 0x01], [1, 0x04], [2, 0x02], [3, 0x08], [4, 0x10]];
  for (const [button, bit] of expected) {
    env.element.dispatchEvent({ type: 'pointerdown', button, pointerId: 1, isTrusted: true });
    assert.equal(samples.at(-1).buttons, bit, `pointerdown button ${button}`);
    env.element.dispatchEvent({ type: 'pointerup', button, pointerId: 1, isTrusted: true });
    assert.equal(samples.at(-1).buttons, 0, `pointerup button ${button}`);
  }
  // Chorded buttons (real mice share one pointerId): releasing the left button
  // while the right button is held must keep right pressed and capture held.
  env.element.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, isTrusted: true });
  env.element.dispatchEvent({ type: 'pointerdown', button: 2, pointerId: 1, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 0x03);
  env.element.dispatchEvent({ type: 'pointerup', button: 0, pointerId: 1, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 0x02, 'right button stays held after left release');
  assert.equal(env.element.hasPointerCapture(1), true, 'capture stays while a button is held');
  env.element.dispatchEvent({ type: 'pointerup', button: 2, pointerId: 1, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 0);
  assert.equal(env.element.hasPointerCapture(1), false, 'capture releases with the last button');
  assert.equal(stops.length, 0);
  surface.close();
});

test('guest keyboard ignores codes outside the host MapKey allowlist', () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'keyboard',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  env.element.dispatchEvent({ type: 'keydown', code: 'UnknownKey', isTrusted: true });
  env.element.dispatchEvent({ type: 'keydown', code: 'Numpad1', isTrusted: true });
  env.element.dispatchEvent({ type: 'keydown', code: 'IntlBackslash', isTrusted: true });
  env.element.dispatchEvent({ type: 'keydown', code: 'F13', isTrusted: true });
  env.element.dispatchEvent({ type: 'keydown', code: 'ContextMenu', isTrusted: true });
  assert.deepEqual(samples.at(-1), {
    type: 'keyboard', keys: ['Numpad1', 'IntlBackslash', 'F13', 'ContextMenu'], modifiers: 0,
  });
  assert.equal(samples.some(snapshot => snapshot.keys?.includes('UnknownKey')), false);
  assert.equal(stops.length, 0);
  surface.close();
});

test('guest keyboard allowlist matches HidMaestroBackend.MapKey in Backends.cs', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, '..', 'native', 'virtual-input', 'DeviceHost', 'Backends.cs'), 'utf8');
  const start = source.indexOf('private static HMKey? MapKey') >= 0 ? source.indexOf('private static HMKey? MapKey') : source.indexOf('MapKey(string code)');
  assert.ok(start >= 0, 'MapKey method found');
  const tail = source.slice(start);
  const end = tail.indexOf('\n    public BackendOutcome Apply');
  assert.ok(end > 0, 'MapKey method ends before Apply');
  const body = tail.slice(0, end);
  const literals = new Set([...body.matchAll(/"([A-Za-z][A-Za-z0-9]*)"/g)].map(match => match[1]));
  // Pattern-handled families in MapKey: KeyA-Z, Digit0-9, F1-F24, Numpad0-9.
  assert.match(body, /StartsWith\("Key"/);
  assert.match(body, /StartsWith\("Digit"/);
  assert.match(body, /StartsWith\("Numpad"/);
  for (const code of SUPPORTED_KEY_CODES) {
    const generated = /^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code) ||
      /^F([1-9]|1[0-9]|2[0-4])$/.test(code) || /^Numpad[0-9]$/.test(code);
    if (!generated) assert.ok(literals.has(code), `Backends.cs MapKey is missing ${code}`);
  }
});

test('guest mouse pointer capture tracks drag, release on up and clears on lost capture', async () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'mouse',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  env.element.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, isTrusted: true });
  assert.deepEqual(env.captureCalls, [['set', 7]]);
  assert.equal(env.element.hasPointerCapture(7), true);
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 1, dx: 0, dy: 0, wheel: 0 });
  env.element.dispatchEvent({ type: 'pointermove', movementX: 15, movementY: -7, pointerId: 7, isTrusted: true });
  await wait(25);
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 1, dx: 15, dy: -7, wheel: 0 });
  env.element.dispatchEvent({ type: 'pointerup', button: 0, pointerId: 7, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 0);
  assert.equal(env.element.hasPointerCapture(7), false);
  assert.deepEqual(env.captureCalls.at(-1), ['release', 7]);
  assert.equal(stops.length, 0);

  // Losing capture (pointer left the surface / capture dropped) must release
  // the held button with a neutral snapshot and never stop the grant.
  env.element.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 8, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 1);
  env.element.dispatchEvent({ type: 'lostpointercapture', pointerId: 8, isTrusted: true });
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0 });
  assert.equal(stops.length, 0);
  env.element.dispatchEvent({ type: 'pointermove', movementX: 4, movementY: 2, isTrusted: true });
  await wait(25);
  assert.equal(samples.at(-1).buttons, 0);
  assert.equal(samples.at(-1).dx, 4);
  assert.equal(samples.at(-1).dy, 2);
  surface.close();
  assert.equal(stops.length, 0);
});

test('guest mouse pointercancel resets buttons/deltas and sends a neutral snapshot', async () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'mouse',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  env.element.dispatchEvent({ type: 'pointerdown', button: 2, pointerId: 4, isTrusted: true });
  env.element.dispatchEvent({ type: 'pointermove', movementX: 9, movementY: 3, pointerId: 4, isTrusted: true });
  await wait(25);
  // Browser button 2 (right) maps to HID bit1 (0x02).
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 2, dx: 9, dy: 3, wheel: 0 });
  env.element.dispatchEvent({ type: 'pointercancel', pointerId: 4, isTrusted: true });
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0 });
  assert.equal(env.pointerCaptures.size, 0);
  assert.equal(samples.at(-1).buttons, 0);
  assert.equal(stops.length, 0);
  surface.close();
  assert.equal(stops.length, 0);
});

test('guest mouse visibilitychange releases all input and stops with focus once', () => {
  const env = fakeEnv();
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'mouse',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  env.element.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 5, isTrusted: true });
  assert.equal(samples.at(-1).buttons, 1);
  env.doc.hidden = true;
  env.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.deepEqual(samples.at(-1), { type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0 });
  assert.deepEqual(stops, ['focus']);
  assert.equal(env.element.hidden, true);
  assert.equal(env.pointerCaptures.size, 0);
  assert.equal((env.doc.listeners.get('visibilitychange') || []).length, 0);
  env.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.deepEqual(stops, ['focus']);
  surface.close();
});

test('guest pad capture polls a standard controller and releases when it disconnects', async () => {
  const pad = {
    connected: true, mapping: 'standard', id: 'Xbox', index: 0,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
  };
  const env = fakeEnv({ pads: [pad] });
  const samples = [], stops = [];
  const surface = armGuestInput({
    element: env.element, mode: 'pad',
    sample: snapshot => samples.push(snapshot),
    stop: reason => stops.push(reason),
    live: () => true, doc: env.doc, win: env.win, nav: env.nav,
  });
  pad.buttons[0].pressed = true;
  await wait(30);
  assert.ok(samples.some(snapshot => snapshot.type === 'pad' && snapshot.buttons[0] === 1));
  pad.connected = false;
  env.win.dispatchEvent({ type: 'gamepaddisconnected', gamepad: { index: 0 } });
  assert.equal(stops.at(-1), 'pad');
  assert.deepEqual(samples.at(-1), neutralSnapshot('pad'));
  surface.close();
});
