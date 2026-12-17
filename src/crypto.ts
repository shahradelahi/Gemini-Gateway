import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { safeChmod } from './paths.js';

export const MASTER_KEY_ENV = 'GEMINI_GATEWAY_MASTER_KEY';

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const PAYLOAD_VERSION = 'v1';

function assertMasterKeyLength(masterKey: Buffer): void {
  if (masterKey.length !== KEY_LENGTH) {
    throw new Error(`Master key must be ${KEY_LENGTH} bytes (got ${masterKey.length})`);
  }
}

export function parseMasterKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Master key cannot be empty');
  }

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (/^[A-Za-z0-9+/]{43}=?$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_LENGTH) {
      return decoded;
    }
  }

  return createHash('sha256').update(`gemini-gateway:master-key:v1:${trimmed}`, 'utf8').digest();
}

function readHexMasterKeyFile(masterKeyPath: string): Buffer {
  const raw = readFileSync(masterKeyPath, 'utf8').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`Invalid master key file format at ${masterKeyPath}`);
  }
  return Buffer.from(raw, 'hex');
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

export function loadOrCreateMasterKey(masterKeyPath: string): Buffer {
  const envValue = process.env[MASTER_KEY_ENV]?.trim();
  if (envValue) {
    return parseMasterKey(envValue);
  }

  try {
    return readHexMasterKeyFile(masterKeyPath);
  } catch (err) {
    if (!isErrnoException(err) || err.code !== 'ENOENT') {
      throw err;
    }
  }

  mkdirSync(path.dirname(masterKeyPath), { recursive: true, mode: 0o700 });
  const generated = randomBytes(KEY_LENGTH);

  try {
    writeFileSync(masterKeyPath, `${generated.toString('hex')}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    safeChmod(masterKeyPath, 0o600);
    return generated;
  } catch (err) {
    if (isErrnoException(err) && err.code === 'EEXIST') {
      return readHexMasterKeyFile(masterKeyPath);
    }
    throw err;
  }
}

export function encryptSecret(plaintext: string, masterKey: Buffer): string {
  assertMasterKeyLength(masterKey);

  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(AES_ALGORITHM, masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${PAYLOAD_VERSION}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string, masterKey: Buffer): string {
  assertMasterKeyLength(masterKey);

  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== PAYLOAD_VERSION) {
    throw new Error('Unsupported encrypted secret format');
  }

  const [, ivB64, tagB64, cipherB64] = parts;
  if (!ivB64 || !tagB64 || !cipherB64) {
    throw new Error('Malformed encrypted secret payload');
  }

  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(cipherB64, 'base64');

  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error('Invalid encrypted secret metadata length');
  }

  const decipher = createDecipheriv(AES_ALGORITHM, masterKey, iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function fingerprintKey(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

export function maskKey(apiKey: string): string {
  if (apiKey.length <= 8) {
    return '****';
  }
  return `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}`;
}

export function generateClientToken(): string {
  return `gw_${randomBytes(24).toString('base64url')}`;
}

export function generateAdminToken(): string {
  return randomBytes(32).toString('base64url');
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export function redactSecrets(text: string): string {
  return text
    .replaceAll(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replaceAll(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replaceAll(/\bgw_[0-9A-Za-z_-]{16,}/g, '[REDACTED]');
}
