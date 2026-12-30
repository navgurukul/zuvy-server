import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { ZoomService } from '../zoom/zoom.service';
import { OnModuleInit } from '@nestjs/common';
import { RecordingWorkerTriggerService } from './recording-worker-trigger.service';
import { YoutubeHealthCheckTriggerService } from './youtube-health-check-trigger.service';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import axios from 'axios';
import { google } from 'googleapis';
import { Subject } from 'rxjs';
import { resolveDownloadAuth } from './recording-download-auth';
import { RecordingS3Service } from './recording-s3.service';

const RECORDING_WORKER_ENABLED =
  process.env.RECORDING_WORKER_ENABLED === 'true';

const YOUTUBE_UPLOAD_ENABLED = process.env.YOUTUBE_UPLOAD_ENABLED === 'true';

// S3 durable-storage leg. Off by default — while disabled, jobs skip
// straight from MERGED to the YouTube upload leg exactly as before.
const S3_DUAL_UPLOAD_ENABLED = process.env.S3_DUAL_UPLOAD_ENABLED === 'true';

// Deletes Zoom's cloud copy (moves to Zoom's trash) once the S3 copy is
// checksum-verified. Off by default — a destructive call against an
// external system, opt in deliberately per environment.
const ZOOM_DELETE_AFTER_S3_ENABLED =
  process.env.ZOOM_DELETE_AFTER_S3_ENABLED === 'true';

// Nightly job that checks for YouTube videos that were uploaded fine but
// later broke (takedown, strike, channel issue) and restores/re-uploads
// them from the Glacier S3 copy. Off by default. Never touches the primary
// upload pipeline — only rows already status = 'COMPLETED'.
const RECORDING_HEALTH_CHECK_ENABLED =
  process.env.RECORDING_HEALTH_CHECK_ENABLED === 'true';

function isHealthCheckEnabled(): boolean {
  return process.env.RECORDING_HEALTH_CHECK_ENABLED === 'true';
}

const GLACIER_RESTORE_DAYS = Number(process.env.GLACIER_RESTORE_DAYS) || 7;

const MAX_RETRIES = 5;

// download/merge/upload steps read and write local temp-recordings/ files —
// they only work on the machine that produced them. pickJob() pins a job to
// the worker instance (dev machine or deployed container) that first claims
// it via worker_instance_id, so a second instance polling the same shared
// DB can't steal a job mid-pipeline and fail with "file not found" (confirmed
// live: the same job's merged_file_path pointed at three different
// filesystems across its own retry history). Stale after this many minutes
// with no activity, so a closed laptop / crashed instance doesn't strand a
// job forever — any instance may then reclaim it.
const WORKER_AFFINITY_STALE_MINUTES = 20;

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

  // Identifies this process for worker_instance_id affinity (see
  // WORKER_AFFINITY_STALE_MINUTES) — stable for the process's lifetime,
  // distinct across restarts and across different machines.
  private readonly instanceId = `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

  onModuleInit() {
    // Flags below are read into module-level consts once, at process start —
    // NOT re-read per job. Editing .env has no effect on an already-running
    // process; this line exists so that fact is visible in startup logs
    // instead of silently causing a job to skip a step with no error (see
    // the durability-strategy doc's investigation of session 2215 / job
    // 2094, where exactly this caused the S3 leg to be silently skipped).
    this.logger.log(
      `Recording worker config: instanceId=${this.instanceId} RECORDING_WORKER_ENABLED=${RECORDING_WORKER_ENABLED} YOUTUBE_UPLOAD_ENABLED=${YOUTUBE_UPLOAD_ENABLED} S3_DUAL_UPLOAD_ENABLED=${S3_DUAL_UPLOAD_ENABLED} ZOOM_DELETE_AFTER_S3_ENABLED=${ZOOM_DELETE_AFTER_S3_ENABLED} RECORDING_HEALTH_CHECK_ENABLED=${RECORDING_HEALTH_CHECK_ENABLED}`,
    );
    this.trigger.onTrigger().subscribe(async () => {
      try {
        this.logger.log('⚡ Immediate worker execution triggered by webhook');
        await this.runWorkerOnce(); // reuse existing logic
      } catch (err) {
        this.logger.error('Triggered worker execution failed', err);
      }
    });

    // Gmail-monitor detected a candidate YouTube violation email — run the
    // exact same deterministic, YouTube-API-truth-based check the 2 AM cron
    // runs, right now instead of waiting up to 24h. The email itself never
    // decides anything (it's a heuristic, header-only match — see
    // gmail-monitor.service.ts); it only decides WHEN to check. The nightly
    // cron below keeps running unchanged as the backup net for a missed or
    // unsent notification.
    this.youtubeHealthCheckTrigger.onTrigger().subscribe(async (reason) => {
      if (!isHealthCheckEnabled()) {
        this.logger.log(
          `[YOUTUBE_HEALTH] Gmail-triggered health check skipped (RECORDING_HEALTH_CHECK_ENABLED is false): ${reason}`,
        );
        return;
      }
      try {
        await this.runYoutubeHealthCheckRotation();
      } catch (err: any) {
        this.logger.error(
          `[YOUTUBE_HEALTH] Gmail-triggered health check failed: ${err?.message ?? err}`,
        );
      }

      // Also check for any already-IN_PROGRESS restore that's finished since
      // the last nightly run — cheap even when nothing's ready yet
      // (getRestoreStatus() is a lightweight check, not a download) and
      // mirrors the rotation call above: same trigger, same "wake up early
      // instead of waiting for 2 AM" rationale, just the other half of the
      // same recovery flow.
      try {
        await this.pollAndCompleteRestores();
      } catch (err: any) {
        this.logger.error(
          `[YOUTUBE_HEALTH] Gmail-triggered restore-completion check failed: ${err?.message ?? err}`,
        );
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

      setInterval(
        async () => {
          try {
            await this.auditS3Coverage();
          } catch (err) {
            this.logger.error('S3 coverage audit failed', err);
          }
        },
        60 * 60 * 1000,
      );

      // Periodically poll for in-progress Glacier restores (every 1 minute)
      // so recovered videos are re-uploaded as soon as Glacier makes them available,
      // rather than waiting up to 24 hours for the 2 AM nightly cron.
      setInterval(async () => {
        if (!isHealthCheckEnabled()) return;
        try {
          await this.pollAndCompleteRestores();
        } catch (err: any) {
          this.logger.error(
            `[YOUTUBE_HEALTH] Periodic restore polling failed: ${err?.message ?? err}`,
          );
        }
      }, 60 * 1000);
    }
  }

  constructor(
    private readonly zoomService: ZoomService,
    private readonly trigger: RecordingWorkerTriggerService,
    private readonly youtubeHealthCheckTrigger: YoutubeHealthCheckTriggerService,
    private readonly recordingS3: RecordingS3Service,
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

  // Shared by uploadToS3 and uploadToYoutube — both need the local merged
  // file, preferring the DB-recorded path and falling back to the
  // deterministic temp-recordings path if that's missing/stale.
  private resolveMergedFilePath(job: any, freshRow: any): string {
    const mergedPath = freshRow?.merged_file_path as string | null;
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
      throw new Error(`Merged file not found: ${filePath}`);
    }

    return filePath;
  }

  // Mirrors the LMS's Bootcamp -> Module -> Chapter hierarchy so a chapter
  // ID maps straight to its recording(s) for restoration. Mentor-session
  // recordings have no bootcamp/module/chapter link (zuvyMentorSlotBooking
  // only ties to organizationId), so they get their own namespace instead.
  // The filename reuses getYoutubeUploadTitle() — the exact same title the
  // YouTube upload uses — so the S3/Glacier console shows a human-readable
  // name instead of a bare job ID. The ID is kept as a bracketed suffix: a
  // session title is free text (creators routinely include "/" via dates,
  // e.g. "20/09/2026", plus quotes/colons/etc.) and isn't guaranteed unique,
  // so it's cosmetic only — the ID remains the actual uniqueness guarantee
  // this key structure depends on.
  private async buildRecordingS3Key(job: any): Promise<string> {
    const title = await this.getYoutubeUploadTitle(job);
    const fileName = `${this.sanitizeForS3FileName(title)} [${job.id}].mp4`;

    if (job.table === 'session') {
      const sessionRow = await db.execute(sql`
        SELECT bootcamp_id, module_id, chapter_id FROM zuvy_sessions WHERE id = ${job.session_id}
      `);
      const { bootcamp_id, module_id, chapter_id } = sessionRow.rows[0] as any;
      return `bootcamps/${bootcamp_id}/modules/${module_id}/chapters/${chapter_id}/recordings/${fileName}`;
    }

    const bookingRow = await db.execute(sql`
      SELECT organization_id FROM zuvy_mentor_slot_booking WHERE id = ${job.mentor_booking_id}
    `);
    const { organization_id } = bookingRow.rows[0] as any;
    return `mentor-sessions/${organization_id}/${job.mentor_booking_id}/recordings/${fileName}`;
  }

  // S3 keys technically accept almost any UTF-8 character, but a title is
  // free text — replace filesystem-unsafe characters (notably "/", which
  // would otherwise silently create unintended nested prefixes) with "-",
  // collapse whitespace, and cap the length well under S3's 1024-byte key
  // limit so the full path (bucket + prefixes + filename) can never approach it.
  private sanitizeForS3FileName(title: string): string {
    const cleaned = title
      .replace(/[/\\:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned.slice(0, 150).trim() || 'recording';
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
            s3_bucket = NULL,
            s3_key = NULL,
            s3_checksum_sha256 = NULL,
            s3_uploaded_at = NULL,
            s3_verified = FALSE,
            s3_multipart_upload_id = NULL,
            s3_uploaded_parts = '[]'::jsonb,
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
            s3_bucket = NULL,
            s3_key = NULL,
            s3_checksum_sha256 = NULL,
            s3_uploaded_at = NULL,
            s3_verified = FALSE,
            s3_multipart_upload_id = NULL,
            s3_uploaded_parts = '[]'::jsonb,
            updated_at = NOW()
          WHERE id = ${row.id}
        `);
        return;
      }

      // Still mid-pipeline / not yet processed — just fold the new segments in.
      // mergeRecording() re-reads the row fresh before merging, so an in-flight
      // job naturally picks up the fuller manifest on its current or next pass —
      // true only while status is still at or before MERGING. If status is
      // already S3_UPLOADED/PROCESSING_YOUTUBE_UPLOAD/YOUTUBE_PROCESSING, this
      // branch does NOT re-trigger a merge (status isn't reset), so the new
      // segment would silently never be included in either the S3 copy or the
      // YouTube upload. Clearing the S3 fields here is a safety net for that
      // case, not a full fix — deliberately not resetting `status` here since
      // that's a real design decision (whether/how to reopen a job already
      // past merge) worth making on purpose, not as a side effect of this bug
      // fix. Flagged in the durability-strategy doc; unresolved.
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
          s3_bucket = NULL,
          s3_key = NULL,
          s3_checksum_sha256 = NULL,
          s3_uploaded_at = NULL,
          s3_verified = FALSE,
          s3_multipart_upload_id = NULL,
          s3_uploaded_parts = '[]'::jsonb,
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
    // console.log('pickJob:-Picking a recording job');
    let result = await db.execute(sql`
    UPDATE zuvy_session_recordings
    SET
      status = CASE
        WHEN status IN ('DISCOVERED', 'FAILED') THEN 'PROCESSING_METADATA'
        WHEN status = 'METADATA_READY' THEN 'PROCESSING_DOWNLOAD'
        WHEN status = 'DOWNLOADING' THEN 'DOWNLOADED'
        WHEN status = 'DOWNLOADED' THEN 'MERGING'
        WHEN status = 'MERGED' THEN 'PROCESSING_S3_UPLOAD'
        WHEN status = 'S3_UPLOADED' THEN 'PROCESSING_YOUTUBE_UPLOAD'
        ELSE status
      END,
      worker_instance_id = ${this.instanceId},
      updated_at = NOW()
    WHERE id = (
      SELECT id
      FROM zuvy_session_recordings
      WHERE status IN ('DISCOVERED', 'FAILED', 'METADATA_READY', 'DOWNLOADING', 'DOWNLOADED', 'MERGED', 'S3_UPLOADED', 'YOUTUBE_PROCESSING')
        AND status NOT LIKE 'PROCESSING_%'
        AND status != 'PERMANENT_FAILED'
        AND (drive_link IS NULL OR status = 'YOUTUBE_PROCESSING')
        AND retry_count < ${MAX_RETRIES}
        AND (next_retry_at IS NULL OR next_retry_at <= NOW())
        AND (
          worker_instance_id IS NULL
          OR worker_instance_id = ${this.instanceId}
          OR updated_at < NOW() - (${WORKER_AFFINITY_STALE_MINUTES} || ' minutes')::interval
        )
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
        WHEN status = 'MERGED' THEN 'PROCESSING_S3_UPLOAD'
        WHEN status = 'S3_UPLOADED' THEN 'PROCESSING_YOUTUBE_UPLOAD'
        ELSE status
      END,
      worker_instance_id = ${this.instanceId},
      updated_at = NOW()
    WHERE id = (
      SELECT r.id
      FROM zuvy_mentor_session_recordings r
      JOIN zuvy_mentor_slot_booking b ON b.id = r.mentor_booking_id
      JOIN zuvy_mentor_slot_availability a ON a.id = b.slot_availability_id
      WHERE r.status IN ('DISCOVERED', 'FAILED', 'METADATA_READY', 'DOWNLOADING', 'DOWNLOADED', 'MERGED', 'S3_UPLOADED', 'YOUTUBE_PROCESSING')
        AND r.status NOT LIKE 'PROCESSING_%'
        AND r.status != 'PERMANENT_FAILED'
        AND (r.drive_link IS NULL OR r.status = 'YOUTUBE_PROCESSING')
        AND r.retry_count < ${MAX_RETRIES}
        AND (r.next_retry_at IS NULL OR r.next_retry_at <= NOW())
        AND a.slot_end_date_time <= NOW()
        AND b.status != 'cancelled'
        AND (
          r.worker_instance_id IS NULL
          OR r.worker_instance_id = ${this.instanceId}
          OR r.updated_at < NOW() - (${WORKER_AFFINITY_STALE_MINUTES} || ' minutes')::interval
        )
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

      console.log(`Status: ${status}`);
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
        // pickJob always converts MERGED away before dispatch; kept as a
        // defensive fallback so a stale/manually-set row still progresses.
        case 'PROCESSING_S3_UPLOAD':
          await this.uploadToS3(job);
          break;

        case 'S3_UPLOADED':
        case 'PROCESSING_YOUTUBE_UPLOAD':
          await this.uploadToYoutube(job);
          break;

        case 'PROCESSING_UPLOAD':
          // Legacy: a job already mid-flight in this state at deploy time
          // skips straight to YouTube, bypassing the new S3 leg for that one
          // job. One-time, acceptable edge case for in-flight jobs only.
          this.logger.warn(
            `Job ${job.id} is in legacy PROCESSING_UPLOAD state, skipping S3 leg`,
          );
          await this.uploadToYoutube(job);
          break;

        case 'YOUTUBE_PROCESSING':
          await this.verifyYoutubeProcessing(job);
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
      // Most likely this job's download step ran on a different worker
      // instance (another dev machine, or the deployed container) than the
      // one now picking up the merge step — its local disk simply doesn't
      // have this segment. pickJob()'s instance-affinity pinning stops this
      // going forward, but for a job that already changed hands, hard-
      // failing wastes a retry for no reason: fall back to redoing the
      // download here instead. PROCESSING_DOWNLOAD is idempotent (only
      // fetches segments not already present on disk), so this self-heals
      // in one extra pass rather than burning through MAX_RETRIES.
      this.logJob(
        'warn',
        job,
        'Recording segment missing for merge; forcing a fresh download pass on this instance',
        { missingPath },
      );

      await db.execute(sql`
        UPDATE ${table}
        SET status = 'METADATA_READY'
        WHERE id = ${job.id}
      `);
      return;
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
    }

    return { eligible: true };
  }

  // =====================================================
  // S3 DURABLE STORAGE (runs before the YouTube upload)
  // =====================================================
  private async uploadToS3(job: any) {
    if (!S3_DUAL_UPLOAD_ENABLED) {
      // Feature not turned on for this environment — behave exactly as
      // before and go straight to the YouTube leg. Must land on a status
      // pickJob() can still select ('S3_UPLOADED', not
      // 'PROCESSING_YOUTUBE_UPLOAD' directly) — pickJob()'s WHERE only
      // matches its allowlisted non-PROCESSING_* statuses and atomically
      // advances them, so a row written straight into a PROCESSING_*
      // status here would never be picked up again and would stall forever.
      await db.execute(sql`
        UPDATE ${sql.raw(this.getTableName(job))}
        SET status = 'S3_UPLOADED', updated_at = NOW()
        WHERE id = ${job.id}
      `);
      return;
    }

    const rec = await db.execute(sql`
      SELECT *
      FROM ${sql.raw(this.getTableName(job))}
      WHERE id = ${job.id}
    `);
    const freshRow = rec.rows?.[0] as any;
    job = { ...job, ...freshRow };

    // Idempotency guard
    if (job.s3_verified === true) {
      this.logJob(
        'log',
        job,
        'S3 upload already verified, advancing to YouTube leg',
      );
      await db.execute(sql`
        UPDATE ${sql.raw(this.getTableName(job))}
        SET status = 'S3_UPLOADED', updated_at = NOW()
        WHERE id = ${job.id}
      `);
      return;
    }

    const currentStatus = String(job.status || '').toUpperCase();
    if (
      currentStatus !== 'MERGED' &&
      currentStatus !== 'PROCESSING_S3_UPLOAD'
    ) {
      throw new Error(
        `Cannot upload job ${job.id} to S3 until recordings are merged into 1 video (current status: ${job.status})`,
      );
    }
    if (job.is_final_merged !== true) {
      throw new Error(
        `Cannot upload job ${job.id} to S3 until all recordings are merged into a single video file`,
      );
    }

    // Same eligibility gate uploadToYoutube() already applies (session end
    // time + 5min buffer, not currently live, not still processing on Zoom's
    // side) — applied here too so the S3 leg can't start while a segment
    // might still be coming (a host reconnect mid-class would otherwise let
    // an incomplete first segment finish uploading to S3, get marked
    // s3_verified, and race against ingestRecordingCompleted()'s reopen
    // logic for the eventual second segment). Deferring here, before any
    // upload starts, is the actual fix for that race — the reopen-logic
    // field clearing added alongside this is only a safety net for the
    // window where a fix like this doesn't already exist.
    const s3Eligibility = await this.checkPreUploadEligibility(job);
    if (!s3Eligibility.eligible) {
      this.logJob('warn', job, `Deferring S3 upload: ${s3Eligibility.reason}`);

      const deferTime = new Date(Date.now() + 3 * 60 * 1000);
      await db.execute(sql`
        UPDATE ${sql.raw(this.getTableName(job))}
        SET
          status = 'MERGED',
          next_retry_at = ${deferTime}
        WHERE id = ${job.id}
      `);
      return;
    }

    const filePath = this.resolveMergedFilePath(job, freshRow);
    const fileSize = fs.statSync(filePath).size;
    const tableName = this.getTableName(job);

    const key = job.s3_key || (await this.buildRecordingS3Key(job));

    this.logJob('log', job, 'Starting S3 upload', { key, fileSize });

    if (this.recordingS3.isMultipartRequired(fileSize)) {
      const { etag, uploadId } = await this.recordingS3.uploadMultipart(
        key,
        filePath,
        fileSize,
        job.s3_multipart_upload_id,
        async (currentUploadId, parts) => {
          // Persist progress after every part so a crash/restart resumes
          // from the last completed part instead of starting over.
          await db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET
              s3_key = ${key},
              s3_multipart_upload_id = ${currentUploadId},
              s3_uploaded_parts = ${JSON.stringify(parts)}
            WHERE id = ${job.id}
          `);
        },
      );

      await db.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET
          status = 'S3_UPLOADED',
          s3_bucket = ${this.recordingS3.getBucket()},
          s3_key = ${key},
          s3_uploaded_at = NOW(),
          s3_verified = TRUE,
          s3_multipart_upload_id = NULL,
          s3_uploaded_parts = '[]'::jsonb
        WHERE id = ${job.id}
      `);
      this.logJob('log', job, 'S3 multipart upload verified', { key, etag });
    } else {
      const checksum = await this.recordingS3.computeSha256(filePath);
      const { etag, checksumSha256 } = await this.recordingS3.uploadSinglePart(
        key,
        filePath,
        checksum.base64,
      );

      await db.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET
          status = 'S3_UPLOADED',
          s3_bucket = ${this.recordingS3.getBucket()},
          s3_key = ${key},
          s3_checksum_sha256 = ${checksumSha256},
          s3_uploaded_at = NOW(),
          s3_verified = TRUE
        WHERE id = ${job.id}
      `);
      this.logJob('log', job, 'S3 upload verified', {
        key,
        etag,
        checksum: checksumSha256,
      });
    }

    if (job.table === 'session') {
      await db.execute(sql`
        UPDATE zuvy_sessions
        SET
          recording_s3_bucket = ${this.recordingS3.getBucket()},
          recording_s3_key = ${key}
        WHERE id = ${job.session_id}
      `);
    }

    if (ZOOM_DELETE_AFTER_S3_ENABLED) {
      // Best-effort — never let Zoom-side cleanup block the pipeline.
      try {
        await this.zoomService.deleteFromZoomCloud(
          job.zoom_meeting_uuid || job.zoom_meeting_id,
          job.zoom_recording_id,
        );
        await db.execute(sql`
          UPDATE ${sql.raw(tableName)}
          SET zoom_deleted_at = NOW()
          WHERE id = ${job.id}
        `);
        this.logJob(
          'log',
          job,
          'Deleted Zoom cloud recording after S3 verification',
        );
      } catch (zoomDelErr: any) {
        this.logJob('warn', job, 'Failed to delete Zoom cloud recording', {
          error: zoomDelErr?.message ?? String(zoomDelErr),
        });
      }
    }
  }

  private async uploadToYoutube(job: any) {
    console.log(`Uploading recording for job ${job.id} to YouTube...`);
    if (!YOUTUBE_UPLOAD_ENABLED) {
      this.logJob('warn', job, 'YouTube upload disabled by env flag');
      return;
    }

    // Idempotency guard
    if (job.drive_link) {
      // Best-effort, matching the superseded-video-delete pattern below —
      // videos.update needs the broader `youtube`/`youtube.force-ssl` OAuth
      // scope, not just `youtube.upload`. Confirmed live: with only upload
      // scope granted, this throws "Insufficient Permission" on every retry
      // of an already-uploaded job, which — uncaught — permanently failed
      // jobs 2110/2111/2117 despite each already having a working YouTube
      // video. A cosmetic title-sync failure must never fail a job whose
      // actual deliverable (the video) already exists.
      try {
        await this.updateYoutubeTitleIfNeeded(job);
      } catch (titleErr: any) {
        this.logJob('warn', job, 'Failed to sync YouTube video title', {
          error: titleErr?.message ?? String(titleErr),
        });
      }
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
    const youtubeEligibleStatuses = [
      'MERGED',
      'PROCESSING_UPLOAD', // legacy
      'S3_UPLOADED',
      'PROCESSING_YOUTUBE_UPLOAD',
    ];
    if (!youtubeEligibleStatuses.includes(currentStatus)) {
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

    let filePath: string;
    try {
      filePath = this.resolveMergedFilePath(job, rec.rows?.[0]);
    } catch {
      filePath =
        (rec.rows?.[0]?.merged_file_path as string) ||
        path.join(
          process.cwd(),
          'temp-recordings',
          this.getMergedFileName(job),
        );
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

    const { videoId, videoUrl } = await this.insertYoutubeVideo(
      job,
      filePath,
      fileSize,
    );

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
        this.logJob('warn', job, 'Failed to delete superseded YouTube video', {
          previousDriveFileId,
          error: delErr?.message ?? String(delErr),
        });
      }
    }

    // Status goes to YOUTUBE_PROCESSING, not COMPLETED, and the local file
    // is NOT deleted yet — videos.insert() returning an id only means the
    // upload was accepted, not that YouTube's async review/transcoding
    // succeeded. Deleting the last local copy here (as this used to do)
    // meant a later takedown or processing failure left nothing
    // recoverable anywhere. verifyYoutubeProcessing() confirms
    // `processingStatus === 'succeeded'` before marking COMPLETED and
    // deleting the file.
    if (job.table === 'mentor') {
      await db.execute(sql`
        UPDATE zuvy_mentor_session_recordings
        SET
          status = 'YOUTUBE_PROCESSING',
          drive_file_id = ${videoId},
          drive_link = ${videoUrl},
          previous_drive_file_id = NULL
        WHERE id = ${job.id}
      `);
    } else {
      await db.execute(sql`
        UPDATE zuvy_session_recordings
        SET
          status = 'YOUTUBE_PROCESSING',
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
  }

  // Shared by uploadToYoutube() and the Glacier-restore re-upload flow
  // (pollAndCompleteRestores()) — the actual videos.insert() call, title
  // resolution, and YouTube-specific error translation, with nothing about
  // *why* the upload is happening (fresh upload vs. restore re-upload).
  private async insertYoutubeVideo(
    job: any,
    filePath: string,
    fileSize: number,
  ): Promise<{ videoId: string; videoUrl: string }> {
    this.logJob('log', job, 'Starting YouTube upload', { fileSize, filePath });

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

      return { videoId, videoUrl };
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
  // VERIFY YOUTUBE ASYNC PROCESSING (not just the insert() response)
  // =====================================================
  private async verifyYoutubeProcessing(job: any) {
    const rec = await db.execute(sql`
      SELECT *
      FROM ${sql.raw(this.getTableName(job))}
      WHERE id = ${job.id}
    `);
    const freshRow = rec.rows?.[0] as any;
    job = { ...job, ...freshRow };

    if (!job.drive_file_id) {
      throw new Error(
        `Job ${job.id} is in YOUTUBE_PROCESSING with no drive_file_id recorded`,
      );
    }

    const res = await this.youtube.videos.list({
      part: ['status', 'processingDetails'],
      id: [job.drive_file_id],
    });

    const video = res.data?.items?.[0];
    if (!video) {
      throw new Error(
        `YouTube returned no video for id ${job.drive_file_id} (job ${job.id})`,
      );
    }

    const uploadStatus = video.status?.uploadStatus;
    const processingStatus = video.processingDetails?.processingStatus;

    // A genuine content rejection (copyright/policy/legal — see
    // status.rejectionReason) is fundamentally different from every other
    // failure category: the upload itself succeeded, YouTube looked at the
    // *content* and refused it. Retrying with the identical file (what the
    // generic markFailed()-driven retry loop below would do) is pointless —
    // it re-fetches metadata and re-downloads for nothing and produces the
    // same rejection again, burning all 5 retries before landing on
    // PERMANENT_FAILED with no distinguishing signal from any other failure.
    // Handled immediately and terminally instead: never thrown (so it never
    // touches retry_count), reason captured for a human to act on, and — since
    // the durable copy already exists — a Glacier restore kicked off right
    // away so that copy is actually retrievable the moment someone looks,
    // rather than someone discovering the rejection and only then remembering
    // to request a restore. This never auto-re-uploads to YouTube — a content
    // rejection needs a human decision (dispute it, edit the content, accept
    // the loss), matching the durability doc's own "Act + escalate to a
    // human, never fully automate" guidance for this exact category.
    if (uploadStatus === 'rejected') {
      const rejectionReason = video.status?.rejectionReason || 'unknown';
      const tableName = this.getTableName(job);

      this.logJob(
        'error',
        job,
        "YouTube rejected this video's content — flagged for human review, not auto-retried",
        { drive_file_id: job.drive_file_id, rejectionReason },
      );

      await db.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET
          status = 'PERMANENT_FAILED',
          youtube_rejection_reason = ${rejectionReason},
          last_error = ${`YouTube rejected this video (reason: ${rejectionReason}) — needs human review, not auto-retried`}
        WHERE id = ${job.id}
      `);

      if (job.s3_verified === true && job.s3_key) {
        try {
          await this.recordingS3.initiateRestore(
            job.s3_key,
            'Standard',
            GLACIER_RESTORE_DAYS,
          );
          await db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET restore_status = 'IN_PROGRESS', restore_tier = 'Standard', restore_requested_at = NOW()
            WHERE id = ${job.id}
          `);
        } catch (restoreErr: any) {
          this.logJob(
            'warn',
            job,
            'Failed to auto-initiate restore for a rejected video',
            {
              error: restoreErr?.message ?? String(restoreErr),
            },
          );
        }
      }
      return;
    }

    // Technical processing failures (bad codec, transcode error) are, unlike
    // a content rejection, at least plausibly worth another look — kept on
    // the existing retry path for now. Known limitation, not fixed here:
    // once a job reaches YOUTUBE_PROCESSING, markFailed()'s generic retry
    // resets status in a way uploadToYoutube()'s idempotency check (job.drive_link
    // already set) then short-circuits past — so a retry here currently never
    // actually re-checks verification, it just burns attempts until
    // PERMANENT_FAILED. Real fix would keep status at YOUTUBE_PROCESSING
    // across a retry instead of routing through the generic pipeline-restart
    // path; out of scope for this change.
    if (processingStatus === 'failed') {
      throw new Error(
        `YouTube failed processing video ${job.drive_file_id} for job ${job.id} — needs manual re-upload`,
      );
    }

    if (processingStatus === 'succeeded' && uploadStatus === 'processed') {
      // YouTube has already confirmed the upload — completion no longer
      // depends on this instance's local disk at all. The merged file
      // cleanup below is best-effort only: resolveMergedFilePath() can
      // legitimately fail to find it here (verification can run on a
      // different worker instance than the one that actually uploaded it —
      // that's fine, since nothing past this point needs the file), and
      // must never block marking the job COMPLETED.
      await db.execute(sql`
        UPDATE ${sql.raw(this.getTableName(job))}
        SET status = 'COMPLETED'
        WHERE id = ${job.id}
      `);

      try {
        const filePath = this.resolveMergedFilePath(job, freshRow);
        fs.unlinkSync(filePath);
      } catch (err: any) {
        this.logger.warn(
          `Unable to delete merged file for job ${job.id}: ${err?.message ?? String(err)}`,
        );
      }

      this.logJob('log', job, 'YouTube processing verified, job completed');
      return;
    }

    // Still processing — recheck later without touching retry_count/status,
    // so pickJob doesn't immediately re-pick this row and busy-loop within
    // the same worker tick.
    await db.execute(sql`
      UPDATE ${sql.raw(this.getTableName(job))}
      SET next_retry_at = NOW() + interval '30 seconds'
      WHERE id = ${job.id}
    `);
  }

  // =====================================================
  // PERIODIC AUDIT: confirm every COMPLETED job has a verified S3 copy
  // =====================================================
  private async auditS3Coverage() {
    // session_id and mentor_booking_id are mutually exclusive between these
    // two tables (each only has its own owner column) — selecting both
    // unconditionally on either table fails with "column ... does not
    // exist" (confirmed live, 2026-09-21). Select only the column that
    // actually exists on each table.
    for (const { tableName, ownerColumn } of [
      { tableName: 'zuvy_session_recordings', ownerColumn: 'session_id' },
      {
        tableName: 'zuvy_mentor_session_recordings',
        ownerColumn: 'mentor_booking_id',
      },
    ]) {
      const missing = await db.execute(sql`
        SELECT id, ${sql.raw(ownerColumn)} AS owner_id, s3_key
        FROM ${sql.raw(tableName)}
        WHERE status = 'COMPLETED' AND (s3_verified IS NOT TRUE)
        LIMIT 500
      `);

      if (missing.rows?.length) {
        this.logger.error(
          `[S3_AUDIT] ${missing.rows.length} completed row(s) in ${tableName} missing a verified S3 copy (showing up to 500): ${missing.rows
            .map((r: any) => r.id)
            .join(', ')}`,
        );
      }

      // Rejected videos never become COMPLETED and never lose their
      // (dead) drive_file_id, so they fall outside both
      // runYoutubeHealthCheckRotation() (requires COMPLETED) and
      // checkPermanentlyFailedUploads() (requires drive_file_id IS NULL) —
      // by design, since re-uploading identical content YouTube already
      // rejected would just get rejected again. Nothing else surfaces
      // these, so the hourly audit is where a human finds out at all.
      const rejected = await db.execute(sql`
        SELECT id, youtube_rejection_reason, s3_key, restore_status
        FROM ${sql.raw(tableName)}
        WHERE youtube_rejection_reason IS NOT NULL
        LIMIT 500
      `);

      if (rejected.rows?.length) {
        this.logger.error(
          `[S3_AUDIT] ${rejected.rows.length} row(s) in ${tableName} were rejected by YouTube and need human review (id: reason): ${rejected.rows
            .map((r: any) => `${r.id}: ${r.youtube_rejection_reason}`)
            .join(', ')}`,
        );
      }

      const withKey = await db.execute(sql`
        SELECT id, s3_key
        FROM ${sql.raw(tableName)}
        WHERE status = 'COMPLETED' AND s3_verified IS TRUE AND s3_key IS NOT NULL
        LIMIT 500
      `);

      for (const row of (withKey.rows || []) as any[]) {
        try {
          const head = await this.recordingS3.headObject(row.s3_key);
          if (!head.exists) {
            this.logger.error(
              `[S3_AUDIT] ${tableName} id=${row.id} has s3_verified=TRUE but object ${row.s3_key} is missing from S3`,
            );
          }
        } catch (err: any) {
          this.logger.error(
            `[S3_AUDIT] Failed to check S3 object for ${tableName} id=${row.id}: ${err?.message ?? err}`,
          );
        }
      }
    }
  }

  // =====================================================
  // NIGHTLY: YOUTUBE HEALTH CHECK + GLACIER RESTORE
  //
  // Covers two distinct situations with the same underlying mechanism
  // (YouTube has no working copy of a recording, S3 does — restore from
  // Glacier and re-upload as a new video):
  //   1. A row that reached COMPLETED, then YouTube later lost the video
  //      (takedown, strike, channel issue) — checkYoutubeChannelHealth() /
  //      runYoutubeHealthCheckRotation().
  //   2. A row whose FIRST YouTube upload attempt exhausted all retries
  //      (PERMANENT_FAILED) before ever getting a drive_file_id, even
  //      though the S3 leg (which always runs first) already succeeded —
  //      checkPermanentlyFailedUploads(). This never touches the primary
  //      Zoom -> S3 -> YouTube pipeline; it only picks up rows that
  //      pipeline has already given up on.
  // Both funnel into the same initiateRestoreForRow() / pollAndCompleteRestores()
  // pair. Each phase is independently try/caught so one phase's failure
  // never blocks the rest.
  // =====================================================
  @Cron('0 2 * * *', { timeZone: 'Asia/Kolkata' })
  async runNightlyRecordingHealthCheck() {
    if (!isHealthCheckEnabled()) {
      return;
    }

    try {
      await this.checkYoutubeChannelHealth();
    } catch (err: any) {
      this.logger.error(
        `[YOUTUBE_HEALTH] Channel health check phase failed: ${err?.message ?? err}`,
      );
    }

    try {
      await this.runYoutubeHealthCheckRotation();
    } catch (err: any) {
      this.logger.error(
        `[YOUTUBE_HEALTH] Health-check rotation phase failed: ${err?.message ?? err}`,
      );
    }

    try {
      await this.checkPermanentlyFailedUploads();
    } catch (err: any) {
      this.logger.error(
        `[YOUTUBE_HEALTH] Permanently-failed-upload recovery phase failed: ${err?.message ?? err}`,
      );
    }

    try {
      await this.pollAndCompleteRestores();
    } catch (err: any) {
      this.logger.error(
        `[YOUTUBE_HEALTH] Restore-polling phase failed: ${err?.message ?? err}`,
      );
    }
  }

  // A job whose first-ever YouTube upload attempt permanently failed (bad
  // network, quota, transient API error exhausting all 5 retries) never
  // gets a drive_file_id — so it can never be "lost" in the sense the two
  // phases above check for (there's nothing on YouTube to compare against).
  // But the S3 leg always runs before YouTube (see decisions.md §2.4), so a
  // PERMANENT_FAILED row commonly already has a verified S3 copy sitting
  // unused in Glacier. No YouTube API call needed to detect this — the
  // absence of drive_file_id is already conclusive.
  //
  // `drive_file_id IS NULL` also deliberately excludes a video YouTube
  // rejected for content reasons (see verifyYoutubeProcessing()) — those
  // keep their dead drive_file_id forever and are surfaced separately via
  // auditS3Coverage(), never auto-restored-and-reuploaded here. Don't
  // "simplify" this condition away — a rejected video re-uploaded unchanged
  // just gets rejected again, silently burning a Glacier restore for nothing.
  private async checkPermanentlyFailedUploads(): Promise<void> {
    for (const tableName of [
      'zuvy_session_recordings',
      'zuvy_mentor_session_recordings',
    ]) {
      const result = await db.execute(sql`
        SELECT *
        FROM ${sql.raw(tableName)}
        WHERE status = 'PERMANENT_FAILED'
          AND drive_file_id IS NULL
          AND s3_verified IS TRUE
          AND (restore_status IS NULL OR restore_status != 'IN_PROGRESS')
        LIMIT 1000
      `);

      for (const row of (result.rows || []) as any[]) {
        this.logger.warn(
          `[YOUTUBE_HEALTH] ${tableName} id=${row.id} permanently failed its first YouTube upload but has a verified S3 copy — recovering via restore path`,
        );
        await this.initiateRestoreForRow(tableName, row);
      }
    }
  }

  // Cheap, single-call check: does the upload channel itself still exist and
  // accept uploads? Only acts on an unambiguous signal (zero channels
  // returned, or a 401/403) — a generic/transient error is logged and
  // skipped, never treated as evidence of channel loss.
  private async checkYoutubeChannelHealth(): Promise<void> {
    let channelsFound: number | null = null;

    try {
      const res = await this.youtube.channels.list({
        part: ['id'],
        mine: true,
      });
      channelsFound = res.data?.items?.length ?? 0;
    } catch (err: any) {
      const status = err?.code || err?.response?.status;
      if (status === 401 || status === 403) {
        channelsFound = 0;
      } else {
        this.logger.warn(
          `[YOUTUBE_HEALTH] Channel health check failed with an ambiguous error, skipping this run: ${err?.message ?? err}`,
        );
        return;
      }
    }

    if (channelsFound > 0) {
      return;
    }

    this.logger.error(
      '[YOUTUBE_HEALTH] YouTube channel is unreachable (no channels returned / credentials revoked) — flagging every completed recording on it for restore',
    );

    for (const tableName of [
      'zuvy_session_recordings',
      'zuvy_mentor_session_recordings',
    ]) {
      const flagged = await db.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET youtube_lost_detected_at = COALESCE(youtube_lost_detected_at, NOW())
        WHERE status = 'COMPLETED' AND drive_file_id IS NOT NULL AND (restore_status IS NULL OR restore_status != 'IN_PROGRESS')
        RETURNING *
      `);

      for (const row of (flagged.rows || []) as any[]) {
        await this.initiateRestoreForRow(tableName, row);
      }
    }
  }

  // Rotating, bounded sample so every completed recording eventually gets
  // checked without spiking YouTube API quota in one run. Flags a video as
  // lost only on the two unambiguous signals from the durability strategy
  // doc (missing / rejected) — a Content ID claim, mute, or geo-block is not
  // a restore trigger, since re-uploading wouldn't fix any of those anyway.
  private async runYoutubeHealthCheckRotation(): Promise<void> {
    for (const tableName of [
      'zuvy_session_recordings',
      'zuvy_mentor_session_recordings',
    ]) {
      const result = await db.execute(sql`
        SELECT *
        FROM ${sql.raw(tableName)}
        WHERE status = 'COMPLETED' AND (restore_status IS NULL OR restore_status != 'IN_PROGRESS')
        ORDER BY youtube_last_checked_at ASC NULLS FIRST
        LIMIT 1000
      `);

      for (const row of (result.rows || []) as any[]) {
        if (!row.drive_file_id) continue;

        let lost = false;
        try {
          const res = await this.youtube.videos.list({
            part: ['status'],
            id: [row.drive_file_id],
          });
          const item = res.data?.items?.[0];
          lost = !item || item.status?.uploadStatus === 'rejected';
        } catch (err: any) {
          // Don't stamp youtube_last_checked_at on a transient failure —
          // leave it at the front of the rotation for tomorrow instead of
          // losing its place for a full cycle.
          this.logger.warn(
            `[YOUTUBE_HEALTH] Failed to check video ${row.drive_file_id} (${tableName} id=${row.id}): ${err?.message ?? err}`,
          );
          continue;
        }

        await db.execute(sql`
          UPDATE ${sql.raw(tableName)}
          SET youtube_last_checked_at = NOW()
          WHERE id = ${row.id}
        `);

        if (lost) {
          await this.initiateRestoreForRow(tableName, row);
        }
      }
    }
  }

  // Shared by the channel check and the rotation check.
  private async initiateRestoreForRow(
    tableName: string,
    row: any,
  ): Promise<void> {
    if (row.s3_verified !== true) {
      this.logger.error(
        `[YOUTUBE_HEALTH] ${tableName} id=${row.id} lost its YouTube video but has no verified S3 copy to restore from — needs manual attention`,
      );
      return;
    }

    const tier = await this.computeRestoreTier(tableName, row);

    try {
      await this.recordingS3.initiateRestore(
        row.s3_key,
        tier,
        GLACIER_RESTORE_DAYS,
      );
      await db.execute(sql`
        UPDATE ${sql.raw(tableName)}
        SET
          restore_status = 'IN_PROGRESS',
          restore_tier = ${tier},
          restore_requested_at = NOW(),
          youtube_lost_detected_at = COALESCE(youtube_lost_detected_at, NOW())
        WHERE id = ${row.id}
      `);
      this.logger.warn(
        `[YOUTUBE_HEALTH] ${tableName} id=${row.id} lost its YouTube video, initiated Glacier restore (tier=${tier})`,
      );
    } catch (err: any) {
      this.logger.error(
        `[YOUTUBE_HEALTH] Failed to initiate restore for ${tableName} id=${row.id}: ${err?.message ?? err}`,
      );
    }
  }

  // Simple, robust heuristic — keys off zuvy_sessions.start_time (unambiguous
  // timestamp semantics) rather than zuvyBootcamps.duration (unit isn't
  // specified in the schema). A bootcamp with a recent or future session is
  // treated as active and gets faster (pricier) retrieval; an archived
  // bootcamp gets the cheapest tier. Mentor recordings have no bootcamp
  // concept to key off, so they always get the cheap default.
  private async computeRestoreTier(
    tableName: string,
    row: any,
  ): Promise<'Expedited' | 'Standard' | 'Bulk'> {
    const envTier = process.env.GLACIER_RESTORE_TIER as any;
    if (
      envTier === 'Expedited' ||
      envTier === 'Standard' ||
      envTier === 'Bulk'
    ) {
      return envTier;
    }

    if (tableName !== 'zuvy_session_recordings' || !row.session_id) {
      return 'Bulk';
    }

    const sessionRow = await db.execute(sql`
      SELECT bootcamp_id FROM zuvy_sessions WHERE id = ${row.session_id}
    `);
    const bootcampId = (sessionRow.rows?.[0] as any)?.bootcamp_id;
    if (!bootcampId) return 'Bulk';

    const latest = await db.execute(sql`
      SELECT MAX(start_time::timestamptz) as latest FROM zuvy_sessions WHERE bootcamp_id = ${bootcampId}
    `);
    const latestStart = (latest.rows?.[0] as any)?.latest;
    if (!latestStart) return 'Bulk';

    const daysSince =
      (Date.now() - new Date(latestStart).getTime()) / (1000 * 60 * 60 * 24);
    if (daysSince <= 7) return 'Expedited';
    return daysSince <= 45 ? 'Standard' : 'Bulk';
  }

  // Checks whether a restored video should use S3 Direct Playback instead of re-uploading to YouTube
  // (e.g. policy violations, YouTube rejections, repeated deletions, or env override)
  private async shouldFallbackToS3Playback(
    tableName: string,
    row: any,
  ): Promise<boolean> {
    // 1. Explicit env flag
    if (process.env.RESTORE_FALLBACK_TO_S3 === 'true') {
      return true;
    }

    // 2. YouTube explicitly rejected content (copyright, community guidelines, etc.)
    if (row.youtube_rejection_reason) {
      return true;
    }

    // 3. Repeated deletion: video was already restored once (or previously had a working drive_file_id) and broke again
    if (
      row.previous_drive_file_id ||
      (row.restore_requested_at && row.restore_status === 'AVAILABLE')
    ) {
      return true;
    }

    // 4. Policy violation email received in the last 48 hours
    try {
      const recentViolation = await db.execute(sql`
        SELECT id, classification FROM zuvy_youtube_violation_emails
        WHERE classification IS NOT NULL
          AND classification NOT IN ('unclassified_youtube_sender')
          AND created_at >= NOW() - INTERVAL '48 hours'
        LIMIT 1
      `);
      if (recentViolation.rows && recentViolation.rows.length > 0) {
        this.logger.log(
          `[S3_DIRECT_FALLBACK] Found recent policy violation email (id=${(recentViolation.rows[0] as any).id}, classification=${(recentViolation.rows[0] as any).classification}) — routing restore to S3 Direct Playback`,
        );
        return true;
      }
    } catch (err: any) {
      this.logger.warn(
        `Failed to query violation emails for fallback determination: ${err?.message ?? err}`,
      );
    }

    return false;
  }

  // For rows with restore_status = 'IN_PROGRESS': check if the Glacier
  // restore has completed, and if so, either re-upload to YouTube (clean case)
  // or serve via S3 Direct Playback Fallback (policy violations/repeated loss).
  private async pollAndCompleteRestores(): Promise<void> {
    for (const tableName of [
      'zuvy_session_recordings',
      'zuvy_mentor_session_recordings',
    ]) {
      const result = await db.execute(sql`
        SELECT * FROM ${sql.raw(tableName)} WHERE restore_status = 'IN_PROGRESS'
      `);

      for (const row of (result.rows || []) as any[]) {
        const job = {
          ...row,
          table:
            tableName === 'zuvy_mentor_session_recordings'
              ? 'mentor'
              : 'session',
        };

        try {
          const status = await this.recordingS3.getRestoreStatus(row.s3_key);
          if (!status.available) {
            continue; // still restoring — checked again tomorrow night
          }

          // Check if we should use S3 Direct Playback Fallback instead of re-uploading to YouTube
          // (policy violations, repeated deletions, or env override)
          const useS3DirectPlayback = await this.shouldFallbackToS3Playback(
            tableName,
            row,
          );

          if (useS3DirectPlayback) {
            this.logger.warn(
              `[S3_DIRECT_FALLBACK] Restoring ${tableName} id=${row.id} via S3 Direct Playback Fallback (avoiding repeated YouTube deletion/policy violation)`,
            );

            // 1. Promote restored Glacier object to STANDARD storage class so it never expires back to Glacier
            await this.recordingS3.copyToStandard(row.s3_key);

            // 2. Generate direct S3 playback link (CloudFront if configured, or long-lived presigned URL)
            const s3PlaybackUrl = await this.recordingS3.getPlaybackUrl(
              row.s3_key,
            );

            // 3. Update database records
            await db.execute(sql`
              UPDATE ${sql.raw(tableName)}
              SET
                drive_file_id = 'S3_DIRECT',
                drive_link = ${s3PlaybackUrl},
                restore_status = 'AVAILABLE',
                status = 'COMPLETED',
                updated_at = NOW()
              WHERE id = ${row.id}
            `);

            if (tableName === 'zuvy_session_recordings') {
              await db.execute(sql`
                UPDATE zuvy_sessions
                SET
                  youtube_video_id = NULL,
                  s3link = ${s3PlaybackUrl},
                  final_uploaded = TRUE,
                  recording_s3_bucket = ${row.s3_bucket || this.recordingS3.getBucket()},
                  recording_s3_key = ${row.s3_key}
                WHERE id = ${row.session_id}
              `);
            }

            this.logJob(
              'log',
              job,
              'Recovered recording restored from Glacier to S3 Direct Playback Fallback',
              { s3PlaybackUrl },
            );
            continue;
          }

          const localPath = path.join(
            process.cwd(),
            'temp-recordings',
            `restored-${row.id}.mp4`,
          );
          await this.recordingS3.downloadObject(row.s3_key, localPath);
          await this.validateVideoFile(localPath);

          const fileSize = fs.statSync(localPath).size;
          const { videoId, videoUrl } = await this.insertYoutubeVideo(
            job,
            localPath,
            fileSize,
          );

          await db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET
              drive_file_id = ${videoId},
              drive_link = ${videoUrl},
              restore_status = 'AVAILABLE',
              status = 'COMPLETED'
            WHERE id = ${row.id}
          `);

          if (tableName === 'zuvy_session_recordings') {
            await db.execute(sql`
              UPDATE zuvy_sessions
              SET
                youtube_video_id = ${videoId},
                s3link = ${videoUrl},
                final_uploaded = TRUE,
                recording_s3_bucket = ${row.s3_bucket || this.recordingS3.getBucket()},
                recording_s3_key = ${row.s3_key}
              WHERE id = ${row.session_id}
            `);
          }

          try {
            fs.unlinkSync(localPath);
          } catch (err: any) {
            this.logger.warn(
              `Unable to delete restored file ${localPath}: ${err?.message ?? err}`,
            );
          }

          this.logJob(
            'log',
            job,
            'Recovered recording restored from Glacier and re-uploaded to YouTube',
            { videoId },
          );
        } catch (err: any) {
          this.logger.error(
            `[YOUTUBE_HEALTH] Restore/re-upload failed for ${tableName} id=${row.id}: ${err?.message ?? err}`,
          );
          await db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET restore_status = 'FAILED'
            WHERE id = ${row.id}
          `);
        }
      }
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

    if (isTerminal) {
      // Best-effort: don't leave an abandoned multipart upload silently
      // accruing S3 storage cost once this job gives up for good.
      try {
        const rec = await db.execute(sql`
          SELECT s3_key, s3_multipart_upload_id
          FROM ${sql.raw(this.getTableName(job))}
          WHERE id = ${job.id}
        `);
        const row = rec.rows?.[0] as any;
        if (row?.s3_multipart_upload_id) {
          await this.recordingS3.abortMultipartUpload(
            row.s3_key,
            row.s3_multipart_upload_id,
          );
        }
      } catch (abortErr: any) {
        this.logger.warn(
          `Failed to check/abort multipart upload for job ${job.id}: ${abortErr?.message ?? abortErr}`,
        );
      }
    }

    // pickJob() only re-selects a 'FAILED' row when drive_link IS NULL (its
    // WHERE clause is `drive_link IS NULL OR status = 'YOUTUBE_PROCESSING'`,
    // meant to stop it from re-touching a job that already finished
    // uploading). A job that fails *after* the YouTube upload already
    // succeeded (e.g. verifyYoutubeProcessing() hits a transient API error)
    // already has drive_link set, so collapsing it to plain 'FAILED' here
    // made it permanently unpickable — stuck forever, never retried, despite
    // retry_count being nowhere near MAX_RETRIES (confirmed live: jobs 2110/
    // 2111, "Insufficient Permission" during verification, retry_count 1 and
    // 3, drive_link populated, orphaned in FAILED). Route it back to
    // 'YOUTUBE_PROCESSING' instead so pickJob()'s special-case keeps
    // selecting it for re-verification.
    const retryStatus = job.drive_link ? 'YOUTUBE_PROCESSING' : 'FAILED';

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
                status = ${retryStatus},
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
                status = ${retryStatus},
                retry_count = ${nextRetryCount},
                next_retry_at = ${nextRetry},
                last_error = ${error.message}
              WHERE id = ${job.id}
            `,
      );
    }
  }
}
