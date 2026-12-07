// Контент-стратегия Threads-аккаунта бренда.
// Текстовые описания целей продублированы в prompts/content-strategy.md
// для редактирования человеком; при изменении правь оба места ИЛИ см. README.
//
// Два основных типа постов:
//   - subscribe  — на рост подписок. Даёт ценность / инсайт / фреймворк.
//                  Структура: сильный хук → инсайт → доказательство → micro-CTA.
//                  Без вопроса в конце (вопрос конкурирует с "follow").
//   - discovery  — на сбор глубоких комментов (кастдев).
//                  Структура: короткий провокационный хук → контр-интуитивный тейк → точечный вопрос.
//                  Вопрос ОБЯЗАТЕЛЕН и идёт из castdev-модуля (см. lib/castdev.ts).
//   - brand      — обычный warm-content для присутствия (как большинство сейчас).
//                  Тёплая зарисовка, бытовая деталь, без жёсткой цели.
//
// Соотношение по умолчанию: 70% discovery / 20% subscribe / 10% brand
// (приоритет аккаунта — охват и вовлечённость, см. prompts/content-strategy.md).

export type ContentGoal = 'subscribe' | 'discovery' | 'brand';

export interface GoalSpec {
  goal: ContentGoal;
  description: string;
  // Структурные требования к посту
  structure: string;
  // Что должно ПРИВЛЕЧЬ нужное действие
  optimize_for: string;
  // Анти-паттерны
  avoid: string[];
  // Целевая длина первого поста (символов)
  target_length_chars: [number, number]; // min, max
}

export const GOAL_SPECS: Record<ContentGoal, GoalSpec> = {
  subscribe: {
    goal: 'subscribe',
    description:
      'Цель — рост подписок. Пост должен дать читателю что-то ценное (инсайт, фреймворк, история с поворотом) так, чтобы он подумал «хочу видеть больше от этого автора».',
    structure:
      '1) Сильный хук (вынуждает остановить скролл) — конкретная деталь, неожиданное утверждение, обещание ценности. ' +
      '2) Развёртка — короткий инсайт / мини-фреймворк / поворот истории. ' +
      '3) Опционально доказательство — конкретный пример / маленькая история. ' +
      '4) Закрытие — мысль которая «оставляет послевкусие». БЕЗ открытого вопроса в конце.',
    optimize_for:
      'Запоминаемость, ценность, чувство «я хочу видеть таких людей в ленте». Подписка > комментарий.',
    avoid: [
      'Открытый вопрос в конце — конкурирует с действием "follow"',
      'Длинные треды — лучше один сильный пост чем 5 средних',
      'Прямые CTA "follow me" — отталкивает',
      'Абстракции без конкретных деталей',
    ],
    target_length_chars: [300, 500],
  },
  discovery: {
    goal: 'discovery',
    description:
      'Цель — собрать глубокие комменты от целевой аудитории (мягкий кастдев). Пост должен задеть, провоцировать узнавание, и закончиться точечным вопросом, на который хочется ответить честно — не «согласна» / «классно».',
    structure:
      '1) Короткий хук (1-2 строки) — наблюдение которое аудитория узнаёт как «и у меня так». ' +
      '2) Контр-интуитивный тейк или признание (1-2 строки) — то что обычно НЕ говорят вслух. ' +
      '3) Конкретный вопрос из castdev-модуля — открытый, точечный, не «как вы храните фото». ' +
      'Вопрос должен быть лёгким на ответ (не интервью) но глубоким (не да/нет).',
    optimize_for:
      'Комменты с инсайтами, не лайки. Один глубокий ответ ценнее 100 «❤️».',
    avoid: [
      'Закрытые вопросы (да/нет, варианты выбора)',
      'Банальные вопросы которые уже задавали ("где храните?", "важна ли семья?")',
      'Длинный пост — короткий хук цепляет лучше для комментов',
      'Несколько вопросов в одном посте — теряется фокус',
      'Готовый ответ внутри поста — не оставит места для комментария',
    ],
    target_length_chars: [150, 320],
  },
  brand: {
    goal: 'brand',
    description:
      'Тёплый warm-content для присутствия бренда. Без жёсткой цели — формирует ощущение «живой автор, человеческий бренд».',
    structure:
      'Свободная — зарисовка / наблюдение / маленькая история. Часто бытовая деталь, иногда personal.',
    optimize_for: 'Тон, узнаваемость голоса. Не метрика, а длинная игра.',
    avoid: ['Маркетинговый тон', 'Прямая продажа', 'Слишком абстрактное'],
    target_length_chars: [200, 450],
  },
};

// Распределение целей по неделе. Используется в post-generator.ts когда Amy
// решает какой пост сгенерить следующим.
export interface MixRatio {
  subscribe: number;
  discovery: number;
  brand: number;
}

export const DEFAULT_MIX: MixRatio = {
  subscribe: 0.2,
  discovery: 0.7,
  brand: 0.1,
};

// Случайный выбор цели по весам (когда истории ещё нет).
export function pickWeightedGoal(mix: MixRatio = DEFAULT_MIX, rnd: number = Math.random()): ContentGoal {
  const total = mix.subscribe + mix.discovery + mix.brand;
  let r = rnd * total;
  if ((r -= mix.discovery) < 0) return 'discovery';
  if ((r -= mix.subscribe) < 0) return 'subscribe';
  return 'brand';
}

// Какую цель выбрать для следующего поста, зная распределение последних N постов.
// Возвращает ту цель, которая «отстаёт» от целевого процента.
export function pickNextGoal(recentGoals: ContentGoal[], mix: MixRatio = DEFAULT_MIX): ContentGoal {
  if (recentGoals.length === 0) return pickWeightedGoal(mix);
  const total = recentGoals.length;
  const counts: Record<ContentGoal, number> = { subscribe: 0, discovery: 0, brand: 0 };
  for (const g of recentGoals) counts[g]++;

  // Считаем deficit (целевая доля - фактическая) для каждой цели
  const deficits: Array<[ContentGoal, number]> = [
    ['subscribe', mix.subscribe - counts.subscribe / total],
    ['discovery', mix.discovery - counts.discovery / total],
    ['brand', mix.brand - counts.brand / total],
  ];
  deficits.sort((a, b) => b[1] - a[1]);
  return deficits[0][0];
}
