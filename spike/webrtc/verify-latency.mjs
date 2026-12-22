import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openTestBrowser, until } from './test-browser.mjs';
import { captureEmulator } from './latency-emulator.mjs';

const [device = 'emulator-5554', output = 'unity/Builds/WebRtcSpike/Latency'] = process.argv.slice(2);
assert(process.env.ADB_PATH, 'Set ADB_PATH to the PICO adb executable.');
const n = Number(process.env.LINKVR_LATENCY_TRIALS ?? 30);
assert(Number.isInteger(n) && n >= 1 && n <= 30, 'LINKVR_LATENCY_TRIALS must be between 1 and 30.');
const modes = process.env.LINKVR_LATENCY_MODE ? [process.env.LINKVR_LATENCY_MODE] : ['anchor', 'screen'];
assert(modes.every(mode => ['anchor', 'screen'].includes(mode)));
const visible = process.env.LINKVR_TEST_VISIBLE === '1';
const videoOnly = process.env.LINKVR_VIDEO_WITNESS === '1';
const nativeSize = Number(process.env.LINKVR_LATENCY_CAPTURE_SIZE ?? 192);
assert([192, 256, 320].includes(nativeSize), 'Capture size must be 192, 256, or 320.');
const destination = resolve(output);
const evidence = { device, visible, videoOnly, started: new Date().toISOString(), targetMs: 300, trialsPerMode: n, modes: [] };
let browser;
let native;

function installProbe(readFrameId) {
  const video = document.querySelector('#video');
  const tile = Object.assign(document.createElement('canvas'), { width: 13, height: 13 });
  const tileContext = tile.getContext('2d', { willReadFrequently: true });
  const marker = document.createElement('canvas');
  const markerContext = marker.getContext('2d', { willReadFrequently: true });
  const observer = { replyId: 0, messageVersion: 0, arm: null, render: null, channel: null };
  window.latency = observer;
  const createDataChannel = RTCPeerConnection.prototype.createDataChannel;
  RTCPeerConnection.prototype.createDataChannel = function(label, options) {
    const channel = createDataChannel.call(this, label, options);
    if (label !== 'draw') return channel;

    observer.channel = channel;
    const send = channel.send;
    channel.send = function(message) {
      if (observer.arm?.event !== undefined && typeof message === 'string' && message.startsWith('{')) {
        const payload = JSON.parse(message);
        if (payload.type === observer.arm.type && observer.arm.sent === undefined) {
          observer.arm.sent = performance.now();
          observer.arm.strokeId = payload.strokeId;
          observer.arm.batch = payload.batch ?? 0;
        }
      }
      return send.call(this, message);
    };
    channel.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || !data.startsWith('{')) return;
      const message = JSON.parse(data);
      if (message.type === 'clock-probe') observer.onClock?.(message, performance.now());
      if (message.type === 'drawing-render' && message.strokeId === observer.arm?.strokeId && message.batch === observer.arm?.batch) {
        observer.render = message;
      }
      if (['annotation-command', 'anchor-result', 'screen-result'].includes(message.type)) observer.messageVersion++;
    });
    return channel;
  };

  observer.clock = () => new Promise((done, fail) => {
    const id = ++observer.replyId;
    const timeout = setTimeout(() => fail(new Error('Unity clock probe timed out.')), 2500);
    let t1;
    observer.onClock = ({ id: replyId, receiveMs: t2, sendMs: t3 }, t4) => {
      if (replyId !== id) return;
      clearTimeout(timeout);
      done({ t1, t2, t3, t4, low: t3 - t4, high: t2 - t1 });
    };
    t1 = performance.now();
    observer.channel.send(`clock:${id}`);
  });

  function targetMask(arm) {
    const x = Math.round(arm.point.u * video.videoWidth) - (tile.width >> 1);
    const y = Math.round(arm.point.v * video.videoHeight) - (tile.height >> 1);
    tileContext.drawImage(video, x, y, tile.width, tile.height, 0, 0, tile.width, tile.height);
    const { data } = tileContext.getImageData(0, 0, tile.width, tile.height);
    const mask = new Uint8Array(tile.width * tile.height);
    for (let p = 0; p < mask.length; p++) {
      const i = p * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      mask[p] = arm.mode === 'screen'
        ? Number(r > 120 && b > 100 && r > g + 40 && b > g + 32)
        : Number(r > 100 && r > g + 18 && r > b + 36 && g > b + 9);
    }
    return mask;
  }

  observer.prepare = (mode, type, point) => {
    observer.arm = { mode, type, point };
    observer.arm.baseline = targetMask(observer.arm);
    observer.render = null;
  };
  for (const eventType of ['pointerdown', 'pointermove']) {
    document.addEventListener(eventType, event => {
      const arm = observer.arm;
      const expected = eventType === 'pointerdown' ? 'begin' : 'points';
      if (event.isTrusted && event.target.id === 'anchor-overlay' && event.buttons === 1 && arm?.type === expected && arm.event === undefined) {
        arm.event = event.timeStamp;
        arm.handled = performance.now();
      }
    }, { capture: true });
  }

  function frame(now, meta) {
    const arm = observer.arm;
    if (arm?.event !== undefined && !arm.visible) {
      const mask = targetMask(arm);
      let pixels = 0;
      for (let i = 0; i < mask.length; i++) pixels += Number(mask[i] > arm.baseline[i]);
      if (pixels >= 2) {
        if (marker.width !== video.videoWidth) marker.width = video.videoWidth;
        if (marker.height !== video.videoHeight) marker.height = video.videoHeight;
        markerContext.drawImage(video, 0, 0);
        const frameId = readFrameId(markerContext);
        if (frameId !== null) {
          arm.visible = { at: Math.max(performance.now(), meta.expectedDisplayTime), frameId, pixels, presented: meta.presentedFrames,
            captureTime: meta.captureTime, receiveTime: meta.receiveTime };
        }
      } else {
        arm.lastNegative = now;
      }
    }
    video.requestVideoFrameCallback(frame);
  }
  video.requestVideoFrameCallback(frame);
}

function percentile(values, rank = 0.95) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * rank) - 1];
}

function envelope(first, last) {
  return { low: Math.min(first.low, last.low), high: Math.max(first.high, last.high) };
}

const pointPairs = {
  anchor: [{ u: 0.482, v: 0.481 }, { u: 0.517, v: 0.481 }],
  screen: [{ u: 0.41, v: 0.38 }, { u: 0.59, v: 0.38 }],
};

await mkdir(destination, { recursive: true });
try {
  browser = await openTestBrowser({ visible });
  const { call, evaluate } = browser;
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 15_000, 'test page');
  await call('Page.bringToFront');
  if (videoOnly) await evaluate("document.querySelector('#anchor-overlay').style.opacity = '0'");
  await evaluate(`(async () => {
    (${installProbe.toString()})((await import('/client.js')).readFrameId);
    document.querySelector('#start').click();
  })()`);
  await until(() => evaluate("document.querySelector('#anchor-overlay').dataset.ready === 'true'"), 55_000, 'PICO video and draw channel');
  await until(() => evaluate("document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames >= 45"), 12_000, 'stable WebRTC video');
  native = captureEmulator(process.env.ADB_PATH, device, nativeSize);
  await until(() => native.frameCount() >= 10, 12_000, 'native emulator RGB frames');

  async function clockBounds(guest) {
    const probes = [];
    for (let i = 0; i < 14; i++) {
      if (guest) {
        probes.push(await evaluate('window.latency.clock()'));
      } else {
        const start = performance.now();
        const value = await evaluate('performance.now()');
        const finish = performance.now();
        probes.push({ start, value, finish, low: start - value, high: finish - value });
      }
    }
    const valid = probes.filter(p => Number.isFinite(p.low) && p.low <= p.high);
    assert(valid.length >= 10, 'Invalid clock calibration.');
    const best = valid.reduce((a, b) => a.high - a.low <= b.high - b.low ? a : b);
    return { best, probes };
  }

  const overlay = await evaluate("document.querySelector('#anchor-overlay').getBoundingClientRect().toJSON()");
  const dims = await evaluate("[document.querySelector('#video').videoWidth, document.querySelector('#video').videoHeight]");
  evidence.video = dims;
  assert.deepEqual(dims, [960, 540]);
  async function pointer(type, point, pressed) {
    await call('Input.dispatchMouseEvent', { type, x: overlay.x + point.u * overlay.width, y: overlay.y + point.v * overlay.height,
      button: 'left', buttons: Number(pressed), ...(type === 'mouseMoved' ? {} : { clickCount: 1 }) });
  }

  async function detect(mode, type, point, baseline) {
    await evaluate(`window.latency.prepare('${mode}', '${type}', ${JSON.stringify(point)})`);
    const nativeResult = native.watch(mode, baseline);
    await pointer(type === 'begin' ? 'mousePressed' : 'mouseMoved', point, true);
    let detected;
    try {
      detected = await until(async () => {
        const value = await evaluate('({ sample: window.latency.arm, render: window.latency.render })');
        return value.sample?.visible && value.render && value;
      }, 2300, `${mode} ${type} visible in Chrome with render ID`);
    } catch (error) {
      detected = await evaluate('({ sample: window.latency.arm, render: window.latency.render })');
      detected.error = error.message;
    }
    const observation = await nativeResult;
    const { baseline: unusedMask, ...sample } = detected.sample;
    const pixels = observation && { at: observation.at, index: observation.index, pixels: observation.pixels, lastNegative: observation.lastNegative };
    return { reading: { ...sample, native: pixels, render: detected.render, error: detected.error }, mask: observation?.mask };
  }

  async function finished(resultId, version) {
    await until(async () => (await evaluate('window.latency.messageVersion')) > version, 5000, `${resultId} acknowledgement`);
    const result = await evaluate(`JSON.parse(document.querySelector('#${resultId}').dataset.telemetry ?? 'null')`);
    assert(result?.accepted, JSON.stringify(result));
    return result;
  }

  for (const mode of modes) {
    const trial = { mode, readings: [], clock: {} };
    evidence.modes.push(trial);
    const [first, next] = pointPairs[mode];
    await evaluate(`document.querySelector('#mode-${mode === 'anchor' ? 'anchored' : 'screen'}').click()`);
    trial.clock.before = { host: await clockBounds(false), unity: await clockBounds(true) };

    for (let i = 1; i <= n; i++) {
      await until(() => evaluate("document.querySelector('#stroke-count').textContent === '0'"), 5000, 'empty committed history');
      const firstPoint = await detect(mode, 'begin', first, native.baseline(mode));
      trial.readings.push({ trial: i, phase: 'first', ...firstPoint.reading });
      const update = await detect(mode, 'points', next, firstPoint.mask ?? native.baseline(mode));
      trial.readings.push({ trial: i, phase: 'points', ...update.reading });
      if (i === n && firstPoint.mask && update.mask) {
        const path = join(destination, `${mode}-emulator-before-release.png`);
        await writeFile(path, native.snapshot());
        trial.screenshot = path;
      }
      let version = await evaluate('window.latency.messageVersion');
      await pointer('mouseReleased', next, false);
      const result = await finished(`${mode}-result`, version);
      assert.equal(result.gestureId, firstPoint.reading.strokeId);
      assert.equal(result.strokeCount, 1);
      version = await evaluate('window.latency.messageVersion');
      await evaluate("document.querySelector('#undo').click()");
      assert.equal((await finished('annotation-command', version)).strokeCount, 0);
      const afterUndo = native.frameCount();
      await until(() => native.frameCount() >= afterUndo + 3, 5000, 'fresh native frames after undo');
      if (i % 10 === 0 || i === n) console.log(`${mode}: ${i}/${n} gestos, ${trial.readings.filter(r => r.native && r.visible && r.render).length} observaciones completas.`);
    }

    trial.clock.after = { host: await clockBounds(false), unity: await clockBounds(true) };
    trial.clock.hostBounds = envelope(trial.clock.before.host.best, trial.clock.after.host.best);
    trial.clock.unityBounds = envelope(trial.clock.before.unity.best, trial.clock.after.unity.best);
    for (const sample of trial.readings) {
      if (!Number.isFinite(sample.event)) continue;
      if (sample.native) {
        sample.nativeUpperMs = sample.native.at - sample.event - trial.clock.hostBounds.low;
        sample.nativeLowerMs = Math.max(0, sample.native.lastNegative - sample.event - trial.clock.hostBounds.high);
      }
      if (sample.visible) sample.visibleInChromeMs = sample.visible.at - sample.event;
      if (sample.render) {
        sample.unityRenderUpperMs = sample.render.renderedMs - sample.event - trial.clock.unityBounds.low;
        sample.unityRenderLowerMs = sample.render.renderedMs - sample.event - trial.clock.unityBounds.high;
      }
      if (sample.visible && sample.render) sample.frameLag = (sample.visible.frameId - sample.render.frameId + 65536) % 65536;
      sample.valid = sample.nativeUpperMs >= 0 && sample.visibleInChromeMs >= 0 && sample.unityRenderUpperMs >= 0 &&
        sample.frameLag < 60 && sample.render?.mode === mode;
    }
    trial.summary = ['first', 'points'].map(phase => {
      const samples = trial.readings.filter(s => s.phase === phase);
      const valid = samples.filter(s => s.valid);
      return { phase, samples: samples.length, valid: valid.length, p95NativeUpperMs: percentile(valid.map(s => s.nativeUpperMs)),
        p95ChromeMs: percentile(valid.map(s => s.visibleInChromeMs)), p95UnityRenderUpperMs: percentile(valid.map(s => s.unityRenderUpperMs)),
        maxFrameLag: Math.max(0, ...valid.map(s => s.frameLag)) };
    });
  }
  const periods = native.periods();
  evidence.native = { width: nativeSize, height: nativeSize, frames: native.frameCount(), medianPeriodMs: percentile(periods, 0.5), p95PeriodMs: percentile(periods) };
  evidence.complete = evidence.modes.every(m => m.summary.every(s => s.valid === n));
  const full = n === 30 && modes.length === 2;
  evidence.passed = full && evidence.complete && evidence.modes.every(m => m.summary.every(s => s.p95NativeUpperMs < evidence.targetMs));
  if (!evidence.complete || (full && !evidence.passed)) process.exitCode = 1;
} catch (error) {
  evidence.passed = false;
  evidence.error = error.message;
  process.exitCode = 1;
  try { await browser?.screenshot(join(destination, 'unconfirmed.png')); } catch { /* Preserve the original failure. */ }
} finally {
  native?.close();
  browser?.close();
  await writeFile(join(destination, 'latency-results.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ passed: evidence.passed, error: evidence.error, native: evidence.native,
    modes: evidence.modes.map(({ mode, summary }) => ({ mode, summary })), output: destination }, null, 2));
}
