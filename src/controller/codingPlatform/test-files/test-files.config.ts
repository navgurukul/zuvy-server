// Limits for uploaded (big) test cases, from environment variables
// (docs/test-case-upload.md, "Limits"). Every value has a default, so nothing
// needs to be set to use the feature.

import * as os from 'os';
import * as path from 'path';

const MB = 1024 * 1024;

function positiveNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Like positiveNumber, but 0 is allowed (it switches the thing off). */
function nonNegativeNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export interface TestFilesConfig {
  /** Largest file accepted after unzipping, before cleaning (bytes). */
  maxRawFileBytes: number;
  /** Largest cleaned .in file (bytes). */
  maxInBytes: number;
  /** Largest cleaned .out file (bytes). Judge0 caps program output at 1 MB by default. */
  maxOutBytes: number;
  /** Fewest tests in one version. */
  minTests: number;
  /** Most tests in one version. */
  maxTests: number;
  /** Most cleaned bytes in one version, all files together. */
  maxTotalBytes: number;
  /** How long an upload session stays open (ms). */
  sessionTtlMs: number;
  /** Memory cache for test files at judge time (bytes). */
  cacheMaxBytes: number;
  /** Local-disk cache behind the memory cache, in front of S3 (bytes; 0 = off). */
  diskCacheMaxBytes: number;
  /** Folder of the local-disk cache. */
  diskCacheDir: string;
}

export function testFilesConfig(): TestFilesConfig {
  return {
    maxRawFileBytes: Math.round(
      positiveNumber('TEST_UPLOAD_MAX_FILE_MB', 16) * MB,
    ),
    maxInBytes: Math.round(positiveNumber('TEST_UPLOAD_MAX_IN_MB', 5) * MB),
    maxOutBytes: Math.round(positiveNumber('TEST_UPLOAD_MAX_OUT_MB', 1) * MB),
    // 2 to 20 tests per question (the product's rule); 20 is also one Judge0 batch.
    minTests: Math.floor(positiveNumber('TEST_UPLOAD_MIN_TESTS', 2)),
    maxTests: Math.floor(positiveNumber('TEST_UPLOAD_MAX_TESTS', 20)),
    maxTotalBytes: Math.round(
      positiveNumber('TEST_UPLOAD_MAX_TOTAL_MB', 30) * MB,
    ),
    sessionTtlMs: Math.round(
      positiveNumber('TEST_UPLOAD_SESSION_HOURS', 24) * 3600 * 1000,
    ),
    cacheMaxBytes: Math.round(positiveNumber('TEST_CACHE_MAX_MB', 256) * MB),
    diskCacheMaxBytes: Math.round(
      nonNegativeNumber('TEST_DISK_CACHE_MB', 1024) * MB,
    ),
    diskCacheDir:
      process.env.TEST_DISK_CACHE_DIR?.trim() ||
      path.join(os.tmpdir(), 'zuvy-test-files'),
  };
}

/** Limits a client needs to check files before uploading them. */
export function publicLimits(config: TestFilesConfig = testFilesConfig()) {
  return {
    maxRawFileBytes: config.maxRawFileBytes,
    maxInBytes: config.maxInBytes,
    maxOutBytes: config.maxOutBytes,
    minTests: config.minTests,
    maxTests: config.maxTests,
    maxTotalBytes: config.maxTotalBytes,
    fileNamePattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\\.(in|out)$',
  };
}
