// Cron (GitHub Actions, каждый день 04:30 UTC = 7:30 МСК) — тренды дня из Threads.
// Apify ищет посты по словам из prompts/trends.md, топ-10 → Redis + Telegram.
import { NextResponse } from 'next/server';
import { collectTrends, formatTrendsMessage, trendsKeyboard } from '@/lib/trends';
import { sendTelegram } from '@/lib/telegram';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function verifyAuth(req: Request): boolean {
  const auth = req.headers.get('authorization') ?? '';
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  return auth === `Bearer ${secret}`;
}

export async function GET(req: Request) {
  if (!verifyAuth(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  try {
    const snap = await collectTrends();
    await sendTelegram(formatTrendsMessage(snap), {
      disablePreview: true,
      inlineKeyboard: trendsKeyboard(snap),
    });
    return NextResponse.json({ status: 'ok', scanned: snap.scanned, top: snap.top.length });
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 400);
    await sendTelegram(`<b>⚠️ Тренды дня не собрались:</b>\n<pre>${msg.replace(/</g, '&lt;')}</pre>`).catch(() => {});
    return NextResponse.json({ status: 'error', error: msg }, { status: 500 });
  }
}
