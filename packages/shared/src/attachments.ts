import { z } from 'zod';
import { MESSAGE_TEXT_MAX_BYTES, utf8Bytes } from './chat.js';

/** §3.4: any file up to 20 MB; images up to 3 MB. */
export const FILE_MAX_BYTES = 20 * 1024 * 1024;
export const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
/** Longest original file name we keep (longer ones are cut, keeping the extension). */
export const FILE_NAME_MAX_CHARS = 200;

/** An attachment is an image when its MIME type is `image/*` (see Assumptions in PLAN.md). */
export function isImageType(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith('image/');
}

/** "1.4 MB" style size. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Why a file of this size and type can't be sent, or null if it can. */
export function attachmentSizeError(size: number, mimeType: string): string | null {
  if (size === 0) return 'The file is empty';
  if (isImageType(mimeType) && size > IMAGE_MAX_BYTES) {
    return `Images can be at most ${formatBytes(IMAGE_MAX_BYTES)}`;
  }
  if (size > FILE_MAX_BYTES) return `Files can be at most ${formatBytes(FILE_MAX_BYTES)}`;
  return null;
}

/**
 * Text fields of POST /api/chats/:chatId/attachments (multipart/form-data, put before the `file`
 * part): `text` is the optional comment (the message text, may be empty), `replyToId` optional.
 */
export const attachmentFieldsSchema = z.object({
  text: z
    .string()
    .default('')
    .refine(
      (s) => utf8Bytes(s) <= MESSAGE_TEXT_MAX_BYTES,
      `Comment is longer than ${MESSAGE_TEXT_MAX_BYTES / 1024} KB`,
    ),
  replyToId: z.coerce.number().int().positive().optional(),
});

export interface AttachmentDto {
  id: number;
  /** Original file name (§2.6.3). */
  name: string;
  mimeType: string;
  size: number;
  isImage: boolean;
}

/** Download URL; `download` forces a save dialog (images are otherwise shown inline). */
export function attachmentUrl(id: number, download = false): string {
  return `/api/attachments/${id}${download ? '?download=1' : ''}`;
}
