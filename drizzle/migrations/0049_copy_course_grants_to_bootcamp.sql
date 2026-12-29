-- Preserve existing access when Bootcamp endpoints enforce the Course Studio
-- child resource ("Bootcamp": viewBootcamp, createBootcamp, editBootcamp,
-- deleteBootcamp) instead of the legacy standalone "Course" resource.
--
-- For every (role_id, org_id) that already has legacy Course CRUD grants
-- (view, create, edit, delete) and NO grants on Bootcamp yet, copy those exact
-- same CRUD actions to Bootcamp.
--
-- Safety guarantees:
--   - Does NOT read or copy from CourseParent (parent grants never grant
--     child access).
--   - Does NOT overwrite or touch any role/org that already has Bootcamp
--     grants configured in Role Management.
--   - Preserves all existing Course grants intact.
--   - Uses ON CONFLICT DO NOTHING so it is safe to run more than once.
--   - Does NOT hardcode resource IDs or permission IDs.
--
-- Run after 0048_nest_course_studio_resources.sql.

BEGIN;

INSERT INTO "zuvy_permissions_roles" ("permission_id", "role_id", "org_id")
SELECT DISTINCT bp.id, g.role_id, g.org_id
FROM "zuvy_permissions_roles" g
JOIN "zuvy_permissions" cp ON cp.id = g.permission_id
JOIN "zuvy_resources" cr ON cr.id = cp.resource_id AND cr.key = 'Course' AND NOT cr.is_parent
JOIN "zuvy_resources" br ON br.key = 'Bootcamp' AND NOT br.is_parent
JOIN "zuvy_permissions" bp ON bp.resource_id = br.id AND bp.name = cp.name
WHERE cp.name IN ('view', 'create', 'edit', 'delete')
  AND NOT EXISTS (
    SELECT 1
    FROM "zuvy_permissions_roles" existing
    JOIN "zuvy_permissions" ep ON ep.id = existing.permission_id
    WHERE existing.role_id = g.role_id
      AND existing.org_id = g.org_id
      AND ep.resource_id = br.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "zuvy_permissions_roles" parent_g
    JOIN "zuvy_permissions" pp ON pp.id = parent_g.permission_id
    JOIN "zuvy_resources" pr ON pr.id = pp.resource_id
    WHERE parent_g.role_id = g.role_id
      AND parent_g.org_id = g.org_id
      AND pr.is_parent
      AND pr.parent_resource_id = br.parent_resource_id
  )
ON CONFLICT DO NOTHING;

COMMIT;
