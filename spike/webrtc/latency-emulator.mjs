import { spawn } from 'node:child_process';
import { crc32, deflateSync } from 'node:zlib';

function encodePng(rgb, size) {
  const pngHeader = Buffer.alloc(13);
  pngHeader.writeUInt32BE(size, 0);
  pngHeader.writeUInt32BE(size, 4);
  pngHeader[8] = 8;
  pngHeader[9] = 2;
  const rowBytes = size * 3;
  const rows = Buffer.alloc(size * (rowBytes + 1));
  for (let row = 0; row < size; row++) {
    rgb.copy(rows, row * (rowBytes + 1) + 1, row * rowBytes, (row + 1) * rowBytes);
  }
  function chunk(type, data) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(type, 4, 'ascii');
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, 8 + data.length)), 8 + data.length);
    return result;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', pngHeader),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

function pixelMask(rgb, mode, size) {
  const mask = new Uint8Array(size * size);
  for (let y = size * 0.17 | 0; y < size * 0.83; y++) {
    for (let x = size * 0.15 | 0; x < size * 0.85; x++) {
      const pixel = y * size + x;
      const offset = pixel * 3;
      const r = rgb[offset], g = rgb[offset + 1], b = rgb[offset + 2];
      mask[pixel] = mode === 'screen'
        ? Number(r > 130 && b > 105 && r > g + 55 && b > g + 40)
        : Number(r > 125 && r > g + 32 && r > b + 52 && g > b + 12);
    }
  }
  return mask;
}

export function captureEmulator(adb, device, size = 320) {
  const header = Buffer.alloc(20);
  const frameBytes = size * size * 3;
  [frameBytes + 16, size, size, size * 3, 3].forEach((word, i) => header.writeUInt32LE(word, i * 4));
  const child = spawn(adb, ['-s', device, 'exec-out', 'screenrecord', '--output-format=frames', '--size', `${size}x${size}`,
    '--time-limit', '180', '-'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const received = [];
  const packet = Buffer.allocUnsafe(frameBytes + header.length);
  const lastPixels = Buffer.allocUnsafe(frameBytes);
  let latest;
  let pending;
  let fault;
  let used = 0;
  let prefix = Buffer.alloc(0);
  let synced = false;
  let stderr = '';

  function frame(rgb) {
    const at = performance.now();
    received.push(at);
    rgb.copy(lastPixels);
    latest = { at, index: received.length };
    if (!pending) return;

    const mask = pixelMask(rgb, pending.mode, size);
    let pixels = 0;
    for (let i = 0; i < mask.length; i++) pixels += Number(mask[i] > pending.baseline[i]);
    if (pixels < 3) {
      pending.lastNegative = at;
      return;
    }

    const { done, timer, lastNegative } = pending;
    pending = undefined;
    clearTimeout(timer);
    done({ at, index: latest.index, pixels, lastNegative, mask });
  }

  child.stdout.on('data', (bytes) => {
    if (fault) return;
    if (!synced) {
      prefix = Buffer.concat([prefix, bytes]);
      const start = prefix.indexOf(header);
      if (start < 0) {
        if (prefix.length > 16384) fault = new Error('Unexpected format from PICO screenrecord.');
        return;
      }
      bytes = prefix.subarray(start);
      prefix = undefined;
      synced = true;
    }
    for (let read = 0; read < bytes.length;) {
      const copied = Math.min(bytes.length - read, packet.length - used);
      bytes.copy(packet, used, read, read + copied);
      used += copied;
      read += copied;
      if (used !== packet.length) continue;
      if (!packet.subarray(0, header.length).equals(header)) {
        fault = new Error('Invalid frame boundary from PICO screenrecord.');
        return;
      }
      frame(packet.subarray(header.length));
      used = 0;
    }
  });
  child.stderr.on('data', (bytes) => { stderr = (stderr + bytes.toString()).slice(-250); });
  child.on('error', error => { fault = error; });
  child.on('exit', (code) => { fault ??= new Error(`PICO screenrecord ended with ${code}. ${stderr}`); });

  return {
    frameCount() {
      if (fault) throw fault;
      return received.length;
    },
    periods() {
      return received.slice(1).map((stamp, i) => stamp - received[i]);
    },
    snapshot() {
      if (fault) throw fault;
      return encodePng(lastPixels, size);
    },
    baseline(mode) {
      if (fault) throw fault;
      return pixelMask(lastPixels, mode, size);
    },
    watch(mode, baseline) {
      if (fault) throw fault;
      if (pending) throw new Error('There is already a native sample in progress.');
      return new Promise(done => {
        const timer = setTimeout(() => {
          pending = undefined;
          done(null);
        }, 2200);
        pending = { mode, baseline, done, timer, lastNegative: latest.at };
      });
    },
    close() {
      child.kill();
      if (pending) {
        const { done, timer } = pending;
        pending = undefined;
        clearTimeout(timer);
        done(null);
      }
    }
  };
}
