import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
  output: { type: 'string', default: 'unity/Builds/WebRtcSpike/RoomAcceptance' },
  reconnect: { type: 'boolean' },
  'deny-mic': { type: 'boolean' },
  'pre-authorized': { type: 'boolean' },
  'share-point': { type: 'string' },
  'end-point': { type: 'string' },
  'end-in-headset': { type: 'boolean' },
} });
const [invitation, serial = 'emulator-5554'] = positionals;
assert(invitation && /^[A-Za-z0-9]{6}$/.test(invitation) && positionals.length <= 2,
  'Usage: node verify-room.mjs <code shown in PICO> [emulator-5554] [--reconnect] [--deny-mic] [--end-in-headset]');
assert(process.env.ADB_PATH, 'Set ADB_PATH to the ADB executable supplied by PICO.');

const destination = resolve(options.output);
const run = promisify(execFile);
const adb = process.env.ADB_PATH;
const key = (name) => run(adb, ['-s', serial, 'shell', 'input', 'keyevent', name], { timeout: 10_000, windowsHide: true });
async function headsetControl(point, fallbackKey) {
  if (!point) return key(fallbackKey);
  const coordinates = point.split(',').map(Number);
  assert(coordinates.length === 2 && coordinates.every(value => value > 0 && value < 1), 'Use normalized coordinates x,y from a fresh PICO screenshot.');
  const picoEntry = process.env.LINKVR_PICO_ENTRY;
  assert(picoEntry, 'Set LINKVR_PICO_ENTRY to the PICO CLI JavaScript entry point for controller input.');
  const target = await run(process.execPath, [picoEntry, 'emulator', 'status', '--adb-device', serial, '--format', 'json'],
    { timeout: 12_000, windowsHide: true });
  assert.equal(JSON.parse(target.stdout).data.adbOnline, true, 'PICO Emulator went offline before controller input.');
  const [x, y] = coordinates.map(String);
  const tap = await run(process.execPath, [picoEntry, 'emulator', 'input', 'tap', '--source', 'controller', '--hand', 'right',
    '--x', x, '--y', y, '--hold-ms', '180', '--format', 'json'], { timeout: 25_000, windowsHide: true });
  assert.equal(JSON.parse(tap.stdout).tool_status, 'SUCCESS', 'PICO did not dispatch the controller tap.');
}
const evidence = { started: new Date().toISOString(), serial, passed: false };
let browser;
await mkdir(destination, { recursive: true });
try {
  if (options['pre-authorized']) await headsetControl(options['share-point'], 'KEYCODE_S');
  browser = await openTestBrowser({ visible: true, url: `http://127.0.0.1:8787/room?code=${invitation.toUpperCase()}` });
  const { evaluate, call } = browser;
  await call('Page.bringToFront');
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#join-room'))"), 10_000, 'room page');
  const currentCode = await evaluate("document.querySelector('#room-code').value");
  assert.equal(currentCode, invitation.toUpperCase(), 'The invitation did not fill the join form.');

  await evaluate(`(() => {
    const nativeOffer = RTCPeerConnection.prototype.createOffer;
    const nativeFetch = window.fetch.bind(window);
    window.roomWitness = { peers: [], attachedVideoFrames: 0, signal: [] };
    RTCPeerConnection.prototype.createOffer = function (...options) {
      if (!window.roomWitness.peers.includes(this)) window.roomWitness.peers.push(this);
      return nativeOffer.apply(this, options);
    };
    window.fetch = async (resource, options) => {
      const action = options?.body ? JSON.parse(options.body).action || 'join' : 'poll';
      try {
        const response = await nativeFetch(resource, options);
        const state = await response.clone().json();
        window.roomWitness.signal.push({ action, status: response.status, phase: state.phase || state.state?.phase,
          generation: state.generation ?? state.state?.generation, offer: Boolean(state.offer), answer: Boolean(state.answer), error: state.error });
        return response;
      } catch (error) {
        window.roomWitness.signal.push({ action, error: error.name });
        throw error;
      }
    };
    const video = document.querySelector('#video');
    const observe = () => { window.roomWitness.attachedVideoFrames++; video.requestVideoFrameCallback(observe); };
    video.requestVideoFrameCallback(observe);
    const overlay = document.querySelector('#anchor-overlay');
    new MutationObserver(() => {
      if (overlay.dataset.ready === 'true') window.roomWitness.firstReadyAt ??= performance.now();
    }).observe(overlay, { attributes: true, attributeFilter: ['data-ready'] });
  })()`);

  const roomStatus = () => evaluate(`(() => {
    const status = document.querySelector('#status');
    const video = document.querySelector('#video');
    return { text: status.textContent, phase: status.dataset.phase, frames: video.getVideoPlaybackQuality().totalVideoFrames,
      decodedFrames: window.roomWitness.attachedVideoFrames, width: video.videoWidth, height: video.videoHeight,
      hasStream: Boolean(video.srcObject), drawReady: document.querySelector('#anchor-overlay').dataset.ready === 'true',
      peers: window.roomWitness.peers.length, strokeCount: Number(document.querySelector('#stroke-count').textContent) };
  })()`);

  const joinStart = performance.now();
  await evaluate("window.roomWitness.joinAt = performance.now(); document.querySelector('#join-room').click()", true);
  evidence.waiting = await until(async () => {
    const state = await roomStatus();
    return (options['pre-authorized'] || state.phase === 'waiting') &&
      (await evaluate("!document.querySelector('#leave-room').disabled && !document.querySelector('#leave-room').hidden")) && state;
  }, 8000, 'expert joined and is waiting for PICO authorization');
  if (!options['pre-authorized']) {
    await delay(900);
    const denied = await roomStatus();
    assert(!denied.hasStream && denied.peers === 0 && denied.decodedFrames === 0 && !denied.drawReady,
      'A media connection started before PICO authorized the room.');
    evidence.mediaDormantBeforeSharing = true;
  }

  evidence.seat = await evaluate(`(async () => {
    const reply = await fetch('/api/rooms/join', { method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({code: document.querySelector('#room-code').value || ${JSON.stringify(invitation)}}) });
    return { status: reply.status, error: (await reply.json()).error };
  })()`);
  assert.equal(evidence.seat.status, 409);
  assert.equal(evidence.seat.error, 'room_occupied');

  const shareStart = performance.now();
  if (!options['pre-authorized']) await headsetControl(options['share-point'], 'KEYCODE_S');
  evidence.connected = await until(async () => {
    try {
      const state = await roomStatus();
      return state.drawReady && state.frames >= 5 && state.width >= 480 && state;
    } catch (error) {
      if (/DevTools timeout/.test(error.message)) return false;
      throw error;
    }
  }, 50_000, 'first PICO video and drawing channel');
  if (options['pre-authorized']) {
    evidence.afterJoinMs = performance.now() - joinStart;
    evidence.firstReadyFromJoinMs = await evaluate('window.roomWitness.firstReadyAt - window.roomWitness.joinAt');
  } else evidence.afterShareMs = performance.now() - shareStart;

  if (options['deny-mic']) {
    await call('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'denied', origin: 'http://127.0.0.1:8787' });
    await evaluate("document.querySelector('#mic').click()", true);
    const message = await until(() => evaluate("document.querySelector('#mic-status').textContent.match(/deneg|permiso|denied/i)?.input"),
      6500, 'microphone permission denial in Chrome');
    const state = await roomStatus();
    assert(state.hasStream && state.drawReady, 'Microphone permission denial interrupted video or drawing.');
    evidence.microphoneDenied = { message, drawingRemainedReady: true };
  }

  await evaluate("document.querySelector('#mode-screen').click(); document.querySelector('#anchor-overlay').scrollIntoView({block:'center'})");
  const bounds = await evaluate("document.querySelector('#anchor-overlay').getBoundingClientRect().toJSON()");
  const points = [[0.42, 0.43], [0.48, 0.44], [0.54, 0.54], [0.58, 0.55]];
  const pointer = (type, [u, v], pressed) => call('Input.dispatchMouseEvent', {
    type, x: bounds.x + u * bounds.width, y: bounds.y + v * bounds.height, button: 'left', buttons: Number(pressed),
    ...(type === 'mouseMoved' ? {} : { clickCount: 1 }),
  });
  await pointer('mousePressed', points[0], true);
  for (const point of points.slice(1)) { await delay(75); await pointer('mouseMoved', point, true); }
  await pointer('mouseReleased', points.at(-1), false);
  evidence.drawing = await until(async () => {
    const state = await roomStatus();
    return state.strokeCount === 1 && state.frames > evidence.connected.frames && state;
  }, 8000, 'Unity confirmed stroke and video is still live');
  await browser.screenshot(join(destination, 'chrome-connected.png'));

  if (options.reconnect) {
    await call('Network.enable');
    const setOffline = (offline) => call('Network.emulateNetworkConditions', {
      offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
    const oldBegin = await evaluate("document.querySelector('#begin-ack').dataset.telemetry");
    await pointer('mousePressed', points[0], true);
    await pointer('mouseMoved', points[1], true);
    await until(() => evaluate(`(() => {
      const ack = document.querySelector('#begin-ack').dataset.telemetry;
      return Boolean(ack && ack !== ${JSON.stringify(oldBegin)} && JSON.parse(ack).accepted);
    })()`), 5000, 'second stroke has started before the network cut');
    await setOffline(true);
    try { await delay(10_000); }
    finally { await setOffline(false); }
    const restore = performance.now();
    try {
      evidence.reconnected = await until(async () => {
        const state = await roomStatus();
        return state.peers > evidence.connected.peers && state.drawReady && state.hasStream && state.strokeCount === 1 && state;
      }, 30_000, 'room recovers without reentering the code and retains the confirmed stroke');
    } finally {
      await pointer('mouseReleased', points[1], false);
    }
    evidence.recoveryAfterNetworkRestoredMs = performance.now() - restore;
    await delay(500);
    assert.equal((await roomStatus()).strokeCount, 1, 'The interrupted stroke was committed after reconnection.');
    evidence.interruptedStrokeDiscarded = true;
  }

  if (options['end-in-headset']) await headsetControl(options['end-point'], 'KEYCODE_ESCAPE');
  else await evaluate("document.querySelector('#leave-room').click()", true);
  evidence.ended = await until(async () => {
    const state = await roomStatus();
    return state.phase === 'ended' && !state.hasStream && !state.drawReady && state;
  }, 12_000, 'end of room clears Chrome media and drawing');
  evidence.endedFrom = options['end-in-headset'] ? 'headset' : 'expert';
  evidence.passed = true;
} catch (error) {
  evidence.error = error.message;
  if (browser) {
    try {
      evidence.failureStatus = await browser.evaluate("document.querySelector('#status')?.textContent");
      evidence.signaling = await browser.evaluate(`window.roomWitness && ({
        endpoints: window.roomWitness.signal.slice(-32), peers: window.roomWitness.peers.map(peer => ({
          ice: peer.iceConnectionState, gathering: peer.iceGatheringState, signaling: peer.signalingState
        }))
      })`);
      await browser.screenshot(join(destination, 'chrome-failure.png'));
    } catch { /* Preserve the original result. */ }
  }
  process.exitCode = 1;
} finally {
  browser?.close();
  const report = JSON.stringify(evidence, null, 2).replace(new RegExp(invitation, 'gi'), '[código]');
  await writeFile(join(destination, 'room-results.json'), report);
  console.log(report);
}
