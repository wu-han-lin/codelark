import { createConfigService } from '../../configuration/service.js';

export function sessionUsesConcise(sessionId: string): boolean {
  return createConfigService({ migrate: false }).get('session.concise', { kind: 'session', sessionId }) !== false;
}
