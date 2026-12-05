import {
  Module,
  NestModule,
  MiddlewareConsumer,
  RequestMethod,
} from '@nestjs/common';
import { CodingPlatformController } from './codingPlatform.controller';
import { CodingPlatformService } from './codingPlatform.service';
import { JwtService } from '@nestjs/jwt';
import { JwtMiddleware } from 'src/middleware/jwt.middleware';
import { AuthModule } from 'src/auth/auth.module';
import { TrackinglogModule } from '../../trackinglog/trackinglog.module';
import { TestFilesService } from './test-files/test-files.service';
import { TestFilesRepository } from './test-files/test-files.repository';
import { TestFileStore } from './test-files/test-files.store';
import { TestFilesCleanupJob } from './test-files/test-files.job';
import {
  TEST_FILE_ROUTE,
  TestFileBodyMiddleware,
} from './test-files/raw-body.middleware';

@Module({
  imports: [AuthModule, TrackinglogModule],
  controllers: [CodingPlatformController],
  providers: [
    CodingPlatformService,
    JwtService,
    TestFilesService,
    TestFilesRepository,
    TestFileStore,
    TestFilesCleanupJob,
  ],
})
export class CodingPlatformModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(JwtMiddleware).forRoutes('*'); // Apply JwtMiddleware to all routes
    // Test-file uploads arrive as raw (usually gzipped) bytes.
    consumer
      .apply(TestFileBodyMiddleware)
      .forRoutes({ path: TEST_FILE_ROUTE, method: RequestMethod.PUT });
  }
}
