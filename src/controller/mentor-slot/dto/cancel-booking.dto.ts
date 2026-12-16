import { REASON_MIN_LENGTH } from '../mentorship-rules/mentorship-rules';
import { IsString, MinLength, IsEnum } from 'class-validator';

export class CancelBookingDto {
  @IsString()
  @MinLength(REASON_MIN_LENGTH)
  reason: string;

  @IsEnum(['mentor', 'student'])
  cancelledBy: 'mentor' | 'student';
}
