/** Keep route authorization and future role expansion in one permission map. */
export const ADMIN_PERMISSIONS = [
  'sources.read',
  'sources.manage',
  'sync.read',
  'sync.run',
  'cache.read',
  'cache.manage',
  'users.manage',
  'audit.read',
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];
export type AdminRole = 'admin' | 'operator' | 'auditor';

const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  admin: ADMIN_PERMISSIONS,
  operator: [
    'sources.read',
    'sync.read',
    'sync.run',
    'cache.read',
    'cache.manage',
  ],
  auditor: ['sources.read', 'sync.read', 'cache.read', 'audit.read'],
};

export function permissionsForRole(role: string): readonly AdminPermission[] {
  return Object.hasOwn(ROLE_PERMISSIONS, role)
    ? ROLE_PERMISSIONS[role as AdminRole]
    : [];
}

export function hasPermission(
  role: string,
  permission: AdminPermission,
): boolean {
  return permissionsForRole(role).includes(permission);
}
