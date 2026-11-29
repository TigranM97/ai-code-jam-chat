import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from '../http.js';

/** preHandler for routes that need a signed-in user; `req.auth` is non-null afterwards. */
export async function requireAuth(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (!req.auth) throw new HttpError(401, 'Not signed in');
}
