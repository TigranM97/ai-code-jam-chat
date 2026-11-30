import type { FastifyInstance } from 'fastify';
import type { XmppDashboard } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { HttpError } from '../http.js';

/** Site-admin screens (§6): the XMPP connection dashboard and federation statistics. */
export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/admin/xmpp', { preHandler: requireAuth }, async (req): Promise<XmppDashboard> => {
    if (!app.isAdmin(req.auth!.user.username)) throw new HttpError(403, 'Admins only');
    return app.xmpp?.dashboard() ?? { enabled: false };
  });
}

/** `ADMIN_USERNAMES="admin, alice"` → lower-cased set. */
export function parseAdmins(spec: string | undefined): Set<string> {
  return new Set(
    (spec ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}
