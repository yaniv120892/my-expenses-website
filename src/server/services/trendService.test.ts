import { beforeEach, describe, expect, it, vi } from 'vitest';
import { subDays, subMonths } from 'date-fns';

const { txRepo, categoryRepo, buildCategoryParentMap } = vi.hoisted(() => ({
  txRepo: { getTransactions: vi.fn() },
  categoryRepo: { getTopLevelCategories: vi.fn() },
  buildCategoryParentMap: vi.fn(),
}));

vi.mock('@/server/repositories/transactionRepository', () => ({
  default: txRepo,
}));
vi.mock('@/server/repositories/categoryRepository', () => ({
  default: categoryRepo,
}));
vi.mock('@/server/utils/categoryHierarchy', () => ({
  buildCategoryParentMap,
}));

import trendService from '@/server/services/trendService';
import { toHouseholdId } from '@/server/auth/householdId';

const HOUSEHOLD_ID = toHouseholdId('household-1');

const tx = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  value: 100,
  date: new Date('2026-03-10T00:00:00Z'),
  category: { id: 'child-food' },
  ...over,
});

const request = {
  period: 'monthly' as const,
  startDate: new Date('2026-03-01T00:00:00Z'),
  endDate: new Date('2026-03-31T00:00:00Z'),
};

const run = () => trendService.getCategorySpendingTrends(request, HOUSEHOLD_ID);

// Current-period fetch is call 1; the previous-period fetch is call 2.
const periods = (current: unknown[], previous: unknown[] = []) => {
  txRepo.getTransactions.mockResolvedValueOnce(current).mockResolvedValueOnce(previous);
};

beforeEach(() => {
  vi.clearAllMocks();
  txRepo.getTransactions.mockResolvedValue([]);
  categoryRepo.getTopLevelCategories.mockResolvedValue([
    { id: 'top-food', name: 'Food' },
    { id: 'top-rent', name: 'Rent' },
  ]);
  buildCategoryParentMap.mockResolvedValue(
    new Map([
      ['child-food', 'top-food'],
      ['child-rent', 'top-rent'],
    ]),
  );
});

describe('getCategorySpendingTrends', () => {
  it('scopes both periods to the requested categories, as the single-series trend does', async () => {
    await trendService.getCategorySpendingTrends(
      { ...request, categoryIds: ['top-food', 'child-food'] },
      HOUSEHOLD_ID,
    );

    expect(txRepo.getTransactions).toHaveBeenCalledTimes(2);
    for (const [householdId, query] of txRepo.getTransactions.mock.calls) {
      expect(householdId).toBe(HOUSEHOLD_ID);
      expect(query.categoryIds).toEqual(['top-food', 'child-food']);
    }
  });

  it('only returns categories something rolled up into', async () => {
    periods([tx()]);
    const result = await run();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      categoryId: 'top-food',
      categoryName: 'Food',
      totalAmount: 100,
    });
  });

  it('rolls child categories up into their top-level ancestor', async () => {
    periods([
      tx({ id: 't1', value: 40, category: { id: 'child-food' } }),
      tx({ id: 't2', value: 60, category: { id: 'child-food' } }),
      tx({ id: 't3', value: 25, category: { id: 'child-rent' } }),
    ]);
    const result = await run();
    expect(result.map((r) => [r.categoryId, r.totalAmount])).toEqual([
      ['top-food', 100],
      ['top-rent', 25],
    ]);
  });

  it('sorts descending by total', async () => {
    periods([
      tx({ id: 't1', value: 10, category: { id: 'child-food' } }),
      tx({ id: 't2', value: 500, category: { id: 'child-rent' } }),
    ]);
    const result = await run();
    expect(result.map((r) => r.categoryId)).toEqual(['top-rent', 'top-food']);
  });

  it('skips transactions with no category', async () => {
    periods([tx({ category: null }), tx({ id: 't2', value: 7 })]);
    const result = await run();
    expect(result).toHaveLength(1);
    expect(result[0]?.totalAmount).toBe(7);
  });

  it('skips a category with no top-level ancestor', async () => {
    periods([tx({ category: { id: 'orphan' } })]);
    expect(await run()).toEqual([]);
  });

  it('skips an ancestor that is not a known top-level category', async () => {
    buildCategoryParentMap.mockResolvedValue(new Map([['child-food', 'top-unknown']]));
    periods([tx()]);
    expect(await run()).toEqual([]);
  });

  it('computes percentage change against the previous period', async () => {
    periods([tx({ value: 150 })], [tx({ id: 'p1', value: 100 })]);
    const result = await run();
    expect(result[0]?.totalAmount).toBe(150);
    expect(result[0]?.percentageChange).toBeCloseTo(50, 5);
  });

  it('an empty period yields no trends', async () => {
    periods([]);
    expect(await run()).toEqual([]);
  });

  it('carries points through for the matched category', async () => {
    periods([tx({ value: 100 })]);
    const result = await run();
    expect(result[0]?.points.length).toBeGreaterThan(0);
    expect(result[0]?.points[0]).toMatchObject({
      categoryId: 'top-food',
      categoryName: 'Food',
      amount: 100,
    });
  });
});

describe('period fetching', () => {
  it('pages until a short page, so a heavy month is not truncated', async () => {
    const fullPage = Array.from({ length: 1000 }, (_, index) => tx({ id: `t${index}`, value: 1 }));
    const currentPeriodPages = [fullPage, [tx({ id: 'last', value: 5 })]];
    txRepo.getTransactions.mockImplementation(
      async (_householdId: string, query: { startDate: Date; page: number }) =>
        query.startDate.getTime() === request.startDate.getTime()
          ? (currentPeriodPages[query.page - 1] ?? [])
          : [],
    );

    const [trend] = await run();

    expect(trend?.totalAmount).toBe(1005);
    const currentPeriodQueries = txRepo.getTransactions.mock.calls.filter(
      ([, query]) => query.startDate.getTime() === request.startDate.getTime(),
    );
    expect(currentPeriodQueries.map(([, query]) => query.page)).toEqual([1, 2]);
  });
});

describe('getSpendingTrends', () => {
  const runSpending = () => trendService.getSpendingTrends(request, HOUSEHOLD_ID);

  it('totals the current period and compares it with the previous one', async () => {
    periods(
      [tx({ value: 120 }), tx({ id: 't2', value: 30, date: new Date('2026-03-20T00:00:00Z') })],
      [tx({ id: 'p1', value: 100 })],
    );

    const trend = await runSpending();

    expect(trend).toMatchObject({
      period: 'monthly',
      startDate: request.startDate.toISOString(),
      endDate: request.endDate.toISOString(),
      totalAmount: 150,
    });
    expect(trend.points).toEqual([expect.objectContaining({ amount: 150, count: 2 })]);
    expect(trend.percentageChange).toBeCloseTo(50, 5);
  });
});

describe.each([
  ['getSpendingTrends', trendService.getSpendingTrends.bind(trendService)],
  ['getCategorySpendingTrends', trendService.getCategorySpendingTrends.bind(trendService)],
])('%s period query', (_name, getTrends) => {
  const queries = () => txRepo.getTransactions.mock.calls.map(([, query]) => query);

  it('forwards the request filters to both periods, approved rows only', async () => {
    await getTrends(
      {
        ...request,
        transactionType: 'INCOME',
        categoryId: 'top-food',
        categoryIds: ['top-food', 'child-food'],
      },
      HOUSEHOLD_ID,
    );

    expect(queries()).toHaveLength(2);
    for (const query of queries()) {
      expect(query).toMatchObject({
        status: 'APPROVED',
        transactionType: 'INCOME',
        categoryId: 'top-food',
        categoryIds: ['top-food', 'child-food'],
      });
    }
  });

  it('reads expenses when no transaction type is requested', async () => {
    await getTrends(request, HOUSEHOLD_ID);

    expect(queries().map((query) => query.transactionType)).toEqual(['EXPENSE', 'EXPENSE']);
  });

  it('compares with the equally long period that ends the day before', async () => {
    await getTrends(request, HOUSEHOLD_ID);

    const [current, previous] = queries();
    expect(current).toMatchObject({ startDate: request.startDate, endDate: request.endDate });
    expect(previous?.startDate).toEqual(new Date('2026-01-30T00:00:00Z'));
    expect(previous?.endDate).toEqual(subDays(request.startDate, 1));
  });

  it('defaults to the six months up to now', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
    try {
      await getTrends({ period: 'monthly' }, HOUSEHOLD_ID);
    } finally {
      vi.useRealTimers();
    }

    const now = new Date('2026-06-15T12:00:00Z');
    expect(queries()[0]).toMatchObject({ startDate: subMonths(now, 6), endDate: now });
  });
});
