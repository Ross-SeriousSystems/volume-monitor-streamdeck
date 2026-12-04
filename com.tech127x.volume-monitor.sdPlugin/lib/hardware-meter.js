'use strict';

const { crc32, deflateSync } = require('node:zlib');

const DEFAULT_ACCENT = '#49dcc6';
const WIDTH = 92;
const HEIGHT = 12;
const SEGMENTS = 15;
const STEP = 6;
const SEGMENT_WIDTH = 4;
const MAX_CACHE = 256;
const pngCache = new Map();

const SPEAKER_PAIRS = [
  ['front', 'Front left / right', 0x1, 0x2],
  ['rear', 'Back left / right', 0x10, 0x20],
  ['side', 'Side left / right', 0x200, 0x400],
  ['wide', 'Front left / right of center', 0x40, 0x80],
  ['height-front', 'Top front left / right', 0x1000, 0x4000],
  ['height-rear', 'Top back left / right', 0x8000, 0x20000],
];

function availablePairs(endpoint) {
  if (!endpoint?.channelMask) return [];
  const bits = Array.from({ length: 32 }, (_, index) => 2 ** index)
    .filter((bit) => (endpoint.channelMask & bit) !== 0);
  if (bits.length !== endpoint.channelCount) return [];
  return SPEAKER_PAIRS.filter(([, , left, right]) => bits.includes(left) && bits.includes(right))
    .map(([id, name, left, right]) => ({ id, name, indices: [bits.indexOf(left), bits.indexOf(right)] }));
}

function calibrationKey(subunit, endpoint, pair) {
  return subunit?.ranges?.length === 2 && endpoint?.hardwareMeter === false && pair
    ? JSON.stringify([subunit.id, endpoint.id, endpoint.channelMask, pair.id,
      subunit.ranges.map(({ minDb, maxDb, stepDb }) => [minDb, maxDb, stepDb])])
    : '';
}

function selectedMeter(settings, subunit, endpoint) {
  const pair = availablePairs(endpoint).find(({ id }) => id === settings.meterPair);
  if (!pair || !subunit) return null;
  const key = calibrationKey(subunit, endpoint, pair);
  return { endpointId: endpoint.id, indices: pair.indices, estimated: !!key && settings.meterCalibration === key };
}

function stereoPeaks(meter, peaks, levelsDb) {
  if (!meter || !peaks) return null;
  const values = meter.indices.map((index) => peaks[index]);
  if (values.some((value) => !Number.isFinite(value))) return null;
  if (!meter.estimated) return values;
  if (levelsDb?.length !== 2 || !levelsDb.every(Number.isFinite)) return null;
  // Peak samples are linear amplitudes. Only a verified pre-subunit meter
  // is eligible for this estimate, using the actual dB read back per channel.
  return values.map((value, index) => value * 10 ** (levelsDb[index] / 20));
}

function levelPosition(peak) {
  const floor = -54;
  return peak > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(peak) - floor) / -floor)) : 0;
}

class StereoDisplay {
  constructor() {
    this.channels = [this.resetChannel(), this.resetChannel()];
    this.lastAt = null;
  }

  resetChannel() {
    return { level: 0, held: 0, until: 0 };
  }

  frame(values, accent, now) {
    const dt = this.lastAt == null ? 40 : Math.max(0, now - this.lastAt);
    this.lastAt = now;
    return this.channels.map((channel, index) => {
      if (!values) {
        Object.assign(channel, this.resetChannel());
        return meterImage(accent, 0, 0);
      }
      const target = levelPosition(values[index]);
      channel.level = Math.max(target, channel.level - dt / 420);
      if (channel.level >= channel.held && channel.level > 0) {
        channel.held = channel.level;
        channel.until = now + 650;
      } else if (now > channel.until) {
        channel.held = Math.max(channel.level, channel.held - Math.min(dt, now - channel.until) / 630);
      }
      return meterImage(accent, Math.round(channel.level * SEGMENTS * SEGMENT_WIDTH),
        channel.held > 0 ? Math.ceil(channel.held * SEGMENTS) : 0);
    });
  }
}

function chunk(type, data) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function png(width, height, rows) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // RGB
  return 'data:image/png;base64,' + Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function canvas(width, height, draw) {
  const stride = width * 3 + 1;
  const rows = Buffer.alloc(stride * height);
  function rect(x, y, w, h, color) {
    for (let row = y; row < y + h; row++) {
      const start = row * stride + x * 3 + 1;
      rows.fill(color, start, start + w * 3);
    }
  }
  draw(rect);
  return png(width, height, rows);
}

const panelImage = canvas(200, 100, (rect) => {
  rect(0, 0, 200, 100, Buffer.from([12, 18, 25]));
  rect(1, 1, 198, 24, Buffer.from([20, 28, 37]));
  rect(10, 25, 180, 1, Buffer.from([46, 59, 71]));
  rect(84, 32, 1, 42, Buffer.from([42, 53, 64]));
  rect(10, 77, 180, 1, Buffer.from([46, 59, 71]));
});

function meterImage(accent, filled, held) {
  const key = filled || held ? `${accent}/${filled}/${held}` : 'off';
  const cached = pngCache.get(key);
  if (cached) return cached;
  const color = Buffer.from(accent.slice(1), 'hex');
  const amber = Buffer.from([249, 183, 85]);
  const red = Buffer.from([255, 105, 112]);
  const marker = Buffer.from([231, 246, 255]);
  const idle = Buffer.from([40, 52, 64]);
  const image = canvas(WIDTH, HEIGHT, (rect) => {
    rect(0, 0, WIDTH, HEIGHT, Buffer.from([12, 18, 25]));
    for (let segment = 0; segment < SEGMENTS; segment++) {
      const x = 1 + segment * STEP;
      const fillWidth = Math.max(0, Math.min(SEGMENT_WIDTH, filled - segment * SEGMENT_WIDTH));
      rect(x, 2, SEGMENT_WIDTH, 8, idle);
      if (fillWidth) rect(x, 2, fillWidth, 8, segment >= 14 ? red : segment >= 12 ? amber : color);
      if (held === segment + 1) rect(x + SEGMENT_WIDTH - 1, 1, 1, 10, marker);
    }
  });
  if (pngCache.size >= MAX_CACHE) pngCache.delete(pngCache.keys().next().value);
  pngCache.set(key, image);
  return image;
}

module.exports = { DEFAULT_ACCENT, StereoDisplay, availablePairs, calibrationKey, selectedMeter, stereoPeaks, panelImage };
