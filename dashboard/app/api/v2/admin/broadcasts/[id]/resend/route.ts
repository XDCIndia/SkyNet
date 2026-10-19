// Thin alias of the canonical v1 route (ADR-012 #1099); kept so deployed nodes/clients keep working.
export { POST } from '@/app/api/v1/admin/broadcasts/[id]/resend/route';
export const dynamic = 'force-dynamic';
