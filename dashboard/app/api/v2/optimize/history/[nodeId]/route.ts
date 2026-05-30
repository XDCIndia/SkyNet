import { NextRequest, NextResponse } from 'next/server';
import { getHistory } from '@/services/optimization-engine';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ nodeId: string }> }) {
  const { nodeId } = await params;
  const history = await getHistory(nodeId);
  return NextResponse.json({ nodeId, history });
}
