'use strict';

const net = require('net');

const MAX_FILENAME_BYTES = 4096;
const MAX_SAFE_FILE_SIZE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SAFE_FILENAME_BYTES = 240;

function createTransferHeader(filename, fileSize) {
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new TypeError('Filename must be a non-empty string');
  }
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    throw new RangeError('File size must be a non-negative safe integer');
  }

  const filenameBuffer = Buffer.from(filename, 'utf8');
  if (filenameBuffer.length === 0 || filenameBuffer.length > MAX_FILENAME_BYTES) {
    throw new RangeError(`Filename must not exceed ${MAX_FILENAME_BYTES} bytes`);
  }

  const header = Buffer.allocUnsafe(4 + filenameBuffer.length + 8);
  header.writeUInt32BE(filenameBuffer.length, 0);
  filenameBuffer.copy(header, 4);
  header.writeBigUInt64BE(BigInt(fileSize), 4 + filenameBuffer.length);
  return header;
}

function parseTransferHeader(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError('Transfer header must be a Buffer');
  }
  if (buffer.length < 4) return null;

  const filenameLength = buffer.readUInt32BE(0);
  if (filenameLength === 0 || filenameLength > MAX_FILENAME_BYTES) {
    throw new RangeError('Invalid filename length in transfer header');
  }

  const headerLength = 4 + filenameLength + 8;
  if (buffer.length < headerLength) return null;

  let filename;
  try {
    filename = new TextDecoder('utf-8', { fatal: true })
      .decode(buffer.subarray(4, 4 + filenameLength));
  } catch {
    throw new Error('Filename is not valid UTF-8');
  }
  if (!filename) throw new Error('Filename cannot be empty');

  const sizeValue = buffer.readBigUInt64BE(4 + filenameLength);
  if (sizeValue > MAX_SAFE_FILE_SIZE) {
    throw new RangeError('Declared file size is too large');
  }

  return {
    filename,
    fileSize: Number(sizeValue),
    headerLength,
    payload: buffer.subarray(headerLength)
  };
}

function truncateUtf8(value, maxBytes) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;

  let result = '';
  for (const character of value) {
    if (Buffer.byteLength(result + character, 'utf8') > maxBytes) break;
    result += character;
  }
  return result;
}

function sanitizeFilename(filename) {
  const raw = String(filename ?? '');
  const parts = raw.split(/[\\/]/);
  const safeParts = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') continue;
    let safe = part.replace(/[<>:"\\/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
    if (!safe || safe === '.') safe = 'file';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(safe)) {
      safe = `_${safe}`;
    }
    safe = truncateUtf8(safe, MAX_SAFE_FILENAME_BYTES).replace(/[. ]+$/g, '');
    safeParts.push(safe || 'file');
  }
  return safeParts.join('/') || 'file';
}

function buildUniqueRelativePath(filename, suffix) {
  const safe = sanitizeFilename(filename);
  if (!Number.isInteger(suffix) || suffix <= 0) return safe;

  const slashIndex = safe.lastIndexOf('/');
  const dir = slashIndex >= 0 ? safe.slice(0, slashIndex) : '';
  const base = slashIndex >= 0 ? safe.slice(slashIndex + 1) : safe;
  const dotIndex = base.lastIndexOf('.');
  const hasExtension = dotIndex > 0;
  const stem = hasExtension ? base.slice(0, dotIndex) : base;
  const ext = hasExtension ? base.slice(dotIndex) : '';
  const nextBase = `${stem} (${suffix})${ext}`;
  return dir ? `${dir}/${nextBase}` : nextBase;
}

function normalizeRemoteAddress(address) {
  if (typeof address !== 'string') return null;
  if (address === '::1') return '127.0.0.1';
  if (address.startsWith('::ffff:')) address = address.slice(7);
  return net.isIP(address) === 4 ? address : null;
}

module.exports = {
  MAX_FILENAME_BYTES,
  createTransferHeader,
  parseTransferHeader,
  sanitizeFilename,
  buildUniqueRelativePath,
  normalizeRemoteAddress
};
