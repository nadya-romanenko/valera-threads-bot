// Генератор постов через Claude (OpenRouter).
//
// Amy сама пишет драфты постов когда:
//   - очередь почти пустая (cron /api/cron/queue-refill)
//   - пользователь вызвал /generate в Telegram
//
// Каждый сгенерированный пост идёт в Telegram как pending_approval — публикация
// только после ручного ✅. До одобрения файл в queue/ НЕ создаётся (живёт в Redis).

import { listQueue, QueueItem } from './queue';
import {
  ContentGoal,
  GOAL_SPECS,
  pickNextGoal,
} from './content-strategy';
import {
  buildCastdevContextFromTemplate,
  loadFindings,
  pickModuleForDiscovery,
} from './castdev';
import { getBrandVoicePrompt } from './brand';
import { handleAt } from './brand-config';
import { pickFormat, rememberFormat, PostFormat } from './formats';
import { listPendingDrafts } from './post-draft';
import { buildTrendsPromptBlock, buildSingleTrendBlock, TrendPost } from './trends';

// Тонкий wrapper над тем же OpenRouter что в lib/openrouter.ts, но без CommentContext.
async function chat(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  maxTokens = 800
): Promise<string> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY не задан');
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://your-app.vercel.app',
      'X-Title': 'Threads Bot - generator',
    },
    body: JSON.stringify({
      model: 'anthropic/claude-sonnet-4.6',
      messages,
      max_tokens: maxTokens,
      temperature: 0.85, // выше чем для ответов на комменты — нужно разнообразие
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`OpenRouter ${res.status}: ${t}`);
  }
  const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  return data.choices[0]?.message?.content ?? '';
}

export interface GeneratedPost {
  goal: ContentGoal;
  castdev_module?: string; // только для discovery
  format_id?: string; // номер формата из prompts/formats.md, например "07"
  // Готовый текст поста. Аккаунт русскоязычный: текст на РУССКОМ.
  // (Поле называется text_en по историческим причинам — так в шаблоне Amy.)
  text_en: string;
  suggested_filename: string; // например "2026-05-28-discovery-anxiety.md"
  rationale: string; // 1-2 строки на русском — почему такой пост
}

// Последние N постов: опубликованные + одобренные (в очереди) + ждущие одобрения.
// Раньше считались только опубликованные — при пустой истории всегда выходил subscribe.
// Возвращаем элементы в общем виде (goal + первый пост), новые сверху.
interface RecentItem {
  goal: string;
  text: string;
  at: string;
}

async function recentItems(n = 14): Promise<RecentItem[]> {
  const out: RecentItem[] = [];
  const items: QueueItem[] = await listQueue();
  for (const it of items) {
    const status = String(it.frontmatter.status ?? '').toLowerCase();
    if (status !== 'posted' && status !== 'draft' && status !== '') continue;
    out.push({
      goal: String(it.frontmatter.goal ?? 'brand'),
      text: it.posts[0] ?? '',
      at: String(it.frontmatter.published_at ?? it.frontmatter.created ?? it.path),
    });
  }
  try {
    const pending = await listPendingDrafts();
    for (const d of pending) out.push({ goal: d.goal, text: d.text_en, at: d.created_at });
  } catch (e) {
    console.error('pending drafts не прочитались:', e);
  }
  out.sort((a, b) => b.at.localeCompare(a.at));
  return out.slice(0, n);
}

function buildRecentContext(recent: RecentItem[]): string {
  if (recent.length === 0) return '(нет данных о последних постах)';
  return recent
    .map((it, i) => `${i + 1}. [goal: ${it.goal}] ${it.text.slice(0, 200)}…`)
    .join('\n\n');
}

// Узнаём какие цели были у последних N постов — для ротации
function extractRecentGoals(recent: RecentItem[]): ContentGoal[] {
  return recent
    .map((it) => it.goal.toLowerCase() as ContentGoal)
    .filter((g): g is ContentGoal => g === 'subscribe' || g === 'discovery' || g === 'brand');
}

// =====================================================================
// Главная функция — сгенерить пост.
// Если goal=undefined — Amy сама выбирает по ротации.
// =====================================================================
export async function generatePost(
  forceGoal?: ContentGoal,
  opts: { trend?: TrendPost; trendLabel?: string } = {}
): Promise<GeneratedPost> {
  const recent = await recentItems(14);
  const recentGoals = extractRecentGoals(recent);
  // Пост по выбранному треду — по умолчанию discovery (вовлечение)
  const goal = forceGoal ?? (opts.trend ? 'discovery' : pickNextGoal(recentGoals));
  const spec = GOAL_SPECS[goal];

  // Для discovery — выбираем castdev-модуль и загружаем контекст из шаблона
  let castdevBlock = '';
  let castdevModuleId: string | undefined;
  if (goal === 'discovery') {
    const findings = await loadFindings();
    const castdevModule = pickModuleForDiscovery(findings);
    castdevModuleId = castdevModule.id;
    castdevBlock = `\n\n${await buildCastdevContextFromTemplate(findings)}`;
  }

  // Для discovery — тренды дня из Threads (если собраны за последние 2 дня)
  // Если Надя выбрала конкретный тред — пост строится на нём.
  const trendsBlock = opts.trend
    ? buildSingleTrendBlock(opts.trend)
    : goal === 'discovery'
      ? await buildTrendsPromptBlock().catch(() => '')
      : '';

  const recentBlock = buildRecentContext(recent);

  // Формат поста из prompts/formats.md (форматы Тамары, переложенные на бренд)
  const format: PostFormat | null = await pickFormat(goal);
  const formatBlock = format
    ? `

## Формат поста: ${format.id}. ${format.title}
${format.body}

Как работать с форматом:
- Повтори МЕХАНИКУ формата, но напиши новый текст: другая конкретная деталь (блюдо, человек, сцена). Пример не копируй.
- Если структура формата расходится с общей структурой типа выше — следуй формату.
- Для discovery: вопрос в конце должен работать на кастдев-модуль, если он есть.
- Ничего не выдумывай: никаких цифр, отзывов, событий и историй, которых нет в задании.`
    : '';

  const userPrompt = `
Сгенери ОДИН пост для Threads-аккаунта ${handleAt()}.

# Тип поста: ${goal}
${spec.description}

## Структура
${spec.structure}

## Оптимизируем под
${spec.optimize_for}

## Чего НЕ делать
${spec.avoid.map((a) => `- ${a}`).join('\n')}

## Целевая длина первого поста
${spec.target_length_chars[0]}–${spec.target_length_chars[1]} символов.${formatBlock}${castdevBlock}${trendsBlock}

## Язык
Аккаунт русскоязычный, аудитория — Россия. Пиши пост на живом разговорном РУССКОМ языке.

## Последние ${recent.length} постов аккаунта (чтобы не повторяться по теме/хуку/деталям)
${recentBlock}

## Формат ответа — СТРОГО JSON
{
  "text_en": "готовый текст поста НА РУССКОМ, без кавычек",
  "rationale": "1-2 предложения на русском — почему такой пост, что именно ловим"
}

Никаких пояснений вне JSON.
`.trim();

  const raw = await chat(
    [
      { role: 'system', content: await getBrandVoicePrompt() },
      { role: 'user', content: userPrompt },
    ],
    900
  );

  // Парсим JSON (модель иногда оборачивает в ```json)
  let cleaned = raw.trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fenced) cleaned = fenced[1];
  let parsed: { text_en: string; rationale: string };
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`LLM вернул не-JSON: ${raw.slice(0, 300)}`);
  }

  const text = (parsed.text_en ?? '').trim().replace(/^["«'"]|["»'"]$/g, '');
  if (!text) throw new Error(`LLM вернул пустой text_en: ${raw.slice(0, 300)}`);

  if (format) await rememberFormat(format.id);

  // Имя файла: дата + цель + формат + короткий уникальный хвост
  // (slug из текста не делаем — текст русский, латиницы в нём нет)
  const today = new Date().toISOString().slice(0, 10);
  const formatPart = format ? `format${format.id}` : 'free';
  const tail = Date.now().toString(36).slice(-5);
  const filename = `${today}-${goal}-${formatPart}-${tail}.md`;

  const trendNote = opts.trend ? `${opts.trendLabel ?? 'По тренду'}. ` : '';

  return {
    goal,
    castdev_module: castdevModuleId,
    format_id: format?.id,
    text_en: text,
    suggested_filename: filename,
    rationale: (
      trendNote +
      (format
        ? `Формат ${format.id} «${format.title}». ${parsed.rationale ?? ''}`
        : parsed.rationale ?? '')
    ).trim(),
  };
}
