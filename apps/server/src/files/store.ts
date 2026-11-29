import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const KEY = /^[0-9a-f]{32}$/;

/**
 * Attachment bytes on the local file system (§3.4). Files get random names (`storage_key`), so
 * nothing on disk comes from user input; the original name lives in the database.
 */
export class FileStore {
  constructor(readonly dir: string) {}

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private pathOf(key: string): string {
    if (!KEY.test(key)) throw new Error(`bad storage key: ${key}`);
    return path.join(this.dir, key);
  }

  /** Streams into a new file (written as `.part`, renamed when complete); returns its key and size. */
  async save(stream: Readable): Promise<{ key: string; size: number }> {
    const key = randomBytes(16).toString('hex');
    const final = this.pathOf(key);
    const part = `${final}.part`;
    try {
      await pipeline(stream, createWriteStream(part, { flags: 'wx' }));
      await rename(part, final);
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
    return { key, size: (await stat(final)).size };
  }

  /** Opens a stored file, or null if it is missing on disk. */
  async open(key: string): Promise<ReadStream | null> {
    const file = this.pathOf(key);
    try {
      await stat(file);
    } catch {
      return null;
    }
    return createReadStream(file);
  }

  /** Deletes stored files; missing ones are ignored. */
  async remove(keys: Iterable<string>): Promise<void> {
    await Promise.all([...keys].map((k) => rm(this.pathOf(k), { force: true })));
  }
}
