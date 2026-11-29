import type { ApiError, MessageDto } from '@chat/shared';
import { ApiRequestError } from '../api';

/**
 * Sends a file (+ optional comment and reply) as a new message. XHR rather than fetch, for upload
 * progress. Resolves with the stored message (it is also broadcast to the chat).
 */
export function uploadAttachment(
  chatId: number,
  input: { file: File; text: string; replyToId?: number },
  onProgress: (fraction: number) => void,
): Promise<MessageDto> {
  const form = new FormData();
  // Text fields first: the server reads the parts in order.
  form.append('text', input.text);
  if (input.replyToId) form.append('replyToId', String(input.replyToId));
  form.append('file', input.file, input.file.name || 'file');

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/chats/${chatId}/attachments`);
    xhr.withCredentials = true;
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status === 201) return resolve(xhr.response as MessageDto);
      const body = (xhr.response as ApiError | null) ?? { error: xhr.statusText || 'Upload failed' };
      reject(new ApiRequestError(xhr.status, body));
    };
    xhr.onerror = () =>
      reject(new ApiRequestError(0, { error: 'The upload failed. Check your connection.' }));
    xhr.send(form);
  });
}
