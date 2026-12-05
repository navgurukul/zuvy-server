jest.mock('src/db', () => ({ db: {} }));

import {
  BadRequestException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { db } from 'src/db';
import {
  DEFAULT_READING_DISPLAY_SETTINGS,
  SaveReadingDisplayDto,
} from './dto/reading-display.dto';
import { ReadingDisplayController } from './reading-display.controller';
import { ReadingDisplayService } from './reading-display.service';

describe('ReadingDisplayService', () => {
  const mockDb = db as any;
  let service: ReadingDisplayService;

  beforeEach(() => {
    service = new ReadingDisplayService();
    jest.clearAllMocks();
  });

  const mockSelectRow = (row: any) => {
    mockDb.select = jest.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => (row ? [row] : []),
        }),
      }),
    }));
  };

  const mockInsertReturning = (returnedRow: any) => {
    let capturedInsert: any;
    let capturedUpdateSet: any;

    mockDb.insert = jest.fn(() => ({
      values: (vals: any) => {
        capturedInsert = vals;
        return {
          onConflictDoUpdate: (conflictArgs: any) => {
            capturedUpdateSet = conflictArgs.set;
            return {
              returning: async () => [returnedRow],
            };
          },
        };
      },
    }));

    return {
      getCapturedInsert: () => capturedInsert,
      getCapturedUpdateSet: () => capturedUpdateSet,
    };
  };

  it('returns standard defaults when user has no saved settings', async () => {
    mockSelectRow(null);

    const res = await service.getSettings(42);

    expect(res).toEqual({
      status: 'success',
      statusCode: 200,
      message: 'Reading & display settings fetched successfully',
      data: {
        ...DEFAULT_READING_DISPLAY_SETTINGS,
        isCustom: false,
        updatedAt: null,
      },
    });
  });

  it('returns saved settings and marks isCustom=true when any field differs from standard', async () => {
    mockSelectRow({
      id: 1,
      userId: BigInt(42),
      font: 'standard',
      textSize: 100,
      lineSpacing: 'standard',
      widerSpacing: false,
      pageColor: 'white',
      readAloud: true,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:05:00.000Z',
    });

    const res = await service.getSettings(42);

    expect(res).toEqual({
      status: 'success',
      statusCode: 200,
      message: 'Reading & display settings fetched successfully',
      data: {
        font: 'standard',
        textSize: 100,
        lineSpacing: 'standard',
        widerSpacing: false,
        pageColor: 'white',
        readAloud: true,
        isCustom: true,
        updatedAt: '2026-12-02T09:05:00.000Z',
      },
    });
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  it('upserts partial changes while filling defaults on insert and only updating provided fields', async () => {
    const capture = mockInsertReturning({
      id: 2,
      userId: BigInt(99),
      font: 'lexend',
      textSize: 100,
      lineSpacing: 'standard',
      widerSpacing: false,
      pageColor: 'white',
      readAloud: true,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:10:00.000Z',
    });

    const res = await service.saveSettings(99, {
      font: 'lexend',
      readAloud: true,
    });

    expect(capture.getCapturedInsert()).toMatchObject({
      userId: BigInt(99),
      font: 'lexend',
      textSize: 100,
      lineSpacing: 'standard',
      widerSpacing: false,
      pageColor: 'white',
      readAloud: true,
    });
    expect(capture.getCapturedUpdateSet()).toEqual({
      font: 'lexend',
      readAloud: true,
      updatedAt: expect.any(String),
    });
    expect(res).toEqual({
      status: 'success',
      statusCode: 200,
      message: 'Reading & display settings saved',
      data: {
        font: 'lexend',
        textSize: 100,
        lineSpacing: 'standard',
        widerSpacing: false,
        pageColor: 'white',
        readAloud: true,
        isCustom: true,
        updatedAt: '2026-12-02T09:10:00.000Z',
      },
    });
  });

  it('marks isCustom=false when reset to standard defaults', async () => {
    mockInsertReturning({
      id: 2,
      userId: BigInt(99),
      ...DEFAULT_READING_DISPLAY_SETTINGS,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:15:00.000Z',
    });

    const res = await service.saveSettings(99, {
      ...DEFAULT_READING_DISPLAY_SETTINGS,
    });

    expect(res.data.isCustom).toBe(false);
    expect(res.data).toMatchObject(DEFAULT_READING_DISPLAY_SETTINGS);
  });
});

describe('ReadingDisplayController', () => {
  const mockService = {
    getSettings: jest.fn(),
    saveSettings: jest.fn(),
  };
  let controller: ReadingDisplayController;

  beforeEach(() => {
    controller = new ReadingDisplayController(mockService as any);
    jest.clearAllMocks();
  });

  it('extracts userId from array-wrapped req.user for GET and POST', async () => {
    mockService.getSettings.mockResolvedValue({ status: 'success', data: {} });
    mockService.saveSettings.mockResolvedValue({ status: 'success', data: {} });

    await controller.getSettings({ user: [{ id: 123 }] });
    await controller.saveSettings(
      { user: [{ id: 123 }] },
      { pageColor: 'cream' },
    );

    expect(mockService.getSettings).toHaveBeenCalledWith(123);
    expect(mockService.saveSettings).toHaveBeenCalledWith(123, {
      pageColor: 'cream',
    });
  });

  it('throws UnauthorizedException when req.user has no id', async () => {
    await expect(controller.getSettings({})).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      controller.saveSettings({ user: [] }, { readAloud: true }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('SaveReadingDisplayDto validation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  });

  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, {
      type: 'body',
      metatype: SaveReadingDisplayDto,
    });

  it('accepts canonical values and normalizes UI display labels', async () => {
    const dto = await validate({
      font: 'Atkinson Hyperlegible',
      textSize: 120,
      lineSpacing: 'Roomy',
      widerSpacing: true,
      pageColor: 'Soft blue',
      readAloud: true,
    });

    expect(dto).toEqual({
      font: 'atkinson_hyperlegible',
      textSize: 120,
      lineSpacing: 'roomy',
      widerSpacing: true,
      pageColor: 'soft_blue',
      readAloud: true,
    });

    const dyslexic = await validate({
      font: 'OpenDyslexic',
      pageColor: 'Soft green',
    });
    expect(dyslexic).toEqual({
      font: 'open_dyslexic',
      pageColor: 'soft_green',
    });
  });

  it('rejects invalid enums, out-of-range textSize, nulls, and unknown fields', async () => {
    await expect(validate({ font: 'comic_sans' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ lineSpacing: 'huge' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ pageColor: 'purple' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ textSize: 40 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ textSize: 250 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ textSize: 110.5 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ readAloud: 'yes' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ font: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate({ unknownField: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
