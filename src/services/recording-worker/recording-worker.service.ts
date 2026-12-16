import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { ZoomService } from '../zoom/zoom.service';
import { OnModuleInit } from '@nestjs/common';
import { RecordingWorkerTriggerService } from './recording-worker-trigger.service';
import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import { google } from 'googleapis';
import { Subject } from 'rxjs';
import { resolveDownloadAuth } from './recording-download-auth';

const RECORDING_WORKER_ENABLED =
  process.env.RECORDING_WORKER_ENABLED === 'true';

const YOUTUBE_UPLOAD_ENABLED = process.env.YOUTUBE_UPLOAD_ENABLED === 'true';

const MAX_RETRIES = 5;

type RecordingJob = {
  id: number;
  session_id?: number;
  mentor_booking_id?: number;
  zoom_meeting_id: string;
  zoom_meeting_uuid?: string | null;
  zoom_recording_id?: string | null;
  zoom_recording_manifest?: RecordingSegment[] | string | null;
  local_segment_paths?: string[] | string | null;
  status: string;
  retry_count: number;
  drive_link?: string | null;
  table: 'session' | 'mentor';
};

type RecordingSegment = {
  id: string;
  download_url?: string;
  recording_type?: string;
  file_type?: string;
  file_size?: number;
  recording_start?: string;
  recording_end?: string;
  meeting_uuid?: string;
  // Zoom's `rec/webhook_download/...` URLs only accept the `download_token`
  // issued alongside the `recording.completed` webhook — not our S2S OAuth
  // API token. Captured at ingest time; absent for segments backfilled from
  // a live REST API refetch (those carry a `rec/download/...` URL instead,
  // which does accept the OAuth token).
  download_token?: string;
};

@Injectable()
export class RecordingWorkerService implements OnModuleInit {
  private readonly logger = new Logger(RecordingWorkerService.name);
  private youtube: any;
  private isWorkerRunning = false;

  onModuleInit() {
    this.trigger.onTrigger().subscribe(async () => {
      try {
        this.logger.log('⚡ Immediate worker execution triggered by webhook');
        await this.runWorkerOnce(); // reuse existing logic
      } catch (err) {
        this.logger.error('Triggered worker execution failed', err);
      }
    });

    if (RECORDING_WORKER_ENABLED) {
      setInterval(async () => {
        try {
          await this.runWorkerOnce();
        } catch (err) {
          this.logger.error('Scheduled recording worker execution failed', err);
        }
      }, 5000);
    }
  }

  constructor(
    private readonly zoomService: ZoomService,
    private readonly trigger: RecordingWorkerTriggerService,
  ) {
    const oAuth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      'https://developers.google.com/oauthplayground',
    );

    oAuth2Client.setCredentials({
      refresh_token: process.env.GOOGLE_YT_REFRESH_TOKEN,
    });

    this.youtube = google.youtube({
      version: 'v3',
      auth: oAuth2Client,
    });
  }

  private getTableName(job: RecordingJob): string {
    return job.table === 'mentor'
      ? 'zuvy_mentor_session_recordings'
      : 'zuvy_session_recordings';
  }

  private parseJsonArray<T>(value: T[] | string | null | undefined): T[] {
    if (!value) return [];
    if (Array.isArray(value)) return value;

    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private getRecordingPrefix(job: any): string {
    return job.table === 'mentor'
      ? `mentor-${job.mentor_booking_id}`
      : `${job.session_id}`;
  }

  private getSegmentFileName(
    job: any,
    segment: RecordingSegment,
    index: number,
  ) {
    const safeId = String(segment.id || `segment-${index + 1}`).replace(
      /[^a-zA-Z0-9_-]/g,
      '_',
    );

    return `${this.getRecordingPrefix(job)}-${String(index + 1).padStart(
      2,
      '0',
    )}-${safeId}.mp4`;
  }

  private getMergedFileName(job: any): string {
    // Segment-count-aware: if a job is reopened with more segments than a
    // prior merge (e.g. a second recording instance arrived after upload),
    // this naturally avoids colliding with — and silently reusing — a stale
    // merged file left over from the earlier, incomplete segment set.
    const segmentsCount = job.segments_count || 0;
    return `${this.getRecordingPrefix(job)}-merged-${segmentsCount}.mp4`;
  }

  private getTypePriority(type = ''): number {
    if (type === 'speaker_view') return 0;
    if (type.includes('shared_screen_with_speaker')) return 1;
    if (type === 'gallery_view') return 2;
    return 3;
  }

  private buildSegmentManifest(
    files: any[],
    meetingUuid?: string | null,
    downloadToken?: string | null,
  ) {
    const mp4Files = (files || [])
      .filter((f: any) => f.file_type === 'MP4')
      .filter((f: any) => !String(f.recording_type || '').includes('chat'));

    const grouped = new Map<string, any[]>();
    for (const file of mp4Files) {
      const key = `${file.recording_start || ''}|${file.recording_end || ''}`;
      const existing = grouped.get(key) || [];
      existing.push(file);
      grouped.set(key, existing);
    }

    return Array.from(grouped.values())
      .map(
        (group) =>
          group.sort((a, b) => {
            const priority =
              this.getTypePriority(a.recording_type) -
              this.getTypePriority(b.recording_type);

            if (priority !== 0) return priority;
            return Number(b.file_size || 0) - Number(a.file_size || 0);
          })[0],
      )
      .sort(
        (a, b) =>
          new Date(a.recording_start || 0).getTime() -
          new Date(b.recording_start || 0).getTime(),
      )
      .map((f) => ({
        id: f.id,
        download_url: f.download_url,
        recording_type: f.recording_type,
        file_type: f.file_type,
        file_size: f.file_size,
        recording_start: f.recording_start,
        recording_end: f.recording_end,
        meeting_uuid: f.meeting_uuid || meetingUuid || f.meeting_id,
        download_token: downloadToken || undefined,
      }));
  }

  // =====================================================
  // INGEST recording.completed (MERGES MULTIPLE INSTANCES OF
  // THE SAME MEETING INTO ONE ROW INSTEAD OF OVERWRITING)
  // =====================================================
  async ingestRecordingCompleted(params: {
    table: 'session' | 'mentor';
    ownerId: number;
    meetingId: string;
    meetingUuid: string | null;
    recordingFiles: any[];
    fallbackStartTime?: string | null;
    downloadToken?: string | null;
  }) {
    const tableName =
      params.table === 'mentor'
        ? 'zuvy_mentor_session_recordings'
        : 'zuvy_session_recordings';
    const ownerColumn =
      params.table === 'mentor' ? 'mentor_booking_id' : 'session_id';

    const newManifest = this.buildSegmentManifest(
      params.recordingFiles,
      params.meetingUuid,
      params.downloadToken,
    );

    this.logger.log({
      msg: 'ingestRecordingCompleted: instance received',
      table: params.table,
      ownerId: params.ownerId,
      meetingId: params.meetingId,
      meetingUuid: params.meetingUuid,
      newSegmentIds: newManifest.map((s) => s.id),
    });

    // Wrapped in a transaction with a row lock (SELECT ... FOR UPDATE) so two
    // instances of the same meeting arriving close together — or a webhook
    // landing while the worker is mid-pipeline on this same row — can't race:
    // without this, a plain read-then-write here can lose one side's merge
    // (this is what happened for session 1928 / meeting 85638002558 — the
    // second instance's segment silently replaced the first's instead of
    // being combined with it).
    await db.transaction(async (tx) => {
      const existing = await tx.execute(sql`
        SELECT * FROM ${sql.raw(tableName)}
        WHERE ${sql.raw(ownerColumn)} = ${params.ownerId}
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `);

      const row: any = existing.rows?.[0];

      // No row yet for this owner — plain first-instance insert.
      if (!row) {
        this.logger.log({
          msg: 'ingestRecordingCompleted: no existing row, inserting fresh',
          table: params.table,
          ownerId: params.ownerId,
          meetingUuid: params.meetingUuid,
          segmentCount: newManifest.length,
        });

        await tx.execute(sql`
          INSERT INTO ${sql.raw(tableName)} (
            ${sql.raw(ownerColumn)},
            zoom_meeting_id,
            zoom_meeting_uuid,
            zoom_recording_id,
            zoom_recording_manifest,
            ingested_meeting_uuids,
            metadata_verified,
            status,
            recording_start,
            recording_end,
            segments_count,
            retry_count
          ) VALUES (
            ${params.ownerId},
            ${params.meetingId},
            ${params.meetingUuid},
            ${newManifest[0]?.id ?? null},
            ${JSON.stringify(newManifest)},
            ${JSON.stringify(params.meetingUuid ? [params.meetingUuid] : [])},
            TRUE,
            'DISCOVERED',
            ${newManifest[0]?.recording_start ?? params.fallbackStartTime ?? null},
            ${newManifest[newManifest.length - 1]?.recording_end ?? null},
            ${newManifest.length},
            0
          )
        `);
        return;
      }

      const ingestedUuids = this.parseJsonArray<string>(
        row.ingested_meeting_uuids,
      );

      // Idempotent: this exact instance was already folded in (webhook redelivery).
      if (params.meetingUuid && ingestedUuids.includes(params.meetingUuid)) {
        this.logger.log({
          msg: 'ingestRecordingCompleted: instance already ingested, no-op',
          rowId: row.id,
          meetingUuid: params.meetingUuid,
        });
        return;
      }

      const existingManifest = this.parseJsonArray<RecordingSegment>(
        row.zoom_recording_manifest,
      );
      const segmentMap = new Map<string, RecordingSegment>();
      for (const seg of existingManifest) {
        if (seg?.id) segmentMap.set(seg.id, seg);
      }
      for (const seg of newManifest) {
        if (seg?.id) segmentMap.set(seg.id, seg);
      }
      const combinedManifest = Array.from(segmentMap.values()).sort(
        (a, b) =>
          new Date(a.recording_start || 0).getTime() -
          new Date(b.recording_start || 0).getTime(),
      );
      const updatedIngestedUuids = params.meetingUuid
        ? Array.from(new Set([...ingestedUuids, params.meetingUuid]))
        : ingestedUuids;

      const currentStatus = String(row.status || '').toUpperCase();

      this.logger.log({
        msg: 'ingestRecordingCompleted: merging into existing row',
        rowId: row.id,
        currentStatus,
        existingSegmentIds: existingManifest.map((s) => s.id),
        newSegmentIds: newManifest.map((s) => s.id),
        combinedSegmentCount: combinedManifest.length,
        ingestedUuidsBefore: ingestedUuids,
        ingestedUuidsAfter: updatedIngestedUuids,
      });

      if (currentStatus === 'COMPLETED') {
        // New segments arrived after this session was already uploaded —
        // reopen it, send it back through download/merge/upload with the
        // full combined segment set, and queue the old video for deletion.
        await tx.execute(sql`
          UPDATE ${sql.raw(tableName)}
          SET
            zoom_meeting_id = ${params.meetingId},
            zoom_meeting_uuid = ${params.meetingUuid},
            zoom_recording_id = ${combinedManifest[0]?.id ?? null},
            zoom_recording_manifest = ${JSON.stringify(combinedManifest)},
            ingested_meeting_uuids = ${JSON.stringify(updatedIngestedUuids)},
            metadata_verified = TRUE,
            segments_count = ${combinedManifest.length},
            recording_start = ${combinedManifest[0]?.recording_start ?? row.recording_start},
            recording_end = ${combinedManifest[combinedManifest.length - 1]?.recording_end ?? row.recording_end},
            status = 'METADATA_READY',
            merged_file_path = NULL,
            is_final_merged = FALSE,
            previous_drive_file_id = ${row.drive_file_id ?? row.previous_drive_file_id ?? null},
            drive_file_id = NULL,
            drive_link = NULL,
            updated_at = NOW()
          WHERE id = ${row.id}
        `);
        return;
      }

      if (currentStatus === 'FAILED' || currentStatus === 'PERMANENT_FAILED') {
        // New data arrived for a job that had given up — worth a fresh attempt.
        await tx.execute(sql`
          UPDATE ${sql.raw(tableName)}
          SET
            zoom_meeting_id = ${params.meetingId},
            zoom_meeting_uuid = ${params.meetingUuid},
            zoom_recording_id = ${combinedManifest[0]?.id ?? null},
            zoom_recording_manifest = ${JSON.stringify(combinedManifest)},
            ingested_meeting_uuids = ${JSON.stringify(updatedIngestedUuids)},
            metadata_verified = TRUE,
            segments_count = ${combinedManifest.length},
            recording_start = ${combinedManifest[0]?.recording_start ?? row.recording_start},
            recording_end = ${combinedManifest[combinedManifest.length - 1]?.recording_end ?? row.recording_end},
            status = 'METADATA_READY',
            retry_count = 0,
            last_error = NULL,
            updated_at = NOW()
          WHERE id = ${row.id}
        `);
        return;
      }

      // Still mid-pipeline / not yet processed — just fold the new segments in.
      // mergeRecording() re-reads the row fresh before merging, so an in-flight
      // job naturally picks up the fuller manifest on its current or next pass.
      await tx.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET
          zoom_meeting_id = ${params.meetingId},
          zoom_meeting_uuid = ${params.meetingUuid},
          zoom_recording_id = ${combinedManifest[0]?.id ?? null},
          zoom_recording_manifest = ${JSON.stringify(combinedManifest)},
          ingested_meeting_uuids = ${JSON.stringify(updatedIngestedUuids)},
          metadata_verified = TRUE,
          segments_count = ${combinedManifest.length},
          recording_start = ${combinedManifest[0]?.recording_start ?? row.recording_start},
          recording_end = ${combinedManifest[combinedManifest.length - 1]?.recording_end ?? row.recording_end},
          updated_at = NOW()
        WHERE id = ${row.id}
      `);
    });
  }

  /////////////helper function for logging job details/////////////
  private logJob(
    level: 'log' | 'warn' | 'error' | 'debug',
    job: RecordingJob,
    message: string,
    extra?: Record<string, any>,
  ) {
    this.logger[level]({
      msg: message,
      jobId: job.id,
      sessionId: job.session_id,
      mentorBookingId: job.mentor_booking_id,
      table: job.table,
      status: job.status,
      retry: job.retry_count,
      ...extra,
    });
  }

  // =====================================================
  // WORKER LOOP (FEATURE-FLAG PROTECTED)
  // =====================================================
  async runWorkerOnce() {
    if (!RECORDING_WORKER_ENABLED) {
      // this.logger.debug('Recording worker disabled by env flag');
      return;
    }

    if (this.isWorkerRunning) {
      // this.logger.debug('Recording worker already running, skipping tick.');
      return;
    }

    this.isWorkerRunning = true;

    try {
      while (true) {
        const job = await this.pickJob();

        if (!job) {
          break;
        }

        // this.logger.log(`Picked recording job ${job.id}`);
        await this.processJob(job);
      }
    } finally {
      this.isWorkerRunning = false;
    }
  }

  // =====================================================
  // PICK ONE JOB (ROW-LOCKED, SAFE FOR MULTI-INSTANCE)
  // =====================================================
  private async pickJob(): Promise<RecordingJob | null> {
    // First try session recordings
    console.log('pickJob:-Picking a recording job');
    let result = await db.execute(sql`
    UPDATE zuvy_session_recordings
    SET
      status = CASE
        WHEN status IN ('DISCOVERED', 'FAILED') THEN 'PROCESSING_METADATA'
        WHEN status = 'METADATA_READY' THEN 'PROCESSING_DOWNLOAD'
        WHEN status = 'DOWNLOADING' THEN 'DOWNLOADED'
        WHEN status = 'DOWNLOADED' THEN 'MERGING'
        WHEN status = 'MERGED' THEN 'PROCESSING_UPLOAD'
        ELSE status
      END,
      updated_at = NOW()
    WHERE id = (
      SELECT id
      FROM zuvy_session_recordings
      WHERE status IN ('DISCOVERED', 'FAILED', 'METADATA_READY', 'DOWNLOADING', 'DOWNLOADED', 'MERGED')
        AND status NOT LIKE 'PROCESSING_%'
        AND status != 'PERMANENT_FAILED'
        AND drive_link IS NULL
        AND retry_count < ${MAX_RETRIES}
        AND (next_retry_at IS NULL OR next_retry_at <= NOW())
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING *, 'session' as table
  `);

    if (result.rows?.[0]) {
      return { ...result.rows[0], table: 'session' } as RecordingJob;
    }

    // Then try mentor recordings.
    //
    // Mentor recording jobs are enqueued at BOOKING time (bookSlot), which
    // can be days or weeks before the session actually happens — unlike
    // zuvy_session_recordings' jobs, which are only discovered once a real
    // Zoom recording exists. Without this join+filter, a job sitting in
    // DISCOVERED since booking time gets picked up immediately, tries to
    // fetch Zoom recording metadata that can't exist yet, and burns through
    // all 5 retries (exponential backoff capped at 15m) to PERMANENT_FAILED
    // long before the session starts. Gating on the slot's own end time
    // means the first real attempt only happens once the session could
    // plausibly have a recording. `FOR UPDATE OF r` scopes the row lock to
    // the recordings table only — without it, Postgres would also try to
    // lock the joined booking/availability rows, which bookSlot and
    // acceptReschedule already lock with their own `.for('update')`, risking
    // a deadlock between this cron and live booking traffic. Also excludes
    // cancelled bookings (b.status != 'cancelled') — a cancelled booking's
    // Zoom meeting is already deleted (see cancelBooking), so attempting it
    // would just poll Zoom for a meeting that no longer exists and mark the
    // recording falsely failed.
    result = await db.execute(sql`
    UPDATE zuvy_mentor_session_recordings
    SET
      status = CASE
        WHEN status IN ('DISCOVERED', 'FAILED') THEN 'PROCESSING_METADATA'
        WHEN status = 'METADATA_READY' THEN 'PROCESSING_DOWNLOAD'
        WHEN status = 'DOWNLOADING' THEN 'DOWNLOADED'
        WHEN status = 'DOWNLOADED' THEN 'MERGING'
        WHEN status = 'MERGED' THEN 'PROCESSING_UPLOAD'
        ELSE status
      END,
      updated_at = NOW()
    WHERE id = (
      SELECT r.id
      FROM zuvy_mentor_session_recordings r
      JOIN zuvy_mentor_slot_booking b ON b.id = r.mentor_booking_id
      JOIN zuvy_mentor_slot_availability a ON a.id = b.slot_availability_id
      WHERE r.status IN ('DISCOVERED', 'FAILED', 'METADATA_READY', 'DOWNLOADING', 'DOWNLOADED', 'MERGED')
        AND r.status NOT LIKE 'PROCESSING_%'
        AND r.status != 'PERMANENT_FAILED'
        AND r.drive_link IS NULL
        AND r.retry_count < ${MAX_RETRIES}
        AND (r.next_retry_at IS NULL OR r.next_retry_at <= NOW())
        AND a.slot_end_date_time <= NOW()
        AND b.status != 'cancelled'
      ORDER BY r.created_at ASC
      FOR UPDATE OF r SKIP LOCKED
      LIMIT 1
    )
    RETURNING *, 'mentor' as table
  `);

    if (result.rows?.[0]) {
      return { ...result.rows[0], table: 'mentor' } as RecordingJob;
    }

    return null;
  }

  // =====================================================
  // STATE MACHINE
  // =====================================================
  private async processJob(job: any) {
    try {
      console.log(
        `processJob:-Processing recording job ${job.id} with status ${job.status}`,
      );
      const status = String(job.status).trim().toUpperCase();

      this.logJob('log', job, 'Processing recording job');

      switch (status) {
        case 'PROCESSING_METADATA':
          await this.fetchZoomMetadata(job);
          break;

        case 'PROCESSING_DOWNLOAD':
          await this.downloadRecording(job);
          break;

        case 'DOWNLOADED':
        case 'MERGING':
          await this.mergeRecording(job);
          break;

        case 'MERGED':
          await this.uploadToYoutube(job);
          break;

        case 'PROCESSING_UPLOAD':
          await this.uploadToYoutube(job);
          break;

        case 'PERMANENT_FAILED':
          this.logger.warn(
            `Skipping permanently failed recording job ${job.id}`,
          );
          return;

        default:
          this.logger.warn(
            `Unknown recording job status "${job.status}" for job ${job.id}`,
          );
          return;
      }
    } catch (error: any) {
      await this.markFailed(job, error);
    }
  }

  // =====================================================
  // RETRY BACKOFF HELPER (EXPONENTIAL + JITTER)
  // =====================================================
  private computeNextRetry(retryCount: number): Date {
    const baseSeconds = Math.min(
      60 * Math.pow(2, retryCount), // 1m, 2m, 4m, 8m...
      15 * 60, // cap at 15 minutes
    );

    const jitter = Math.floor(Math.random() * 30); // 0–30s
    return new Date(Date.now() + (baseSeconds + jitter) * 1000);
  }

  // =====================================================
  // STEP 1 — FETCH ZOOM METADATA
  // =====================================================
  private async fetchZoomMetadata(job: any) {
    // pickJob()'s snapshot can be stale by the time this actually runs (e.g.
    // picked right after a bootstrap insert, before any webhook landed) — a
    // slow in-flight call here must not blind-overwrite a manifest that
    // ingestRecordingCompleted() has since merged from multiple instances.
    // Re-read fresh, same discipline mergeRecording() already follows.
    const freshTable =
      job.table === 'mentor'
        ? sql.raw('zuvy_mentor_session_recordings')
        : sql.raw('zuvy_session_recordings');
    const fresh = await db.execute(sql`
      SELECT * FROM ${freshTable} WHERE id = ${job.id}
    `);
    if (fresh.rows?.[0]) {
      job = { ...job, ...fresh.rows[0] };
    }

    // ---------------------------------------------------
    // Metadata already provided by webhook
    // ---------------------------------------------------
    if (
      job.metadata_verified === true &&
      job.zoom_recording_id &&
      job.zoom_recording_manifest &&
      job.segments_count > 0
    ) {
      this.logJob(
        'log',
        job,
        'Metadata already present from webhook. Skipping Zoom API.',
      );

      if (job.table === 'mentor') {
        await db.execute(sql`
        UPDATE zuvy_mentor_session_recordings
        SET
          status = 'METADATA_READY'
        WHERE id = ${job.id}
          AND status = 'PROCESSING_METADATA'
      `);
      } else {
        await db.execute(sql`
        UPDATE zuvy_session_recordings
        SET
          status = 'METADATA_READY'
        WHERE id = ${job.id}
          AND status = 'PROCESSING_METADATA'
      `);
      }

      return;
    }

    let recResp: any;

    try {
      this.logJob(
        'debug',
        job,
        'Fetching all Zoom meeting instances and recordings',
        {
          meetingId: job.zoom_meeting_id,
        },
      );

      recResp = await this.zoomService.getAllMeetingRecordings(
        job.zoom_meeting_id,
      );
      recResp.source = 'allInstances';
    } catch (err: any) {
      /**
       * CRITICAL FIX
       * Zoom returns 404 when:
       * - meeting has not ended
       * - recording is not generated yet
       *
       * This is NOT a failure.
       */
      if (err?.response?.status === 404) {
        this.logger.log(
          `Recording not available yet for job ${job.id} (meeting likely not ended). Deferring without retry penalty.`,
        );

        if (job.table === 'mentor') {
          await db.execute(sql`
            UPDATE zuvy_mentor_session_recordings
            SET
              status = 'DISCOVERED',
              next_retry_at = NOW() + INTERVAL '10 minutes'
            WHERE id = ${job.id}
          `);
        } else {
          await db.execute(sql`
            UPDATE zuvy_session_recordings
            SET
              status = 'DISCOVERED',
              next_retry_at = NOW() + INTERVAL '10 minutes'
            WHERE id = ${job.id}
          `);
        }

        return;
      }

      // Any other error is a real failure
      throw err;
    }

    const fetchedManifest = this.buildSegmentManifest(
      recResp?.recording_files || [],
      job.zoom_meeting_uuid,
    );

    const existingManifest = this.parseJsonArray<RecordingSegment>(
      job.zoom_recording_manifest,
    );
    const segmentMap = new Map<string, RecordingSegment>();
    for (const seg of existingManifest) {
      if (seg?.id) segmentMap.set(seg.id, seg);
    }
    for (const seg of fetchedManifest) {
      if (!seg?.id) continue;
      // Live REST refetches never carry a download_token (Zoom only issues
      // it via the webhook), so don't let a refresh erase one we already
      // captured for this same segment id.
      const previous = segmentMap.get(seg.id);
      segmentMap.set(seg.id, {
        ...seg,
        download_token: seg.download_token || previous?.download_token,
      });
    }

    const manifest = Array.from(segmentMap.values()).sort(
      (a, b) =>
        new Date(a.recording_start || 0).getTime() -
        new Date(b.recording_start || 0).getTime(),
    );

    this.logJob('log', job, 'Available MP4 recording files', {
      count:
        recResp?.recording_files?.filter((f: any) => f.file_type === 'MP4')
          ?.length || 0,
      selectedSegments: manifest.length,
      types: manifest.map((f: any) => ({
        id: f.id,
        recordingType: f.recording_type,
        fileSize: f.file_size,
        recordingStart: f.recording_start,
        recordingEnd: f.recording_end,
      })),
    });

    const primaryMp4 = manifest[0];

    this.logJob('log', job, 'Selected MP4 recording segments', {
      segmentCount: manifest.length,
      recordingIds: manifest.map((segment) => segment.id),
    });

    // Zoom responded, but recording not ready yet
    if (!manifest.length) {
      const nextRetryCount = job.retry_count + 1;

      // TERMINAL FAILURE (real retries only)
      if (nextRetryCount >= MAX_RETRIES) {
        this.logger.error(
          `Recording permanently failed for job ${job.id} after ${nextRetryCount} attempts`,
        );

        if (job.table === 'mentor') {
          await db.execute(sql`
            UPDATE zuvy_mentor_session_recordings
            SET
              status = 'PERMANENT_FAILED',
              retry_count = ${nextRetryCount},
              last_error = 'Recording never became available on Zoom'
            WHERE id = ${job.id}
          `);
        } else {
          await db.execute(sql`
            UPDATE zuvy_session_recordings
            SET
              status = 'PERMANENT_FAILED',
              retry_count = ${nextRetryCount},
              last_error = 'Recording never became available on Zoom'
            WHERE id = ${job.id}
          `);
        }

        return;
      }

      // RETRY LATER
      const nextRetry = this.computeNextRetry(job.retry_count);

      this.logJob('warn', job, 'Recording not ready yet; deferring');

      if (job.table === 'mentor') {
        await db.execute(sql`
          UPDATE zuvy_mentor_session_recordings
          SET
            status = 'FAILED',
            retry_count = retry_count + 1,
            next_retry_at = ${nextRetry}
          WHERE id = ${job.id}
        `);
      } else {
        await db.execute(sql`
          UPDATE zuvy_session_recordings
          SET
            status = 'FAILED',
            retry_count = retry_count + 1,
            next_retry_at = ${nextRetry}
          WHERE id = ${job.id}
        `);
      }

      return;
    }

    // Success — recording found
    this.logJob('log', job, 'Zoom recording discovered', {
      source: recResp.source,
    });

    // Guarded on metadata_verified = FALSE: the Zoom API round-trip above
    // takes real time, and a webhook can land and merge in the meantime —
    // this write must not clobber that. If it already flipped to verified,
    // this becomes a no-op instead of overwriting a merged manifest.
    if (job.table === 'mentor') {
      await db.execute(sql`
        UPDATE zuvy_mentor_session_recordings
        SET
          zoom_recording_id = ${primaryMp4.id},
          zoom_recording_manifest = ${JSON.stringify(manifest)},
          segments_count = ${manifest.length},
          metadata_verified = TRUE,
          recording_start = ${manifest[0]?.recording_start || null},
          recording_end = ${manifest[manifest.length - 1]?.recording_end || null},
          status = 'METADATA_READY'
        WHERE id = ${job.id}
      `);
    } else {
      await db.execute(sql`
        UPDATE zuvy_session_recordings
        SET
          zoom_recording_id = ${primaryMp4.id},
          zoom_recording_manifest = ${JSON.stringify(manifest)},
          segments_count = ${manifest.length},
          metadata_verified = TRUE,
          recording_start = ${manifest[0]?.recording_start || null},
          recording_end = ${manifest[manifest.length - 1]?.recording_end || null},
          status = 'METADATA_READY'
        WHERE id = ${job.id}
      `);
    }
  }

  // =====================================================
  // STEP 2 — DOWNLOAD TO TEMP (NO ZoomService CHANGE)
  // =====================================================
  private getRecordingFileName(job: any): string {
    return `${this.getRecordingPrefix(job)}-${job.zoom_recording_id}.mp4`;
  }

  private async downloadRecording(job: any) {
    const tempDir = path.join(process.cwd(), 'temp-recordings');
    console.log(`Downloading recording for job ${job}...`);
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    const manifest = this.parseJsonArray<RecordingSegment>(
      job.zoom_recording_manifest,
    );
    const segments: RecordingSegment[] = manifest.length
      ? manifest
      : job.zoom_recording_id
        ? [{ id: job.zoom_recording_id, meeting_uuid: job.zoom_meeting_uuid }]
        : [];

    if (!segments.length) {
      throw new Error('No Zoom recording segments found for download');
    }

    const lockPath = path.join(
      tempDir,
      `${this.getRecordingPrefix(job)}.download.lock`,
    );

    if (fs.existsSync(lockPath)) {
      this.logger.warn(`Download already in progress for job ${job.id}`);
      return;
    }

    fs.writeFileSync(lockPath, process.pid.toString());

    try {
      const downloadedPaths: string[] = [];

      for (const [index, segment] of segments.entries()) {
        const finalPath = path.join(
          tempDir,
          this.getSegmentFileName(job, segment, index),
        );

        if (!fs.existsSync(finalPath)) {
          await this.downloadRecordingToFile(
            job.zoom_meeting_id,
            segment.id,
            finalPath,
            job,
            segment.meeting_uuid,
            segment,
          );
        }

        downloadedPaths.push(path.basename(finalPath));
      }

      if (job.table === 'mentor') {
        await db.execute(sql`
          UPDATE zuvy_mentor_session_recordings
          SET
            local_segment_paths = ${JSON.stringify(downloadedPaths)},
            segments_count = ${downloadedPaths.length},
            status = 'DOWNLOADING'
          WHERE id = ${job.id}
        `);
      } else {
        await db.execute(sql`
          UPDATE zuvy_session_recordings
          SET
            local_segment_paths = ${JSON.stringify(downloadedPaths)},
            segments_count = ${downloadedPaths.length},
            status = 'DOWNLOADING'
          WHERE id = ${job.id}
        `);
      }
    } finally {
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }

  // =====================================================
  // DOWNLOAD HELPER (LOCAL, SAFE, .part STRATEGY)
  // =====================================================
  private async downloadRecordingToFile(
    meetingId: string | number,
    recordingFileId: string,
    finalPath: string,
    job?: any,
    segmentMeetingUuid?: string | null,
    segmentObj?: RecordingSegment | null,
  ) {
    let recResp;

    this.logger.log(
      `Downloading recording file ${recordingFileId} for job ${job?.id || 'unknown'} (UUID: ${segmentMeetingUuid || job?.zoom_meeting_uuid})...`,
    );

    const uuidToUse = segmentMeetingUuid || job?.zoom_meeting_uuid;

    try {
      if (uuidToUse) {
        recResp = await this.zoomService.getZoomRecordingFilesByUuid(uuidToUse);
      } else {
        recResp = await this.zoomService.getZoomRecordingFiles(meetingId);
      }
    } catch (err: any) {
      this.logger.warn(
        `Zoom API recording lookup failed for UUID ${uuidToUse}: ${err.message}`,
      );
    }

    const file = recResp?.recording_files?.find(
      (f: any) => f.id === recordingFileId,
    );

    const rawDownloadUrl = file?.download_url || segmentObj?.download_url;

    if (!rawDownloadUrl) {
      throw new Error(
        `Zoom download URL not found (segment ${recordingFileId}, uuid ${uuidToUse || 'none'})`,
      );
    }

    const authDecision = resolveDownloadAuth(
      rawDownloadUrl,
      segmentObj?.download_token,
    );

    let downloadUrl: string;
    switch (authDecision.kind) {
      case 'already-authed':
        downloadUrl = rawDownloadUrl;
        break;
      case 'webhook-token':
        downloadUrl = `${rawDownloadUrl}?access_token=${authDecision.token}`;
        break;
      case 'oauth-token': {
        const accessToken = await this.zoomService.getAccessToken();
        downloadUrl = `${rawDownloadUrl}?access_token=${accessToken}`;
        break;
      }
    }

    this.logJob('log', job, 'Resolved recording download auth', {
      recordingFileId,
      urlKind: rawDownloadUrl.includes('/webhook_download/')
        ? 'webhook_download'
        : 'rest_download',
      authKind: authDecision.kind,
    });

    const tempPath = `${finalPath}.part`;
    const writer = fs.createWriteStream(tempPath);

    const response = await axios({
      method: 'get',
      url: downloadUrl,
      responseType: 'stream',
      maxRedirects: 5,
      timeout: 0,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    });

    // Validate response before piping
    if (response.status !== 200) {
      throw new Error(`Zoom download returned status ${response.status}`);
    }

    const contentType = response.headers['content-type'] || '';
    if (
      !contentType.includes('video') &&
      !contentType.includes('octet-stream')
    ) {
      throw new Error(`Invalid content-type for download: ${contentType}`);
    }

    return new Promise<void>((resolve, reject) => {
      response.data.pipe(writer);

      writer.on('finish', () => {
        // Validate downloaded file
        try {
          const stats = fs.statSync(tempPath);
          const targetFile = file || segmentObj;
          const expectedSize = Number(targetFile?.file_size || 0);

          this.logJob('log', job, 'Download complete - validating file', {
            downloadedSize: stats.size,
            expectedSize: expectedSize,
            filePath: finalPath,
            recordingType: targetFile?.recording_type,
          });

          // Check minimum file size (anything under 100KB is suspicious for a video)
          if (stats.size < 102400) {
            fs.unlinkSync(tempPath);
            reject(
              new Error(
                `Downloaded file too small (${stats.size} bytes) - likely error response or incomplete download`,
              ),
            );
            return;
          }

          // Allow 5% tolerance for file size variance
          if (expectedSize > 0) {
            const tolerance = expectedSize * 0.05;
            const minSize = expectedSize - tolerance;
            const maxSize = expectedSize + tolerance;

            if (stats.size < minSize || stats.size > maxSize) {
              this.logger.warn(
                `File size variance detected: expected ~${expectedSize}, got ${stats.size} (tolerance: ±5%)`,
              );
              // Continue anyway since video might have been re-encoded or metadata varies
            }
          }

          fs.renameSync(tempPath, finalPath);
          resolve();
        } catch (err) {
          try {
            fs.unlinkSync(tempPath);
          } catch {}
          reject(err);
        }
      });

      writer.on('error', (err) => {
        try {
          fs.unlinkSync(tempPath);
        } catch {}
        reject(err);
      });

      response.data.on('error', reject);
    });
  }

  // =====================================================
  // VIDEO FILE VALIDATION (FFPROBE-BASED)
  // =====================================================
  private async validateVideoFile(filePath: string): Promise<void> {
    try {
      console.log(`Validating video file ${filePath} with ffprobe...`);
      const { execSync } = require('child_process');

      try {
        // Check if ffprobe is available
        execSync('ffprobe -version', { stdio: 'ignore' });
      } catch {
        this.logger.warn(
          'ffprobe not available, skipping detailed video validation',
        );
        return; // Skip validation if ffprobe not available
      }

      // Use ffprobe to extract video metadata
      const ffprobeCmd = `ffprobe -v error -select_streams v:0 -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,duration -of default=noprint_wrappers=1 "${filePath}"`;

      let output: string;
      try {
        output = execSync(ffprobeCmd, { encoding: 'utf-8' }).toString();
      } catch (err: any) {
        throw new Error(`ffprobe failed to read file: ${err.message}`);
      }

      if (!output.includes('codec_type=v')) {
        throw new Error('No video stream detected in file');
      }

      if (!output.includes('codec_name')) {
        throw new Error(
          'Video codec information missing - file may be corrupted',
        );
      }

      // Parse basic info
      const lines = output.split('\n');
      let hasValidCodec = false;
      let duration = 0;

      for (const line of lines) {
        if (line.includes('codec_name')) {
          hasValidCodec = true;
        }
        if (line.startsWith('duration=')) {
          try {
            duration = parseFloat(line.split('=')[1]) || 0;
          } catch {}
        }
      }

      if (!hasValidCodec) {
        throw new Error(
          'Video codec not detected - file may be corrupted or incomplete',
        );
      }

      // For Zoom recordings, minimum duration should be > 5 seconds
      if (duration > 0 && duration < 5) {
        throw new Error(
          `Video duration too short (${duration.toFixed(2)}s) - file may be incomplete or corrupted`,
        );
      }

      this.logger.debug(
        `Video validation passed for ${filePath}: duration=${duration.toFixed(2)}s`,
      );
    } catch (err: any) {
      throw new Error(`Video validation error: ${err.message}`);
    }
  }

  private async mergeRecording(job: any) {
    this.logJob('log', job, 'Starting merge step');
    console.log(`Merging recording for job ${job.id}...`);

    const table =
      job.table === 'mentor'
        ? sql.raw('zuvy_mentor_session_recordings')
        : sql.raw('zuvy_session_recordings');

    const rec = await db.execute(sql`
    SELECT *
    FROM ${table}
    WHERE id = ${job.id}
  `);

    if (!rec.rows?.length) {
      throw new Error(`Recording job ${job.id} not found`);
    }

    // Always use fresh DB state
    job = {
      ...job,
      ...rec.rows[0],
    };

    const tempDir = path.join(process.cwd(), 'temp-recordings');
    const localSegmentPaths = this.parseJsonArray<string>(
      job.local_segment_paths,
    );
    const inputPaths = localSegmentPaths.length
      ? localSegmentPaths.map((storedPath) => {
          // If the stored absolute path already exists, use it.
          if (path.isAbsolute(storedPath) && fs.existsSync(storedPath)) {
            return storedPath;
          }

          // Otherwise rebuild it using the current runtime temp directory.
          return path.join(tempDir, path.basename(storedPath));
        })
      : [path.join(tempDir, this.getRecordingFileName(job))];

    const missingPath = inputPaths.find(
      (inputPath) => !fs.existsSync(inputPath),
    );
    if (missingPath) {
      throw new Error(`Recording segment missing for merge: ${missingPath}`);
    }

    const mergedPath = path.join(tempDir, this.getMergedFileName(job));

    // If already merged, skip
    if (fs.existsSync(mergedPath)) {
      this.logJob('log', job, 'Merged file already exists');
    } else {
      const { execFileSync } = require('child_process');

      try {
        if (inputPaths.length === 1) {
          fs.copyFileSync(inputPaths[0], mergedPath);
        } else {
          const concatListPath = path.join(
            tempDir,
            `${this.getRecordingPrefix(job)}-concat.txt`,
          );
          const concatList = inputPaths
            .map(
              (inputPath) =>
                `file '${inputPath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`,
            )
            .join('\n');

          fs.writeFileSync(concatListPath, concatList);

          try {
            try {
              execFileSync(
                'ffmpeg',
                [
                  '-y',
                  '-f',
                  'concat',
                  '-safe',
                  '0',
                  '-i',
                  concatListPath,
                  '-c',
                  'copy',
                  mergedPath,
                ],
                { stdio: 'ignore' },
              );
            } catch (copyErr: any) {
              this.logger.warn(
                `FFmpeg stream copy concat failed for job ${job.id}, falling back to re-encoding concat: ${copyErr.message}`,
              );
              execFileSync(
                'ffmpeg',
                [
                  '-y',
                  '-f',
                  'concat',
                  '-safe',
                  '0',
                  '-i',
                  concatListPath,
                  '-c:v',
                  'libx264',
                  '-preset',
                  'fast',
                  '-crf',
                  '23',
                  '-c:a',
                  'aac',
                  mergedPath,
                ],
                { stdio: 'ignore' },
              );
            }
          } finally {
            try {
              fs.unlinkSync(concatListPath);
            } catch {}
          }
        }
      } catch (err: any) {
        throw new Error(`FFmpeg merge failed: ${err.message}`);
      }
    }

    // Validate the merged video file output before declaring MERGED status
    try {
      await this.validateVideoFile(mergedPath);
    } catch (valErr: any) {
      this.logger.error(
        `Merged video validation failed for job ${job.id}: ${valErr.message}`,
      );
      throw new Error(`Merged video file is invalid: ${valErr.message}`);
    }

    // Update DB
    const relativeSegmentPaths = inputPaths.map((p) => path.basename(p));
    if (job.table === 'mentor') {
      await db.execute(sql`
      UPDATE zuvy_mentor_session_recordings
      SET
        local_segment_paths = ${JSON.stringify(relativeSegmentPaths)},
        segments_count = ${relativeSegmentPaths.length},
        merged_file_path = ${mergedPath},
        is_final_merged = TRUE,
        status = 'MERGED'
      WHERE id = ${job.id}
    `);
    } else {
      await db.execute(sql`
      UPDATE zuvy_session_recordings
      SET
        local_segment_paths = ${JSON.stringify(relativeSegmentPaths)},
        segments_count = ${relativeSegmentPaths.length},
        merged_file_path = ${mergedPath},
        is_final_merged = TRUE,
        status = 'MERGED'
      WHERE id = ${job.id}
    `);
    }

    this.logJob('log', job, 'Merge completed and verified', {
      mergedPath,
      segmentCount: inputPaths.length,
    });
  }
  // =====================================================
  // STEP 3 — UPLOAD TO YOUTUBE (IDEMPOTENT)
  // =====================================================
  private async getYoutubeUploadTitle(job: RecordingJob): Promise<string> {
    if (job.table === 'session') {
      const result = await db.execute(sql`
        SELECT title
        FROM zuvy_sessions
        WHERE id = ${job.session_id}
           OR zoom_meeting_id = ${job.zoom_meeting_id}
           OR meeting_id = ${job.zoom_meeting_id}
           OR zoom_meeting_uuid = ${job.zoom_meeting_uuid}
        LIMIT 1
      `);

      const title = String(result.rows?.[0]?.title || '').trim();
      if (title) return title;
    }

    return job.table === 'mentor'
      ? `Mentor session ${job.mentor_booking_id}`
      : `Session ${job.session_id}`;
  }

  private extractYoutubeVideoId(job: RecordingJob): string | null {
    if ((job as any).drive_file_id) return String((job as any).drive_file_id);
    if (!job.drive_link) return null;

    try {
      const url = new URL(job.drive_link);
      return url.searchParams.get('v');
    } catch {
      const match = job.drive_link.match(/[?&]v=([^&]+)/);
      return match?.[1] || null;
    }
  }

  private async updateYoutubeTitleIfNeeded(job: RecordingJob) {
    const videoId = this.extractYoutubeVideoId(job);
    if (!videoId) return;

    const videoTitle = await this.getYoutubeUploadTitle(job);
    if (!videoTitle || videoTitle === `Session ${job.session_id}`) return;

    await this.youtube.videos.update({
      part: ['snippet'],
      requestBody: {
        id: videoId,
        snippet: {
          title: videoTitle,
          description: 'Automated session recording upload',
          categoryId: '27',
        },
      },
    });

    this.logJob('log', job, 'YouTube title synchronized', {
      videoId,
      videoTitle,
    });
  }

  /**
   * Check 2 mandatory conditions before uploading to YouTube:
   * 1. Session scheduled end time + 5 minutes must have passed.
   * 2. Zoom meeting must not be live/ongoing AND no recordings are currently processing on Zoom Cloud.
   */
  private async checkPreUploadEligibility(
    job: any,
  ): Promise<{ eligible: boolean; reason?: string }> {
    // ---------------------------------------------------
    // Condition 1: Session scheduled End Time + 5 minutes
    // ---------------------------------------------------
    let sessionEndTime: Date | null = null;
    try {
      if (job.table === 'mentor' && job.mentor_booking_id) {
        const mentorRow = await db.execute(sql`
          SELECT end_time FROM zuvy_mentor_slot_booking WHERE id = ${job.mentor_booking_id}
        `);
        if (mentorRow.rows?.[0]?.end_time) {
          sessionEndTime = new Date(mentorRow.rows[0].end_time as any);
        }
      } else if (job.session_id) {
        const sessionRow = await db.execute(sql`
          SELECT end_time FROM zuvy_sessions WHERE id = ${job.session_id}
        `);
        if (sessionRow.rows?.[0]?.end_time) {
          sessionEndTime = new Date(sessionRow.rows[0].end_time as any);
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Failed to fetch session end time for job ${job.id}: ${err.message}`,
      );
    }

    const now = Date.now();

    if (sessionEndTime && !isNaN(sessionEndTime.getTime())) {
      const cutoffTime = sessionEndTime.getTime() + 5 * 60 * 1000;
      if (now < cutoffTime) {
        const minutesRemaining = Math.ceil((cutoffTime - now) / (1000 * 60));
        return {
          eligible: false,
          reason: `Session scheduled end time + 5 minutes has not passed yet (${minutesRemaining}m remaining until ${new Date(cutoffTime).toISOString()}).`,
        };
      }
    } else {
      // Fallback if DB end_time is missing: check recording_end + 5 minutes
      const manifest = this.parseJsonArray<RecordingSegment>(
        job.zoom_recording_manifest,
      );
      const lastSegment = manifest[manifest.length - 1];
      const lastEndTimeStr = lastSegment?.recording_end || job.recording_end;

      if (lastEndTimeStr) {
        const lastEndTime = new Date(lastEndTimeStr).getTime();
        const cutoffTime = lastEndTime + 5 * 60 * 1000;
        if (now < cutoffTime) {
          const minutesRemaining = Math.ceil((cutoffTime - now) / (1000 * 60));
          return {
            eligible: false,
            reason: `Recording quiet window (5 minutes after last segment end) has not passed yet (${minutesRemaining}m remaining).`,
          };
        }
      }
    }

    // ---------------------------------------------------
    // Condition 2: Session Live OR Zoom Cloud Recording Processing
    // ---------------------------------------------------
    try {
      const isLive = await this.zoomService.isMeetingLiveViaDashboard(
        job.zoom_meeting_id,
      );
      if (isLive) {
        return {
          eligible: false,
          reason: `Zoom meeting ${job.zoom_meeting_id} is currently live / ongoing on Zoom.`,
        };
      }
    } catch (liveErr: any) {
      this.logger.warn(
        `Live meeting check error for job ${job.id}: ${liveErr.message}`,
      );
      return {
        eligible: false,
        reason: 'Unable to verify whether the Zoom meeting is live.',
      };
    }

    try {
      const isProcessing = await this.zoomService.isRecordingProcessingOnZoom(
        job.zoom_meeting_id,
      );
      if (isProcessing) {
        return {
          eligible: false,
          reason: `A cloud recording for Zoom meeting ${job.zoom_meeting_id} is currently processing on Zoom Cloud.`,
        };
      }
    } catch (procErr: any) {
      this.logger.warn(
        `Zoom cloud processing check error for job ${job.id}: ${procErr.message}`,
      );
      return {
        eligible: false,
        reason: 'Unable to verify Zoom cloud recording processing status.',
      };
    }

    return { eligible: true };
  }

  private async uploadToYoutube(job: any) {
    console.log(`Uploading recording for job ${job.id} to YouTube...`);
    if (!YOUTUBE_UPLOAD_ENABLED) {
      this.logJob('warn', job, 'YouTube upload disabled by env flag');
      return;
    }

    // Idempotency guard
    if (job.drive_link) {
      await this.updateYoutubeTitleIfNeeded(job);
      this.logger.log(`Job ${job.id} already uploaded, skipping`);
      return;
    }

    const rec = await db.execute(sql`
  SELECT *
  FROM ${sql.raw(this.getTableName(job))}
  WHERE id = ${job.id}
`);
    job = {
      ...job,
      ...rec.rows[0],
    };

    // Strict Guard: Until recordings are merged into 1 video, upload to YouTube is blocked
    const currentStatus = String(job.status || '').toUpperCase();
    if (currentStatus !== 'MERGED' && currentStatus !== 'PROCESSING_UPLOAD') {
      throw new Error(
        `Cannot upload job ${job.id} to YouTube until recordings are merged into 1 video (current status: ${job.status})`,
      );
    }

    if (job.is_final_merged !== true) {
      throw new Error(
        `Cannot upload job ${job.id} to YouTube until all recordings are merged into a single video file`,
      );
    }

    // Mandatory Pre-Upload Eligibility Check (Condition 1: End time + 5min, Condition 2: Session active or Zoom cloud recording processing)
    const eligibility = await this.checkPreUploadEligibility(job);
    if (!eligibility.eligible) {
      this.logJob(
        'warn',
        job,
        `Deferring YouTube upload: ${eligibility.reason}`,
      );

      const deferTime = new Date(Date.now() + 3 * 60 * 1000);
      const tableName = this.getTableName(job);

      await db.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET
          status = 'METADATA_READY',
          next_retry_at = ${deferTime}
        WHERE id = ${job.id}
      `);
      return;
    }

    // Final Instance Sync: Re-check Zoom API to capture all past meeting instances
    try {
      const allRecs = await this.zoomService.getAllMeetingRecordings(
        job.zoom_meeting_id,
      );
      const latestManifest = this.buildSegmentManifest(
        allRecs?.recording_files || [],
        job.zoom_meeting_uuid,
      );
      const currentManifest = this.parseJsonArray<RecordingSegment>(
        job.zoom_recording_manifest,
      );

      const segmentMap = new Map<string, RecordingSegment>();
      for (const seg of currentManifest) {
        if (seg?.id) segmentMap.set(seg.id, seg);
      }
      for (const seg of latestManifest) {
        if (!seg?.id) continue;
        // Same reasoning as the mid-pipeline refetch above: preserve a
        // previously captured webhook download_token across this REST sync.
        const previous = segmentMap.get(seg.id);
        segmentMap.set(seg.id, {
          ...seg,
          download_token: seg.download_token || previous?.download_token,
        });
      }
      const combinedManifest = Array.from(segmentMap.values()).sort(
        (a, b) =>
          new Date(a.recording_start || 0).getTime() -
          new Date(b.recording_start || 0).getTime(),
      );

      if (combinedManifest.length > currentManifest.length) {
        this.logJob(
          'log',
          job,
          'Discovered new recording segments during pre-upload check. Re-opening job to download and merge all segments into 1 video.',
          {
            oldCount: currentManifest.length,
            newCount: combinedManifest.length,
          },
        );

        const tableName = this.getTableName(job);
        await db.execute(sql`
          UPDATE ${sql.raw(tableName)}
          SET
            zoom_recording_manifest = ${JSON.stringify(combinedManifest)},
            segments_count = ${combinedManifest.length},
            status = 'METADATA_READY',
            merged_file_path = NULL,
            is_final_merged = FALSE
          WHERE id = ${job.id}
        `);
        return;
      }
    } catch (syncErr: any) {
      this.logger.warn(
        `Final instance sync warning for job ${job.id}: ${syncErr.message}`,
      );
    }

    const mergedPath = rec.rows?.[0]?.merged_file_path as string | null;

    const fallbackMerged = path.join(
      process.cwd(),
      'temp-recordings',
      this.getMergedFileName(job),
    );

    let filePath = mergedPath;

    if (!filePath || !fs.existsSync(filePath)) {
      filePath = fallbackMerged;
    }

    if (!fs.existsSync(filePath)) {
      // temp-recordings/ is local, non-persistent disk — if the worker
      // restarted (or this job got picked up by a different instance)
      // between the merge step and this upload step, the merged file is
      // gone for good and this used to permanently fail the job right here.
      // mergeRecording() already knows how to recover: it re-checks the
      // local segment files and re-runs ffmpeg if the merged output is
      // missing, or surfaces a clear, retryable error if the segments
      // themselves are also gone. Reset to the pre-merge status so the next
      // pick-up goes through mergeRecording() again instead of failing here
      // every time. See MDA-21.
      //
      // This returns instead of throwing, like the other "send back to an
      // earlier stage" paths above. Throwing would hand the job to
      // markFailed, which conflicts with the reset: for mentor jobs its
      // "status = the job's old status" guard no longer matches (so no
      // retry is counted and the job is re-picked immediately), and for
      // session jobs it overwrites DOWNLOADED with FAILED (so the job
      // re-downloads instead of re-merging). The reset itself counts the
      // retry and sets the backoff, so a file that keeps going missing still
      // ends in PERMANENT_FAILED instead of looping.
      const nextRetryCount = (job.retry_count ?? 0) + 1;
      const resetError = `Merged file not found (${filePath}); reset to re-merge.`;

      if (nextRetryCount >= MAX_RETRIES) {
        await db.execute(sql`
          UPDATE ${sql.raw(this.getTableName(job))}
          SET
            status = 'PERMANENT_FAILED',
            retry_count = ${nextRetryCount},
            last_error = ${resetError}
          WHERE id = ${job.id}
        `);
        this.logJob(
          'error',
          job,
          'Merged file missing and retry budget exhausted',
          { filePath, retryCount: nextRetryCount },
        );
        return;
      }

      await db.execute(sql`
        UPDATE ${sql.raw(this.getTableName(job))}
        SET
          status = 'DOWNLOADED',
          merged_file_path = NULL,
          is_final_merged = FALSE,
          retry_count = ${nextRetryCount},
          next_retry_at = ${this.computeNextRetry(job.retry_count ?? 0)},
          last_error = ${resetError}
        WHERE id = ${job.id}
      `);
      this.logJob('warn', job, 'Merged file missing; reset to re-merge', {
        filePath,
        retryCount: nextRetryCount,
      });
      return;
    }

    const fileSize = fs.statSync(filePath).size;

    // Validate file size (YouTube minimum is 0 bytes, but let's check for reasonable size)
    if (fileSize < 1024) {
      // Less than 1KB is suspicious
      throw new Error(`File too small (${fileSize} bytes), likely corrupted`);
    }

    // Validate file extension
    if (!filePath.toLowerCase().endsWith('.mp4')) {
      throw new Error('File is not MP4 format');
    }

    // Validate file integrity with ffprobe if available
    try {
      await this.validateVideoFile(filePath);
    } catch (validationError: any) {
      this.logJob('error', job, 'Video file validation failed', {
        error: validationError.message,
        filePath,
        fileSize,
      });
      throw new Error(
        `Video file validation failed: ${validationError.message}. This file likely cannot be processed by YouTube.`,
      );
    }

    this.logJob('log', job, 'Starting YouTube upload', {
      fileSize: fileSize,
      filePath: filePath,
    });

    try {
      const videoTitle = await this.getYoutubeUploadTitle(job);

      this.logJob('log', job, 'Resolved YouTube upload title', {
        videoTitle,
      });

      const res = await this.youtube.videos.insert(
        {
          part: ['snippet', 'status'],
          requestBody: {
            snippet: {
              title: videoTitle,
              description: 'Automated session recording upload',
            },
            status: { privacyStatus: 'unlisted' },
          },
          media: { body: fs.createReadStream(filePath) },
        },
        {
          onUploadProgress: (evt: any) => {
            const progress = Math.round((evt.bytesRead / fileSize) * 100);
            this.logger.log(`YouTube upload ${progress}% for job ${job.id}`);
          },
        },
      );

      const videoId = res.data.id;
      const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

      this.logJob('log', job, 'YouTube upload completed successfully', {
        videoId: videoId,
        videoUrl: videoUrl,
      });

      // Best-effort cleanup of a superseded video — this job was reopened
      // because a later recording instance arrived after a prior upload.
      // Never let a cleanup failure block recording the new upload as done.
      const previousDriveFileId = job.previous_drive_file_id as
        | string
        | null
        | undefined;
      if (previousDriveFileId) {
        try {
          await this.youtube.videos.delete({ id: previousDriveFileId });
          this.logJob('log', job, 'Deleted superseded YouTube video', {
            previousDriveFileId,
          });
        } catch (delErr: any) {
          this.logJob(
            'warn',
            job,
            'Failed to delete superseded YouTube video',
            {
              previousDriveFileId,
              error: delErr?.message ?? String(delErr),
            },
          );
        }
      }

      if (job.table === 'mentor') {
        await db.execute(sql`
          UPDATE zuvy_mentor_session_recordings
          SET
            status = 'COMPLETED',
            drive_file_id = ${videoId},
            drive_link = ${videoUrl},
            previous_drive_file_id = NULL
          WHERE id = ${job.id}
        `);
      } else {
        await db.execute(sql`
          UPDATE zuvy_session_recordings
          SET
            status = 'COMPLETED',
            drive_file_id = ${videoId},
            drive_link = ${videoUrl},
            previous_drive_file_id = NULL
          WHERE id = ${job.id}
        `);

        await db.execute(sql`
          UPDATE zuvy_sessions
          SET
            youtube_video_id = ${videoId},
            s3link = ${videoUrl},
            final_uploaded = TRUE
          WHERE id = ${job.session_id}
        `);
      }
      try {
        fs.unlinkSync(filePath);
      } catch (err: any) {
        this.logger.warn(
          `Unable to delete merged file ${filePath}: ${err?.message ?? String(err)}`,
        );
      } // cleanup
    } catch (error: any) {
      this.logJob('error', job, '[YOUTUBE_UPLOAD_FAILED]', {
        message: error.message,
        code: error.code,
        status: error.response?.status,
        statusText: error.response?.statusText,
        response: error.response?.data,
        errors: error.response?.data?.error?.errors,
        stack: error.stack,
      });

      // Check for specific YouTube errors
      if (error.code === 403) {
        throw new Error('YouTube quota exceeded or access denied');
      } else if (error.code === 400) {
        throw new Error(
          'Invalid request to YouTube API - possibly corrupted file',
        );
      } else if (error.message?.includes('Processing abandoned')) {
        throw new Error(
          'YouTube processing abandoned - file may be corrupted or violate policies',
        );
      }

      // Re-throw the error to be handled by the failure logic
      throw error;
    }
  }

  // =====================================================
  // FAILURE HANDLING (RETRY SAFE)
  // =====================================================
  private async markFailed(job: RecordingJob, error: Error) {
    const nextRetryCount = job.retry_count + 1;
    const isTerminal = nextRetryCount >= MAX_RETRIES;
    const nextRetry = this.computeNextRetry(job.retry_count);

    this.logJob('error', job, 'Recording job failed', {
      error: error.message,
      terminal: isTerminal,
      retryCount: nextRetryCount,
    });

    if (job.table === 'mentor') {
      await db.execute(
        isTerminal
          ? sql`
              UPDATE zuvy_mentor_session_recordings
              SET
                status = 'PERMANENT_FAILED',
                retry_count = ${nextRetryCount},
                last_error = ${error.message}
              WHERE id = ${job.id}
              AND status = ${job.status}
            `
          : sql`
              UPDATE zuvy_mentor_session_recordings
              SET
                status = 'FAILED',
                retry_count = ${nextRetryCount},
                next_retry_at = ${nextRetry},
                last_error = ${error.message}
              WHERE id = ${job.id}
              AND status = ${job.status}
            `,
      );
    } else {
      await db.execute(
        isTerminal
          ? sql`
              UPDATE zuvy_session_recordings
              SET
                status = 'PERMANENT_FAILED',
                retry_count = ${nextRetryCount},
                last_error = ${error.message}
              WHERE id = ${job.id}
            `
          : sql`
              UPDATE zuvy_session_recordings
              SET
                status = 'FAILED',
                retry_count = ${nextRetryCount},
                next_retry_at = ${nextRetry},
                last_error = ${error.message}
              WHERE id = ${job.id}
            `,
      );
    }
  }
}
