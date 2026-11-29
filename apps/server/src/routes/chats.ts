import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  historyQuerySchema,
  type ChatListResponse,
  type ChatMembersResponse,
  type HistoryResponse,
} from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { accessibleChats, canAccessChat, chatMembers } from '../chat/access.js';
import { loadHistory } from '../chat/messages.js';
import { HttpError } from '../http.js';

type ChatParams = { Params: { chatId: string } };
type ChatRequest = FastifyRequest<ChatParams>;

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  /** The `:chatId` param, if the user can access that chat; otherwise a 404. */
  async function accessibleChatId(req: ChatRequest): Promise<number> {
    const chatId = Number(req.params.chatId);
    // Unknown and inaccessible chats look the same, so ids can't be probed.
    if (
      !Number.isSafeInteger(chatId) ||
      chatId <= 0 ||
      !(await canAccessChat(db, req.auth!.user.id, chatId))
    ) {
      throw new HttpError(404, 'Chat not found');
    }
    return chatId;
  }

  app.get('/api/chats', { preHandler: requireAuth }, async (req): Promise<ChatListResponse> => {
    return { chats: await accessibleChats(db, req.auth!.user.id) };
  });

  app.get<ChatParams>(
    '/api/chats/:chatId/messages',
    { preHandler: requireAuth },
    async (req): Promise<HistoryResponse> => {
      const chatId = await accessibleChatId(req);
      const q = historyQuerySchema.safeParse(req.query);
      if (!q.success) throw new HttpError(400, q.error.issues[0]?.message ?? 'Invalid query');
      return loadHistory(db, chatId, q.data);
    },
  );

  app.get<ChatParams>(
    '/api/chats/:chatId/members',
    { preHandler: requireAuth },
    async (req): Promise<ChatMembersResponse> => {
      const chatId = await accessibleChatId(req);
      const now = Date.now();
      const members = await chatMembers(db, chatId);
      return { members: members.map((m) => ({ ...m, status: app.presence.status(m.id, now) })) };
    },
  );
}
