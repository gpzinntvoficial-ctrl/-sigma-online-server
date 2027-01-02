'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { createServer, safeName, validRoom } = require('../server');

test('safeName and validRoom normalize protocol-controlled text', () => {
  assert.equal(safeName('A|B\nC'), 'A_B_C');
  assert.equal(validRoom('Battle Royale/1'), 'Battle_Royale_1');
});

test('health route responds without exposing configuration values', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const body = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/health`, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', part => data += part); res.on('end', () => resolve({ status: res.statusCode, data }));
    }).on('error', reject);
  });
  assert.equal(body.status, 200);
  const json = JSON.parse(body.data);
  assert.equal(json.ok, true);
  assert.equal(json.service, 'sigma-online-server');
  assert.equal(json.authConfigured, false);
  assert.equal(json.protocol, 15);
});

test('online stats route exposes only the live connected player count', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const body = await new Promise((resolve, reject) => {
    http.get({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: '/stats/online',
      headers: { Origin: 'https://sigma-online-website-3xhs.onrender.com' }
    }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', part => data += part);
      res.on('end', () => resolve({ status: res.statusCode, data, cors: res.headers['access-control-allow-origin'], cache: res.headers['cache-control'] }));
    }).on('error', reject);
  });
  assert.equal(body.status, 200);
  assert.equal(body.cors, '*');
  assert.equal(body.cache, 'no-store');
  assert.equal(JSON.parse(body.data).online_players, 0);
});

test('launcher manifest route reports when no release has been published', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const body = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${server.address().port}/launcher/manifest.json`, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', part => data += part); res.on('end', () => resolve({ status: res.statusCode, data }));
    }).on('error', reject);
  });
  assert.equal(body.status, 503);
  assert.equal(JSON.parse(body.data).error, 'release_manifest_not_configured');
});

test('WebSocket route upgrades and rejects HELLO when auth is not configured', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const key = crypto.randomBytes(16).toString('base64');
  const client = net.createConnection({ host: '127.0.0.1', port });
  const chunks = [];
  client.on('data', chunk => chunks.push(chunk));
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  client.write(`GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(Buffer.concat(chunks).toString('latin1'), /101 Switching Protocols/);
  const text = Buffer.from('HELLO|1|invalid-token|Test');
  const mask = crypto.randomBytes(4); const frame = Buffer.alloc(2 + 4 + text.length);
  frame[0] = 0x81; frame[1] = 0x80 | text.length; mask.copy(frame, 2);
  for (let i = 0; i < text.length; i++) frame[6 + i] = text[i] ^ mask[i & 3];
  client.write(frame);
  await new Promise(resolve => setTimeout(resolve, 40));
  const received = Buffer.concat(chunks);
  assert.ok(received.includes(Buffer.from('AUTH_NOT_CONFIGURED')));
  client.destroy();
});

