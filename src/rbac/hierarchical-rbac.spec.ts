jest.mock('src/db', () => {
  const { drizzle } = require('drizzle-orm/node-postgres');
  const schema = require('drizzle/schema');
  const mockClient = {
    queries: [] as Array<{ text: string; params: unknown[] }>,
    respond: (_text: string, _params: unknown[]) => [] as unknown[],
    query: async (config: any, params?: unknown[]) => {
      const text = typeof config === 'string' ? config : config.text;
      const values = params ?? config.values ?? [];
      mockClient.queries.push({ text, params: values });
      const rows = mockClient.respond(text, values);
      return { rows, rowCount: rows.length };
    },
  };
  return { db: drizzle(mockClient, { schema }), mockClient };
});

import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  clearResourceTreeCache,
  effectiveGrantsFor,
  findAncestorCapViolations,
  firstCappingAncestor,
  missingPermissions,
  ResourceTree,
  ResourceTreeNode,
  RoleGrant,
  userBelongsToOrg,
} from './permission-hierarchy';
import { PermissionsGuard } from './guards/permissions.guard';
import {
  ALLOW_LEARNERS_KEY,
  PERMISSIONS_KEY,
} from './decorators/require-permissions.decorator';
import { SKIP_ORG_CHECK_KEY } from './decorators/skip-org-check.decorator';
import { IS_PUBLIC_KEY } from 'src/auth/decorators/public.decorator';
import { PermissionsAllocationService } from 'src/permissions/permissions.alloc.service';
import { BootcampController } from 'src/controller/bootcamp/bootcamp.controller';
import { ResourcesController } from 'src/resources/resources.controller';

const { mockClient } = jest.requireMock('src/db');

// Mirrors the actual DB hierarchy from migrations 0047 & 0048:
// Course Studio (1) -> CourseParent (87), Bootcamp (64), Curriculum (143) -> Module (11) -> Chapter (31),
//   Student (18), Batch (12), Submission (17), Setting (30)
// Question Bank (2) -> QuestionBankParent (85), Mcq (51), OpendEnded (21), CodingQuestion (20), Topic (15)
// Roles & Permissions (3) -> RolesAndPermissionParent (86), User (16), RolesAndPermission (13)
// Standalone legacy: Course (10)
const TREE_NODES: ResourceTreeNode[] = [
  {
    id: 87,
    key: 'CourseParent',
    parentId: null,
    parentResourceId: 1,
    isParent: true,
  },
  {
    id: 64,
    key: 'Bootcamp',
    parentId: null,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 143,
    key: 'Curriculum',
    parentId: null,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 11,
    key: 'Module',
    parentId: 143,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 31,
    key: 'Chapter',
    parentId: 11,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 18,
    key: 'Student',
    parentId: null,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 12,
    key: 'Batch',
    parentId: null,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 17,
    key: 'Submission',
    parentId: null,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 30,
    key: 'Setting',
    parentId: null,
    parentResourceId: 1,
    isParent: false,
  },
  {
    id: 85,
    key: 'QuestionBankParent',
    parentId: null,
    parentResourceId: 2,
    isParent: true,
  },
  { id: 51, key: 'Mcq', parentId: null, parentResourceId: 2, isParent: false },
  {
    id: 21,
    key: 'OpendEnded',
    parentId: null,
    parentResourceId: 2,
    isParent: false,
  },
  {
    id: 20,
    key: 'CodingQuestion',
    parentId: null,
    parentResourceId: 2,
    isParent: false,
  },
  {
    id: 15,
    key: 'Topic',
    parentId: null,
    parentResourceId: 2,
    isParent: false,
  },
  {
    id: 86,
    key: 'RolesAndPermissionParent',
    parentId: null,
    parentResourceId: 3,
    isParent: true,
  },
  { id: 16, key: 'User', parentId: null, parentResourceId: 3, isParent: false },
  {
    id: 13,
    key: 'RolesAndPermission',
    parentId: null,
    parentResourceId: 3,
    isParent: false,
  },
  {
    id: 10,
    key: 'Course',
    parentId: null,
    parentResourceId: null,
    isParent: false,
  },
];

const treeRows = TREE_NODES.map((n) => [
  n.id,
  n.key,
  n.parentId,
  n.parentResourceId,
  n.isParent,
]);

const tree = new ResourceTree(TREE_NODES);

const grant = (
  roleId: number,
  resourceId: number,
  name: string,
): RoleGrant => ({
  roleId,
  resourceId,
  name,
});

const makeContext = (
  request: any,
  metadata: {
    isPublic?: boolean;
    skipOrgCheck?: boolean;
    allowLearners?: boolean;
    permissions?: string[];
  } = {},
) => {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => {
      if (key === IS_PUBLIC_KEY) return metadata.isPublic ?? false;
      if (key === SKIP_ORG_CHECK_KEY) return metadata.skipOrgCheck ?? false;
      if (key === ALLOW_LEARNERS_KEY) return metadata.allowLearners ?? false;
      if (key === PERMISSIONS_KEY) return metadata.permissions;
      return undefined;
    }),
  } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard: new PermissionsGuard(reflector), ctx };
};

beforeEach(() => {
  mockClient.queries = [];
  mockClient.respond = () => [];
  clearResourceTreeCache();
});

describe('ResourceTree ancestors', () => {
  it('resolves Course Studio > Curriculum > Module > Chapter chain', () => {
    expect(tree.ancestorsOf(87)).toEqual([]); // CourseParent
    expect(tree.ancestorsOf(64)).toEqual([87]); // Bootcamp -> CourseParent
    expect(tree.ancestorsOf(143)).toEqual([87]); // Curriculum -> CourseParent
    expect(tree.ancestorsOf(11)).toEqual([143, 87]); // Module -> Curriculum -> CourseParent
    expect(tree.ancestorsOf(31)).toEqual([11, 143, 87]); // Chapter -> Module -> Curriculum -> CourseParent
  });

  it('resolves Question Bank and Roles & Permissions ancestors', () => {
    expect(tree.ancestorsOf(51)).toEqual([85]); // Mcq -> QuestionBankParent
    expect(tree.ancestorsOf(21)).toEqual([85]); // OpendEnded -> QuestionBankParent
    expect(tree.ancestorsOf(20)).toEqual([85]); // CodingQuestion -> QuestionBankParent
    expect(tree.ancestorsOf(15)).toEqual([85]); // Topic -> QuestionBankParent
    expect(tree.ancestorsOf(16)).toEqual([86]); // User -> RolesAndPermissionParent
    expect(tree.ancestorsOf(13)).toEqual([86]); // RolesAndPermission -> RolesAndPermissionParent
  });

  it('handles parent_id cycles safely without infinite looping', () => {
    const cyclic = new ResourceTree([
      { id: 1, key: 'A', parentId: 2, parentResourceId: null, isParent: false },
      { id: 2, key: 'B', parentId: 1, parentResourceId: null, isParent: false },
    ]);
    expect(cyclic.ancestorsOf(1)).toEqual([2]);
  });
});

describe('Strict hierarchical access rules (missingPermissions)', () => {
  it('Course Studio: parent view + Batch view allows Batch, denies Bootcamp and Student', () => {
    const grants: RoleGrant[] = [
      grant(1, 87, 'view'), // Course Studio: View
      grant(1, 12, 'view'), // Batch: View
    ];
    expect(missingPermissions(['viewBatch'], grants, tree)).toEqual([]);
    expect(missingPermissions(['viewBootcamp'], grants, tree)).toEqual([
      'viewBootcamp',
    ]);
    expect(missingPermissions(['viewStudent'], grants, tree)).toEqual([
      'viewStudent',
    ]);
    expect(missingPermissions(['viewSubmission'], grants, tree)).toEqual([
      'viewSubmission',
    ]);
    expect(missingPermissions(['viewSetting'], grants, tree)).toEqual([
      'viewSetting',
    ]);
  });

  it('parent group rows themselves never satisfy permission checks', () => {
    const grants: RoleGrant[] = [
      grant(1, 87, 'view'),
      grant(1, 85, 'view'),
      grant(1, 86, 'view'),
    ];
    expect(missingPermissions(['viewCourseParent'], grants, tree)).toEqual([
      'viewCourseParent',
    ]);
    expect(
      missingPermissions(['viewQuestionBankParent'], grants, tree),
    ).toEqual(['viewQuestionBankParent']);
    expect(
      missingPermissions(['viewRolesAndPermissionParent'], grants, tree),
    ).toEqual(['viewRolesAndPermissionParent']);
  });

  it('nested Curriculum > Module > Chapter requires explicit permission at target level', () => {
    const grants: RoleGrant[] = [
      grant(1, 87, 'view'), // Course Studio: View
      grant(1, 143, 'view'), // Curriculum: View
      grant(1, 11, 'view'), // Module: View
      // Chapter has NO View
    ];
    expect(missingPermissions(['viewCurriculum'], grants, tree)).toEqual([]);
    expect(missingPermissions(['viewModule'], grants, tree)).toEqual([]);
    expect(missingPermissions(['viewChapter'], grants, tree)).toEqual([
      'viewChapter',
    ]);
  });

  it('applies identical rules to Question Bank and Roles & Permissions', () => {
    const qbGrants: RoleGrant[] = [
      grant(1, 85, 'view'), // Question Bank: View
      grant(1, 51, 'view'), // Mcq: View
    ];
    expect(missingPermissions(['viewMcq'], qbGrants, tree)).toEqual([]);
    expect(missingPermissions(['viewOpendEnded'], qbGrants, tree)).toEqual([
      'viewOpendEnded',
    ]);
    expect(missingPermissions(['viewCodingQuestion'], qbGrants, tree)).toEqual([
      'viewCodingQuestion',
    ]);
    expect(missingPermissions(['viewTopic'], qbGrants, tree)).toEqual([
      'viewTopic',
    ]);

    const rpGrants: RoleGrant[] = [
      grant(1, 86, 'view'), // Roles & Permissions: View
      grant(1, 16, 'view'), // User: View
    ];
    expect(missingPermissions(['viewUser'], rpGrants, tree)).toEqual([]);
    expect(
      missingPermissions(['viewRolesAndPermission'], rpGrants, tree),
    ).toEqual(['viewRolesAndPermission']);
  });

  it('caps child access when a saved ancestor level is lower than the child grant', () => {
    const grants: RoleGrant[] = [
      grant(1, 87, 'view'), // Course Studio capped at View
      grant(1, 12, 'view'),
      grant(1, 12, 'edit'), // Batch saved Edit (exceeds Course Studio)
      grant(1, 143, 'view'),
      grant(1, 11, 'view'),
      grant(1, 31, 'view'),
      grant(1, 31, 'delete'), // Chapter saved Delete (exceeds ancestors)
    ];
    expect(missingPermissions(['viewBatch'], grants, tree)).toEqual([]);
    expect(missingPermissions(['editBatch'], grants, tree)).toEqual([
      'editBatch',
    ]);
    expect(missingPermissions(['viewChapter'], grants, tree)).toEqual([]);
    expect(missingPermissions(['deleteChapter'], grants, tree)).toEqual([
      'deleteChapter',
    ]);

    // Lowered middle ancestor (Module = view only) caps Chapter create even if Curriculum/Course Studio have create
    const middleCapGrants: RoleGrant[] = [
      grant(2, 87, 'view'),
      grant(2, 87, 'create'),
      grant(2, 143, 'view'),
      grant(2, 143, 'create'),
      grant(2, 11, 'view'), // Module capped at view
      grant(2, 31, 'view'),
      grant(2, 31, 'create'),
    ];
    expect(
      missingPermissions(['createChapter'], middleCapGrants, tree),
    ).toEqual(['createChapter']);
  });

  it('allows child permission when ancestor has nothing saved yet (legacy roles)', () => {
    const grants: RoleGrant[] = [
      grant(1, 64, 'view'), // Bootcamp: View (CourseParent has nothing saved)
      grant(1, 64, 'create'),
      grant(1, 64, 'edit'),
      grant(1, 64, 'delete'),
    ];
    expect(
      missingPermissions(
        ['viewBootcamp', 'createBootcamp', 'editBootcamp', 'deleteBootcamp'],
        grants,
        tree,
      ),
    ).toEqual([]);
    expect(firstCappingAncestor(tree, 64, 'edit', new Map())).toBeNull();
  });

  it('evaluates each role independently (one role cap never blocks another role)', () => {
    const grants: RoleGrant[] = [
      grant(1, 87, 'view'), // Role 1 capped at View
      grant(2, 87, 'view'),
      grant(2, 87, 'edit'),
      grant(2, 12, 'edit'), // Role 2 explicitly allowed Edit on Batch
    ];
    expect(missingPermissions(['editBatch'], grants, tree)).toEqual([]);
  });

  it('enforces View, Create, Edit, Delete separately', () => {
    const grants: RoleGrant[] = [
      grant(1, 85, 'view'),
      grant(1, 85, 'create'),
      grant(1, 85, 'edit'),
      grant(1, 85, 'delete'),
      grant(1, 51, 'view'),
      grant(1, 51, 'create'),
    ];
    expect(missingPermissions(['viewMcq'], grants, tree)).toEqual([]);
    expect(missingPermissions(['createMcq'], grants, tree)).toEqual([]);
    expect(missingPermissions(['editMcq'], grants, tree)).toEqual(['editMcq']);
    expect(missingPermissions(['deleteMcq'], grants, tree)).toEqual([
      'deleteMcq',
    ]);
  });
});

describe('BootcampController decorator mapping', () => {
  const reflector = new Reflector();
  const permsOf = (method: keyof BootcampController) =>
    reflector.get<string[]>(
      PERMISSIONS_KEY,
      BootcampController.prototype[method],
    );

  it('checks Bootcamp child resource permissions (not standalone legacy Course)', () => {
    expect(permsOf('getAllBootcamps')).toEqual(['viewBootcamp']);
    expect(permsOf('getBootcampById')).toEqual(['viewBootcamp']);
    expect(permsOf('create')).toEqual(['createBootcamp']);
    expect(permsOf('updateBootcamp')).toEqual(['editBootcamp']);
    expect(permsOf('updatePartialBootcamp')).toEqual(['editBootcamp']);
    expect(permsOf('deleteBootcamp')).toEqual(['deleteBootcamp']);
  });

  it('checks Setting child resource permissions on bootcamp setting routes', () => {
    expect(permsOf('getBootcampSettingById')).toEqual(['viewSetting']);
    expect(permsOf('updateBootcampSetting')).toEqual(['editSetting']);
  });
});

describe('PermissionsGuard strict enforcement & tenant isolation', () => {
  // Helper: mock DB responses for org membership, role assignments, grants, and resource tree.
  const mockDb = (opts: {
    hasMembership?: boolean;
    assigned: Array<{
      roleId: number;
      roleName: string;
      roleOrgId: number | null;
      organizationId: number | null;
    }>;
    grants: Array<{
      roleId: number;
      resourceId: number;
      name: string;
      orgId: number | null;
    }>;
  }) => {
    mockClient.respond = (text, params) => {
      if (
        /from "main"\."zuvy_user_roles_assigned"/.test(text) &&
        /select "id"/.test(text)
      ) {
        return opts.hasMembership === false ? [] : [[1]];
      }
      if (/from "main"\."zuvy_user_roles_assigned"/.test(text)) {
        return opts.assigned.map((a) => [
          a.roleId,
          a.roleName,
          a.roleOrgId,
          a.organizationId,
        ]);
      }
      if (/from "main"\."zuvy_permissions_roles"/.test(text)) {
        const requestedRoleIds = new Set<number>(
          params.slice(0, -1).map((v) => Number(v)),
        );
        const targetOrgId = params[params.length - 1];
        return opts.grants
          .filter(
            (g) =>
              requestedRoleIds.has(g.roleId) &&
              (targetOrgId === null
                ? g.orgId === null
                : g.orgId === Number(targetOrgId)),
          )
          .map((g) => [g.roleId, g.resourceId, g.name]);
      }
      if (/from "main"\."zuvy_resources"/.test(text)) {
        return treeRows;
      }
      return [];
    };
  };

  it('allows Org 1 admin with Bootcamp:view (and NO Course:view) on GET /bootcamp/all/1', async () => {
    mockDb({
      assigned: [
        { roleId: 1, roleName: 'admin', roleOrgId: 1, organizationId: 1 },
      ],
      grants: [{ roleId: 1, resourceId: 64, name: 'view', orgId: 1 }],
    });
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 10, roles: ['admin'], orgId: 1 }],
        params: { orgId: '1' },
        method: 'GET',
        url: '/bootcamp/all/1',
      },
      { permissions: ['viewBootcamp'], allowLearners: true },
    );
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('allows Org 1 user with NULL-org assignment to Org 1 admin role', async () => {
    mockDb({
      assigned: [
        { roleId: 1, roleName: 'admin', roleOrgId: 1, organizationId: null },
      ],
      grants: [{ roleId: 1, resourceId: 64, name: 'view', orgId: 1 }],
    });
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 10, roles: ['admin'], orgId: 1 }],
        params: { orgId: '1' },
        method: 'GET',
        url: '/bootcamp/all/1',
      },
      { permissions: ['viewBootcamp'] },
    );
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('blocks Org 1 role with NULL-org assignment from leaking into Org 2 (tenant isolation)', async () => {
    mockDb({
      hasMembership: true,
      assigned: [
        { roleId: 1, roleName: 'admin', roleOrgId: 1, organizationId: null },
      ],
      grants: [
        { roleId: 1, resourceId: 64, name: 'view', orgId: 1 },
        { roleId: 99, resourceId: 64, name: 'view', orgId: 2 }, // Org 2's own 'admin' role
      ],
    });
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 10, roles: ['admin'], orgId: 1 }],
        params: { orgId: '2' },
        method: 'GET',
        url: '/bootcamp/all/2',
      },
      { permissions: ['viewBootcamp'] },
    );
    await expect(guard.canActivate(ctx)).rejects.toMatchObject({
      status: 403,
      message: 'Insufficient permissions: viewBootcamp',
    });
  });

  it('returns HTTP 403 when user has CourseParent:view and legacy Course:view but NO Bootcamp:view', async () => {
    mockDb({
      assigned: [
        { roleId: 26, roleName: 'test', roleOrgId: 1, organizationId: 1 },
      ],
      grants: [
        { roleId: 26, resourceId: 87, name: 'view', orgId: 1 },
        { roleId: 26, resourceId: 10, name: 'view', orgId: 1 },
      ],
    });
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 20, roles: ['test'], orgId: 1 }],
        params: { orgId: '1' },
        method: 'GET',
        url: '/bootcamp/all/1',
      },
      { permissions: ['viewBootcamp'] },
    );
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('returns HTTP 403 when user lacks org membership', async () => {
    mockDb({ hasMembership: false, assigned: [], grants: [] });
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 20, roles: ['admin'], orgId: 1 }],
        params: { orgId: '2' },
        method: 'GET',
        url: '/bootcamp/all/2',
      },
      { permissions: ['viewBootcamp'] },
    );
    await expect(guard.canActivate(ctx)).rejects.toMatchObject({
      status: 403,
      message: 'No permission to access this organization',
    });
  });

  it('returns HTTP 403 for missing Chapter view even when Course Studio, Curriculum, and Module have view', async () => {
    mockDb({
      assigned: [
        { roleId: 26, roleName: 'test', roleOrgId: 1, organizationId: 1 },
      ],
      grants: [
        { roleId: 26, resourceId: 87, name: 'view', orgId: 1 },
        { roleId: 26, resourceId: 143, name: 'view', orgId: 1 },
        { roleId: 26, resourceId: 11, name: 'view', orgId: 1 },
      ],
    });
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 20, roles: ['test'], orgId: 1 }],
        params: { orgId: '1' },
        method: 'GET',
        url: '/content/allChaptersOfModule/1',
      },
      { permissions: ['viewChapter'] },
    );
    await expect(guard.canActivate(ctx)).rejects.toMatchObject({
      status: 403,
      message: 'Insufficient permissions: viewChapter',
    });
  });

  it('allows global super_admin regardless of grants', async () => {
    const { guard, ctx } = makeContext(
      {
        user: [{ id: 1, roles: ['super_admin'], orgId: 1 }],
        params: { orgId: '99' },
        method: 'GET',
        url: '/bootcamp/all/99',
      },
      { permissions: ['deleteRolesAndPermission'] },
    );
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});

describe('findAncestorCapViolations', () => {
  it('flags child permissions that exceed a saved ancestor level', async () => {
    mockClient.respond = () => [
      {
        kind: 'requested',
        permissionId: 55,
        name: 'edit',
        resourceId: null,
        resourceName: null,
      },
      {
        kind: 'ancestor',
        permissionId: null,
        name: 'view',
        resourceId: 11,
        resourceName: 'module',
      },
      {
        kind: 'ancestor',
        permissionId: null,
        name: 'view',
        resourceId: 87,
        resourceName: 'Course Studio',
      },
    ];
    const violations = await findAncestorCapViolations(
      (await import('src/db')).db,
      31,
      26,
      1,
      [55],
    );
    expect(violations).toEqual([
      {
        permissionId: 55,
        permission: 'edit',
        ancestorId: 11,
        ancestorName: 'module',
        ancestorLevel: ['view'],
      },
      {
        permissionId: 55,
        permission: 'edit',
        ancestorId: 87,
        ancestorName: 'Course Studio',
        ancestorLevel: ['view'],
      },
    ]);
  });

  it('allows child permissions when no ancestor has saved grants', async () => {
    mockClient.respond = () => [
      {
        kind: 'requested',
        permissionId: 54,
        name: 'view',
        resourceId: null,
        resourceName: null,
      },
    ];
    const violations = await findAncestorCapViolations(
      (await import('src/db')).db,
      31,
      26,
      1,
      [54],
    );
    expect(violations).toEqual([]);
  });
});

describe('PermissionsAllocationService.getAllPermissions ancestor capping', () => {
  it('caps child UI flags to match saved ancestor levels and ignores parent rows', async () => {
    const service = new PermissionsAllocationService();
    mockClient.respond = (text) => {
      if (/from "main"\."zuvy_user_roles"/.test(text)) return [[26]];
      if (/from "main"\."zuvy_permissions"/.test(text)) {
        return [
          [26, 87, 'view'], // Course Studio: view only
          [26, 12, 'view'], // Batch: view
          [26, 12, 'edit'], // Batch: edit (exceeds Course Studio)
        ];
      }
      if (/from "main"\."zuvy_resources"/.test(text)) return treeRows;
      return [];
    };

    const result = await service.getAllPermissions(
      ['test'],
      ['viewBatch', 'editBatch', 'viewBootcamp', 'viewCourseParent'],
      1,
    );
    expect(result).toEqual({
      permissions: {
        viewBatch: true,
        editBatch: false,
        viewBootcamp: false,
        viewCourseParent: false,
      },
    });
  });
});

describe('effectiveGrantsFor & allocation helpers', () => {
  it('filters out parent rows and ancestor-capped grants', () => {
    const grants: RoleGrant[] = [
      grant(26, 87, 'view'), // CourseParent (isParent)
      grant(26, 64, 'view'), // Bootcamp: view (allowed)
      grant(26, 64, 'edit'), // Bootcamp: edit (capped by CourseParent:view)
      grant(26, 143, 'view'), // Curriculum: view (allowed)
    ];
    expect(effectiveGrantsFor(grants, tree)).toEqual([
      grant(26, 64, 'view'),
      grant(26, 143, 'view'),
    ]);
  });

  it('getUserPermissionsByResource returns effective key-based permissions for child resource', async () => {
    const service = new PermissionsAllocationService();
    mockClient.respond = (text) => {
      if (/from "main"\."users"/.test(text)) return [[65625]];
      if (/from "main"\."zuvy_user_roles_assigned"/.test(text)) {
        return [[26, 'test', 1, 1]];
      }
      if (/from "main"\."zuvy_permissions_roles"/.test(text)) {
        return [
          [26, 85, 'view'], // QuestionBankParent: view
          [26, 51, 'view'], // Mcq: view (allowed)
          [26, 51, 'edit'], // Mcq: edit (capped by QuestionBankParent:view)
        ];
      }
      if (/from "main"\."zuvy_resources"/.test(text)) return treeRows;
      return [];
    };

    const res = await service.getUserPermissionsByResource(65625n, 51, 1);
    expect(res).toEqual({
      userId: 65625n,
      roleId: 26,
      permissions: { viewMcq: true },
    });
  });

  it('getUserPermissionsForMultipleResources returns all child resources across all 3 parent groups', async () => {
    const service = new PermissionsAllocationService();
    mockClient.respond = (text) => {
      if (/from "main"\."users"/.test(text)) return [[65625]];
      if (/from "main"\."zuvy_user_roles_assigned"/.test(text)) {
        return [[26, 'test', 1, 1]];
      }
      if (/from "main"\."zuvy_permissions_roles"/.test(text)) {
        return [
          [26, 87, 'view'], // CourseParent: view
          [26, 64, 'view'], // Bootcamp: view
          [26, 143, 'view'], // Curriculum: view
          [26, 85, 'view'], // QuestionBankParent: view
          [26, 51, 'view'], // Mcq: view
          [26, 86, 'view'], // RolesAndPermissionParent: view
          [26, 13, 'view'], // RolesAndPermission: view
        ];
      }
      if (/from "main"\."zuvy_resources"/.test(text)) return treeRows;
      return [];
    };

    const res = await service.getUserPermissionsForMultipleResources(65625n, 1);
    expect(res).toEqual({
      userId: 65625n,
      roleId: 26,
      permissions: {
        viewBootcamp: true,
        viewCurriculum: true,
        viewMcq: true,
        viewRolesAndPermission: true,
      },
    });
  });

  it('userBelongsToOrg checks direct org or legacy NULL org assignment scoped to role.orgId', async () => {
    mockClient.respond = () => [[1]];
    await expect(userBelongsToOrg(10, 1)).resolves.toBe(true);
    mockClient.respond = () => [];
    await expect(userBelongsToOrg(10, 2)).resolves.toBe(false);
  });

  it('ResourcesController uses RolesAndPermission RBAC keys', () => {
    const reflector = new Reflector();
    expect(
      reflector.get<string[]>(
        PERMISSIONS_KEY,
        ResourcesController.prototype.createResource,
      ),
    ).toEqual(['createRolesAndPermission']);
    expect(
      reflector.get<string[]>(
        PERMISSIONS_KEY,
        ResourcesController.prototype.getAllResources,
      ),
    ).toEqual(['viewRolesAndPermission']);
    expect(
      reflector.get<string[]>(
        PERMISSIONS_KEY,
        ResourcesController.prototype.updateResource,
      ),
    ).toEqual(['editRolesAndPermission']);
    expect(
      reflector.get<string[]>(
        PERMISSIONS_KEY,
        ResourcesController.prototype.deleteResource,
      ),
    ).toEqual(['deleteRolesAndPermission']);
  });
});
