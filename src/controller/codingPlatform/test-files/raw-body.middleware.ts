// Reads the body of a test-file upload (PUT …/files/:fileName) as raw bytes.
// body-parser unzips Content-Encoding gzip/deflate itself and counts the
// UNZIPPED bytes against the limit, so a small gzip that expands hugely is
// cut off at the limit (a gzip bomb never fills memory). Its errors are
// answered here in the API's error format.

import { Injectable, NestMiddleware } from '@nestjs/common';
import * as bodyParser from 'body-parser';
import type { NextFunction, Request, Response } from 'express';
import { testFilesConfig } from './test-files.config';
import { errorBody, TestFileError } from './test-files.errors';

export const TEST_FILE_ROUTE =
  'codingPlatform/:orgId/questions/:questionId/test-uploads/:uploadId/files/:fileName';

@Injectable()
export class TestFileBodyMiddleware implements NestMiddleware {
  private readonly limit = testFilesConfig().maxRawFileBytes;
  private readonly parse = bodyParser.raw({
    type: 'application/octet-stream',
    limit: this.limit,
    inflate: true,
  });

  use(req: Request, res: Response, next: NextFunction) {
    this.parse(req, res, (err?: any) => {
      if (!err) return next();
      let error: TestFileError;
      if (err.type === 'entity.too.large') {
        error = new TestFileError(
          'FILE_TOO_LARGE',
          `The file is larger than ${this.limit} bytes after unzipping`,
          {
            limit: this.limit,
          },
        );
      } else if (err.type === 'encoding.unsupported') {
        error = new TestFileError(
          'UNSUPPORTED_ENCODING',
          'Content-Encoding must be gzip, deflate or left out',
        );
      } else if (
        err.status === 400 ||
        err.code === 'Z_DATA_ERROR' ||
        err.code === 'Z_BUF_ERROR'
      ) {
        error = new TestFileError(
          'BAD_COMPRESSION',
          'The body is not valid gzip or deflate data',
        );
      } else {
        return next(err);
      }
      res.status(error.status).json(errorBody(error));
    });
  }
}
