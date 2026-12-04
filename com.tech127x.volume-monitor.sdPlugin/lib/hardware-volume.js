'use strict';

const {
  DEFAULT_ACCENT, StereoDisplay, availablePairs, calibrationKey, selectedMeter, stereoPeaks, panelImage,
} = require('./hardware-meter');

const statusItem = require('../layouts/hardware-volume.json').items.find(({ key }) => key === 'status');
const FRAME_MS = 40;
const VOLUME_POLL_MS = 200;
const DISCOVERY_MS = 10000;
const ROTARY_BATCH_MS = 14;
const bounded = (value, min, max) => Math.max(min, Math.min(max, value));

function actionSettings(settings = {}) {
  return {
    subunitId: typeof settings.subunitId === 'string' ? settings.subunitId : '',
    speakerName: typeof settings.speakerName === 'string' ? settings.speakerName.trim().slice(0, 48) : '',
    accent: /^#[0-9a-f]{6}$/i.test(settings.accent) ? settings.accent.toLowerCase() : DEFAULT_ACCENT,
    increment: Number.isFinite(Number(settings.increment))
      ? bounded(Math.round(Number(settings.increment)), 1, 100) : 2,
    meterPair: typeof settings.meterPair === 'string' ? settings.meterPair : '',
    meterCalibration: typeof settings.meterCalibration === 'string' ? settings.meterCalibration : '',
  };
}

function matchingLevels(a, b, ranges) {
  return Array.isArray(a) && Array.isArray(b) && a.length === ranges.length && b.length === ranges.length &&
    a.every((value, index) => Math.abs(value - b[index]) <=
      Math.max(1e-7, Math.abs(value) * 1e-7, ranges[index].stepDb / 8));
}

function volumePercent(levels, ranges) {
  return bounded(Math.max(...levels.map((level, index) => {
    const { minDb, maxDb } = ranges[index];
    return 100 * (level - minDb) / (maxDb - minDb);
  })), 0, 100);
}

function rotateLevels(levels, ranges, position) {
  const delta = (position - volumePercent(levels, ranges)) / 100;
  return levels.map((level, index) => {
    const { minDb, maxDb, stepDb } = ranges[index];
    if (position === 0) return minDb;
    const next = bounded(level + delta * (maxDb - minDb), minDb, maxDb);
    return stepDb > 0 ? bounded(minDb + Math.round((next - minDb) / stepDb) * stepDb, minDb, maxDb) : next;
  });
}

class HardwareVolume {
  constructor({ bridge, send, persistMutes, now, log }) {
    this.bridge = bridge;
    this.send = send;
    this.persistMutes = persistMutes;
    this.now = now;
    this.log = log;
    this.dials = new Map();
    this.targets = new Map();
    this.inspectors = new Set();
    this.inspectorStatus = new Map();
    this.controls = new Map();
    this.endpoints = new Map();
    this.mutes = Object.create(null);
    this.mutesLoaded = false;
    this.catalogLoaded = false;
    this.nextDiscovery = 0;
    this.nextVolumePoll = 0;
  }

  loadMutes(saved) {
    this.mutes = Object.assign(Object.create(null), saved);
    this.mutesLoaded = true;
    for (const target of this.targets.values()) this.currentMute(target);
    this.render();
  }

  appear(context, settings) {
    this.configure(context, settings);
    if (!this.timer) this.timer = setInterval(() => this.refresh(), FRAME_MS);
  }

  configure(context, settings) {
    const previous = this.dials.get(context);
    const configuration = actionSettings(settings);
    const sameTarget = previous?.settings.subunitId === configuration.subunitId;
    const dial = {
      settings: configuration,
      binding: sameTarget ? previous.binding : {},
      display: sameTarget && previous.settings.meterPair === configuration.meterPair &&
        previous.settings.meterCalibration === configuration.meterCalibration ? previous.display : new StereoDisplay(),
      feedback: previous?.feedback || {},
    };
    dial.meter = this.selectMeter(configuration);
    this.dials.set(context, dial);
    if (configuration.subunitId) this.target(configuration.subunitId);
    if (previous && !sameTarget) this.prune(previous.settings.subunitId);
    this.nextVolumePoll = 0;
    this.render();
    this.refresh();
  }

  disappear(context) {
    const dial = this.dials.get(context);
    this.dials.delete(context);
    this.closeInspector(context);
    if (dial) this.prune(dial.settings.subunitId);
    if (!this.dials.size) this.stopTimer();
  }

  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  stop() {
    this.stopTimer();
    for (const context of this.dials.keys()) this.disappear(context);
  }

  target(id) {
    if (!this.targets.has(id)) this.targets.set(id, { id, levels: null, windows: null, queue: [], revision: 0 });
    return this.targets.get(id);
  }

  prune(id) {
    if ([...this.dials.values()].some((dial) => dial.settings.subunitId === id)) return;
    const target = this.targets.get(id);
    if (target?.timer) clearTimeout(target.timer);
    if (target) target.queue.length = 0;
    if (!target?.busy) this.targets.delete(id);
  }

  rotate(context, ticks) {
    const dial = this.dials.get(context);
    if (dial) this.enqueue(context, bounded(ticks, -100, 100) * dial.settings.increment);
  }

  toggleMute(context) {
    const id = this.dials.get(context)?.settings.subunitId;
    if (this.mutesLoaded || this.controls.get(id)?.kind === 'endpoint') this.enqueue(context, null);
  }

  enqueue(context, delta) {
    const dial = this.dials.get(context);
    const target = this.targets.get(dial?.settings.subunitId);
    if (this.displayVolume(target) == null) return;
    const last = target.queue.at(-1);
    if (delta && last?.binding === dial.binding && Math.sign(delta) === Math.sign(last.delta)) {
      last.delta = bounded(last.delta + delta, -100, 100);
    } else {
      target.queue.push({ context, binding: dial.binding, delta });
    }
    if (target.busy || target.timer) return;
    target.timer = setTimeout(() => {
      target.timer = null;
      this.drain(target).catch((err) => this.log?.warn('hardware volume request failed:', err.message));
    }, delta === null ? 0 : ROTARY_BATCH_MS);
  }

  async drain(target) {
    target.busy = true;
    target.revision++;
    try {
      while (target.queue.length) {
        const { context, binding, delta } = target.queue.shift();
        if (this.dials.get(context)?.binding !== binding) continue;
        const control = this.controls.get(target.id);
        if (this.displayVolume(target, control) == null) break;
        if (control.kind === 'endpoint') await this.applyEndpoint(target, delta);
        else if (delta === null) await this.applyMute(target, control.ranges);
        else if (!this.currentMute(target)) await this.applyRotation(target, control.ranges, delta);
        this.render();
      }
    } finally {
      target.busy = false;
      this.prune(target.id);
    }
  }

  async applyEndpoint(target, delta) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = target.windows;
      const change = delta === null ? { muted: !before.muted } :
        { volume: bounded(Math.round(before.volume) + delta, 0, 100) };
      if (change.volume === Math.round(before.volume)) return;
      const result = await this.bridge.endpointWrite(target.id, before, change);
      target.windows = this.controls.has(target.id) ? this.verifyEndpoint(result.state) : null;
      if (!target.windows) this.nextVolumePoll = 0;
      if (!result.conflict || delta === null || !target.windows) return;
    }
  }

  async applyRotation(target, ranges, delta) {
    // Retain sub-step travel on quantized drivers. An external change clears it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const position = target.position ?? volumePercent(target.levels, ranges);
      target.position = bounded(position + delta, 0, 100);
      const desired = rotateLevels(target.levels, ranges, target.position);
      if (matchingLevels(target.levels, desired, ranges)) return;
      const result = await this.write(target, desired);
      if (result.ok) return;
      target.position = null;
      if (!result.conflict || !target.levels) return;
    }
  }

  async applyMute(target, ranges) {
    target.position = null;
    const saved = this.currentMute(target);
    const before = target.levels;
    const minima = ranges.map(({ minDb }) => minDb);
    if (!saved && matchingLevels(before, minima, ranges)) return;
    const result = await this.write(target, saved ? saved.restoreDb : minima);
    if (result.ok && matchingLevels(target.levels, minima, ranges) && !saved) {
      this.mutes[target.id] = { restoreDb: before, mutedDb: target.levels };
      this.persistMutes(this.mutes);
    } else if (saved && target.levels) {
      this.currentMute(target);
    }
  }

  async write(target, levels) {
    const result = await this.bridge.hardwareWrite(target.id, target.levels, levels);
    target.levels = this.verifyLevels(result.state?.levelsDb, this.controls.get(target.id));
    if (!target.levels) this.nextVolumePoll = 0;
    return result;
  }

  currentMute(target) {
    if (!this.mutesLoaded || !target?.levels) return null;
    const record = this.mutes[target.id];
    if (!record) return null;
    const ranges = this.controls.get(target.id)?.ranges;
    if (ranges && this.verifyLevels(record.restoreDb, { ranges }) &&
        matchingLevels(target.levels, record.mutedDb, ranges) &&
        matchingLevels(record.mutedDb, ranges.map(({ minDb }) => minDb), ranges)) return record;
    delete this.mutes[target.id];
    this.persistMutes(this.mutes);
    return null;
  }

  verifyLevels(levels, subunit) {
    return Array.isArray(levels) && levels.length && levels.length === subunit?.ranges?.length &&
      levels.every((level, i) => Number.isFinite(level) &&
        level >= subunit.ranges[i].minDb && level <= subunit.ranges[i].maxDb)
      ? levels : null;
  }

  verifyEndpoint(state) {
    return Number.isFinite(state?.volume) && state.volume >= 0 && state.volume <= 100 &&
      typeof state.muted === 'boolean' ? { volume: state.volume, muted: state.muted } : null;
  }

  displayVolume(target, control = this.controls.get(target?.id)) {
    if (!target || !control) return null;
    if (control.kind === 'endpoint') return target.windows ? Math.round(target.windows.volume) : null;
    return target.levels ? Math.round(volumePercent(target.levels, control.ranges)) : null;
  }

  isMuted(target) {
    return target?.windows?.muted || !!this.currentMute(target);
  }

  async discover(force = false) {
    if (this.discovery) return this.discovery;
    if (!force && this.now() < this.nextDiscovery) return;
    this.discovery = this.bridge.hardwareList().then((result) => {
      this.nextDiscovery = this.now() + DISCOVERY_MS;
      this.catalogLoaded = true;
      this.controls = new Map((result.subunits || []).map((subunit) => [subunit.id, subunit]));
      this.endpoints = new Map((result.endpoints || []).map((endpoint) => [endpoint.id, endpoint]));
      for (const endpoint of this.endpoints.values()) {
        if (endpoint.volumeControlId) {
          this.controls.set(endpoint.volumeControlId, {
            id: endpoint.volumeControlId, name: endpoint.name, endpointId: endpoint.id, kind: 'endpoint',
          });
        }
      }
      this.discoveryError = result.error || (!result.subunits?.length && result.errors?.find(({ error }) =>
        /access|denied/i.test(error))?.error?.trim());
      for (const target of this.targets.values()) {
        const control = this.controls.get(target.id);
        target.levels = this.verifyLevels(target.levels, control);
        if (!control) target.windows = null;
      }
      for (const dial of this.dials.values()) dial.meter = this.selectMeter(dial.settings);
      this.nextVolumePoll = 0;
      for (const context of this.inspectors) this.publishInspector(context, true);
    }).finally(() => { this.discovery = null; });
    return this.discovery;
  }

  refresh() {
    return this.poll().catch((err) => this.log?.warn('hardware volume polling failed:', err.message));
  }

  async poll() {
    if (this.polling || !this.dials.size) return;
    const ids = [...new Set([...this.dials.values()].map(({ settings }) => settings.subunitId).filter(Boolean))];
    if (!ids.length) return;
    this.polling = true;
    try {
      await this.discover();
      if (!this.dials.size) return;
      const active = ids.map((id) => this.targets.get(id)).filter((target) => target && this.controls.has(target.id));
      let readers = [];
      if (this.now() >= this.nextVolumePoll) {
        readers = active.filter(({ busy }) => !busy).map((target) => [target, target.revision]);
        this.nextVolumePoll = this.now() + VOLUME_POLL_MS;
      }
      const meterIds = [...new Set([...this.dials.values()]
        .filter((dial) => !this.isMuted(this.targets.get(dial.settings.subunitId)))
        .map((dial) => dial.meter?.endpointId).filter(Boolean))];
      if (readers.length || meterIds.length) {
        const result = await this.bridge.hardwareState(readers.map(([target]) => target.id), meterIds);
        if (result.needsDiscovery || !result.ok) {
          if (result.needsDiscovery) this.nextDiscovery = 0;
          for (const target of active) {
            if (!target.busy) {
              target.levels = null;
              target.windows = null;
            }
          }
        } else {
          const states = new Map(result.levels?.map((row) => [row.id, row]));
          for (const [target, revision] of readers) {
            if (target.busy || target.revision !== revision) continue;
            const subunit = this.controls.get(target.id);
            const state = states.get(target.id);
            if (subunit?.kind === 'endpoint') {
              target.windows = this.verifyEndpoint(state);
              continue;
            }
            const levels = this.verifyLevels(state?.levelsDb, subunit);
            if (!levels || !matchingLevels(target.levels, levels, subunit.ranges)) target.position = null;
            target.levels = levels;
            this.currentMute(target);
          }
        }
        this.peaks = new Map(result.meters?.map((meter) => [meter.id, meter.peaks]));
      } else {
        this.peaks = new Map();
      }
      this.render();
    } finally {
      this.polling = false;
    }
  }

  selectMeter(settings) {
    const subunit = this.controls.get(settings.subunitId);
    return selectedMeter(settings, subunit, this.endpoints.get(subunit?.endpointId));
  }

  async inspect(context, force = false) {
    this.inspectors.add(context);
    await this.discover(force);
    if (this.inspectors.has(context)) this.publishInspector(context, true);
  }

  closeInspector(context) {
    this.inspectors.delete(context);
    this.inspectorStatus.delete(context);
  }

  publishInspector(context, includeCatalog = false) {
    const dial = this.dials.get(context);
    const id = dial?.settings.subunitId;
    const target = this.targets.get(id);
    const meter = dial?.meter;
    const status = {
      type: 'hardwareStatus',
      volume: this.displayVolume(target),
      muted: this.isMuted(target),
      source: meter?.estimated ? 'Estimated output' : meter ? 'Endpoint signal' : '',
      meterAvailable: !!(meter && this.peaks?.has(meter.endpointId)),
      error: this.discoveryError || '',
    };
    if (includeCatalog) {
      const controls = [...this.controls.values()].map((entry) => {
        const owner = this.endpoints.get(entry.endpointId);
        return {
          id: entry.id, name: entry.name, endpoint: owner?.name, channels: entry.ranges?.length, kind: entry.kind,
          pairs: availablePairs(owner).map((pair) =>
            ({ id: pair.id, name: pair.name, calibration: calibrationKey(entry, owner, pair) })),
        };
      });
      this.send({ event: 'sendToPropertyInspector', context, payload: { type: 'hardwareCatalog', controls } });
    }
    const signature = JSON.stringify(status);
    if (includeCatalog || this.inspectorStatus.get(context) !== signature) {
      this.inspectorStatus.set(context, signature);
      this.send({ event: 'sendToPropertyInspector', context, payload: status });
    }
  }

  render() {
    const now = this.now();
    for (const [context, dial] of this.dials) {
      const { subunitId, speakerName, accent } = dial.settings;
      const control = this.controls.get(subunitId);
      const target = this.targets.get(subunitId);
      const volume = this.displayVolume(target, control);
      const muted = this.isMuted(target);
      const meter = dial.meter;
      const values = volume == null ? null : stereoPeaks(meter, this.peaks?.get(meter?.endpointId), target.levels);
      const [left, right] = dial.display.frame(muted ? null : values, accent, now);
      const fields = {
        panel: panelImage,
        speaker: speakerName || control?.name || 'Hardware Volume',
        volume: volume == null ? '—' : volume + '%',
        status: muted ? 'MUTED' : !subunitId ? 'SET CONTROL' : volume == null
          ? this.catalogLoaded ? 'UNAVAILABLE' : 'CONNECTING' : control.kind === 'endpoint' ? 'WINDOWS' : '',
        source: muted && meter ? 'METER PAUSED' : values
          ? (meter.estimated ? 'EST. OUTPUT' : 'ENDPOINT SIGNAL') : 'METER OFF',
        left,
        right,
      };
      const changed = {};
      for (const [key, value] of Object.entries(fields)) {
        if (dial.feedback[key] === value) continue;
        dial.feedback[key] = value;
        changed[key] = key === 'status' ? { ...statusItem, value, color: muted ? '#ff8188' : statusItem.color } : value;
      }
      if (Object.keys(changed).length) this.send({ event: 'setFeedback', context, payload: changed });
      if (this.inspectors.has(context)) this.publishInspector(context);
    }
  }
}

module.exports = { HardwareVolume, actionSettings, matchingLevels, rotateLevels, volumePercent };
