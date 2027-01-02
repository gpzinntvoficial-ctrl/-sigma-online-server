'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 10000);
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://poylaxhdefignoouvmgn.supabase.co').replace(/\/$/, '');
const SUPABASE_PUBLIC_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const LAUNCHER_MANIFEST_URL = process.env.SIGMA_LAUNCHER_MANIFEST_URL || '';
const MAX_PLAYERS_PER_ROOM = 30;
const MAX_MESSAGE_BYTES = 8192;
const rooms = new Map();
const peersByUser = new Map();
let nextId = 0;

function safeName(value) {
  const name = String(value || 'Player').replace(/[|\r\n\u0000-\u001f]/g, '_').trim().slice(0, 24);
  return name || 'Player';
}

function validRoom(value) {
  const room = String(value || 'Training').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
  return room || 'Training';
}

function roomPeers(room) {
  return rooms.get(room) || new Set();
}

function send(peer, line) {
  if (!peer || peer.closed) return;
  const data = Buffer.from(String(line), 'utf8');
  const header = data.length < 126 ? Buffer.from([0x81, data.length]) : data.length < 65536
    ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
    : null;
  if (!header) return closePeer(peer, 1009, 'message too large');
  try { peer.socket.write(Buffer.concat([header, data])); } catch (_) { closePeer(peer, 1011, 'write failed'); }
}

function broadcast(room, line) {
  for (const peer of roomPeers(room)) send(peer, line);
}

function combat(peer) {
  return `COMBAT|${peer.id}|${peer.hp}|${peer.weapon}|${peer.ammo}|${peer.reserve}|${peer.alive ? 1 : 0}|${peer.room}`;
}

function removePeer(peer, endSocket = true) {
  if (!peer || peer.closed) return;
  peer.closed = true;
  if (peer.authenticated) {
    const group = roomPeers(peer.room);
    group.delete(peer);
    if (group.size === 0) rooms.delete(peer.room);
    if (peersByUser.get(peer.userId) === peer) peersByUser.delete(peer.userId);
    broadcast(peer.room, `LEFT|${peer.id}`);
  }
  if (endSocket) { try { peer.socket.end(); } catch (_) { /* already closed */ } }
}

function closePeer(peer, code, reason) {
  if (!peer || peer.closed) return;
  let frame;
  try {
    const body = Buffer.from(reason || '', 'utf8');
    const payload = Buffer.alloc(2 + Math.min(body.length, 120));
    payload.writeUInt16BE(code, 0);
    body.copy(payload, 2, 0, payload.length - 2);
    frame = Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
  } catch (_) { /* best effort */ }
  removePeer(peer, false);
  try { peer.socket.end(frame); } catch (_) { /* already closed */ }
}

async function validateAccessToken(token) {
  if (!SUPABASE_PUBLIC_KEY) throw new Error('AUTH_NOT_CONFIGURED');
  if (!token || token.length > 4096) throw new Error('INVALID_TOKEN');
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    method: 'GET',
    headers: { apikey: SUPABASE_PUBLIC_KEY, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error('INVALID_TOKEN');
  const user = await response.json();
  if (!user || typeof user.id !== 'string') throw new Error('INVALID_USER');
  return user;
}

function state(peer, x, y, z, yaw, motion) {
  return `STATE|${peer.id}|${x}|${y}|${z}|${yaw}|${motion}`;
}

function parseFloatSafe(text) {
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

const matches = new Map();
let roundId = 0;
function allocateRoom(peer) {
  if (matches.has(peer.room)) return peer.room;
  for (const [name,m] of matches) {
    if (!m.started && roomPeers(name).size < MAX_PLAYERS_PER_ROOM) return name;
  }
  const name = 'BattleRoyale-'+(++roundId);
  matches.set(name,{ bots:[], started:false, deadline:0, origin:null });
  return name;
}
function updateMatches(now) {
  for (const [room,m] of matches) {
    const humans = roomPeers(room);
    if (!humans.size) { matches.delete(room); continue; }
    const anchor = Array.from(humans).find(p=>p.hasMove && (!m.started || p.inMap));
    if (!anchor && !m.origin) continue;
    if (!m.origin) m.origin = {x:anchor.x,y:anchor.y,z:anchor.z};
    if (!m.started) {
      if (!m.deadline) m.deadline = now+29000;
      while (m.bots.length+humans.size>30) broadcast(room,'LEFT|'+m.bots.pop().id);
      while (m.bots.length+humans.size<30 && (now>=m.deadline-10000 || m.bots.length<Math.ceil((now-m.deadline+29250)/250))) {
        const i=m.bots.length;
        m.bots.push({id:'B'+room.slice(13)+'_'+i,room,hp:100,alive:true,weapon:'Pistol',ammo:12,reserve:48,hasMove:true});
        broadcast(room,combat(m.bots[i]));
      }
      const seconds=Math.ceil((m.deadline-now)/1000);
      if (seconds<=0) {
        m.started=true;
        m.origin=null;
        for(const p of humans) { p.hasMove=false; p.inMap=false; }
        for(const b of m.bots) b.hasMove=false;
        broadcast(room,'MATCHSTART|'+room+'|PVP_Paradise');
        continue;
      }
      if(seconds<=10) broadcast(room,'COUNTDOWN|'+room+'|'+seconds);
      else broadcast(room,'QUEUE|'+room+'|'+(humans.size+m.bots.length));
    }
    for(let i=0;i<m.bots.length;i++) {
      const b=m.bots[i];
      if (!b.alive) continue;
      const ring=i<6?0:i<16?1:2;
      const angle=(i-[0,6,16][ring])*2*Math.PI/[6,10,13][ring]+now*.00045*(ring===1?-1:1);
      const radius=(1.6+ring*1.6)*(m.started?2:1);
      const jump=(now+i*800)%6200/800;
      b.x=m.origin.x+Math.sin(angle)*radius;
      b.z=m.origin.z+Math.cos(angle)*radius;
      b.y=m.origin.y+(jump<1?3*jump*(1-jump):0);
      b.hasMove=true;
      broadcast(room,state(b,b.x.toFixed(2),b.y.toFixed(2),b.z.toFixed(2),(angle*180/Math.PI+(ring===1?-90:90))%360,jump<1?'jump':'walk'));
    }
  }
}

function processCommand(peer, line) {
  if (typeof line !== 'string' || line.length > 256 || /[\r\n\u0000]/.test(line)) return;
  const args = line.split('|');
  if (args[0] === 'PING' && args.length === 1) { send(peer, 'PONG'); return; }
  if (args[0] === 'ROOMS' && args.length === 1) {
    const counts = new Map([['Training', 0], ['BattleRoyale', 0]]);
    for (const [name, group] of rooms) counts.set(name, group.size);
    send(peer, `ROOMLIST|${Array.from(counts, ([name, count]) => `${name}:${count}`).join('|')}`);
    return;
  }
  if (args[0] === 'ROOM' && args.length === 2) {
    const requested=validRoom(args[1]);
    if(requested.startsWith('BattleRoyale-')) return;
    const room=requested==='BattleRoyale'?allocateRoom(peer):requested;
    const current = roomPeers(room);
    const already = peer.room === room;
    if (!already && current.size >= MAX_PLAYERS_PER_ROOM) { send(peer, `ROOMFULL|${room}`); return; }
    const old = peer.room;
    if (!already) {
      roomPeers(old).delete(peer);
      if (roomPeers(old).size === 0) rooms.delete(old);
      peer.room = room; peer.hasMove=false; peer.inMap=false;
      if (!rooms.has(room)) rooms.set(room, new Set());
      rooms.get(room).add(peer);
      broadcast(old, `LEFT|${peer.id}`);
    }
    send(peer, `ROOM|${room}|${peer.id}`);
    for (const other of roomPeers(room)) {
      if (other !== peer) send(peer, combat(other));
      if (other !== peer && other.hasMove) send(peer, state(other, other.x, other.y, other.z, other.yaw, other.motion));
    }
    if(matches.has(room)) {
      const m=matches.get(room);
      while(m.bots.length+roomPeers(room).size>30) broadcast(room,'LEFT|'+m.bots.pop().id);
      for(const bot of m.bots) send(peer,combat(bot));
    }
    broadcast(room, combat(peer));
    return;
  }
  const match=matches.get(peer.room);
  if (match && !match.started && args[0]==='WAITING' && args.length===5) {
    processCommand(peer,['MOVE',...args.slice(1),'idle'].join('|'));
    return;
  }
  if (match && args[0]==='MATCH' && args[1]==='PVP_Paradise' && match.started && !peer.inMap) {
    peer.inMap=true; peer.hasMove=false; return;
  }
  if(match && match.started && !peer.inMap) return;
  if (args[0] === 'MOVE' && args.length === 6) {
    const [x, y, z, yaw] = args.slice(1, 5).map(parseFloatSafe);
    const motion = args[5];
    if ([x, y, z, yaw].some(v => v === null) || Math.abs(x) > 5000 || Math.abs(z) > 5000 || y < -100 || y > 2000 || Math.abs(yaw) > 360) return;
    if (!['idle', 'walk', 'run', 'jump', 'crouch', 'aim', 'fire', 'reload'].includes(motion) || !peer.alive) return;
    const now = Date.now();
    if (peer.hasMove) {
      const dt = Math.max(0.016, Math.min(1, (now - peer.lastMove) / 1000));
      const distance = Math.hypot(x - peer.x, z - peer.z);
      if (distance > 8.5 * dt + 1.25 || Math.abs(y - peer.y) > 12 * dt + 1.75) return;
    }
    Object.assign(peer, { x, y, z, yaw, motion, hasMove: true, lastMove: now });
    broadcast(peer.room, state(peer, x, y, z, yaw, motion));
    return;
  }
  if (args[0] === 'EQUIP' && args.length === 2 && ['Pistol', 'Rifle', 'None'].includes(args[1])) {
    if (!peer.alive) return;
    peer.weapon = args[1];
    peer.ammo = args[1] === 'Pistol' ? 12 : args[1] === 'Rifle' ? 30 : 0;
    peer.reserve = args[1] === 'Pistol' ? 48 : args[1] === 'Rifle' ? 90 : 0;
    broadcast(peer.room, combat(peer));
    return;
  }
  if (args[0] === 'RELOAD' && args.length === 1 && peer.alive && peer.weapon !== 'None') {
    const cap = peer.weapon === 'Pistol' ? 12 : 30;
    const amount = Math.min(cap - peer.ammo, peer.reserve);
    if (amount > 0) { peer.ammo += amount; peer.reserve -= amount; broadcast(peer.room, combat(peer)); }
    return;
  }
  if (args[0] === 'FIRE' && args.length === 2) {
    const target = Array.from(roomPeers(peer.room)).concat(match?match.bots:[]).find(item => item.id === args[1] && item !== peer && item.alive);
    const now = Date.now();
    if (!peer.alive || peer.weapon === 'None' || peer.ammo < 1 || now - peer.lastFire < (peer.weapon === 'Pistol' ? 280 : 105) || !target || !peer.hasMove || !target.hasMove) return;
    const dx = target.x - peer.x, dy = (target.y + .9) - (peer.y + .9), dz = target.z - peer.z;
    const dist = Math.hypot(dx, dy, dz), yaw = peer.yaw * Math.PI / 180;
    const facing = (dx * Math.sin(yaw) + dz * Math.cos(yaw)) / Math.max(dist, .001);
    if (dist > 85 || dist < .5 || facing < .1) return;
    peer.lastFire = now; peer.ammo--;
    target.hp = Math.max(0, target.hp - (peer.weapon === 'Pistol' ? 25 : 18));
    if (!target.hp) target.alive = false;
    broadcast(peer.room, combat(peer));
    broadcast(peer.room, combat(target));
    broadcast(peer.room, `HIT|${peer.id}|${target.id}|${target.hp}|${target.alive ? 1 : 0}`);
    if (!target.alive) setTimeout(() => {
      if (target.closed) return;
      target.hp = 100; target.alive = true; target.hasMove = false;
      broadcast(target.room, `RESPAWN|${target.id}`); broadcast(target.room, combat(target));
    }, 3000).unref();
  }
}

function parseFrames(peer, chunk) {
  peer.buffer = Buffer.concat([peer.buffer, chunk]);
  while (peer.buffer.length >= 2) {
    const first = peer.buffer[0], second = peer.buffer[1];
    const opcode = first & 0x0f;
    let length = second & 0x7f, offset = 2;
    if (!(second & 0x80)) return closePeer(peer, 1002, 'masked client frame required');
    if (length === 126) { if (peer.buffer.length < 4) return; length = peer.buffer.readUInt16BE(2); offset = 4; }
    else if (length === 127) { if (peer.buffer.length < 10) return; const large = peer.buffer.readBigUInt64BE(2); if (large > BigInt(MAX_MESSAGE_BYTES)) return closePeer(peer, 1009, 'message too large'); length = Number(large); offset = 10; }
    if (length > MAX_MESSAGE_BYTES) return closePeer(peer, 1009, 'message too large');
    if (peer.buffer.length < offset + 4 + length) return;
    if (!(first & 0x80)) return closePeer(peer, 1003, 'fragmentation unsupported');
    const mask = peer.buffer.subarray(offset, offset + 4); offset += 4;
    const payload = Buffer.from(peer.buffer.subarray(offset, offset + length));
    peer.buffer = peer.buffer.subarray(offset + length);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    if (opcode === 0x8) { closePeer(peer, 1000, 'closed'); return; }
    if (opcode === 0x9) { peer.socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
    if (opcode === 0xA) continue; // heartbeat pong
    if (opcode !== 0x1) return closePeer(peer, 1003, 'text frames only');
    processCommand(peer, payload.toString('utf8'));
  }
}

function createServer() {
  const server = http.createServer(async (request, response) => {
    const pathname = request.url?.split('?')[0];
    if (pathname === '/stats/online') {
      response.setHeader('access-control-allow-origin', '*');
      response.setHeader('access-control-allow-methods', 'GET, OPTIONS');
      response.setHeader('cache-control', 'no-store');
      if (request.method === 'OPTIONS') {
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        response.end('{"error":"method_not_allowed"}');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ online_players: peersByUser.size }));
      return;
    }
    if (request.url?.split('?')[0] === '/auth/config') {
      const origin = request.headers.origin || '';
      const allowedOrigins = new Set(['https://oneshot-royale-game.onrender.com', 'http://localhost:8000', 'http://127.0.0.1:8000']);
      if (origin && !allowedOrigins.has(origin)) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end('{"error":"origin_not_allowed"}');
        return;
      }
      if (origin) response.setHeader('access-control-allow-origin', origin);
      response.setHeader('vary', 'Origin');
      response.setHeader('access-control-allow-methods', 'GET, OPTIONS');
      response.setHeader('access-control-allow-headers', 'Content-Type, Authorization, apikey');
      response.setHeader('cache-control', 'no-store');
      if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        response.end('{"error":"method_not_allowed"}');
        return;
      }
      if (!SUPABASE_PUBLIC_KEY) {
        response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        response.end('{"error":"auth_not_configured"}');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ url: SUPABASE_URL, publishableKey: SUPABASE_PUBLIC_KEY }));
      return;
    }
    if (request.method === 'GET' && (request.url === '/health' || request.url === '/health/')) {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: true, service: 'sigma-online-server', websocket: '/ws', authConfigured: Boolean(SUPABASE_PUBLIC_KEY), protocol: 15, matchmaking: 14, waitingReady: true, launcherManifestConfigured: Boolean(LAUNCHER_MANIFEST_URL) }));
      return;
    }
    if (request.method === 'GET' && request.url === '/launcher/manifest.json') {
      if (!LAUNCHER_MANIFEST_URL) {
        response.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end('{"error":"release_manifest_not_configured"}');
        return;
      }
      try {
        const target = new URL(LAUNCHER_MANIFEST_URL);
        if (target.protocol !== 'https:') throw new Error('HTTPS manifest source required');
        const upstream = await fetch(target, { signal: AbortSignal.timeout(10000) });
        if (!upstream.ok) throw new Error(`Manifest source returned ${upstream.status}`);
        const body = await upstream.text();
        if (body.length > 2_000_000) throw new Error('Manifest is too large');
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(body);
      } catch (_) {
        response.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end('{"error":"release_manifest_unavailable"}');
      }
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }); response.end('{"error":"not_found"}');
  });
  server.on('upgrade', (request, socket, head) => {
    const key = request.headers['sec-websocket-key'];
    if (request.url !== '/ws' || request.headers.upgrade?.toLowerCase() !== 'websocket' || request.headers['sec-websocket-version'] !== '13' || !key) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
    }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const peer = { socket, buffer: Buffer.alloc(0), closed: false, id: '', userId: '', name: '', room: 'Training', hp: 100, alive: true, weapon: 'Pistol', ammo: 12, reserve: 48, x: 0, y: 0, z: 0, yaw: 0, motion: 'idle', hasMove: false, lastMove: 0, lastFire: 0, authenticated: false };
    socket.on('data', chunk => {
      if (!peer.authenticated) {
        peer.buffer = Buffer.concat([peer.buffer, chunk]);
        let line;
        try { line = firstFrameText(peer); }
        catch (error) { closePeer(peer, 1002, error.message || 'invalid hello frame'); return; }
        if (line === null) return;
        peer.buffer = Buffer.alloc(0);
        authenticateHello(peer, line).catch(error => closePeer(peer, 1008, error.message));
      } else parseFrames(peer, chunk);
    });
    socket.on('close', () => removePeer(peer));
    socket.on('error', () => removePeer(peer));
    if (head && head.length) socket.unshift(head);
  });
  return server;
}

function firstFrameText(peer) {
  if (peer.buffer.length < 6) return null;
  const first = peer.buffer[0], second = peer.buffer[1];
  if ((first & 0x0f) !== 1 || !(second & 0x80)) throw new Error('HELLO_REQUIRED');
  let length = second & 0x7f, offset = 2;
  if (length === 126) { if (peer.buffer.length < 8) return null; length = peer.buffer.readUInt16BE(2); offset = 4; }
  if (length > MAX_MESSAGE_BYTES) throw new Error('MESSAGE_TOO_LARGE');
  if (peer.buffer.length < offset + 4 + length) return null;
  const mask = peer.buffer.subarray(offset, offset + 4); offset += 4;
  const payload = Buffer.from(peer.buffer.subarray(offset, offset + length));
  for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return payload.toString('utf8');
}

async function authenticateHello(peer, line) {
  const parts = String(line).split('|');
  if (parts.length < 4 || parts[0] !== 'HELLO' || parts[1] !== '1') throw new Error('HELLO_REQUIRED');
  const token = parts[2];
  const user = await validateAccessToken(token);
  if (peersByUser.has(user.id)) throw new Error('DUPLICATE_SESSION');
  peer.userId = user.id;
  peer.id = `P${String(++nextId).padStart(5, '0')}`;
  peer.name = safeName(parts[3] || user.user_metadata?.nickname || user.email?.split('@')[0]);
  peer.authenticated = true;
  if (!rooms.has(peer.room)) rooms.set(peer.room, new Set());
  rooms.get(peer.room).add(peer); peersByUser.set(peer.userId, peer);
  send(peer, `WELCOME|${peer.id}`);
  send(peer, combat(peer));
  for (const other of roomPeers(peer.room)) if (other !== peer) {
    send(other, `ROOM|${peer.room}|${peer.id}`);
    send(peer, combat(other));
    if (other.hasMove) send(peer, state(other, other.x, other.y, other.z, other.yaw, other.motion));
  }
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, '0.0.0.0', () => console.log(`Sigma Online WSS listening on 0.0.0.0:${PORT}`));
  setInterval(()=>updateMatches(Date.now()),250).unref();
  const heartbeat = setInterval(() => {
    for (const group of rooms.values()) for (const peer of group) {
      if (peer.socket.destroyed) removePeer(peer);
      else { try { peer.socket.write(Buffer.from([0x89, 0x00])); } catch (_) { removePeer(peer); } }
    }
  }, 25000);
  heartbeat.unref();
  process.on('SIGTERM', () => { clearInterval(heartbeat); for (const group of rooms.values()) for (const peer of Array.from(group)) closePeer(peer, 1001, 'server_restart'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
}

module.exports = { createServer, safeName, validRoom, processCommand, validateAccessToken };

