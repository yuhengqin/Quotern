import { createHash } from 'node:crypto';

/** A stable, non-reversible local join key. Never use credentials as identity. */
export function accountReference(service: string, identity: string | readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([service, identity])).digest('hex');
}

/** Source-scoped reference for linking a local session without copying its ID into the queue. */
export function usageSessionReference(source: string, sessionId: string): string {
  return createHash('sha256').update(JSON.stringify([source, sessionId])).digest('hex');
}
