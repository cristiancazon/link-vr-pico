import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const run = promisify(execFile);
const [picoCli, device = 'emulator-5554', output = 'unity/Builds/WebRtcSpike/Tools'] = process.argv.slice(2);
assert(picoCli, 'Pass the path to @picoxr/pico-cli/dist/index.js.');
const destination = resolve(output);
const visible = process.env.LINKVR_TEST_VISIBLE === '1';
const motion = { version: 1, steps: [
  { kind: 'move', direction: 'left', distanceMeters: 0.30, durationMs: 1800 },
  { kind: 'in-place', horizontalDegrees: 25, verticalDegrees: 0, durationMs: 2400 },
] };
const evidence = { device, visible, motion, started: new Date().toISOString(), commands: [], strokes: [] };
let browser;
let moved = false;

async function pico(group, action, ...args) {
  const { stdout } = await run(process.execPath, [resolve(picoCli), group, action, '--device', device, '--format', 'json', ...args], {
    timeout: 90_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.tool_status, 'SUCCESS', result.summary);
  return result.data;
}

function features(image) {
  const width = image.videoWidth || image.width;
  const height = image.videoHeight || image.height;
  if (!width || !height) return null;
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, width, height);
  const green = [];
  const orange = [];
  const magenta = [];
  for (let y = Math.floor(height * 0.25); y < height * 0.78; y++) {
    for (let x = Math.floor(width * 0.16); x < width * 0.84; x++) {
      const at = (y * width + x) * 4;
      const [r, g, b] = [data[at], data[at + 1], data[at + 2]];
      if (g > 100 && g > r + 38 && g > b + 27) green.push({ x, y });
      if (r > 100 && r > g + 14 && g > b + 10 && r > b + 42) orange.push({ x, y });
      if (r > 125 && b > 100 && r > g + 52 && b > g + 36) magenta.push({ x, y });
    }
  }
  const bounds = (points) => {
    if (!points.length) return null;
    let left = width, top = height, right = 0, bottom = 0;
    for (const { x, y } of points) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    return { left, right, top, bottom, cx: (left + right) / 2, cy: (top + bottom) / 2, pixels: points.length };
  };
  const valve = bounds(green);
  const anchor = valve && orange.filter(({ x, y }) => {
    const radius = Math.hypot((x - valve.cx) / ((valve.right - valve.left) / 2), (y - valve.cy) / ((valve.bottom - valve.top) / 2));
    return radius > 0.68 && radius < 1.28;
  });
  const screen = bounds(magenta);
  const overlap = valve && magenta.filter(({ x, y }) => x >= valve.left && x <= valve.right && y >= valve.top && y <= valve.bottom);
  return { width, height, valve, anchor: anchor ? bounds(anchor) : null, screen, overlapPixels: overlap?.length ?? 0 };
}

function boundsDrift(first, last) {
  return Math.max(...['left', 'right', 'top', 'bottom'].map(key => Math.abs(last[key] - first[key])));
}

await mkdir(destination, { recursive: true });
try {
  browser = await openTestBrowser({ visible });
  const { evaluate, call } = browser;
  const visual = () => evaluate(`(${features.toString()})(document.querySelector('#video'))`);
  const shot = (name) => browser.screenshot(join(destination, name));
  async function nativeView(name) {
    const path = join(destination, name);
    await pico('capture', 'screenshot', '--out', path, '--timeout', '25s');
    const png = (await readFile(path)).toString('base64');
    return evaluate(`(async () => {
      const pixels = Uint8Array.from(atob('${png}'), char => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([pixels], {type: 'image/png'}));
      try { return (${features.toString()})(bitmap); } finally { bitmap.close(); }
    })()`);
  }
  const textCount = () => evaluate("Number(document.getElementById('stroke-count').textContent)");
  const raw = (id) => evaluate(`document.querySelector('#${id}').dataset.telemetry ?? null`);
  const state = async (id) => JSON.parse(await raw(id));
  const status = () => evaluate("document.querySelector('#anchor-status').textContent");
  const enteredMode = () => evaluate("document.querySelector('input[id^=mode-]:checked').id");
  const locked = () => evaluate("['mode-anchored','mode-screen','undo','clear'].every(id => document.getElementById(id).disabled)");
  const videoFrames = () => evaluate("document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames");
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 15_000, 'test page');
  await call('Page.bringToFront');
  await evaluate(`window.annotationReplies = 0;
    new MutationObserver(() => { window.annotationReplies++; }).observe(document.querySelector('#annotation-command'),
      { attributeFilter: ['data-telemetry'] });
    document.querySelector('#start').click()`);
  await until(() => evaluate("document.querySelector('#anchor-overlay').dataset.ready === 'true'"), 55_000, 'PICO video and draw channel');
  await until(async () => (await videoFrames()) >= 45, 8000, 'stable stream');
  assert.equal(await textCount(), 0);

  async function trace(mode, points, expectedCount) {
    const resultId = mode === 'screen' ? 'screen-result' : 'anchor-result';
    const selected = `mode-${mode}`;
    const other = mode === 'screen' ? 'mode-anchored' : 'mode-screen';
    await evaluate(`document.getElementById('${selected}').click()`);
    assert.equal(await enteredMode(), selected);
    const bounds = await evaluate("document.getElementById('anchor-overlay').getBoundingClientRect().toJSON()");
    const old = await raw(resultId);
    async function pointer(type, point, pressed) {
      await call('Input.dispatchMouseEvent', {
        type, x: bounds.x + point.u * bounds.width, y: bounds.y + point.v * bounds.height,
        button: 'left', buttons: Number(pressed), ...(type === 'mouseMoved' ? {} : { clickCount: 1 }),
      });
    }
    const [first, ...rest] = points;
    await pointer('mousePressed', first, true);
    assert(await locked(), await status());
    await evaluate(`document.getElementById('${other}').click()`);
    assert.equal(await enteredMode(), selected, 'The mode changed during a gesture.');
    assert.equal(await evaluate("document.getElementById('anchor-frame').hidden"), mode === 'screen');
    const during = mode === 'screen' ? await videoFrames() : 0;
    for (const point of rest) await pointer('mouseMoved', point, true);
    if (mode === 'screen') {
      await until(async () => (await videoFrames()) >= during + 4, 4500, 'video advances during screen gesture');
    }
    await pointer('mouseReleased', rest.at(-1), false);
    const rawResult = await until(async () => {
      const value = await raw(resultId);
      return value !== old && value;
    }, 8000, `Unity ${mode} confirmation`);
    const result = JSON.parse(rawResult);
    assert(result.accepted, JSON.stringify(result));
    assert.equal(result.strokeCount, expectedCount);
    assert.equal(await textCount(), expectedCount);
    assert(await evaluate("document.getElementById('anchor-frame').hidden"));
    evidence.strokes.push({ mode, strokeId: result.strokeId, strokeCount: result.strokeCount });
    return result;
  }

  async function command(action, expectedCount) {
    const version = await evaluate('window.annotationReplies');
    await evaluate(`document.getElementById('${action}').click()`);
    await until(async () => (await evaluate('window.annotationReplies')) > version, 8000, `confirmed ${action}`);
    const message = await state('annotation-command');
    evidence.commands.push(message);
    assert(message.accepted && message.action === action);
    assert.equal(message.strokeCount, expectedCount);
    assert.equal(await textCount(), expectedCount);
  }

  const orange = (picture) => (picture?.anchor?.pixels ?? 0) >= 20;
  const pink = (picture) => (picture?.screen?.pixels ?? 0) >= 45;
  async function imageWith(hasAnchor, hasScreen) {
    let previousFrame = -1;
    let matchingFrames = 0;
    return until(async () => {
      const frame = await videoFrames();
      if (frame === previousFrame) return false;
      previousFrame = frame;
      const picture = await visual();
      evidence.lastPicture = { frame, expected: { hasAnchor, hasScreen }, picture };
      const visible = picture?.valve?.pixels >= 20 && orange(picture) === hasAnchor && pink(picture) === hasScreen;
      matchingFrames = visible ? matchingFrames + 1 : 0;
      return matchingFrames >= 3 && picture;
    }, 8000, `video shows anchor=${hasAnchor} screen=${hasScreen}`);
  }

  const empty = await until(async () => {
    const picture = await visual();
    evidence.lastPicture = { expected: 'visible valve before drawing', picture };
    return picture?.valve?.pixels >= 25 && picture;
  }, 8000, 'visible valve before drawing');
  assert(!pink(empty), 'A screen stroke was visible before the first gesture.');
  evidence.empty = empty;
  const { width, height, valve } = empty;
  const anchorPoints = Array.from({ length: 25 }, (_, i) => {
    const angle = i * Math.PI / 12;
    return { u: (valve.cx + 0.47 * (valve.right - valve.left) * Math.cos(angle)) / width,
      v: (valve.cy + 0.47 * (valve.bottom - valve.top) * Math.sin(angle)) / height };
  });
  const screenPoints = [{ u: 0.42, v: 0.43 }, { u: 0.50, v: 0.43 }, { u: 0.50, v: 0.55 }, { u: 0.58, v: 0.55 }];
  const anchor = await trace('anchored', anchorPoints, 1);
  assert(anchor.maxErrorCm <= 3 && Math.abs(anchor.distanceM - 1.5) <= 0.025);
  await imageWith(true, false);
  const screen = await trace('screen', screenPoints, 2);
  assert(screen.localPoints.every(({ z }) => Math.abs(z - 2) < 0.001));
  assert.equal(screen.strokeId, anchor.strokeId + 1);
  evidence.before = await imageWith(true, true);
  assert(evidence.before.overlapPixels >= 10, 'Screen trace did not render over the nearer valve.');
  evidence.nativeBefore = await nativeView('tools-emulator-before.png');
  assert(pink(evidence.nativeBefore) && evidence.nativeBefore.overlapPixels >= 20, 'Screen trace is absent or occluded in PICO view.');
  await shot('tools-before.png');
  console.log('Anclado y Pantalla confirmados. Verificando el movimiento del visor.');

  moved = true;
  evidence.move = await pico('camera', 'move', '--intent-json', JSON.stringify(motion));
  evidence.screenAfter = await until(async () => {
    const frame = await state('screen-state');
    return frame?.rotationOffsetDeg > 24.5 && frame?.positionOffsetM > 0.295 && frame;
  }, 9000, 'screen telemetry follows the moved head');
  assert(evidence.screenAfter.rotationOffsetDeg < 25.5 && evidence.screenAfter.positionOffsetM < 0.305);
  evidence.anchorAfter = await until(async () => {
    const frame = await state('anchor-state');
    return frame?.rotationOffsetDeg > 24.5 && frame?.positionOffsetM > 0.295 && frame;
  }, 9000, 'anchor telemetry follows the same pose');
  assert(evidence.anchorAfter.maxErrorCm <= 3 && evidence.anchorAfter.worldDriftCm < 0.01);
  assert(evidence.screenAfter.maxScreenDriftUv < 0.001);
  assert.deepEqual(evidence.screenAfter.localPoints, screen.localPoints);
  assert.notDeepEqual(evidence.screenAfter.worldPoints, screen.worldPoints);
  evidence.after = await until(async () => {
    const picture = await visual();
    return orange(picture) && pink(picture) && Math.abs(picture.valve.cx - evidence.before.valve.cx) > 30 && picture;
  }, 9000, 'moving valve and both traces visible');
  evidence.screenDriftPx = boundsDrift(evidence.before.screen, evidence.after.screen);
  assert(evidence.screenDriftPx <= 5, 'Screen stroke moved within the WebRTC raster.');
  evidence.nativeAfter = await nativeView('tools-emulator-after.png');
  assert(pink(evidence.nativeAfter) && evidence.nativeAfter.valve &&
    Math.abs(evidence.nativeAfter.valve.cx - evidence.nativeBefore.valve.cx) > 30, 'PICO view did not show the moved valve and screen mark.');
  evidence.nativeDriftPx = boundsDrift(evidence.nativeBefore.screen, evidence.nativeAfter.screen);
  assert(evidence.nativeDriftPx <= 8, 'Screen stroke moved within the emulator screenshot.');
  await shot('tools-after.png');

  await command('undo', 1);
  await imageWith(true, false);
  assert.equal((await state('anchor-state')).strokeId, anchor.strokeId);
  await command('undo', 0);
  await imageWith(false, false);
  evidence.reset = await pico('camera', 'reset');
  moved = false;
  await until(async () => Math.abs((await visual())?.valve?.cx - empty.valve.cx) <= 3, 7000, 'initial valve view restored');

  const screenAgain = await trace('screen', screenPoints, 1);
  const anchorAgain = await trace('anchored', anchorPoints, 2);
  assert.equal(anchorAgain.strokeId, screenAgain.strokeId + 1);
  await imageWith(true, true);
  await command('undo', 1);
  await imageWith(false, true);
  assert.equal((await state('screen-state')).strokeId, screenAgain.strokeId);
  await trace('anchored', anchorPoints, 2);
  await imageWith(true, true);
  await command('clear', 0);
  evidence.cleared = await imageWith(false, false);
  assert(await evaluate("document.querySelector('#undo').disabled && document.querySelector('#clear').disabled"));
  await shot('tools-cleared.png');
  const fresh = await trace('screen', screenPoints, 1);
  assert(fresh.strokeId > anchorAgain.strokeId);
  await imageWith(false, true);
  await command('clear', 0);
  await imageWith(false, false);
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = error.message;
  process.exitCode = 1;
  if (browser) {
    try {
      evidence.browser = await browser.evaluate(`['status','connection','ice','frames','anchor-status','stroke-count'].map(id =>
        [id, document.getElementById(id)?.textContent])`);
      await browser.screenshot(join(destination, 'tools-unconfirmed.png'));
    } catch (captureError) {
      evidence.captureError = captureError.message;
    }
  }
} finally {
  if (moved) {
    try { evidence.reset = await pico('camera', 'reset'); }
    catch (error) { evidence.resetError = error.message; }
  }
  browser?.close();
  await writeFile(join(destination, 'tools-results.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ passed: evidence.passed, error: evidence.error, output: destination,
    screenDriftPx: evidence.screenDriftPx, nativeDriftPx: evidence.nativeDriftPx,
    positionOffsetM: evidence.screenAfter?.positionOffsetM, rotationOffsetDeg: evidence.screenAfter?.rotationOffsetDeg,
    anchorErrorCm: evidence.anchorAfter?.maxErrorCm }, null, 2));
}
