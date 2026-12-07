// Тренды дня из Threads через Apify (актор aurelix/threads-scraper).
//
// Раз в день (GitHub Actions → /api/cron/trends):
//   1) берём ключевые слова и фильтр темы из prompts/trends.md;
//   2) Apify ищет по каждому слову до N постов (~$0.80 за 1000 постов);
//   3) оставляем русские посты по теме (фильтр) за последние 3 дня и считаем «обсуждаемость»:
//        ответы×3 + репосты×2 + лайки×0.2;
//   4) топ-10 сохраняем в Redis (trends:latest) и шлём в Telegram «🔥 Тренды дня».
// Генератор discovery-постов берёт топ-5 как подсказку: тему/механику, но текст свой.

import { loadTemplate } from './load-template';
import { get, set } from './redis';
import type { InlineKeyboard } from './telegram';

export const TRENDS_KEY = 'trends:latest';
const ACTOR = 'aurelix~threads-scraper';
const MAX_AGE_DAYS = 3;
const TOP_N = 10;
const DEFAULT_PER_TERM = 20;

export interface TrendPost {
  text: string;
  url: string;
  author: string;
  search_term: string;
  published_at: string;
  likes: number;
  replies: number;
  reposts: number;
  score: number;
}

export interface TrendsSnapshot {
  collected_at: string;
  terms: string[];
  scanned: number;
  top: TrendPost[];
}

// prompts/trends.md:
//   «## Слова»  — список «- слово», по ним ищем в Threads;
//   «## Фильтр» — список «- кусочек слова»: пост берём, только если в тексте есть
//                 хотя бы один из них (без учёта регистра). Пустой фильтр — берём всё.
//   строка «Постов на слово: 20» — сколько постов искать по каждому слову.
export interface TrendsConfig {
  terms: string[];
  filter: string[];
  perTerm: number;
}

export function parseTrendsConfig(md: string): TrendsConfig {
  const terms: string[] = [];
  const filter: string[] = [];
  let perTerm = DEFAULT_PER_TERM;
  let section: 'terms' | 'filter' | null = null;
  for (const line of md.split('\n')) {
    const per = line.match(/постов на слово:\s*(\d+)/i);
    if (per) perTerm = Math.min(100, Math.max(5, Number(per[1])));
    const h = line.match(/^##\s+(.+)$/);
    if (h) {
      const name = h[1].toLowerCase();
      section = name.startsWith('слова') ? 'terms' : name.startsWith('фильтр') ? 'filter' : null;
      continue;
    }
    const m = line.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (!m || !section) continue;
    const value = m[1].replace(/[`*]/g, '').trim();
    if (!value || value.startsWith('(')) continue;
    if (section === 'terms') terms.push(value);
    else filter.push(value.toLowerCase());
  }
  return { terms, filter, perTerm };
}

// Пост про нашу тему? Русский текст + хотя бы одно слово из фильтра.
export function matchesTopic(text: string, filter: string[]): boolean {
  if (!/[а-яё]/i.test(text)) return false;
  if (filter.length === 0) return true;
  const t = text.toLowerCase();
  return filter.some((w) => t.includes(w));
}

export function scorePost(p: { likes: number; replies: number; reposts: number }): number {
  return p.replies * 3 + p.reposts * 2 + p.likes * 0.2;
}

function num(x: unknown): number {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

async function runApify(terms: string[], perTerm: number): Promise<any[]> {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error('APIFY_TOKEN не задан (Vercel → Settings → Environment Variables)');
  const url =
    `https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items` +
    `?timeout=240&clean=true&format=json`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({
      searchTerms: terms,
      profiles: [], // по умолчанию у актора стоит @nasa — явно отключаем
      posts: [],
      maxPostsPerSource: perTerm,
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Apify ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export function pickTop(
  items: any[],
  filter: string[] = [],
  now = Date.now()
): { scanned: number; top: TrendPost[] } {
  const minTime = now - MAX_AGE_DAYS * 24 * 3600 * 1000;
  const seen = new Set<string>();
  const posts: TrendPost[] = [];
  for (const it of items) {
    if (!it || it.error || it.is_reply) continue;
    const text = String(it.text ?? '').trim();
    if (!text || !matchesTopic(text, filter)) continue;
    const t = Date.parse(String(it.published_at ?? ''));
    if (Number.isFinite(t) && t < minTime) continue;
    const key = String(it.post_id ?? it.url ?? text.slice(0, 80));
    if (seen.has(key)) continue;
    seen.add(key);
    const p = {
      text,
      url: String(it.url ?? it.source_url ?? ''),
      author: String(it.author_username ?? ''),
      search_term: String(it.search_term ?? ''),
      published_at: String(it.published_at ?? ''),
      likes: num(it.like_count),
      replies: num(it.reply_count),
      reposts: num(it.repost_count),
      score: 0,
    };
    p.score = Math.round(scorePost(p) * 10) / 10;
    posts.push(p);
  }
  posts.sort((a, b) => b.score - a.score);
  return { scanned: items.length, top: posts.slice(0, TOP_N) };
}

export async function collectTrends(): Promise<TrendsSnapshot> {
  const { terms, filter, perTerm } = parseTrendsConfig(await loadTemplate('trends.md'));
  if (terms.length === 0) throw new Error('В prompts/trends.md нет ключевых слов');
  const items = await runApify(terms, perTerm);
  const { scanned, top } = pickTop(items, filter);
  const snap: TrendsSnapshot = { collected_at: new Date().toISOString(), terms, scanned, top };
  await set(TRENDS_KEY, snap);
  return snap;
}

export async function getLatestTrends(): Promise<TrendsSnapshot | null> {
  return await get<TrendsSnapshot>(TRENDS_KEY).catch(() => null);
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatTrendsMessage(snap: TrendsSnapshot): string {
  if (snap.top.length === 0) {
    return `<b>🔥 Тренды дня</b>\n\nСвежих постов за ${MAX_AGE_DAYS} дня не нашлось (просмотрено ${snap.scanned}).`;
  }
  const lines = snap.top.map((p, i) => {
    const text = esc(p.text.replace(/\s+/g, ' ').slice(0, 220));
    const stats = `💬 ${p.replies} · 🔁 ${p.reposts} · ❤️ ${p.likes}`;
    const link = p.url ? ` <a href="${esc(p.url)}">пост</a>` : '';
    return `<b>${i + 1}.</b> ${text}${p.text.length > 220 ? '…' : ''}\n${stats} · «${esc(p.search_term)}»${link}`;
  });
  return (
    `<b>🔥 Тренды дня</b> (просмотрено ${snap.scanned} постов)\n\n` +
    lines.join('\n\n') +
    `\n\n✍️ Нажми номер внизу — Валера напишет пост по этому треду и пришлёт на одобрение.`
  );
}

// Метка снимка трендов для кнопок: чтобы кнопка из старого сообщения
// не написала пост по чужому треду, когда тренды уже обновились.
export function trendsStamp(snap: TrendsSnapshot): string {
  return Date.parse(snap.collected_at).toString(36);
}

// Кнопки «✍️ 1» … «✍️ 10» под сообщением с трендами (по 5 в ряд).
export function trendsKeyboard(snap: TrendsSnapshot): InlineKeyboard | undefined {
  if (snap.top.length === 0) return undefined;
  const stamp = trendsStamp(snap);
  const rows: InlineKeyboard = [];
  snap.top.forEach((_, i) => {
    if (i % 5 === 0) rows.push([]);
    rows[rows.length - 1].push({ text: `✍️ ${i + 1}`, callback_data: `tr_gen:${stamp}-${i}` });
  });
  return rows;
}

// Блок для промпта: пост по одному конкретному треду, который выбрала Надя.
export function buildSingleTrendBlock(p: TrendPost): string {
  return `

## Основа поста — тред из Threads, который выбрала хозяйка аккаунта
[💬${p.replies} 🔁${p.reposts} ❤️${p.likes}] ${p.text.replace(/\s+/g, ' ').slice(0, 600)}

Как использовать:
- Напиши пост на ТУ ЖЕ ТЕМУ или с той же механикой (о чём спорят, что узнают, на что хочется ответить).
- Текст полностью свой, в голосе бренда. Не цитируй, не пересказывай близко к тексту, не упоминай автора и сам тред.
- Чужие истории не присваивай: личные детали — только из банка реальных историй, иначе общее наблюдение.`;
}

// Блок для промпта генератора (топ-5, только свежие — не старше 2 суток).
export async function buildTrendsPromptBlock(): Promise<string> {
  const snap = await getLatestTrends();
  if (!snap || snap.top.length === 0) return '';
  if (Date.now() - Date.parse(snap.collected_at) > 2 * 24 * 3600 * 1000) return '';
  const list = snap.top
    .slice(0, 5)
    .map((p, i) => `${i + 1}. [💬${p.replies} 🔁${p.reposts} ❤️${p.likes}] ${p.text.replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n');
  return `

## Тренды дня в Threads (самые обсуждаемые посты за 3 дня)
${list}

Как использовать тренды:
- Если тренд ложится на тип поста и формат — возьми его ТЕМУ или МЕХАНИКУ (о чём спорят, что узнают).
- Текст пиши свой, в голосе бренда. Не цитируй, не пересказывай и не упоминай авторов и сами посты.
- Если ни один тренд не подходит — просто игнорируй этот блок.`;
}
