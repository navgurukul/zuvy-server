import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, Max, Min, ValidateIf } from 'class-validator';

export const READING_FONTS = [
  'standard',
  'lexend',
  'atkinson_hyperlegible',
  'open_dyslexic',
] as const;
export type ReadingFont = (typeof READING_FONTS)[number];

export const LINE_SPACINGS = ['standard', 'roomy', 'extra'] as const;
export type LineSpacing = (typeof LINE_SPACINGS)[number];

export const PAGE_COLORS = [
  'white',
  'cream',
  'soft_blue',
  'soft_green',
  'dim',
] as const;
export type PageColor = (typeof PAGE_COLORS)[number];

export const TEXT_SIZE_MIN = 50;
export const TEXT_SIZE_MAX = 200;

export const DEFAULT_READING_DISPLAY_SETTINGS = {
  font: 'standard' as ReadingFont,
  textSize: 100,
  lineSpacing: 'standard' as LineSpacing,
  widerSpacing: false,
  pageColor: 'white' as PageColor,
  readAloud: false,
} as const;

const FONT_ALIASES: Record<string, ReadingFont> = {
  opendyslexic: 'open_dyslexic',
};

function normalizeEnumInput(
  value: unknown,
  aliases: Record<string, string> = {},
): unknown {
  if (typeof value !== 'string') return value;
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return aliases[slug] ?? slug;
}

export class SaveReadingDisplayDto {
  @ApiPropertyOptional({
    enum: READING_FONTS,
    default: DEFAULT_READING_DISPLAY_SETTINGS.font,
    example: 'lexend',
    description:
      'Font family: standard, lexend, atkinson_hyperlegible, or open_dyslexic',
  })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => normalizeEnumInput(value, FONT_ALIASES))
  @IsIn(READING_FONTS, {
    message: `font must be one of: ${READING_FONTS.join(', ')}`,
  })
  font?: ReadingFont;

  @ApiPropertyOptional({
    type: Number,
    minimum: TEXT_SIZE_MIN,
    maximum: TEXT_SIZE_MAX,
    default: DEFAULT_READING_DISPLAY_SETTINGS.textSize,
    example: 100,
    description: `Text size percentage (${TEXT_SIZE_MIN} to ${TEXT_SIZE_MAX})`,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: 'textSize must be an integer percentage' })
  @Min(TEXT_SIZE_MIN, {
    message: `textSize must be at least ${TEXT_SIZE_MIN}`,
  })
  @Max(TEXT_SIZE_MAX, {
    message: `textSize must be at most ${TEXT_SIZE_MAX}`,
  })
  textSize?: number;

  @ApiPropertyOptional({
    enum: LINE_SPACINGS,
    default: DEFAULT_READING_DISPLAY_SETTINGS.lineSpacing,
    example: 'standard',
    description: 'Line spacing preset: standard, roomy, or extra',
  })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => normalizeEnumInput(value))
  @IsIn(LINE_SPACINGS, {
    message: `lineSpacing must be one of: ${LINE_SPACINGS.join(', ')}`,
  })
  lineSpacing?: LineSpacing;

  @ApiPropertyOptional({
    type: Boolean,
    default: DEFAULT_READING_DISPLAY_SETTINGS.widerSpacing,
    example: false,
    description: 'Wider letter and word spacing toggle',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: 'widerSpacing must be a boolean' })
  widerSpacing?: boolean;

  @ApiPropertyOptional({
    enum: PAGE_COLORS,
    default: DEFAULT_READING_DISPLAY_SETTINGS.pageColor,
    example: 'white',
    description:
      'Page colour theme: white, cream, soft_blue, soft_green, or dim',
  })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => normalizeEnumInput(value))
  @IsIn(PAGE_COLORS, {
    message: `pageColor must be one of: ${PAGE_COLORS.join(', ')}`,
  })
  pageColor?: PageColor;

  @ApiPropertyOptional({
    type: Boolean,
    default: DEFAULT_READING_DISPLAY_SETTINGS.readAloud,
    example: true,
    description: 'Read aloud toggle ("Select any text to hear it read out")',
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean({ message: 'readAloud must be a boolean' })
  readAloud?: boolean;
}

export class ReadingDisplaySettingsDataDto {
  @ApiProperty({ enum: READING_FONTS, example: 'standard' })
  font: ReadingFont;

  @ApiProperty({ type: Number, example: 100 })
  textSize: number;

  @ApiProperty({ enum: LINE_SPACINGS, example: 'standard' })
  lineSpacing: LineSpacing;

  @ApiProperty({ type: Boolean, example: false })
  widerSpacing: boolean;

  @ApiProperty({ enum: PAGE_COLORS, example: 'white' })
  pageColor: PageColor;

  @ApiProperty({ type: Boolean, example: false })
  readAloud: boolean;

  @ApiProperty({
    type: Boolean,
    example: false,
    description: 'True when any setting differs from the standard defaults',
  })
  isCustom: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-12-02T09:00:00.000Z',
  })
  updatedAt: string | null;
}

export class ReadingDisplaySettingsResponseDto {
  @ApiProperty({ example: 'success' })
  status: string;

  @ApiProperty({ example: 200 })
  statusCode: number;

  @ApiProperty({ example: 'Reading & display settings fetched successfully' })
  message: string;

  @ApiProperty({ type: ReadingDisplaySettingsDataDto })
  data: ReadingDisplaySettingsDataDto;
}
