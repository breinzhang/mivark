import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';

function decode(value) {
  const bytes = Buffer.from(value, 'base64');
  if (!value || bytes.toString('base64') !== value) throw new Error('Invalid updater base64.');
  return bytes;
}

function lines(value, count) {
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(decode(value));
  const rows = decoded.replace(/\r?\n$/, '').split(/\r?\n/);
  if (rows.length !== count) throw new Error('Invalid updater signature or public key format.');
  return rows;
}

export function decodePublicKey(pubkey) {
  const [, key] = lines(pubkey?.trim() ?? '', 2);
  const rawKey = decode(key);
  if (rawKey.length !== 42 || rawKey.subarray(0, 2).toString() !== 'Ed') {
    throw new Error('Invalid Minisign public key.');
  }
  return rawKey;
}

export function verifyReleaseSignature(data, pubkey, envelope, version, filename) {
  const rawKey = decodePublicKey(pubkey);
  const [, encodedSignature, trusted, encodedCommentSignature] = lines(envelope.trim(), 4);
  const rawSignature = decode(encodedSignature);
  const commentSignature = decode(encodedCommentSignature);
  const prefix = 'trusted comment: ';
  if (
    rawSignature.length !== 74 ||
    rawSignature.subarray(0, 2).toString() !== 'ED' ||
    !rawKey.subarray(2, 10).equals(rawSignature.subarray(2, 10)) ||
    !trusted.startsWith(prefix) ||
    commentSignature.length !== 64
  ) {
    throw new Error('Invalid Minisign structure or key ID.');
  }
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), rawKey.subarray(10)]),
    format: 'der',
    type: 'spki',
  });
  const signature = rawSignature.subarray(10);
  const comment = trusted.slice(prefix.length);
  if (
    !verify(null, createHash('blake2b512').update(data).digest(), publicKey, signature) ||
    !verify(null, Buffer.concat([signature, Buffer.from(comment)]), publicKey, commentSignature)
  ) {
    throw new Error('Updater signature verification failed for ' + filename + '.');
  }
  const fields = comment.split('\t');
  for (const [field, expected] of [
    ['version:', version],
    ['file:', filename],
  ]) {
    const values = fields.filter((value) => value.startsWith(field));
    if (values.length !== 1 || values[0] !== field + expected) {
      throw new Error('Unexpected signed ' + field + ' for ' + filename + '.');
    }
  }
}

export function verifyAsset(path, pubkey, version, filename) {
  const signature = readFileSync(path + '.sig', 'utf8').trim();
  verifyReleaseSignature(readFileSync(path), pubkey, signature, version, filename);
  return signature;
}
