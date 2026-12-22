import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { RoomError, RoomRegistry } from './rooms.mjs';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/room', ['index.html', 'text/html; charset=utf-8']],
  ['/client.js', ['client.js', 'text/javascript; charset=utf-8']],
]);
const productRoomRoute = /^\/api\/rooms\/([^/]+)(\/action)?$/;

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readDescription(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 128 * 1024) chunks.push(chunk);
  }
  if (size > 128 * 1024) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function readRoomBody(request) {
  const message = await readDescription(request);
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new RoomError(400, 'invalid_request');
  return message;
}

function bearer(request) {
  return /^Bearer ([\w-]+)$/i.exec(request.headers.authorization ?? '')?.[1];
}

export function createLinkVrServer({ rooms = new RoomRegistry() } = {}) {
  let session = { generation: 0, offer: null, answer: null };
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; style-src 'unsafe-inline'; frame-ancestors 'none'");

    const { host, origin } = request.headers;
    const port = server.address()?.port;
    if ((host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) || (origin && origin !== `http://${host}`)) {
      return json(response, 403, { error: 'local_origin_required' });
    }

    const route = `${request.method} ${request.url}`;
    try {
      switch (route) {
        case 'POST /api/rooms': {
          const message = await readRoomBody(request);
          if (Object.keys(message).length) throw new RoomError(400, 'invalid_request');
          return json(response, 201, rooms.create());
        }
        case 'POST /api/rooms/join': {
          const { code } = await readRoomBody(request);
          return json(response, 200, rooms.join(code, request.socket.remoteAddress));
        }
        case 'GET /api/state':
          return json(response, 200, session);
        case 'POST /api/reset':
          session = { generation: session.generation + 1, offer: null, answer: null };
          return json(response, 200, { generation: session.generation });
        case 'POST /api/offer':
        case 'POST /api/answer': {
          const message = await readDescription(request);
          if (!Number.isSafeInteger(message?.generation) || typeof message.sdp !== 'string' || !message.sdp.trim()) {
            return json(response, 400, { error: 'invalid_description' });
          }
          if (!session.generation || message.generation !== session.generation) {
            return json(response, 409, { error: 'stale_generation' });
          }
          const field = route === 'POST /api/offer' ? 'offer' : 'answer';
          if (field === 'answer' && !session.offer) {
            return json(response, 409, { error: 'offer_required' });
          }
          if (session[field] && session[field] !== message.sdp) {
            return json(response, 409, { error: `${field}_already_set` });
          }
          session[field] = message.sdp;
          return json(response, 200, { generation: session.generation });
        }
        default: {
          const roomMatch = productRoomRoute.exec(request.url);
          if (roomMatch?.[2] && request.method === 'POST') {
            const message = await readRoomBody(request);
            return json(response, 200, rooms.action(roomMatch[1], bearer(request), message));
          }
          if (roomMatch && !roomMatch[2] && request.method === 'GET') {
            return json(response, 200, rooms.get(roomMatch[1], bearer(request)));
          }
          const path = request.url.startsWith('/room?') ? '/room' : request.url;
          const file = request.method === 'GET' && staticFiles.get(path);
          if (!file) return json(response, 404, { error: 'not_found' });
          const [name, type] = file;
          const bytes = await readFile(new URL(name, import.meta.url));
          response.writeHead(200, { 'Content-Type': type });
          return response.end(bytes);
        }
      }
    } catch (error) {
      if (error instanceof RoomError) return json(response, error.status, { error: error.code });
      console.error(error);
      if (!response.headersSent) return json(response, 500, { error: 'server_error' });
      response.destroy();
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.LINKVR_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid LINKVR_PORT.');
  const server = createLinkVrServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Link VR · http://localhost:${server.address().port}`);
  });
}
