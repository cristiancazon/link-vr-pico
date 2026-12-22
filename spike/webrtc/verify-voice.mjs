import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const run = promisify(execFile);
const testOrigin = 'http://127.0.0.1:8787';
const audioThresholdMs = 400;
const { values: flags, positionals } = parseArgs({
  options: {
    mic: { type: 'string', default: 'Realtek' },
    speaker: { type: 'string' },
    pilot: { type: 'string' },
    warmup: { type: 'string', default: '0' },
    duration: { type: 'string', default: '105' },
    frequency: { type: 'string', default: '1120' },
    'stimulus-ms': { type: 'string', default: '180' },
    'max-lag-ms': { type: 'string', default: '1000' },
    'min-rms': { type: 'string', default: '0.002' },
    amplitude: { type: 'string', default: '0.20' },
    output: { type: 'string', default: 'unity/Builds/WebRtcSpike/Voice' },
    device: { type: 'string', default: 'emulator-5554' },
    path: { type: 'string' },
    'grant-mic': { type: 'boolean' },
    'no-audio-processing': { type: 'boolean' },
  },
  allowPositionals: true,
});
const [audioHostDll, picoPid] = positionals;
assert(positionals.length === 2 && /^\d+$/.test(picoPid) && Number(picoPid) > 0 && flags.speaker?.trim(),
  'Usage: node verify-voice.mjs <AudioHost.dll> <QEMU PID> --mic <label> --speaker <label> [--pilot N] [--grant-mic]');
const count = Number(flags.pilot ?? 30);
const warmupCount = Number(flags.warmup);
const frequency = Number(flags.frequency);
const stimulusMs = Number(flags['stimulus-ms']);
const duration = Number(flags.duration);
const maxLag = Number(flags['max-lag-ms']);
const minRms = Number(flags['min-rms']);
const level = Number(flags.amplitude);
assert(Number.isInteger(count) && count >= 1 && count <= 30, 'Pilot count must be between 1 and 30.');
assert(Number.isInteger(warmupCount) && warmupCount >= 0 && warmupCount <= 10, 'Warm-up count must be between 0 and 10.');
assert(Number.isInteger(frequency) && frequency >= 300 && frequency <= 3400, 'Use a speech-band stimulus frequency in Hz.');
assert(Number.isInteger(stimulusMs) && stimulusMs >= 120 && stimulusMs <= 300, 'Stimulus duration must be 120–300 ms.');
assert(!flags.path || ['unity-dsp', 'android-audiotrack'].includes(flags.path), 'Unknown APK audio output path.');
assert(duration >= 10 && duration <= 600 && maxLag >= 400 && maxLag <= 2000 && minRms > 0 && minRms < 1 && level > 0 && level <= 0.8,
  'Invalid duration, lag, detector threshold or stimulus level.');
assert(!flags['no-audio-processing'] || flags.pilot, '--no-audio-processing is only for an explicitly labelled pilot.');

// A separate idle clock process exposes the same QPC timebase as WASAPI packet timestamps.
const clockScript = String.raw`
while ($null -ne ($line = [Console]::ReadLine())) {
  $request = $line | ConvertFrom-Json
  $qpc100ns = [long]([Diagnostics.Stopwatch]::GetTimestamp() * (10000000.0 / [Diagnostics.Stopwatch]::Frequency))
  [Console]::WriteLine((@{type='clock'; id=$request.id; qpc100ns=$qpc100ns} | ConvertTo-Json -Compress))
}`;

function stimulusWav(hz, amplitude, durationMs) {
  const rate = 48000;
  const frames = rate * durationMs / 1000;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let sample = 0; sample < frames; sample++) {
    const envelope = Math.min(1, Math.min(sample, frames - sample - 1) / 192);
    const value = Math.trunc(amplitude * 32767 * envelope * Math.sin(2 * Math.PI * hz * sample / rate));
    wav.writeInt16LE(value, 44 + sample * 2);
  }
  return wav;
}

function jsonProcess(executable, args, options = {}) {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...options });
  const events = [];
  const pending = new Set();
  let stderr = '';
  let processError;
  let exit;
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim()) return;
    try { events.push(JSON.parse(line)); }
    catch { processError ??= new Error(`Invalid JSONL from ${executable}: ${line.slice(0, 160)}`); }
    for (const update of pending) update();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
  child.on('error', error => { processError = error; for (const update of pending) update(); });
  child.stdin.on('error', error => { processError ??= error; for (const update of pending) update(); });
  child.on('close', (code, signal) => { exit = { code, signal }; for (const update of pending) update(); });
  function check() {
    if (processError) throw processError;
    const reported = events.find(event => event.type === 'error');
    if (reported) throw new Error(reported.error);
    if (exit && exit.code !== 0) throw new Error(`${executable} exited ${exit.code ?? exit.signal}. ${stderr.trim()}`);
  }
  function wait(predicate, timeout, label) {
    return new Promise((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => finish(rejectEvent, new Error(`Timeout: ${label}`)), timeout);
      function finish(complete, value) {
        clearTimeout(timer);
        pending.delete(update);
        complete(value);
      }
      function update() {
        try {
          check();
          const event = events.find(predicate);
          if (event) finish(resolveEvent, event);
          else if (exit) finish(rejectEvent, new Error(`${executable} closed before ${label}.`));
        } catch (error) {
          finish(rejectEvent, error);
        }
      }
      pending.add(update);
      update();
    });
  }
  return {
    events, wait,
    get stderr() { return stderr; },
    write(message) { check(); child.stdin.write(JSON.stringify(message) + '\n'); },
    finishCapture() { if (!exit && !child.stdin.writableEnded) child.stdin.end('\n'); },
    close() { if (!child.stdin.writableEnded) child.stdin.end(); if (!exit) child.kill(); },
  };
}

function installVoiceProbe(selector, rawAudio) {
  const data = window.voiceProbe = { incoming: [], outgoing: [], frames: [], pointers: [], videoPauses: [], visibilityChanges: [] };
  const video = document.querySelector('#video');
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    document.addEventListener(type, event => {
      if (event.target.id === 'anchor-overlay') data.pointers.push({ type, at: event.timeStamp, trusted: event.isTrusted });
    }, { capture: true });
  }
  for (const name of ['pause', 'waiting', 'stalled', 'ended']) {
    video.addEventListener(name, () => data.videoPauses.push({ name, at: performance.now() }));
  }
  document.addEventListener('visibilitychange', () => {
    data.visibilityChanges.push({ state: document.visibilityState, at: performance.now() });
  });
  function frame(now, metadata) {
    data.frames.push({ at: metadata.expectedDisplayTime, count: metadata.presentedFrames,
      width: metadata.width, height: metadata.height, visible: document.visibilityState === 'visible' });
    video.requestVideoFrameCallback(frame);
  }
  video.requestVideoFrameCallback(frame);

  const originalDescription = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function(description) {
    data.peer = this;
    return originalDescription.call(this, description);
  };
  const create = RTCPeerConnection.prototype.createDataChannel;
  RTCPeerConnection.prototype.createDataChannel = function(label, ...options) {
    const channel = create.call(this, label, ...options);
    if (label !== 'draw') return channel;
    data.draw = channel;
    const send = channel.send;
    channel.send = function(payload) {
      if (typeof payload === 'string' && payload.startsWith('{')) {
        const { type, strokeId, batch } = JSON.parse(payload);
        data.outgoing.push({ type, strokeId, batch, at: performance.now() });
      }
      return send.call(this, payload);
    };
    channel.addEventListener('message', ({ data: payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return;
      const message = JSON.parse(payload);
      if (['clock-probe', 'audio-pulse', 'audio-activity', 'drawing-render', 'beginAck', 'screen-result', 'annotation-command'].includes(message.type)) {
        data.incoming.push({ ...message, chromeAtMs: performance.now() });
      }
    });
    return channel;
  };

  const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    let audio = constraints.audio;
    if (!audio) return capture(constraints);
    if (rawAudio) audio = { ...audio, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const microphones = (devices) => devices.filter(item => item.kind === 'audioinput' && !['default', 'communications'].includes(item.deviceId));
    let devices = microphones(await navigator.mediaDevices.enumerateDevices());
    if (!devices.some(device => device.label)) {
      const authorize = await capture({ ...constraints, audio });
      try { devices = microphones(await navigator.mediaDevices.enumerateDevices()); }
      finally { authorize.getTracks().forEach(track => track.stop()); }
    }
    const matching = devices.filter(item => item.label.toLowerCase().includes(selector.toLowerCase()));
    if (matching.length !== 1) throw new Error(`Selecciona un solo micrófono. Disponibles: ${devices.map(item => item.label).join(', ')}`);
    const stream = await capture({ ...constraints, audio: { ...audio, deviceId: { exact: matching[0].deviceId } } });
    const [track] = stream.getAudioTracks();
    const { echoCancellation, noiseSuppression, autoGainControl, channelCount, sampleRate } = track.getSettings();
    data.microphone = { label: track.label, echoCancellation, noiseSuppression, autoGainControl, channelCount, sampleRate };
    return stream;
  };

  data.audioStats = async () => {
    const stats = [...(await data.peer.getStats()).values()];
    const outbound = stats.find(item => item.type === 'outbound-rtp' && item.kind === 'audio');
    const source = stats.find(item => item.type === 'media-source' && item.kind === 'audio');
    const sender = data.peer.getSenders().find(item => item.track?.kind === 'audio');
    return { packets: outbound?.packetsSent ?? 0, bytes: outbound?.bytesSent ?? 0,
      energy: source?.totalAudioEnergy, level: source?.audioLevel, trackState: sender?.track?.readyState };
  };

  data.clock = async (id) => {
    const t1 = performance.now();
    const result = await new Promise((done, fail) => {
      const timeout = setTimeout(() => {
        data.draw.removeEventListener('message', receive);
        fail(new Error('Unity clock probe did not answer.'));
      }, 3000);
      function receive({ data: payload }) {
        if (typeof payload !== 'string' || !payload.startsWith('{')) return;
        const report = JSON.parse(payload);
        if (report.type !== 'clock-probe' || report.id !== id) return;
        clearTimeout(timeout);
        data.draw.removeEventListener('message', receive);
        done({ ...report, t4: performance.now() });
      }
      data.draw.addEventListener('message', receive);
      data.draw.send(`clock:${id}`);
    });
    return { low: result.sendMs - result.t4, high: result.receiveMs - t1 };
  };
}

function tightest(probes) {
  const valid = probes.filter(sample => Number.isFinite(sample.low) && Number.isFinite(sample.high) && sample.low <= sample.high);
  assert(valid.length >= 5, 'Could not calibrate monotonic clocks.');
  return valid.reduce((smallest, sample) => sample.high - sample.low < smallest.high - smallest.low ? sample : smallest);
}

function percentile(values, rank) {
  if (!values.length) return null;
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * rank) - 1];
}

function selectTone(pulses) {
  const score = (pulse) => pulse.rms * Math.sqrt(pulse.toneFraction);
  const [strongest, alternative] = pulses.toSorted((a, b) => score(b) - score(a));
  if (!strongest || (alternative && score(strongest) < score(alternative) * 1.18)) return null;
  return strongest;
}

const destination = resolve(flags.output);
const dotnet = process.env.LINKVR_DOTNET || 'dotnet';
const captureDll = resolve(audioHostDll);
const evidence = { started: new Date().toISOString(), mode: flags.pilot ? 'pilot' : 'acceptance', pid: Number(picoPid),
  requestedMicrophone: flags.mic, requestedSpeaker: flags.speaker, requestedOutputPath: flags.path,
  frequency, amplitude: level, stimulusMs, thresholdMs: audioThresholdMs,
  warmupCount, warmups: [], trials: [] };
let fixtureDirectory;
let fixture;
let qpcClock;
let host;
let browser;

await mkdir(destination, { recursive: true });
try {
  fixtureDirectory = await mkdtemp(join(tmpdir(), 'link-vr-voice-reference-'));
  fixture = join(fixtureDirectory, 'test-tone.wav');
  await writeFile(fixture, stimulusWav(frequency, level, stimulusMs));
  const encodedScript = Buffer.from(clockScript, 'utf16le').toString('base64');
  qpcClock = jsonProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript]);

  async function playPulse() {
    const player = jsonProcess(dotnet, [captureDll, '--play', fixture, '--speaker', flags.speaker]);
    try {
      const start = await player.wait(event => event.type === 'playback-start', 5000, 'named speaker playback');
      const end = await player.wait(event => event.type === 'playback-ended', 3500, 'speaker playback finished');
      assert(Number.isFinite(start.qpc100ns) && Number.isFinite(end.qpc100ns), 'AudioHost playback must report QPC timestamps.');
      evidence.speaker ??= { name: start.speaker, durationMs: start.durationMs };
      return { speaker: start.speaker, startQpc100ns: start.qpc100ns, endQpc100ns: end.qpc100ns };
    } catch (error) {
      evidence.playbackFailure = { events: player.events, stderr: player.stderr.trim() };
      throw error;
    } finally {
      player.close();
    }
  }

  browser = await openTestBrowser({ visible: true, commandTimeoutMs: 25_000 });
  const { call, evaluate } = browser;
  await call('Page.bringToFront');
  if (flags['grant-mic']) {
    await call('Browser.setPermission', { permission: { name: 'microphone' }, setting: 'granted', origin: testOrigin });
  }
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 10_000, 'test page');
  await evaluate(`(${installVoiceProbe.toString()})(${JSON.stringify(flags.mic)}, ${Boolean(flags['no-audio-processing'])}); document.querySelector('#start').click()`);
  await until(() => evaluate("document.querySelector('#anchor-overlay').dataset.ready === 'true'"), 55_000, 'PICO live video');
  await evaluate("document.querySelector('#mode-screen').click(); document.querySelector('#mic').scrollIntoView({block:'nearest'});");
  const mic = await evaluate("document.querySelector('#mic').getBoundingClientRect().toJSON()");
  for (const type of ['mousePressed', 'mouseReleased']) {
    await call('Input.dispatchMouseEvent', { type, x: mic.x + mic.width / 2, y: mic.y + mic.height / 2, button: 'left',
      buttons: Number(type === 'mousePressed'), clickCount: 1 });
  }
  await until(async () => {
    const status = await evaluate("document.querySelector('#mic-status').textContent");
    if (status.startsWith('Error')) throw new Error(status);
    return status === 'Activo';
  }, 30_000, 'Chrome microphone permission and live capture');
  evidence.microphone = await evaluate('window.voiceProbe.microphone');
  assert(!/fake|virtual/i.test(evidence.microphone.label), 'Chrome did not select a physical microphone.');
  console.log(`Micrófono de Chrome: ${evidence.microphone.label}.`);

  let nextClockId = 1;
  async function calibrate() {
    const hostClock = [];
    const unityClock = [];
    for (let i = 0; i < 9; i++) {
      const before = await evaluate('performance.now()');
      const id = nextClockId++;
      qpcClock.write({ id });
      const sample = await qpcClock.wait(event => event.type === 'clock' && event.id === id, 3500, 'host QPC');
      const after = await evaluate('performance.now()');
      hostClock.push({ low: sample.qpc100ns / 10000 - after, high: sample.qpc100ns / 10000 - before });
      unityClock.push(await evaluate(`window.voiceProbe.clock(${nextClockId++})`));
    }
    return { host: tightest(hostClock), unity: tightest(unityClock), hostClock, unityClock };
  }
  evidence.clockBefore = await calibrate();

  host = jsonProcess(dotnet, [captureDll, '--pid', picoPid, '--mic', flags.mic, '--stop-on-stdin',
    '--duration', String(duration), '--frequency', String(frequency), '--max-lag-ms', String(maxLag), '--min-rms', String(minRms)]);
  const { micId: unusedMicId, ...hostReady } = await host.wait(event => event.type === 'ready', 15_000, 'WASAPI microphone and PICO output');
  evidence.host = hostReady;
  assert(hostReady.microphone?.toLowerCase().includes(flags.mic.toLowerCase()), 'WASAPI selected a different microphone than requested.');
  console.log(`Entrada de referencia: ${hostReady.microphone}.`);

  const bounds = await evaluate("document.querySelector('#anchor-overlay').getBoundingClientRect().toJSON()");
  const pointer = (type, u, v, pressed) => call('Input.dispatchMouseEvent', {
    type, x: bounds.x + u * bounds.width, y: bounds.y + v * bounds.height,
    buttons: Number(pressed), button: 'left', ...(type === 'mouseMoved' ? {} : { clickCount: 1 }),
  });
  const telemetry = (filter) => evaluate(`window.voiceProbe.incoming.filter(${filter})`);
  const mostRecent = (filter) => evaluate(`window.voiceProbe.incoming.findLast(${filter})`);
  const outgoing = () => evaluate('window.voiceProbe.outgoing');

  async function badgeScreenshot(trial) {
    const adb = process.env.ADB_PATH;
    if (!adb || evidence.badgeScreenshot) return;
    const path = join(destination, 'voice-badge.png');
    try {
      const { stdout } = await run(adb, ['-s', flags.device, 'exec-out', 'screencap', '-p'], {
        timeout: 1800, windowsHide: true, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024,
      });
      assert.equal(stdout.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const activity = await mostRecent('item => item.type === "audio-activity"');
      if (!activity?.visible) return;
      await writeFile(path, stdout);
      evidence.badgeScreenshot = { path, trial, visibleAfterCapture: true };
    } catch (error) {
      evidence.badgeScreenshotError = error.message;
    }
  }

  for (let index = 1 - warmupCount; index <= count; index++) {
    const trial = { index };
    (index > 0 ? evidence.trials : evidence.warmups).push(trial);
    if (await evaluate("document.visibilityState !== 'visible'")) await call('Page.bringToFront');
    const prior = (await outgoing()).length;
    const priorPointers = await evaluate('window.voiceProbe.pointers.length');
    trial.rtpBefore = await evaluate('window.voiceProbe.audioStats()');
    await pointer('mousePressed', 0.28, 0.45, true);
    let moving = true;
    let movement;
    try {
      const begin = await until(async () => (await outgoing()).slice(prior).find(item => item.type === 'begin'), 3000, 'trusted screen gesture');
      trial.strokeId = begin.strokeId;
      await until(() => mostRecent(`item => item.type === 'beginAck' && item.strokeId === ${begin.strokeId} && item.accepted`), 3000, 'accepted screen gesture');
      movement = (async () => {
        for (let point = 1; moving; point++) {
          await pointer('mouseMoved', 0.48 - 0.18 * Math.cos(point * 0.48), 0.49 + 0.09 * Math.sin(point * 0.48), true);
          await delay(29);
        }
      })().catch(error => { trial.movementError = error.message; });
      await until(() => mostRecent(`item => item.type === 'drawing-render' && item.strokeId === ${begin.strokeId} && item.phase === 'points'`),
        3200, 'first progressive update during voice trial');
      const previousUnityPulse = await mostRecent("item => item.type === 'audio-pulse'");
      const previousBadge = await mostRecent("item => item.type === 'audio-activity'");
      trial.stimulus = await playPulse();
      const screenshot = (async () => {
        if (!flags.pilot || !process.env.ADB_PATH || evidence.badgeScreenshot) return;
        try {
          await until(() => mostRecent(`item => item.type === 'audio-activity' && item.visible && item.chromeAtMs > ${previousBadge?.chromeAtMs ?? 0}`),
            maxLag + 350, 'voice badge illuminated');
          await badgeScreenshot(index);
        } catch (error) { evidence.badgeScreenshotError = error.message; }
      })();
      // Collect the entire response window before choosing the strongest component at the test frequency.
      // The acoustic reference is much quieter than the decoded playback. A weak echo or ambient peak
      // must not displace the corresponding output or become the input marker for a later pulse.
      await delay(maxLag + 300);
      const { startQpc100ns: start, endQpc100ns: end } = trial.stimulus;
      const microphonePulses = host.events.filter((pulse) => pulse.type === 'pulse' && pulse.stream === 'mic' &&
        pulse.onsetQpc100ns >= start && pulse.onsetQpc100ns <= end + 2_000_000);
      const inputPulse = selectTone(microphonePulses);
      const outputPulses = inputPulse ? host.events.filter((pulse) => pulse.type === 'pulse' && pulse.stream === 'pico' &&
        pulse.rms >= 0.01 && pulse.toneFraction >= 0.65 && pulse.onsetQpc100ns >= inputPulse.onsetQpc100ns &&
        pulse.onsetQpc100ns <= inputPulse.onsetQpc100ns + maxLag * 10_000) : [];
      const outputPulse = selectTone(outputPulses);
      trial.toneCandidates = { microphone: microphonePulses, output: outputPulses };
      if (inputPulse && outputPulse) {
        trial.match = { micQpc100ns: inputPulse.onsetQpc100ns, picoQpc100ns: outputPulse.onsetQpc100ns,
          latencyMs: (outputPulse.onsetQpc100ns - inputPulse.onsetQpc100ns) / 10_000 };
      } else {
        trial.error = inputPulse ? 'Sin pulso de salida inequívoco' : 'Sin pulso de micrófono inequívoco';
      }
      if (trial.match) {
        try {
          await until(() => mostRecent(`item => item.type === 'audio-pulse' && item.sequence > ${previousUnityPulse?.sequence ?? 0}`), 750, 'Unity DSP pulse');
        } catch (error) { trial.unityError = error.message; }
      }
      await screenshot;
      trial.unityPulses = await telemetry(`item => item.type === 'audio-pulse' && item.sequence > ${previousUnityPulse?.sequence ?? 0}`);
      trial.activities = await telemetry(`item => item.type === 'audio-activity' && item.chromeAtMs >= ${previousBadge?.chromeAtMs ?? 0}`);
      trial.rtpAfter = await evaluate('window.voiceProbe.audioStats()');
    } finally {
      moving = false;
      await movement;
      await pointer('mouseReleased', 0.48, 0.49, false);
    }
    try {
      trial.strokeResult = await until(() => mostRecent(`item => item.type === 'screen-result' && item.gestureId === ${trial.strokeId}`),
        3500, 'confirmed screen gesture');
    } catch (error) {
      trial.strokeConfirmationError = error.message;
    }
    trial.pointers = await evaluate(`window.voiceProbe.pointers.slice(${priorPointers})`);
    trial.renders = await telemetry(`item => item.type === 'drawing-render' && item.strokeId === ${trial.strokeId} && item.phase === 'points'`);
    if (await evaluate("!document.querySelector('#undo').disabled")) {
      const oldCommand = await mostRecent("item => item.type === 'annotation-command' && item.action === 'undo'");
      await evaluate("document.querySelector('#undo').click()");
      await until(() => mostRecent(`item => item.type === 'annotation-command' && item.action === 'undo' && item.chromeAtMs > ${oldCommand?.chromeAtMs ?? 0} && item.accepted`),
        3000, 'undo confirmed stroke');
    }
    const packets = (trial.rtpAfter?.packets ?? 0) - (trial.rtpBefore?.packets ?? 0);
    const energy = (trial.rtpAfter?.energy ?? 0) - (trial.rtpBefore?.energy ?? 0);
    const heard = trial.match ? `${trial.match.latencyMs.toFixed(1)} ms de entrada a salida` : trial.error || 'sin coincidencia';
    const label = index > 0 ? `Pulso ${index}/${count}` : `Calentamiento ${index + warmupCount}/${warmupCount}`;
    console.log(`${label}: ${heard}, RTP +${packets} paquetes, energía +${energy.toFixed(5)}, ${trial.unityPulses.length} pulsos Unity, ${trial.renders.length} lotes renderizados.`);
    await delay(650);
  }

  evidence.clockAfter = await calibrate();
  const clock = (name) => ({ low: Math.min(evidence.clockBefore[name].low, evidence.clockAfter[name].low),
    high: Math.max(evidence.clockBefore[name].high, evidence.clockAfter[name].high) });
  const chromeQpc = clock('host');
  const unityOffset = clock('unity');
  evidence.clockBounds = { chromeQpc, unityOffset };
  const browserState = await evaluate('({frames: window.voiceProbe.frames, visibilityChanges: window.voiceProbe.visibilityChanges, videoPauses: window.voiceProbe.videoPauses})');
  evidence.browser = { sampleCount: browserState.frames.length, visibilityChanges: browserState.visibilityChanges, videoPauses: browserState.videoPauses };
  await evaluate("document.querySelector('#mic').click()");
  await until(() => evaluate("document.querySelector('#mic-status').textContent === 'Apagado'"), 3000, 'Chrome microphone off');
  try {
    await until(async () => (await mostRecent("item => item.type === 'audio-activity'"))?.visible === false,
      3000, 'voice badge idle after microphone off');
  } catch (error) {
    evidence.badgeIdleError = error.message;
  }
  evidence.finalBadge = await mostRecent("item => item.type === 'audio-activity'");
  for (const trial of evidence.trials) {
    if (!trial.match) { trial.valid = false; trial.failedChecks = ['native audio match']; continue; }
    const micMs = trial.match.micQpc100ns / 10000;
    const picoMs = trial.match.picoQpc100ns / 10000;
    const startChrome = micMs - chromeQpc.high;
    const finishChrome = picoMs - chromeQpc.low;
    const before = browserState.frames.findLast(frame => frame.at <= startChrome);
    const after = browserState.frames.find(frame => frame.at >= finishChrome);
    trial.videoWindow = browserState.frames.filter(frame => frame.at >= (before?.at ?? startChrome) && frame.at <= (after?.at ?? finishChrome));
    trial.presentedFrames = before && after ? after.count - before.count : null;
    trial.videoOverlap = !!(before?.visible && after?.visible && trial.presentedFrames > 0 &&
      startChrome - before.at < 200 && after.at - finishChrome < 200 &&
      browserState.frames.some(frame => frame.at >= startChrome && frame.at <= finishChrome && frame.visible));
    const inPulse = (stamp, uncertainty = 0) => stamp - unityOffset.high + chromeQpc.low - uncertainty <= picoMs &&
      stamp - unityOffset.low + chromeQpc.high + uncertainty >= micMs;
    trial.drawOverlap = trial.renders.some(render => inPulse(render.renderedMs));
    const unityCandidates = trial.unityPulses.filter(pulse => inPulse(pulse.observedMs,
      (pulse.clockUncertaintyMs ?? 0) + (pulse.dspBlockMs ?? 0) + evidence.host.detectorWindowMs));
    trial.unity = flags.path ? unityCandidates.find(pulse => pulse.outputPath === flags.path) : unityCandidates[0];
    trial.unityOverlap = Boolean(trial.unity);
    trial.outputPath = trial.unity?.outputPath;
    trial.outputPathVerified = !flags.path || trial.outputPath === flags.path;
    if (trial.unity) {
      const dspAt = trial.unity.observedMs;
      const current = trial.activities.findLast(activity => activity.observedMs <= dspAt);
      const next = trial.activities.find(activity => activity.observedMs > dspAt);
      trial.badge = current?.visible ? current : next?.visible && next.observedMs - dspAt <= 200 ? next : null;
    }
    trial.badgeOverlap = Boolean(trial.badge?.visible);
    trial.trustedGesture = ['pointerdown', 'pointermove', 'pointerup'].every(type => trial.pointers.some(event => event.type === type && event.trusted));
    trial.rtpAdvanced = trial.rtpAfter?.trackState === 'live' && trial.rtpAfter.packets > trial.rtpBefore.packets;
    const checks = { movement: !trial.movementError, trustedGesture: trial.trustedGesture, rtp: trial.rtpAdvanced, video: trial.videoOverlap,
      drawing: trial.drawOverlap && trial.strokeResult?.accepted === true, unityDsp: trial.unityOverlap, outputPath: trial.outputPathVerified,
      badge: trial.badgeOverlap, nativeLag: trial.match.latencyMs >= 0 && trial.match.latencyMs <= maxLag };
    trial.failedChecks = Object.keys(checks).filter(key => !checks[key]);
    trial.valid = trial.failedChecks.length === 0;
    if (!trial.valid) console.log(`Pulso ${trial.index}: faltó ${trial.failedChecks.join(', ')}.`);
  }
  const complete = evidence.trials.filter(trial => trial.valid);
  const matched = evidence.trials.filter(trial => trial.match);
  evidence.valid = complete.length;
  evidence.matched = matched.length;
  evidence.outputP95Ms = percentile(matched.map(trial => trial.match.latencyMs), 0.95);
  evidence.p95Ms = percentile(complete.map(trial => trial.match.latencyMs), 0.95);
  evidence.badgeReturnedToIdle = evidence.finalBadge?.visible === false;
  evidence.passed = !flags.pilot && complete.length === 30 && evidence.p95Ms < audioThresholdMs && evidence.badgeReturnedToIdle;
  if (complete.length !== count || (!flags.pilot && !evidence.passed)) process.exitCode = 1;
} catch (error) {
  evidence.passed = false;
  evidence.error = error.message;
  process.exitCode = 1;
  if (browser) {
    try {
      evidence.browserFailure = await browser.evaluate(`['status','mic-status','anchor-status','connection','ice','frames'].map(id =>
        [id, document.getElementById(id)?.textContent])`);
    } catch { /* Preserve the original failure. */ }
  }
} finally {
  if (host) {
    host.finishCapture();
    try {
      evidence.hostSummary = await host.wait(event => event.type === 'summary', 3000, 'WASAPI capture summary');
    } catch (error) {
      evidence.hostSummaryError = error.message;
    }
    evidence.hostEvents = host.events.filter(event => event.type !== 'ready');
    if (host.stderr.trim()) evidence.hostStderr = host.stderr.trim();
    host.close();
  }
  if (qpcClock) {
    if (qpcClock.stderr.trim()) evidence.clockStderr = qpcClock.stderr.trim();
    qpcClock.close();
  }
  if (fixture) await unlink(fixture).catch(() => {});
  if (fixtureDirectory) await rmdir(fixtureDirectory).catch(() => {});
  browser?.close();
  await writeFile(join(destination, 'voice-results.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: evidence.passed, mode: evidence.mode, samples: evidence.trials.length,
    matched: evidence.matched, outputP95Ms: evidence.outputP95Ms,
    valid: evidence.valid, p95Ms: evidence.p95Ms, error: evidence.error, output: destination }, null, 2));
}
