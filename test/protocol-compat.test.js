'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const {
  createTransferHeader,
  parseTransferHeader,
  sanitizeFilename
} = require('../transfer-utils');

test('TCP file transfer wire format matches Android big-endian header and streaming payload', async () => {
  const samplePayload = Buffer.from('Проверка передачи файла между ПК и Android 🚀', 'utf8');
  const rawFolderPath = 'Camera\\2026\\фото отчёт.txt';

  let receivedMeta = null;
  let receivedData = Buffer.alloc(0);

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let headerBuf = Buffer.alloc(0);
    let parsedHeader = null;

    socket.on('data', (chunk) => {
      if (!parsedHeader) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        parsedHeader = parseTransferHeader(headerBuf);
        if (!parsedHeader) return;
        receivedMeta = {
          filename: sanitizeFilename(parsedHeader.filename),
          fileSize: parsedHeader.fileSize
        };
        receivedData = Buffer.concat([receivedData, parsedHeader.payload]);
      } else {
        receivedData = Buffer.concat([receivedData, chunk]);
      }
    });

    socket.on('end', () => {
      assert.equal(receivedData.length, receivedMeta.fileSize);
      socket.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    await new Promise((resolve, reject) => {
      const client = net.createConnection({ host: '127.0.0.1', port }, () => {
        const header = createTransferHeader(rawFolderPath, samplePayload.length);
        client.write(header);
        client.end(samplePayload);
      });
      client.on('error', reject);
      client.on('close', (hadError) => (hadError ? reject(new Error('Socket error')) : resolve()));
    });

    assert.equal(receivedMeta.filename, 'Camera/2026/фото отчёт.txt');
    assert.equal(receivedMeta.fileSize, samplePayload.length);
    assert.deepEqual(receivedData, samplePayload);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Desktop Socket.IO v4 client and server interoperate with Android Engine.IO v4 WebSocket wire frames', async () => {
  // 1. Desktop socket.io-client connecting to Android-style Engine.IO v4 WebSocket server
  const androidSimServer = http.createServer();
  let chatReceivedOnAndroid = null;

  androidSimServer.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const sendWsText = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      sock.write(Buffer.concat([header, payload]));
    };

    sendWsText('0{"sid":"android-sid","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":32768}');

    sock.on('data', (chunk) => {
      let offset = 0;
      while (offset + 2 <= chunk.length) {
        const opcode = chunk[offset] & 0x0f;
        const masked = (chunk[offset + 1] & 0x80) !== 0;
        let len = chunk[offset + 1] & 0x7f;
        let pos = offset + 2;
        if (len === 126) {
          len = chunk.readUInt16BE(pos);
          pos += 2;
        }
        const mask = masked ? chunk.subarray(pos, pos + 4) : null;
        if (masked) pos += 4;
        if (pos + len > chunk.length) break;
        const body = Buffer.from(chunk.subarray(pos, pos + len));
        if (mask) {
          for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
        }
        offset = pos + len;
        if (opcode === 0x8) {
          sock.end();
          return;
        }
        if (opcode !== 0x1) continue;

        const msg = body.toString('utf8');
        if (msg.startsWith('40')) {
          sendWsText('40{"sid":"sio-android"}');
        } else if (msg.startsWith('42')) {
          const rest = msg.slice(2);
          const match = rest.match(/^(\d*)(\[[\s\S]*\])$/);
          if (!match) continue;
          const ackId = match[1];
          const arr = JSON.parse(match[2]);
          if (arr[0] === 'get-status' && ackId) {
            sendWsText(`43${ackId}${JSON.stringify([{ name: 'Pixel 8', ip: '192.168.1.77' }])}`);
          } else if (arr[0] === 'ping-check' && ackId) {
            sendWsText(`43${ackId}${JSON.stringify([arr[1]])}`);
          } else if (arr[0] === 'chat-message') {
            chatReceivedOnAndroid = arr[1];
          }
        }
      }
    });
  });

  await new Promise((resolve) => androidSimServer.listen(0, '127.0.0.1', resolve));
  const androidPort = androidSimServer.address().port;

  const desktopClient = io(`http://127.0.0.1:${androidPort}`, {
    transports: ['websocket', 'polling'],
    reconnection: false
  });

  try {
    await new Promise((resolve, reject) => {
      desktopClient.once('connect', resolve);
      desktopClient.once('connect_error', reject);
    });

    const status = await desktopClient.timeout(3000).emitWithAck('get-status');
    assert.equal(status.name, 'Pixel 8');

    const echoedTs = await desktopClient.timeout(3000).emitWithAck('ping-check', 1700001234);
    assert.equal(echoedTs, 1700001234);

    desktopClient.emit('chat-message', { senderName: 'Windows PC', text: 'Привет на телефон!', timestamp: 42 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(chatReceivedOnAndroid.text, 'Привет на телефон!');
  } finally {
    desktopClient.close();
    androidSimServer.closeAllConnections?.();
    await new Promise((resolve) => androidSimServer.close(resolve));
  }

  // 2. Android WebSocket client connecting to Desktop Socket.IO v4 Server
  const desktopHttp = http.createServer();
  const desktopIo = new Server(desktopHttp, { cors: { origin: false } });
  let chatReceivedOnDesktop = null;

  desktopIo.on('connection', (socket) => {
    socket.on('get-status', (cb) => cb({ name: 'Home PC', ip: '192.168.1.10' }));
    socket.on('chat-message', (msg) => {
      chatReceivedOnDesktop = msg;
    });
  });

  await new Promise((resolve) => desktopHttp.listen(0, '127.0.0.1', resolve));
  const desktopPort = desktopHttp.address().port;

  try {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${desktopPort}/socket.io/?EIO=4&transport=websocket`);
      ws.onerror = reject;
      ws.onmessage = (event) => {
        const text = String(event.data);
        if (text.startsWith('0')) {
          ws.send('40');
        } else if (text.startsWith('40')) {
          ws.send('427["get-status"]');
        } else if (text.startsWith('437')) {
          const parsed = JSON.parse(text.slice(3));
          assert.equal(parsed[0].name, 'Home PC');
          ws.send('42["chat-message",{"senderName":"Pixel 8","text":"Привет с телефона!","timestamp":99}]');
          setTimeout(() => {
            ws.close();
            resolve();
          }, 60);
        }
      };
    });

    assert.equal(chatReceivedOnDesktop.text, 'Привет с телефона!');
  } finally {
    await new Promise((resolve) => desktopIo.close(resolve));
  }
});
