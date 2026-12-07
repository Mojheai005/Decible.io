// ===========================================
// SCHEDULED: PROVIDER BALANCE CHECK
// ===========================================
// Reads the Smallest, Fish and Kie balances and alerts below a threshold
// (see src/lib/provider-balances.ts, which also runs this check on its own
// every 30 minutes after voice requests).
//
// Called daily by Vercel Cron (vercel.json), which sends CRON_SECRET as a
// bearer token. Also callable by hand: GET with header x-admin-secret: <ADMIN_API_SECRET>.
// ===========================================

import { NextRequest, NextResponse } from 'next/server';
import { checkProviderBalances } from '@/lib/provider-balances';
import { safeEqual } from '@/lib/secure-compare';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function authorised(request: NextRequest): boolean {
    const cron = process.env.CRON_SECRET;
    const admin = process.env.ADMIN_API_SECRET;
    return (!!cron && safeEqual(request.headers.get('authorization'), `Bearer ${cron}`))
        || (!!admin && safeEqual(request.headers.get('x-admin-secret'), admin));
}

export async function GET(request: NextRequest) {
    if (!process.env.CRON_SECRET && !process.env.ADMIN_API_SECRET) {
        return NextResponse.json({ error: 'CRON_SECRET or ADMIN_API_SECRET must be configured' }, { status: 503 });
    }
    if (!authorised(request)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return NextResponse.json(await checkProviderBalances());
}
