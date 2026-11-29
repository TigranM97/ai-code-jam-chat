import type { FastifyInstance } from 'fastify';
import fastifyMultipart from '@fastify/multipart';
import {
  DM_FROZEN_TEXT,
  FILE_MAX_BYTES,
  FILE_NAME_MAX_CHARS,
  attachmentFieldsSchema,
  attachmentSizeError,
  type MessageDto,
} from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { canAccessChat, postBlocker } from '../chat/access.js';
import { createMessage, type NewAttachment } from '../chat/messages.js';
import { HttpError } from '../http.js';
import { messageCreated } from '../realtime/io.js';

type ChatParams = { Params: { chatId: string } };
type AttachmentParams = { Params: { id: string }; Querystring: { download?: string } };

/** Image types browsers render safely inline; anything else (SVG included) is served as a download. */
const INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/** The original name without any path, control characters or excess length (keeps the extension). */
export function cleanFileName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let name = (raw.split(/[/\\]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if ([...name].length > FILE_NAME_MAX_CHARS) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name =
      [...name.slice(0, name.length - ext.length)].slice(0, FILE_NAME_MAX_CHARS - ext.length).join('') + ext;
  }
  return name || 'file';
}

function cleanMimeType(raw: string | undefined): string {
  const type = (raw ?? '').split(';')[0]!.trim().toLowerCase();
  return MIME.test(type) ? type : 'application/octet-stream';
}

/** RFC 6266 header with an ASCII fallback and the UTF-8 name. */
function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** §2.6: sending files and images with a message, and downloading them (members only). */
export async function attachmentRoutes(app: FastifyInstance): Promise<void> {
  const { db, files } = app;
  await app.register(fastifyMultipart, {
    // A bigger file is cut off at the limit (`truncated`) and refused; the rest is drained.
    throwFileSizeLimit: false,
    limits: { fileSize: FILE_MAX_BYTES, files: 1, fields: 4, fieldSize: 16 * 1024, parts: 5 },
  });

  /**
   * POST /api/chats/:chatId/attachments (multipart/form-data): optional `text` (the comment) and
   * `replyToId` fields, then one `file`. Stored and broadcast like any message → 201 MessageDto.
   */
  app.post<ChatParams>(
    '/api/chats/:chatId/attachments',
    { preHandler: requireAuth },
    async (req, reply): Promise<MessageDto> => {
      const me = req.auth!.user.id;
      const chatId = Number(req.params.chatId);
      if (!Number.isSafeInteger(chatId) || chatId <= 0) throw new HttpError(404, 'Chat not found');
      // Refuse early, before reading the upload.
      const blocker = await postBlocker(db, me, chatId);
      if (blocker === 'not_found') throw new HttpError(404, 'Chat not found');
      if (blocker) throw new HttpError(403, DM_FROZEN_TEXT[blocker]);

      const fields: Record<string, string> = {};
      let stored: (NewAttachment & { truncated: boolean }) | null = null;
      try {
        for await (const part of req.parts()) {
          if (part.type === 'field') {
            if (typeof part.value === 'string') fields[part.fieldname] = part.value;
            continue;
          }
          if (part.fieldname !== 'file' || stored) {
            part.file.resume(); // drain and ignore
            continue;
          }
          const { key, size } = await files.save(part.file);
          stored = {
            name: cleanFileName(part.filename),
            mimeType: cleanMimeType(part.mimetype),
            size,
            storageKey: key,
            truncated: part.file.truncated,
          };
        }
        if (!stored) throw new HttpError(400, 'Choose a file to send', { file: 'Choose a file to send' });
        const tooBig = stored.truncated
          ? attachmentSizeError(FILE_MAX_BYTES + 1, stored.mimeType)
          : attachmentSizeError(stored.size, stored.mimeType);
        if (tooBig) throw new HttpError(stored.size === 0 ? 400 : 413, tooBig, { file: tooBig });

        const parsed = attachmentFieldsSchema.safeParse(fields);
        if (!parsed.success) {
          const issue = parsed.error.issues[0]!;
          const field = String(issue.path[0] ?? '_');
          throw new HttpError(400, issue.message, { [field]: issue.message });
        }
        const { truncated: _, ...attachment } = stored;
        const res = await app.chatQueue.run(chatId, async () => {
          const created = await createMessage(db, { chatId, authorId: me, ...parsed.data, attachment });
          if (created.ok) messageCreated(app.io, created.data);
          return created;
        });
        if (!res.ok) throw new HttpError(res.error === 'Chat not found' ? 404 : 400, res.error);
        stored = null; // now owned by the message
        return reply.code(201).send(res.data);
      } finally {
        if (stored) await files.remove([stored.storageKey]);
      }
    },
  );

  /**
   * GET /api/attachments/:id[?download=1] — only for current members of the chat (§2.6.4); a
   * deleted message's file is gone. Unknown and forbidden look the same (404).
   */
  app.get<AttachmentParams>('/api/attachments/:id', { preHandler: requireAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const notFound = new HttpError(404, 'File not found');
    if (!Number.isSafeInteger(id) || id <= 0) throw notFound;
    const a = await db.attachment.findUnique({
      where: { id },
      select: {
        name: true,
        mimeType: true,
        size: true,
        storageKey: true,
        message: { select: { chatId: true } },
      },
    });
    if (!a || !(await canAccessChat(db, req.auth!.user.id, a.message.chatId))) throw notFound;
    const stream = await files.open(a.storageKey);
    if (!stream) throw notFound;
    const inline = req.query.download === undefined && INLINE_TYPES.has(a.mimeType);
    return (
      reply
        .header('Content-Type', inline ? a.mimeType : 'application/octet-stream')
        .header('Content-Length', a.size)
        .header('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', a.name))
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        // Revalidate every time: access ends the moment membership does.
        .header('Cache-Control', 'private, no-cache')
        .send(stream)
    );
  });
}
