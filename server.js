'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Room, GameError } = require('./lib/room');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_BYTES = 64 * 1024;
const SSE_HEARTBEAT_MS = 15_000;
// Keep deadline-driven transitions (turn timeout, ready countdown, compare
// animation end, settlement end) within ~0.1s of their promised server time.
const TICK_MS = 100;
const POLL_TIMEOUT_MS = 25_000;
const SPECTATOR_IDLE_MS = 10 * 60 * 1000;
const MAX_SPECTATORS = 24;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

const STATIC_ROUTES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/styles.css', 'styles.css'],
  ['/favicon.svg', 'favicon.svg'],
]);

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizeCode(raw) {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function randomRoomCode() {
  let code = '';
  for (let i = 0; i < 4; i += 1) {
    code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function getLanUrls(port) {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return [...new Set(urls)];
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, '请求内容过大');
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求格式不正确');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求格式不正确');
  }
  return parsed;
}

function gameErrorStatus(error) {
  if (error.code === 'FORBIDDEN') return 403;
  if (error.code === 'NOT_FOUND') return 404;
  return 400;
}

function createGameServer(options = {}) {
  const rooms = new Map();
  // code -> Map(playerId -> Set(connection))
  const connections = new Map();
  // code -> Map(token -> spectator)
  const spectators = new Map();
  let connectionSeq = 0;
  let spectatorSeq = 0;
  let tickTimer = null;
  const pollTimeoutMs = options.pollTimeoutMs || POLL_TIMEOUT_MS;

  function cleanSpectatorName(rawName) {
    const cleaned = typeof rawName === 'string'
      ? rawName.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()
      : '';
    const chars = Array.from(cleaned).slice(0, 12);
    return chars.length > 0 ? chars.join('') : '旁观者';
  }

  function getSpectatorMap(code, create = false) {
    if (!spectators.has(code) && create) spectators.set(code, new Map());
    return spectators.get(code) || null;
  }

  function addSpectator(code, rawName) {
    const map = getSpectatorMap(code, true);
    if (map.size >= MAX_SPECTATORS) {
      throw new GameError('旁观人数已满，请稍后再试');
    }
    const spectator = {
      id: `watch-${spectatorSeq}`,
      token: crypto.randomBytes(18).toString('base64url'),
      name: cleanSpectatorName(rawName),
      score: 0,
      joinedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    spectatorSeq += 1;
    map.set(spectator.token, spectator);
    return spectator;
  }

  function findSpectator(code, token) {
    const map = spectators.get(code);
    if (!map || typeof token !== 'string') return null;
    return map.get(token) || null;
  }

  function removeSpectator(code, token) {
    const map = spectators.get(code);
    if (!map) return false;
    const removed = map.delete(token);
    if (map.size === 0) spectators.delete(code);
    return removed;
  }

  function listSpectators(code) {
    const map = spectators.get(code);
    if (!map) return [];
    return [...map.values()].map((spectator) => ({
      id: spectator.id,
      name: spectator.name,
    }));
  }

  function pruneSpectators(code, now) {
    const map = spectators.get(code);
    if (!map) return false;
    let changed = false;
    for (const [token, spectator] of map) {
      if (now - spectator.lastSeenAt > SPECTATOR_IDLE_MS) {
        map.delete(token);
        changed = true;
      }
    }
    if (map.size === 0) spectators.delete(code);
    return changed;
  }

  function playerViewer(player) {
    return { role: 'player', id: player.id, name: player.name, player };
  }

  function spectatorViewer(spectator) {
    return { role: 'spectator', id: spectator.id, name: spectator.name, spectator };
  }

  function resolveViewer(room, token) {
    const player = room.findByToken(token);
    if (player) return playerViewer(player);
    const spectator = findSpectator(room.code, token);
    if (spectator) return spectatorViewer(spectator);
    return null;
  }

  function stateForViewer(room, viewer) {
    const state = room.toState(viewer.id);
    state.viewerRole = viewer.role;
    state.viewerName = viewer.name;
    state.spectators = listSpectators(room.code);
    state.spectatorCount = state.spectators.length;
    return state;
  }

  function deleteRoom(code) {
    rooms.delete(code);
    spectators.delete(code);
    closeAllConnectionsForRoom(code);
  }

  function getConnectionMap(code) {
    if (!connections.has(code)) connections.set(code, new Map());
    return connections.get(code);
  }

  function closeConnection(conn, event) {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.pingTimer) clearInterval(conn.pingTimer);
    try {
      if (event) {
        conn.res.write(`event: ${event.name}\ndata: ${JSON.stringify(event.data)}\n\n`);
      }
    } catch {
      // The client may have already disappeared.
    }
    try {
      conn.res.end();
    } catch {
      // Ignore.
    }
  }

  function dropPlayerConnections(code, playerId, event) {
    const map = connections.get(code);
    if (!map) return;
    const set = map.get(playerId);
    if (!set) return;
    map.delete(playerId);
    for (const conn of [...set]) closeConnection(conn, event);
    if (map.size === 0) connections.delete(code);
  }

  function closeAllConnectionsForRoom(code) {
    const map = connections.get(code);
    if (!map) return;
    connections.delete(code);
    for (const set of map.values()) {
      for (const conn of [...set]) closeConnection(conn);
    }
  }

  function writeState(conn, room) {
    if (conn.closed) return;
    let state;
    try {
      const viewerPlayer = room.findPlayer(conn.playerId);
      if (!viewerPlayer) return;
      state = stateForViewer(room, playerViewer(viewerPlayer));
    } catch (error) {
      console.error('Failed to build state:', error);
      return;
    }
    try {
      conn.res.write(`data: ${JSON.stringify(state)}\n\n`);
    } catch {
      closeConnection(conn);
    }
  }

  function broadcast(code) {
    const room = rooms.get(code);
    if (!room) return;
    const map = connections.get(code);
    if (!map) return;
    for (const [playerId, set] of map) {
      if (!room.findPlayer(playerId)) continue;
      for (const conn of [...set]) writeState(conn, room);
    }
  }

  function addSseConnection(req, res, url) {
    const code = normalizeCode(url.searchParams.get('code'));
    const token = url.searchParams.get('token');
    const room = rooms.get(code);
    if (!room) {
      sendJson(res, 404, { ok: false, error: '房间不存在或已关闭' });
      return;
    }
    const player = room.findByToken(token);
    if (!player) {
      sendJson(res, 403, { ok: false, error: '席位已失效，请重新加入房间' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(': connected\n\n');

    const conn = {
      id: connectionSeq,
      res,
      code,
      playerId: player.id,
      closed: false,
      pingTimer: null,
    };
    connectionSeq += 1;

    const map = getConnectionMap(code);
    if (!map.has(player.id)) map.set(player.id, new Set());
    const playerConnections = map.get(player.id);
    playerConnections.add(conn);

    let changed = false;
    if (playerConnections.size === 1) {
      changed = room.setConnected(player.id, true);
    }

    conn.pingTimer = setInterval(() => {
      if (conn.closed) return;
      try {
        conn.res.write(': ping\n\n');
      } catch {
        closeConnection(conn);
      }
    }, SSE_HEARTBEAT_MS);

    res.on('close', () => {
      if (conn.closed) return;
      closeConnection(conn);
      const currentMap = connections.get(code);
      const set = currentMap ? currentMap.get(player.id) : null;
      if (set) {
        set.delete(conn);
        if (set.size === 0) {
          currentMap.delete(player.id);
          const currentRoom = rooms.get(code);
          if (currentRoom && currentRoom.findPlayer(player.id)) {
            if (currentRoom.setConnected(player.id, false)) broadcast(code);
          }
        }
        if (currentMap.size === 0) connections.delete(code);
      }
    });

    if (changed) broadcast(code);
    else writeState(conn, room);
  }

  function getOrCreateRoomId() {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const code = randomRoomCode();
      if (!rooms.has(code)) return code;
    }
    throw new Error('Unable to allocate a room code');
  }

  function cleanupEmptyRoom(code) {
    const room = rooms.get(code);
    if (!room) return;
    const spectatorMap = spectators.get(code);
    if (room.players.length === 0 && (!spectatorMap || spectatorMap.size === 0)) {
      deleteRoom(code);
    }
  }

  const api = {
    async create(body, res) {
      const code = getOrCreateRoomId();
      const room = new Room({ code, settings: body.settings, timings: options.timings });
      const player = room.addPlayer(body.name);
      rooms.set(code, room);
      sendJson(res, 200, {
        ok: true,
        code,
        token: player.token,
        playerId: player.id,
        role: 'player',
        state: stateForViewer(room, playerViewer(player)),
      });
    },

    async join(body, res) {
      const code = normalizeCode(body.code);
      const room = rooms.get(code);
      if (!room) throw new GameError('房间不存在，请检查房间号', 'NOT_FOUND');
      const player = room.addPlayer(body.name);
      broadcast(code);
      sendJson(res, 200, {
        ok: true,
        code,
        token: player.token,
        playerId: player.id,
        role: 'player',
        state: stateForViewer(room, playerViewer(player)),
      });
    },

    async resume(body, res) {
      const code = normalizeCode(body.code);
      const room = rooms.get(code);
      if (!room) throw new GameError('房间不存在或已关闭', 'NOT_FOUND');
      const viewer = resolveViewer(room, body.token);
      if (!viewer) throw new GameError('席位已失效，请重新加入房间', 'FORBIDDEN');
      if (viewer.role === 'spectator') viewer.spectator.lastSeenAt = Date.now();
      const response = {
        ok: true,
        code,
        token: viewer.role === 'player' ? viewer.player.token : viewer.spectator.token,
        role: viewer.role,
        state: stateForViewer(room, viewer),
      };
      if (viewer.role === 'player') response.playerId = viewer.player.id;
      else response.spectatorId = viewer.spectator.id;
      sendJson(res, 200, response);
    },

    async watch(body, res) {
      const code = normalizeCode(body.code);
      const room = rooms.get(code);
      if (!room) throw new GameError('房间不存在，请检查房间号', 'NOT_FOUND');
      const spectator = addSpectator(code, body.name);
      broadcast(code);
      sendJson(res, 200, {
        ok: true,
        code,
        token: spectator.token,
        spectatorId: spectator.id,
        role: 'spectator',
        state: stateForViewer(room, spectatorViewer(spectator)),
      });
    },

    async action(body, res) {
      const code = normalizeCode(body.code);
      const room = rooms.get(code);
      if (!room) throw new GameError('房间不存在或已关闭', 'NOT_FOUND');
      const viewer = resolveViewer(room, body.token);
      if (!viewer) throw new GameError('席位已失效，请重新加入房间', 'FORBIDDEN');
      const type = body.type;

      if (viewer.role === 'spectator') {
        if (type === 'leave') {
          removeSpectator(code, viewer.spectator.token);
          broadcast(code);
          cleanupEmptyRoom(code);
          sendJson(res, 200, { ok: true, left: true });
          return;
        }
        if (type !== 'takeSeat') {
          throw new GameError('旁观者只能观看；准备阶段可点击空座位入座', 'FORBIDDEN');
        }
        if (room.phase !== 'preparing') {
          throw new GameError('只有准备阶段可以入座');
        }
        const spectator = viewer.spectator;
        const seatedPlayer = room.addPlayer(spectator.name, {
          id: spectator.id,
          token: spectator.token,
          seat: body.seat,
          connected: true,
          score: spectator.score || 0,
          allowDuplicateName: true,
        });
        removeSpectator(code, spectator.token);
        broadcast(code);
        sendJson(res, 200, {
          ok: true,
          role: 'player',
          code,
          token: seatedPlayer.token,
          playerId: seatedPlayer.id,
          state: stateForViewer(room, playerViewer(seatedPlayer)),
        });
        return;
      }

      const player = viewer.player;

      if (type === 'leave') {
        room.leave(player.id);
        dropPlayerConnections(code, player.id, {
          name: 'left',
          data: { message: '你已离开房间' },
        });
        const roomStillExists = (rooms.get(code)?.players.length || 0) > 0;
        if (roomStillExists) broadcast(code);
        else cleanupEmptyRoom(code);
        sendJson(res, 200, { ok: true, left: true });
        return;
      }

      if (type === 'becomeSpectator') {
        if (room.phase !== 'preparing') {
          throw new GameError('只有准备阶段可以转为旁观');
        }
        const spectatorMap = getSpectatorMap(code, true);
        if (spectatorMap.size >= MAX_SPECTATORS) {
          throw new GameError('旁观人数已满，请稍后再试');
        }
        const previousScore = player.score;
        const removed = room.removePlayer(player.id, { byHost: false });
        dropPlayerConnections(code, player.id, {
          name: 'left',
          data: { message: '你已转为旁观' },
        });
        const spectator = {
          id: removed.id,
          token: removed.token,
          name: removed.name,
          score: previousScore,
          joinedAt: Date.now(),
          lastSeenAt: Date.now(),
        };
        spectatorMap.set(removed.token, spectator);
        broadcast(code);
        sendJson(res, 200, {
          ok: true,
          role: 'spectator',
          code,
          token: spectator.token,
          spectatorId: spectator.id,
          state: stateForViewer(room, spectatorViewer(spectator)),
        });
        return;
      }

      if (type === 'updateSettings' || type === 'setSettings') {
        room.updateSettings(player.id, body.settings || body);
      } else if (type === 'setBlindRounds') {
        room.setNextBlindRounds(player.id, body.rounds);
      } else if (type === 'startHand') {
        throw new GameError('无需手动开局：请点击“准备”，满足规则后会自动开始');
      } else if (type === 'startNewMatch' || type === 'newMatch') {
        room.startNewMatch(player.id);
        const spectatorMap = getSpectatorMap(code);
        if (spectatorMap) {
          for (const spectator of spectatorMap.values()) spectator.score = 0;
        }
      } else if (type === 'toggleReady') {
        room.toggleReady(player.id);
      } else if (type === 'takeSeat') {
        room.moveSeat(player.id, body.seat);
      } else if (type === 'kick') {
        const kicked = room.kick(player.id, body.playerId);
        dropPlayerConnections(code, kicked.id, {
          name: 'fatal',
          data: { message: '你已被房主移出房间' },
        });
      } else if (type === 'look') {
        room.look(player.id);
      } else if (type === 'call') {
        room.call(player.id);
      } else if (type === 'bet') {
        room.bet(player.id, body.level);
      } else if (type === 'fold') {
        room.fold(player.id);
      } else if (type === 'compare') {
        room.compare(player.id, body.targetId);
      } else {
        throw new GameError('未知操作');
      }

      broadcast(code);
      sendJson(res, 200, { ok: true, state: stateForViewer(room, playerViewer(player)) });
    },
  };

  async function handleApi(req, res, pathname) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }
    const handlers = {
      '/api/create': api.create,
      '/api/join': api.join,
      '/api/resume': api.resume,
      '/api/watch': api.watch,
      '/api/action': api.action,
    };
    const handler = handlers[pathname];
    if (!handler) {
      sendJson(res, 404, { ok: false, error: '接口不存在' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      await handler(body, res);
    } catch (error) {
      if (error instanceof GameError) {
        sendJson(res, gameErrorStatus(error), { ok: false, error: error.message });
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { ok: false, error: error.message });
        return;
      }
      console.error('API error:', error);
      sendJson(res, 500, { ok: false, error: '服务器开小差了，请稍后再试' });
    }
  }

  async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }

    if (pathname === '/robots.txt') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end('User-agent: *\nDisallow: /\n');
      return;
    }

    const filename = STATIC_ROUTES.get(pathname);
    if (!filename) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Not found');
      return;
    }

    try {
      const data = await fs.promises.readFile(path.join(PUBLIC_DIR, filename));
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[path.extname(filename)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        ...SECURITY_HEADERS,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(data);
    } catch (error) {
      console.error('Static error:', error);
      res.writeHead(500, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Failed to load file');
    }
  }

  function handleStateRequest(req, res, url) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }
    const code = normalizeCode(url.searchParams.get('code'));
    const token = url.searchParams.get('token');
    const room = rooms.get(code);
    if (!room) {
      sendJson(res, 404, { ok: false, error: '房间不存在或已关闭' });
      return;
    }
    const viewer = resolveViewer(room, token);
    if (!viewer) {
      sendJson(res, 403, { ok: false, error: '席位已失效，请重新加入房间' });
      return;
    }
    if (viewer.role === 'player') {
      const becameActive = room.markActive(viewer.player.id);
      if (becameActive) broadcast(code);
    } else {
      viewer.spectator.lastSeenAt = Date.now();
    }
    sendJson(res, 200, {
      ok: true,
      role: viewer.role,
      state: stateForViewer(room, viewer),
    });
  }

  async function requestHandler(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    const pathname = url.pathname;

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        rooms: rooms.size,
        now: Date.now(),
      });
      return;
    }

    if (pathname === '/api/state') {
      handleStateRequest(req, res, url);
      return;
    }

    if (pathname === '/api/stream' && req.method === 'GET') {
      addSseConnection(req, res, url);
      return;
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    await serveStatic(req, res, pathname);
  }

  const server = http.createServer((req, res) => {
    requestHandler(req, res).catch((error) => {
      console.error('Unhandled request error:', error);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: '服务器开小差了，请稍后再试' });
      } else {
        try {
          res.end();
        } catch {
          // Ignore.
        }
      }
    });
  });

  function tick() {
    const now = Date.now();
    for (const [code, room] of [...rooms.entries()]) {
      try {
        const spectatorsChanged = pruneSpectators(code, now);
        const spectatorMap = spectators.get(code);
        if (room.players.length === 0 && (!spectatorMap || spectatorMap.size === 0)) {
          deleteRoom(code);
          continue;
        }
        let presenceChanged = false;
        const sseForRoom = connections.get(code);
        for (const player of room.players) {
          if (!player.connected) continue;
          const hasSse = Boolean(
            sseForRoom
            && sseForRoom.get(player.id)
            && sseForRoom.get(player.id).size > 0,
          );
          if (hasSse) continue;
          if (now - player.lastSeenAt > pollTimeoutMs) {
            if (room.setConnected(player.id, false)) presenceChanged = true;
          }
        }
        const changed = room.tick(now);
        if (changed || presenceChanged || spectatorsChanged) broadcast(code);
        const hasConnections = connections.has(code);
        if (
          room.players.length > 0
          && (!spectators.get(code) || spectators.get(code).size === 0)
          && !hasConnections
          && room.players.every(
            (player) => !player.connected && player.lastSeenAt + ROOM_IDLE_MS < now,
          )
        ) {
          deleteRoom(code);
        }
      } catch (error) {
        console.error('Tick error:', error);
      }
    }
  }

  function start() {
    if (!tickTimer) {
      tickTimer = setInterval(tick, options.tickMs || TICK_MS);
      if (tickTimer.unref) tickTimer.unref();
    }
    return new Promise((resolve, reject) => {
      const port = options.port !== undefined ? options.port : PORT;
      const host = options.host || HOST;
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        const actualPort = typeof address === 'object' && address ? address.port : port;
        resolve({
          port: actualPort,
          urls: [
            `http://localhost:${actualPort}`,
            ...getLanUrls(actualPort),
          ],
        });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  function close() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    for (const code of [...connections.keys()]) closeAllConnectionsForRoom(code);
    for (const connMap of connections.values()) {
      for (const set of connMap.values()) {
        for (const conn of set) closeConnection(conn);
      }
    }
    connections.clear();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return { server, start, close, rooms, connections, api };
}

async function main() {
  const game = createGameServer();
  try {
    const info = await game.start();
    console.log('炸金花服务已启动');
    console.log(`本机地址: ${info.urls[0]}`);
    for (const url of info.urls.slice(1)) console.log(`局域网地址: ${url}`);
  } catch (error) {
    console.error('启动失败:', error);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  createGameServer,
  randomRoomCode,
};
