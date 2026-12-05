export interface Item {
  id: number;
  name: string;
  description: string | null;
}

export function capitalizeFirstLetter(value: string): string {
  if (!value) return value;

  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function convertToPascalCaseWithSpaces(items: Item[]): Item[] {
  return items.map((item) => {
    const processedName = convertNameToPascalWithSpaces(item.name);

    return {
      ...item,
      name: processedName,
    };
  });
}

function convertNameToPascalWithSpaces(name: string): string {
  // If the name already contains spaces, maintain them and just capitalize each word
  if (name.includes(' ')) {
    return name
      .split(' ')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join(' ');
  }

  // If no spaces, then it's camelCase or PascalCase - split by capital letters
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

declare global {
  interface BigInt {
    toJSON(): string;
  }
}

(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

export enum Role {
  SUPER_ADMIN = 'super_admin',
  ADMIN = 'admin',
  OPS = 'ops',
  INSTRUCTOR = 'instructor',
}

// Mentorship is the only course-scoped resource: its role assignments are
// stored per course (zuvy_permissions_roles.bootcamp_id).
export const MENTORSHIP_RESOURCE_KEY = 'Mentorship';
// Permission names are "<action><resource key>" (see
// PermissionsAllocationService.getAllPermissions): 'view' on Mentorship.
export const VIEW_MENTORSHIP_PERMISSION = `view${MENTORSHIP_RESOURCE_KEY}`;

// utils/resource-keys.ts (single source of truth)
export const ResourceKeys = [
  'Course',
  'User',
  'Bootcamp',
  'Mcq',
  'CodingQuestion',
  'OpendEnded',
  'Topic',
  'Module',
  'Question',
  'Batch',
  'Student',
  'Submission',
  'Setting',
  'Chapter',
  'RolesAndPermission',
  'organization',
] as const;
export type ResourceKey = (typeof ResourceKeys)[number];

// utils/resources.ts
export const ResourceList = {
  course: {
    read: 'viewCourse',
    create: 'createCourse',
    edit: 'editCourse',
    delete: 'deleteCourse',
    publish: 'publishCourse',
  },
  question: {
    read: 'viewQuestion',
    create: 'createQuestion',
    edit: 'editQuestion',
    delete: 'deleteQuestion',
    download: 'downloadQuestion',
  },
  user: {
    read: 'viewUser',
    create: 'createUser',
    edit: 'editUser',
    delete: 'deleteUser',
    assign: 'assignUser',
  },
  batch: {
    read: 'viewBatch',
    create: 'createBatch',
    edit: 'editBatch',
    delete: 'deleteBatch',
  },
  rolesandpermission: {
    read: 'viewRolesAndPermission',
    create: 'createRolesAndPermission',
    edit: 'editRolesAndPermission',
    delete: 'deleteRolesAndPermission',
    assign: 'assignRolesAndPermission',
  },
  module: {
    read: 'viewModule',
    create: 'createModule',
    edit: 'editModule',
    delete: 'deleteModule',
    lock: 'lockModule',
  },
  student: {
    read: 'viewStudent',
    create: 'createStudent',
    edit: 'editStudent',
    delete: 'deleteStudent',
  },
  submission: {
    read: 'viewSubmission',
    create: 'createSubmission',
    edit: 'editSubmission',
    delete: 'deleteSubmission',
    re_attempt: 'reattemptSubmission',
    download: 'downloadSubmission',
  },
  setting: {
    read: 'viewSetting',
    create: 'createSetting',
    edit: 'editSetting',
    delete: 'deleteSetting',
  },
  chapter: {
    read: 'viewChapter',
    create: 'createChapter',
    edit: 'editChapter',
    delete: 'deleteChapter',
  },
  mcq: {
    read: 'viewMcq',
    create: 'createMcq',
    edit: 'editMcq',
    delete: 'deleteMcq',
  },
  codingquestion: {
    read: 'viewCodingQuestion',
    create: 'createCodingQuestion',
    edit: 'editCodingQuestion',
    delete: 'deleteCodingQuestion',
  },
  opendended: {
    read: 'viewOpendEnded',
    create: 'createOpendEnded',
    edit: 'editOpendEnded',
    delete: 'deleteOpendEnded',
  },
  bootcamp: {
    read: 'viewBootcamp',
    create: 'createBootcamp',
    edit: 'editBootcamp',
    delete: 'deleteBootcamp',
  },
  topic: {
    read: 'viewTopic',
    create: 'createTopic',
    edit: 'editTopic',
    delete: 'deleteTopic',
  },
  organization: {
    read: 'viewOrg',
    create: 'createOrg',
    edit: 'editOrg',
    delete: 'deleteOrg',
  },
} as const;
