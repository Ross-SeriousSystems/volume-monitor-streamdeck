/**
 * Volume Monitor property inspector.
 *
 * - Global settings (excluded apps, default volume, poll interval, notify
 *   on switch) + status readout.
 * - For an app-knob action: the knob-slot selector.
 * - For a hardware dial: the subunit, display and meter configuration.
 *
 * Stream Deck 7.x connects the property inspector by invoking the global
 * connectElgatoStreamDeckSocket(port, uuid, event, info, actionInfo) once
 * the DOM has loaded (official SDK contract — no URL query params).
 *
 * Global settings live in the plugin's globalSettings; the plugin owns
 * volumeMemory/knobSlots, so this page preserves those members whenever it
 * writes the global blob.
 */
'use strict';

const APP_KNOB_ACTION = 'com.tech127x.volume-monitor.appknob';
const HARDWARE_ACTION = 'com.tech127x.volume-monitor.hardware';

let ws = null;
let started = false;
let uiUuid = ''; // Stream Deck validates every command against this context
let actionContext = null; // action instance context (null = global panel)
let actionUuid = ''; // action type UUID ('' = global panel)
let globalSettings = null; // last known full blob (keeps volumeMemory/knobSlots)
let hardwareControls = [];
let hardwareCalibration = '';
let hardwareSettings = {};
let hardwareEdited = false;
let pendingHardwareSave = null;
let hardwareSaveTimer;

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Websocket plumbing
// ---------------------------------------------------------------------------

function start(port, uuid, registerEvent, info, actionInfo) {
  if (started) return;
  started = true;

  // The uuid Stream Deck handed us is the context it will accept on our
  // commands — NOT the manifest UUID (Stream Deck logs "wrong context"
  // and silently drops the request otherwise).
  uiUuid = uuid;
  try {
    const ai = JSON.parse(actionInfo || '');
    if (ai && ai.context) {
      actionContext = ai.context;
      actionUuid = ai.action || '';
      hardwareSettings = ai.payload?.settings || {};
    }
  } catch {
    // No action info -> this is the plugin-level (global) panel.
  }
  const hardware = actionUuid === HARDWARE_ACTION;
  $('global-settings').hidden = hardware;
  $('hardware-settings').hidden = !hardware;
  $('btnToast').hidden = hardware;
  if (hardware) {
    $('action-heading').textContent = 'Hardware dial';
    populateHardwareSettings(hardwareSettings);
  }
  $('action-heading').style.display = actionContext ? '' : 'none';

  ws = new WebSocket('ws://127.0.0.1:' + port);
  ws.onopen = () => {
    ws.send(JSON.stringify({ event: registerEvent, uuid }));
    ws.send(JSON.stringify({ event: 'getGlobalSettings', context: uiUuid }));
    if (actionContext) sendAction('getSettings');
    if (hardware) {
      $('btnSaveHardware').disabled = false;
      requestState();
    }
  };
  ws.onclose = () => {
    if (!hardware) return;
    clearTimeout(hardwareSaveTimer);
    $('btnSaveHardware').disabled = true;
    $('btnSaveHardware').textContent = 'Disconnected';
  };
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.event === 'didReceiveGlobalSettings') {
      onGlobalSettings((msg.payload && msg.payload.settings) || {});
    } else if (msg.event === 'didReceiveSettings') {
      onActionSettings(msg);
    } else if (msg.event === 'sendToPropertyInspector') {
      onPluginMessage(msg.payload);
    }
  };
}

/** Official SDK entry point — invoked by Stream Deck after the DOM loads. */
window.connectElgatoStreamDeckSocket = (port, uuid, event, info, actionInfo) => {
  start(port, uuid, event, info, actionInfo);
};

function send(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

function sendAction(event, payload) {
  return send({ event, action: actionUuid, context: uiUuid, payload });
}

// ---------------------------------------------------------------------------
// Global settings
// ---------------------------------------------------------------------------

function onGlobalSettings(settings) {
  globalSettings = settings;
  if (actionUuid === HARDWARE_ACTION) return;
  populateGlobal(globalSettings);

  const isActionPanel = !!actionContext;
  const isAppKnob = actionUuid === APP_KNOB_ACTION;
  $('action-heading').style.display = isActionPanel ? '' : 'none';
  $('row-knob').style.display = isAppKnob ? '' : 'none';
  $('row-knob-save').style.display = isAppKnob ? '' : 'none';
}

function populateGlobal(s) {
  $('excludeApps').value = Array.isArray(s.excludeApps) ? s.excludeApps.join('\n') : '';
  $('defaultVolume').value = s.defaultVolume != null ? s.defaultVolume : 24;
  $('pollInterval').value = s.pollInterval != null ? s.pollInterval : 100;
  $('notifyOnSwitch').checked = s.notifyOnSwitch !== false;
  requestState();
}

function collectGlobal() {
  const merged = Object.assign({}, globalSettings || {});
  merged.excludeApps = $('excludeApps')
    .value.split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  merged.defaultVolume = Number($('defaultVolume').value) || 24;
  merged.pollInterval = Number($('pollInterval').value) || 100;
  merged.notifyOnSwitch = $('notifyOnSwitch').checked;
  return merged;
}

function saveGlobal() {
  send({ event: 'setGlobalSettings', context: uiUuid, payload: collectGlobal() });
  $('btnSaveGlobal').textContent = 'Saved';
  setTimeout(() => ($('btnSaveGlobal').textContent = 'Save global settings'), 1200);
}

// ---------------------------------------------------------------------------
// Action settings (app knob slot)
// ---------------------------------------------------------------------------

function onActionSettings(msg) {
  const s = (msg.payload && msg.payload.settings) || {};
  if (actionUuid === HARDWARE_ACTION) {
    hardwareSettings = s;
    if (pendingHardwareSave && sameHardwareSettings(pendingHardwareSave, s)) {
      hardwareEdited = !sameHardwareSettings(pendingHardwareSave, readHardwareForm());
      pendingHardwareSave = null;
      setHardwareSaveStatus('Saved');
    }
    if (!hardwareEdited && !pendingHardwareSave) populateHardwareSettings(s);
    return;
  }
  const knob = s.knob || 'auto';
  $('knobSlot').value = String(knob);
}

function populateHardwareSettings(settings) {
  $('speakerName').value = settings.speakerName || '';
  $('hardwareAccent').value = settings.accent || '#49dcc6';
  $('hardwareIncrement').value = settings.increment || 2;
  hardwareCalibration = settings.meterCalibration || '';
  populateHardware(settings.subunitId || '', settings.meterPair || '');
}

function populateHardware(selected, pairId) {
  const controlSelect = $('hardwareControl');
  controlSelect.replaceChildren(new Option('Select a control', ''));
  const groups = new Map();
  const sorted = [...hardwareControls].sort((a, b) =>
    (a.endpoint || '').localeCompare(b.endpoint || '') ||
    Number(b.kind === 'endpoint') - Number(a.kind === 'endpoint') ||
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  for (const control of sorted) {
    const endpoint = control.endpoint || 'Other hardware';
    if (!groups.has(endpoint)) {
      const group = document.createElement('optgroup');
      group.label = endpoint;
      controlSelect.append(group);
      groups.set(endpoint, group);
    }
    if (control.kind === 'endpoint') {
      groups.get(endpoint).append(new Option('Windows volume (device master)', control.id));
      continue;
    }
    const sameName = sorted.filter((item) => item.kind !== 'endpoint' && item.endpoint === control.endpoint &&
      item.name === control.name);
    const suffix = sameName.length > 1 ? ' ' + (sameName.indexOf(control) + 1) : '';
    const label = control.name + suffix + (control.channels === 1 ? ' (mono)' : '');
    groups.get(endpoint).append(new Option(label, control.id));
  }
  if (selected && !sorted.some(({ id }) => id === selected)) {
    controlSelect.append(new Option('Selected control unavailable', selected));
  }
  controlSelect.value = selected;
  populatePairs(pairId);
}

function populatePairs(pairId) {
  const select = $('hardwarePair');
  const control = hardwareControls.find(({ id }) => id === $('hardwareControl').value);
  select.replaceChildren(new Option('Off', ''));
  for (const pair of control?.pairs || []) select.append(new Option(pair.name, pair.id));
  if (pairId && !control?.pairs.some(({ id }) => id === pairId)) {
    select.append(new Option('Selected pair unavailable', pairId));
  }
  select.value = pairId;
  updateEstimate();
}

function selectedCalibration() {
  const control = hardwareControls.find(({ id }) => id === $('hardwareControl').value);
  return control?.pairs.find(({ id }) => id === $('hardwarePair').value)?.calibration || '';
}

function updateEstimate() {
  const key = selectedCalibration();
  $('hardwareEstimate').checked = !!key && hardwareCalibration === key;
  $('hardwareEstimateLabel').hidden = !key;
  $('hardwareEstimateHelp').hidden = !key;
}

function readHardwareForm() {
  return {
    subunitId: $('hardwareControl').value,
    speakerName: $('speakerName').value.trim(),
    accent: $('hardwareAccent').value,
    increment: Number($('hardwareIncrement').value || 2),
    meterPair: $('hardwarePair').value,
    meterCalibration: hardwareCalibration,
  };
}

function sameHardwareSettings(expected, actual) {
  return Object.entries(expected).every(([key, value]) => actual[key] === value);
}

function setHardwareSaveStatus(text) {
  clearTimeout(hardwareSaveTimer);
  const button = $('btnSaveHardware');
  button.textContent = text;
  button.disabled = !!pendingHardwareSave;
  if (text === 'Saved') {
    hardwareSaveTimer = setTimeout(() => (button.textContent = 'Save hardware dial'), 1200);
  }
}

function saveHardware() {
  if (!actionContext || pendingHardwareSave || !$('hardwareIncrement').reportValidity()) return;
  const settings = readHardwareForm();
  if (!sendAction('setSettings', { ...hardwareSettings, ...settings })) return;
  pendingHardwareSave = settings;
  setHardwareSaveStatus('Saving…');
  // Read the persisted settings back. The host can send the set notification
  // only to the plugin, so the inspector also requests confirmation.
  sendAction('getSettings');
  hardwareSaveTimer = setTimeout(() => {
    pendingHardwareSave = null;
    setHardwareSaveStatus('Retry save');
  }, 3000);
}

function saveAction() {
  if (!actionContext) return;
  const knob = Number($('knobSlot').value) || 0;
  sendAction('setSettings', { knob });
  $('btnSaveAction').textContent = 'Saved';
  setTimeout(() => ($('btnSaveAction').textContent = 'Save action settings'), 1200);
}

// ---------------------------------------------------------------------------
// Status panel
// ---------------------------------------------------------------------------

function requestState() {
  sendAction('sendToPlugin', { type: 'getState' });
}

function onPluginMessage(payload) {
  if (actionUuid === HARDWARE_ACTION) {
    if (payload?.type === 'hardwareCatalog') {
      hardwareControls = payload.controls || [];
      populateHardware($('hardwareControl').value, $('hardwarePair').value);
    } else if (payload?.type === 'hardwareStatus') {
      const parts = [payload.volume == null ? 'Select an available control' : payload.volume + '%'];
      if (payload.muted) parts.push('Muted');
      if (payload.source) parts.push(payload.meterAvailable ? payload.source : 'Meter unavailable');
      if (payload.error) parts.push(payload.error);
      $('statusText').textContent = parts.join(' · ');
    }
    return;
  }
  if (!payload || payload.type !== 'state') return;
  const parts = [];
  if (payload.device) parts.push('Device: ' + payload.device);
  if (payload.volume != null) parts.push('Volume: ' + payload.volume + '%');
  if (payload.muted) parts.push('Muted');
  if (payload.knobCount != null) parts.push('Knobs: ' + payload.knobCount);
  $('statusText').textContent = parts.length ? parts.join('  |  ') : 'No audio state yet';
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

$('btnSaveGlobal').addEventListener('click', saveGlobal);
$('btnSaveAction').addEventListener('click', saveAction);
$('btnSaveHardware').addEventListener('click', saveHardware);
$('hardwareControl').addEventListener('change', () => {
  hardwareEdited = true;
  hardwareCalibration = '';
  populatePairs('');
});
$('hardwarePair').addEventListener('change', () => {
  hardwareEdited = true;
  hardwareCalibration = '';
  updateEstimate();
});
$('hardwareEstimate').addEventListener('change', () => {
  hardwareEdited = true;
  hardwareCalibration = $('hardwareEstimate').checked ? selectedCalibration() : '';
});
for (const id of ['speakerName', 'hardwareAccent', 'hardwareIncrement']) {
  $(id).addEventListener('input', () => { hardwareEdited = true; });
}
$('btnRefresh').addEventListener('click', () => {
  sendAction('sendToPlugin', { type: 'refresh' });
  if (actionUuid !== HARDWARE_ACTION) requestState();
});
$('btnToast').addEventListener('click', () => {
  sendAction('sendToPlugin', { type: 'testToast' });
});
