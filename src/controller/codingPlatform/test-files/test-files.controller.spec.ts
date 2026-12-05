// The real CodingPlatformController routes for uploaded tests, with the real
// raw-body middleware on the same route constant the module uses. Services
// are mocked; auth guards and the tracking interceptor are stubbed.
jest.mock('../../../db/index', () => ({ db: {} }));

import {
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { gzipSync } from 'zlib';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/guards/roles.guard';
import { TrackActionInterceptor } from 'src/trackinglog/interceptors/track-action.interceptor';
import { CodingPlatformController } from '../codingPlatform.controller';
import { CodingPlatformService } from '../codingPlatform.service';
import { TEST_FILE_ROUTE, TestFileBodyMiddleware } from './raw-body.middleware';
import { TestFileError } from './test-files.errors';
import { TestFilesService } from './test-files.service';

const UPLOAD = '2f6c1d9e-5b7a-4c1e-9a54-0d3f6e1b8c21';
const testFiles = {
  createSession: jest.fn(),
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
  getSession: jest.fn(),
  commit: jest.fn(),
  activeSet: jest.fn(),
  openSession: jest.fn(),
  abandonSession: jest.fn(),
  sessionFile: jest.fn(),
  activeFile: jest.fn(),
  deleteTest: jest.fn(),
  removeInputs: jest.fn(),
};

@Module({
  controllers: [CodingPlatformController],
  providers: [
    { provide: CodingPlatformService, useValue: {} },
    { provide: TestFilesService, useValue: testFiles },
  ],
})
class TestAppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(TestFileBodyMiddleware)
      .forRoutes({ path: TEST_FILE_ROUTE, method: RequestMethod.PUT });
  }
}

let app: INestApplication;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [TestAppModule] })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx) => {
        ctx.switchToHttp().getRequest().user = [{ id: 5, roles: ['admin'] }];
        return true;
      },
    })
    .overrideGuard(RolesGuard)
    .useValue({ canActivate: () => true })
    .overrideInterceptor(TrackActionInterceptor)
    .useValue({ intercept: (_ctx, next) => next.handle() })
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => jest.clearAllMocks());

const base = '/codingPlatform/7/questions/42/test-uploads';

describe('uploaded-test routes', () => {
  const declared = {
    inputs: [
      { name: 'nums', type: 'arrayOfnum' },
      { name: 'k', type: 'int' },
    ],
    output: 'int',
    testCount: 20,
  };

  it('creates a session with the declared types (numbers from the URL, user from the token)', async () => {
    testFiles.createSession.mockResolvedValue({ uploadId: UPLOAD });
    const res = await request(app.getHttpServer())
      .post(base)
      .send({ ...declared, startFrom: 'empty', baseVersion: null });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      message: 'Upload session created',
      code: 201,
      isSuccess: true,
      data: { uploadId: UPLOAD },
    });
    expect(testFiles.createSession).toHaveBeenCalledWith(
      7,
      42,
      5,
      expect.objectContaining({
        ...declared,
        startFrom: 'empty',
        baseVersion: null,
      }),
    );
  });

  it('validates the session body', async () => {
    const unknown = await request(app.getHttpServer())
      .post(base)
      .send({ ...declared, startFrom: 'all', extra: 1 });
    expect(unknown.status).toBe(400);
    const extraKey = await request(app.getHttpServer())
      .post(base)
      .send({ ...declared, inputs: [{ name: 'n', type: 'int', value: 3 }] });
    expect(extraKey.status).toBe(400);
    const textCount = await request(app.getHttpServer())
      .post(base)
      .send({ ...declared, testCount: 'twenty' });
    expect(textCount.status).toBe(400);
    expect(testFiles.createSession).not.toHaveBeenCalled();
  });

  it('receives a gzipped file as raw bytes, with its checksum header', async () => {
    testFiles.uploadFile.mockResolvedValue({ fileName: '01.in' });
    const text = '[\n  1,\n  2\n]\n';
    const res = await request(app.getHttpServer())
      .put(`${base}/${UPLOAD}/files/01.in`)
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .set('X-Content-SHA256', 'abc123')
      .send(gzipSync(Buffer.from(text)));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ fileName: '01.in' });
    const [orgId, questionId, uploadId, fileName, body, checksum] =
      testFiles.uploadFile.mock.calls[0];
    expect([orgId, questionId, uploadId, fileName, checksum]).toEqual([
      7,
      42,
      UPLOAD,
      '01.in',
      'abc123',
    ]);
    expect(Buffer.isBuffer(body) && body.toString('utf8')).toBe(text);
  });

  it('stops a gzip bomb before the service sees it', async () => {
    const res = await request(app.getHttpServer())
      .put(`${base}/${UPLOAD}/files/01.in`)
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(gzipSync(Buffer.alloc(40 * 1024 * 1024, 48)));
    expect(res.status).toBe(413);
    expect(res.body.errorCode).toBe('FILE_TOO_LARGE');
    expect(testFiles.uploadFile).not.toHaveBeenCalled();
  });

  it('answers service errors with errorCode and details', async () => {
    testFiles.commit.mockRejectedValue(
      new TestFileError('VERSION_CONFLICT', 'reload', { currentVersion: 2 }),
    );
    const res = await request(app.getHttpServer())
      .post(`${base}/${UPLOAD}/commit`)
      .send({ baseVersion: 1 });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      message: 'reload',
      code: 409,
      isSuccess: false,
      errorCode: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
  });

  it('commits: 201 when published, 200 when it already was', async () => {
    testFiles.commit.mockResolvedValueOnce({
      created: true,
      result: { version: 4 },
    });
    const created = await request(app.getHttpServer())
      .post(`${base}/${UPLOAD}/commit`)
      .send({});
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({ version: 4 });
    expect(testFiles.commit).toHaveBeenCalledWith(
      7,
      42,
      UPLOAD,
      5,
      expect.any(Object),
    );
    testFiles.commit.mockResolvedValueOnce({
      created: false,
      result: { version: 4 },
    });
    const repeat = await request(app.getHttpServer())
      .post(`${base}/${UPLOAD}/commit`)
      .send({});
    expect(repeat.status).toBe(200);
  });

  it('reads and deletes', async () => {
    testFiles.getSession.mockResolvedValue({ status: 'open' });
    testFiles.deleteFile.mockResolvedValue({ removed: true });
    testFiles.activeSet.mockResolvedValue(null);
    expect(
      (await request(app.getHttpServer()).get(`${base}/${UPLOAD}`)).body.data,
    ).toEqual({ status: 'open' });
    expect(
      (
        await request(app.getHttpServer()).delete(
          `${base}/${UPLOAD}/files/02.out`,
        )
      ).body.data,
    ).toEqual({ removed: true });
    expect(testFiles.deleteFile).toHaveBeenCalledWith(7, 42, UPLOAD, '02.out');
    const active = await request(app.getHttpServer()).get(
      '/codingPlatform/7/questions/42/test-sets/active',
    );
    expect(active.status).toBe(200);
    expect(active.body.data).toBeNull();
  });

  it('finds the open session, abandons it, and reads staged and published files in full', async () => {
    testFiles.openSession.mockResolvedValue(null);
    testFiles.abandonSession.mockResolvedValue({ abandoned: true });
    testFiles.sessionFile.mockResolvedValue({ text: 'staged' });
    testFiles.activeFile.mockResolvedValue({ text: 'live' });
    const server = app.getHttpServer();

    const open = await request(server).get(base);
    expect(open.status).toBe(200);
    expect(open.body.data).toBeNull(); // no session open
    expect(testFiles.openSession).toHaveBeenCalledWith(7, 42);
    expect(testFiles.getSession).not.toHaveBeenCalled();

    const abandoned = await request(server).delete(`${base}/${UPLOAD}`);
    expect(abandoned.body.data).toEqual({ abandoned: true });
    expect(testFiles.abandonSession).toHaveBeenCalledWith(7, 42, UPLOAD);
    expect(testFiles.deleteFile).not.toHaveBeenCalled();

    const staged = await request(server).get(`${base}/${UPLOAD}/files/03.in`);
    expect(staged.body.data).toEqual({ text: 'staged' });
    expect(testFiles.sessionFile).toHaveBeenCalledWith(7, 42, UPLOAD, '03.in');

    const live = await request(server).get(
      '/codingPlatform/7/questions/42/test-sets/active/files/03.out',
    );
    expect(live.body.data).toEqual({ text: 'live' });
    expect(testFiles.activeFile).toHaveBeenCalledWith(7, 42, '03.out');
  });

  it('deletes one published test with the version on screen', async () => {
    testFiles.deleteTest.mockResolvedValue({ version: 5 });
    const tests = '/codingPlatform/7/questions/42/test-sets/active/tests';
    const res = await request(app.getHttpServer()).delete(
      `${tests}/03?baseVersion=4`,
    );
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ version: 5 });
    expect(testFiles.deleteTest).toHaveBeenCalledWith(7, 42, 5, '03', 4);

    await request(app.getHttpServer()).delete(`${tests}/03`);
    expect(testFiles.deleteTest).toHaveBeenLastCalledWith(
      7,
      42,
      5,
      '03',
      undefined,
    );

    testFiles.deleteTest.mockRejectedValue(
      new TestFileError('TOO_FEW_TESTS', 'at least 2', { minimum: 2 }),
    );
    const refused = await request(app.getHttpServer()).delete(`${tests}/01`);
    expect(refused.status).toBe(422);
    expect(refused.body.errorCode).toBe('TOO_FEW_TESTS');
  });

  it('removes inputs, and validates the body', async () => {
    testFiles.removeInputs.mockResolvedValue({ version: 5 });
    const url = '/codingPlatform/7/questions/42/test-sets/active/remove-inputs';
    const body = {
      inputs: [
        { name: 'input1', from: 0 },
        { name: 'input2', from: 2 },
      ],
      baseVersion: 4,
    };
    const res = await request(app.getHttpServer()).post(url).send(body);
    expect(res.status).toBe(200);
    expect(testFiles.removeInputs).toHaveBeenCalledWith(
      7,
      42,
      5,
      expect.objectContaining(body),
    );

    const bad = await request(app.getHttpServer())
      .post(url)
      .send({ inputs: [{ from: 'first' }] });
    expect(bad.status).toBe(400);
    const extra = await request(app.getHttpServer())
      .post(url)
      .send({ inputs: [{ from: 0, type: 'int' }] });
    expect(extra.status).toBe(400);
    expect(testFiles.removeInputs).toHaveBeenCalledTimes(1);
  });

  it('accepts replaceOpen when starting a session', async () => {
    testFiles.createSession.mockResolvedValue({ uploadId: UPLOAD });
    const res = await request(app.getHttpServer())
      .post(base)
      .send({ ...declared, replaceOpen: true });
    expect(res.status).toBe(201);
    expect(testFiles.createSession).toHaveBeenCalledWith(
      7,
      42,
      5,
      expect.objectContaining({ replaceOpen: true }),
    );
    testFiles.createSession.mockRejectedValue(
      new TestFileError('UPLOAD_IN_PROGRESS', 'one is open', {
        upload: { uploadId: UPLOAD },
      }),
    );
    const busy = await request(app.getHttpServer()).post(base).send(declared);
    expect(busy.status).toBe(409);
    expect(busy.body.details).toEqual({ upload: { uploadId: UPLOAD } });
  });

  it('hides unexpected errors behind a 500', async () => {
    testFiles.getSession.mockRejectedValue(new Error('connection reset'));
    const res = await request(app.getHttpServer()).get(`${base}/${UPLOAD}`);
    expect(res.status).toBe(500);
    expect(res.body.isSuccess).toBe(false);
    expect(res.body.message).not.toContain('connection reset');
  });
});
