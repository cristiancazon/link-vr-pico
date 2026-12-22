import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { openTestBrowser, until } from './test-browser.mjs';

const { values: options, positionals } = parseArgs({
  options: {
    path: { type: 'string' },
    pilot: { type: 'string' },
    frequency: { type: 'string', default: '1120' },
    duration: { type: 'string', default: '55' },
    'min-rms': { type: 'string', default: '0.002' },
    'max-lag-ms': { type: 'string', default: '2000' },
    output: { type: 'string' },
  },
  allowPositionals: true,
});
const [audioHostDll, picoPid] = positionals;
assert(positionals.length === 2 && /^\d+$/.test(picoPid) && Number(picoPid) > 0 &&
  ['unity-dsp', 'android-audiotrack'].includes(options.path),
  'Usage: node verify-apk-audio.mjs <AudioHost.dll> <QEMU PID> --path unity-dsp|android-audiotrack [--pilot N] [--output DIR]');

const trials = Number(options.pilot ?? 15);
const frequency = Number(options.frequency);
const duration = Number(options.duration);
const minRms = Number(options['min-rms']);
const maxLag = Number(options['max-lag-ms']);
assert(Number.isInteger(trials) && trials >= 1 && trials <= 15, 'Pilot count must be between 1 and 15.');
assert(Number.isFinite(frequency) && frequency >= 300 && frequency <= 3400 && duration >= 10 && duration <= 600 &&
  minRms > 0 && minRms < 1 && maxLag >= 500 && maxLag <= 4000, 'Invalid frequency, capture duration, minimum RMS or observation window.');

// This process samples the same Windows QPC underlying the WASAPI timestamps.
const clockScript = String.raw`
while ($null -ne ($line = [Console]::ReadLine())) {
  $request = $line | ConvertFrom-Json
  $qpc100ns = [long]([Diagnostics.Stopwatch]::GetTimestamp() * (10000000.0 / [Diagnostics.Stopwatch]::Frequency))
  [Console]::WriteLine((@{type='clock'; id=$request.id; qpc100ns=$qpc100ns} | ConvertTo-Json -Compress))
}`;

function openJsonProcess(executable, args) {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const messages = [];
  const events = new EventEmitter();
  let fault;
  let exit;
  let stderr = '';
  function fail(error) {
    fault ??= error;
    events.emit('fault', fault);
  }
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim()) return;
    try {
      const message = JSON.parse(line);
      messages.push(message);
      if (message.type === 'error') fail(new Error(message.error));
      else events.emit('message', message);
    } catch {
      fail(new Error(`Invalid JSONL from ${executable}: ${line.slice(0, 160)}`));
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code, signal) => {
    exit = { code, signal };
    events.emit('exit');
  });
  function wait(predicate, timeout, label) {
    if (fault) return Promise.reject(fault);
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    function exitError() {
      return new Error(`${executable} exited while waiting for ${label} (${exit.code ?? exit.signal}). ${stderr.trim()}`);
    }
    if (exit) return Promise.reject(exitError());
    return new Promise((done, reject) => {
      const timer = setTimeout(() => settle(reject, new Error(`Timeout: ${label}`)), timeout);
      function settle(callback, result) {
        clearTimeout(timer);
        events.removeListener('message', onMessage);
        events.removeListener('fault', onFault);
        events.removeListener('exit', onExit);
        callback(result);
      }
      function onMessage(result) { if (predicate(result)) settle(done, result); }
      function onFault(error) { settle(reject, error); }
      function onExit() { settle(reject, exitError()); }
      events.on('message', onMessage);
      events.on('fault', onFault);
      events.on('exit', onExit);
    });
  }
  return {
    messages, wait,
    get stderr() { return stderr; },
    send(message) { child.stdin.write(JSON.stringify(message) + '\n'); },
    finish() { if (!exit && !child.stdin.writableEnded) child.stdin.end('\n'); },
    close() { if (!child.stdin.writableEnded) child.stdin.end(); if (!exit) child.kill(); },
  };
}

function installProbe() {
  const probe = window.apkAudioProbe = { incoming: [], frames: [] };
  const video = document.querySelector('#video');
  function frame(now, metadata) {
    probe.frames.push({ at: metadata.presentationTime, number: metadata.presentedFrames,
      width: metadata.width, height: metadata.height, visible: document.visibilityState === 'visible' });
    video.requestVideoFrameCallback(frame);
  }
  video.requestVideoFrameCallback(frame);
  const setDescription = RTCPeerConnection.prototype.setRemoteDescription;
  RTCPeerConnection.prototype.setRemoteDescription = function(description) {
    probe.peer = this;
    return setDescription.call(this, description);
  };
  const create = RTCPeerConnection.prototype.createDataChannel;
  RTCPeerConnection.prototype.createDataChannel = function(label, ...options) {
    const channel = create.call(this, label, ...options);
    if (label !== 'draw') return channel;
    probe.draw = channel;
    channel.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || !data.startsWith('{')) return;
      const message = JSON.parse(data);
      if (['audio-test-ready', 'audio-test-pulse', 'audio-test-error', 'clock-probe'].includes(message.type)) {
        probe.incoming.push({ ...message, chromeAtMs: performance.now() });
      }
    });
    return channel;
  };
  probe.send = (message) => {
    const at = performance.now();
    probe.draw.send(message);
    return at;
  };
  probe.microphoneOff = () => document.querySelector('#mic-status').textContent === 'Apagado' &&
    probe.peer.getSenders().every(sender => sender.track?.kind !== 'audio' || sender.track === probe.silentTrack);
  probe.startSilentClock = async () => {
    const audio = probe.peer.getTransceivers().find(transceiver => transceiver.receiver.track.kind === 'audio');
    if (!audio || audio.sender.track) throw new Error('Could not attach an isolated silent audio clock.');
    const context = new AudioContext();
    const destination = context.createMediaStreamDestination();
    const zero = new ConstantSourceNode(context, { offset: 0 });
    zero.connect(destination);
    zero.start();
    await context.resume();
    probe.silentTrack = destination.stream.getAudioTracks()[0];
    await audio.sender.replaceTrack(probe.silentTrack);
    probe.silentClock = context;
  };
}

function narrowest(samples) {
  const valid = samples.filter(item => Number.isFinite(item.low) && Number.isFinite(item.high) && item.low <= item.high);
  assert(valid.length >= 5, 'Could not calibrate monotonic clocks.');
  return valid.reduce((best, item) => item.high - item.low < best.high - best.low ? item : best);
}

function latencyInterval(nativeMs, unityMs, hostClock, unityClock) {
  const low = nativeMs - (unityMs - unityClock.low + hostClock.high);
  const high = nativeMs - (unityMs - unityClock.high + hostClock.low);
  return { low, high, center: (low + high) / 2 };
}

function percentile(values, rank) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * rank) - 1] ?? null;
}

const destination = resolve(options.output ?? join('unity/Builds/WebRtcSpike/ApkAudio', options.path));
const evidence = { started: new Date().toISOString(), mode: options.pilot ? 'pilot' : 'diagnostic', source: options.path,
  pid: Number(picoPid), frequency, expectedPulses: trials, samples: [] };
let browser;
let host;
let qpc;
await mkdir(destination, { recursive: true });
try {
  browser = await openTestBrowser({ visible: true, commandTimeoutMs: 25_000 });
  const { call, evaluate } = browser;
  await call('Page.bringToFront');
  await until(() => evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#start'))"), 12000, 'Chrome test page');
  await evaluate(`(${installProbe.toString()})(); document.querySelector('#start').click();`);
  await until(() => evaluate("document.querySelector('#anchor-overlay').dataset.ready === 'true'"), 55000, 'live PICO video and DataChannel');
  await until(() => evaluate('window.apkAudioProbe.frames.length >= 10'), 5000, 'composed video frames');
  assert(await evaluate('window.apkAudioProbe.microphoneOff()'), 'Chrome microphone must remain off.');

  const apkReady = () => evaluate("window.apkAudioProbe.incoming.some(item => item.type === 'audio-test-ready')");
  try {
    await until(apkReady, 4000, 'APK audio probe');
  } catch {
    // Some WebRTC stacks defer the receiver callback until RTP starts. Send only digital silence.
    await evaluate('window.apkAudioProbe.startSilentClock()', true);
    evidence.silentSender = true;
    await until(apkReady, 6000, 'APK audio probe with silent RTP');
  }

  qpc = openJsonProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(clockScript, 'utf16le').toString('base64')]);
  let nextClockId = 1;
  async function calibrate() {
    const hostSamples = [];
    const unitySamples = [];
    for (let sample = 0; sample < 9; sample++) {
      const id = nextClockId++;
      const before = await evaluate('performance.now()');
      qpc.send({ id });
      const report = await qpc.wait(item => item.type === 'clock' && item.id === id, 4500, 'Windows QPC');
      const after = await evaluate('performance.now()');
      hostSamples.push({ low: report.qpc100ns / 10000 - after, high: report.qpc100ns / 10000 - before });
      const unityId = nextClockId++;
      const sent = await evaluate(`window.apkAudioProbe.send('clock:${unityId}')`);
      const reply = await until(() => evaluate(`window.apkAudioProbe.incoming.find(item => item.type === 'clock-probe' && item.id === ${unityId})`),
        4000, 'APK diagnostic clock');
      unitySamples.push({ low: reply.sendMs - reply.chromeAtMs, high: reply.receiveMs - sent });
    }
    return { host: narrowest(hostSamples), unity: narrowest(unitySamples), hostSamples, unitySamples };
  }
  evidence.clockBefore = await calibrate();

  host = openJsonProcess(process.env.LINKVR_DOTNET || 'dotnet', [resolve(audioHostDll), '--pid', picoPid,
    '--output-only', '--stop-on-stdin', '--duration', String(duration), '--frequency', String(frequency), '--min-rms', String(minRms)]);
  evidence.capture = await host.wait(item => item.type === 'ready', 15000, 'WASAPI process playback listener');
  assert.equal(evidence.capture.mode, 'output-only');
  assert(evidence.capture.micRate == null && evidence.capture.microphone == null && evidence.capture.micId == null,
    'AudioHost unexpectedly opened a microphone.');
  await delay(650);
  const readPulses = () => host.messages.filter(item => item.type === 'pulse' && item.stream === 'pico');
  assert.equal(readPulses().length, 0, 'Unexpected output tone during quiet baseline.');

  for (let id = 1; id <= trials; id++) {
    const trial = { id };
    evidence.samples.push(trial);
    const previousPulses = readPulses().length;
    trial.chromeSentMs = await evaluate(`window.apkAudioProbe.send('audio-test:${id}')`);
    const begin = trial.chromeSentMs + evidence.clockBefore.host.low - evidence.capture.detectorWindowMs;
    const end = trial.chromeSentMs + evidence.clockBefore.host.high + maxLag;
    const inTrial = pulse => pulse.onsetQpc100ns / 10000 >= begin && pulse.onsetQpc100ns / 10000 <= end;
    const observation = host.wait(item => item.type === 'pulse' && item.stream === 'pico' && inTrial(item),
      maxLag + 500, `QEMU output pulse ${id}`).catch(error => ({ error: error.message }));
    try {
      trial.apk = await until(() => evaluate(`window.apkAudioProbe.incoming.find(item =>
        (item.type === 'audio-test-pulse' || item.type === 'audio-test-error') && item.id === ${id})`),
      maxLag + 850, `APK pulse marker ${id}`);
      assert.equal(trial.apk.type, 'audio-test-pulse', trial.apk.error || 'APK rejected diagnostic pulse.');
      assert.equal(trial.apk.source, options.path, 'The browser label and actual APK playback route disagree.');
      assert.equal(trial.apk.frequency, frequency, 'The emitted tone and WASAPI detector frequencies disagree.');
      assert.equal(trial.apk.durationMs, 180, 'The emitted tone must use the same 180 ms fixture in both paths.');
      assert(Number.isFinite(trial.apk.observedMs), 'APK marker is missing its timestamp.');
    } catch (error) {
      trial.error = error.message;
    }
    const observed = await observation;
    if (observed.error) trial.outputError = observed.error;
    else trial.pulse = observed;
    // Leave a quiet interval so a replay or duplicate detection fails this trial.
    await delay(450);
    trial.outputPulses = readPulses().slice(previousPulses);
    trial.oneOutputPulse = trial.outputPulses.length === 1 && Boolean(trial.pulse);
    const elapsed = trial.pulse ? trial.pulse.onsetQpc100ns / 10000 - trial.chromeSentMs - evidence.clockBefore.host.low : undefined;
    const status = elapsed === undefined ? trial.error || trial.outputError || 'sin pulso' : `${elapsed.toFixed(1)} ms desde Chrome`;
    console.log(`Pulso ${id}/${trials}: ${status}, ${trial.outputPulses.length} detecciones de salida.`);
  }

  evidence.clockAfter = await calibrate();
  const envelope = (name) => ({ low: Math.min(evidence.clockBefore[name].low, evidence.clockAfter[name].low),
    high: Math.max(evidence.clockBefore[name].high, evidence.clockAfter[name].high) });
  evidence.clockBounds = { chromeQpc: envelope('host'), unityChrome: envelope('unity') };
  const allFrames = await evaluate('window.apkAudioProbe.frames');
  evidence.microphoneOff = await evaluate('window.apkAudioProbe.microphoneOff()');
  evidence.video = { observedFrames: allFrames.length, last: allFrames.at(-1) };
  const windows = new Set(evidence.samples.filter(item => item.apk?.durationMs).map(item => item.apk.durationMs));
  evidence.sameDuration = windows.size === 1;
  for (const trial of evidence.samples) {
    if (trial.error || !trial.oneOutputPulse) { trial.valid = false; continue; }
    const { chromeQpc, unityChrome } = evidence.clockBounds;
    const outputMs = trial.pulse.onsetQpc100ns / 10000;
    const pulseClockUncertainty = Math.max(0, trial.apk.clockUncertaintyMs ?? 0);
    trial.latencyMs = latencyInterval(outputMs, trial.apk.observedMs, chromeQpc, {
      low: unityChrome.low - pulseClockUncertainty, high: unityChrome.high + pulseClockUncertainty,
    });
    const before = allFrames.findLast(frame => frame.at <= trial.chromeSentMs);
    const after = allFrames.find(frame => frame.at >= outputMs - chromeQpc.low);
    trial.videoAdvanced = Boolean(before?.visible && after?.visible && after.number > before.number);
    trial.valid = evidence.microphoneOff && evidence.sameDuration && trial.videoAdvanced && trial.latencyMs.high >= 0;
  }
  const matched = evidence.samples.filter(item => item.valid);
  const summarize = (rank) => Object.fromEntries(['low', 'center', 'high'].map(bound =>
    [bound, percentile(matched.map(item => item.latencyMs[bound]), rank)]));
  evidence.valid = matched.length;
  evidence.p50Ms = summarize(0.50);
  evidence.p95Ms = summarize(0.95);
  evidence.nativeDetectorWindowMs = evidence.capture.detectorWindowMs;
  evidence.complete = matched.length === trials;
  if (!evidence.complete) process.exitCode = 1;
} catch (error) {
  evidence.complete = false;
  evidence.error = error.message;
  process.exitCode = 1;
  if (browser) {
    try {
      evidence.browserFailure = await browser.evaluate(`['status','mic-status','connection','ice','frames'].map(id =>
        [id, document.getElementById(id)?.textContent])`);
    } catch { /* Keep the original failure. */ }
  }
} finally {
  if (host) {
    host.finish();
    try { evidence.captureSummary = await host.wait(item => item.type === 'summary', 3500, 'WASAPI output summary'); }
    catch (error) { evidence.captureSummaryError = error.message; }
    evidence.captureMessages = host.messages.filter(item => item.type !== 'ready');
    if (host.stderr.trim()) evidence.captureStderr = host.stderr.trim();
    host.close();
  }
  if (qpc?.stderr.trim()) evidence.clockStderr = qpc.stderr.trim();
  qpc?.close();
  browser?.close();
  await writeFile(join(destination, 'apk-audio-results.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ complete: evidence.complete, source: evidence.source, valid: evidence.valid,
    p50Ms: evidence.p50Ms, p95Ms: evidence.p95Ms, error: evidence.error, output: destination }, null, 2));
}
