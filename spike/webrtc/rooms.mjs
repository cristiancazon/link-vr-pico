import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const roomCode = new RegExp(`^[${alphabet}]{6}$`, 'i');
const tokenShape = /^[\w-]{32}$/;
const waitingMs = 15 * 60_000;
const heartbeatMs = 10_000;
const recoveryMs = 30_000;
const terminalMs = 5 * 60_000;
const attemptWindowMs = 60_000;
const maxFailedAttempts = 10;
const maxRooms = 256;
const maxSdpChars = 96 * 1024;

export class RoomError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function normalizeCode(input) {
  const code = typeof input === 'string' ? input.trim() : '';
  if (!roomCode.test(code)) throw new RoomError(400, 'invalid_code');
  return code.toUpperCase();
}

function makeCode() {
  return Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
}

function digest(token) {
  return createHash('sha256').update(token).digest();
}

function addParticipant(room, role, time) {
  const token = randomBytes(24).toString('base64url');
  room[role] = { digest: digest(token), lastSeen: time };
  return { code: room.code, token, role, state: snapshot(room) };
}

function authorize(room, token) {
  if (typeof token !== 'string' || !tokenShape.test(token)) throw new RoomError(401, 'invalid_token');
  const hash = digest(token);
  if (timingSafeEqual(hash, room.headset.digest)) return 'headset';
  if (room.expert && timingSafeEqual(hash, room.expert.digest)) return 'expert';
  throw new RoomError(401, 'invalid_token');
}

function snapshot(room) {
  const available = room.sharing && room.expert;
  return {
    code: room.code,
    generation: room.generation,
    sharing: room.sharing,
    hasExpert: Boolean(room.expert && !room.terminal),
    offer: room.offer,
    answer: room.answer,
    phase: room.terminal ? 'ended' : room.recovery ? 'reconnecting' : available ? 'connecting' : 'waiting',
    reason: room.terminal?.reason ?? room.recovery?.reason ?? null,
  };
}

function clearDescriptions(room) {
  room.offer = null;
  room.answer = null;
}

function endRoom(room, reason, time) {
  room.terminal = { reason, forgetAt: time + terminalMs };
  room.recovery = null;
  room.sharing = false;
  clearDescriptions(room);
}

function startRecovery(room, reason, startedAt) {
  room.recovery = { reason, generation: room.generation, endsAt: startedAt + recoveryMs };
  clearDescriptions(room);
}

function staleAt(room) {
  return Math.min(room.headset.lastSeen, room.expert.lastSeen) + heartbeatMs;
}

function advance(room, time) {
  if (room.terminal) return;
  if (!room.expert) {
    if (time >= room.waitingUntil) endRoom(room, 'code_expired', time);
    return;
  }
  const lostAt = staleAt(room);
  if (!room.recovery && time >= lostAt) startRecovery(room, 'heartbeat_timeout', lostAt);
  if (room.recovery && time >= room.recovery.endsAt) endRoom(room, 'recovery_expired', time);
}

function finishRecovery(room, time) {
  if (room.recovery && room.generation > room.recovery.generation && time < staleAt(room)
    && (!room.sharing || room.answer)) {
    room.recovery = null;
  }
}

function requireRole(role, expected) {
  if (role !== expected) throw new RoomError(403, 'forbidden_action');
}

function acceptDescription(room, action, generation, sdp) {
  if (!Number.isSafeInteger(generation) || typeof sdp !== 'string' || !sdp.trim() || sdp.length > maxSdpChars) {
    throw new RoomError(400, 'invalid_description');
  }
  if (generation !== room.generation) throw new RoomError(409, 'stale_generation');
  if (!room.sharing || !room.expert || room.recovery?.generation === room.generation) {
    throw new RoomError(409, 'media_not_ready');
  }
  if (action === 'answer' && !room.offer) throw new RoomError(409, 'offer_required');
  if (room[action] && room[action] !== sdp) throw new RoomError(409, `${action}_already_set`);
  room[action] = sdp;
}

function resume(room, generation = room.generation, time) {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new RoomError(400, 'invalid_generation');
  }
  if (generation > room.generation) throw new RoomError(409, 'stale_generation');
  if (generation < room.generation) return;
  if (!room.expert) throw new RoomError(409, 'media_not_ready');

  // Both roles can report the same failure. Advance once while the recovery negotiation is open.
  if (!room.recovery) startRecovery(room, 'transport_lost', time);
  if (room.recovery.generation === room.generation) room.generation++;
}

export class RoomRegistry {
  #rooms = new Map();
  #failedJoins = new Map();

  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
  }

  create() {
    const time = this.now();
    for (const [code, room] of this.#rooms) {
      advance(room, time);
      if (room.terminal?.forgetAt <= time) this.#rooms.delete(code);
    }
    if (this.#rooms.size >= maxRooms) throw new RoomError(503, 'room_capacity');

    let code;
    do { code = makeCode(); } while (this.#rooms.has(code));
    const room = {
      code,
      generation: 1,
      sharing: false,
      offer: null,
      answer: null,
      waitingUntil: time + waitingMs,
      recovery: null,
      terminal: null,
      expert: null,
    };
    const participant = addParticipant(room, 'headset', time);
    this.#rooms.set(code, room);
    return participant;
  }

  join(input, source) {
    const time = this.now();
    for (const [key, failures] of this.#failedJoins) {
      if (time >= failures.until) this.#failedJoins.delete(key);
    }
    const failures = this.#failedJoins.get(source);
    if (failures?.count >= maxFailedAttempts) throw new RoomError(429, 'too_many_attempts');

    try {
      const room = this.#room(input, time);
      if (room.terminal) {
        throw new RoomError(410, room.terminal.reason === 'code_expired' ? 'room_expired' : 'room_ended');
      }
      if (room.expert) throw new RoomError(409, 'room_occupied');
      // The waiting code retains its full lifetime. Both roles get one heartbeat interval after pairing.
      room.headset.lastSeen = time;
      return addParticipant(room, 'expert', time);
    } catch (error) {
      if (!(error instanceof RoomError)) throw error;
      if (failures) failures.count++;
      else this.#failedJoins.set(source, { count: 1, until: time + attemptWindowMs });
      throw error;
    }
  }

  get(input, token) {
    const room = this.#room(input, this.now());
    authorize(room, token);
    return snapshot(room);
  }

  action(input, token, { action, generation, sdp }) {
    const time = this.now();
    const room = this.#room(input, time);
    const role = authorize(room, token);
    if (room.terminal) {
      // Existing participants can retrieve the terminal reason without regaining any active privilege.
      if (action === 'heartbeat' || action === 'leave') return snapshot(room);
      throw new RoomError(410, 'room_ended');
    }

    switch (action) {
      case 'heartbeat':
        break;
      case 'share':
        requireRole(role, 'headset');
        room.sharing = true;
        break;
      case 'leave':
        endRoom(room, 'left', time);
        return snapshot(room);
      case 'offer':
        requireRole(role, 'expert');
        acceptDescription(room, action, generation, sdp);
        break;
      case 'answer':
        requireRole(role, 'headset');
        acceptDescription(room, action, generation, sdp);
        break;
      case 'resume':
        resume(room, generation, time);
        break;
      default:
        throw new RoomError(400, 'invalid_action');
    }
    room[role].lastSeen = time;
    if (action !== 'resume') finishRecovery(room, time);
    return snapshot(room);
  }

  #room(input, time) {
    const code = normalizeCode(input);
    const room = this.#rooms.get(code);
    if (!room) throw new RoomError(404, 'room_not_found');
    if (room.terminal?.forgetAt <= time) {
      this.#rooms.delete(code);
      throw new RoomError(404, 'room_not_found');
    }
    advance(room, time);
    return room;
  }
}
