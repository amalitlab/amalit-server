/** Stub for the red-first commit (#7194): every export throws until the implementation lands. */
export class FirstAdminError extends Error {}
export const FIRST_ADMIN_LOCK_KEY = 'first-platform-admin';
export const FIRST_ADMIN_ACTOR = 'host-script';
export function parseFirstAdminArgs(_argv: string[]): { email?: string; help: boolean } {
  throw new Error('not implemented');
}
export async function promoteFirstAdmin(_db: unknown, _input: { email: string }): Promise<{ user: { id: string }; before: string[]; after: string[] }> {
  throw new Error('not implemented');
}
