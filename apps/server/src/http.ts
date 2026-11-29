import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';

/** Thrown from handlers; turned into `{ error, fields? }` JSON by the app's error handler. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Validates a request body with a zod schema; 400 with per-field messages on failure. */
export function parseBody<S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> {
  const result = schema.safeParse(req.body ?? {});
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || '_';
    fields[key] ??= issue.message;
  }
  throw new HttpError(400, 'Invalid request', fields);
}
