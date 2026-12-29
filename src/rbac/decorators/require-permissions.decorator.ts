import { SetMetadata } from '@nestjs/common';

export const PERMISSIONS_KEY = 'permissions';
export const ALLOW_LEARNERS_KEY = 'permissionsAllowLearners';

/**
 * Resource permissions a staff caller must hold, by effective name: the
 * stored action followed by the resource key, e.g. 'viewChapter',
 * 'editBatch', 'deleteMcq'. Checked by PermissionsGuard against the caller's
 * own grant on that resource (a parent's grant never counts) and every saved
 * ancestor level; a miss is 403 Forbidden.
 */
export const RequirePermissions = (...permissions: string[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);

/**
 * For routes learners also call (course content they are enrolled in): a
 * caller with no role besides 'student' is not asked for the permissions in
 * @RequirePermissions; the guard's org and enrollment checks still apply.
 * Staff callers must still hold the permissions.
 */
export const AllowLearners = () => SetMetadata(ALLOW_LEARNERS_KEY, true);
