import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { UsageReply } from '../shared/usage-transfer';

export const MAX_FRAME = 64 * 1024 * 1024;
const compress = promisify(gzip);

/** Decline small or incompressible replies. The normal writer still checks the final frame. */
export async function encodeUsageJson(json: string): Promise<UsageReply | undefined> {
  if (json.length < 1024) return;
  const bytes = Buffer.byteLength(json);
  if (bytes >= MAX_FRAME) throw new Error('Desktop response is too large');
  const compressed = await compress(json, { level: 1 });
  if (4 * Math.ceil(compressed.length / 3) >= bytes) return;
  return { status: 200, encoding: 'gzip', body: compressed.toString('base64') };
}
