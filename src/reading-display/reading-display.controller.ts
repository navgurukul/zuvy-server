import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { SkipOrgCheck } from 'src/rbac/decorators/skip-org-check.decorator';
import {
  ReadingDisplaySettingsResponseDto,
  SaveReadingDisplayDto,
} from './dto/reading-display.dto';
import { ReadingDisplayService } from './reading-display.service';

/**
 * Per-user "Reading & display" preferences (font, text size, line spacing,
 * wider letter/word spacing, page colour, and read aloud).
 */
@ApiTags('Reading & Display')
@SkipOrgCheck()
@Controller('reading-display')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }),
)
export class ReadingDisplayController {
  constructor(private readonly readingDisplayService: ReadingDisplayService) {}

  private extractUserId(req: any): number | string | bigint {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    if (!user?.id) {
      throw new UnauthorizedException('User is not authenticated');
    }
    return user.id;
  }

  @Get()
  @ApiOperation({
    summary: 'Get saved Reading & display settings for the current user',
    description:
      'Returns the account Reading & display preferences, or the standard defaults when none have been saved yet.',
  })
  @ApiResponse({
    status: 200,
    description: 'Current Reading & display settings',
    type: ReadingDisplaySettingsResponseDto,
  })
  async getSettings(@Req() req: any) {
    return this.readingDisplayService.getSettings(this.extractUserId(req));
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Save or update Reading & display settings for the current user',
    description:
      'Creates or updates the account Reading & display preferences. Accepts either the full settings payload (including Reset to standard) or only the changed field(s).',
  })
  @ApiBody({ type: SaveReadingDisplayDto })
  @ApiResponse({
    status: 200,
    description: 'Reading & display settings saved',
    type: ReadingDisplaySettingsResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid setting value or unknown field',
  })
  async saveSettings(@Req() req: any, @Body() payload: SaveReadingDisplayDto) {
    return this.readingDisplayService.saveSettings(
      this.extractUserId(req),
      payload,
    );
  }
}
