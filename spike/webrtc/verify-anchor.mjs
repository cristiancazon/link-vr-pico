import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const run = promisify(execFile);
const [picoCli, device = 'emulator-5554', output = 'unity/Builds/WebRtcSpike/Anchor'] = process.argv.slice(2);
assert(picoCli, 'Pass the path to @picoxr/pico-cli/dist/index.js.');
const destination = resolve(output);
const motion = { version: 1, steps: [
  { kind: 'move', direction: 'left', distanceMeters: 0.30, durationMs: 1800 },
  { kind: 'in-place', horizontalDegrees: 25, verticalDegrees: 0, durationMs: 2400 },
] };
await mkdir(destination, { recursive: true });

function analyseVideo() {
  const video = document.querySelector('#video');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const { width, height } = canvas;
  if (!width || !height) return null;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0);
  const { data } = ctx.getImageData(0, 0, width, height);
  const green = [];
  const orange = [];
  for (let y = Math.ceil(height / 12); y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = (x + y * width) * 4;
      const r = data[color];
      const g = data[color + 1];
      const b = data[color + 2];
      if (g > 100 && g > r + 38 && g > b + 28) green.push({ x, y });
      if (r > 100 && r > g + 14 && g > b + 10 && r > b + 42) orange.push({ x, y });
    }
  }
  if (green.length < 35) return null;
  const left = Math.min(...green.map((p) => p.x));
  const right = Math.max(...green.map((p) => p.x));
  const top = Math.min(...green.map((p) => p.y));
  const bottom = Math.max(...green.map((p) => p.y));
  const center = { x: (left + right) / 2, y: (top + bottom) / 2 };
  const rx = (right - left) / 2;
  const ry = (bottom - top) / 2;
  if (rx < 12 || ry < 12) return null;
  const shape = { cx: center.x, cy: center.y, rx, ry };
  const points = Array.from({ length: 36 }, (_, index) => {
    const angle = index * 2 * Math.PI / 36;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let sum = 0;
    let count = 0;
    for (const point of green) {
      const x = (point.x - center.x) / rx;
      const y = (point.y - center.y) / ry;
      const along = x * dx + y * dy;
      if (along > 0.75 && Math.abs(x * dy - y * dx) < 0.055) {
        sum += along;
        count += 1;
      }
    }
    const radius = count ? sum / count : 0.95;
    return { u: (center.x + rx * radius * dx) / width, v: (center.y + ry * radius * dy) / height };
  });
  const stroke = orange.filter(({ x, y }) => {
    const radius = Math.hypot((x - center.x) / rx, (y - center.y) / ry);
    return radius > 0.70 && radius < 1.25;
  });
  const sectors = new Set();
  const distances = stroke.map(({ x, y }) => {
    const angle = Math.atan2(y - center.y, x - center.x);
    sectors.add(Math.floor((angle + Math.PI) / (Math.PI / 4)) % 8);
    let square = Infinity;
    for (const point of green) square = Math.min(square, (point.x - x) ** 2 + (point.y - y) ** 2);
    return Math.sqrt(square);
  }).sort((a, b) => a - b);
  return { width, height, points, shape, greenPixels: green.length,
    strokePixels: stroke.length, sectors: sectors.size, separationP95Px: distances[Math.floor(distances.length * 0.95)] };
}

async function pico(group, command, ...args) {
  const { stdout } = await run(process.execPath, [resolve(picoCli), group, command, '--device', device, '--format', 'json', ...args], {
    timeout: 90_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

let browser;
let moved = false;
let screenshot;
let diagnostics;
const evidence = { device, motion, started: new Date().toISOString() };
try {
  browser = await openTestBrowser();
  const { call, evaluate } = browser;
  screenshot = (name) => browser.screenshot(join(destination, name));
  const visual = () => evaluate(`(${analyseVideo.toString()})()`);
  const json = (id) => evaluate(`JSON.parse(document.getElementById('${id}').dataset.telemetry ?? 'null')`);
  const anchorStatus = () => evaluate("document.getElementById('anchor-status').textContent");
  diagnostics = () => evaluate(`['status', 'connection', 'ice', 'draw', 'frames', 'anchor-status'].map(id =>
    [id, document.getElementById(id)?.textContent])`);
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 15_000, 'test page');
  await evaluate(`window.anchorSamples = [];
    window.anchorEvents = [];
    for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'gotpointercapture', 'lostpointercapture', 'dragstart']) {
      document.addEventListener(type, event => window.anchorEvents.push({
        type, target: event.target.id, button: event.button, buttons: event.buttons,
      }), { capture: true });
    }
    new MutationObserver(() => {
      const value = document.getElementById('anchor-state').dataset.telemetry;
      if (value) window.anchorSamples.push(JSON.parse(value));
    }).observe(document.getElementById('anchor-state'), { attributeFilter: ['data-telemetry'] });
    document.getElementById('start').click()`);
  await until(() => evaluate("document.getElementById('anchor-overlay').dataset.ready === 'true'"), 55_000, 'PICO video and draw channel');
  evidence.target = await until(visual, 15_000, 'visible green calibration ring');
  await screenshot('anchor-target.png');
  const bounds = await evaluate("document.getElementById('anchor-overlay').getBoundingClientRect().toJSON()");
  async function pointer(type, { u, v }, pressed) {
    const message = {
      type, x: bounds.left + u * bounds.width, y: bounds.top + v * bounds.height,
      button: 'left', buttons: Number(pressed),
    };
    if (type !== 'mouseMoved') message.clickCount = 1;
    await call('Input.dispatchMouseEvent', message);
  }
  const [start, ...rest] = evidence.target.points;
  await pointer('mousePressed', start, true);
  for (const point of [...rest, start]) await pointer('mouseMoved', point, true);
  await screenshot('anchor-drawing.png');
  await pointer('mouseReleased', start, false);
  evidence.pointerEvents = await evaluate('window.anchorEvents');
  evidence.status = await anchorStatus();
  evidence.result = await until(() => json('anchor-result'), 8000, `anchor acknowledgement (${evidence.status})`);
  assert(evidence.result.accepted, JSON.stringify(evidence.result));
  const beforeVisibility = await until(async () => {
    const frame = await visual();
    return frame?.sectors >= 7 && frame;
  }, 12_000, 'visible anchored stroke before movement');
  evidence.before = await until(() => json('anchor-state'), 7000, 'initial pose and error');
  evidence.beforeVisibility = beforeVisibility;
  await screenshot('anchor-before.png');
  console.log(`Trazo recibido en el cuadro ${evidence.result.frameId}. Moviendo la cabeza del emulador.`);

  moved = true;
  evidence.cameraMove = await pico('camera', 'move', '--intent-json', JSON.stringify(motion));
  assert(evidence.cameraMove.tool_status === 'SUCCESS', evidence.cameraMove.summary);
  evidence.after = await until(async () => {
    const state = await json('anchor-state');
    return state?.positionOffsetM >= 0.295 && state.rotationOffsetDeg >= 24.5 && state;
  }, 12_000, 'PICO pose moved');
  await delay(700);
  evidence.afterVisibility = await until(async () => {
    const frame = await visual();
    return frame?.sectors >= 7 && frame;
  }, 12_000, 'visible anchored stroke after movement');
  await screenshot('anchor-after.png');
  assert(Math.abs(evidence.result.distanceM - 1.5) <= 0.025, 'The valve was not at the calibrated distance.');
  assert(evidence.after.positionOffsetM <= 0.305 && evidence.after.rotationOffsetDeg <= 25.5, 'The final pose exceeded the planned movement.');
  assert(evidence.after.valveVisible, 'The reference valve left the view.');
  const shift = Math.hypot(evidence.afterVisibility.shape.cx - beforeVisibility.shape.cx,
    evidence.afterVisibility.shape.cy - beforeVisibility.shape.cy);
  assert(shift > 30, 'The rendered valve did not move with the viewpoint.');
  evidence.imageShiftPx = shift;
  evidence.samples = await evaluate('window.anchorSamples');
  assert(evidence.samples.length >= 3, 'Missing pose samples.');
  assert(evidence.samples.some(({ rotationOffsetDeg, positionOffsetM }) =>
    (positionOffsetM > 0.02 && positionOffsetM < 0.28) || (rotationOffsetDeg > 2 && rotationOffsetDeg < 23)),
  'Missing intermediate pose samples.');
  for (const reading of [evidence.result, evidence.before, ...evidence.samples, evidence.after]) {
    assert(Number.isFinite(reading.maxErrorCm) && reading.maxErrorCm <= 3, `Anchor error ${reading.maxErrorCm} cm.`);
  }
  evidence.maxErrorCm = Math.max(evidence.result.maxErrorCm, evidence.after.maxErrorCm,
    ...evidence.samples.map(({ maxErrorCm }) => maxErrorCm));
  const drifts = evidence.samples.map(({ worldDriftCm }) => worldDriftCm);
  assert(drifts.every(Number.isFinite), 'Missing drift samples.');
  evidence.maxWorldDriftCm = Math.max(...drifts);
  assert(evidence.maxWorldDriftCm <= 3, `Anchor drift ${evidence.maxWorldDriftCm} cm.`);
  try {
    const path = join(destination, 'anchor-emulator-after.png');
    const capture = await pico('capture', 'screenshot', '--out', path, '--timeout', '25s');
    assert(capture.tool_status === 'SUCCESS', capture.summary);
    const png = await readFile(path);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Invalid emulator PNG');
    evidence.emulatorScreenshot = { path, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  } catch (error) {
    evidence.emulatorScreenshotError = error.message;
  }
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = error.message;
  try {
    if (diagnostics) evidence.browser = Object.fromEntries(await diagnostics());
    if (screenshot) await screenshot('anchor-unconfirmed.png');
  } catch (diagnosticError) {
    evidence.diagnosticError = diagnosticError.message;
  }
  process.exitCode = 1;
} finally {
  if (moved) {
    try { evidence.cameraReset = await pico('camera', 'reset'); }
    catch (error) { evidence.cameraResetError = error.message; }
  }
  await writeFile(join(destination, 'anchor-results.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: evidence.passed, error: evidence.error, distanceM: evidence.result?.distanceM,
    maxErrorCm: evidence.maxErrorCm, maxWorldDriftCm: evidence.maxWorldDriftCm, samples: evidence.samples?.length,
    offsetM: evidence.after?.positionOffsetM, rotationDeg: evidence.after?.rotationOffsetDeg, output: destination }, null, 2));
  browser?.close();
}
