// Deprecated (#1099): moved to /api/v1/security/nodes. Same handlers, kept for existing callers.
export { GET } from '@/app/api/v1/security/nodes/route';
export const maxDuration = 120; // Allow up to 120 seconds for full scan
export const dynamic = 'force-dynamic';
