// Runs `fn` over `items` with at most `limit` in flight. (A private copy of the
// helper in app/api/admin/overview/route.ts, which isn't exported.) Results keep
// the input order. `fn` is expected to handle its own errors — one item
// throwing would reject the whole batch, and per-client isolation is the point.
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }));
  return results;
}
