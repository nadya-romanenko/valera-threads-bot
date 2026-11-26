// Форматы постов (prompts/formats.md) — 30 форматов Тамары, переложенные на бренд.
//
// Генератор берёт ОДИН формат на каждый пост:
//   - тип формата (subscribe / discovery / brand) совпадает с типом поста;
//   - форматы с ⚠️ (нужны реальные факты) и со скриншотом генератор сам НЕ берёт —
//     факты и картинки ему взять неоткуда, а выдумывать нельзя (см. brand-voice.md);
//   - последние использованные форматы не повторяются (храним в Redis).
//
// Текст форматов правится только в prompts/formats.md. Заголовок каждого формата
// в markdown должен оставаться в виде:
//   ## 07. Название — subscribe
//   ## 05. Название — subscribe ⚠️

import { loadTemplate } from './load-template';
import { get, set } from './redis';
import type { ContentGoal } from './content-strategy';

export interface PostFormat {
  id: string; // "07"
  title: string; // "Необычное сочетание противоположностей"
  goal: ContentGoal;
  needsFacts: boolean; // ⚠️ — держится на реальных цифрах/событиях/историях
  needsScreenshot: boolean; // к посту нужна картинка
  body: string; // механика + пример
}

const RECENT_KEY = 'formats:recent';
const RECENT_SIZE = 3; // столько последних форматов не повторяем

const HEADING_RE = /^##\s+(\d{2})\.\s+(.+?)\s+—\s+(subscribe|discovery|brand)\s*(⚠️)?\s*$/;

export function parseFormats(markdown: string): PostFormat[] {
  const lines = markdown.split('\n');
  const formats: PostFormat[] = [];
  let current: PostFormat | null = null;
  let bodyLines: string[] = [];

  const flush = () => {
    if (!current) return;
    current.body = bodyLines.join('\n').trim();
    current.needsScreenshot = /нужен скриншот|\[скриншот/i.test(current.body);
    formats.push(current);
    current = null;
    bodyLines = [];
  };

  for (const line of lines) {
    const m = line.match(HEADING_RE);
    if (m) {
      flush();
      current = {
        id: m[1],
        title: m[2].trim(),
        goal: m[3] as ContentGoal,
        needsFacts: Boolean(m[4]),
        needsScreenshot: false,
        body: '',
      };
      continue;
    }
    // Следующий раздел верхнего уровня или разделитель — конец формата
    if (current && (line.startsWith('## ') || line.trim() === '---')) {
      flush();
      continue;
    }
    if (current) bodyLines.push(line);
  }
  flush();
  return formats;
}

export async function loadFormats(): Promise<PostFormat[]> {
  const md = await loadTemplate('formats.md');
  return parseFormats(md);
}

async function recentFormatIds(): Promise<string[]> {
  const list = await get<string[]>(RECENT_KEY).catch(() => null);
  return Array.isArray(list) ? list : [];
}

// Запомнить формат как использованный (вызывать после генерации поста).
export async function rememberFormat(id: string): Promise<void> {
  const recent = await recentFormatIds();
  const next = [id, ...recent.filter((x) => x !== id)].slice(0, RECENT_SIZE);
  await set(RECENT_KEY, next).catch(() => {});
}

// Выбрать формат под тип поста. Возвращает null, если подходящих нет
// (тогда генератор пишет пост просто по структуре типа, как раньше).
export async function pickFormat(goal: ContentGoal): Promise<PostFormat | null> {
  let formats: PostFormat[];
  try {
    formats = await loadFormats();
  } catch (e) {
    console.error('formats.md не прочитался:', e);
    return null;
  }

  const usable = formats.filter(
    (f) => f.goal === goal && !f.needsFacts && !f.needsScreenshot
  );
  if (usable.length === 0) return null;

  const recent = await recentFormatIds();
  const fresh = usable.filter((f) => !recent.includes(f.id));
  const pool = fresh.length > 0 ? fresh : usable;
  return pool[Math.floor(Math.random() * pool.length)];
}
