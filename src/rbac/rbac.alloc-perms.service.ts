import {
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { db } from 'src/db/index';
import { inArray, sql, eq, and } from 'drizzle-orm';
import {
  users,
  zuvyPermissions,
  zuvyPermissionsRoles,
  zuvyResources,
  zuvyUserRoles,
  zuvyUserRolesAssigned,
  zuvyExtraPermissions,
} from 'drizzle/schema';
import { ResourceList } from './utility';
import { PermissionsAllocationService } from 'src/permissions/permissions.alloc.service';

@Injectable()
export class RbacAllocPermsService {
  constructor(
    private readonly permissionAllocationService: PermissionsAllocationService,
  ) {}
  private readonly logger = new Logger(RbacAllocPermsService.name);

  async getUserPermissionsByResource(
    userId: bigint,
    resourceId: number,
    orgId: number | null,
  ): Promise<any> {
    try {
      return await this.permissionAllocationService.getUserPermissionsByResource(
        userId,
        resourceId,
        orgId,
      );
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
      return await this.permissionAllocationService.getUserPermissionsForMultipleResources(
        userId,
        orgId,
      );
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
      return await this.permissionAllocationService.checkUserPermission(
        userId,
        resourceId,
        permissionName,
        orgId,
      );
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
    roleName: string[],
    targetPermissions: string[],
    orgId: number | null,
  ): Promise<any> {
    try {
      return await this.permissionAllocationService.getAllPermissions(
        roleName,
        targetPermissions,
        orgId,
      );
    } catch (err) {
      this.logger.error('Error retrieving all permissions:', err);
      throw err;
    }
  }
}
