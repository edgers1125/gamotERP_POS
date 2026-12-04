// The GERPJX1 journal-export file format in Node (node:crypto) — the twin of the Kotlin writer in
// modules/pos-export/android/.../PosExportModule.kt. Byte layout: docs/claude/bir-readings.md "Journal export".
// Used by scripts/journal-export-decrypt.ts (the office tool) and scripts/journal-export-selftest.ts. Node only.
// Node typings are not part of the app's tsconfig (scripts declare what they use — see readings-selftest.ts).
declare const require: (id: string) => unknown;
export interface NodeBuf extends Uint8Array {
  toString(encoding?: string): string;
}
interface Hash {
  update(data: Uint8Array | string): Hash;
  digest(): NodeBuf;
}
interface CipherGcm {
  setAAD(aad: Uint8Array): CipherGcm;
  update(data: Uint8Array): NodeBuf;
  final(): NodeBuf;
  getAuthTag(): NodeBuf;
}
interface DecipherGcm {
  setAAD(aad: Uint8Array): DecipherGcm;
  setAuthTag(tag: Uint8Array): DecipherGcm;
  update(data: Uint8Array): NodeBuf;
  final(): NodeBuf;
}
export interface NodeCrypto {
  createHash(alg: string): Hash;
  createHmac(alg: string, key: Uint8Array): Hash;
  pbkdf2Sync(password: Uint8Array | string, salt: Uint8Array | string, iterations: number, keylen: number, digest: string): NodeBuf;
  randomBytes(n: number): NodeBuf;
  createCipheriv(alg: string, key: Uint8Array, iv: Uint8Array, opts: { authTagLength: number }): CipherGcm;
  createDecipheriv(alg: string, key: Uint8Array, iv: Uint8Array, opts: { authTagLength: number }): DecipherGcm;
}
interface BufferStatic {
  from(text: string, encoding: string): NodeBuf;
  from(bytes: Uint8Array): NodeBuf;
  byteLength(text: string, encoding: string): number;
}
export const nodeCrypto = require('node:crypto') as NodeCrypto;
export const NodeBuffer = (globalThis as unknown as { Buffer: BufferStatic }).Buffer;
const { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } = nodeCrypto;
const Buffer = NodeBuffer;

export const MAGIC = 'GERPJX1';
export const FORMAT_VERSION = 1;
const HEADER_FIXED = 48;
const TAG_BYTES = 16;

export interface ParsedHeader {
  version: number;
  iterations: number;
  salt: Uint8Array;
  iv: Uint8Array;
  chunkSize: number;
  manifestJson: string;
  /** Bytes 0 .. 48 + N (fixed header + plaintext manifest). */
  headerBytes: Uint8Array;
  bodyOffset: number;
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Uint8Array {
  return new Uint8Array(pbkdf2Sync(Buffer.from(passphrase, 'utf8'), salt, iterations, 32, 'sha256'));
}

function chunkNonce(iv: Uint8Array, index: number): Uint8Array {
  const n = Uint8Array.from(iv);
  const c = u32(index);
  for (let k = 0; k < 4; k++) n[8 + k] = n[8 + k]! ^ c[k]!;
  return n;
}

function chunkAad(headerHash: Uint8Array, index: number, final: boolean): Uint8Array {
  return concat([headerHash, u32(index), Uint8Array.of(final ? 1 : 0)]);
}

/** Encrypts exactly as the Kotlin writer does (the self-test proves the spec; salt / iv injectable for vectors). */
export function encryptExport(
  passphrase: string,
  manifestJson: string,
  plaintext: string,
  opts: { iterations: number; chunkSize: number; salt?: Uint8Array; iv?: Uint8Array },
): Uint8Array {
  const salt = opts.salt ?? new Uint8Array(randomBytes(16));
  const iv = opts.iv ?? new Uint8Array(randomBytes(12));
  const manifest = new Uint8Array(Buffer.from(manifestJson, 'utf8'));
  const header = concat([
    new Uint8Array(Buffer.from(MAGIC, 'ascii')),
    Uint8Array.of(FORMAT_VERSION),
    u32(opts.iterations),
    salt,
    iv,
    u32(opts.chunkSize),
    u32(manifest.length),
    manifest,
  ]);
  const headerHash = new Uint8Array(createHash('sha256').update(header).digest());
  const key = deriveKey(passphrase, salt, opts.iterations);
  const body = new Uint8Array(Buffer.from(plaintext, 'utf8'));
  const parts: Uint8Array[] = [header];
  // Same chunking as Kotlin: full chunks while more data follows; the last (possibly empty) chunk is final.
  let pos = 0;
  let index = 0;
  for (;;) {
    const remaining = body.length - pos;
    const final = remaining <= opts.chunkSize;
    const piece = body.subarray(pos, pos + Math.min(remaining, opts.chunkSize));
    const cipher = createCipheriv('aes-256-gcm', key, chunkNonce(iv, index), { authTagLength: TAG_BYTES });
    cipher.setAAD(chunkAad(headerHash, index, final));
    const sealed = concat([new Uint8Array(cipher.update(piece)), new Uint8Array(cipher.final()), new Uint8Array(cipher.getAuthTag())]);
    parts.push(u32(sealed.length), sealed);
    pos += piece.length;
    index++;
    if (final) break;
  }
  return concat(parts);
}

/** Reads the plaintext header + manifest (no passphrase needed). Throws on a file that isn't GERPJX1. */
export function parseHeader(file: Uint8Array): ParsedHeader {
  if (file.length < HEADER_FIXED) throw new Error('Not a GamotERP journal export (file too short).');
  const magic = Buffer.from(file.subarray(0, 7)).toString('ascii');
  if (magic !== MAGIC) throw new Error('Not a GamotERP journal export (wrong magic).');
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const version = file[7]!;
  if (version !== FORMAT_VERSION) throw new Error(`Unsupported export version ${version}.`);
  const iterations = dv.getUint32(8, false);
  const salt = file.subarray(12, 28);
  const iv = file.subarray(28, 40);
  const chunkSize = dv.getUint32(40, false);
  const n = dv.getUint32(44, false);
  if (HEADER_FIXED + n > file.length) throw new Error('The file is truncated (manifest).');
  const manifestJson = Buffer.from(file.subarray(HEADER_FIXED, HEADER_FIXED + n)).toString('utf8');
  return { version, iterations, salt, iv, chunkSize, manifestJson, headerBytes: file.subarray(0, HEADER_FIXED + n), bodyOffset: HEADER_FIXED + n };
}

/** Decrypts the body. Throws "wrong passphrase or damaged file" on any authentication failure, and on truncation. */
export function decryptExport(file: Uint8Array, passphrase: string): { header: ParsedHeader; plaintext: string } {
  const header = parseHeader(file);
  const headerHash = new Uint8Array(createHash('sha256').update(header.headerBytes).digest());
  const key = deriveKey(passphrase, header.salt, header.iterations);
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const out: Uint8Array[] = [];
  let pos = header.bodyOffset;
  let index = 0;
  let sawFinal = false;
  while (pos < file.length) {
    if (sawFinal) throw new Error('Data after the final chunk — damaged file.');
    if (pos + 4 > file.length) throw new Error('The file is truncated (chunk length).');
    const len = dv.getUint32(pos, false);
    pos += 4;
    if (len < TAG_BYTES || len > header.chunkSize + TAG_BYTES || pos + len > file.length) throw new Error('The file is truncated or damaged (chunk).');
    const sealed = file.subarray(pos, pos + len);
    pos += len;
    // The final flag isn't stored: a chunk is final iff nothing follows it — try that, authenticate, else fail.
    const final = pos === file.length;
    const decipher = createDecipheriv('aes-256-gcm', key, chunkNonce(header.iv, index), { authTagLength: TAG_BYTES });
    decipher.setAAD(chunkAad(headerHash, index, final));
    decipher.setAuthTag(sealed.subarray(len - TAG_BYTES));
    try {
      out.push(new Uint8Array(decipher.update(sealed.subarray(0, len - TAG_BYTES))), new Uint8Array(decipher.final()));
    } catch {
      throw new Error(
        index === 0 ? 'Wrong passphrase, or the file (or its manifest) was changed.' : `Chunk ${index} does not authenticate — the file was changed or truncated.`,
      );
    }
    if (final) sawFinal = true;
    index++;
  }
  if (!sawFinal) throw new Error('The file is truncated (no final chunk).');
  return { header, plaintext: Buffer.from(concat(out)).toString('utf8') };
}
