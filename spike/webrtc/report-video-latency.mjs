import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const tracePath = resolve(process.argv[2] ?? 'unity/Builds/WebRtcSpike/VideoLatency/latency-results.json');
const trace = JSON.parse(await readFile(tracePath, 'utf8'));
assert(trace.complete && trace.visible && trace.videoOnly, 'A complete CA-04 pixel-witness run in visible Chrome is required.');
const screen = trace.modes.find(({ mode }) => mode === 'screen');
const firstPoints = screen?.readings.filter(({ phase }) => phase === 'first');
assert.equal(firstPoints?.length, 30, 'CA-04 requires 30 separately witnessed changes.');
assert.equal(new Set(firstPoints.map(({ trial }) => trial)).size, 30);

const observations = firstPoints.map(sample => {
  assert(sample.valid && sample.native && sample.visible && sample.render, `Missing witness for trial ${sample.trial}.`);
  assert(sample.native.pixels >= 3 && sample.visible.pixels >= 2);
  // An annotation cannot be visible in PICO before Unity receives its request.
  // A visible PICO sample has already rendered by the time its RGB bytes reach the host.
  const earliestSceneAfterInputMs = Math.max(0, sample.unityRenderLowerMs - sample.render.renderElapsedMs);
  const latestSceneAfterInputMs = sample.nativeUpperMs;
  const lowerMs = sample.visibleInChromeMs - latestSceneAfterInputMs;
  const upperMs = sample.visibleInChromeMs - earliestSceneAfterInputMs;
  assert(Number.isFinite(lowerMs) && Number.isFinite(upperMs) && lowerMs <= upperMs, `Invalid clock interval for trial ${sample.trial}.`);
  return { trial: sample.trial, gestureId: sample.strokeId, renderFrameId: sample.render.frameId,
    webFrameId: sample.visible.frameId, nativeFrameIndex: sample.native.index, chromeAfterPointerMs: sample.visibleInChromeMs,
    earliestSceneAfterInputMs, latestSceneAfterInputMs, lowerMs, upperMs };
});

const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const result = { criterion: 'CA-04', source: tracePath, device: trace.device, started: trace.started, video: trace.video,
  stimulus: 'First point of a screen annotation witnessed in PICO RGB and in received Chrome video',
  targetMs: 500, observedEvents: observations.length, p95LowerMs: p95(observations.map(event => event.lowerMs)),
  p95UpperMs: p95(observations.map(event => event.upperMs)), maxUpperMs: Math.max(...observations.map(event => event.upperMs)),
  observations };
result.passed = result.p95UpperMs < result.targetMs;
const output = join(dirname(tracePath), 'video-latency.json');
await writeFile(output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ passed: result.passed, observedEvents: result.observedEvents,
  p95LowerMs: result.p95LowerMs, p95UpperMs: result.p95UpperMs, maxUpperMs: result.maxUpperMs, output }, null, 2));
if (!result.passed) process.exitCode = 1;
