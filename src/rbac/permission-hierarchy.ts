import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  zuvyPermissions,
  zuvyPermissionsRoles,
  zuvyResources,
  zuvyUserRoles,
  zuvyUserRolesAssigned,
} from 'drizzle/schema';
import { db } from 'src/db/index';

// Hierarchical RBAC rules, shared by the permission guard (access) and role
// permission saves (assignment).
//
// Resources form a tree: a parent group's own row (is_parent, e.g.
// CourseParent for Course Studio), resources in that group
// (parent_resource_id), and resources nested under another resource
// (parent_id, e.g. Curriculum > Module > Chapter).
//
// 1. Access comes only from a grant on the resource itself. A grant on a
//    parent or any other ancestor never satisfies a check on a descendant,
//    and a parent group's own row never satisfies any check.
// 2. An ancestor caps its descendants. When a role has anything saved on an
//    ancestor, that saved level must also cover the action: Chapter view
//    needs view on Module, Curriculum and Course Studio wherever those have
//    a saved level. An ancestor with nothing saved has the level derived from
//    what is granted below it (see coveringPermissionNames), which always
//    covers its children, so it adds no limit.
// 3. Each role is judged on its own: one role's grant is never capped by
//    another role's ancestor level.

export const CRUD_ACTIONS = ['view', 'create', 'edit', 'delete'] as const;
const CRUD = new Set<string>(CRUD_ACTIONS);

// The action an ancestor's saved level must include for a descendant to hold
// `action`. Parents only have view/create/edit/delete, so any other action
// (lock, download, reattempt, ...) needs the ancestor to be at least visible.
export function ancestorActionFor(action: string): string {
  const name = action.toLowerCase();
  return CRUD.has(name) ? name : 'view';
}

export interface ResourceTreeNode {
  id: number;
  key: string;
  parentId: number | null;
  parentResourceId: number | null;
  isParent: boolean;
}

export interface RoleGrant {
  roleId: number;
  resourceId: number;
  // Stored permission name, e.g. 'view'; the effective name is name + key.
  name: string;
}

export class ResourceTree {
  private readonly byId = new Map<number, ResourceTreeNode>();
  private readonly groupRowByGroup = new Map<number, number>();

  constructor(nodes: ResourceTreeNode[]) {
    for (const node of nodes) {
      this.byId.set(node.id, node);
      if (node.isParent && node.parentResourceId != null) {
        this.groupRowByGroup.set(node.parentResourceId, node.id);
      }
    }
  }

  get(id: number): ResourceTreeNode | undefined {
    return this.byId.get(id);
  }

  // Every resource above `id`, nearest first: the parent_id chain, then the
  // group's own row. Safe against parent_id cycles.
  ancestorsOf(id: number): number[] {
    const self = this.byId.get(id);
    if (!self || self.isParent) return [];
    const ancestors: number[] = [];
    const seen = new Set<number>([id]);
    let current = self.parentId;
    while (current != null && !seen.has(current)) {
      seen.add(current);
      const node = this.byId.get(current);
      if (!node) break;
      ancestors.push(current);
      current = node.parentId;
    }
    if (self.parentResourceId != null) {
      const groupRow = this.groupRowByGroup.get(self.parentResourceId);
      if (groupRow != null && !seen.has(groupRow)) ancestors.push(groupRow);
    }
    return ancestors;
  }
}

// Saved permission names per resource for one role.
function savedNamesByResource(grants: RoleGrant[]): Map<number, Set<string>> {
  const byResource = new Map<number, Set<string>>();
  for (const grant of grants) {
    let names = byResource.get(grant.resourceId);
    if (!names) byResource.set(grant.resourceId, (names = new Set()));
    names.add(grant.name.toLowerCase());
  }
  return byResource;
}

// The first ancestor of `resourceId` whose saved level does not cover
// `action`, or null when every ancestor allows it.
export function firstCappingAncestor(
  tree: ResourceTree,
  resourceId: number,
  action: string,
  savedByResource: Map<number, Set<string>>,
): number | null {
  const needed = ancestorActionFor(action);
  for (const ancestorId of tree.ancestorsOf(resourceId)) {
    const saved = savedByResource.get(ancestorId);
    if (saved && saved.size > 0 && !saved.has(needed)) return ancestorId;
  }
  return null;
}

// Whether `grants` (all roles of one user in one organization) satisfy every
// required permission. Required names are effective names such as
// 'viewChapter'; a bare stored name (legacy, e.g. 'read_resource') also
// matches. Returns the permissions that are missing.
export function missingPermissions(
  required: string[],
  grants: RoleGrant[],
  tree: ResourceTree,
): string[] {
  const byRole = new Map<number, RoleGrant[]>();
  for (const grant of grants) {
    const list = byRole.get(grant.roleId);
    if (list) list.push(grant);
    else byRole.set(grant.roleId, [grant]);
  }
  const roles = [...byRole.values()].map((roleGrants) => ({
    roleGrants,
    saved: savedNamesByResource(roleGrants),
  }));

  return required.filter(
    (permission) =>
      !roles.some(({ roleGrants, saved }) =>
        roleGrants.some((grant) => {
          const node = tree.get(grant.resourceId);
          // Unknown resources and parent group rows never grant access.
          if (!node || node.isParent) return false;
          if (
            `${grant.name}${node.key}` !== permission &&
            grant.name !== permission
          ) {
            return false;
          }
          return (
            firstCappingAncestor(tree, node.id, grant.name, saved) === null
          );
        }),
      ),
  );
}

// zuvy_resources changes only through Role Management admin endpoints, so the
// tree is kept briefly instead of being read on every request.
const TREE_TTL_MS = 30_000;
let treeCache: { tree: ResourceTree; at: number } | null = null;

export function clearResourceTreeCache(): void {
  treeCache = null;
}

export async function loadResourceTree(): Promise<ResourceTree> {
  if (treeCache && Date.now() - treeCache.at < TREE_TTL_MS) {
    return treeCache.tree;
  }
  const nodes = await db
    .select({
      id: zuvyResources.id,
      key: zuvyResources.key,
      parentId: zuvyResources.parentId,
      parentResourceId: zuvyResources.parentResourceId,
      isParent: zuvyResources.isParent,
    })
    .from(zuvyResources);
  const tree = new ResourceTree(nodes);
  treeCache = { tree, at: Date.now() };
  return tree;
}

const toBigInt = (id: number | string | bigint) =>
  typeof id === 'bigint' ? id : BigInt(id);

// The user's role grants in one organization (or global roles when orgId is
// null), parent rows included so ancestor caps can be applied. Super admins
// (a global super_admin role) need no grants.
export async function loadUserGrants(
  userId: number | string | bigint,
  orgId: number | null,
): Promise<{
  superAdmin: boolean;
  roleIds: number[];
  grants: RoleGrant[];
}> {
  const normalizedOrgId =
    orgId !== null && orgId !== undefined && Number.isFinite(Number(orgId))
      ? Number(orgId)
      : null;

  const assigned = await db
    .select({
      roleId: zuvyUserRolesAssigned.roleId,
      roleName: zuvyUserRoles.name,
      roleOrgId: zuvyUserRoles.orgId,
      organizationId: zuvyUserRolesAssigned.organizationId,
    })
    .from(zuvyUserRolesAssigned)
    .innerJoin(
      zuvyUserRoles,
      eq(zuvyUserRolesAssigned.roleId, zuvyUserRoles.id),
    )
    .where(
      and(
        eq(zuvyUserRolesAssigned.userId, toBigInt(userId)),
        normalizedOrgId !== null
          ? or(
              eq(zuvyUserRolesAssigned.organizationId, normalizedOrgId),
              isNull(zuvyUserRolesAssigned.organizationId),
            )
          : isNull(zuvyUserRolesAssigned.organizationId),
      ),
    );

  if (
    assigned.some(
      (row) =>
        row.organizationId === null &&
        row.roleOrgId === null &&
        row.roleName === 'super_admin',
    )
  ) {
    return { superAdmin: true, roleIds: [], grants: [] };
  }

  // Tenant isolation: only roles assigned in this organization (or assigned
  // with NULL organization_id while belonging to this organization itself,
  // never a different org's role with the same name), and only grants saved
  // for this organization.
  const roleIds = [
    ...new Set(
      assigned
        .filter((row) =>
          normalizedOrgId !== null
            ? row.organizationId === normalizedOrgId ||
              (row.organizationId === null && row.roleOrgId === normalizedOrgId)
            : row.organizationId === null && row.roleOrgId === null,
        )
        .map((row) => row.roleId),
    ),
  ];
  if (!roleIds.length) {
    return { superAdmin: false, roleIds: [], grants: [] };
  }

  const grants = await db
    .selectDistinct({
      roleId: zuvyPermissionsRoles.roleId,
      resourceId: zuvyPermissions.resourcesId,
      name: zuvyPermissions.name,
    })
    .from(zuvyPermissionsRoles)
    .innerJoin(
      zuvyPermissions,
      eq(zuvyPermissionsRoles.permissionId, zuvyPermissions.id),
    )
    .where(
      and(
        inArray(zuvyPermissionsRoles.roleId, roleIds),
        normalizedOrgId !== null
          ? eq(zuvyPermissionsRoles.orgId, normalizedOrgId)
          : isNull(zuvyPermissionsRoles.orgId),
      ),
    );

  return { superAdmin: false, roleIds, grants };
}

// Tenant-scoped org membership check: matches direct org assignments AND
// legacy NULL organization_id assignments whose role belongs to `orgId`.
// Never allows a role belonging to another organization to grant membership.
export async function userBelongsToOrg(
  userId: number | string | bigint,
  orgId: number,
): Promise<boolean> {
  const normalizedOrgId = Number(orgId);
  if (!Number.isFinite(normalizedOrgId) || normalizedOrgId <= 0) {
    return false;
  }
  const [membership] = await db
    .select({ id: zuvyUserRolesAssigned.id })
    .from(zuvyUserRolesAssigned)
    .innerJoin(
      zuvyUserRoles,
      eq(zuvyUserRolesAssigned.roleId, zuvyUserRoles.id),
    )
    .where(
      and(
        eq(zuvyUserRolesAssigned.userId, toBigInt(userId)),
        or(
          eq(zuvyUserRolesAssigned.organizationId, normalizedOrgId),
          and(
            isNull(zuvyUserRolesAssigned.organizationId),
            eq(zuvyUserRoles.orgId, normalizedOrgId),
          ),
        ),
      ),
    )
    .limit(1);
  return Boolean(membership);
}

// Returns effective (non-parent, ancestor-uncapped) permission grants for a
// user's roles in `orgId`, deduplicated per (resourceId, permission name).
export function effectiveGrantsFor(
  grants: RoleGrant[],
  tree: ResourceTree,
): RoleGrant[] {
  const byRole = new Map<number, RoleGrant[]>();
  for (const grant of grants) {
    const list = byRole.get(grant.roleId);
    if (list) list.push(grant);
    else byRole.set(grant.roleId, [grant]);
  }
  const effective: RoleGrant[] = [];
  const seen = new Set<string>();
  for (const roleGrants of byRole.values()) {
    const saved = savedNamesByResource(roleGrants);
    for (const grant of roleGrants) {
      const node = tree.get(grant.resourceId);
      if (!node || node.isParent) continue;
      if (firstCappingAncestor(tree, node.id, grant.name, saved) !== null) {
        continue;
      }
      const key = `${grant.resourceId}:${grant.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        effective.push(grant);
      }
    }
  }
  return effective;
}

// Which of `required` the user lacks in `orgId`; empty means access.
export async function findMissingPermissions(
  userId: number | string | bigint,
  required: string[],
  orgId: number | null,
): Promise<string[]> {
  if (!required?.length) return [];
  const { superAdmin, grants } = await loadUserGrants(userId, orgId);
  if (superAdmin) return [];
  if (!grants.length) return [...required];
  return missingPermissions(required, grants, await loadResourceTree());
}

type Executor = Pick<typeof db, 'execute'>;

export interface CapViolation {
  permissionId: number;
  permission: string;
  ancestorId: number;
  ancestorName: string;
  ancestorLevel: string[];
}

// Checks that enabling `permissionIds` on `resourceId` for a role stays
// within every ancestor's saved level for that role (rule 2). Only ancestors
// with something saved limit; nothing is read or written for children.
export async function findAncestorCapViolations(
  tx: Executor,
  resourceId: number,
  roleId: number,
  orgId: number | undefined,
  permissionIds: number[],
): Promise<CapViolation[]> {
  if (!permissionIds.length) return [];
  const orgFilter = orgId !== undefined ? sql`AND g.org_id = ${orgId}` : sql``;
  const ids = sql.join(
    permissionIds.map((id) => sql`${id}`),
    sql`, `,
  );
  // One round trip: the requested permissions' names, then every saved grant
  // the role has on an ancestor (parent_id chain, depth-limited against
  // cycles, plus the group's own row).
  const result = await tx.execute(sql`
    WITH RECURSIVE chain(id, depth) AS (
      SELECT r.parent_id, 1 FROM ${zuvyResources} r
      WHERE r.id = ${resourceId} AND r.parent_id IS NOT NULL
      UNION
      SELECT r.parent_id, c.depth + 1 FROM ${zuvyResources} r
      JOIN chain c ON r.id = c.id
      WHERE r.parent_id IS NOT NULL AND c.depth < 32
    ),
    ancestors(id) AS (
      SELECT id FROM chain
      UNION
      SELECT g.id FROM ${zuvyResources} self
      JOIN ${zuvyResources} g
        ON g.is_parent AND g.parent_resource_id = self.parent_resource_id
      WHERE self.id = ${resourceId} AND NOT self.is_parent
    )
    SELECT 'requested' AS kind, p.id AS "permissionId", p.name AS name,
           NULL::integer AS "resourceId", NULL::text AS "resourceName"
    FROM ${zuvyPermissions} p
    WHERE p.id IN (${ids})
    UNION ALL
    SELECT DISTINCT 'ancestor', NULL::integer, p.name, a.id, ar.display_name
    FROM ancestors a
    JOIN ${zuvyResources} ar ON ar.id = a.id
    JOIN ${zuvyPermissions} p ON p.resource_id = a.id
    JOIN ${zuvyPermissionsRoles} g ON g.permission_id = p.id
    WHERE g.role_id = ${roleId} ${orgFilter}
  `);

  type Row = {
    kind: 'requested' | 'ancestor';
    permissionId: number | null;
    name: string;
    resourceId: number | null;
    resourceName: string | null;
  };
  const rows = (result.rows ?? []) as Row[];
  const requested = rows.filter((row) => row.kind === 'requested');
  const ancestorRows = rows.filter((row) => row.kind === 'ancestor');
  if (!ancestorRows.length) return [];

  const savedByAncestor = new Map<
    number,
    { name: string; saved: Set<string> }
  >();
  for (const row of ancestorRows) {
    const id = Number(row.resourceId);
    let entry = savedByAncestor.get(id);
    if (!entry) {
      entry = { name: row.resourceName ?? String(id), saved: new Set() };
      savedByAncestor.set(id, entry);
    }
    entry.saved.add(row.name.toLowerCase());
  }

  const violations: CapViolation[] = [];
  for (const permission of requested) {
    const needed = ancestorActionFor(permission.name);
    for (const [ancestorId, { name, saved }] of savedByAncestor) {
      if (!saved.has(needed)) {
        violations.push({
          permissionId: Number(permission.permissionId),
          permission: permission.name,
          ancestorId,
          ancestorName: name,
          ancestorLevel: [...saved].sort(),
        });
      }
    }
  }
  return violations;
}
