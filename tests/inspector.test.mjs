import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const inspector = new URL('../com.tech127x.volume-monitor.sdPlugin/property-inspector/', import.meta.url);
const [script, markup] = await Promise.all([
  readFile(new URL('settings.js', inspector), 'utf8'),
  readFile(new URL('settings.html', inspector), 'utf8'),
]);
const hardware = 'com.tech127x.volume-monitor.hardware';
const appKnob = 'com.tech127x.volume-monitor.appknob';
const inspectorContext = 'registered-inspector';
const instanceContext = 'physical-action-instance';

class Element {
  constructor() {
    this.value = '';
    this.style = {};
    this.children = [];
    this.listeners = new Map();
  }

  addEventListener(name, listener) { this.listeners.set(name, listener); }
  dispatch(name) { this.listeners.get(name)?.(); }
  click() { if (!this.disabled) this.dispatch('click'); }
  append(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  reportValidity() { return true; }
}

function panel(action = hardware, initial = {}) {
  const elements = Object.fromEntries([...markup.matchAll(/id="([^"]+)"/g)]
    .map(([, id]) => [id, new Element()]));
  elements.btnSaveHardware.disabled = /id="btnSaveHardware"[^>]*\bdisabled\b/.test(markup);
  const window = {};
  const timers = new Set();
  const transmitted = [];
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    constructor() { socket = this; }
    send(value) { transmitted.push(JSON.parse(value)); }
  }
  class Option {
    constructor(label, value) { Object.assign(this, { label, value }); }
  }
  runInNewContext(script, {
    window,
    document: { getElementById: (id) => elements[id], createElement: () => new Element() },
    WebSocket: Socket,
    Option,
    setTimeout: (callback) => { timers.add(callback); return callback; },
    clearTimeout: (callback) => timers.delete(callback),
  });
  window.connectElgatoStreamDeckSocket(123, inspectorContext, 'registerPropertyInspector', '{}',
    JSON.stringify({ action, context: instanceContext, payload: { settings: initial } }));
  const receive = (event, payload) => socket.onmessage({
    data: JSON.stringify({ event, action, context: instanceContext, payload }),
  });
  const controls = [{ id: 'front', name: 'Front', endpoint: 'Quad', channels: 2,
    pairs: [{ id: 'front', name: 'Front left / right', calibration: 'verified-context' }] }];
  return { elements, transmitted, receive, open: () => socket.onopen(), controls, timers };
}

test('the hardware inspector loads, saves and refreshes on its registered context', () => {
  const f = panel();
  assert.equal(f.elements.btnSaveHardware.disabled, true);
  f.open();
  assert.deepEqual(f.transmitted, [
    { event: 'registerPropertyInspector', uuid: inspectorContext },
    { event: 'getGlobalSettings', context: inspectorContext },
    { event: 'getSettings', action: hardware, context: inspectorContext },
    { event: 'sendToPlugin', action: hardware, context: inspectorContext, payload: { type: 'getState' } },
  ]);
  assert.equal(f.elements.btnSaveHardware.disabled, false);
  f.receive('sendToPropertyInspector', { type: 'hardwareCatalog', controls: f.controls });
  f.elements.hardwareControl.value = 'front';
  f.elements.hardwareControl.dispatch('change');
  f.elements.hardwarePair.value = 'front';
  f.elements.hardwarePair.dispatch('change');
  f.elements.speakerName.value = 'Desk speakers';
  f.elements.speakerName.dispatch('input');
  f.receive('didReceiveSettings', { settings: { extra: 'preserve me' } });
  assert.equal(f.elements.hardwareControl.value, 'front');
  assert.equal(f.elements.speakerName.value, 'Desk speakers');
  f.elements.btnSaveHardware.click();
  assert.equal(f.elements.btnSaveHardware.textContent, 'Saving…');
  const [save, readback] = f.transmitted.slice(-2);
  assert.deepEqual(save, {
    event: 'setSettings',
    action: hardware,
    context: inspectorContext,
    payload: {
      extra: 'preserve me',
      subunitId: 'front',
      speakerName: 'Desk speakers',
      accent: '#49dcc6',
      increment: 2,
      meterPair: 'front',
      meterCalibration: '',
    },
  });
  assert.deepEqual(readback, { event: 'getSettings', action: hardware, context: inspectorContext });
  f.receive('didReceiveSettings', { settings: save.payload });
  assert.equal(f.elements.btnSaveHardware.textContent, 'Saved');
  assert.equal(f.elements.btnSaveHardware.disabled, false);
  f.elements.btnRefresh.click();
  assert.deepEqual(f.transmitted.at(-1), {
    event: 'sendToPlugin', action: hardware, context: inspectorContext, payload: { type: 'refresh' },
  });
});

test('the inspector restores the action snapshot and lets an unconfirmed save be retried', () => {
  const f = panel(hardware, { subunitId: 'front', speakerName: 'Desk', increment: 5, meterPair: 'front' });
  f.open();
  assert.equal(f.elements.hardwareControl.value, 'front');
  assert.equal(f.elements.speakerName.value, 'Desk');
  assert.equal(f.elements.hardwareIncrement.value, 5);
  f.elements.btnSaveHardware.click();
  f.receive('didReceiveSettings', { settings: {} });
  assert.equal(f.elements.btnSaveHardware.textContent, 'Saving…');
  const [timeout] = f.timers;
  timeout();
  assert.equal(f.elements.btnSaveHardware.textContent, 'Retry save');
  assert.equal(f.elements.btnSaveHardware.disabled, false);
});

test('the shared app knob inspector saves via its own registered context', () => {
  const f = panel(appKnob);
  f.open();
  f.elements.knobSlot.value = '3';
  f.elements.btnSaveAction.click();
  assert.deepEqual(f.transmitted.at(-1), {
    event: 'setSettings', action: appKnob, context: inspectorContext, payload: { knob: 3 },
  });
});

test('Windows volume is shown separately from a similarly named hardware subunit', () => {
  const f = panel();
  f.open();
  f.receive('sendToPropertyInspector', { type: 'hardwareCatalog', controls: [
    { id: 'hardware:speakers', name: 'Speakers', endpoint: 'Speakers', channels: 2, pairs: [] },
    { id: 'endpoint:speakers', name: 'Speakers', endpoint: 'Speakers', kind: 'endpoint', pairs: [] },
  ] });
  const group = f.elements.hardwareControl.children[1];
  assert.deepEqual(group.children.map(({ label }) => label), ['Windows volume (device master)', 'Speakers']);
  f.elements.hardwareControl.value = 'endpoint:speakers';
  f.elements.hardwareControl.dispatch('change');
  f.elements.btnSaveHardware.click();
  assert.equal(f.transmitted.at(-2).payload.subunitId, 'endpoint:speakers');
});
