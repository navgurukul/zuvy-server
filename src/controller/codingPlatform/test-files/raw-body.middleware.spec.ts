import * as express from 'express';
import * as request from 'supertest';
import { brotliCompressSync, gzipSync } from 'zlib';
import { TestFileBodyMiddleware } from './raw-body.middleware';

// The middleware on a bare Express app, echoing what the handler receives.
function app() {
  const middleware = new TestFileBodyMiddleware();
  const server = express();
  server.put(
    '/upload',
    (req, res, next) => middleware.use(req, res, next),
    (req, res) => {
      res.json({
        isBuffer: Buffer.isBuffer(req.body),
        length: req.body?.length ?? null,
        text: Buffer.isBuffer(req.body)
          ? req.body.toString('utf8').slice(0, 20)
          : null,
      });
    },
  );
  return server;
}

describe('TestFileBodyMiddleware', () => {
  it('unzips a gzipped body into a Buffer', async () => {
    const text = '[\n  1,\n  2\n]\n'.repeat(1000);
    const res = await request(app())
      .put('/upload')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(gzipSync(Buffer.from(text)));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      isBuffer: true,
      length: text.length,
      text: text.slice(0, 20),
    });
  });

  it('accepts an uncompressed body', async () => {
    const res = await request(app())
      .put('/upload')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('42\n'));
    expect(res.body).toEqual({ isBuffer: true, length: 3, text: '42\n' });
  });

  it('stops a gzip bomb at 16 MB of unzipped data', async () => {
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024, 48)); // ~64 KB that unzips to 64 MB
    expect(bomb.length).toBeLessThan(200 * 1024);
    const res = await request(app())
      .put('/upload')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(bomb);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      isSuccess: false,
      code: 413,
      errorCode: 'FILE_TOO_LARGE',
    });
  });

  it('refuses compression it cannot unzip', async () => {
    const res = await request(app())
      .put('/upload')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'br')
      .send(brotliCompressSync(Buffer.from('1')));
    expect(res.status).toBe(415);
    expect(res.body.errorCode).toBe('UNSUPPORTED_ENCODING');
  });

  it('reports corrupt gzip', async () => {
    const broken = gzipSync(Buffer.from('x'.repeat(5000)));
    broken[20] ^= 0xff;
    broken[30] ^= 0xff;
    const res = await request(app())
      .put('/upload')
      .set('Content-Type', 'application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(broken);
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('BAD_COMPRESSION');
  });

  it('leaves other content types unparsed (the service answers 415)', async () => {
    const res = await request(app())
      .put('/upload')
      .set('Content-Type', 'text/plain')
      .send('hello');
    expect(res.body.isBuffer).toBe(false);
  });
});
