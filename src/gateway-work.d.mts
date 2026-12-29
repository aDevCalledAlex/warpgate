import type { FastifyInstance, FastifyBaseLogger, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
export type GatewayWork = { id: number; name: string; startedAt: number };
export function trackGatewayHandlers<Logger extends FastifyBaseLogger>(app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, Logger>, isMutation?: (request: { method: string; url: string }) => boolean): {
  begin(name: string): () => boolean;
  isBusy(): boolean;
  snapshot(): GatewayWork[];
};
