import { HttpStatus, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db } from 'src/db';
import { zuvyReadingDisplaySettings } from 'drizzle/schema';
import {
  DEFAULT_READING_DISPLAY_SETTINGS,
  LineSpacing,
  PageColor,
  ReadingDisplaySettingsDataDto,
  ReadingFont,
  SaveReadingDisplayDto,
} from './dto/reading-display.dto';

type SettingsFields = {
  font: ReadingFont;
  textSize: number;
  lineSpacing: LineSpacing;
  widerSpacing: boolean;
  pageColor: PageColor;
  readAloud: boolean;
};

export function isCustomSettings(settings: SettingsFields): boolean {
  return (
    settings.font !== DEFAULT_READING_DISPLAY_SETTINGS.font ||
    settings.textSize !== DEFAULT_READING_DISPLAY_SETTINGS.textSize ||
    settings.lineSpacing !== DEFAULT_READING_DISPLAY_SETTINGS.lineSpacing ||
    settings.widerSpacing !== DEFAULT_READING_DISPLAY_SETTINGS.widerSpacing ||
    settings.pageColor !== DEFAULT_READING_DISPLAY_SETTINGS.pageColor ||
    settings.readAloud !== DEFAULT_READING_DISPLAY_SETTINGS.readAloud
  );
}

function toResponseData(
  row?: typeof zuvyReadingDisplaySettings.$inferSelect | null,
): ReadingDisplaySettingsDataDto {
  if (!row) {
    return {
      ...DEFAULT_READING_DISPLAY_SETTINGS,
      isCustom: false,
      updatedAt: null,
    };
  }

  const settings: SettingsFields = {
    font: row.font as ReadingFont,
    textSize: row.textSize,
    lineSpacing: row.lineSpacing as LineSpacing,
    widerSpacing: row.widerSpacing,
    pageColor: row.pageColor as PageColor,
    readAloud: row.readAloud,
  };

  return {
    ...settings,
    isCustom: isCustomSettings(settings),
    updatedAt: row.updatedAt ?? null,
  };
}

@Injectable()
export class ReadingDisplayService {
  /**
   * Returns the user's saved Reading & display preferences, or the standard
   * defaults if the user has never saved custom preferences.
   */
  async getSettings(userId: number | string | bigint) {
    const [row] = await db
      .select()
      .from(zuvyReadingDisplaySettings)
      .where(eq(zuvyReadingDisplaySettings.userId, BigInt(userId)))
      .limit(1);

    return {
      status: 'success',
      statusCode: HttpStatus.OK,
      message: 'Reading & display settings fetched successfully',
      data: toResponseData(row),
    };
  }

  /**
   * Creates or updates the user's Reading & display preferences.
   * Any omitted field defaults to standard on first save and preserves its
   * existing value on subsequent updates.
   */
  async saveSettings(
    userId: number | string | bigint,
    payload: SaveReadingDisplayDto,
  ) {
    const now = new Date().toISOString();
    const uid = BigInt(userId);

    const insertValues = {
      userId: uid,
      font: payload.font ?? DEFAULT_READING_DISPLAY_SETTINGS.font,
      textSize: payload.textSize ?? DEFAULT_READING_DISPLAY_SETTINGS.textSize,
      lineSpacing:
        payload.lineSpacing ?? DEFAULT_READING_DISPLAY_SETTINGS.lineSpacing,
      widerSpacing:
        payload.widerSpacing ?? DEFAULT_READING_DISPLAY_SETTINGS.widerSpacing,
      pageColor:
        payload.pageColor ?? DEFAULT_READING_DISPLAY_SETTINGS.pageColor,
      readAloud:
        payload.readAloud ?? DEFAULT_READING_DISPLAY_SETTINGS.readAloud,
      createdAt: now,
      updatedAt: now,
    };

    const updateSet: Partial<typeof insertValues> = { updatedAt: now };
    if (payload.font !== undefined) updateSet.font = payload.font;
    if (payload.textSize !== undefined) updateSet.textSize = payload.textSize;
    if (payload.lineSpacing !== undefined) {
      updateSet.lineSpacing = payload.lineSpacing;
    }
    if (payload.widerSpacing !== undefined) {
      updateSet.widerSpacing = payload.widerSpacing;
    }
    if (payload.pageColor !== undefined) {
      updateSet.pageColor = payload.pageColor;
    }
    if (payload.readAloud !== undefined) {
      updateSet.readAloud = payload.readAloud;
    }

    const [saved] = await db
      .insert(zuvyReadingDisplaySettings)
      .values(insertValues)
      .onConflictDoUpdate({
        target: zuvyReadingDisplaySettings.userId,
        set: updateSet,
      })
      .returning();

    return {
      status: 'success',
      statusCode: HttpStatus.OK,
      message: 'Reading & display settings saved',
      data: toResponseData(saved),
    };
  }
}
