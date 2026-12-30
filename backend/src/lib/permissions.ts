// ── Roles and permissions — the one place they are decided ───────────────────
//   owner    Cara. Everything, and the only role that can change an owner.
//   admin    Everything an owner can do — delete/archive, grant permissions,
//            door codes, bulk reassign, regenerate/resend, import/export,
//            Settings, Manage Users — EXCEPT remove, disable or demote an
//            owner, or make someone an owner.
//   manager  Day-to-day custody. Destructive actions only with Cara's
//            per-person grant (can_delete).

export type Role = 'owner' | 'admin' | 'manager';
export const ROLES: Role[] = ['owner', 'admin', 'manager'];

type Who = { role?: string | null; can_delete?: boolean | number | null } | null | undefined;

/** Owner or Admin: the full set of administrative permissions. */
export const isAdmin = (m: Who): boolean => m?.role === 'owner' || m?.role === 'admin';
export const isOwner = (m: Who): boolean => m?.role === 'owner';
/** Delete / archive / corrections / door codes: admins always; managers only with the grant. */
export const canDelete = (m: Who): boolean => isAdmin(m) || !!m?.can_delete;

export const DENIED_ADMIN = 'This needs an Owner or Admin.';
export const DENIED_DELETE = 'Delete access required — ask an Owner or Admin.';
