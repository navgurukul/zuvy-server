import {
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { db } from 'src/db/index';
import { inArray, sql, eq, and, isNull } from 'drizzle-orm';
import {
  users,
  zuvyExtraPermissions,
  zuvyPermissions,
  zuvyPermissionsRoles,
  zuvyResources,
  zuvyUserRoles,
  zuvyUserRolesAssigned,
} from 'drizzle/schema';
import { ResourceKey, ResourceList } from 'src/rbac/utility';
import {
  effectiveGrantsFor,
  loadResourceTree,
  loadUserGrants,
  missingPermissions,
} from 'src/rbac/permission-hierarchy';

const MULTIPLE_RESOURCE_KEYS: ResourceKey[] = [
  'Course',
  'Bootcamp',
  'Curriculum',
  'Module',
  'Chapter',
  'Student',
  'Batch',
  'Submission',
  'Setting',
  'Question',
  'Mcq',
  'OpendEnded',
  'CodingQuestion',
  'Topic',
  'User',
  'RolesAndPermission',
];
const MULTIPLE_RESOURCE_KEY_SET = new Set<string>(MULTIPLE_RESOURCE_KEYS);

@Injectable()
export class PermissionsAllocationService {
  private readonly logger = new Logger(PermissionsAllocationService.name);

  async getUserPermissionsByResource(
    userId: bigint,
    resourceId: number,
    orgId: number | null,
  ): Promise<any> {
    try {
      // ✅ Check if user exists (replace raw SQL)
      const userCheck = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!userCheck.length) {
        throw new NotFoundException('User not found');
      }

      // Resolve ALL tenant-scoped roles and effective (non-parent,
      // ancestor-uncapped) grants for the user in this organization.
      const [{ superAdmin, roleIds, grants }, tree] = await Promise.all([
        loadUserGrants(userId, orgId),
        loadResourceTree(),
      ]);

      const node = tree.get(resourceId);
      if (!node || node.isParent) {
        return { userId, roleId: roleIds[0] ?? null, permissions: {} };
      }

      if (superAdmin) {
        const allPerms = await db
          .select({ name: zuvyPermissions.name })
          .from(zuvyPermissions)
          .where(eq(zuvyPermissions.resourcesId, resourceId));
        const permissions: Record<string, boolean> = {};
        for (const perm of allPerms) {
          permissions[`${perm.name}${node.key}`] = true;
        }
        return { userId, roleId: null, permissions };
      }

      if (!roleIds.length) {
        return { userId, roleId: null, permissions: {} };
      }

      // Same naming convention as getAllPermissions / ResourceList / PermissionsGuard.
      const permissions: Record<string, boolean> = {};
      for (const grant of effectiveGrantsFor(grants, tree)) {
        if (grant.resourceId !== resourceId) continue;
        permissions[`${grant.name}${node.key}`] = true;
      }

      return {
        userId,
        roleId: roleIds[0],
        permissions,
      };
    } catch (err) {
      this.logger.error(
        `Error getting user permissions for user ${userId} and resource ${resourceId}:`,
        err,
      );

      if (err instanceof NotFoundException) throw err;

      throw new InternalServerErrorException(
        'Failed to retrieve user permissions',
      );
    }
  }

  async getUserPermissionsForMultipleResources(
    userId: bigint,
    orgId: number | null,
  ): Promise<any> {
    try {
      // ✅ Check if user exists (Drizzle way)
      const userCheck = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!userCheck.length) {
        throw new NotFoundException('User not found');
      }

      // Resolve ALL tenant-scoped roles and effective (non-parent,
      // ancestor-uncapped) grants across all resource groups.
      const [{ superAdmin, roleIds, grants }, tree] = await Promise.all([
        loadUserGrants(userId, orgId),
        loadResourceTree(),
      ]);

      if (superAdmin) {
        const allPerms = await db
          .select({
            permissionName: zuvyPermissions.name,
            resourceKey: zuvyResources.key,
          })
          .from(zuvyPermissions)
          .innerJoin(
            zuvyResources,
            eq(zuvyPermissions.resourcesId, zuvyResources.id),
          )
          .where(
            and(
              inArray(zuvyResources.key, MULTIPLE_RESOURCE_KEYS),
              eq(zuvyResources.isParent, false),
            ),
          );
        const permissions: Record<string, boolean> = {};
        for (const perm of allPerms) {
          permissions[`${perm.permissionName}${perm.resourceKey}`] = true;
        }
        return { userId, roleId: null, permissions };
      }

      if (!roleIds.length) {
        return { userId, roleId: null, permissions: {} };
      }

      // Same naming as getAllPermissions / ResourceList: viewBootcamp, viewCurriculum, viewMcq, ...
      const permissions: Record<string, boolean> = {};
      for (const grant of effectiveGrantsFor(grants, tree)) {
        const node = tree.get(grant.resourceId);
        if (!node || !MULTIPLE_RESOURCE_KEY_SET.has(node.key)) continue;
        permissions[`${grant.name}${node.key}`] = true;
      }

      return { userId, roleId: roleIds[0], permissions };
    } catch (err) {
      this.logger.error(
        `Error in getUserPermissionsForMultipleResources for user ${userId}:`,
        err,
      );

      if (err instanceof NotFoundException) throw err;

      throw new InternalServerErrorException(
        'Failed to retrieve user permissions',
      );
    }
  }

  async checkUserPermission(
    userId: number,
    resourceId: number,
    permissionName: string,
    orgId: number | null,
  ): Promise<any> {
    try {
      // First check if user exists
      const userCheck = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, BigInt(userId)))
        .limit(1);
      if (!userCheck.length) {
        throw new NotFoundException('User not found');
      }

      // Check if resource exists
      // Resource check
      const resourceCheck = await db
        .select({ id: zuvyResources.id, name: zuvyResources.name })
        .from(zuvyResources)
        .where(eq(zuvyResources.id, resourceId))
        .limit(1);
      if (!resourceCheck.length) {
        throw new NotFoundException('Resource not found');
      }

      // Role-based permission check using the shared hierarchical rules
      // (non-parent, tenant-scoped, ancestor-capped, super_admin aware).
      const [{ superAdmin, grants }, tree] = await Promise.all([
        loadUserGrants(userId, orgId),
        loadResourceTree(),
      ]);
      const matchingEffective = effectiveGrantsFor(grants, tree).filter(
        (g) =>
          g.resourceId === resourceId &&
          g.name.toLowerCase() === permissionName.toLowerCase(),
      );
      const rolePermission = matchingEffective.map((g) => ({
        permissionName: g.name,
        resourceId: g.resourceId,
        resourceName: resourceCheck[0].name,
        roleId: g.roleId,
        permissionType: 'role_based',
      }));

      // Extra permission check
      const extraPermission = await db
        .select({
          extraPermissionId: zuvyExtraPermissions.id,
          permissionName: zuvyPermissions.name,
          resourceName: zuvyResources.name,
          action: zuvyExtraPermissions.action,
          courseName: zuvyExtraPermissions.courseName,
          permissionType: sql<string>`'extra'`,
          grantedByEmail: users.email,
        })
        .from(zuvyExtraPermissions)
        .innerJoin(
          zuvyPermissions,
          eq(zuvyExtraPermissions.permissionId, zuvyPermissions.id),
        )
        .innerJoin(
          zuvyResources,
          eq(zuvyExtraPermissions.resourceId, zuvyResources.id),
        )
        .innerJoin(users, eq(zuvyExtraPermissions.grantedBy, users.id))
        .where(
          and(
            eq(zuvyExtraPermissions.userId, BigInt(userId)),
            eq(zuvyExtraPermissions.resourceId, resourceId),
            eq(zuvyPermissions.name, permissionName),
          ),
        );

      const hasRolePermission = superAdmin || rolePermission.length > 0;
      const hasExtraPermission = extraPermission.length > 0;
      const hasPermission = hasRolePermission || hasExtraPermission;

      return {
        status: 'success',
        message: 'Permission check completed',
        code: 200,
        data: {
          userId,
          resourceId,
          resourceName: resourceCheck[0].name,
          permissionName,
          hasPermission,
          permissionSources: {
            roleBased: hasRolePermission,
            extra: hasExtraPermission,
          },
          details: {
            roleBased: hasRolePermission ? rolePermission : [],
            extra: hasExtraPermission ? extraPermission : [],
          },
        },
      };
    } catch (err) {
      this.logger.error(
        `Error checking permission for user ${userId}, resource ${resourceId}, permission ${permissionName}:`,
        err,
      );
      if (err instanceof NotFoundException) throw err;
      throw new InternalServerErrorException('Failed to check user permission');
    }
  }

  async formatPermissionsAndCompare(
    rolePermissions: string[],
    targetPermissions: string[],
  ): Promise<Record<string, boolean>> {
    try {
      const permissions: Record<string, boolean> = {};
      const permissionSet = new Set(rolePermissions);

      for (const target of targetPermissions) {
        permissions[target] = permissionSet.has(target);
      }

      return permissions;
    } catch (err) {
      this.logger.error('Error formatting permissions:', err);
      throw new InternalServerErrorException('Failed to format permissions');
    }
  }

  async getAllPermissions(
    roleNames: string[],
    targetPermissions: string[],
    orgId: number | null,
  ): Promise<any> {
    try {
      if (!roleNames || roleNames.length === 0) {
        return {
          permissions: await this.formatPermissionsAndCompare(
            [],
            targetPermissions,
          ),
        };
      }

      // 🔹 Super Admin Bypass: Return all requested permissions as true
      if (roleNames.includes('super_admin')) {
        const permissions: Record<string, boolean> = {};
        targetPermissions.forEach((perm) => (permissions[perm] = true));
        return { permissions };
      }

      const roles = await db
        .select({ id: zuvyUserRoles.id })
        .from(zuvyUserRoles)
        .where(
          and(
            inArray(zuvyUserRoles.name, roleNames),
            orgId !== null
              ? eq(zuvyUserRoles.orgId, orgId)
              : isNull(zuvyUserRoles.orgId),
          ),
        );

      if (!roles.length) {
        // Log a warning instead of throwing if roles aren't found in this org,
        // as the user might have roles from other orgs or default roles.
        this.logger.warn(
          `No roles found for ${roleNames.join(', ')} in org ${orgId}`,
        );
        return {
          permissions: await this.formatPermissionsAndCompare(
            [],
            targetPermissions,
          ),
        };
      }

      const roleIds = roles.map((r) => r.id);

      const permissionsWithRoles = await db
        .select({
          roleId: zuvyPermissionsRoles.roleId,
          resourceId: zuvyPermissions.resourcesId,
          name: zuvyPermissions.name,
        })
        .from(zuvyPermissions)
        .innerJoin(
          zuvyPermissionsRoles,
          eq(zuvyPermissionsRoles.permissionId, zuvyPermissions.id),
        )
        .where(
          and(
            inArray(zuvyPermissionsRoles.roleId, roleIds),
            orgId !== null
              ? eq(zuvyPermissionsRoles.orgId, orgId)
              : isNull(zuvyPermissionsRoles.orgId),
          ),
        );

      const tree = await loadResourceTree();
      const missingSet = new Set(
        missingPermissions(targetPermissions, permissionsWithRoles, tree),
      );
      const filteredPermissions: Record<string, boolean> = {};
      for (const target of targetPermissions) {
        filteredPermissions[target] = !missingSet.has(target);
      }

      return { permissions: filteredPermissions };
    } catch (err) {
      this.logger.error('Error retrieving all permissions:', err);
      // If it's already a NestJS exception (like NotFoundException), re-throw it
      if (err.status && err.getResponse) {
        throw err;
      }
      throw new InternalServerErrorException(
        'Failed to retrieve permissions: ' + err.message,
      );
    }
  }
}
