// TestFilesService with the repository and the S3 store replaced by fakes,
// plus the S3 store's disk cache. src/db is mocked so nothing connects to a database.
jest.mock('../../../db/index', () => ({ db: {} }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gzipSync } from 'zlib';
import { TestFileError } from './test-files.errors';
import { sha256Hex, Signature } from './test-files.format';
import { TestFilesService } from './test-files.service';
import { blobKey, DiskCache, TestFileStore } from './test-files.store';

const ORG = 7;
const QUESTION = 42;
const USER = 99;
const UPLOAD = '2f6c1d9e-5b7a-4c1e-9a54-0d3f6e1b8c21';

const signature: Signature = {
  inputs: [{ name: 'rows', type: 'jsonType' }],
  output: 'int',
};
const firstTest = {
  inputs: [
    { parameterName: 'rows', parameterType: 'jsonType', parameterValue: [] },
  ],
  expectedOutput: { parameterType: 'int', parameterValue: 0 },
};
const declare = (extra: Record<string, unknown> = {}) =>
  ({ ...signature, testCount: 2, ...extra }) as any;

function setup(overrides: Partial<Record<string, any>> = {}) {
  const store = new Map<string, string>();
  const uploads = new Map<string, any>();
  const repo: any = {
    findQuestion: jest.fn(async () => ({
      id: QUESTION,
      orgId: ORG,
      activeTestSetId: null,
    })),
    firstInlineTest: jest.fn(async () => null), // no inline tests: all tests are uploaded
    inlineTestCount: jest.fn(async () => 0),
    activeSignature: jest.fn(async () => null),
    findTestSet: jest.fn(async () => null),
    hiddenTestCounts: jest.fn(async () => new Map()),
    createUpload: jest.fn(async (row) => {
      uploads.set(row.id, { ...row, status: 'open', committedTestSetId: null });
    }),
    findUpload: jest.fn(async (id) => uploads.get(id) ?? null),
    addUploadFile: jest.fn(async (id, name, meta) => {
      const upload = uploads.get(id);
      if (!upload || upload.status !== 'open') return null;
      upload.files = { ...upload.files, [name]: meta };
      return upload.files;
    }),
    removeUploadFile: jest.fn(async (id, name) => {
      const upload = uploads.get(id);
      if (!upload?.files?.[name]) return null;
      const rest = { ...upload.files };
      delete rest[name];
      upload.files = rest;
      return rest;
    }),
    commit: jest.fn(async (upload, set) => {
      uploads.get(upload.id).status = 'committed';
      uploads.get(upload.id).committedTestSetId = 500;
      return {
        set: { ...set, id: 500, version: 1, createdAt: '2026-11-30T10:00:00Z' },
        previousVersion: null,
      };
    }),
    deleteExpiredUploads: jest.fn(async () => 3),
    ...overrides,
  };
  const s3 = {
    put: jest.fn(
      async (sha: string, text: string) => void store.set(sha, text),
    ),
    get: jest.fn(async (sha: string) => {
      if (!store.has(sha)) throw new Error('missing');
      return store.get(sha);
    }),
  };
  const service = new TestFilesService(repo, s3 as any);
  return { service, repo, s3, store, uploads };
}

const openUpload = (files = {}, testCount = 2) => ({
  id: UPLOAD,
  questionId: QUESTION,
  baseVersion: null,
  signature,
  testCount,
  files,
  status: 'open',
  committedTestSetId: null,
  createdBy: USER,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof TestFileError) return err.errorCode;
    throw err;
  }
  return 'no error';
}

describe('createSession', () => {
  it('takes the declared parameters, output type and number of tests', async () => {
    const { service, repo } = setup();
    const session = await service.createSession(
      ORG,
      QUESTION,
      USER,
      declare({ testCount: 20 }),
    );
    expect(session).toMatchObject({
      baseVersion: null,
      signature,
      testCount: 20,
      files: {},
    });
    expect(session.limits.maxTests).toBe(200);
    expect(repo.createUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        questionId: QUESTION,
        baseVersion: null,
        createdBy: USER,
        files: {},
        signature,
        testCount: 20,
      }),
    );
  });

  it('validates what was declared', async () => {
    const { service } = setup();
    expect(
      await codeOf(
        service.createSession(
          ORG,
          QUESTION,
          USER,
          declare({ inputs: [{ name: 'rows', type: 'graph' }] }),
        ),
      ),
    ).toBe('INVALID_SIGNATURE');
    expect(
      await codeOf(
        service.createSession(
          ORG,
          QUESTION,
          USER,
          declare({ output: undefined }),
        ),
      ),
    ).toBe('INVALID_SIGNATURE');
    expect(
      await codeOf(
        service.createSession(ORG, QUESTION, USER, declare({ testCount: 0 })),
      ),
    ).toBe('INVALID_TEST_COUNT');
    expect(
      await codeOf(
        service.createSession(ORG, QUESTION, USER, declare({ testCount: 201 })),
      ),
    ).toBe('INVALID_TEST_COUNT');
    expect(
      await codeOf(
        service.createSession(ORG, QUESTION, USER, declare({ testCount: 2.5 })),
      ),
    ).toBe('INVALID_TEST_COUNT');
    expect(
      await codeOf(service.createSession(8, QUESTION, USER, declare())),
    ).toBe('QUESTION_NOT_FOUND');
  });

  it('must match the inline tests when the question has them', async () => {
    const withInline = setup({ firstInlineTest: async () => firstTest });
    expect(
      await codeOf(
        withInline.service.createSession(ORG, QUESTION, USER, declare()),
      ),
    ).toBe('no error');
    const err = await withInline.service
      .createSession(
        ORG,
        QUESTION,
        USER,
        declare({ inputs: [{ name: 'items', type: 'jsonType' }] }),
      )
      .catch((e) => e);
    expect(err.errorCode).toBe('SIGNATURE_MISMATCH');
    expect(err.status).toBe(409);
    expect(err.details).toEqual({ expected: signature });
  });

  it('pre-fills from the active version, and checks the version on screen', async () => {
    const set = {
      id: 9,
      version: 3,
      signature,
      numericHints: { $return: 'double' },
      tests: [
        {
          name: '01',
          in: { sha256: 'a', bytes: 5, preview: 'x' },
          out: { sha256: 'b', bytes: 1, preview: '1' },
        },
      ],
    };
    const deps = {
      findQuestion: async () => ({
        id: QUESTION,
        orgId: ORG,
        activeTestSetId: 9,
      }),
      findTestSet: async () => set,
    };
    const session = await setup(deps).service.createSession(
      ORG,
      QUESTION,
      USER,
      declare({ baseVersion: 3 }),
    );
    expect(session.baseVersion).toBe(3);
    expect(Object.keys(session.files)).toEqual(['01.in', '01.out']);
    expect(session.files['01.in']).toMatchObject({
      sha256: 'a',
      bytes: 5,
      fromVersion: 3,
    });
    expect(
      await codeOf(
        setup(deps).service.createSession(
          ORG,
          QUESTION,
          USER,
          declare({ baseVersion: 2 }),
        ),
      ),
    ).toBe('VERSION_CONFLICT');
    expect(
      await codeOf(
        setup(deps).service.createSession(
          ORG,
          QUESTION,
          USER,
          declare({ baseVersion: null }),
        ),
      ),
    ).toBe('VERSION_CONFLICT');
    // Different parameters: allowed only as an empty upload (a new version replacing all tests).
    const renamed = declare({ inputs: [{ name: 'items', type: 'jsonType' }] });
    expect(
      await codeOf(
        setup(deps).service.createSession(ORG, QUESTION, USER, renamed),
      ),
    ).toBe('SIGNATURE_CHANGED');
    const fresh = await setup(deps).service.createSession(ORG, QUESTION, USER, {
      ...renamed,
      startFrom: 'empty',
    });
    expect(fresh.files).toEqual({});
  });
});

describe('uploadFile', () => {
  const pretty = Buffer.from('[\r\n  {"id": 1},\r\n  {"id": 2}\r\n]\r\n');

  it('cleans the file, stores it under its hash and records it', async () => {
    const { service, s3, uploads } = setup();
    uploads.set(UPLOAD, openUpload());
    const result = await service.uploadFile(
      ORG,
      QUESTION,
      UPLOAD,
      '01.in',
      pretty,
      sha256Hex(pretty),
    );
    expect(result).toMatchObject({
      fileName: '01.in',
      test: '01',
      kind: 'in',
      rawBytes: pretty.length,
      bytes: '[{"id":1},{"id":2}]'.length,
      sha256: sha256Hex('[{"id":1},{"id":2}]'),
      preview: '[{"id":1},{"id":2}]',
      warnings: ['CRLF_CONVERTED', 'JSON_COMPACTED'],
      replaced: false,
    });
    expect(s3.put).toHaveBeenCalledWith(result.sha256, '[{"id":1},{"id":2}]');
    expect(uploads.get(UPLOAD).files['01.in']).toMatchObject({
      sha256: result.sha256,
      rawSha256: sha256Hex(pretty),
    });
    const again = await service.uploadFile(
      ORG,
      QUESTION,
      UPLOAD,
      '01.in',
      pretty,
    );
    expect(again.replaced).toBe(true);
  });

  it('checks the output against the declared output type', async () => {
    const { service, uploads } = setup();
    uploads.set(UPLOAD, openUpload());
    expect(
      await codeOf(
        service.uploadFile(
          ORG,
          QUESTION,
          UPLOAD,
          '01.out',
          Buffer.from('4.5\n'),
        ),
      ),
    ).toBe('BAD_VALUE');
    expect(
      (
        await service.uploadFile(
          ORG,
          QUESTION,
          UPLOAD,
          '01.out',
          Buffer.from(' 7 \n'),
        )
      ).preview,
    ).toBe('7');
  });

  it('accepts no more tests than declared', async () => {
    const { service, uploads } = setup();
    uploads.set(
      UPLOAD,
      openUpload(
        {
          'a.in': { sha256: 'x', bytes: 2, preview: '' },
          'b.out': { sha256: 'y', bytes: 1, preview: '' },
        },
        2,
      ),
    );
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, UPLOAD, 'c.in', Buffer.from('[]')),
      ),
    ).toBe('TOO_MANY_TESTS');
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, UPLOAD, 'a.out', Buffer.from('1')),
      ),
    ).toBe('no error');
  });

  it('refuses bad requests with clear codes', async () => {
    const { service, uploads } = setup();
    uploads.set(UPLOAD, openUpload());
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, UPLOAD, '../x.in', pretty),
      ),
    ).toBe('INVALID_FILE_NAME');
    expect(
      await codeOf(service.uploadFile(ORG, QUESTION, UPLOAD, '01.in', {})),
    ).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, UPLOAD, '01.in', pretty, 'abc'),
      ),
    ).toBe('CHECKSUM_MISMATCH');
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, UPLOAD, '01.in', Buffer.from([0xff])),
      ),
    ).toBe('NOT_UTF8');
    expect(
      await codeOf(
        service.uploadFile(
          ORG,
          QUESTION,
          UPLOAD,
          '01.in',
          Buffer.from('[1, 2'),
        ),
      ),
    ).toBe('INVALID_JSON');
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, 'not-a-uuid', '01.in', pretty),
      ),
    ).toBe('UPLOAD_NOT_FOUND');
    expect(
      await codeOf(service.uploadFile(ORG, 43, UPLOAD, '01.in', pretty)),
    ).toBe('UPLOAD_NOT_FOUND');
  });

  it('enforces size limits', async () => {
    const { service, uploads } = setup();
    // A text output (an "int" this long would already fail the type check).
    uploads.set(UPLOAD, {
      ...openUpload(),
      signature: { ...signature, output: 'str' },
    });
    const tooBigOut = Buffer.from('1'.repeat(1024 * 1024 + 1));
    expect(
      await codeOf(
        service.uploadFile(ORG, QUESTION, UPLOAD, '01.out', tooBigOut),
      ),
    ).toBe('OUT_TOO_LARGE');
    uploads.set(
      UPLOAD,
      openUpload({
        'a.in': { sha256: 'x', bytes: 30 * 1024 * 1024 - 5, preview: '' },
      }),
    );
    expect(
      await codeOf(
        service.uploadFile(
          ORG,
          QUESTION,
          UPLOAD,
          'a.out',
          Buffer.from('123456'),
        ),
      ),
    ).toBe('TOTAL_TOO_LARGE');
  });

  it('refuses a closed or expired session', async () => {
    const { service, uploads } = setup();
    uploads.set(UPLOAD, { ...openUpload(), status: 'committed' });
    expect(
      await codeOf(service.uploadFile(ORG, QUESTION, UPLOAD, '01.in', pretty)),
    ).toBe('UPLOAD_CLOSED');
    uploads.set(UPLOAD, {
      ...openUpload(),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(
      await codeOf(service.uploadFile(ORG, QUESTION, UPLOAD, '01.in', pretty)),
    ).toBe('UPLOAD_CLOSED');
  });
});

describe('deleteFile and getSession', () => {
  it('removes a file and reports the session with its progress', async () => {
    const { service, uploads } = setup();
    uploads.set(
      UPLOAD,
      openUpload({
        '01.in': { sha256: 'x', bytes: 3, preview: 'abc', numericHints: {} },
      }),
    );
    const before = await service.getSession(ORG, QUESTION, UPLOAD);
    expect(before).toMatchObject({
      status: 'open',
      baseVersion: null,
      committedVersion: null,
      testCount: 2,
      testsUploaded: 1,
      signature,
    });
    expect(before.files['01.in']).toEqual({
      sha256: 'x',
      bytes: 3,
      preview: 'abc',
    });
    expect(await service.deleteFile(ORG, QUESTION, UPLOAD, '01.in')).toEqual({
      fileName: '01.in',
      removed: true,
    });
    expect(
      await codeOf(service.deleteFile(ORG, QUESTION, UPLOAD, '01.in')),
    ).toBe('FILE_NOT_FOUND');
  });
});

describe('commit', () => {
  const upload2 = async (service: TestFilesService) => {
    await service.uploadFile(
      ORG,
      QUESTION,
      UPLOAD,
      '2.in',
      Buffer.from('[1.5]'),
    );
    await service.uploadFile(
      ORG,
      QUESTION,
      UPLOAD,
      '2.out',
      Buffer.from('1\n'),
    );
    await service.uploadFile(ORG, QUESTION, UPLOAD, '10.in', Buffer.from('[]'));
    await service.uploadFile(ORG, QUESTION, UPLOAD, '10.out', Buffer.from('0'));
  };

  it('publishes the files as a new version, tests in natural order, then prefetches them', async () => {
    const { service, repo, uploads } = setup();
    uploads.set(UPLOAD, openUpload());
    await upload2(service);
    const { created, result } = await service.commit(
      ORG,
      QUESTION,
      UPLOAD,
      USER,
      { baseVersion: null },
    );
    expect(created).toBe(true);
    expect(result).toMatchObject({
      version: 1,
      testSetId: 500,
      previousVersion: null,
      testCount: 2,
    });
    expect(result.tests.map((t) => t.name)).toEqual(['2', '10']);
    const [, set] = repo.commit.mock.calls[0];
    expect(set).toMatchObject({
      questionId: QUESTION,
      testCount: 2,
      signature,
      numericHints: null,
      createdBy: USER,
    });
    // A repeated commit answers with the same version.
    const repeat = await service.commit(ORG, QUESTION, UPLOAD, USER, {});
    expect(repeat.created).toBe(false);
    expect(repeat.result.version).toBe(1);
    expect(repo.commit).toHaveBeenCalledTimes(1);
  });

  it('needs exactly the declared number of tests', async () => {
    const { service, uploads } = setup();
    uploads.set(UPLOAD, openUpload({}, 3));
    await upload2(service);
    expect(await codeOf(service.commit(ORG, QUESTION, UPLOAD, USER, {}))).toBe(
      'TEST_COUNT_MISMATCH',
    );
  });

  it('refuses unpaired files and inline tests that changed meanwhile', async () => {
    const { service, uploads } = setup();
    uploads.set(UPLOAD, openUpload());
    await service.uploadFile(ORG, QUESTION, UPLOAD, '1.in', Buffer.from('[]'));
    expect(await codeOf(service.commit(ORG, QUESTION, UPLOAD, USER, {}))).toBe(
      'UNPAIRED_FILES',
    );

    const changed = setup({
      firstInlineTest: async () => ({
        ...firstTest,
        expectedOutput: { parameterType: 'str' },
      }),
    });
    changed.uploads.set(UPLOAD, openUpload());
    expect(
      await codeOf(changed.service.commit(ORG, QUESTION, UPLOAD, USER, {})),
    ).toBe('SIGNATURE_CHANGED');
  });

  it('refuses a version on screen different from the session start', async () => {
    const { service, uploads } = setup();
    uploads.set(UPLOAD, openUpload());
    expect(
      await codeOf(
        service.commit(ORG, QUESTION, UPLOAD, USER, { baseVersion: 4 }),
      ),
    ).toBe('VERSION_CONFLICT');
  });
});

describe('judgeCases and prefetch', () => {
  const set = (tests: any[]) => ({
    id: 9,
    version: 1,
    signature: {
      inputs: [
        { name: 'xs', type: 'arrayOfStr' },
        { name: 'k', type: 'int' },
      ],
      output: 'arrayOfStr',
    },
    numericHints: null,
    tests,
  });

  it('reads each file once (prefetch, then memory), and derives the Java form', async () => {
    const { service, s3, store, repo } = setup();
    const input = '["a","b"]\n3';
    const output = '["b"]';
    store.set(sha256Hex(input), input);
    store.set(sha256Hex(output), output);
    const tests = [
      {
        name: '1',
        in: { sha256: sha256Hex(input) },
        out: { sha256: sha256Hex(output) },
      },
      {
        name: '2',
        in: { sha256: sha256Hex(input) },
        out: { sha256: sha256Hex(output) },
      },
    ];
    repo.findTestSet = async () => set(tests);
    await service.prefetch(9);
    expect(s3.get).toHaveBeenCalledTimes(2); // one per distinct file
    expect(await service.judgeCases(9, 71)).toEqual([
      { name: '1', stdin: input, expected: output },
      { name: '2', stdin: input, expected: output },
    ]);
    expect(await service.judgeCases(9, 96)).toEqual([
      { name: '1', stdin: '[a,b]\n3', expected: '[b]' },
      { name: '2', stdin: '[a,b]\n3', expected: '[b]' },
    ]);
    expect(s3.get).toHaveBeenCalledTimes(2); // nothing more after the prefetch
  });

  it('prefetch never throws', async () => {
    const { service, repo } = setup();
    repo.findTestSet = async () =>
      set([{ name: '1', in: { sha256: 'nope' }, out: { sha256: 'nope2' } }]);
    await expect(service.prefetch(9)).resolves.toBeUndefined();
    await expect(service.prefetch(null)).resolves.toBeUndefined();
  });
});

describe('assertSignatureKept', () => {
  it('allows no uploaded tests, no inline tests, or the same signature; refuses a different one', async () => {
    expect(await codeOf(setup().service.assertSignatureKept(QUESTION))).toBe(
      'no error',
    );
    const uploadOnly = setup({
      activeSignature: async () => signature,
      firstInlineTest: async () => null,
    });
    expect(await codeOf(uploadOnly.service.assertSignatureKept(QUESTION))).toBe(
      'no error',
    );
    const kept = setup({
      activeSignature: async () => signature,
      firstInlineTest: async () => firstTest,
    });
    expect(await codeOf(kept.service.assertSignatureKept(QUESTION))).toBe(
      'no error',
    );
    const changed = setup({
      activeSignature: async () => signature,
      firstInlineTest: jest.fn(async () => ({ ...firstTest, inputs: [] })),
    });
    expect(
      await codeOf(changed.service.assertSignatureKept(QUESTION, undefined, 5)),
    ).toBe('SIGNATURE_CHANGED');
    expect(changed.repo.firstInlineTest).toHaveBeenCalledWith(
      QUESTION,
      undefined,
      5,
    );
  });
});

describe('cleanupExpired', () => {
  it('deletes expired sessions', async () => {
    expect(await setup().service.cleanupExpired()).toBe(3);
  });
});

// The S3 store: gzip + hash check, the disk cache in front of S3.
describe('TestFileStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuvy-store-'));
    process.env.TEST_DISK_CACHE_DIR = dir;
    process.env.S3_BUCKET_NAME = 'test-bucket';
  });
  afterEach(() => {
    delete process.env.TEST_DISK_CACHE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function fakeS3(store: TestFileStore) {
    const objects = new Map<string, Buffer>();
    const calls = { gets: 0 };
    (store as any).client = {
      send: async (command: any) => {
        const { Key, Body } = command.input;
        if (Body) {
          objects.set(Key, Body);
          return {};
        }
        calls.gets++;
        const body = objects.get(Key);
        return {
          Body: { transformToByteArray: async () => new Uint8Array(body) },
        };
      },
    };
    return { objects, calls };
  }

  it('gzips on put, then serves reads from the disk cache instead of S3', async () => {
    const store = new TestFileStore();
    const { objects, calls } = fakeS3(store);
    const text = 'hello\nworld';
    const sha = sha256Hex(text);
    await store.put(sha, text);
    expect(objects.get(blobKey(sha))).toEqual(gzipSync(Buffer.from(text)));
    await new Promise((r) => setTimeout(r, 50)); // disk write is in the background
    expect(await store.get(sha)).toBe(text);
    expect(calls.gets).toBe(0); // served from disk

    // After a restart (new store, same folder) the disk still serves it.
    const restarted = new TestFileStore();
    const fresh = fakeS3(restarted);
    expect(await restarted.get(sha)).toBe(text);
    expect(fresh.calls.gets).toBe(0);
  });

  it('falls back to S3 when the disk copy is missing or damaged, and checks the hash', async () => {
    const store = new TestFileStore();
    const { objects, calls } = fakeS3(store);
    const text = 'abc';
    const sha = sha256Hex(text);
    objects.set(blobKey(sha), gzipSync(Buffer.from(text)));
    expect(await store.get(sha)).toBe(text); // not on disk yet
    expect(calls.gets).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(path.join(dir, `${sha}.gz`), 'garbage');
    expect(await store.get(sha)).toBe(text); // damaged copy: back to S3
    expect(calls.gets).toBe(2);
    const bad = sha256Hex('expected');
    objects.set(blobKey(bad), gzipSync(Buffer.from('other')));
    await expect(store.get(bad)).rejects.toThrow('does not match its hash');
  });

  it('can be switched off', async () => {
    process.env.TEST_DISK_CACHE_MB = '0';
    try {
      const store = new TestFileStore();
      expect(store.disk.enabled).toBe(false);
      const { objects, calls } = fakeS3(store);
      const sha = sha256Hex('x');
      objects.set(blobKey(sha), gzipSync(Buffer.from('x')));
      await store.get(sha);
      await store.get(sha);
      expect(calls.gets).toBe(2);
    } finally {
      delete process.env.TEST_DISK_CACHE_MB;
    }
  });
});

describe('DiskCache', () => {
  it('evicts the least recently used files past its limit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuvy-disk-'));
    try {
      const cache = new DiskCache(dir, 2500);
      const sha = (n: number) => sha256Hex(String(n));
      await cache.write(sha(1), Buffer.alloc(1000));
      await new Promise((r) => setTimeout(r, 20));
      await cache.write(sha(2), Buffer.alloc(1000));
      await new Promise((r) => setTimeout(r, 20));
      expect(await cache.read(sha(1))).not.toBeNull(); // 1 is now the most recent
      await new Promise((r) => setTimeout(r, 20));
      await cache.write(sha(3), Buffer.alloc(1000)); // 3000 > 2500: the oldest (2) goes
      expect(await cache.read(sha(2))).toBeNull();
      expect(await cache.read(sha(1))).not.toBeNull();
      expect(await cache.read(sha(3))).not.toBeNull();
      expect(await cache.read('not-a-hash')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
