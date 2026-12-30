import { Module } from '@nestjs/common';
import { ReadingDisplayController } from './reading-display.controller';
import { ReadingDisplayService } from './reading-display.service';

@Module({
  controllers: [ReadingDisplayController],
  providers: [ReadingDisplayService],
  exports: [ReadingDisplayService],
})
export class ReadingDisplayModule {}
