// The public bridge always returns { status, body }. Only the private Tauri
// transport and the sidecar negotiate compression on these large reads.
const usageReads = new Set([
  '/functions/tud-usage-dataset',
  '/functions/tud-usage-report',
  '/functions/tud-session-activity',
]);

export function isUsageTransfer(path: string, method = 'GET'): boolean {
  return method.toUpperCase() === 'GET' && usageReads.has(path.split('?')[0]);
}

export interface UsageReply {
  status: number;
  body: unknown;
  encoding?: 'gzip';
}

export async function decodeUsageReply(reply: UsageReply): Promise<UsageReply> {
  if (reply.encoding !== 'gzip') return reply;
  if (typeof reply.body !== 'string') throw new Error('Invalid compressed usage response');
  const binary = atob(reply.body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return { status: reply.status, body: await new Response(stream).json() };
}
