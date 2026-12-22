import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { RoomRegistry } from './rooms.mjs';
import { createLinkVrServer } from './server.mjs';

const error = (status, code) => ({ status, code });

function fakeRegistry() {
  let time = 0;
  return { rooms: new RoomRegistry({ now: () => time }), at: milliseconds => { time = milliseconds; } };
}

function paired(rooms) {
  const headset = rooms.create();
  const expert = rooms.join(headset.code, 'expert');
  const act = (member, action, details = {}) => rooms.action(headset.code, member.token, { action, ...details });
  return { headset, expert, act };
}

async function startServer(t, options) {
  const server = createLinkVrServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (path, { body, token, headers = {} } = {}) => {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = response.headers.get('content-type')?.startsWith('application/json') ? await response.json() : await response.text();
    return { status: response.status, data };
  };
}

test('product HTTP routes seat exactly one expert and preserve the diagnostic signaller', async t => {
  const call = await startServer(t);
  assert.equal((await call('/room?code=AAAAAA')).data, (await call('/')).data);
  assert.equal((await call('/room')).status, 200);
  assert.equal((await call('/api/rooms', { body: {}, headers: { Origin: 'https://outside.example' } })).status, 403);
  assert.deepEqual(await call('/api/rooms', { body: ['invalid'] }), { status: 400, data: { error: 'invalid_request' } });

  const { status, data: headset } = await call('/api/rooms', { body: {} });
  assert.equal(status, 201);
  assert.equal(headset.role, 'headset');
  assert.match(headset.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  assert.match(headset.token, /^[\w-]{32}$/);
  assert.deepEqual(headset.state, {
    code: headset.code, generation: 1, sharing: false, hasExpert: false,
    offer: null, answer: null, phase: 'waiting', reason: null,
  });

  const raced = await Promise.all([
    call('/api/rooms/join', { body: { code: headset.code.toLowerCase() } }),
    call('/api/rooms/join', { body: { code: headset.code } }),
  ]);
  assert.deepEqual(raced.map(entry => entry.status).sort(), [200, 409]);
  assert.equal(raced.find(entry => entry.status === 409).data.error, 'room_occupied');
  const expert = raced.find(entry => entry.status === 200).data;
  assert.equal(expert.role, 'expert');
  assert.notEqual(expert.token, headset.token);
  assert.deepEqual(expert.state, { ...headset.state, hasExpert: true });

  const path = `/api/rooms/${headset.code}`;
  assert.deepEqual(await call(path), { status: 401, data: { error: 'invalid_token' } });
  const action = (token, body) => call(path + '/action', { token, body });
  assert.equal((await action(expert.token, { action: 'share' })).data.error, 'forbidden_action');
  assert.equal((await action(expert.token, { action: 'offer', generation: 1, sdp: 'offer' })).data.error, 'media_not_ready');
  assert.equal((await action(headset.token, { action: 'share' })).data.phase, 'connecting');
  assert.equal((await action(headset.token, { action: 'answer', generation: 1, sdp: 'answer' })).data.error, 'offer_required');
  assert.equal((await action(expert.token, { action: 'offer', generation: 1, sdp: 'offer' })).data.offer, 'offer');
  assert.equal((await action(headset.token, { action: 'answer', generation: 1, sdp: 'answer' })).data.answer, 'answer');
  assert.equal((await action(headset.token, { action: 'answer', generation: 1, sdp: 'answer' })).data.answer, 'answer');
  assert.equal((await action(headset.token, { action: 'answer', generation: 1, sdp: 'different' })).data.error, 'answer_already_set');
  assert.deepEqual((await call(path, { token: expert.token })).data, {
    ...headset.state, sharing: true, hasExpert: true, offer: 'offer', answer: 'answer', phase: 'connecting',
  });

  const { data: legacy } = await call('/api/reset', { body: {} });
  assert.equal(legacy.generation, 1);
  assert.equal((await call('/api/offer', { body: { ...legacy, sdp: 'legacy offer' } })).status, 200);
  assert.equal((await call('/api/answer', { body: { ...legacy, sdp: 'legacy answer' } })).status, 200);
  assert.deepEqual((await call('/api/state')).data, { ...legacy, offer: 'legacy offer', answer: 'legacy answer' });
  assert.equal((await call(path, { token: headset.token })).data.offer, 'offer');
  assert.equal((await action(expert.token, { action: 'leave' })).data.reason, 'left');
  const ended = (await call(path, { token: headset.token })).data;
  assert.deepEqual(ended, { ...headset.state, phase: 'ended', reason: 'left' });
  assert.deepEqual(await action(expert.token, { action: 'resume', generation: 1 }), { status: 410, data: { error: 'room_ended' } });
});

test('an empty code expires after 15 minutes even with a headset heartbeat', () => {
  const { rooms, at } = fakeRegistry();
  const headset = rooms.create();
  assert.throws(() => rooms.join(' O0I1  ', 'remote'), error(400, 'invalid_code'));
  assert.throws(() => rooms.join('AßABC', 'remote'), error(400, 'invalid_code'));
  const missing = headset.code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
  assert.throws(() => rooms.join(missing, 'remote'), error(404, 'room_not_found'));
  at(14 * 60_000 + 59_999);
  assert.equal(rooms.action(headset.code, headset.token, { action: 'heartbeat' }).phase, 'waiting');
  at(15 * 60_000);
  assert.throws(() => rooms.join(headset.code, 'remote'), error(410, 'room_expired'));
  assert.equal(rooms.get(headset.code, headset.token).reason, 'code_expired');
});

test('loss detection discards old SDP and concurrent resume advances once', () => {
  const { rooms, at } = fakeRegistry();
  const { headset, expert, act } = paired(rooms);
  act(headset, 'share');
  act(expert, 'offer', { generation: 1, sdp: 'old offer' });
  act(headset, 'answer', { generation: 1, sdp: 'old answer' });

  at(5_000);
  act(headset, 'heartbeat');
  at(9_999);
  assert.equal(rooms.get(headset.code, expert.token).phase, 'connecting');
  at(10_000);
  const lost = act(headset, 'heartbeat');
  assert.deepEqual(lost, {
    code: headset.code, generation: 1, sharing: true, hasExpert: true,
    offer: null, answer: null, phase: 'reconnecting', reason: 'heartbeat_timeout',
  });
  assert.throws(() => act(expert, 'offer', { generation: 1, sdp: 'stale' }), error(409, 'media_not_ready'));
  assert.throws(() => rooms.join(headset.code, 'replacement'), error(409, 'room_occupied'));

  at(11_000);
  const resumed = act(headset, 'resume', { generation: 1 });
  assert.equal(resumed.generation, 2);
  assert.equal(act(expert, 'resume', { generation: 1 }).generation, 2);
  assert.equal(act(headset, 'resume', { generation: 2 }).generation, 2);
  assert.throws(() => act(expert, 'offer', { generation: 1, sdp: 'stale' }), error(409, 'stale_generation'));
  assert.equal(act(expert, 'offer', { generation: 2, sdp: 'new offer' }).phase, 'reconnecting');
  assert.equal(act(headset, 'answer', { generation: 2, sdp: 'new answer' }).phase, 'connecting');
  assert.equal(act(expert, 'resume', { generation: 1 }).generation, 2);
});

test('a missed role closes after a fixed 30-second recovery window and frees no replacement seat', () => {
  const { rooms, at } = fakeRegistry();
  const { headset, expert, act } = paired(rooms);
  act(headset, 'share');

  at(10_000);
  assert.equal(act(headset, 'heartbeat').reason, 'heartbeat_timeout');
  at(39_999);
  const recovering = act(headset, 'resume');
  assert.equal(recovering.phase, 'reconnecting');
  assert.equal(recovering.generation, 2);
  assert.equal(act(headset, 'resume').generation, 2);
  at(40_000);
  assert.equal(act(headset, 'heartbeat').reason, 'recovery_expired');
  assert.equal(rooms.get(headset.code, expert.token).phase, 'ended');
  assert.throws(() => rooms.join(headset.code, 'replacement'), error(410, 'room_ended'));
  assert.throws(() => act(expert, 'resume', { generation: 2 }), error(410, 'room_ended'));
});

test('a transport report starts recovery even when both signaling heartbeats are fresh', () => {
  const { rooms, at } = fakeRegistry();
  const { headset, expert, act } = paired(rooms);
  act(headset, 'share');
  act(expert, 'offer', { generation: 1, sdp: 'offer' });
  act(headset, 'answer', { generation: 1, sdp: 'answer' });
  at(2_000);
  const dropped = act(expert, 'resume', { generation: 1 });
  assert.equal(dropped.generation, 2);
  assert.equal(dropped.reason, 'transport_lost');
  assert.equal(dropped.offer, null);
  assert.equal(dropped.answer, null);
  assert.equal(act(headset, 'resume', { generation: 1 }).generation, 2);
});

test('recovering a reserved room before share coalesces retries until a heartbeat confirms presence', () => {
  const { rooms, at } = fakeRegistry();
  const { headset, expert, act } = paired(rooms);
  at(10_000);
  assert.equal(act(headset, 'heartbeat').phase, 'reconnecting');
  assert.equal(act(expert, 'resume').generation, 2);
  const pending = act(headset, 'resume');
  assert.equal(pending.generation, 2);
  assert.equal(pending.sharing, false);
  assert.equal(pending.phase, 'reconnecting');
  assert.equal(act(expert, 'heartbeat').phase, 'waiting');
});

test('failed joins are rate-limited by source and recover after one minute', () => {
  const { rooms, at } = fakeRegistry();
  const headset = rooms.create();
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.throws(() => rooms.join('invalid', 'limited'), error(400, 'invalid_code'));
  }
  assert.throws(() => rooms.join(headset.code, 'limited'), error(429, 'too_many_attempts'));
  const second = rooms.create();
  assert.equal(rooms.join(second.code, 'different').state.hasExpert, true);
  at(60_000);
  assert.equal(rooms.join(headset.code, 'limited').state.hasExpert, true);
});

test('twenty simultaneous rooms keep presence, tokens and descriptions isolated', async t => {
  const { rooms, at } = fakeRegistry();
  const call = await startServer(t, { rooms });
  const entries = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
    const { data: headset } = await call('/api/rooms', { body: {} });
    const { data: expert } = await call('/api/rooms/join', { body: { code: headset.code } });
    const path = `/api/rooms/${headset.code}`;
    const act = (token, action, details) => call(path + '/action', { token, body: { action, ...details } });
    assert.equal((await act(headset.token, 'share')).status, 200);
    assert.equal((await act(expert.token, 'offer', { generation: 1, sdp: `offer-${index}` })).status, 200);
    assert.equal((await act(headset.token, 'answer', { generation: 1, sdp: `answer-${index}` })).status, 200);
    return { path, headset, expert, act };
  }));
  assert.equal(new Set(entries.map(({ headset }) => headset.code)).size, 20);
  assert.equal(new Set(entries.flatMap(({ headset, expert }) => [headset.token, expert.token])).size, 40);
  at(5_000);
  await Promise.all(entries.map(async (entry, index) => {
    const [headset, expert, wrong] = await Promise.all([
      entry.act(entry.headset.token, 'heartbeat'),
      entry.act(entry.expert.token, 'heartbeat'),
      call(entry.path, { token: entries[(index + 1) % entries.length].expert.token }),
    ]);
    assert.equal(headset.data.offer, `offer-${index}`);
    assert.equal(expert.data.answer, `answer-${index}`);
    assert.equal(wrong.status, 401);
  }));
});
