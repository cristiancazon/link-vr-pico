import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const run = promisify(execFile);
const [picoCli, device = 'emulator-5554', output = 'unity/Builds/WebRtcSpike/VideoStability'] = process.argv.slice(2);
assert(picoCli, 'Pass the path to @picoxr/pico-cli/dist/index.js.');
const destination = resolve(output);
const durationMs = 120_000;
const minimumFps = 20;
const motion = { version: 1, steps: [8, -16, 16, -16, 16, -16, 16, -16].map(horizontalDegrees =>
  ({ kind: 'in-place', horizontalDegrees, verticalDegrees: 0, durationMs: 16_000 })) };
const evidence = { device, started: new Date().toISOString(), durationMs, motion };
let browser;
let move;

async function camera(action, ...args) {
  const { stdout } = await run(process.execPath, [resolve(picoCli), 'camera', action, '--device', device, '--format', 'json', ...args], {
    timeout: 240_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.tool_status, 'SUCCESS', result.summary);
  return result.data;
}

function installMonitor(readFrameId) {
  const video = document.querySelector('#video');
  const monitor = { latest: null, valve: null, active: null, completed: null };
  window.videoMonitor = monitor;
  const description = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function(offer) {
    monitor.peer = this;
    return description.call(this, offer);
  };

  const downsized = Object.assign(document.createElement('canvas'), { width: 240, height: 135 });
  const sceneContext = downsized.getContext('2d', { willReadFrequently: true });
  const strip = document.createElement('canvas');
  const stripContext = strip.getContext('2d', { willReadFrequently: true });
  let lastWitness = -1000;

  function sampleValve() {
    sceneContext.drawImage(video, 0, 0, downsized.width, downsized.height);
    const { data } = sceneContext.getImageData(0, 0, downsized.width, downsized.height);
    let xSum = 0, ySum = 0, count = 0;
    for (let y = 32; y < 104; y++) {
      for (let x = 55; x < 185; x++) {
        const i = (y * downsized.width + x) * 4;
        const g = data[i + 1];
        if (g > 100 && g > data[i] + 36 && g > data[i + 2] + 24) {
          xSum += x;
          ySum += y;
          count++;
        }
      }
    }
    if (count < 8) return null;
    return { x: xSum * video.videoWidth / count / downsized.width, y: ySum * video.videoHeight / count / downsized.height, count };
  }

  function sampleMarker() {
    if (strip.width !== video.videoWidth) strip.width = video.videoWidth;
    if (strip.height !== video.videoHeight) strip.height = video.videoHeight;
    const band = Math.ceil(video.videoHeight * 40 / 540);
    stripContext.drawImage(video, 0, 0, strip.width, band, 0, 0, strip.width, band);
    return readFrameId(stripContext);
  }

  monitor.stats = async () => {
    const stats = await monitor.peer.getStats();
    const entries = [...stats.values()];
    const inbound = entries.find(item => item.type === 'inbound-rtp' && item.kind === 'video');
    const { totalVideoFrames, droppedVideoFrames } = video.getVideoPlaybackQuality();
    const transport = entries.find(item => item.type === 'transport' && item.selectedCandidatePairId);
    const pair = stats.get(transport?.selectedCandidatePairId);
    const route = [stats.get(pair?.localCandidateId), stats.get(pair?.remoteCandidateId)]
      .map(item => ({ type: item?.candidateType, protocol: item?.protocol }));
    return { at: performance.now(), totalVideoFrames, droppedVideoFrames, route,
      codec: stats.get(inbound?.codecId)?.mimeType, inbound: {
        framesDecoded: inbound?.framesDecoded, framesReceived: inbound?.framesReceived, framesDropped: inbound?.framesDropped,
        frameWidth: inbound?.frameWidth, frameHeight: inbound?.frameHeight, freezeCount: inbound?.freezeCount,
        packetsLost: inbound?.packetsLost, jitterBufferEmittedCount: inbound?.jitterBufferEmittedCount,
        jitterBufferDelay: inbound?.jitterBufferDelay, bytesReceived: inbound?.bytesReceived,
      } };
  };

  monitor.start = (duration) => {
    const start = performance.now();
    const active = { start, end: start + duration, frames: [], witnesses: [], previous: monitor.latest };
    monitor.active = active;
    setTimeout(() => {
      monitor.active = null;
      monitor.completed = active;
    }, duration);
    return start;
  };

  function onFrame(now, meta) {
    const current = { at: meta.presentationTime, display: meta.expectedDisplayTime, count: meta.presentedFrames,
      rtpTimestamp: meta.rtpTimestamp, width: meta.width, height: meta.height };
    const measure = monitor.active;
    if (measure && current.at >= measure.start && current.at < measure.end) measure.frames.push(current);
    monitor.latest = current;
    if (now - lastWitness >= 250) {
      lastWitness = now;
      monitor.valve = sampleValve();
      if (measure && now >= measure.start && now < measure.end) {
        measure.witnesses.push({ at: current.at, frameId: sampleMarker(), valve: monitor.valve,
          visible: document.visibilityState === 'visible', focused: document.hasFocus() });
      }
    }
    video.requestVideoFrameCallback(onFrame);
  }
  video.requestVideoFrameCallback(onFrame);
}

function percentile(values, rank = 0.95) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * rank) - 1];
}

function intervals(stamps, start, end) {
  const boundaries = [start, ...stamps.filter(t => t >= start && t < end), end];
  return boundaries.slice(1).map((time, i) => time - boundaries[i]);
}

function summarize({ start, end, frames, previous, witnesses }) {
  assert(frames.length > 0, 'Chrome did not present a frame in the measured window.');
  const gaps = intervals(frames.map(frame => frame.at), start, end);
  const fresh = witnesses.filter((witness, index) => witness.frameId !== null && witness.frameId !== witnesses[index - 1]?.frameId);
  const freshGaps = intervals(fresh.map(witness => witness.at), start, end);
  const intervalsByPeriod = Array.from({ length: 12 }, (_, i) => {
    const from = start + i * 10_000;
    const until = from + 10_000;
    const startFrame = frames.findLast(frame => frame.at < from) ?? previous;
    const endFrame = frames.findLast(frame => frame.at < until) ?? startFrame;
    const center = witnesses.filter(witness => witness.at >= from && witness.at < until && witness.valve).map(witness => witness.valve.x);
    return { period: i + 1, fps: (endFrame.count - startFrame.count) / 10,
      valveRangePx: center.length ? Math.max(...center) - Math.min(...center) : 0 };
  });
  const count = frames.at(-1).count - previous.count;
  return { elapsedMs: end - start, presentedFrames: count, effectiveFps: count * 1000 / (end - start),
    frameCallbacks: frames.length, skippedCallbacks: Math.max(0, count - frames.length), dimensions: [...new Set(frames.map(f => `${f.width}x${f.height}`))],
    p95GapMs: percentile(gaps), maxGapMs: Math.max(...gaps), freezes: gaps.filter(gap => gap >= 1000).length,
    checkedMarkers: witnesses.length, decodedMarkers: witnesses.filter(witness => witness.frameId !== null).length,
    freshMarkers: fresh.length, maxFreshMarkerGapMs: Math.max(...freshGaps),
    inactiveWitnesses: witnesses.filter(witness => !witness.visible || !witness.focused).length,
    motionWindows: intervalsByPeriod.filter(p => p.valveRangePx >= 5).length, periods: intervalsByPeriod };
}

await mkdir(destination, { recursive: true });
try {
  browser = await openTestBrowser({ visible: true });
  const { call, evaluate } = browser;
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 15_000, 'test page');
  await call('Page.bringToFront');
  await evaluate(`(async () => {
    (${installMonitor.toString()})((await import('/client.js')).readFrameId);
    document.querySelector('#start').click();
  })()`);
  await until(() => evaluate("window.videoMonitor.latest?.count >= 50 && window.videoMonitor.valve && document.hasFocus()"), 55_000, 'visible Chrome, video and valve');
  evidence.initialValve = await evaluate('window.videoMonitor.valve');
  evidence.before = await evaluate('window.videoMonitor.stats()');
  console.log('Chrome listo. Iniciando la trayectoria de movimiento en PICO.');
  move = camera('move', '--intent-json', JSON.stringify(motion)).then(result => ({ result }), error => ({ error }));

  await until(async () => {
    const valve = await evaluate('window.videoMonitor.valve');
    return valve && Math.abs(valve.x - evidence.initialValve.x) >= 3;
  }, 35_000, 'visible motion reaches Chrome');
  await evaluate(`window.videoMonitor.start(${durationMs})`);
  let lastLogged = 0;
  evidence.measurement = await until(async () => {
    const status = await evaluate(`(() => {
      const m = window.videoMonitor;
      return { completed: m.completed, elapsed: m.active && performance.now() - m.active.start };
    })()`);
    const seconds = Math.floor((status.elapsed ?? 0) / 1000);
    if (seconds >= lastLogged + 15) {
      lastLogged = seconds;
      console.log(`${seconds}/120 segundos de video medidos.`);
    }
    return status.completed;
  }, durationMs + 20_000, '120-second video observation');
  evidence.after = await evaluate('window.videoMonitor.stats()');
  evidence.summary = summarize(evidence.measurement);
  const summary = evidence.summary;
  evidence.passed = summary.effectiveFps >= minimumFps && summary.periods.every(period => period.fps >= minimumFps) &&
    summary.dimensions.every(dimension => dimension === '960x540') && summary.freezes === 0 &&
    summary.maxFreshMarkerGapMs < 1000 && summary.motionWindows === 12 && summary.inactiveWitnesses === 0;
  await browser.screenshot(join(destination, 'video-after-120s.png'));
  if (!evidence.passed) process.exitCode = 1;
} catch (error) {
  evidence.passed = false;
  evidence.error = error.message;
  process.exitCode = 1;
  try { await browser?.screenshot(join(destination, 'video-unconfirmed.png')); } catch { /* Preserve the test failure. */ }
} finally {
  if (move) {
    const outcome = await move;
    if (outcome.result) evidence.motionResult = outcome.result;
    else evidence.motionError = outcome.error.message;
    try { evidence.reset = await camera('reset'); }
    catch (error) { evidence.resetError = error.message; }
    if (evidence.motionError || evidence.resetError) {
      evidence.passed = false;
      process.exitCode = 1;
    }
  }
  browser?.close();
  await writeFile(join(destination, 'video-stability.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ passed: evidence.passed, error: evidence.error, motionError: evidence.motionError,
    summary: evidence.summary, output: destination }, null, 2));
}
