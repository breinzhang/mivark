import { createHash } from 'node:crypto';

// Test helper mirroring the backend token: hex SHA-256 of file bytes.
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}
