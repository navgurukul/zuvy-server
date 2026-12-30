import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TestFilesService } from './test-files.service';

/**
 * Deletes upload sessions that expired without a commit (daily, 3:30 AM India
 * time). Safe on several servers at once: deleting an expired row twice is a
 * no-op. Files those sessions put in S3 stay there (small; a later job can
 * remove objects no version references).
 */
@Injectable()
export class TestFilesCleanupJob {
  private readonly logger = new Logger(TestFilesCleanupJob.name);

  constructor(private readonly testFiles: TestFilesService) {}

  @Cron('30 3 * * *', { timeZone: 'Asia/Kolkata' })
  async deleteExpiredUploads(): Promise<void> {
    try {
      const deleted = await this.testFiles.cleanupExpired();
      if (deleted > 0)
        this.logger.log(`Deleted ${deleted} expired test upload session(s)`);
    } catch (err) {
      this.logger.error(`Expired test upload cleanup failed: ${err?.message}`);
    }
  }
}
