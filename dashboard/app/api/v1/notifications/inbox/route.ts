import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || 'unread';
    const limit = parseInt(searchParams.get('limit') || '50', 10);

    const result = await query(
      `SELECT id, type, title, message, reference_type, reference_id, status, created_at, read_at
       FROM skynet.notifications
       WHERE status = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [status, Math.max(1, Math.min(100, limit))]
    );

    const unreadCount = await query(
      `SELECT COUNT(*) AS count FROM skynet.notifications WHERE status = 'unread'`
    );

    return NextResponse.json({
      notifications: result.rows.map((row) => ({
        id: row.id,
        type: row.type,
        title: row.title,
        message: row.message,
        referenceType: row.reference_type,
        referenceId: row.reference_id,
        status: row.status,
        createdAt: row.created_at,
        readAt: row.read_at,
      })),
      unreadCount: parseInt(unreadCount.rows[0].count, 10),
      total: result.rowCount,
    });
  } catch (error: any) {
    console.error('Error fetching notifications:', error);
    return NextResponse.json(
      { error: 'Failed to fetch notifications', detail: error.message },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const body = await request.json();
    const { id, markAll } = body;

    if (markAll) {
      await query(
        `UPDATE skynet.notifications
         SET status = 'read', read_at = NOW()
         WHERE status = 'unread'`
      );
      return NextResponse.json({ ok: true, message: 'All notifications marked read' });
    }

    if (!id) {
      return NextResponse.json({ error: 'Missing id' }, { status: 400 });
    }

    await query(
      `UPDATE skynet.notifications
       SET status = 'read', read_at = NOW()
       WHERE id = $1`,
      [id]
    );

    return NextResponse.json({ ok: true, message: 'Notification marked read' });
  } catch (error: any) {
    console.error('Error updating notification:', error);
    return NextResponse.json(
      { error: 'Failed to update notification', detail: error.message },
      { status: 500 }
    );
  }
}
