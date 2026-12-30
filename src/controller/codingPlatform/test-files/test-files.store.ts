// Test files in S3: the existing private bucket (S3_BUCKET_NAME), prefix
// coding-tests/blobs/, one gzipped object per cleaned file, named by the
// SHA-256 of its content. An object never changes after it is written, so
// identical files are stored once and caches never go stale.
//
// Reading a file at judge time goes: memory cache (TestFilesService) ->
// local-disk cache (here) -> S3. The disk cache survives app restarts and
// keeps files the memory cache had to drop, so S3 is read rarely.

import { Injectable, Logger } from '@nestjs/common';
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { promises as fs } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';
import { testFilesConfig } from './test-files.config';
import { sha256Hex } from './test-files.format';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const BLOB_PREFIX = 'coding-tests/blobs/';

export const blobKey = (sha256: string) => `${BLOB_PREFIX}${sha256}.gz`;

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Gzipped test files on the server's own disk, bounded by bytes: when over
 * the limit, the least recently read files are deleted. Only a cache: every
 * error is ignored and the caller falls back to S3.
 */
export class DiskCache {
  private totalBytes: number | null = null; // unknown until the folder is scanned
  private evicting: Promise<void> | null = null;

  constructor(
    private readonly dir: string,
    private readonly maxBytes: number,
  ) {}

  get enabled(): boolean {
    return this.maxBytes > 0;
  }

  private file(sha256: string): string {
    return path.join(this.dir, `${sha256}.gz`);
  }

  async read(sha256: string): Promise<Buffer | null> {
    if (!this.enabled || !SHA256_RE.test(sha256)) return null;
    try {
      const data = await fs.readFile(this.file(sha256));
      const now = new Date();
      fs.utimes(this.file(sha256), now, now).catch(() => undefined); // recently used
      return data;
    } catch {
      return null;
    }
  }

  async write(sha256: string, data: Buffer): Promise<void> {
    if (!this.enabled || !SHA256_RE.test(sha256) || data.length > this.maxBytes)
      return;
    try {
      await fs.mkdir(this.dir, { recursive: true });
      // Write then rename, so a reader never sees half a file.
      const temporary = `${this.file(sha256)}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(temporary, data);
      await fs.rename(temporary, this.file(sha256));
      if (this.totalBytes === null) {
        this.totalBytes = (await this.listing()).reduce(
          (s, e) => s + e.size,
          0,
        );
      } else {
        this.totalBytes += data.length;
      }
      if (this.totalBytes > this.maxBytes) await this.evict();
    } catch {
      // cache only
    }
  }

  async remove(sha256: string): Promise<void> {
    if (!SHA256_RE.test(sha256)) return;
    await fs.unlink(this.file(sha256)).catch(() => undefined);
    this.totalBytes = null;
  }

  private async listing(): Promise<
    { name: string; size: number; mtime: number }[]
  > {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const entries = await Promise.all(
      names
        .filter((name) => name.endsWith('.gz'))
        .map(async (name) => {
          const stat = await fs
            .stat(path.join(this.dir, name))
            .catch(() => null);
          return stat ? { name, size: stat.size, mtime: stat.mtimeMs } : null;
        }),
    );
    return entries.filter(Boolean);
  }

  /** Deletes the least recently used files until 90% of the limit is free. */
  private evict(): Promise<void> {
    if (!this.evicting) {
      this.evicting = (async () => {
        const entries = (await this.listing()).sort(
          (a, b) => a.mtime - b.mtime,
        );
        let total = entries.reduce((sum, e) => sum + e.size, 0);
        for (const entry of entries) {
          if (total <= this.maxBytes * 0.9) break;
          await fs
            .unlink(path.join(this.dir, entry.name))
            .catch(() => undefined);
          total -= entry.size;
        }
        this.totalBytes = total;
      })().finally(() => {
        this.evicting = null;
      });
    }
    return this.evicting;
  }
}

@Injectable()
export class TestFileStore {
  private readonly logger = new Logger(TestFileStore.name);
  private client: S3Client | null = null;
  readonly disk: DiskCache;

  constructor() {
    const config = testFilesConfig();
    this.disk = new DiskCache(config.diskCacheDir, config.diskCacheMaxBytes);
  }

  private s3(): S3Client {
    if (!this.client) {
      this.client = new S3Client({
        region: process.env.S3_REGION || 'ap-south-1',
        credentials: {
          accessKeyId: process.env.S3_ACCESS_KEY_ID,
          secretAccessKey: process.env.S3_SECRET_KEY_ACCESS,
        },
      });
    }
    return this.client;
  }

  private bucket(): string {
    const bucket = process.env.S3_BUCKET_NAME;
    if (!bucket)
      throw new Error(
        'S3_BUCKET_NAME is not set; uploaded test files cannot be stored',
      );
    return bucket;
  }

  /** Stores a cleaned file under its hash (S3 and the disk cache). Writing the same content again is harmless. */
  async put(sha256: string, text: string): Promise<void> {
    const body = await gzipAsync(Buffer.from(text, 'utf8'));
    await this.s3().send(
      new PutObjectCommand({
        Bucket: this.bucket(),
        Key: blobKey(sha256),
        Body: body,
        ContentType: 'application/gzip',
      }),
    );
    void this.disk.write(sha256, body);
  }

  private async fromS3(sha256: string): Promise<Buffer> {
    const response = await this.s3().send(
      new GetObjectCommand({ Bucket: this.bucket(), Key: blobKey(sha256) }),
    );
    return Buffer.from(await response.Body.transformToByteArray());
  }

  private static async unzipChecked(
    zipped: Buffer,
    sha256: string,
  ): Promise<string | null> {
    try {
      const text = (await gunzipAsync(zipped)).toString('utf8');
      return sha256Hex(text) === sha256 ? text : null;
    } catch {
      return null;
    }
  }

  /** Reads a cleaned file: the disk cache first, else S3 (then kept on disk). Hash checked either way. */
  async get(sha256: string): Promise<string> {
    const cached = await this.disk.read(sha256);
    if (cached) {
      const text = await TestFileStore.unzipChecked(cached, sha256);
      if (text !== null) return text;
      this.logger.warn(`disk cache copy of ${sha256} was damaged; reading S3`);
      await this.disk.remove(sha256);
    }
    const zipped = await this.fromS3(sha256);
    const text = await TestFileStore.unzipChecked(zipped, sha256);
    if (text === null) {
      throw new Error(`Test file ${sha256} in S3 does not match its hash`);
    }
    void this.disk.write(sha256, zipped);
    return text;
  }
}
