import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BRUSSELS_TZ = 'Europe/Brussels';

function getDatePartsInTz(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(date);
  const lookup = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');

  return {
    year: lookup('year'),
    month: lookup('month'),
    day: lookup('day'),
    hour: lookup('hour') % 24,
    minute: lookup('minute'),
    second: lookup('second'),
  };
}

function getTzOffsetMs(date: Date, timeZone: string): number {
  const p = getDatePartsInTz(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedMidnightToUtc(
  year: number,
  month: number,
  day: number,
  timeZone: string
): Date {
  const guessUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  const offset1 = getTzOffsetMs(new Date(guessUtcMs), timeZone);
  const offset2 = getTzOffsetMs(new Date(guessUtcMs - offset1), timeZone);
  return new Date(guessUtcMs - offset2);
}

function getYesterdayBoundsBrussels(now: Date = new Date()) {
  const today = getDatePartsInTz(now, BRUSSELS_TZ);
  const yesterday = new Date(Date.UTC(today.year, today.month - 1, today.day - 1));
  const yYear = yesterday.getUTCFullYear();
  const yMonth = yesterday.getUTCMonth() + 1;
  const yDay = yesterday.getUTCDate();

  const startUtc = zonedMidnightToUtc(yYear, yMonth, yDay, BRUSSELS_TZ);
  const endUtc = zonedMidnightToUtc(today.year, today.month, today.day, BRUSSELS_TZ);
  const dateLabel = `${yYear}-${String(yMonth).padStart(2, '0')}-${String(yDay).padStart(2, '0')}`;

  return { dateLabel, startUtc, endUtc };
}

function isAuthorized(request: NextRequest): boolean | null {
  const expectedToken = process.env.CARDEO_STATS_TOKEN?.trim();
  if (!expectedToken) {
    return null;
  }

  const authHeader = request.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }

  const receivedToken = authHeader.slice('Bearer '.length).trim();
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  const receivedBuf = Buffer.from(receivedToken, 'utf8');

  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, receivedBuf);
}

export async function GET(request: NextRequest) {
  const auth = isAuthorized(request);
  if (auth === null) {
    return NextResponse.json(
      { error: 'CARDEO_STATS_TOKEN non configuré' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (!auth) {
    return NextResponse.json(
      { error: 'Non autorisé' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const { dateLabel, startUtc, endUtc } = getYesterdayBoundsBrussels();
  const dateRange = { gte: startUtc, lt: endUtc };
  const stampWhere = {
    createdAt: dateRange,
    type: 'EARN',
    amount: { gt: 0 },
    company: { systemType: 'STAMPS' as const },
  };

  try {
    const [summary, byType] = await Promise.all([
      prisma.transaction.aggregate({
        where: stampWhere,
        _count: { _all: true },
        _sum: { amount: true },
      }),
      prisma.transaction.groupBy({
        by: ['type'],
        where: { createdAt: dateRange },
        _count: { _all: true },
        _sum: { amount: true },
      }),
    ]);

    return NextResponse.json(
      {
        date: dateLabel,
        timezone: BRUSSELS_TZ,
        window_utc: {
          start: startUtc.toISOString(),
          end: endUtc.toISOString(),
        },
        stamp_events: summary._count._all,
        stamps_total: summary._sum.amount ?? 0,
        by_type: byType.map((row) => ({
          type: row.type,
          count: row._count._all,
          amount_sum: row._sum.amount ?? 0,
        })),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[api/internal/daily-stats]', error);
    return NextResponse.json(
      { error: 'Erreur lors de la lecture des statistiques' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}