import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HttpResult } from '../core/types.js';

// longest ttl is 6h, so anything this old is dead weight
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface Cache {
  get(key: string): Promise<HttpResult | undefined>;
  set(key: string, value: HttpResult, ttlMs: number): Promise<void>;
}

interface Entry {
  exp: number;
  value: HttpResult;
}

// best effort: a broken cache shouldn't ever break a check
export class FileCache implements Cache {
  private pruned = false;

  constructor(private readonly dir: string = defaultCacheDir()) {}

  async get(key: string): Promise<HttpResult | undefined> {
    try {
      const e = JSON.parse(await readFile(this.file(key), 'utf8')) as Entry;
      return e.exp > Date.now() ? e.value : undefined;
    } catch {
      return undefined;
    }
  }

  async set(key: string, value: HttpResult, ttlMs: number): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
      const file = this.file(key);
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ exp: Date.now() + ttlMs, value } satisfies Entry));
      await rename(tmp, file); // so a concurrent reader never sees half a file
    } catch {
      // ignore
    }
    // once per process, in the background, so the cache dir can't grow forever
    if (!this.pruned) {
      this.pruned = true;
      void this.prune();
    }
  }

  /** deletes entries (and leftover temp files) older than a day. returns how many went. */
  async prune(now = Date.now()): Promise<number> {
    let removed = 0;
    try {
      for (const name of await readdir(this.dir)) {
        if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
        const path = join(this.dir, name);
        try {
          if (now - (await stat(path)).mtimeMs > MAX_AGE_MS) {
            await unlink(path);
            removed++;
          }
        } catch {
          // another process got there first
        }
      }
    } catch {
      // no cache dir yet
    }
    return removed;
  }

  private file(key: string): string {
    return join(this.dir, `${createHash('sha256').update(key).digest('hex')}.json`);
  }
}

export class MemoryCache implements Cache {
  private readonly map = new Map<string, Entry>();
  async get(key: string) {
    const e = this.map.get(key);
    return e && e.exp > Date.now() ? e.value : undefined;
  }
  async set(key: string, value: HttpResult, ttlMs: number) {
    this.map.set(key, { exp: Date.now() + ttlMs, value });
  }
}

export function defaultCacheDir(): string {
  if (process.env.TRUEORIGIN_CACHE_DIR) return process.env.TRUEORIGIN_CACHE_DIR;
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'trueorigin', 'cache');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'trueorigin');
}
