import { REASON_MIN_LENGTH } from '../mentorship-rules/mentorship-rules';
import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class ProposeRescheduleDto {
  @ApiProperty({
    example: 'I have a scheduling conflict and need a different time.',
    description: 'Reason for requesting the reschedule',
  })
  @IsString()
  @MinLength(REASON_MIN_LENGTH)
  reason: string;
}
