import { Injectable, Logger, HttpStatus } from '@nestjs/common';
import { db } from '../../db/index';
import {
  eq,
  sql,
  count,
  inArray,
  or,
  and,
  like,
  desc,
  asc,
  ne,
  isNull,
  ilike,
  arrayContains,
  isNotNull,
} from 'drizzle-orm';
import axios from 'axios';
import * as _ from 'lodash';
import { error, log } from 'console';
import {
  zuvyBootcamps,
  zuvyBatches,
  users,
  zuvyBatchEnrollments,
  zuvyBootcampTracking,
  zuvyBootcampType,
  zuvySessions,
  zuvyStudentAttendance,
  zuvyStudentAttendanceRecords,
  zuvyCourseModules,
  zuvyRecentBootcamp,
  zuvyModuleTracking,
  AttendanceStatus,
  zuvyUserOrganizations,
  zuvyUserRolesAssigned,
  zuvyOrganizations,
  zuvyTrackingLogs,
  zuvyLearnersCompleteProfile,
  zuvyStudentCredentials,
} from '../../../drizzle/schema';
import { editUserDetailsDto } from './dto/bootcamp.dto';
import { batch } from 'googleapis/build/src/apis/batch';
import { STATUS_CODES } from 'src/helpers';
import { getStudentIdsByUserId } from 'src/helpers/studentIds';
import { ContentService } from '../content/content.service';
import { RbacAllocPermsService } from '../../rbac/rbac.alloc-perms.service';
import { ResourceList } from 'src/rbac/utility';
import { RbacService } from 'src/rbac/rbac.service';
import { AttendanceCalculationService } from 'src/services/attendance/attendance-calculation.service';

const { ZUVY_CONTENT_URL } = process.env; // INPORTING env VALUSE ZUVY_CONTENT

type BootcampStudentDropdownRow = {
  careerStatus?: string[] | string | null;
  skills?: string[] | string | null;
  openToRemote?: boolean | null;
  education?: string | number | null;
};

type BootcampStudentDropdownOptions = {
  careerStatus: string[];
  skills: string[];
  openToRemote: boolean[];
  education: string[];
};

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function formatGraduationDate(
  month?: number | string | null,
  year?: number | string | null,
): string | null {
  if (year == null || year === '') return null;
  const parsedYear = Number(year);
  if (Number.isNaN(parsedYear) || parsedYear <= 0) return null;

  if (month == null || month === '') return null;
  const parsedMonth = Number(month);
  if (Number.isNaN(parsedMonth) || parsedMonth < 1 || parsedMonth > 12) {
    return null;
  }

  return `${MONTH_NAMES[parsedMonth - 1]} ${parsedYear}`;
}

@Injectable()
export class BootcampService {
  constructor(
    private contentService: ContentService,
    private rbacAllocPermsService: RbacAllocPermsService,
    private rbacService: RbacService,
    private readonly attendanceCalc: AttendanceCalculationService,
  ) {}

  private buildDropdownOptions(
    rows: BootcampStudentDropdownRow[],
  ): BootcampStudentDropdownOptions {
    const careerStatusSet = new Set<string>();
    const skillsMap = new Map<string, string>();
    const openToRemoteSet = new Set<boolean>();
    const educationSet = new Set<string>();

    for (const row of rows) {
      const careerStatusValues = Array.isArray(row.careerStatus)
        ? row.careerStatus
        : typeof row.careerStatus === 'string' && row.careerStatus.trim()
          ? [row.careerStatus]
          : [];
      for (const value of careerStatusValues) {
        const normalized = String(value).trim();
        if (normalized) {
          careerStatusSet.add(normalized);
        }
      }

      const skillValues = Array.isArray(row.skills)
        ? row.skills
        : typeof row.skills === 'string' && row.skills.trim()
          ? [row.skills]
          : [];
      for (const value of skillValues) {
        const normalized = String(value).trim();
        if (normalized) {
          const key = normalized.toLowerCase();
          if (!skillsMap.has(key)) {
            skillsMap.set(key, normalized);
          }
        }
      }

      if (typeof row.openToRemote === 'boolean') {
        openToRemoteSet.add(row.openToRemote);
      }

      if (row.education != null) {
        const year = String(row.education).trim();
        if (year !== '') {
          educationSet.add(year);
        }
      }
    }

    return {
      careerStatus: Array.from(careerStatusSet).sort((a, b) =>
        a.localeCompare(b),
      ),
      skills: Array.from(skillsMap.values()).sort((a, b) => a.localeCompare(b)),
      openToRemote: Array.from(openToRemoteSet).sort(
        (a, b) => Number(a) - Number(b),
      ),
      education: Array.from(educationSet).sort((a, b) => a.localeCompare(b)),
    };
  }

  private async getStudentDropdownOptions(
    bootcampId: number,
    batchId: number,
    roleName: string[],
    instructorId?: number,
  ): Promise<BootcampStudentDropdownOptions> {
    const batchIdNum = Number.isFinite(Number(batchId))
      ? Number(batchId)
      : undefined;
    const normalizedRoleName =
      typeof roleName?.[0] === 'string' ? roleName[0].toLowerCase().trim() : '';
    const isInstructor = normalizedRoleName === 'instructor';

    const dropdownConditions = [
      eq(zuvyBatchEnrollments.bootcampId, bootcampId),
    ];

    if (batchIdNum !== undefined) {
      dropdownConditions.push(eq(zuvyBatchEnrollments.batchId, batchIdNum));
    }

    if (isInstructor && instructorId) {
      dropdownConditions.push(eq(zuvyBatches.instructorId, instructorId));
    }

    const dropdownRows = await db
      .select({
        careerStatus: zuvyLearnersCompleteProfile.currentStatus,
        skills: zuvyLearnersCompleteProfile.technicalSkills,
        openToRemote: zuvyLearnersCompleteProfile.openToRemote,
        education: zuvyLearnersCompleteProfile.graduationYear,
      })
      .from(zuvyBatchEnrollments)
      .leftJoin(zuvyBatches, eq(zuvyBatchEnrollments.batchId, zuvyBatches.id))
      .leftJoin(
        zuvyLearnersCompleteProfile,
        eq(zuvyBatchEnrollments.userId, zuvyLearnersCompleteProfile.userId),
      )
      .where(and(...dropdownConditions));

    return this.buildDropdownOptions(
      dropdownRows as BootcampStudentDropdownRow[],
    );
  }
  async enrollData(bootcampId: number) {
    try {
      let enrolled = await db
        .select()
        .from(zuvyBatchEnrollments)
        .where(sql`${zuvyBatchEnrollments.bootcampId} = ${bootcampId}`);
      const batchesData = await db
        .select()
        .from(zuvyBatches)
        .where(eq(zuvyBatches.bootcampId, bootcampId));

      const batchIds = batchesData.map((obj) => obj.id);
      let unEnrolledStudents = enrolled.length;
      if (batchIds.length != 0) {
        let unEnrolledBatch = await db
          .select()
          .from(zuvyBatchEnrollments)
          .where(
            sql`${zuvyBatchEnrollments.bootcampId} = ${bootcampId} AND ${inArray(zuvyBatchEnrollments.batchId, batchIds)}`,
          );
        unEnrolledStudents = unEnrolledStudents - unEnrolledBatch.length;
      }
      return [
        null,
        {
          students_in_bootcamp: enrolled.length,
          unassigned_students: unEnrolledStudents,
        },
      ];
    } catch (error) {
      log(`error: ${error.message}`);
      return [{ status: 'error', message: error.message, code: 500 }, null];
    }
  }

  async getAllBootcamps(
    orgId: number,
    roleName: string[],
    userId,
    limit: number,
    offset: number,
    searchTermAsNumber?: string | number,
    searchTermAsString?: string,
    filter?: string,
  ): Promise<any> {
    try {
      if (!orgId || isNaN(Number(orgId))) {
        return [{ status: 'error', message: 'invalid orgId', code: 400 }, null];
      }

      const filterOrgId = Number(orgId);
      const isAdmin =
        roleName.includes('admin') || roleName.includes('super_admin');
      const isInstructor = roleName.includes('instructor') && !isAdmin;

      const isSearchAsNumber =
        typeof searchTermAsNumber === 'number' ||
        (typeof searchTermAsNumber === 'string' &&
          searchTermAsNumber.trim() !== '' &&
          !isNaN(Number(searchTermAsNumber)));
      const isSearchAsString = !!searchTermAsString;
      // 🚀 1. Parallelize initial validation and prerequisite data checks
      const [orgInfo, userOrgs, batches] = await Promise.all([
        db
          .select()
          .from(zuvyOrganizations)
          .where(eq(zuvyOrganizations.id, filterOrgId)),
        isAdmin
          ? Promise.resolve([])
          : db
              .select()
              .from(zuvyUserRolesAssigned)
              .where(eq(zuvyUserRolesAssigned.userId, userId)),
        isInstructor
          ? db
              .select()
              .from(zuvyBatches)
              .where(eq(zuvyBatches.instructorId, userId))
          : Promise.resolve([]),
      ]);

      if (orgInfo.length === 0) {
        return [
          {
            status: 'error',
            message: 'Organization does not exist.',
            code: 404,
          },
          null,
        ];
      }

      if (!isAdmin) {
        const belongsToOrg = userOrgs.some(
          (org) => org.organizationId == filterOrgId,
        );
        if (!belongsToOrg) {
          return [
            {
              status: 'error',
              message: 'User does not belong to this organization.',
              code: 403,
            },
            null,
          ];
        }
      }

      let orgCondition;
      const lowerFilter = filter ? filter.toLowerCase() : 'all';

      if (lowerFilter === 'public') {
        orgCondition = filterOrgId
          ? and(
              eq(zuvyBootcampType.type, 'Public'),
              or(
                eq(zuvyBootcamps.organizationId, filterOrgId),
                isNull(zuvyBootcamps.organizationId),
              ),
            )
          : eq(zuvyBootcampType.type, 'Public');
      } else if (lowerFilter === 'private') {
        orgCondition = filterOrgId
          ? and(
              eq(zuvyBootcampType.type, 'Private'),
              eq(zuvyBootcamps.organizationId, filterOrgId),
            )
          : sql`1=0`;
      } else {
        orgCondition = filterOrgId
          ? or(
              isNull(zuvyBootcamps.organizationId),
              eq(zuvyBootcamps.organizationId, filterOrgId),
            )
          : isNull(zuvyBootcamps.organizationId);
      }

      let finalCondition;

      if (isSearchAsNumber) {
        finalCondition = sql`${zuvyBootcamps.id} = ${Number(searchTermAsNumber)}`;
        if (orgCondition) finalCondition = and(finalCondition, orgCondition);
      } else if (isSearchAsString) {
        const searchTokens = searchTermAsString.split(/\s+/);
        const searchConditions = searchTokens.map(
          (token) =>
            sql`LOWER(${zuvyBootcamps.name}) LIKE ${'%' + token.toLowerCase() + '%'}`,
        );
        finalCondition = and(...searchConditions);
        if (orgCondition) finalCondition = and(finalCondition, orgCondition);
      } else {
        finalCondition = orgCondition;
      }

      if (isInstructor) {
        const bootcampIds = [
          ...new Set(
            batches
              .map((batch) => Number(batch.bootcampId))
              .filter((bootcampId) => Number.isFinite(bootcampId)),
          ),
        ];
        if (bootcampIds.length === 0) {
          return [
            null,
            {
              message: 'No batches assigned to this instructor.',
              data: [],
              permissions: {},
              totalBootcamps: 0,
              totalPages: 0,
            },
          ];
        }

        const instructorCourseCondition = inArray(
          zuvyBootcamps.id,
          bootcampIds,
        );
        finalCondition = finalCondition
          ? and(finalCondition, instructorCourseCondition)
          : instructorCourseCondition;
      }

      // 🚀 2. D.R.Y Query Definition
      let baseQuery: any = db
        .select({
          id: zuvyBootcamps.id,
          name: zuvyBootcamps.name,
          description: zuvyBootcamps.description,
          collaborator: zuvyBootcamps.collaborator,
          coverImage: zuvyBootcamps.coverImage,
          bootcampTopic: zuvyBootcamps.bootcampTopic,
          startTime: zuvyBootcamps.startTime,
          duration: zuvyBootcamps.duration,
          language: zuvyBootcamps.language,
          organizationId: zuvyBootcamps.organizationId,
          createdAt: zuvyBootcamps.createdAt,
          updatedAt: zuvyBootcamps.updatedAt,
          version: zuvyBootcamps.version,
          code: zuvyOrganizations.displayName,
          bootcampType: zuvyBootcampType.type,
          mentorshipEnabled: zuvyBootcampType.mentorshipEnabled,
          leaderboardEnabled: zuvyBootcampType.leaderboardEnabled,
        })
        .from(zuvyBootcamps)
        .leftJoin(
          zuvyOrganizations,
          eq(zuvyBootcamps.organizationId, zuvyOrganizations.id),
        )
        .leftJoin(
          zuvyBootcampType,
          eq(zuvyBootcamps.id, zuvyBootcampType.bootcampId),
        );

      let countQuery: any = db
        .select({ count: count(zuvyBootcamps.id) })
        .from(zuvyBootcamps)
        .leftJoin(
          zuvyBootcampType,
          eq(zuvyBootcamps.id, zuvyBootcampType.bootcampId),
        );

      if (finalCondition) {
        baseQuery = baseQuery.where(finalCondition);
        countQuery = countQuery.where(finalCondition);
      }

      baseQuery = baseQuery
        .orderBy(desc(zuvyBootcamps.updatedAt))
        .limit(limit)
        .offset(offset);

      const targetPermissions = [
        ResourceList.course.create,
        ResourceList.course.read,
        ResourceList.course.edit,
        ResourceList.course.delete,
        // Course Studio's Bootcamp child resource in Role Management.
        ResourceList.bootcamp.create,
        ResourceList.bootcamp.read,
        ResourceList.bootcamp.edit,
        ResourceList.bootcamp.delete,
        ResourceList.question.read,
        // Question Bank's resources in Role Management (QuestionBankParent).
        ResourceList.mcq.read,
        ResourceList.codingquestion.read,
        ResourceList.opendended.read,
        ResourceList.topic.read,
        ResourceList.rolesandpermission.read,
      ];

      // 🚀 3. Fire base query, count query, and RBAC permissions concurrently
      const [getBootcamps, totalCountQuery, permissionResult] =
        await Promise.all([
          baseQuery,
          countQuery,
          this.rbacService.getAllPermissions(
            roleName,
            targetPermissions,
            orgId,
          ),
        ]);

      const totalCount = totalCountQuery[0].count;
      const totalPages = Math.ceil(totalCount / limit);
      const allPermissions = permissionResult?.permissions || {};
      // Mirror Course Studio -> Bootcamp grants onto the legacy *Course keys
      // so existing clients keep showing actions without weakening backend guards.
      allPermissions[ResourceList.course.create] =
        allPermissions[ResourceList.course.create] === true ||
        allPermissions[ResourceList.bootcamp.create] === true;
      allPermissions[ResourceList.course.read] =
        allPermissions[ResourceList.course.read] === true ||
        allPermissions[ResourceList.bootcamp.read] === true;
      allPermissions[ResourceList.course.edit] =
        allPermissions[ResourceList.course.edit] === true ||
        allPermissions[ResourceList.bootcamp.edit] === true;
      allPermissions[ResourceList.course.delete] =
        allPermissions[ResourceList.course.delete] === true ||
        allPermissions[ResourceList.bootcamp.delete] === true;
      // The client shows the Question Bank tab on viewQuestion. Question is no
      // longer in the Question Bank group, so viewing any of its resources
      // counts too.
      allPermissions[ResourceList.question.read] = [
        ResourceList.question.read,
        ResourceList.mcq.read,
        ResourceList.codingquestion.read,
        ResourceList.opendended.read,
        ResourceList.topic.read,
      ].some((perm) => allPermissions[perm] === true);

      // 🚀 4. THE N+1 FIX: Fetch all enroll data in ONE query instead of looping
      if (getBootcamps.length === 0) {
        return [
          null,
          {
            data: [],
            permissions: allPermissions,
            totalBootcamps: totalCount,
            totalPages,
          },
        ];
      }

      const bootcampIds = getBootcamps.map((b) => b.id);
      const [enrollErr, bulkEnrollData] =
        await this.getBulkEnrollData(bootcampIds); // Look at the helper below

      if (enrollErr) {
        return [enrollErr, null];
      }

      // Merge the data entirely in memory (Instantaneous)
      const data = getBootcamps.map((bootcamp) => {
        // Find the specific enroll data for this bootcamp using the ID key
        const res = bulkEnrollData[bootcamp.id] || {};

        return {
          ...bootcamp,
          mentorshipEnabled: bootcamp.mentorshipEnabled ?? false,
          ...res,
        };
      });

      return [
        null,
        {
          data,
          permissions: allPermissions,
          totalBootcamps: totalCount,
          totalPages,
        },
      ];
    } catch (e) {
      log(`error: ${e.message}`);
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async getBulkEnrollData(bootcampIds: number[]) {
    try {
      if (!bootcampIds || bootcampIds.length === 0) return [null, {}];

      // 1. Fetch ALL enrollments for the requested bootcamps in ONE query
      const allEnrollments = await db
        .select({
          bootcampId: zuvyBatchEnrollments.bootcampId,
          batchId: zuvyBatchEnrollments.batchId,
        })
        .from(zuvyBatchEnrollments)
        .where(inArray(zuvyBatchEnrollments.bootcampId, bootcampIds));

      // 2. Fetch ALL batches for the requested bootcamps in ONE query
      const allBatches = await db
        .select({
          id: zuvyBatches.id,
          bootcampId: zuvyBatches.bootcampId,
        })
        .from(zuvyBatches)
        .where(inArray(zuvyBatches.bootcampId, bootcampIds));

      // 3. Organize batches by bootcampId for O(1) instantaneous lookup
      const validBatchesByBootcamp = {};
      allBatches.forEach((batch) => {
        if (!validBatchesByBootcamp[batch.bootcampId]) {
          validBatchesByBootcamp[batch.bootcampId] = new Set();
        }
        validBatchesByBootcamp[batch.bootcampId].add(batch.id);
      });

      // 4. Calculate stats mathematically identical to your original logic
      const result = {};

      // Initialize the default response structure for every ID
      bootcampIds.forEach((id) => {
        result[id] = { students_in_bootcamp: 0, unassigned_students: 0 };
      });

      // Tally the counts entirely in memory (lightning fast)
      allEnrollments.forEach((enrollment) => {
        const { bootcampId, batchId } = enrollment;

        // Increment total students for this bootcamp
        result[bootcampId].students_in_bootcamp += 1;

        // Check if this student is inside a valid batch for this bootcamp
        const validBatches = validBatchesByBootcamp[bootcampId];
        const isAssigned = validBatches && validBatches.has(batchId);

        // If they are not assigned to a valid batch, count them as unassigned
        if (!isAssigned) {
          result[bootcampId].unassigned_students += 1;
        }
      });

      return [null, result];
    } catch (error) {
      log(`error in getBulkEnrollData: ${error.message}`);
      return [{ status: 'error', message: error.message, code: 500 }, null];
    }
  }

  async getBootcampById(
    id: number,
    isContent: boolean,
    role: string[],
    orgId: number,
  ): Promise<any> {
    try {
      let bootcamp = await db
        .select()
        .from(zuvyBootcamps)
        .where(sql`${zuvyBootcamps.id} = ${id}`);

      let [err, res] = await this.enrollData(id);
      if (err) {
        return [err, null];
      }

      if (!bootcamp.length) {
        return [
          { status: 'Error', message: 'Bootcamp not found!', code: 404 },
          null,
        ];
      }
      const targetPermissions = [
        ResourceList.course.edit,
        ResourceList.bootcamp.edit,
        ResourceList.module.read,
        ResourceList.batch.read,
        ResourceList.student.read,
        ResourceList.submission.read,
        ResourceList.setting.read,
      ];
      const grantedPermissions = await this.rbacService.getAllPermissions(
        role,
        targetPermissions,
        orgId,
      );
      if (grantedPermissions?.permissions) {
        grantedPermissions.permissions[ResourceList.course.edit] =
          grantedPermissions.permissions[ResourceList.course.edit] === true ||
          grantedPermissions.permissions[ResourceList.bootcamp.edit] === true;
      }
      return [
        null,
        {
          status: 'success',
          message: 'Bootcamp fetched successfully',
          code: 200,
          bootcamp: { ...bootcamp[0], ...res },

          leaderboardEnabled: (bootcamp[0] as any)?.leaderboardEnabled ?? false,

          ...grantedPermissions,
        },
      ];
    } catch (e) {
      log(`error: ${e.message}`);
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async createBootcamp(bootcampData): Promise<any> {
    try {
      bootcampData.name =
        bootcampData.name?.charAt(0).toUpperCase() +
        bootcampData.name?.slice(1);

      const existingBootcamp = await db
        .select()
        .from(zuvyBootcamps)
        .where(
          and(
            eq(zuvyBootcamps.name, bootcampData.name),
            eq(zuvyBootcamps.organizationId, bootcampData.organizationId),
          ),
        );

      if (existingBootcamp.length > 0) {
        return [
          {
            status: 'error',
            message: `A course with the name "${bootcampData.name}" already exists in this organization.`,
            code: STATUS_CODES.BAD_REQUEST,
          },
          null,
        ];
      }

      let newBootcamp = await db
        .insert(zuvyBootcamps)
        .values(bootcampData)
        .returning();

      const bootcampTypeData = {
        bootcampId: newBootcamp[0].id,
        type: 'Private', // Assuming type is present in bootcampData
        isModuleLocked: false,
        isChapterLocked: false,
      };

      let insertedBootcampType = await db
        .insert(zuvyBootcampType)
        .values(bootcampTypeData)
        .execute();
      try {
        try {
          const response = await axios.post(ZUVY_CONTENT_URL, {
            data: {
              id: newBootcamp[0].id,
              name: newBootcamp[0].name,
            },
          });
          log(
            `Created the content in strapi with the name of ${newBootcamp[0].name},`,
          );
        } catch (error) {
          log(`Error posting data: ${error.message}`);
        }
      } catch (error) {
        log(`Error posting data: ${error.message}`);
        return [
          {
            status: 'Error',
            message: error.message,
            code: STATUS_CODES.NOT_FOUND,
          },
          null,
        ];
      }
      log(`Bootcamp created successfully`);
      return [
        null,
        {
          status: 'success',
          message: 'Bootcamp created successfully',
          code: STATUS_CODES.OK,
          bootcamp: newBootcamp[0],
        },
      ];
    } catch (e) {
      log(`Error: ${e.message}`);
      return [{ status: 'error', message: e.message, code: 405 }, null];
    }
  }

  async updateBootcamp(id: number, orgId: number, bootcampData): Promise<any> {
    try {
      delete bootcampData.instructorId;

      // Snapshot before state for auto-diff in tracking log
      const beforeRows = await db
        .select()
        .from(zuvyBootcamps)
        .where(eq(zuvyBootcamps.id, id))
        .limit(1);
      const before = beforeRows[0] || null;

      let updatedBootcamp = await db
        .update(zuvyBootcamps)
        .set({ ...bootcampData })
        .where(
          and(
            eq(zuvyBootcamps.id, id),
            eq(zuvyBootcamps.organizationId, orgId),
          ),
        )
        .returning();

      if (updatedBootcamp.length === 0) {
        return [
          { status: 'error', message: 'Bootcamp not found', code: 404 },
          null,
        ];
      }
      return [
        null,
        {
          status: 'success',
          message: 'Bootcamp updated successfully',
          code: 200,
          updatedBootcamp,
          before,
          data: updatedBootcamp[0],
        },
      ];
    } catch (e) {
      log(`error: ${e.message}`);
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async updateBootcampSetting(
    bootcamp_id: number,
    settingData,
    roleName: string[],
    orgId: number,
  ) {
    try {
      // Fetch bootcamp name for tracking log
      const bootcampInfo = await db
        .select({ name: zuvyBootcamps.name })
        .from(zuvyBootcamps)
        .where(eq(zuvyBootcamps.id, bootcamp_id))
        .limit(1);
      const bootcampName = bootcampInfo[0]?.name || null;

      // Snapshot before state for auto-diff
      const beforeRows = await db
        .select()
        .from(zuvyBootcampType)
        .where(eq(zuvyBootcampType.bootcampId, bootcamp_id))
        .limit(1);
      const before = beforeRows[0] || null;

      const typeOfBootcamp = settingData.type
        ? settingData.type.toLowerCase()
        : null;
      if (settingData.type) {
        settingData.type =
          settingData.type.charAt(0).toUpperCase() +
          settingData.type.slice(1).toLowerCase();
      }
      const targetPermissions = [
        ResourceList.setting.read,
        ResourceList.setting.edit,
        ResourceList.course.delete,
        ResourceList.bootcamp.delete,
        ResourceList.module.lock,
        ResourceList.course.edit,
        ResourceList.bootcamp.edit,
      ];
      const grantedPermissions = await this.rbacService.getAllPermissions(
        roleName,
        targetPermissions,
        orgId,
      );
      if (grantedPermissions?.permissions) {
        grantedPermissions.permissions[ResourceList.course.edit] =
          grantedPermissions.permissions[ResourceList.course.edit] === true ||
          grantedPermissions.permissions[ResourceList.bootcamp.edit] === true ||
          grantedPermissions.permissions[ResourceList.setting.edit] === true;
        grantedPermissions.permissions[ResourceList.course.delete] =
          grantedPermissions.permissions[ResourceList.course.delete] === true ||
          grantedPermissions.permissions[ResourceList.bootcamp.delete] === true;
      }
      if (
        typeOfBootcamp == 'Public'.toLowerCase() ||
        typeOfBootcamp == 'Private'.toLowerCase() ||
        typeOfBootcamp === null
      ) {
        // Locking/unlocking modules also locks/unlocks chapters in order,
        // unless the same request sets isChapterLocked explicitly.
        if (
          settingData.isModuleLocked !== undefined &&
          settingData.isChapterLocked === undefined
        ) {
          settingData.isChapterLocked = settingData.isModuleLocked;
        }
        let updatedBootcampSetting = await db
          .update(zuvyBootcampType)
          .set({ ...settingData })
          .where(eq(zuvyBootcampType.bootcampId, bootcamp_id))
          .returning();

        if (updatedBootcampSetting.length === 0) {
          return [
            {
              status: 'error',
              message: 'Bootcamp not found for the provided id',
              code: 404,
              ...grantedPermissions,
            },
            null,
          ];
        }
        return [
          null,
          {
            status: 'success',
            message: 'Bootcamp Type updated successfully',
            code: 200,
            updatedBootcampSetting,
            bootcampName,
            before,
            data: updatedBootcampSetting[0],
            ...grantedPermissions,
          },
        ];
      } else {
        return [
          null,
          {
            status: 'success',
            message: `Course type can be of type Public or Private`,
            code: 200,
            bootcampName,
            ...grantedPermissions,
          },
        ];
      }
    } catch (e) {
      log(`error: ${e.message}`);
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async getBootcampSettingById(roleName, bootcampId: number, orgId: number) {
    try {
      let bootcampSetting = await db
        .select()
        .from(zuvyBootcampType)
        .where(eq(zuvyBootcampType.bootcampId, bootcampId));

      if (bootcampSetting.length === 0) {
        return [
          {
            status: 'error',
            message: 'Bootcamp not found for the provided id.',
            code: 404,
          },
          null,
        ];
      }
      const targetPermissions = [
        ResourceList.setting.read,
        ResourceList.setting.edit,
        ResourceList.course.delete,
        ResourceList.bootcamp.delete,
        ResourceList.module.lock,
        ResourceList.course.edit,
        ResourceList.bootcamp.edit,
      ];
      const grantedPermissions = await this.rbacService.getAllPermissions(
        roleName,
        targetPermissions,
        orgId,
      );
      if (grantedPermissions?.permissions) {
        grantedPermissions.permissions[ResourceList.course.edit] =
          grantedPermissions.permissions[ResourceList.course.edit] === true ||
          grantedPermissions.permissions[ResourceList.bootcamp.edit] === true ||
          grantedPermissions.permissions[ResourceList.setting.edit] === true;
        grantedPermissions.permissions[ResourceList.course.delete] =
          grantedPermissions.permissions[ResourceList.course.delete] === true ||
          grantedPermissions.permissions[ResourceList.bootcamp.delete] === true;
      }
      return [
        null,
        {
          status: 'success',
          message: 'Bootcamp setting details achieved',
          code: 200,
          bootcampSetting,
          ...grantedPermissions,
        },
      ];
    } catch (e) {
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async deleteBootcamp(id: number): Promise<any> {
    try {
      return await db.transaction(async (tx) => {
        // Verify bootcamp exists
        const bootcamp = await tx
          .select({ id: zuvyBootcamps.id, name: zuvyBootcamps.name })
          .from(zuvyBootcamps)
          .where(eq(zuvyBootcamps.id, id))
          .limit(1);

        if (bootcamp.length === 0) {
          return [
            { status: 'error', message: 'Bootcamp not found', code: 404 },
            null,
          ];
        }

        // Delete all modules for this bootcamp
        const modules = await tx
          .select()
          .from(zuvyCourseModules)
          .where(eq(zuvyCourseModules.bootcampId, id));
        for (const module of modules) {
          const moduleResult = await this.contentService.deleteModule(
            module.id,
            id,
          );
          if (
            Array.isArray(moduleResult) &&
            moduleResult[0]?.status === 'error'
          ) {
            throw new Error(
              moduleResult[0].message || 'Failed to delete module',
            );
          }
        }
        // Delete from bootcamp setting/type
        await tx
          .delete(zuvyBootcampType)
          .where(eq(zuvyBootcampType.bootcampId, id));
        // Delete from bootcamp tracking
        await tx
          .delete(zuvyBootcampTracking)
          .where(eq(zuvyBootcampTracking.bootcampId, id));
        // Delete from recent bootcamp
        await tx
          .delete(zuvyRecentBootcamp)
          .where(eq(zuvyRecentBootcamp.bootcampId, id));
        // Delete student attendance for this bootcamp
        await tx
          .delete(zuvyStudentAttendance)
          .where(eq(zuvyStudentAttendance.bootcampId, id));

        await tx
          .delete(zuvyModuleTracking)
          .where(eq(zuvyModuleTracking.bootcampId, id));
        await tx
          .delete(zuvyStudentAttendanceRecords)
          .where(eq(zuvyStudentAttendanceRecords.bootcampId, id));
        await tx.delete(zuvySessions).where(eq(zuvySessions.bootcampId, id));
        // Delete batches and enrollments
        await tx.delete(zuvyBatches).where(eq(zuvyBatches.bootcampId, id));
        await tx
          .delete(zuvyBatchEnrollments)
          .where(eq(zuvyBatchEnrollments.bootcampId, id));
        // Nullify bootcampId in tracking logs before deleting bootcamp (FK constraint)
        await tx.execute(
          sql`UPDATE zuvy_tracking_logs SET bootcamp_id = NULL WHERE bootcamp_id = ${id}`,
        );
        // Finally, delete the bootcamp
        const deleted = await tx
          .delete(zuvyBootcamps)
          .where(eq(zuvyBootcamps.id, id))
          .returning();
        if (deleted.length === 0) {
          return [
            { status: 'error', message: 'Bootcamp not found', code: 404 },
            null,
          ];
        }
        return [
          null,
          {
            status: 'success',
            message: 'Bootcamp deleted successfully',
            code: 200,
            bootcampName: deleted[0]?.name || bootcamp[0]?.name || null,
            bootcampId: id,
          },
        ];
      });
    } catch (error) {
      log(`error: ${error.message}`);
      return [{ status: 'error', message: error.message, code: 404 }, null];
    }
  }

  async getBatchByIdBootcamp(
    bootcamp_id: number,
    roleName: string[],
    limit: number,
    offset: number,
    orgId: number,
    userId: number,
  ): Promise<any> {
    try {
      // sanitize pagination parameters
      const limitNum = Number.isFinite(Number(limit))
        ? Number(limit)
        : undefined;
      const offsetNum = Number.isFinite(Number(offset))
        ? Number(offset)
        : undefined;

      // build query using a loose-typed builder to avoid TS generic reassign issues
      // select explicit columns to avoid referencing columns that may not exist in some DB schemas
      let baseConditions = [eq(zuvyBatches.bootcampId, bootcamp_id)];
      if (
        roleName.includes('instructor') &&
        !roleName.includes('admin') &&
        !roleName.includes('super_admin')
      ) {
        baseConditions.push(eq(zuvyBatches.instructorId, userId));
      }

      const baseQuery: any = db
        .select({
          id: zuvyBatches.id,
          name: zuvyBatches.name,
          bootcampId: zuvyBatches.bootcampId,
          instructorId: zuvyBatches.instructorId,
          capEnrollment: zuvyBatches.capEnrollment,
          createdAt: zuvyBatches.createdAt,
          updatedAt: zuvyBatches.updatedAt,
          status: zuvyBatches.status,
          startDate: zuvyBatches.startDate,
          endDate: zuvyBatches.endDate,
        })
        .from(zuvyBatches)
        .where(and(...baseConditions));
      let queryBuilder: any = baseQuery;
      if (limitNum !== undefined) queryBuilder = queryBuilder.limit(limitNum);
      if (offsetNum !== undefined)
        queryBuilder = queryBuilder.offset(offsetNum);

      const batchesData = await queryBuilder;

      const totalCountQuery = await db
        .select({ count: count(zuvyBatches.id) })
        .from(zuvyBatches)
        .where(and(...baseConditions));
      const totalCount = totalCountQuery[0]?.count || 0;
      const totalPages =
        limitNum && limitNum > 0 ? Math.ceil(totalCount / limitNum) : 1;

      const promises = batchesData.map(async (batch) => {
        // students enrolled
        const userEnrolled = await db
          .select()
          .from(zuvyBatchEnrollments)
          .where(
            sql`${zuvyBatchEnrollments.batchId} = ${batch.id} and ${zuvyBatchEnrollments.bootcampId} = ${bootcamp_id}`,
          );
        batch['students_enrolled'] = userEnrolled.length;

        // instructor info (id and email)
        const instrId = batch.instructorId ?? null;
        if (instrId) {
          const instr = await db
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(eq(users.id, BigInt(instrId)))
            .limit(1);
          if (instr.length) {
            batch['instructorId'] = Number(instr[0].id as any);
            batch['instructorEmail'] = instr[0].email;
          } else {
            batch['instructorEmail'] = null;
          }
        } else {
          batch['instructorId'] = null;
          batch['instructorEmail'] = null;
        }

        // duration fields and status (prefer DB status if set)
        batch['startDate'] = batch['startDate']
          ? new Date(String(batch['startDate'])).toISOString()
          : null;
        batch['endDate'] = batch['endDate']
          ? new Date(String(batch['endDate'])).toISOString()
          : null;
        batch['status'] = batch['status']
          ? batch['status']
          : batch['endDate'] && new Date(String(batch['endDate'])) < new Date()
            ? 'Completed'
            : 'Ongoing';

        return batch; // return the modified batch
      });
      const data = await Promise.all(promises);
      const targetPermissions = [
        ResourceList.batch.read,
        ResourceList.batch.create,
        ResourceList.batch.edit,
        ResourceList.batch.delete,
      ];
      const grantedPermission = await this.rbacService.getAllPermissions(
        roleName,
        targetPermissions,
        orgId,
      );
      return [
        null,
        { data, ...grantedPermission, totalBatches: totalCount, totalPages },
      ];
    } catch (e) {
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async searchBatchByIdBootcamp(
    bootcamp_id: number,
    searchTerm: string,
    roleName: string[],
    userId: number,
  ): Promise<any> {
    try {
      let baseConditions = [
        sql`${zuvyBatches.bootcampId}=${bootcamp_id} AND (LOWER(${zuvyBatches.name}) LIKE ${searchTerm.toLowerCase()} || '%')`,
      ];
      if (
        roleName.includes('instructor') &&
        !roleName.includes('admin') &&
        !roleName.includes('super_admin')
      ) {
        baseConditions.push(eq(zuvyBatches.instructorId, userId));
      }

      const batchesData = await db
        .select({
          id: zuvyBatches.id,
          name: zuvyBatches.name,
          bootcampId: zuvyBatches.bootcampId,
          instructorId: zuvyBatches.instructorId,
          capEnrollment: zuvyBatches.capEnrollment,
          createdAt: zuvyBatches.createdAt,
          updatedAt: zuvyBatches.updatedAt,
          status: zuvyBatches.status,
          startDate: zuvyBatches.startDate,
          endDate: zuvyBatches.endDate,
        })
        .from(zuvyBatches)
        .where(and(...baseConditions));

      const promises = batchesData.map(async (batch) => {
        const userEnrolled = await db
          .select()
          .from(zuvyBatchEnrollments)
          .where(
            sql`${zuvyBatchEnrollments.batchId} = ${batch.id} and ${zuvyBatchEnrollments.bootcampId} = ${bootcamp_id}`,
          );
        batch['students_enrolled'] = userEnrolled.length;

        // instructor info
        const instrId = batch.instructorId ?? null;
        if (instrId) {
          const instr = await db
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(eq(users.id, BigInt(instrId)))
            .limit(1);
          if (instr.length) {
            batch['instructorId'] = Number(instr[0].id as any);
            batch['instructorEmail'] = instr[0].email;
          } else {
            batch['instructorEmail'] = null;
          }
        } else {
          batch['instructorId'] = null;
          batch['instructorEmail'] = null;
        }

        batch['startDate'] = batch['startDate']
          ? new Date(String(batch['startDate'])).toISOString()
          : null;
        batch['endDate'] = batch['endDate']
          ? new Date(String(batch['endDate'])).toISOString()
          : null;
        batch['status'] = batch['status']
          ? batch['status']
          : batch['endDate'] && new Date(String(batch['endDate'])) < new Date()
            ? 'Completed'
            : 'Ongoing';

        return batch; // return the modified batch
      });
      const batchesWithEnrollment = await Promise.all(promises);
      return [null, batchesWithEnrollment];
    } catch (e) {
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async addStudentToBootcamp(
    bootcampId: number,
    batchId: number,
    users_data: any[],
    roleName: string[],
    orgId: number,
  ) {
    try {
      var a = 0,
        b = 0,
        c = 0,
        d = 0,
        e = 0;
      let enrollments = [];
      let bootcampData = await db
        .select()
        .from(zuvyBootcamps)
        .where(sql`${zuvyBootcamps.id} = ${bootcampId}`);
      if (bootcampData.length === 0) {
        return [
          { status: 'error', message: 'Bootcamp not found', code: 404 },
          null,
        ];
      }
      var batch;
      if (batchId) {
        batch = await db
          .select()
          .from(zuvyBatches)
          .where(
            sql`${zuvyBatches.id} = ${batchId} AND ${zuvyBatches.bootcampId} = ${bootcampId}`,
          );
        if (batch.length === 0) {
          return [
            { status: 'error', message: 'Batch not found', code: 404 },
            null,
          ];
        }

        let totalstudents = await db
          .select()
          .from(zuvyBatchEnrollments)
          .where(sql`${zuvyBatchEnrollments.batchId} = ${batchId}`);

        if (totalstudents.length + users_data.length > batch[0].capEnrollment) {
          return [
            {
              status: 'error',
              message: 'The maximum capacity for the batch has been reached',
              code: 400,
            },
            null,
          ];
        }
      }

      if (!Array.isArray(users_data) || users_data.length === 0) {
        return [
          {
            status: 'error',
            code: 400,
            message:
              'The student list is empty. Add student to enroll in the course',
          },
        ];
      }

      if (users_data.length == 1) {
        const resolved = await this.findStudentForEnrollment(users_data[0]);
        if (resolved.error) {
          return [
            { status: 'error', message: resolved.error, code: 400 },
            null,
          ];
        }
        let userData = resolved.user ? [resolved.user] : [];
        if (userData.length >= 1) {
          // Update name if different
          if (users_data[0].name && userData[0].name !== users_data[0].name) {
            await db
              .update(users)
              // .set({ name: users_data[0].name })
              .set({
                name:
                  users_data[0]['name'].charAt(0).toUpperCase() +
                  users_data[0]['name'].slice(1),
              })
              .where(eq(users.id, userData[0].id));
          }
        }
        if (userData.length >= 1 && batchId) {
          let enrollUser = await db
            .select()
            .from(zuvyBatchEnrollments)
            .where(
              sql`${zuvyBatchEnrollments.userId} = ${userData[0].id} and ${zuvyBatchEnrollments.batchId} = ${batchId}`,
            );
          if (enrollUser.length != 0) {
            return [
              {
                status: 'error',
                message: 'The user is already enrolled in this batch.',
                code: 407,
              },
              null,
            ];
          }
        } else if (userData.length >= 1 && bootcampId) {
          let enrollUser = await db
            .select()
            .from(zuvyBatchEnrollments)
            .where(
              sql`${zuvyBatchEnrollments.userId} = ${userData[0].id} and ${zuvyBatchEnrollments.bootcampId} = ${bootcampId} `,
            );
          if (enrollUser.length != 0) {
            return [
              {
                status: 'error',
                message: 'The user is already enrolled in this bootcamp.',
                code: 407,
              },
              null,
            ];
          }
        }
      }

      let report = [];
      let userReport = [];
      for (let i = 0; i < users_data.length; i++) {
        let newUser = {};
        newUser['bootcamp_id'] = bootcampId;

        if (!isNaN(batchId)) {
          newUser['batch_id'] = batchId;
        }
        newUser['email'] = users_data[i]['email'];
        // newUser['name'] = users_data[i]['name'];
        newUser['name'] = users_data[i]['name']
          ? users_data[i]['name'].charAt(0).toUpperCase() +
            users_data[i]['name'].slice(1)
          : users_data[i]['name'];

        let enroling;
        const resolved = await this.findStudentForEnrollment(users_data[i]);
        if (resolved.error) {
          e += 1;
          userReport.push({
            email: users_data[i]['email'] ?? null,
            studentId: users_data[i]['studentId'] ?? null,
            message: resolved.error,
          });
          continue;
        }
        let userInfo = resolved.user ? [resolved.user] : [];
        const studentId = resolved.studentId;
        if (userInfo.length > 0) {
          // Update name if different
          if (
            users_data[i]['name'] &&
            userInfo[0].name !== users_data[i]['name']
          ) {
            await db
              .update(users)
              // .set({ name: users_data[i]['name'] })
              .set({
                name:
                  users_data[i]['name'].charAt(0).toUpperCase() +
                  users_data[i]['name'].slice(1),
              })
              .where(eq(users.id, userInfo[0].id));
          }
        }
        if (userInfo.length === 0) {
          userInfo = await db.insert(users).values(newUser).returning();
          c += 1;
          const now = new Date();
          enroling = {
            userId: userInfo[0].id,
            bootcampId,
            enrolledDate: now,
            lastActiveDate: now,
            status: 'active',
          };
          if (batchId) {
            enroling['batchId'] = batchId;
          }
          userReport.push({
            email: userInfo[0].email,
            studentId,
            message: `enrolled successfully`,
          });
          enrollments.push(enroling);
        } else if (userInfo.length > 0) {
          let userEnrolled = await db
            .select()
            .from(zuvyBatchEnrollments)
            .where(
              sql`${
                zuvyBatchEnrollments.userId
              } = ${BigInt(userInfo[0].id)} AND ${
                zuvyBatchEnrollments.bootcampId
              } = ${bootcampId}`,
            );
          if (
            userEnrolled.length > 0 &&
            !isNaN(batchId) &&
            (userEnrolled[0].batchId == null ||
              userEnrolled[0].batchId != batchId)
          ) {
            let updateEnrol = await db
              .update(zuvyBatchEnrollments)
              .set({ batchId })
              .where(
                sql`${
                  zuvyBatchEnrollments.userId
                } = ${BigInt(userInfo[0].id)} AND ${
                  zuvyBatchEnrollments.bootcampId
                } = ${bootcampId}`,
              )
              .returning();
            if (updateEnrol.length !== 0) {
              a += 1;
              userReport.push({
                email: userInfo[0].email,
                studentId,
                message: `The student has been assigned to ${batch[0].name}`,
              });
              continue;
            }
            continue;
          } else if (
            userEnrolled.length > 0 &&
            !isNaN(batchId) &&
            userEnrolled[0].batchId == batchId
          ) {
            d += 1;
            userReport.push({
              email: userInfo[0].email,
              studentId,
              message: `The student has been already assigned to ${batch[0].name}`,
            });
          } else if (userEnrolled.length > 0 && isNaN(batchId)) {
            b += 1;
            userReport.push({
              email: userInfo[0].email,
              studentId,
              message: `The students have been already enrolled!!!`,
            });
          } else if (userEnrolled.length == 0) {
            c += 1;
            const now = new Date();
            enroling = {
              userId: userInfo[0].id,
              bootcampId,
              enrolledDate: now,
              lastActiveDate: now,
              status: 'active',
            };
            if (batchId) {
              enroling['batchId'] = batchId;
            }
            userReport.push({
              email: userInfo[0].email,
              studentId,
              message: `enrolled successfully`,
            });
            enrollments.push(enroling);
          }
        }
      }

      let students_enrolled;
      if (enrollments.length > 0) {
        students_enrolled = await db
          .insert(zuvyBatchEnrollments)
          .values(enrollments)
          .returning();
        if (students_enrolled.length === 0) {
          return [
            { status: 'error', message: 'Error enrolling students', code: 407 },
            null,
          ];
        }
      }

      let messageParts = [];

      if (c > 0) {
        messageParts.push(`${c} students successfully enrolled`);
      }

      if (b > 0) {
        messageParts.push(`${b} students has been already enrolled`);
      }

      if (a > 0) {
        messageParts.push(`${a} students has been assigned to the batch`);
      }
      if (d > 0) {
        messageParts.push(
          `${d} students has been already enrolled in this particular batch`,
        );
      }

      if (e > 0) {
        messageParts.push(`${e} students could not be enrolled`);
      }

      let message = messageParts.join(' & ');
      const targetePermission = [
        ResourceList.student.read,
        ResourceList.student.create,
        ResourceList.student.edit,
        ResourceList.student.delete,
      ];
      const grantedPermissions = await this.rbacService.getAllPermissions(
        roleName,
        targetePermission,
        orgId,
      );

      return [
        null,
        {
          status: 'success',
          code: 200,
          message: message,
          students_enrolled: userReport,
          descriptionPrefix: 'the student',
          bootcampName: bootcampData[0]?.name || '',
          ...grantedPermissions,
        },
      ];
    } catch (e) {
      log(`error: ${e.message}`);
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  /**
   * Finds the existing account for an enrolment row. A row may carry an
   * email, a Student ID, or both:
   * - email only: matched by email (user is null if it doesn't exist yet,
   *   so the caller creates one, as before).
   * - Student ID only: matched by Student ID; it must exist, since a
   *   Student ID account can't be created without a password.
   * - both: each is looked up, and they must not point at two different
   *   accounts, so the same student never ends up with two records. If
   *   the email is new and the Student ID account has no email yet, the
   *   email is saved on that account (so it is found by email from then
   *   on, and gets class invites). Its current session ends, because the
   *   JWT middleware matches tokens on email; Student ID login still works.
   */
  private async findStudentForEnrollment(student: {
    email?: string;
    studentId?: string;
  }): Promise<{
    user: typeof users.$inferSelect | null;
    studentId: string | null;
    error?: string;
  }> {
    const email = student.email?.trim() || null;
    const studentId = student.studentId?.trim() || null;
    if (!email && !studentId) {
      return {
        user: null,
        studentId: null,
        error: 'Either email or studentId is required',
      };
    }

    const [byEmail] = email
      ? await db.select().from(users).where(eq(users.email, email)).limit(1)
      : [];

    let byStudentId: typeof users.$inferSelect | undefined;
    if (studentId) {
      [byStudentId] = (
        await db
          .select({ user: users })
          .from(zuvyStudentCredentials)
          .innerJoin(users, eq(users.id, zuvyStudentCredentials.userId))
          .where(eq(zuvyStudentCredentials.studentId, studentId))
          .limit(1)
      ).map((r) => r.user);
      if (!byStudentId) {
        return {
          user: null,
          studentId: null,
          error: `Student ID ${studentId} not found`,
        };
      }
    }

    if (byEmail && byStudentId && byEmail.id !== byStudentId.id) {
      return {
        user: null,
        studentId: null,
        error: `Email ${email} and Student ID ${studentId} belong to different students`,
      };
    }

    if (email && !byEmail && byStudentId) {
      if (byStudentId.email) {
        return {
          user: null,
          studentId: null,
          error: `Student ID ${studentId} is registered with a different email`,
        };
      }
      const [updated] = await db
        .update(users)
        .set({ email })
        .where(and(eq(users.id, byStudentId.id), isNull(users.email)))
        .returning();
      // Null only if another request set an email in the meantime.
      if (!updated) {
        return {
          user: null,
          studentId: null,
          error: `Student ID ${studentId} is registered with a different email`,
        };
      }
      return { user: updated, studentId };
    }

    const user = byEmail ?? byStudentId ?? null;
    if (!user) return { user: null, studentId: null };
    if (studentId) return { user, studentId };
    // Matched by email: report its Student ID too, if it has one.
    const ids = await getStudentIdsByUserId([user.id]);
    return { user, studentId: ids.get(String(user.id)) ?? null };
  }

  async BootcampOrBatchEnrollments(
    batch_id: number,
    bootcamp_id: number,
    user_id = null,
  ) {
    let queryString;

    if (user_id && batch_id && bootcamp_id) {
      queryString = sql`${zuvyBatchEnrollments.bootcampId} = ${bootcamp_id} and ${zuvyBatchEnrollments.batchId} = ${batch_id} and ${zuvyBatchEnrollments.userId} = ${user_id}`;
    } else if (bootcamp_id && batch_id) {
      queryString = sql`${zuvyBatchEnrollments.bootcampId} = ${bootcamp_id} and ${zuvyBatchEnrollments.batchId} = ${batch_id}`;
    } else {
      queryString = sql`${zuvyBatchEnrollments.bootcampId} = ${bootcamp_id}`;
    }
    return queryString;
  }

  async getStudentsInABootcamp(
    roleName,
    bootcampId,
    batchId,
    searchTerm: string | bigint = '',
    limit: number,
    offset: number,
    enrolledDate?: string,
    lastActiveDate?: string,
    status?: string,
    attendance?: number,
    orderBy?: string,
    orderDirection?: string,
    instructorId?: number, // Add instructor ID parameter
    orgId?: number,
    careerStatus?: string,
    skills?: string,
    education?: string,
    openToRemote?: boolean,
  ) {
    try {
      const batchIdNum = Number.isFinite(Number(batchId))
        ? Number(batchId)
        : undefined;
      const limitNum = Number.isFinite(Number(limit))
        ? Number(limit)
        : undefined;
      const offsetNum = Number.isFinite(Number(offset))
        ? Number(offset)
        : undefined;
      const attendanceNum = Number.isFinite(Number(attendance))
        ? Number(attendance)
        : undefined;

      const batchFilter =
        batchIdNum !== undefined
          ? eq(zuvyBatchEnrollments.batchId, batchIdNum)
          : undefined;
      // KNOWN LIMITATION: this filters/sorts against the cached
      // zuvy_batch_enrollments.attendance column (needed here because it
      // must apply across the whole roster before pagination — computing
      // live attendance for every matching student up front would be much
      // more expensive). Further down, the value actually *displayed* for
      // the page returned is overwritten with a freshly computed live
      // percentage. Because the cache can lag the live value by however
      // long it's been since the batch was last recomputed, a student can
      // display a percentage that would technically place them on the
      // other side of `attendanceFilter`, or appear out of order relative
      // to the live numbers shown on the same page. Real fix is one of:
      // (a) compute live attendance for the whole filtered set before
      // sorting/filtering (expensive), or (b) shorten the cache-refresh
      // interval so the drift window is small enough not to matter in
      // practice. No action taken here beyond documenting it — picking
      // between (a)/(b) is a product/cost tradeoff, not a code fix.
      const attendanceFilter =
        attendanceNum !== undefined
          ? eq(zuvyBatchEnrollments.attendance, attendanceNum)
          : undefined;
      const searchFilter =
        searchTerm && typeof searchTerm === 'string' && searchTerm.trim() !== ''
          ? sql`(LOWER(${users.name}) LIKE ${searchTerm.toLowerCase()} || '%' OR LOWER(${users.email}) LIKE ${searchTerm.toLowerCase()} || '%' OR LOWER(${zuvyStudentCredentials.studentId}) LIKE ${searchTerm.toLowerCase()} || '%')`
          : undefined;
      const enrolledDateFilter = enrolledDate
        ? sql`DATE(${zuvyBatchEnrollments.enrolledDate}) = ${enrolledDate}`
        : undefined;
      const lastActiveDateFilter = lastActiveDate
        ? sql`DATE(${zuvyBatchEnrollments.lastActiveDate}) = ${lastActiveDate}`
        : undefined;

      const statusFilter = status
        ? eq(zuvyBatchEnrollments.status, status)
        : undefined;
      const careerStatusFilter = careerStatus?.trim()
        ? ilike(zuvyLearnersCompleteProfile.currentStatus, careerStatus.trim())
        : undefined;

      const skillsTrimmed = skills?.trim();
      const skillsFilter = skillsTrimmed
        ? arrayContains(zuvyLearnersCompleteProfile.technicalSkills, [
            skillsTrimmed,
          ])
        : undefined;
      const parsedYear = parseInt(education?.trim() || '', 10);
      const educationFilter =
        !isNaN(parsedYear) && parsedYear >= 1000 && parsedYear <= 9999
          ? eq(zuvyLearnersCompleteProfile.graduationYear, parsedYear)
          : undefined;
      const openToRemoteFilter =
        openToRemote === undefined
          ? undefined
          : eq(zuvyLearnersCompleteProfile.openToRemote, openToRemote);

      // Normalize roleName for comparison (handle case sensitivity and whitespace)
      const normalizedRoleName =
        typeof roleName[0] === 'string' ? roleName[0].toLowerCase().trim() : '';

      const isInstructor = normalizedRoleName === 'instructor';

      // Determine order field and direction
      // console.log(enrolledDate, 'enrollData');
      let orderField;
      switch (orderBy) {
        case 'submittedDate':
          orderField = zuvyBatchEnrollments.enrolledDate;
          break;
        case 'percentage':
          orderField = zuvyBootcampTracking.progress;
          break;
        case 'name':
          orderField = users.name;
          break;
        case 'email':
          orderField = users.email;
          break;
        default:
          orderField = users.name;
      }
      const direction =
        orderDirection === 'desc' ? desc(orderField) : asc(orderField);

      // Build the where condition to include instructor filter if needed
      const instructorBatchFilter =
        isInstructor && instructorId
          ? eq(zuvyBatches.instructorId, instructorId)
          : undefined;

      const whereClause = and(
        eq(zuvyBatchEnrollments.bootcampId, bootcampId),
        batchFilter,
        searchFilter,
        enrolledDateFilter,
        lastActiveDateFilter,
        statusFilter,
        attendanceFilter,
        instructorBatchFilter, // Add instructor filter to WHERE clause
        careerStatusFilter,
        skillsFilter,
        educationFilter,
        openToRemoteFilter,
      );

      const hasPagination =
        Number.isFinite(limitNum) && Number.isFinite(offsetNum);

      // Count against the same filters/joins as the main query, but without
      // zuvyBootcampTracking (not referenced by any filter) — avoids
      // fetching every matching row just to read mapData.length, which
      // previously meant loading the entire filtered roster into memory on
      // every page load regardless of page size.
      const countResult = await db
        .select({ count: sql<number>`cast(count(*) as int)` })
        .from(zuvyBatchEnrollments)
        .leftJoin(users, eq(zuvyBatchEnrollments.userId, users.id))
        .leftJoin(zuvyBatches, eq(zuvyBatchEnrollments.batchId, zuvyBatches.id))
        .leftJoin(
          zuvyLearnersCompleteProfile,
          eq(zuvyBatchEnrollments.userId, zuvyLearnersCompleteProfile.userId),
        )
        .leftJoin(
          zuvyStudentCredentials,
          eq(zuvyBatchEnrollments.userId, zuvyStudentCredentials.userId),
        )
        .where(whereClause);
      const totalNumberOfStudents = countResult[0]?.count ?? 0;

      const baseQuery = db
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          studentId: zuvyStudentCredentials.studentId,
          profilePicture: users.profilePicture,
          bootcampId: zuvyBatchEnrollments.bootcampId,
          attendance: zuvyBatchEnrollments.attendance,
          enrolledDate: zuvyBatchEnrollments.enrolledDate,
          lastActiveDate: zuvyBatchEnrollments.lastActiveDate,
          status: zuvyBatchEnrollments.status,
          batchName: zuvyBatches.name,
          batchId: zuvyBatches.id,
          progress: zuvyBootcampTracking.progress,
          zuvyBootcampTrackingId: zuvyBootcampTracking.id,
          zuvyBatchEnrollmentsId: zuvyBatchEnrollments.id,
          careerStatus: zuvyLearnersCompleteProfile.currentStatus,
          skills: zuvyLearnersCompleteProfile.technicalSkills,
          education: zuvyLearnersCompleteProfile.graduationYear,
          graduationMonth: zuvyLearnersCompleteProfile.graduationMonth,
          graduationYear: zuvyLearnersCompleteProfile.graduationYear,
          openToRemote: zuvyLearnersCompleteProfile.openToRemote,
        })
        .from(zuvyBatchEnrollments)
        .leftJoin(users, eq(zuvyBatchEnrollments.userId, users.id))
        .leftJoin(zuvyBatches, eq(zuvyBatchEnrollments.batchId, zuvyBatches.id))
        // Complete profile has a unique user_id, and skills are filtered with
        // EXISTS above; neither can multiply the enrolled-student rows.
        .leftJoin(
          zuvyLearnersCompleteProfile,
          eq(zuvyBatchEnrollments.userId, zuvyLearnersCompleteProfile.userId),
        )
        // user_id is unique on credentials, so this can't multiply rows either.
        .leftJoin(
          zuvyStudentCredentials,
          eq(zuvyBatchEnrollments.userId, zuvyStudentCredentials.userId),
        )
        .leftJoin(
          zuvyBootcampTracking,
          and(
            eq(zuvyBootcampTracking.userId, zuvyBatchEnrollments.userId),
            eq(
              zuvyBootcampTracking.bootcampId,
              zuvyBatchEnrollments.bootcampId,
            ),
          ),
        )
        .where(whereClause)
        // Secondary sort key: without it, rows tying on `direction` (e.g.
        // several students with the same name/progress/attendance) have no
        // guaranteed order across pages — Postgres can return them in a
        // different relative order per query, so a student can shuffle
        // between pages or be skipped/duplicated as offset changes.
        .orderBy(direction, asc(zuvyBatchEnrollments.id));

      const studentsInfo = hasPagination
        ? await baseQuery.limit(limitNum).offset(offsetNum)
        : await baseQuery;

      // The `attendance` column above is a periodically-refreshed cache
      // (zuvy_batch_enrollments.attendance) — used here only to power the
      // attendanceFilter/orderBy('percentage') query above, which need a
      // DB-level value across the *whole* filtered roster. It can lag
      // reality by however long it's been since the batch was last
      // recomputed. For the page actually being returned, replace it with a
      // live value computed the same way the per-student report does
      // (AttendanceCalculationService), so what's displayed is always
      // correct regardless of cache freshness. Batched per distinct
      // batchId on this page (not per student), so cost stays bounded by
      // how many different batches are represented on one page, not by
      // page size.
      const batchIdsOnPage = Array.from(
        new Set(
          studentsInfo
            .map((item) => item.batchId)
            .filter((id): id is number => id != null),
        ),
      );
      const liveAttendanceByBatch = new Map<
        number,
        { sessions: any[]; map: Map<number, Map<number, any>> }
      >();
      await Promise.all(
        batchIdsOnPage.map(async (bId) => {
          const sessions =
            await this.attendanceCalc.getCompletedSessionsForBatch(bId);
          const map = await this.attendanceCalc.getUnifiedAttendanceMap(
            sessions,
            { batchId: bId },
          );
          liveAttendanceByBatch.set(bId, { sessions, map });
        }),
      );

      // For each student, fetch their attendance records
      const modifiedStudentInfo = await Promise.all(
        studentsInfo.map(async (item) => {
          const live =
            item.batchId != null
              ? liveAttendanceByBatch.get(item.batchId)
              : undefined;
          const liveAttendance = live
            ? this.attendanceCalc.aggregateForUser(
                live.sessions,
                live.map,
                Number(item.userId),
              ).attendancePercentage
            : item.attendance;

          return {
            ...item,
            userId: Number(item.userId),
            studentId: item.studentId ?? null,
            attendance: liveAttendance,
            batchName: item.batchId != null ? item.batchName : 'unassigned',
            progress: item.progress != null ? item.progress : 0,
            enrolledDate: item.enrolledDate
              ? new Date(String(item.enrolledDate)).toISOString()
              : null,
            lastActiveDate: item.lastActiveDate
              ? new Date(String(item.lastActiveDate)).toISOString()
              : null,
            status: item.status || null,
            zuvyBatchEnrollmentsId: item.zuvyBatchEnrollmentsId || null,
            zuvyBootcampTrackingId: item.zuvyBootcampTrackingId || null,
            careerStatus: item.careerStatus ?? [],
            skills: item.skills ?? [],
            education: item.education != null ? String(item.education) : null,
            graduationDate: formatGraduationDate(
              item.graduationMonth,
              item.graduationYear,
            ),
            openToRemote: item.openToRemote ?? false,
          };
        }),
      );
      const dropdownOptions = await this.getStudentDropdownOptions(
        bootcampId,
        batchId,
        roleName,
        instructorId,
      );
      const currentPage = hasPagination
        ? Math.floor(offsetNum / limitNum) + 1
        : 1;
      const totalPages =
        Number.isFinite(limitNum) && limitNum > 0
          ? Math.ceil(totalNumberOfStudents / limitNum)
          : 1;

      const targetPermissions = [
        ResourceList.student.read,
        ResourceList.student.create,
        ResourceList.student.edit,
        ResourceList.student.delete,
      ];
      const grantedPermissions =
        await this.rbacAllocPermsService.getAllPermissions(
          roleName,
          targetPermissions,
          orgId,
        );

      return {
        status: 'success',
        code: 200,
        modifiedStudentInfo,
        dropdownOptions,
        totalNumberOfStudents,
        currentPage,
        totalPages,
        ...grantedPermissions,
      };
    } catch (err) {
      throw err;
    }
  }

  async getStudentProgressBy(userId: number, bootcampId: number) {
    try {
      let bootcampData = await db
        .select()
        .from(zuvyBootcamps)
        .where(sql`${zuvyBootcamps.id} = ${bootcampId}`);
      if (bootcampData.length === 0) {
        return [
          { status: 'error', message: 'Bootcamp not found', code: 404 },
          null,
        ];
      }
      let progressInfo = await db
        .select()
        .from(zuvyBootcampTracking)
        .where(
          sql`${zuvyBootcampTracking.userId}= ${userId} and ${zuvyBootcampTracking.bootcampId} = ${bootcampId}`,
        );
      let batchInfo = await db
        .select()
        .from(zuvyBatchEnrollments)
        .where(
          sql`${zuvyBatchEnrollments.userId}= ${userId} and ${zuvyBatchEnrollments.bootcampId} = ${bootcampId}`,
        );

      if (batchInfo.length > 0) {
        let batch = await db
          .select()
          .from(zuvyBatches)
          .where(sql`${zuvyBatches.id} = ${batchInfo[0].batchId}`);
        let user = await db
          .select()
          .from(users)
          .where(sql`${users.id} = ${batch[0].instructorId}`);
        if (user.length > 0) {
          return [
            null,
            {
              status: 'success',
              info: {
                progress: progressInfo[0]?.progress || 0,
                bootcamp_id: bootcampData[0].id,
                bootcamp_name: bootcampData[0].name,
                instructor_name: user[0].name,
                instructor_profile_picture: user[0].profilePicture,
              },
              code: 200,
            },
          ];
        }
      }

      return [
        { status: 'error', message: 'No progress found', code: 404 },
        null,
      ];
    } catch (e) {
      return [{ status: 'error', message: e.message, code: 500 }, null];
    }
  }

  async updateUserDetails(
    userId: number,
    editUserDetailsDto: editUserDetailsDto,
  ): Promise<[any, any]> {
    try {
      // Validate user existence in the users table
      const userExists = await db
        .select({ id: users.id, email: users.email, name: users.name })
        .from(users)
        .where(eq(users.id, BigInt(userId)))
        .limit(1);

      if (!userExists.length) {
        return [
          { message: 'User not found', statusCode: STATUS_CODES.NOT_FOUND },
          null,
        ];
      }

      // Check if no fields are provided to update
      if (!editUserDetailsDto.name && !editUserDetailsDto.email) {
        return [
          {
            message: 'No fields to update',
            statusCode: STATUS_CODES.BAD_REQUEST,
          },
          null,
        ];
      }

      // Prepare update data
      const updateData: {
        name?: string;
        email?: string;
        googleUserId?: string;
      } = {};

      if (editUserDetailsDto.name) {
        updateData.name = editUserDetailsDto.name;
      }
      if (editUserDetailsDto.email) {
        updateData.email = editUserDetailsDto.email;
        if (editUserDetailsDto.email !== userExists[0].email) {
          updateData.googleUserId = null;
        }
      }

      // Update user details in the users table
      const updatedUser = await db
        .update(users)
        .set(updateData)
        .where(eq(users.id, BigInt(userId)))
        .returning({
          id: users.id,
          name: users.name,
          email: users.email,
        });

      if (!updatedUser.length) {
        return [
          {
            message: 'Failed to update user details',
            statusCode: STATUS_CODES.INTERNAL_SERVER_ERROR,
          },
          null,
        ];
      }

      // Convert BigInt to number
      const userData = {
        ...updatedUser[0],
        id: Number(updatedUser[0].id),
      };

      // If enrollment update provided, support both old nested shape (enrollment + bootcampId)
      // and the new flat shape (status, batchId, bootcampId). We try to locate the
      // enrollment by the most specific identifier available (batchId > bootcampId)
      // and then apply status / batch changes as requested.
      // Cast DTO to any for optional/legacy fields that may not be present in type
      const dtoAny = editUserDetailsDto as any;

      if (
        dtoAny.enrollment ||
        dtoAny.bootcampId ||
        dtoAny.status ||
        dtoAny.batchId
      ) {
        try {
          // Build enrollment filter
          let enrollmentFilter: any = null;

          if (dtoAny.enrollment && dtoAny.enrollment.bootcampId) {
            enrollmentFilter = sql`${zuvyBatchEnrollments.userId} = ${BigInt(userId)} AND ${zuvyBatchEnrollments.bootcampId} = ${dtoAny.enrollment.bootcampId}`;
          } else if (
            dtoAny.batchId !== undefined &&
            dtoAny.batchId !== null &&
            dtoAny.batchId !== ''
          ) {
            // match by batchId when provided in the flat payload
            enrollmentFilter = sql`${zuvyBatchEnrollments.userId} = ${BigInt(userId)} AND ${zuvyBatchEnrollments.batchId} = ${BigInt(dtoAny.batchId)}`;
          } else if (
            dtoAny.bootcampId !== undefined &&
            dtoAny.bootcampId !== null &&
            dtoAny.bootcampId !== ''
          ) {
            enrollmentFilter = sql`${zuvyBatchEnrollments.userId} = ${BigInt(userId)} AND ${zuvyBatchEnrollments.bootcampId} = ${dtoAny.bootcampId}`;
          }

          if (!enrollmentFilter) {
            // Nothing to identify an enrollment; skip enrollment update silently
          } else {
            const enrollmentRows = await db
              .select()
              .from(zuvyBatchEnrollments)
              .where(enrollmentFilter)
              .limit(1);
            if (!enrollmentRows.length) {
              // Enrollment not found; return a 404-like response in the payloads
              return [
                {
                  message:
                    'User updated but enrollment not found for provided identifier',
                  statusCode: STATUS_CODES.NOT_FOUND,
                  data: userData,
                },
                null,
              ];
            }

            const enrollmentUpdateData: any = {};
            // status can be provided either as top-level `status` or inside `enrollment.status`
            const statusVal = dtoAny.status ?? dtoAny.enrollment?.status;
            if (statusVal) {
              enrollmentUpdateData.status = statusVal;
            }

            // Allow changing batch assignment when a new batchId is provided (flat payload)
            if (
              dtoAny.batchId !== undefined &&
              dtoAny.batchId !== null &&
              dtoAny.batchId !== ''
            ) {
              const currentBatchId = enrollmentRows[0].batchId;
              if (Number(currentBatchId) !== Number(dtoAny.batchId)) {
                enrollmentUpdateData.batchId = BigInt(dtoAny.batchId);
              }
            }

            if (Object.keys(enrollmentUpdateData).length > 0) {
              await db
                .update(zuvyBatchEnrollments)
                .set(enrollmentUpdateData)
                .where(enrollmentFilter)
                .returning();
            }
          }
        } catch (err) {
          return [
            {
              message: 'Failed to update enrollment: ' + err.message,
              statusCode: STATUS_CODES.BAD_REQUEST,
            },
            null,
          ];
        }
      }

      return [
        null,
        {
          message: 'User details updated successfully',
          statusCode: STATUS_CODES.OK,
          data: userData,
          before: { name: userExists[0].name, email: userExists[0].email },
        },
      ];
    } catch (err) {
      return [
        { message: err.message, statusCode: STATUS_CODES.BAD_REQUEST },
        null,
      ];
    }
  }

  async getUserPermissionsForMultipleResources(userId: bigint, orgId: number) {
    try {
      const result =
        await this.rbacService.getUserPermissionsForMultipleResources(
          userId,
          orgId,
        );
      return [null, result];
    } catch (err) {
      return [err, null];
    }
  }

  async processAttendanceRecords(bootcampId: number) {
    try {
      let totalSessionsProcessed = 0;
      let totalSessionsWithAttendance = 0;
      let totalPresentStudents = 0;
      let totalEnrollmentsUpdated = 0;

      // Step 1: Fetch all sessions for the bootcamp
      const sessions = await db
        .select({
          id: zuvySessions.id,
          name: zuvySessions.title,
          meetingId: zuvySessions.meetingId,
        })
        .from(zuvySessions)
        .where(eq(zuvySessions.bootcampId, bootcampId));

      totalSessionsProcessed = sessions.length;
      Logger.log(
        `Found ${sessions.length} sessions for bootcamp_id = ${bootcampId}`,
      );

      // Step 2: Reset all attendance counts
      await db
        .update(zuvyBatchEnrollments)
        .set({ attendance: 0 })
        .where(eq(zuvyBatchEnrollments.bootcampId, bootcampId));

      const attendanceMap = new Map<number, number>(); // userId -> attendance count

      // Step 3: Process each session
      for (const session of sessions) {
        const attendanceRecords = await db
          .select({ attendance: zuvyStudentAttendance.attendance })
          .from(zuvyStudentAttendance)
          .where(eq(zuvyStudentAttendance.meetingId, session.meetingId));

        if (!attendanceRecords.length) {
          Logger.log(
            `No attendance records for session ID: ${session.id}, meeting ID: ${session.meetingId}`,
          );
          continue;
        }

        let sessionHasAttendance = false;

        for (const record of attendanceRecords) {
          let attendanceData;
          if (typeof record.attendance === 'object') {
            attendanceData = record.attendance;
          } else {
            try {
              attendanceData = JSON.parse(record.attendance as any);
            } catch (error) {
              Logger.error('Error parsing attendance data:', error);
              continue;
            }
          }

          if (!Array.isArray(attendanceData)) continue;

          for (const student of attendanceData) {
            if (!student.email?.trim() || student.attendance !== 'present')
              continue;

            sessionHasAttendance = true;
            totalPresentStudents++;

            const userRecords = await db
              .select({ id: users.id })
              .from(users)
              .where(eq(users.email, student.email.trim().toLowerCase()));

            if (!userRecords.length) {
              Logger.log(`No user found with email: ${student.email}`);
              continue;
            }

            const userId = Number(userRecords[0].id);

            // Confirm enrollment exists
            const enrollment = await db
              .select()
              .from(zuvyBatchEnrollments)
              .where(
                and(
                  eq(zuvyBatchEnrollments.userId, BigInt(userId)),
                  eq(zuvyBatchEnrollments.bootcampId, bootcampId),
                ),
              );

            if (!enrollment.length) {
              Logger.log(
                `No enrollment found for user ID: ${userId} in bootcamp ID: ${bootcampId}`,
              );
              continue;
            }

            // Count this attendance
            attendanceMap.set(userId, (attendanceMap.get(userId) || 0) + 1);
          }
        }

        if (sessionHasAttendance) {
          totalSessionsWithAttendance++;
        }
      }

      // Step 4: Apply batch updates per user
      for (const [userId, count] of attendanceMap.entries()) {
        await db
          .update(zuvyBatchEnrollments)
          .set({ attendance: count })
          .where(
            and(
              eq(zuvyBatchEnrollments.userId, BigInt(userId)),
              eq(zuvyBatchEnrollments.bootcampId, bootcampId),
            ),
          );
        totalEnrollmentsUpdated++;
      }

      return [
        null,
        {
          totalSessionsProcessed,
          totalSessionsWithAttendance,
          totalPresentStudents,
          totalEnrollmentsUpdated,
          message: 'Attendance processing completed successfully',
        },
      ];
    } catch (err) {
      return [err, null];
    }
  }

  async markAttendance(attendanceMarkDto: any) {
    try {
      if (!Array.isArray(attendanceMarkDto)) {
        attendanceMarkDto = [attendanceMarkDto];
      }
      const results = [];
      for (const record of attendanceMarkDto) {
        const { sessionId, userId, status, duration } = record;

        // Validate session exists and get bootcampId
        const sessions = await db
          .select({ id: zuvySessions.id, bootcampId: zuvySessions.bootcampId })
          .from(zuvySessions)
          .where(eq(zuvySessions.id, sessionId));
        if (!sessions.length) {
          results.push({
            userId,
            sessionId,
            error: 'Session not found',
            code: 404,
          });
          continue;
        }
        const bootcampId = sessions[0].bootcampId;

        // Upsert into zuvyStudentAttendanceRecords
        const existing = await db
          .select()
          .from(zuvyStudentAttendanceRecords)
          .where(
            sql`${zuvyStudentAttendanceRecords.sessionId} = ${sessionId} AND ${zuvyStudentAttendanceRecords.userId} = ${userId}`,
          )
          .limit(1);

        if (existing.length) {
          await db
            .update(zuvyStudentAttendanceRecords)
            .set({ status, duration } as any)
            .where(
              sql`${zuvyStudentAttendanceRecords.sessionId} = ${sessionId} AND ${zuvyStudentAttendanceRecords.userId} = ${userId}`,
            );
        } else {
          await db
            .insert(zuvyStudentAttendanceRecords)
            .values({ sessionId, userId, status, duration } as any)
            .returning();
        }

        // Recompute aggregate attendance for this user's enrollment in the bootcamp
        const presentCountQuery = await db
          .select({
            count: sql<number>`cast(count(${zuvyStudentAttendanceRecords.id}) as int)`,
          })
          .from(zuvyStudentAttendanceRecords)
          .leftJoin(
            zuvySessions,
            eq(zuvyStudentAttendanceRecords.sessionId, zuvySessions.id),
          )
          .where(
            sql`${zuvyStudentAttendanceRecords.userId} = ${userId} AND ${zuvySessions.bootcampId} = ${bootcampId} AND ${zuvyStudentAttendanceRecords.status} = 'present'`,
          );

        const presentCount = presentCountQuery[0]?.count || 0;

        // Update zuvyBatchEnrollments.attendance for this user's enrollments in this bootcamp
        await db
          .update(zuvyBatchEnrollments)
          .set({ attendance: presentCount })
          .where(
            sql`${zuvyBatchEnrollments.userId} = ${BigInt(userId)} AND ${zuvyBatchEnrollments.bootcampId} = ${bootcampId}`,
          );

        results.push({
          userId,
          sessionId,
          message: 'Attendance marked successfully',
          code: 200,
          attendance: presentCount,
        });
      }
      return [null, results];
    } catch (err) {
      return [{ status: 'error', message: err.message, code: 500 }, null];
    }
  }

  async markStudentAttendance(
    bootcampId: number,
    sessionId: number,
    userId: number,
    status: string,
  ) {
    try {
      const user = await db
        .select({
          id: users.id,
          email: users.email,
          name: users.name,
        })

        .from(users)
        .where(and(eq(users.id, BigInt(userId))));

      if (!user.length) {
        return {
          status: 'error',
          message: 'User not found',
          code: 404,
        };
      }

      // Validate session exists and belongs to the bootcamp
      const sessions = await db
        .select({
          id: zuvySessions.id,
          bootcampId: zuvySessions.bootcampId,
          batchId: zuvySessions.batchId,
          meetingId: zuvySessions.meetingId,
          title: zuvySessions.title,
        })
        .from(zuvySessions)
        .where(
          and(
            eq(zuvySessions.id, sessionId),
            eq(zuvySessions.bootcampId, bootcampId),
          ),
        );

      if (!sessions.length) {
        return {
          status: 'error',
          message:
            'Session not found or does not belong to the specified bootcamp',
          code: 404,
        };
      }

      const session = sessions[0];

      // Validate user is enrolled in the bootcamp
      const enrollment = await db
        .select()
        .from(zuvyBatchEnrollments)
        .where(
          and(
            eq(zuvyBatchEnrollments.userId, BigInt(userId)),
            eq(zuvyBatchEnrollments.bootcampId, bootcampId),
          ),
        );

      if (!enrollment.length) {
        return {
          status: 'error',
          message: 'User is not enrolled in this bootcamp',
          code: 404,
        };
      }

      // Check if attendance record already exists
      const existing = await db
        .select()
        .from(zuvyStudentAttendanceRecords)
        .where(
          and(
            eq(zuvyStudentAttendanceRecords.sessionId, sessionId),
            eq(zuvyStudentAttendanceRecords.userId, userId),
          ),
        )
        .limit(1);

      // Capture the previous status before any update
      const previousStatus: string | null = existing.length
        ? (existing[0].status as string)
        : null;

      if (existing.length) {
        // Update existing record
        await db
          .update(zuvyStudentAttendanceRecords)
          .set({
            attendanceDate: new Date().toISOString().split('T')[0], // Update date
          })
          .where(
            and(
              eq(zuvyStudentAttendanceRecords.sessionId, sessionId),
              eq(zuvyStudentAttendanceRecords.userId, userId),
            ),
          );

        // Update status separately using raw SQL
        await db.execute(
          sql`UPDATE zuvy_student_attendance_records 
              SET status = ${status === 'present' ? AttendanceStatus.PRESENT : AttendanceStatus.ABSENT}
              WHERE session_id = ${sessionId} AND user_id = ${userId}`,
        );
      } else if (status === 'present') {
        // Insert new record only if marking as present
        await db.execute(
          sql`INSERT INTO zuvy_student_attendance_records 
              (session_id, user_id, batch_id, bootcamp_id, attendance_date, status)
              VALUES (${sessionId}, ${userId}, ${session.batchId}, ${bootcampId}, 
                      ${new Date().toISOString().split('T')[0]}, ${AttendanceStatus.PRESENT})`,
        );
      }

      const allStudentsRecord = await db
        .select({
          meetingId: zuvyStudentAttendance.meetingId,
          attendance: zuvyStudentAttendance.attendance,
        })
        .from(zuvyStudentAttendance)
        .where(eq(zuvyStudentAttendance.meetingId, sessions[0].meetingId));

      if (!allStudentsRecord.length) {
        return {
          status: 'error',
          message: 'Students Records not found for this session',
          code: 404,
        };
      }

      const record = allStudentsRecord[0];
      const { attendance }: { attendance: any } = record;

      if (Array.isArray(attendance)) {
        const updatedAttendance = attendance.map((entry: any) =>
          entry.email === user[0].email
            ? { ...entry, attendance: status }
            : entry,
        );

        // update the record in DB
        await db
          .update(zuvyStudentAttendance)
          .set({ attendance: updatedAttendance })
          .where(eq(zuvyStudentAttendance.meetingId, record.meetingId));
      }

      // Recompute total attendance count for the user (count only 'present' records)
      const presentCount = await db
        .select({
          count: sql<number>`cast(count(${zuvyStudentAttendanceRecords.id}) as int)`,
        })
        .from(zuvyStudentAttendanceRecords)
        .leftJoin(
          zuvySessions,
          eq(zuvyStudentAttendanceRecords.sessionId, zuvySessions.id),
        )
        .where(
          and(
            eq(zuvyStudentAttendanceRecords.userId, userId),
            eq(zuvySessions.bootcampId, bootcampId),
            eq(zuvyStudentAttendanceRecords.status, AttendanceStatus.PRESENT),
          ),
        );

      const totalAttendance = presentCount[0]?.count || 0;

      // Update the attendance count in batch enrollments
      await db
        .update(zuvyBatchEnrollments)
        .set({ attendance: totalAttendance })
        .where(
          and(
            eq(zuvyBatchEnrollments.userId, BigInt(userId)),
            eq(zuvyBatchEnrollments.bootcampId, bootcampId),
          ),
        );

      const bootcampRes = await db
        .select({ name: zuvyBootcamps.name })
        .from(zuvyBootcamps)
        .where(eq(zuvyBootcamps.id, bootcampId))
        .limit(1);
      const bootcampName = bootcampRes[0]?.name || '';
      const sessionTitle = session.title || '';
      const studentName = user[0]?.name || user[0]?.email || '';
      const descriptionSuffix = `for a student name "${studentName}" for the bootcamp "${bootcampName}"`;

      return {
        status: 'success',
        message: `Attendance marked as ${status} successfully`,
        code: 200,
        before: { status: previousStatus ?? 'none' },
        sessionTitle,
        descriptionSuffix,
        data: {
          userId,
          sessionId,
          status,
          previousStatus,
          totalAttendance,
          userName: user[0]?.name || null,
          userEmail: user[0]?.email || null,
        },
      };
    } catch (err) {
      return {
        status: 'error',
        message: err.message,
        code: 500,
      };
    }
  }
}
