import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const run = promisify(execFile);
const [picoCli, device = 'emulator-5554', output = 'unity/Builds/WebRtcSpike/Frames'] = process.argv.slice(2);
const adb = process.env.ADB_PATH;
assert(picoCli && adb, 'Provide the PICO CLI entry path and set ADB_PATH to the bundled adb executable.');
const destination = resolve(output);
const visible = process.env.LINKVR_TEST_VISIBLE === '1';
const selectedWidth = Number(process.env.LINKVR_TEST_WIDTH ?? 0);
assert([0, 480, 960].includes(selectedWidth), 'LINKVR_TEST_WIDTH must be 480 or 960.');
const widths = selectedWidth ? [selectedWidth] : [960, 480];
const app = 'com.cristiancazon.linkvrpico.spike';
const poseExpiryWaitMs = 6700;
const motion = { version: 1, steps: [
  { kind: 'in-place', horizontalDegrees: 15, verticalDegrees: 0, durationMs: 22_000 },
] };
const evidence = { device, visible, motion, started: new Date().toISOString(), conditions: [] };
let browser;

async function adbCommand(...args) {
  const { stdout } = await run(adb, ['-s', device, ...args], { timeout: 45_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

async function camera(action, ...args) {
  const { stdout } = await run(process.execPath, [resolve(picoCli), 'camera', action, '--device', device, '--format', 'json', ...args], {
    timeout: 90_000, windowsHide: true,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.tool_status, 'SUCCESS', result.summary);
  return result.data;
}

function readCounter(context) {
  const { width, height } = context.canvas;
  const xScale = width / 960;
  const yScale = height / 540;
  const samples = [[12, 4], [19, 8], [19, 16], [12, 20], [5, 16], [5, 8], [12, 12]];
  const patterns = [63, 6, 91, 79, 102, 109, 125, 7, 127, 111];
  const { data } = context.getImageData(Math.floor(700 * xScale), Math.floor(8 * yScale),
    Math.ceil(120 * xScale), Math.ceil(24 * yScale));
  const rowBytes = Math.ceil(120 * xScale) * 4;
  let number = 0;
  for (let digit = 0; digit < 5; digit++) {
    let mask = 0;
    samples.forEach(([x, y], segment) => {
      const index = Math.floor(y * yScale) * rowBytes + Math.floor((digit * 24 + x) * xScale) * 4;
      if (data[index] > 128) mask |= 1 << segment;
    });
    const value = patterns.indexOf(mask);
    if (value < 0) return null;
    number = number * 10 + value;
  }
  return number;
}

function observeFrames(readFrameId, readDecimal) {
  const video = document.querySelector('#video');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  window.readings = [];
  function sample(now, frame) {
    const state = JSON.parse(document.querySelector('#anchor-state').dataset.telemetry ?? 'null');
    if (state?.rotationOffsetDeg > 0.5) {
      if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth;
      if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight;
      context.drawImage(video, 0, 0);
      window.readings.push({ presented: frame.presentedFrames, rtpTimestamp: frame.rtpTimestamp, width: video.videoWidth,
        height: video.videoHeight, barcode: readFrameId(context), decimal: readDecimal(context), angle: state.rotationOffsetDeg });
    }
    if (window.readings.length < 300) window.frameCallback = video.requestVideoFrameCallback(sample);
  }
  window.frameCallback = video.requestVideoFrameCallback(sample);
}

function ringPoints() {
  const video = document.querySelector('#video');
  if (video.getVideoPlaybackQuality().totalVideoFrames < 40) return null;
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext('2d');
  context.drawImage(video, 0, 0);
  const { width, height } = canvas;
  const { data } = context.getImageData(0, 0, width, height);
  const green = [];
  for (let y = Math.round(height / 8); y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (data[i + 1] > 100 && data[i + 1] > data[i] + 39 && data[i + 1] > data[i + 2] + 27) green.push({ x, y });
    }
  }
  if (green.length < 25) return null;
  const left = Math.min(...green.map(({ x }) => x));
  const right = Math.max(...green.map(({ x }) => x));
  const top = Math.min(...green.map(({ y }) => y));
  const bottom = Math.max(...green.map(({ y }) => y));
  const cx = (left + right + 1) / 2;
  const cy = (top + bottom + 1) / 2;
  const rx = (right - left) / 2;
  const ry = (bottom - top) / 2;
  if (rx < 8 || ry < 8 || Math.abs(rx - ry) > Math.max(rx, ry) * 0.22) return null;
  if (Math.abs(cx - width / 2) > rx * 0.2 || Math.abs(cy - height / 2) > ry * 0.2) return null;
  return { u: cx / width, v: cy / height, ru: rx / width, rv: ry / height };
}

await mkdir(destination, { recursive: true });
try {
  await adbCommand('reverse', 'tcp:8787', 'tcp:8787');
  for (const width of widths) {
    const height = width * 9 / 16;
    const launch = await adbCommand('shell', 'am', 'start', '-S', '-W', '-n', `${app}/com.unity3d.player.UnityPlayerActivity`,
      '--ez', 'linkvr_spike', 'true', '--ez', 'linkvr_frame_diagnostics', 'true', '--ez', 'linkvr_low_resolution', String(width === 480));
    assert.match(launch, /Status: ok/i);
    const pid = (await adbCommand('shell', 'pidof', app)).trim();
    assert.match(pid, /^\d+$/);
    browser = await openTestBrowser({ visible });
    const { call, evaluate } = browser;
    const status = () => evaluate("document.querySelector('#anchor-status').dataset.code ?? null");
    const readBeginAck = () => evaluate("document.querySelector('#begin-ack').dataset.telemetry ?? null");
    const readResult = () => evaluate("document.querySelector('#anchor-result').dataset.telemetry ?? null");
    const anchorState = () => evaluate("JSON.parse(document.querySelector('#anchor-state').dataset.telemetry ?? 'null')");
    const geometry = () => evaluate(`Object.fromEntries(['video-stage','anchor-overlay'].map(id =>
      [id, document.getElementById(id).getBoundingClientRect().toJSON()]))`);
    const sends = () => evaluate('window.drawingMessages.length');
    await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 15_000, 'test page');
    await evaluate(`(async () => {
      window.readFrameId = (await import('/client.js')).readFrameId;
      window.readCounter = ${readCounter.toString()};
      window.drawingMessages = [];
      const originalSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function(message) {
        if (this.label === 'draw' && typeof message === 'string' && message.startsWith('{')) {
          const parsed = JSON.parse(message);
          if (['begin', 'points', 'end', 'cancel'].includes(parsed.type)) window.drawingMessages.push(parsed);
        }
        return originalSend.call(this, message);
      };
      const originalDescription = RTCPeerConnection.prototype.setRemoteDescription;
      RTCPeerConnection.prototype.setRemoteDescription = function(description) {
        window.testPeer = this;
        return originalDescription.call(this, description);
      };
      document.querySelector('#start').click();
    })()`);
    await until(() => evaluate("document.querySelector('#anchor-overlay').dataset.ready === 'true'"), 55_000, 'PICO video and draw channel');

    async function mouse(type, x, y, pressed) {
      await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: Number(pressed),
        ...(type === 'mouseMoved' ? {} : { clickCount: 1 }) });
    }

    async function nextBeginAck(previous) {
      const raw = await until(async () => {
        const current = await readBeginAck();
        return current !== previous && current;
      }, 5000, 'begin acknowledgement');
      return JSON.parse(raw);
    }

    async function stroke(points, { pause = 0, capture = false } = {}) {
      const bounds = (await geometry())['anchor-overlay'];
      const at = (type, { u, v }, pressed) => mouse(type, bounds.x + bounds.width * u, bounds.y + bounds.height * v, pressed);
      const old = await readResult();
      const previousAck = await readBeginAck();
      const [start, ...rest] = points;
      await at('mousePressed', start, true);
      await until(() => evaluate("!document.querySelector('#anchor-frame').hidden"), 4000, 'gesture freeze');
      const reference = await evaluate(`(() => {
        const source = document.querySelector('#anchor-frame');
        const context = source.getContext('2d');
        return { barcode: window.readFrameId(context), decimal: window.readCounter(context) };
      })()`);
      assert.equal(reference.barcode, reference.decimal, 'Frozen frame ID disagrees with the visible counter.');
      assert(Number.isInteger(reference.decimal));
      const ack = await nextBeginAck(previousAck);
      assert(ack.accepted && ack.frameId === reference.decimal, `Unity did not pin the frozen frame: ${JSON.stringify(ack)}`);
      for (const point of rest) await at('mouseMoved', point, true);
      if (pause) {
        await delay(pause);
        assert(await evaluate("!document.querySelector('#anchor-frame').hidden"), 'An open gesture lost its frozen frame.');
        assert.equal(await readResult(), old, 'An open gesture committed before pointer release.');
      }
      if (capture) await browser.screenshot(join(destination, `${width}-frozen.png`));
      await at('mouseReleased', rest.at(-1), false);
      const json = await until(async () => {
        const current = await readResult();
        return current !== old && current;
      }, 7000, 'anchor result');
      const result = JSON.parse(json);
      assert.equal(result.frameId, reference.decimal, 'Unity acknowledged a different frame from the frozen frame.');
      assert.equal(result.gestureId, ack.strokeId, 'Unity closed a different gesture from the one it accepted.');
      assert(await evaluate("document.querySelector('#anchor-frame').hidden"));
      return result;
    }

    async function ignoredPress(x, y, expected) {
      const before = await sends();
      await mouse('mousePressed', x, y, true);
      await mouse('mouseReleased', x, y, false);
      assert.equal(await status(), expected);
      assert.equal(await sends(), before);
      assert(await evaluate("document.querySelector('#anchor-frame').hidden"));
    }

    async function rejectExpiredFrame(point) {
      const snapshot = await until(() => evaluate(`(() => {
        const video = document.querySelector('#video');
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const context = canvas.getContext('2d');
        context.drawImage(video, 0, 0);
        const frameId = window.readFrameId(context);
        if (!Number.isInteger(frameId) || frameId !== window.readCounter(context)) return null;
        window.expiringRaster = canvas;
        return { frameId, timeMs: performance.now(), presented: video.getVideoPlaybackQuality().totalVideoFrames };
      })()`), 5000, 'valid frame to expire');
      await delay(poseExpiryWaitMs);
      const live = await evaluate(`({ timeMs: performance.now(),
        presented: document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames })`);
      assert(live.timeMs - snapshot.timeMs > 6000, 'Snapshot never exceeded the pose lifetime.');
      assert(live.presented > snapshot.presented, 'Video did not advance while the test snapshot expired.');
      const before = await anchorState();
      const oldResult = await readResult();
      const previousAck = await readBeginAck();
      const startIndex = await sends();
      const bounds = (await geometry())['anchor-overlay'];
      const x = bounds.x + bounds.width * point.u;
      const y = bounds.y + bounds.height * point.v;
      await evaluate(`(() => {
        const original = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
          return original.call(this, this.canvas.id === 'anchor-frame' ? window.expiringRaster : source, ...args);
        };
        window.restoreExpiredRaster = () => {
          CanvasRenderingContext2D.prototype.drawImage = original;
          delete window.expiringRaster;
          delete window.restoreExpiredRaster;
        };
      })()`);
      let ack;
      try {
        await mouse('mousePressed', x, y, true);
        ack = await nextBeginAck(previousAck);
        assert(!ack.accepted && ack.error === 'frame_expired' && await status() === 'frame_expired');
        assert.equal(ack.frameId, snapshot.frameId, 'Rejected acknowledgement referenced a different frame.');
        assert(await evaluate("document.querySelector('#anchor-frame').hidden"), 'A rejected begin kept the frozen image visible.');
      } finally {
        try {
          await mouse('mouseReleased', x, y, false);
        } finally {
          await evaluate('window.restoreExpiredRaster()');
        }
      }
      await delay(500);
      const sent = await evaluate(`window.drawingMessages.slice(${startIndex})`);
      assert.deepEqual(sent.map(({ type, strokeId, frameId }) => ({ type, strokeId, frameId })),
        [{ type: 'begin', strokeId: ack.strokeId, frameId: snapshot.frameId }]);
      const after = await anchorState();
      assert.equal(await readResult(), oldResult, 'An expired begin produced a committed result.');
      assert.equal(after.anchorFrameId, before.anchorFrameId, 'An expired reference replaced the committed trace.');
      assert.equal(after.strokeId, before.strokeId, 'An expired reference replaced the committed stroke ID.');
      assert.equal(after.strokeCount, before.strokeCount, 'An expired reference changed the confirmed stroke count.');
      return { ...ack, pictureAgeMs: live.timeMs - snapshot.timeMs, presentedSinceCapture: live.presented - snapshot.presented };
    }

    let calibrationTarget;
    for (const layout of ['native', 'bands']) {
      const condition = { width, height, layout };
      evidence.conditions.push(condition);
      const aspect = layout === 'native' ? '16 / 9' : width === 960 ? '4 / 3' : '21 / 9';
      await evaluate(`(() => {
        const stage = document.querySelector('#video-stage');
        stage.style.aspectRatio = '${aspect}';
        stage.scrollIntoView({ block: 'center' });
      })()`);
      await call('Page.bringToFront');
      await until(async () => {
        condition.geometry = await geometry();
        const stage = condition.geometry['video-stage'];
        const overlay = condition.geometry['anchor-overlay'];
        const scale = Math.min(stage.width / width, stage.height / height);
        const expectedHeight = width === 960 && layout === 'bands' ? stage.width * 3 / 4
          : width === 480 && layout === 'bands' ? stage.width * 9 / 21 : stage.width * 9 / 16;
        return Math.abs(stage.height - expectedHeight) < 1 &&
          Math.abs(overlay.width - width * scale) < 1 && Math.abs(overlay.height - height * scale) < 1;
      }, 8000, 'contained image');
      const stage = condition.geometry['video-stage'];
      const overlay = condition.geometry['anchor-overlay'];
      if (layout === 'bands') {
        if (width === 960) {
          await ignoredPress(stage.x + stage.width / 2, (stage.top + overlay.top) / 2, 'outside_video');
          await ignoredPress(stage.x + stage.width / 2, (stage.bottom + overlay.bottom) / 2, 'outside_video');
        } else {
          await ignoredPress((stage.left + overlay.left) / 2, stage.y + stage.height / 2, 'outside_video');
          await ignoredPress((stage.right + overlay.right) / 2, stage.y + stage.height / 2, 'outside_video');
        }
        condition.bandsIgnored = 2;
      }
      await ignoredPress(overlay.x + 0.2 * overlay.width, overlay.y + 0.025 * overlay.height, 'outside_video');
      condition.stripIgnored = true;
      calibrationTarget ??= await until(() => evaluate(`(${ringPoints.toString()})()`), 6000, 'visible calibration ring');
      const ring = calibrationTarget;
      condition.target = ring;
      const ringStroke = Array.from({ length: 25 }, (_, index) => {
        const angle = Math.PI * 2 * index / 24;
        return { u: ring.u + ring.ru * 0.95 * Math.cos(angle), v: ring.v + ring.rv * 0.95 * Math.sin(angle) };
      });
      condition.fresh = await stroke(ringStroke, { capture: layout === 'bands' });
      assert(condition.fresh.accepted && !condition.fresh.clipped && condition.fresh.maxErrorCm <= 3,
        `Calibration trace failed: ${condition.fresh.error || `${condition.fresh.maxErrorCm.toFixed(2)} cm`}.`);
      await until(async () => (await anchorState())?.anchorFrameId === condition.fresh.frameId, 5000, 'anchor pose baseline');
      await evaluate(`(${observeFrames.toString()})(window.readFrameId, window.readCounter)`);
      try {
        condition.motion = await camera('move', '--intent-json', JSON.stringify(motion));
        condition.frames = await until(async () => {
          const frames = await evaluate('window.readings');
          return frames.length === 300 && frames;
        }, 12_000, '300 presented frames');
        const final = await anchorState();
        assert(final.rotationOffsetDeg > 14.5 && final.rotationOffsetDeg < 15.5, 'Unity did not observe the target angle.');
        assert(final.maxErrorCm <= 3 && final.worldDriftCm <= 3, 'Calibration trace moved relative to the valve.');
        condition.finalPose = final;
        await browser.screenshot(join(destination, `${width}-${layout}.png`));
      } finally {
        try {
          await evaluate("document.querySelector('#video').cancelVideoFrameCallback(window.frameCallback)");
        } finally {
          condition.reset = await camera('reset');
        }
      }
      const stats = await evaluate(`(async () => [...(await window.testPeer.getStats()).values()]
        .filter(r => r.type === 'inbound-rtp' && r.kind === 'video')
        .map(({ frameWidth, frameHeight, framesDecoded }) => ({ frameWidth, frameHeight, framesDecoded })))()`);
      condition.stats = stats;
      condition.mismatched = condition.frames.filter(f => f.barcode !== null && f.decimal !== null && f.barcode !== f.decimal).length;
      condition.readable = condition.frames.filter(f => f.barcode !== null && f.decimal === f.barcode).length;
      const angleValues = condition.frames.map(f => f.angle);
      condition.angleSpan = Math.max(...angleValues) - Math.min(...angleValues);
      assert.equal(new Set(condition.frames.map(f => f.presented)).size, 300, 'Duplicate presented frame callbacks.');
      assert(stats.some(s => s.frameWidth === width && s.frameHeight === height && s.framesDecoded >= 300), 'Unexpected inbound RTP resolution.');
      assert(condition.frames.every(f => f.width === width && f.height === height), 'Unexpected presented resolution.');
      assert(condition.angleSpan >= 3, 'Insufficient motion while sampling real frames.');
      assert(condition.readable >= 297 && condition.mismatched === 0, `${condition.readable} readable, ${condition.mismatched} mismatched.`);
      console.log(`${width}×${height} ${layout}: ${condition.readable}/300 IDs verificados, ${condition.mismatched} discrepancias.`);
      await until(async () => (await anchorState())?.rotationOffsetDeg < 0.5, 8000, 'restored head pose');
    }

    const ring = calibrationTarget;
    const stable = [{ u: ring.u - ring.ru * 0.4, v: ring.v - ring.rv * 0.7 }, { u: ring.u + ring.ru * 0.4, v: ring.v - ring.rv * 0.7 }];
    const negative = { width };
    evidence.conditions.at(-1).negative = negative;
    const rect = (await geometry())['anchor-overlay'];
    await evaluate(`window.originalDrawImage = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function(...args) {
        window.originalDrawImage.apply(this, args);
        if (this.canvas.id === 'anchor-frame') {
          this.fillStyle = 'black';
          this.fillRect(12 * this.canvas.width / 960, 8 * this.canvas.height / 540,
            24 * this.canvas.width / 960, 24 * this.canvas.height / 540);
        }
      };`);
    try {
      await ignoredPress(rect.x + ring.u * rect.width, rect.y + ring.v * rect.height, 'invalid_marker');
      negative.corrupt = 'invalid_marker';
    } finally {
      await evaluate('CanvasRenderingContext2D.prototype.drawImage = window.originalDrawImage');
    }
    negative.expired = await rejectExpiredFrame(stable[0]);
    const retainedPose = await stroke(stable, { pause: poseExpiryWaitMs });
    assert(retainedPose.accepted, `A timely begin did not preserve its pose: ${retainedPose.error}.`);
    evidence.conditions.at(-1).retainedPose = { heldAfterAckMs: poseExpiryWaitMs, ...retainedPose };
    await until(async () => (await anchorState())?.strokeId === retainedPose.strokeId, 5000, 'retained pose state');
    const outside = ring.u + ring.ru * 2.5;
    negative.edge = await stroke([
      stable[0], stable[1], { u: outside, v: stable[1].v }, { u: outside, v: ring.v + ring.rv * 0.7 },
      { u: stable[1].u, v: ring.v + ring.rv * 0.7 }, { u: stable[0].u, v: ring.v + ring.rv * 0.7 },
    ]);
    assert(negative.edge.accepted && negative.edge.clipped && negative.edge.segmentPointCounts.length === 2);
    assert(negative.edge.segmentPointCounts.every(count => count >= 2));
    assert.equal(negative.edge.segmentPointCounts.reduce((sum, count) => sum + count, 0), negative.edge.worldPoints.length);
    assert.equal(await status(), 'edge_clipped');
    await until(async () => (await anchorState())?.anchorFrameId === negative.edge.frameId, 5000, 'clipped trace state');
    await browser.screenshot(join(destination, `${width}-clipped.png`));
    negative.miss = await stroke([{ u: outside, v: stable[1].v }, { u: outside, v: ring.v + ring.rv * 0.7 }]);
    assert(!negative.miss.accepted && negative.miss.error === 'missed_valve' && await status() === 'missed_valve');
    assert.equal((await anchorState()).anchorFrameId, negative.edge.frameId, 'A rejected stroke modified the committed trace.');
    await delay(2300);
    const log = await adbCommand('logcat', '-d', `--pid=${pid}`);
    const relevant = log.split(/\r?\n/).filter(line => line.includes('[LinkVR Spike]'));
    await writeFile(join(destination, `${width}-unity.log`), relevant.join('\n') + '\n');
    assert(relevant.some(line => line.includes(`Rejected anchor frame ${negative.miss.frameId}: ${negative.miss.error}.`)),
      'Missing rejected collider miss in Unity log.');
    assert(relevant.some(line => line.includes(`points from frame ${retainedPose.frameId} `)), 'Missing retained-frame commit in Unity log.');
    const ranges = relevant.flatMap(line => [...line.matchAll(/Rendered frame IDs (\d+)\.\.(\d+)/g)]).map(([, start, end]) => [Number(start), Number(end)]);
    assert(ranges.length, 'No Unity frame log.');
    assert(ranges.some(([start, end]) => negative.expired.frameId >= start && negative.expired.frameId <= end),
      'The expired frame was absent from the Unity render log.');
    for (const condition of evidence.conditions.filter(c => c.width === width)) {
      const sameIds = condition.frames.filter(frame => frame.barcode !== null && frame.barcode === frame.decimal);
      condition.unityMatches = sameIds.filter(frame => ranges.some(([start, end]) => frame.decimal >= start && frame.decimal <= end)).length;
      assert.equal(condition.unityMatches, sameIds.length, 'A matched ID was absent from the Unity render log.');
      assert(relevant.some(line => line.includes(`points from frame ${condition.fresh.frameId} `)), 'Missing accepted frame ID in Unity log.');
    }
    browser.close();
    browser = undefined;
  }
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = error.message;
  process.exitCode = 1;
  if (browser) {
    try {
      evidence.browser = await browser.evaluate(`['status','connection','ice','frames','anchor-status'].map(id =>
        [id, document.getElementById(id)?.textContent])`);
      await browser.screenshot(join(destination, 'frames-unconfirmed.png'));
    } catch (captureError) {
      evidence.captureError = captureError.message;
    }
  }
} finally {
  browser?.close();
  await writeFile(join(destination, 'frames-results.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: evidence.passed, error: evidence.error, output: destination,
    conditions: evidence.conditions.map(({ width, height, layout, readable, mismatched, unityMatches }) =>
      ({ width, height, layout, readable, mismatched, unityMatches })) }, null, 2));
}
