/**
 * Supabase / PostgREST caps every response at 1000 rows by default (the
 * project's "Max Rows" setting). Queries that pull an entire table and filter
 * in JS (e.g. leaderboards) silently lose the newest rows once the table grows
 * past that limit. This helper pages through the full result set.
 *
 * Usage:
 *   const rows = await fetchAll((from, to) =>
 *     supabase.from('player_game_stats').select('...').eq('is_verified', true)
 *       .order('id').range(from, to)
 *   );
 *
 * The builder MUST apply a deterministic `.order(...)` so pages don't overlap.
 */
const PAGE_SIZE = 1000;

export async function fetchAll<T = any>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const page = data ?? [];
    all.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return all;
}
