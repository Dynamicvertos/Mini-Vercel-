import crypto from 'node:crypto';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-insecure-jwt-secret-change-in-prod';
const RAW_ENC_KEY = process.env.ENCRYPTION_KEY || 'dev-insecure-encryption-key-32b!';

// Derive a deterministic 32-byte key for AES-256-GCM from ENCRYPTION_KEY
function getAesKey() {
  if (/^[0-9a-fA-F]{64}$/.test(RAW_ENC_KEY)) {
    return Buffer.from(RAW_ENC_KEY, 'hex');
  }
  return crypto.createHash('sha256').update(RAW_ENC_KEY).digest();
}

const AES_KEY = getAesKey();

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  const [salt, hexHash] = String(stored || '').split(':');
  if (!salt || !hexHash) return false;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64').toString('utf8');
}

export function signJwt(payload, expiresInSec = 86400 * 7) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify({ ...payload, iat: now, exp: now + expiresInSec }));
  const sig = base64UrlEncode(crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

export function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest()
  );
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(body));
    if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function encryptValue(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptValue(ciphertext) {
  const [ivHex, tagHex, dataHex] = String(ciphertext || '').split(':');
  if (!ivHex || !tagHex || !dataHex) return '';
  const decipher = crypto.createDecipheriv('aes-256-gcm', AES_KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function verifyGitHubSignature(rawBodyBuffer, signatureHeader, secret) {
  if (!signatureHeader || !secret || !rawBodyBuffer) return false;
  const expected =
    'sha256=' + crypto.createHmac('sha256', secret).update(rawBodyBuffer).digest('hex');
  const a = Buffer.from(String(signatureHeader));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function maskSecrets(text, envMap = {}) {
  let out = String(text ?? '');
  for (const val of Object.values(envMap)) {
    if (typeof val === 'string' && val.length >= 3) {
      out = out.split(val).join('***MASKED***');
    }
  }
  return out;
}

export function randomId(prefix = '') {
  return prefix + crypto.randomBytes(8).toString('hex');
}

export function randomSecret(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}
