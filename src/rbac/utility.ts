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

// utils/resource-keys.ts (single source of truth)
export const ResourceKeys = [
  'Course',
  'CourseParent',
  'QuestionBankParent',
  'RolesAndPermissionParent',
  'Curriculum',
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
  curriculum: {
    read: 'viewCurriculum',
    create: 'createCurriculum',
    edit: 'editCurriculum',
    delete: 'deleteCurriculum',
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

// The smallest Role Management level that covers a set of granted permission
// names (view, create, edit, delete): a parent at this level hides none of
// the children it was computed from.
//   create and delete -> view, create, edit, delete
//   create            -> view, create, edit
//   edit and delete   -> view, edit, delete
//   edit              -> view, edit
//   delete            -> view, delete
//   view only         -> view
export function coveringPermissionNames(
  granted: Iterable<string>,
): Set<string> {
  const names = new Set([...granted].map((name) => name.toLowerCase()));
  const covering = new Set<string>();
  if (!['view', 'create', 'edit', 'delete'].some((name) => names.has(name))) {
    return covering;
  }
  covering.add('view');
  if (names.has('create')) covering.add('create');
  if (names.has('create') || names.has('edit')) covering.add('edit');
  if (names.has('delete')) covering.add('delete');
  return covering;
}
