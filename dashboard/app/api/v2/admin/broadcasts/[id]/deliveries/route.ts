// Thin alias of the canonical v1 route (ADR-012 #1099); kept so deployed nodes/clients keep working.
export { GET } from '@/app/api/v1/admin/broadcasts/[id]/deliveries/route';
export const dynamic = 'force-dynamic';
