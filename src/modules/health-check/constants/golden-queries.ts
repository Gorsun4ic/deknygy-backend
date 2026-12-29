export type GoldenQueryCategory =
  'isbn' | 'popular_title' | 'author_title' | 'transliteration';

export interface GoldenQuery {
  query: string;
  category: GoldenQueryCategory;
  note: string;
}

/**
 * Curated golden test set of 18 real Ukrainian book queries spanning
 * exact ISBN-13s, popular titles, author+title pairs, and Latin transliterations.
 */
export const GOLDEN_BOOK_QUERIES: readonly GoldenQuery[] = [
  // Exact ISBN-13 queries (4)
  {
    query: '9786176791454',
    category: 'isbn',
    note: 'Старий Лев — популярне українське видання (ISBN-13)',
  },
  {
    query: '9789669428295',
    category: 'isbn',
    note: 'Класична українська література (ISBN-13)',
  },
  {
    query: '9786171281417',
    category: 'isbn',
    note: 'КСД — популярний український бестселер (ISBN-13)',
  },
  {
    query: '9786171268715',
    category: 'isbn',
    note: 'Перекладна класика 1984 (ISBN-13)',
  },

  // Popular titles (6)
  {
    query: 'Кобзар',
    category: 'popular_title',
    note: 'Тарас Шевченко — найпопулярніша українська класика',
  },
  {
    query: '1984',
    category: 'popular_title',
    note: 'Джордж Орвелл — короткий числовий запит',
  },
  {
    query: 'Гаррі Поттер',
    category: 'popular_title',
    note: 'Багатотомна популярна серія',
  },
  {
    query: 'Тигролови',
    category: 'popular_title',
    note: 'Іван Багряний — українська класика',
  },
  {
    query: 'Дюна',
    category: 'popular_title',
    note: 'Френк Герберт — популярна наукова фантастика',
  },
  {
    query: 'Атомні звички',
    category: 'popular_title',
    note: 'Джеймс Клір — популярний нон-фікшн',
  },

  // Author + Title queries (5)
  {
    query: 'Сергій Жадан Інтернат',
    category: 'author_title',
    note: 'Сучасна українська проза (автор + назва)',
  },
  {
    query: 'Ліна Костенко Маруся Чурай',
    category: 'author_title',
    note: 'Українська поезія (автор + назва)',
  },
  {
    query: 'Стівен Кінг Сяйво',
    category: 'author_title',
    note: 'Перекладний трилер (автор + назва)',
  },
  {
    query: 'Ілларіон Павлюк Я бачу вас цікавить пітьма',
    category: 'author_title',
    note: 'Сучасний український бестселер з довгою назвою',
  },
  {
    query: 'Макс Кідрук Колонія',
    category: 'author_title',
    note: 'Сучасна українська наукова фантастика',
  },

  // Transliteration / Latin script edge cases (3)
  {
    query: 'Harry Potter',
    category: 'transliteration',
    note: 'Латинська назва популярної серії',
  },
  {
    query: 'George Orwell 1984',
    category: 'transliteration',
    note: 'Латинський запит автор + числова назва',
  },
  {
    query: 'Dune Frank Herbert',
    category: 'transliteration',
    note: 'Латинський запит назва + автор',
  },
];

const CATEGORIES_ORDER: GoldenQueryCategory[] = [
  'popular_title',
  'author_title',
  'isbn',
  'transliteration',
];

/**
 * Selects a balanced rotating subset of golden queries so every scheduled run
 * covers multiple categories without hammering bookstores with the full set.
 */
export function selectGoldenSubset(
  batchSize = 5,
  rotationSeed = 0,
): GoldenQuery[] {
  const safeSize = Math.max(1, Math.min(batchSize, GOLDEN_BOOK_QUERIES.length));

  const byCategory = new Map<GoldenQueryCategory, GoldenQuery[]>();
  for (const category of CATEGORIES_ORDER) {
    byCategory.set(
      category,
      GOLDEN_BOOK_QUERIES.filter((q) => q.category === category),
    );
  }

  const selected: GoldenQuery[] = [];
  const usedQueries = new Set<string>();
  let round = 0;

  while (selected.length < safeSize) {
    let addedInRound = false;
    for (const category of CATEGORIES_ORDER) {
      if (selected.length >= safeSize) break;
      const bucket = byCategory.get(category) ?? [];
      if (bucket.length === 0) continue;

      const idx = (Math.abs(rotationSeed) + round) % bucket.length;
      const candidate = bucket[idx];
      if (!usedQueries.has(candidate.query)) {
        usedQueries.add(candidate.query);
        selected.push(candidate);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }

  return selected;
}
