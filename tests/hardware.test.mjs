import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const plugin = '../com.tech127x.volume-monitor.sdPlugin/';
const { VolumeMonitorCore, ACTIONS } = require(plugin + 'lib/core');
const { AudioBridge } = require(plugin + 'lib/bridge');
const { rotateLevels } = require(plugin + 'lib/hardware-volume');
const { availablePairs, calibrationKey, selectedMeter, stereoPeaks, StereoDisplay } =
  require(plugin + 'lib/hardware-meter');

const range = { minDb: -60, maxDb: 0, stepDb: 0.1 };
const endpoint = { id: 'render', channelMask: 0x33, channelCount: 4, hardwareMeter: false, name: 'Quad' };
const windows = { id: 'endpoint:render' };
const front = { id: 'device#front', endpointId: endpoint.id, name: 'FRONT', ranges: [range, range] };
const rear = { id: 'device#rear', endpointId: endpoint.id, name: 'REAR', ranges: [range, range] };

class FakeBridge {
  constructor() {
    this.catalog = [front, rear];
    this.endpoints = [{ ...endpoint, volumeControlId: windows.id }];
    this.windows = { volume: 30, muted: false };
    this.levels = { [front.id]: [-30, -36], [rear.id]: [-18, -18] };
    this.peaks = [0.25, 0.5, 0.125, 0.0625];
    this.writes = [];
    this.endpointWrites = [];
    this.reads = [];
    this.scans = 0;
  }

  async hardwareList() {
    this.scans++;
    return { ok: true, subunits: this.catalog, endpoints: this.endpoints };
  }

  async hardwareState(ids, meterIds) {
    this.reads.push({ ids, meterIds });
    return {
      ok: true,
      levels: ids.filter((id) => this.levels[id] || id === windows.id)
        .map((id) => id === windows.id ? { id, ...this.windows } : { id, levelsDb: [...this.levels[id]] }),
      meters: meterIds.map((id) => ({ id, peaks: [...this.peaks] })),
    };
  }

  async hardwareWrite(id, expectedDb, levelsDb) {
    this.writes.push({ id, expectedDb, levelsDb });
    const state = { id, levelsDb: this.levels[id] };
    if (expectedDb.some((level, i) => level !== state.levelsDb[i])) {
      return { ok: false, conflict: true, state };
    }
    this.levels[id] = levelsDb.map((level) => Math.round(level * 1000) / 1000);
    return { ok: true, state: { id, levelsDb: [...this.levels[id]] } };
  }

  async endpointWrite(id, expected, change) {
    this.endpointWrites.push({ id, expected, change });
    if (expected.volume !== this.windows.volume || expected.muted !== this.windows.muted) {
      return { ok: false, conflict: true, state: { id, ...this.windows } };
    }
    this.windows = { ...this.windows, ...change };
    return { ok: true, state: { id, ...this.windows } };
  }
}

function fixture(t, saved = {}, bridge = new FakeBridge()) {
  let now = 1;
  const messages = [];
  const core = new VolumeMonitorCore({
    bridge,
    pluginUUID: 'com.tech127x.volume-monitor',
    pluginDir: fileURLToPath(new URL(plugin, import.meta.url)),
    send: (message) => messages.push(JSON.parse(message)),
    now: () => now,
  });
  t.after(() => core.stop());
  core.onEvent({ event: 'didReceiveGlobalSettings', payload: { settings: saved } });
  function event(event, context, payload = {}) {
    core.onEvent({ event, action: ACTIONS.HARDWARE, context, payload });
  }
  function appear(context, subunit, settings) {
    event('willAppear', context, { settings: { subunitId: subunit.id, ...settings } });
    // Run polls against the injected clock instead of a repeating wall clock.
    core.hardware.stopTimer();
  }
  function feedback(context) {
    return Object.assign({}, ...messages
      .filter((message) => message.event === 'setFeedback' && message.context === context)
      .map((message) => message.payload));
  }
  async function poll(elapsed = 40) {
    await until(() => !core.hardware.polling);
    now += elapsed;
    await core.hardware.poll();
  }
  return { bridge, core, messages, event, appear, feedback, poll };
}

async function until(predicate) {
  const deadline = Date.now() + 1000;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  assert.ok(predicate(), 'timed out waiting for hardware operation');
}

test('startup, settings changes, missing controls and reconnects only read hardware', async (t) => {
  const f = fixture(t);
  f.appear('A', front, { meterPair: 'front', speakerName: 'Studio' });
  f.appear('B', rear, { meterPair: 'rear' });
  await f.poll(201);
  assert.equal(f.feedback('A').speaker, 'Studio');
  assert.equal(f.feedback('A').volume, '50%');
  assert.equal(f.feedback('B').volume, '70%');
  assert.equal(f.feedback('A').source, 'ENDPOINT SIGNAL');
  assert.notEqual(f.feedback('A').left, f.feedback('A').right);
  assert.deepEqual(f.bridge.reads.at(-1), { ids: [front.id, rear.id], meterIds: [endpoint.id] });
  assert.deepEqual(f.bridge.writes, []);

  f.event('didReceiveSettings', 'A', { settings: { subunitId: 'disappeared', meterPair: 'front' } });
  await f.poll(201);
  assert.equal(f.feedback('A').status.value, 'UNAVAILABLE');
  f.event('dialRotate', 'A', { ticks: 10 });
  assert.equal(f.feedback('B').volume, '70%');
  f.event('didReceiveSettings', 'A', { settings: { subunitId: front.id } });
  f.bridge.catalog = [rear];
  await f.poll(11000);
  assert.equal(f.feedback('A').status.value, 'UNAVAILABLE');
  f.bridge.catalog = [front, rear];
  await f.poll(11000);
  assert.equal(f.feedback('A').volume, '50%');
  assert.equal(f.feedback('A').source, 'METER OFF');
  assert.deepEqual(f.bridge.writes, []);
});

test('rotation batches consecutive detents and keeps separate targets and step sizes', async (t) => {
  const f = fixture(t);
  f.appear('A', front);
  f.appear('B', rear, { increment: 5 });
  await f.poll(201);
  for (let i = 0; i < 5; i++) f.event('dialRotate', 'A', { ticks: 1 });
  f.event('dialRotate', 'B', { ticks: -1 });
  await until(() => f.feedback('A').volume === '60%' && f.feedback('B').volume === '65%');
  assert.equal(f.bridge.writes.length, 2);
  assert.deepEqual(f.bridge.levels[front.id], [-24, -30]);
  assert.deepEqual(f.bridge.levels[rear.id], [-21, -21]);

  f.bridge.levels[front.id] = [0, -6];
  await f.poll(201);
  f.event('dialRotate', 'A', { ticks: 5 });
  f.event('dialRotate', 'A', { ticks: -2 });
  await until(() => f.feedback('A').volume === '96%');
  assert.deepEqual(f.bridge.levels[front.id], [-2.4, -8.4]);
});

test('a Windows device dial shares the endpoint meter and follows the Windows percentage and mute', async (t) => {
  const f = fixture(t);
  f.appear('master', windows, { meterPair: 'front', meterCalibration: 'not-applicable' });
  f.appear('hardware', front, { meterPair: 'front' });
  await f.poll(201);
  assert.equal(f.feedback('master').volume, '30%');
  assert.equal(f.feedback('master').status.value, 'WINDOWS');
  assert.equal(f.feedback('master').source, 'ENDPOINT SIGNAL');
  assert.equal(f.feedback('hardware').volume, '50%');
  assert.deepEqual(f.bridge.endpointWrites, []);
  assert.deepEqual(f.bridge.reads.at(-1), { ids: [windows.id, front.id], meterIds: [endpoint.id] });

  f.event('dialRotate', 'master', { ticks: 1 });
  await until(() => f.feedback('master').volume === '32%');
  f.event('touchTap', 'master');
  await until(() => f.feedback('master').status.value === 'MUTED');
  assert.deepEqual(f.bridge.windows, { volume: 32, muted: true });
  assert.equal(f.feedback('hardware').status.value, '');

  f.bridge.windows = { volume: 49, muted: false };
  f.bridge.endpoints[0].name = 'Speakers';
  await f.poll(11000);
  assert.equal(f.feedback('master').volume, '49%');
  assert.equal(f.feedback('master').speaker, 'Speakers');
  assert.equal(f.feedback('master').status.value, 'WINDOWS');
  assert.deepEqual(f.bridge.writes, []);
  assert.deepEqual(Object.keys(f.core.settings.hardwareMutes || {}), []);
});

test('a device disconnected from Windows blocks writes and keeps its assigned dial', async (t) => {
  const f = fixture(t);
  f.appear('master', windows);
  await f.poll();
  f.bridge.endpoints = [];
  await f.poll(11000);
  assert.equal(f.feedback('master').status.value, 'UNAVAILABLE');
  f.event('dialDown', 'master');
  f.event('dialRotate', 'master', { ticks: 2 });
  assert.deepEqual(f.bridge.endpointWrites, []);
  f.bridge.endpoints = [{ ...endpoint, volumeControlId: windows.id }];
  f.bridge.windows.volume = 0;
  await f.poll(11000);
  assert.equal(f.feedback('master').volume, '0%');
  assert.deepEqual(f.bridge.endpointWrites, []);
});

test('mute is shared across dials and press/tap restore exact unequal levels after restart', async (t) => {
  const f = fixture(t);
  f.appear('A', front);
  f.appear('B', front, { increment: 4 });
  await f.poll();
  f.event('dialDown', 'A');
  await until(() => f.feedback('B').status.value === 'MUTED');
  assert.equal(f.feedback('A').volume, '0%');
  assert.deepEqual(f.bridge.levels[front.id], [-60, -60]);
  f.event('dialRotate', 'B', { ticks: 2 });
  const saved = f.messages.filter(({ event }) => event === 'setGlobalSettings').at(-1).payload;
  await sleep(25);
  assert.equal(f.bridge.writes.length, 1);
  f.core.stop();

  const restarted = fixture(t, saved, f.bridge);
  restarted.appear('B', front);
  await restarted.poll();
  assert.equal(restarted.feedback('B').status.value, 'MUTED');
  assert.equal(f.bridge.writes.length, 1);
  restarted.event('touchTap', 'B');
  await until(() => restarted.feedback('B').volume === '50%');
  assert.deepEqual(f.bridge.levels[front.id], [-30, -36]);
  assert.deepEqual(restarted.core.settings.hardwareMutes, Object.create(null));
});

test('fresh external levels win over stale unmute and a dial at zero stays there on press', async (t) => {
  const f = fixture(t);
  f.appear('A', front);
  await f.poll();
  f.event('touchTap', 'A');
  await until(() => f.feedback('A').status.value === 'MUTED');
  f.bridge.levels[front.id] = [-42, -48];
  f.event('dialDown', 'A');
  await until(() => f.feedback('A').volume === '30%');
  assert.deepEqual(f.bridge.levels[front.id], [-42, -48]);
  assert.equal(f.feedback('A').status.value, '');
  assert.equal(f.core.settings.hardwareMutes[front.id], undefined);
  f.bridge.levels[front.id] = [-60, -60];
  await f.poll(201);
  f.event('touchTap', 'A');
  await sleep(25);
  assert.equal(f.bridge.writes.length, 2);
  assert.equal(f.feedback('A').volume, '0%');
});

test('queued input is discarded after the dial is rebound or hidden', async (t) => {
  const f = fixture(t);
  f.appear('A', front);
  await f.poll();
  f.event('dialRotate', 'A', { ticks: 5 });
  f.event('didReceiveSettings', 'A', { settings: { subunitId: rear.id } });
  await f.poll(201);
  assert.equal(f.feedback('A').volume, '70%');
  f.event('dialRotate', 'A', { ticks: -1 });
  f.event('willDisappear', 'A');
  await sleep(30);
  assert.deepEqual(f.bridge.writes, []);
  const reads = f.bridge.reads.length;
  await f.poll(11000);
  assert.equal(f.bridge.reads.length, reads);
});

test('a delayed volume read cannot overwrite newer rotary feedback', async (t) => {
  const f = fixture(t);
  f.appear('A', front);
  await f.poll();
  const read = f.bridge.hardwareState.bind(f.bridge);
  let finishRead;
  f.bridge.hardwareState = async (...args) => {
    const stale = await read(...args);
    await new Promise((resolve) => { finishRead = resolve; });
    return stale;
  };
  const poll = f.poll(201);
  await until(() => finishRead != null);
  f.event('dialRotate', 'A', { ticks: 1 });
  await until(() => f.feedback('A').volume === '52%');
  finishRead();
  await poll;
  assert.equal(f.feedback('A').volume, '52%');
});

test('meter selection uses the channel mask and applies dB only after matching calibration', () => {
  const [first, back] = availablePairs(endpoint);
  assert.deepEqual(first.indices, [0, 1]);
  assert.deepEqual(back.indices, [2, 3]);
  assert.deepEqual(availablePairs({ ...endpoint, channelCount: 2 }), []);
  assert.deepEqual(availablePairs({ ...endpoint, channelMask: 0x603 })[1].indices, [2, 3]);
  const settings = { meterPair: back.id, meterCalibration: calibrationKey(rear, endpoint, back) };
  const measured = selectedMeter({ ...settings, meterCalibration: '' }, rear, endpoint);
  const estimated = selectedMeter(settings, rear, endpoint);
  assert.equal(measured.estimated, false);
  assert.equal(estimated.estimated, true);
  const peaks = [0.7, 0.8, 0.25, 1];
  assert.deepEqual(stereoPeaks(measured, peaks, [-20, -40]), [0.25, 1]);
  assert.deepEqual(stereoPeaks(estimated, peaks, [-20, -40]), [0.025, 0.01]);
  assert.equal(selectedMeter(settings, rear, { ...endpoint, hardwareMeter: true }).estimated, false);
  assert.equal(selectedMeter(settings, rear, { ...endpoint, channelMask: 0x3c }).estimated, false);
  assert.deepEqual(rotateLevels([-59, -59], [range, range], 0), [-60, -60]);
});

function pngPixel(uri, x, y) {
  const bytes = Buffer.from(uri.split(',')[1], 'base64');
  const width = bytes.readUInt32BE(16);
  const blocks = [];
  for (let i = 8; i < bytes.length;) {
    const length = bytes.readUInt32BE(i);
    if (bytes.toString('ascii', i + 4, i + 8) === 'IDAT') blocks.push(bytes.subarray(i + 8, i + 8 + length));
    i += length + 12;
  }
  const data = inflateSync(Buffer.concat(blocks));
  const offset = y * (1 + width * 3) + 1 + x * 3;
  return [...data.subarray(offset, offset + 3)];
}

test('display encodes segmented accent colours, hold markers and a decaying ballistics curve', () => {
  const display = new StereoDisplay();
  const accent = '#49dcc6';
  const [loud, quiet] = display.frame([1, 0], accent, 0);
  assert.deepEqual(pngPixel(loud, 1, 3), [73, 220, 198]);
  assert.deepEqual(pngPixel(loud, 5, 3), [12, 18, 25]); // Gap between LED segments.
  assert.deepEqual(pngPixel(loud, 88, 3), [231, 246, 255]); // Last-segment hold.
  assert.deepEqual(pngPixel(quiet, 1, 3), [40, 52, 64]);
  const [hold] = display.frame([0, 0], accent, 430);
  assert.deepEqual(pngPixel(hold, 1, 3), [40, 52, 64]);
  assert.deepEqual(pngPixel(hold, 88, 3), [231, 246, 255]);
  assert.deepEqual(display.frame([0, 0], accent, 1400), [quiet, quiet]);
});

test('unchanged frames are not sent and the layout defines all feedback fields', async (t) => {
  const f = fixture(t);
  f.appear('A', front, { meterPair: 'front' });
  await f.poll(201);
  const count = f.messages.filter(({ event }) => event === 'setFeedback').length;
  for (let i = 0; i < 20; i++) await f.poll();
  assert.equal(f.messages.filter(({ event }) => event === 'setFeedback').length, count);
  const layout = JSON.parse(await readFile(new URL(plugin + 'layouts/hardware-volume.json', import.meta.url), 'utf8'));
  const payload = f.feedback('A');
  for (const key of Object.keys(payload)) assert.ok(layout.items.some((item) => item.key === key), key);
});

test('bridge replies retain their identity after late or reordered responses', async () => {
  const bridge = new AudioBridge();
  const requests = [];
  bridge._write = (request) => requests.push(request);
  bridge.proc = {};
  bridge._readyDone = true;
  const first = bridge.hardwareList();
  const second = bridge.hardwareState([], []);
  const [a, b] = requests;
  bridge._onLine(JSON.stringify({ ok: false, requestId: a.requestId - 1 }));
  bridge._onLine(JSON.stringify({ ok: true, meters: [], requestId: b.requestId }));
  bridge._onLine(JSON.stringify({ ok: true, subunits: [], requestId: a.requestId }));
  assert.deepEqual((await first).subunits, []);
  assert.deepEqual((await second).meters, []);
  assert.equal(bridge.pending.size, 0);
});
