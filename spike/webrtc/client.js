const startButton = document.querySelector('#start');
const micButton = document.querySelector('#mic');
const toneButton = document.querySelector('#tone');
const pingButton = document.querySelector('#ping');
const anchoredMode = document.querySelector('#mode-anchored');
const screenMode = document.querySelector('#mode-screen');
const undoButton = document.querySelector('#undo');
const clearButton = document.querySelector('#clear');
const roomForm = document.querySelector('#room-form');
const roomCodeInput = document.querySelector('#room-code');
const joinButton = document.querySelector('#join-room');
const leaveButton = document.querySelector('#leave-room');
const roomView = /^\/room\/?$/.test(window.location.pathname);
const video = document.querySelector('#video');
const videoStage = document.querySelector('#video-stage');
const videoContent = document.querySelector('#video-content');
const anchorFrame = document.querySelector('#anchor-frame');
const anchorOverlay = document.querySelector('#anchor-overlay');
const frameContext = anchorFrame.getContext('2d', { willReadFrequently: true });
const overlayContext = anchorOverlay.getContext('2d');
const maxStrokePoints = 256;
const maxBatchPoints = 16;
const batchInterval = 24;
const replyTimeout = 5000;
const strokeLifetime = 10_000;
const markerBottom = 32 / 540;
const annotationTelemetryTypes = [
  'begin-ack', 'drawing-render', 'stroke-cancelled', 'anchor-result', 'anchor-state',
  'screen-result', 'screen-state', 'annotation-command', 'annotation-state',
];
const annotationErrors = new Map([
  ['invalid_frame', 'El fotograma no es válido. Dibuja de nuevo sobre el video en vivo.'],
  ['frame_expired', 'El fotograma del trazo venció. Dibuja de nuevo sobre el video en vivo.'],
  ['missed_valve', 'El trazo no tocó ninguna superficie. Prueba sobre la válvula.'],
  ['outside_video', 'El trazo quedó fuera de la imagen. Dibuja dentro del video.'],
  ['no_strokes', 'No hay trazos confirmados.'],
  ['point_count', 'El trazo tiene una cantidad de puntos inválida. Vuelve a dibujarlo.'],
  ['screen_unavailable', 'El modo Pantalla todavía no está disponible en el visor.'],
  ['stroke_timeout', 'Se agotó el tiempo de dibujo. Vuelve a probar sobre el video.'],
  ['stroke_in_progress', 'El visor todavía tiene un trazo en curso. Vuelve a intentar.'],
]);
let currentSession;
let currentRoom;
let activeStroke;
let nextStrokeId = 0;

function show(id, value) {
  document.getElementById(id).textContent = value;
}

function showAnchorStatus(value, code) {
  const status = document.getElementById('anchor-status');
  status.textContent = value;
  if (code) status.dataset.code = code;
  else delete status.dataset.code;
}

function annotationChannelOpen(session) {
  return session?.draw?.readyState === 'open' && session.peer.connectionState === 'connected' &&
    (!session.room || session.room.phase === 'connecting' && session.room.sharing &&
      session.generation === session.room.generation && session.room.resumeFrom === undefined && session.firstFrame);
}

function canEditAnnotations(session) {
  return annotationChannelOpen(session) && session.strokeCount > 0 && !activeStroke && !session.pendingAnnotation;
}

function refreshAnnotationControls() {
  const drawing = Boolean(activeStroke && !activeStroke.released);
  const canEdit = canEditAnnotations(currentSession);
  anchoredMode.disabled = drawing;
  screenMode.disabled = drawing;
  undoButton.disabled = !canEdit;
  clearButton.disabled = !canEdit;
  show('stroke-count', currentSession?.strokeCount ?? '—');
}

function refreshModeHint() {
  show('annotation-hint', screenMode.checked
    ? 'En modo Pantalla, el video sigue en vivo y el trazo acompaña la vista del visor.'
    : 'En modo Anclado, la imagen se congela mientras dibujas.');
}

export function readFrameId(context) {
  const { width, height } = context.canvas;
  if (!width || !height) return null;
  const sampleY = Math.round(20 * height / 540);
  const sampleWidth = Math.max(1, Math.round(width / 240));
  const sampleHeight = Math.max(1, Math.round(height / 135));
  const top = Math.max(0, sampleY - Math.floor(sampleHeight / 2));
  const rows = Math.min(sampleHeight, height - top);
  const { data } = context.getImageData(0, top, width, rows);
  let barcode = 0;
  for (let cell = 0; cell < 28; cell += 1) {
    const center = Math.round((24 + cell * 24) * width / 960);
    const left = Math.max(0, center - Math.floor(sampleWidth / 2));
    const right = Math.min(width, left + sampleWidth);
    let light = 0;
    for (let row = 0; row < rows; row += 1) {
      for (let x = left; x < right; x += 1) light += data[(row * width + x) * 4];
    }
    const bit = light >= 128 * (right - left) * rows;
    barcode = (barcode << 1) | Number(bit);
  }
  const frameId = (barcode >> 8) & 0xffff;
  const checksum = (frameId >> 8) ^ (frameId & 255) ^ 0xa5;
  return (barcode >>> 24) === 0b1010 && (barcode & 255) === checksum ? frameId : null;
}

export function fitVideoContent(bounds, frameWidth, frameHeight) {
  const scale = Math.min(bounds.width / frameWidth, bounds.height / frameHeight);
  const width = frameWidth * scale;
  const height = frameHeight * scale;
  return {
    left: bounds.left + (bounds.width - width) / 2,
    top: bounds.top + (bounds.height - height) / 2,
    width,
    height,
  };
}

function refreshAnchorOverlay() {
  const frozen = !anchorFrame.hidden;
  const frameWidth = frozen ? anchorFrame.width : video.videoWidth || 960;
  const frameHeight = frozen ? anchorFrame.height : video.videoHeight || 540;
  const { width, height } = fitVideoContent(videoStage.getBoundingClientRect(), frameWidth, frameHeight);
  videoContent.style.width = `${width}px`;
  videoContent.style.height = `${height}px`;
  const ready = annotationChannelOpen(currentSession) && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  if (ready && anchorOverlay.dataset.ready !== 'true') showAnchorStatus('Listo para dibujar sobre el video.');
  anchorOverlay.dataset.ready = String(ready);
  refreshAnnotationControls();
  if (currentSession?.room) refreshRoomStatus(currentSession.room);
}

function releaseStrokePointer(stroke) {
  stroke.released = true;
  if (anchorOverlay.hasPointerCapture(stroke.pointerId)) {
    anchorOverlay.releasePointerCapture(stroke.pointerId);
  }
}

function hideStrokePreview() {
  overlayContext.clearRect(0, 0, anchorOverlay.width, anchorOverlay.height);
  anchorFrame.hidden = true;
  refreshAnchorOverlay();
}

function clearActiveStroke(stroke) {
  activeStroke = undefined;
  clearTimeout(stroke.batchTimer);
  clearTimeout(stroke.replyTimer);
  releaseStrokePointer(stroke);
  hideStrokePreview();
}

function drawStroke(stroke) {
  const { width, height } = anchorOverlay;
  overlayContext.clearRect(0, 0, width, height);
  overlayContext.strokeStyle = stroke.mode === 'screen' ? '#ff82d7' : '#ffcb59';
  overlayContext.lineWidth = Math.max(2, width / 240);
  overlayContext.lineCap = 'round';
  overlayContext.lineJoin = 'round';
  overlayContext.beginPath();
  const [first, ...rest] = stroke.points;
  if (!rest.length) {
    overlayContext.fillStyle = overlayContext.strokeStyle;
    overlayContext.arc(first.u * width, first.v * height, overlayContext.lineWidth / 2, 0, 2 * Math.PI);
    overlayContext.fill();
    return;
  }
  overlayContext.moveTo(first.u * width, first.v * height);
  for (const point of rest) overlayContext.lineTo(point.u * width, point.v * height);
  overlayContext.stroke();
}

function pointerCoordinates(event) {
  const bounds = anchorOverlay.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return null;
  return {
    u: (event.clientX - bounds.left) / bounds.width,
    v: (event.clientY - bounds.top) / bounds.height,
  };
}

function insideVideo(point) {
  return point && point.u >= 0 && point.u <= 1 && point.v >= markerBottom && point.v <= 1;
}

function clipToVideo(previous, point) {
  function boundaryScale(from, to, min) {
    if (to < min) return (min - from) / (to - from);
    if (to > 1) return (1 - from) / (to - from);
    return 1;
  }
  const scale = Math.min(boundaryScale(previous.u, point.u, 0), boundaryScale(previous.v, point.v, markerBottom));
  const clamp = (value, min) => Math.max(min, Math.min(1, value));
  return {
    u: clamp(previous.u + (point.u - previous.u) * scale, 0),
    v: clamp(Math.fround(previous.v + (point.v - previous.v) * scale), markerBottom),
  };
}

function addStrokePoint(stroke, event, last = false) {
  const cursor = pointerCoordinates(event);
  if (!cursor || stroke.clippedAtVideoEdge) return;
  const outside = !insideVideo(cursor);
  const point = outside ? clipToVideo(stroke.lastInside, cursor) : cursor;
  if (outside) {
    stroke.clippedAtVideoEdge = true;
    const edge = cursor.v < markerBottom ? 'a la franja del marcador' : 'al borde del video';
    showAnchorStatus(`El trazo llegó ${edge}. Suelta para enviarlo.`, 'video_edge');
  } else {
    stroke.lastInside = point;
  }
  const previous = stroke.points.at(-1);
  const distance = Math.hypot((point.u - previous.u) * anchorOverlay.width, (point.v - previous.v) * anchorOverlay.height);
  if (distance < (last || outside ? 0.1 : 2)) return;
  const limit = last || outside ? maxStrokePoints : maxStrokePoints - 1;
  if (stroke.points.length >= limit) return;
  stroke.points.push(point);
  scheduleStrokeBatch(stroke);
}

function cancelActiveStroke(stroke) {
  if (!stroke.endSent && stroke.session.draw.readyState === 'open') {
    try {
      stroke.session.draw.send(JSON.stringify({ type: 'cancel', strokeId: stroke.id }));
    } catch {
      // The channel can close between the ready check and the send.
    }
  }
  clearActiveStroke(stroke);
}

function watchStroke(stroke, timeout, message, code) {
  clearTimeout(stroke.replyTimer);
  stroke.replyTimer = setTimeout(() => {
    if (activeStroke !== stroke) return;
    cancelActiveStroke(stroke);
    showAnchorStatus(message, code);
  }, timeout);
}

function sendStrokeMessage(stroke, message) {
  try {
    stroke.session.draw.send(JSON.stringify({ ...message, strokeId: stroke.id }));
    return true;
  } catch (error) {
    cancelActiveStroke(stroke);
    showAnchorStatus(`No se pudo enviar el trazo. ${error.message}`);
    return false;
  }
}

function scheduleStrokeBatch(stroke) {
  if (!stroke.acknowledged || stroke.batchTimer !== undefined || stroke.endSent) return;
  stroke.batchTimer = setTimeout(() => flushStrokeBatch(stroke), batchInterval);
}

function flushStrokeBatch(stroke) {
  clearTimeout(stroke.batchTimer);
  stroke.batchTimer = undefined;
  if (activeStroke !== stroke || !stroke.acknowledged || stroke.endSent) return;
  const points = stroke.points.slice(stroke.sentPoints, stroke.sentPoints + maxBatchPoints);
  if (points.length) {
    if (!sendStrokeMessage(stroke, { type: 'points', batch: ++stroke.batch, points })) return;
    stroke.sentPoints += points.length;
  }
  if (stroke.sentPoints < stroke.points.length) {
    scheduleStrokeBatch(stroke);
  } else if (stroke.released && sendStrokeMessage(stroke, { type: 'end' })) {
    stroke.endSent = true;
    watchStroke(stroke, replyTimeout, 'El visor todavía no confirmó que el trazo terminó.', 'annotation_timeout');
  }
}

function showAnchorTelemetry(id, data, message) {
  const output = document.getElementById(id);
  if (data) output.dataset.telemetry = data;
  else delete output.dataset.telemetry;
  output.textContent = message ? JSON.stringify(message, null, 2) : '—';
}

function finishPendingAnnotation(session) {
  clearTimeout(session.pendingAnnotation?.timer);
  session.pendingAnnotation = undefined;
}

function sendAnnotationCommand(session, type, status) {
  const pending = { action: type };
  try {
    session.draw.send(JSON.stringify({ type }));
    session.pendingAnnotation = pending;
    pending.timer = setTimeout(() => {
      finishPendingAnnotation(session);
      session.strokeCount = undefined;
      refreshAnnotationControls();
      showAnchorStatus('El visor todavía no confirmó la operación.', 'annotation_timeout');
    }, replyTimeout);
    refreshAnnotationControls();
    showAnchorStatus(status);
  } catch (error) {
    showAnchorStatus(`No se pudo enviar la operación. ${error.message}`);
  }
}

function showAnnotationRejection(message) {
  const code = message.error || message.reason;
  showAnchorStatus(annotationErrors.get(code) || `PICO rechazó la operación${code ? ` (${code})` : ''}.`, code || 'rejected');
}

function annotationMessage(session, data) {
  if (typeof data !== 'string') return;
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return;
  }
  const telemetryId = message?.type === 'beginAck' ? 'begin-ack' : message?.type;
  if (!annotationTelemetryTypes.includes(telemetryId)) return;
  showAnchorTelemetry(telemetryId, data, message);
  if (message.type === 'drawing-render') return;
  if (message.type === 'annotation-command' && session.pendingAnnotation?.action === message.action) {
    finishPendingAnnotation(session);
  }
  if (Number.isSafeInteger(message.strokeCount) && message.strokeCount >= 0) {
    session.strokeCount = message.strokeCount;
    if (session.room) session.room.strokeCount = message.strokeCount;
  }
  refreshAnnotationControls();

  const stroke = activeStroke;
  if (message.type === 'beginAck') {
    if (!stroke || stroke.id !== message.strokeId || stroke.acknowledged) return;
    if (!message.accepted) {
      clearActiveStroke(stroke);
      showAnnotationRejection(message);
      return;
    }
    stroke.acknowledged = true;
    watchStroke(stroke, strokeLifetime, annotationErrors.get('stroke_timeout'), 'stroke_timeout');
    if (!stroke.released && !stroke.clippedAtVideoEdge) {
      showAnchorStatus('Trazando en el visor. Suelta para terminar.', 'drawing');
    }
    flushStrokeBatch(stroke);
    return;
  }
  if (message.type === 'stroke-cancelled') {
    if (!stroke || stroke.id !== message.strokeId) return;
    clearActiveStroke(stroke);
    if (message.error === 'cancelled') showAnchorStatus('Trazo cancelado.');
    else showAnnotationRejection(message);
    return;
  }
  if ((message.type === 'anchor-result' || message.type === 'screen-result') && message.gestureId > 0) {
    if (stroke?.id !== message.gestureId) return;
    clearActiveStroke(stroke);
  }
  if (message.type === 'anchor-result') {
    if (message.accepted) {
      if (message.clipped) {
        showAnchorStatus('Trazo anclado. El segmento se cortó donde termina la superficie.', 'edge_clipped');
      } else {
        showAnchorStatus(`Trazo anclado en el cuadro ${message.frameId}.`, 'accepted');
      }
    } else {
      showAnnotationRejection(message);
    }
  }
  if (message.type === 'anchor-state') {
    if (Number.isFinite(message.positionOffsetM) && Number.isFinite(message.rotationOffsetDeg)) {
      show('anchor-pose', `${message.positionOffsetM.toFixed(2)} m · ${message.rotationOffsetDeg.toFixed(1)}°`);
    }
    if (Number.isFinite(message.maxErrorCm)) {
      const drift = Number.isFinite(message.worldDriftCm) ? ` · deriva ${message.worldDriftCm.toFixed(2)} cm` : '';
      show('anchor-error', `${message.maxErrorCm.toFixed(2)} cm${drift}`);
    }
  }
  if (message.type === 'screen-result') {
    if (message.accepted) showAnchorStatus('Trazo de pantalla confirmado.', 'accepted');
    else showAnnotationRejection(message);
  }
  if (message.type === 'screen-state' && Number.isFinite(message.maxScreenDriftUv)) {
    show('screen-drift', `${(message.maxScreenDriftUv * 100).toFixed(2)} %`);
  }
  if (message.type === 'annotation-command') {
    if (!message.accepted) showAnnotationRejection(message);
    else if (message.action === 'undo') showAnchorStatus('Último trazo deshecho.', 'undo_applied');
    else if (message.action === 'clear') showAnchorStatus('Trazos borrados.', 'clear_applied');
  }
}

anchoredMode.addEventListener('change', refreshModeHint);
screenMode.addEventListener('change', refreshModeHint);
for (const [button, type, status] of [
  [undoButton, 'undo', 'Deshaciendo el último trazo…'],
  [clearButton, 'clear', 'Borrando todos los trazos…'],
]) {
  button.addEventListener('click', () => {
    if (canEditAnnotations(currentSession)) sendAnnotationCommand(currentSession, type, status);
  });
}

videoStage.addEventListener('pointerdown', (event) => {
  if (event.target !== videoStage || !event.isPrimary || event.button !== 0) return;
  showAnchorStatus('Dibuja dentro de la imagen. Las bandas quedan fuera del video.', 'outside_video');
});

anchorOverlay.addEventListener('pointerdown', (event) => {
  if (!event.isPrimary || event.button !== 0 || activeStroke) return;
  const session = currentSession;
  if (!annotationChannelOpen(session) || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    showAnchorStatus('Esperando video y canal de dibujo.');
    return;
  }
  refreshAnchorOverlay();
  const point = pointerCoordinates(event);
  if (!insideVideo(point)) {
    const instruction = point?.v < markerBottom
      ? 'Dibuja debajo de la franja del marcador.'
      : 'Dibuja dentro de la imagen. Las bandas quedan fuera del video.';
    showAnchorStatus(instruction, 'outside_video');
    return;
  }
  if (session.pendingAnnotation) {
    showAnchorStatus('Esperando la confirmación del visor.');
    return;
  }
  const mode = screenMode.checked ? 'screen' : 'anchor';
  const { videoWidth, videoHeight } = video;
  let frameId;
  if (mode === 'anchor') {
    anchorFrame.width = videoWidth;
    anchorFrame.height = videoHeight;
    frameContext.drawImage(video, 0, 0, videoWidth, videoHeight);
    frameId = readFrameId(frameContext);
    if (frameId === null) {
      show('anchor-frame-id', '—');
      showAnchorStatus('El marcador del cuadro no es válido. Vuelve a dibujar sobre el video.', 'invalid_marker');
      return;
    }
  }

  event.preventDefault();
  anchorOverlay.width = videoWidth;
  anchorOverlay.height = videoHeight;
  anchorFrame.hidden = mode === 'screen';
  anchorOverlay.setPointerCapture(event.pointerId);
  const stroke = { id: ++nextStrokeId, session, mode, pointerId: event.pointerId, points: [point], lastInside: point, sentPoints: 1, batch: 0 };
  activeStroke = stroke;
  refreshAnnotationControls();
  show('anchor-frame-id', frameId ?? '—');
  drawStroke(stroke);
  if (!sendStrokeMessage(stroke, { type: 'begin', mode, ...(frameId !== undefined && { frameId }), point })) return;
  watchStroke(stroke, replyTimeout, 'El visor todavía no confirmó el inicio del trazo.', 'annotation_timeout');
  showAnchorStatus('Esperando que el visor reciba el primer punto.');
});

anchorOverlay.addEventListener('pointermove', (event) => {
  if (activeStroke?.pointerId !== event.pointerId || activeStroke.released) return;
  addStrokePoint(activeStroke, event);
  drawStroke(activeStroke);
});

anchorOverlay.addEventListener('pointerup', (event) => {
  const stroke = activeStroke;
  if (stroke?.pointerId !== event.pointerId || stroke.released) return;
  addStrokePoint(stroke, event, true);
  releaseStrokePointer(stroke);
  if (stroke.mode === 'anchor') hideStrokePreview();
  else refreshAnnotationControls();
  showAnchorStatus('Terminando el trazo en el visor…');
  flushStrokeBatch(stroke);
});

for (const eventName of ['pointercancel', 'lostpointercapture']) {
  anchorOverlay.addEventListener(eventName, (event) => {
    if (activeStroke?.pointerId !== event.pointerId || activeStroke.released) return;
    cancelActiveStroke(activeStroke);
    showAnchorStatus('Trazo cancelado.');
  });
}
video.addEventListener('resize', refreshAnchorOverlay);
video.addEventListener('loadeddata', refreshAnchorOverlay);
new ResizeObserver(refreshAnchorOverlay).observe(videoStage);

async function request(path, signal, method = 'GET', body, token) {
  const response = await fetch(path, {
    method,
    signal,
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || `HTTP ${response.status}`);
    error.code = result.error;
    error.status = response.status;
    throw error;
  }
  return result;
}

function waitForGathering(peer, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanUp();
      reject(new Error('ICE no terminó de reunir candidatos en 15 segundos.'));
    }, 15000);
    function cleanUp() {
      clearTimeout(timeout);
      peer.removeEventListener('icegatheringstatechange', onStateChange);
      signal?.removeEventListener('abort', onAbort);
    }
    function onAbort() {
      cleanUp();
      reject(signal.reason);
    }
    function onStateChange() {
      if (peer.iceGatheringState !== 'complete') return;
      cleanUp();
      resolve();
    }
    peer.addEventListener('icegatheringstatechange', onStateChange);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function stopSession(session) {
  session.abort.abort();
  clearInterval(session.statsTimer);
  clearInterval(session.pingTimer);
  finishPendingAnnotation(session);
  if (activeStroke?.session === session) cancelActiveStroke(activeStroke);
  session.micTrack?.stop();
  if (session.toneContext?.state !== 'closed') session.toneContext?.close().catch(() => {});
  session.peer.close();
}

function updateStates(session) {
  if (currentSession !== session) return;
  const { peer, draw } = session;
  show('connection', peer.connectionState);
  show('ice', `${peer.iceConnectionState} / ${peer.iceGatheringState}`);
  show('draw', draw.readyState);
  pingButton.disabled = Boolean(session.room) || draw.readyState !== 'open';
  if (activeStroke && !annotationChannelOpen(session)) {
    cancelActiveStroke(activeStroke);
    showAnchorStatus('Se interrumpió la conexión. Trazo cancelado.');
  }
  if (session.room && (['disconnected', 'failed', 'closed'].includes(peer.connectionState) || draw.readyState === 'closed')) {
    requestRoomRecovery(session.room, session.generation);
    return;
  }
  refreshAnchorOverlay();
  toneButton.disabled = Boolean(session.room) || peer.connectionState !== 'connected' || Boolean(session.micTrack || session.micPending || session.toneContext);
  if (session.room) return;
  if (peer.connectionState === 'connected') show('status', 'WebRTC conectado.');
  if (peer.connectionState === 'disconnected') show('status', 'WebRTC desconectado.');
  if (peer.connectionState === 'failed') show('status', 'Falló la conexión WebRTC.');
}

async function updateVideoStats(session) {
  const stats = await session.peer.getStats();
  if (currentSession !== session) return;
  for (const report of stats.values()) {
    if (report.type === 'inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) {
      show('frames', report.framesDecoded ?? 0);
    }
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      const pair = stats.get(report.selectedCandidatePairId);
      const local = stats.get(pair?.localCandidateId);
      const remote = stats.get(pair?.remoteCandidateId);
      if (local && remote) show('ice-pair', local.candidateType + ' ↔ ' + remote.candidateType + ' · ' + local.protocol);
    }
  }
  if (video.videoWidth && video.videoHeight) {
    show('dimensions', `${video.videoWidth} × ${video.videoHeight}`);
  }
}

async function waitForAnswer(session, generation) {
  const { signal } = session.abort;
  while (!signal.aborted) {
    const state = await request('/api/state', signal);
    if (state.generation !== generation) throw new Error('Otra pestaña reinició la prueba.');
    if (state.answer) {
      show('status', 'Respuesta de PICO recibida. Estableciendo WebRTC…');
      await session.peer.setRemoteDescription({ type: 'answer', sdp: state.answer });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function showError(session, error) {
  if (currentSession !== session || session.abort.signal.aborted) return;
  if (session.room) {
    if (isTerminalRoomError(error)) closeRoom(session.room, roomErrorMessage(error));
    else requestRoomRecovery(session.room, session.generation);
    return;
  }
  currentSession = undefined;
  stopSession(session);
  video.srcObject = null;
  micButton.disabled = true;
  toneButton.disabled = true;
  pingButton.disabled = true;
  show('status', `Error: ${error.message}`);
}

function createMediaSession(room, generation) {
  const peer = new RTCPeerConnection();
  const session = { peer, abort: new AbortController(), room, generation, strokeCount: room ? room.strokeCount : 0 };
  currentSession = session;
  peer.addTransceiver('video', { direction: 'recvonly' });
  session.audio = peer.addTransceiver('audio', { direction: 'sendonly' });
  const draw = peer.createDataChannel('draw');
  session.draw = draw;

  peer.addEventListener('track', (event) => {
    if (currentSession === session && event.track.kind === 'video') {
      video.srcObject = new MediaStream([event.track]);
      if (session.room) video.requestVideoFrameCallback(() => {
        if (currentSession !== session) return;
        session.firstFrame = true;
        refreshAnchorOverlay();
      });
    }
  });
  for (const name of ['connectionstatechange', 'iceconnectionstatechange', 'icegatheringstatechange']) {
    peer.addEventListener(name, () => updateStates(session));
  }
  draw.addEventListener('open', () => {
    if (currentSession !== session) return;
    updateStates(session);
    if (session.room) return;
    let remaining = 5;
    session.pingTimer = setInterval(() => {
      if (currentSession !== session || draw.readyState !== 'open' || remaining === 0) {
        clearInterval(session.pingTimer);
        return;
      }
      draw.send('ping');
      remaining -= 1;
    }, 500);
  });
  draw.addEventListener('close', () => updateStates(session));
  draw.addEventListener('message', (event) => {
    if (currentSession !== session) return;
    if (event.data === 'pong') {
      clearInterval(session.pingTimer);
      show('pong', `pong · ${new Date().toLocaleTimeString()}`);
      return;
    }
    annotationMessage(session, event.data);
  });
  updateStates(session);
  return session;
}

function startMediaStats(session) {
  session.statsTimer = setInterval(() => {
    updateVideoStats(session).catch((error) => showError(session, error));
  }, 1000);
}

async function makeLocalOffer(session) {
  const { peer, abort } = session;
  await peer.setLocalDescription(await peer.createOffer());
  await waitForGathering(peer, abort.signal);
  return peer.localDescription.sdp;
}

function resetMediaDisplay() {
  micButton.disabled = true;
  toneButton.disabled = true;
  micButton.textContent = 'Activar micrófono';
  pingButton.disabled = true;
  video.srcObject = null;
  show('generation', '—');
  show('pong', '—');
  show('frames', '0');
  show('dimensions', '—');
  show('mic-status', 'Apagado');
  show('tone-status', '—');
  show('ice-pair', '—');
  show('anchor-frame-id', '—');
  show('anchor-pose', '—');
  show('anchor-error', '—');
  show('screen-drift', '—');
  for (const type of annotationTelemetryTypes) showAnchorTelemetry(type);
  refreshModeHint();
  showAnchorStatus('Esperando video y canal de dibujo.');
  refreshAnchorOverlay();
}

startButton.addEventListener('click', async () => {
  if (roomView) return;
  if (currentSession) {
    const previousSession = currentSession;
    currentSession = undefined;
    stopSession(previousSession);
  }
  startButton.disabled = true;
  resetMediaDisplay();
  show('status', 'Creando la oferta WebRTC…');

  let session;
  try {
    session = createMediaSession();
    const { signal } = session.abort;
    const { generation } = await request('/api/reset', signal, 'POST');
    show('generation', generation);
    const sdp = await makeLocalOffer(session);
    await request('/api/offer', signal, 'POST', { generation, sdp });

    micButton.disabled = false;
    show('status', 'Oferta publicada. Esperando respuesta de PICO…');
    startMediaStats(session);
    waitForAnswer(session, generation).catch((error) => showError(session, error));
  } catch (error) {
    if (session) showError(session, error);
    else show('status', `Error: ${error.message}`);
  } finally {
    startButton.disabled = false;
    startButton.textContent = 'Reiniciar prueba';
  }
});

async function setMicrophone(session, enabled) {
  if (currentSession !== session || session.micPending) return;
  micButton.disabled = true;
  session.micPending = true;
  if (session.room) session.room.micWanted = enabled;
  updateStates(session);
  let newTrack;
  try {
    if (!enabled && session.micTrack) {
      await session.audio.sender.replaceTrack(null);
      session.micTrack.stop();
      session.micTrack = undefined;
      if (currentSession === session) {
        show('mic-status', 'Apagado');
        micButton.textContent = 'Activar micrófono';
      }
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    [newTrack] = stream.getAudioTracks();
    if (currentSession !== session) return;
    await session.audio.sender.replaceTrack(newTrack);
    if (currentSession !== session) return;
    session.micTrack = newTrack;
    show('mic-status', 'Activo');
    micButton.textContent = 'Apagar micrófono';
  } catch (error) {
    if (currentSession === session) {
      if (session.room) session.room.micWanted = Boolean(session.micTrack);
      show('mic-status', session.room ? 'Sin acceso al micrófono. Revisa el permiso en Chrome.' : `Error: ${error.message}`);
    }
  } finally {
    session.micPending = false;
    if (session.micTrack !== newTrack) newTrack?.stop();
    if (currentSession === session) {
      micButton.disabled = false;
      updateStates(session);
    }
  }
}

micButton.addEventListener('click', () => {
  const session = currentSession;
  if (!session || session.room && !roomMediaReady(session)) return;
  void setMicrophone(session, !session.micTrack);
});

toneButton.addEventListener('click', async () => {
  const session = currentSession;
  if (roomView || !session || session.peer.connectionState !== 'connected' || session.micTrack || session.micPending || session.toneContext) return;
  micButton.disabled = true;
  toneButton.disabled = true;
  const context = new AudioContext();
  session.toneContext = context;
  let track;
  try {
    await context.resume();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const destination = context.createMediaStreamDestination();
    oscillator.frequency.value = 440;
    gain.gain.value = 0.08;
    oscillator.connect(gain).connect(destination);
    [track] = destination.stream.getAudioTracks();
    await session.audio.sender.replaceTrack(track);
    oscillator.start();
    const { signal } = session.abort;
    await new Promise((resolve) => {
      const finish = () => {
        signal.removeEventListener('abort', finish);
        resolve();
      };
      oscillator.onended = finish;
      signal.addEventListener('abort', finish, { once: true });
      oscillator.stop(context.currentTime + 1);
      if (signal.aborted) finish();
    });
    if (currentSession === session) show('tone-status', 'Enviado');
  } catch (error) {
    if (currentSession === session) show('tone-status', error.message);
  } finally {
    if (currentSession === session) {
      await session.audio.sender.replaceTrack(null).catch(() => {});
      micButton.disabled = false;
    }
    track?.stop();
    if (context.state !== 'closed') await context.close();
    session.toneContext = undefined;
    if (currentSession === session) updateStates(session);
  }
});

pingButton.addEventListener('click', () => {
  if (roomView) return;
  const draw = currentSession?.draw;
  if (draw?.readyState === 'open') {
    show('pong', 'Esperando pong…');
    draw.send('ping');
  }
});

const codePattern = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
const roomErrors = {
  invalid_code: 'Ingresa los seis caracteres del código del visor.',
  room_not_found: 'No encontramos esa sala. Revisa el código con el visor.',
  room_expired: 'El código venció. Pídele al visor que cree otra sala.',
  room_occupied: 'La sala ya tiene un experto. Pídele al visor que cree otra sala.',
  too_many_attempts: 'Hay demasiados intentos. Espera un momento y vuelve a probar.',
  room_ended: 'Sesión terminada. Ingresa el código de una nueva sala para volver.',
  invalid_token: 'Se perdió el acceso a la sala. Pídele al visor un código nuevo.',
};
const roomEndReasons = {
  left: roomErrors.room_ended,
  code_expired: roomErrors.room_expired,
  recovery_expired: 'Sesión terminada. La conexión no volvió a tiempo. Pide un código nuevo al visor.',
};

function roomErrorMessage(error) {
  return roomErrors[error.code] || 'No pudimos conectar con la sala. Revisa tu conexión e inténtalo de nuevo.';
}

function isTerminalRoomError(error) {
  return [401, 404, 410].includes(error.status);
}

function setRoomPhase(phase, message) {
  const status = document.getElementById('status');
  status.dataset.phase = phase;
  if (status.textContent !== message) status.textContent = message;
}

function roomMediaReady(session) {
  return annotationChannelOpen(session) && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
}

function refreshRoomStatus(room) {
  if (currentRoom !== room) return;
  const session = currentSession;
  const connected = session?.room === room && roomMediaReady(session);
  micButton.disabled = !connected || Boolean(session.micPending);
  if (connected) {
    room.recoverySince = undefined;
    setRoomPhase('connected', 'Conectado. El visor está compartiendo.');
    if (room.micWanted && !session.micTrack && !session.micPending && !session.restoredMic) {
      session.restoredMic = true;
      void setMicrophone(session, true);
    }
  } else if (room.recoverySince !== undefined || room.phase === 'reconnecting') {
    setRoomPhase('reconnecting', 'Reconectando con el visor…');
  } else if (room.sharing) {
    setRoomPhase('connecting', 'Conectando con el visor…');
  } else {
    setRoomPhase('waiting', 'Esperando al visor. El video empieza cuando el visor autorice compartir.');
  }
}

function roomRequest(room, action, fields, signal = room.abort.signal) {
  const url = `/api/rooms/${encodeURIComponent(room.code)}`;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  return action
    ? request(`${url}/action`, bounded, 'POST', { action, ...fields }, room.token)
    : request(url, bounded, 'GET', undefined, room.token);
}

function discardRoomMedia(room) {
  if (currentSession?.room === room) {
    const session = currentSession;
    currentSession = undefined;
    stopSession(session);
  }
  video.srcObject = null;
  hideStrokePreview();
  micButton.disabled = true;
  micButton.textContent = 'Activar micrófono';
  show('mic-status', room.micWanted ? 'En pausa durante la reconexión' : 'Apagado');
}

function toggleRoomView(active) {
  document.getElementById('room-entry').hidden = active;
  document.getElementById('room-active').hidden = !active;
  document.getElementById('session-controls').hidden = !active;
  document.getElementById('media-preview').hidden = !active;
  leaveButton.hidden = !active;
}

function closeRoom(room, message) {
  if (currentRoom !== room) return;
  currentRoom = undefined;
  room.abort.abort();
  discardRoomMedia(room);
  resetMediaDisplay();
  toggleRoomView(false);
  setRoomPhase('ended', message);
  roomCodeInput.focus();
}

function requestRoomRecovery(room, generation) {
  if (currentRoom !== room) return;
  room.recoverySince ??= performance.now();
  room.resumeFrom ??= generation;
  discardRoomMedia(room);
  refreshRoomStatus(room);
}

async function publishRoomOffer(session) {
  if (currentSession !== session || session.offerSent || session.sendingOffer || !session.localOffer) return;
  session.sendingOffer = true;
  try {
    await roomRequest(session.room, 'offer', { generation: session.generation, sdp: session.localOffer }, session.abort.signal);
    session.offerSent = true;
  } catch (error) {
    if (error.code === 'stale_generation' && currentSession === session) discardRoomMedia(session.room);
    else if (error.code !== 'media_not_ready') showError(session, error);
  } finally {
    session.sendingOffer = false;
  }
}

function startRoomMedia(room) {
  const session = createMediaSession(room, room.generation);
  startMediaStats(session);
  makeLocalOffer(session).then((sdp) => {
    session.localOffer = sdp;
    return publishRoomOffer(session);
  }).catch((error) => showError(session, error));
  return session;
}

function applyRoomState(room, state) {
  if (currentRoom !== room || room.generation > state.generation) return;
  if (state.phase === 'ended') {
    closeRoom(room, roomEndReasons[state.reason] || roomErrors.room_ended);
    return;
  }
  if (state.generation > room.generation) {
    if (currentSession?.room === room) room.recoverySince ??= performance.now();
    discardRoomMedia(room);
    room.resumeFrom = undefined;
  }
  room.generation = state.generation;
  room.phase = state.phase;
  room.sharing = state.sharing && state.hasExpert;
  show('generation', state.generation);
  if (state.phase === 'reconnecting') {
    room.recoverySince ??= performance.now();
    if (state.reason === 'heartbeat_timeout' && room.resumedGeneration !== state.generation) {
      requestRoomRecovery(room, state.generation);
      return;
    }
  } else {
    room.resumedGeneration = undefined;
  }
  if (!room.sharing && currentSession?.room === room) discardRoomMedia(room);
  if (room.sharing && room.resumeFrom === undefined) {
    const session = currentSession || startRoomMedia(room);
    if (session.localOffer && state.offer === session.localOffer) session.offerSent = true;
    if (!session.offerSent) void publishRoomOffer(session);
    if (state.answer && session.offerSent && !session.answerReceived) {
      session.answerReceived = true;
      session.peer.setRemoteDescription({ type: 'answer', sdp: state.answer }).catch((error) => showError(session, error));
    }
  }
  if (currentSession?.room === room) refreshAnchorOverlay();
  else refreshRoomStatus(room);
}

async function maintainRoom(room) {
  let nextHeartbeat = performance.now() + 5000;
  while (currentRoom === room) {
    try {
      const heartbeat = performance.now() >= nextHeartbeat || room.resumeFrom !== undefined;
      const state = await roomRequest(room, heartbeat ? 'heartbeat' : undefined);
      if (heartbeat) nextHeartbeat = performance.now() + 5000;
      applyRoomState(room, state);
      if (currentRoom === room && room.resumeFrom !== undefined) {
        const resumed = await roomRequest(room, 'resume', { generation: room.resumeFrom });
        room.resumeFrom = undefined;
        room.resumedGeneration = resumed.generation;
        applyRoomState(room, resumed);
      }
    } catch (error) {
      if (currentRoom !== room) return;
      if (isTerminalRoomError(error)) closeRoom(room, roomErrorMessage(error));
      else requestRoomRecovery(room, room.generation);
    }
    if (currentRoom === room && room.recoverySince !== undefined && performance.now() - room.recoverySince >= 30000) {
      closeRoom(room, roomEndReasons.recovery_expired);
    }
    if (currentRoom === room) await new Promise((resolve) => setTimeout(resolve, room.resumeFrom === undefined ? 300 : 1000));
  }
}

if (roomView) {
  document.body.dataset.view = 'room';
  document.title = 'Link VR · Sala de asistencia';
  show('page-title', 'Link VR · Sala de asistencia');
  roomCodeInput.value = (new URLSearchParams(window.location.search).get('code') || '').trim().toUpperCase();
  toggleRoomView(false);
  setRoomPhase('idle', 'Ingresa un código para unirte.');
  roomForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (currentRoom || joinButton.disabled) return;
    const code = roomCodeInput.value.trim().toUpperCase();
    roomCodeInput.value = code;
    if (!codePattern.test(code)) {
      setRoomPhase('error', roomErrors.invalid_code);
      roomCodeInput.focus();
      return;
    }
    joinButton.disabled = true;
    setRoomPhase('joining', 'Buscando la sala…');
    try {
      const { code: joinedCode, token, state } = await request('/api/rooms/join', AbortSignal.timeout(5000), 'POST', { code });
      const room = { code: joinedCode, token, abort: new AbortController(), generation: state.generation, strokeCount: 0 };
      currentRoom = room;
      show('room-code-label', joinedCode);
      resetMediaDisplay();
      toggleRoomView(true);
      room.sharing = false;
      refreshRoomStatus(room);
      void maintainRoom(room);
    } catch (error) {
      setRoomPhase('error', roomErrorMessage(error));
      roomCodeInput.focus();
    } finally {
      joinButton.disabled = false;
    }
  });
  leaveButton.addEventListener('click', async () => {
    const room = currentRoom;
    if (!room) return;
    closeRoom(room, roomErrors.room_ended);
    try {
      await roomRequest(room, 'leave', undefined, AbortSignal.timeout(3000));
    } catch (error) {
      if (!currentRoom && !isTerminalRoomError(error)) setRoomPhase('ended', 'Saliste de la sala. No se pudo avisar al visor.');
    }
  });
}

window.addEventListener('pagehide', () => {
  if (currentRoom) {
    currentRoom.abort.abort();
    currentRoom = undefined;
  }
  if (currentSession) {
    const session = currentSession;
    currentSession = undefined;
    stopSession(session);
  }
});
