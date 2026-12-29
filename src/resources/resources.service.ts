import { clearResourceTreeCache } from 'src/rbac/permission-hierarchy';
import {
  Injectable,
  Inject,
  NotFoundException,
  Logger,
  InternalServerErrorException,
  BadRequestException,
} from '@nestjs/common';
import { db } from 'src/db/index';
import { CreateResourceDto } from './dto/create-resource.dto';
import { zuvyResources, zuvyPermissions } from 'drizzle/schema';
import { eq, asc } from 'drizzle-orm';
import { permissions } from 'src/helpers';

@Injectable()
export class ResourcesService {
  private readonly logger = new Logger(ResourcesService.name);

  async createResource(createResourceDto: CreateResourceDto) {
    try {
      return await db
        .transaction(async (tx) => {
          // Create the resource first
          const [resource] = await tx
            .insert(zuvyResources)
            .values(createResourceDto)
            .returning();

          // Create default permissions for this resource
          const defaultPermissions = [
            {
              name: permissions.CREATE,
              resourcesId: resource.id,
              description: `Create ${createResourceDto.name}`,
            },
            {
              name: permissions.READ,
              resourcesId: resource.id,
              description: `Read ${createResourceDto.name}`,
            },
            {
              name: permissions.EDIT,
              resourcesId: resource.id,
              description: `Update ${createResourceDto.name}`,
            },
            {
              name: permissions.DELETE,
              resourcesId: resource.id,
              description: `Delete ${createResourceDto.name}`,
            },
          ];

          await tx.insert(zuvyPermissions).values(defaultPermissions);

          return resource;
        })
        .finally(clearResourceTreeCache);
    } catch (error) {
      this.logger.error('Failed to create resource:', error);
      throw error;
    }
  }

  async getAllResources() {
    try {
      const resources = await db
        .select()
        .from(zuvyResources)
        .orderBy(asc(zuvyResources.key));

      return {
        status: 'success',
        message: 'Resources fetched successfully',
        code: 200,
        data: resources,
      };
    } catch (error) {
      this.logger.error('Failed to retrieve resources:', error);
      throw new InternalServerErrorException('Failed to retrieve resources');
    }
  }

  async getResourceById(id: number) {
    try {
      const [resource] = await db
        .select()
        .from(zuvyResources)
        .where(eq(zuvyResources.id, id));

      if (!resource) {
        throw new NotFoundException(`Resource with ID ${id} not found`);
      }

      return resource;
    } catch (error) {
      this.logger.error(`Failed to retrieve resource with ID ${id}:`, error);
      throw error;
    }
  }

  async updateResource(id: number, updateData: Partial<CreateResourceDto>) {
    try {
      const [resource] = await db
        .update(zuvyResources)
        .set(updateData)
        .where(eq(zuvyResources.id, id))
        .returning();
      clearResourceTreeCache();

      if (!resource) {
        throw new NotFoundException(`Resource with ID ${id} not found`);
      }

      return resource;
    } catch (error) {
      this.logger.error(`Failed to update resource with ID ${id}:`, error);
      throw error;
    }
  }

  async deleteResource(id: number): Promise<any> {
    try {
      // check if the resourse has associated permissions
      const associatedPermissions = await db
        .select()
        .from(zuvyPermissions)
        .where(eq(zuvyPermissions.resourcesId, id));
      if (associatedPermissions.length > 0) {
        throw new BadRequestException(
          'Cannot delete resource with associated permissions. Please delete associated permissions first.',
        );
      }
      // If there are no associated permissions, the resource is deleted successfully
      const deletedResource = await db
        .delete(zuvyResources)
        .where(eq(zuvyResources.id, id));
      clearResourceTreeCache();
      if (deletedResource.rowCount === 0) {
        throw new NotFoundException(`Resource with ID ${id} not found`);
      }
      // Resource deleted successfully then return the resurce details
      return {
        message: 'Resource deleted successfully',
        code: 200,
        status: 'success',
      };
    } catch (error) {
      this.logger.error(`Failed to delete resource with ID ${id}:`, error);
      throw error;
    }
  }
}
