'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_FILENAME_BYTES,
  createTransferHeader,
  parseTransferHeader,
  sanitizeFilename,
  buildUniqueRelativePath,
  normalizeRemoteAddress
} = require('../transfer-utils');

test('creates and parses a transfer header with an attached payload', () => {
  const header = createTransferHeader('отчёт.txt', 123456);
  const parsed = parseTransferHeader(Buffer.concat([header, Buffer.from('payload')]));

  assert.equal(parsed.filename, 'отчёт.txt');
  assert.equal(parsed.fileSize, 123456);
  assert.equal(parsed.payload.toString(), 'payload');
});

test('waits for a complete header', () => {
  const header = createTransferHeader('photo.jpg', 42);
  assert.equal(parseTransferHeader(header.subarray(0, 3)), null);
  assert.equal(parseTransferHeader(header.subarray(0, header.length - 1)), null);
});

test('rejects oversized and invalid transfer headers', () => {
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(MAX_FILENAME_BYTES + 1);
  assert.throws(() => parseTransferHeader(oversized), /filename length/i);

  const invalidUtf8 = Buffer.alloc(13);
  invalidUtf8.writeUInt32BE(1, 0);
  invalidUtf8[4] = 0xff;
  invalidUtf8.writeBigUInt64BE(0n, 5);
  assert.throws(() => parseTransferHeader(invalidUtf8), /UTF-8/);

  const unsafeSize = Buffer.alloc(13);
  unsafeSize.writeUInt32BE(1, 0);
  unsafeSize.write('f', 4);
  unsafeSize.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 5);
  assert.throws(() => parseTransferHeader(unsafeSize), /too large/i);

  assert.throws(() => createTransferHeader('file', -1), /file size/i);
});

test('sanitizes paths and names that are unsafe on common filesystems', () => {
  assert.equal(sanitizeFilename('../../secret.txt'), 'secret.txt');
  assert.equal(sanitizeFilename('..\\..\\secret.txt'), 'secret.txt');
  assert.equal(sanitizeFilename('bad:<name>?.txt'), 'bad__name__.txt');
  assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFilename('...'), 'file');
  assert.ok(Buffer.byteLength(sanitizeFilename('я'.repeat(500))) <= 240);
});

test('normalizes IPv4-mapped socket addresses', () => {
  assert.equal(normalizeRemoteAddress('::ffff:192.168.1.10'), '192.168.1.10');
  assert.equal(normalizeRemoteAddress('::1'), '127.0.0.1');
  assert.equal(normalizeRemoteAddress('192.168.1.10'), '192.168.1.10');
  assert.equal(normalizeRemoteAddress('not-an-ip'), null);
});

test('preserves nested folder paths when generating unique duplicate names', () => {
  assert.equal(buildUniqueRelativePath('Camera/2026/IMG_01.jpg', 0), 'Camera/2026/IMG_01.jpg');
  assert.equal(buildUniqueRelativePath('Camera/2026/IMG_01.jpg', 1), 'Camera/2026/IMG_01 (1).jpg');
  assert.equal(buildUniqueRelativePath('report.pdf', 2), 'report (2).pdf');
  assert.equal(buildUniqueRelativePath('Folder/README', 3), 'Folder/README (3)');
});
