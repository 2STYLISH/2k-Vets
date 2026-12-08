/**
 * TEAM RECORD HELPERS
 * -------------------
 * Pure functions used by the team profile page to build a per-tournament
 * record: standings rank, streaks, splits, form, momentum, etc.
 */

export type GameLite = {
  id: string;
  shortId?: number;
  my: number;
  opp: number;
  won: boolean;
  isHome: boolean;
  opponent: { name: string; slug?: string | null } | null;
  date: string;          // sortable key (scheduled date/time, falls back to played_at)
  displayDate?: string | null;
  roundLabel?: string | null;
  gameType: string;
  forfeit: boolean;
};

const one = <T,>(v: T | T[] | null | undefined): T | null =>
  Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

/** Default wins are recorded as 20-0 (older ones as 1-0). */
export function isForfeitScore(a: number, b: number): boolean {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return lo === 0 && (hi === 20 || hi === 1);
}

/** Convert a `games` row (with home/away/schedule joins) to a team-perspective game. */
export function toGameLite(g: any, teamId: string): GameLite | null {
  if (g.home_score == null || g.away_score == null) return null;
  const isHome = g.home_team_id === teamId;
  if (!isHome && g.away_team_id !== teamId) return null;
  const sched = one<any>(g.schedule);
  const my = isHome ? g.home_score : g.away_score;
  const opp = isHome ? g.away_score : g.home_score;
  const oppTeam = one<any>(isHome ? g.away : g.home);
  const date = sched?.scheduled_date
    ? `${sched.scheduled_date}T${sched.scheduled_time ?? '00:00:00'}`
    : (g.played_at ?? '');
  return {
    id: g.id,
    shortId: g.short_id,
    my,
    opp,
    won: my > opp,
    isHome,
    opponent: oppTeam ? { name: oppTeam.name, slug: oppTeam.slug } : null,
    date,
    displayDate: sched?.scheduled_date ?? g.played_at ?? null,
    roundLabel: sched?.round_label ?? null,
    gameType: sched?.game_type ?? 'REGULAR',
    forfeit: isForfeitScore(my, opp),
  };
}

export type TeamSummary = ReturnType<typeof summarizeGames>;

/** `games` must be sorted oldest → newest. */
export function summarizeGames(games: GameLite[]) {
  let wins = 0, losses = 0, pd = 0;
  const home = { w: 0, l: 0 };
  const away = { w: 0, l: 0 };
  let ptsFor = 0, ptsAgainst = 0, playedGames = 0;
  let forfeitWins = 0, forfeitLosses = 0;
  let longestWinStreak = 0, run = 0;
  let biggestWin: GameLite | null = null;
  let toughestLoss: GameLite | null = null;
  const runningPd: number[] = [];

  for (const g of games) {
    const split = g.isHome ? home : away;
    if (g.won) { wins++; split.w++; run++; longestWinStreak = Math.max(longestWinStreak, run); }
    else { losses++; split.l++; run = 0; }
    pd += g.my - g.opp;
    runningPd.push(pd);

    if (g.forfeit) {
      if (g.won) forfeitWins++; else forfeitLosses++;
    } else {
      playedGames++;
      ptsFor += g.my;
      ptsAgainst += g.opp;
      const margin = g.my - g.opp;
      if (g.won && (!biggestWin || margin > biggestWin.my - biggestWin.opp)) biggestWin = g;
      if (!g.won && (!toughestLoss || margin > toughestLoss.my - toughestLoss.opp)) toughestLoss = g;
    }
  }

  // Current streak (from the most recent game backwards)
  let streak: { type: 'W' | 'L'; count: number } | null = null;
  for (let i = games.length - 1; i >= 0; i--) {
    const t = games[i].won ? 'W' : 'L';
    if (!streak) streak = { type: t, count: 1 };
    else if (streak.type === t) streak.count++;
    else break;
  }

  const r1 = (n: number) => Math.round(n * 10) / 10;

  return {
    gp: games.length,
    wins,
    losses,
    pd,
    pct: games.length > 0 ? wins / games.length : 0,
    home,
    away,
    ppg: playedGames > 0 ? r1(ptsFor / playedGames) : null,
    oppPpg: playedGames > 0 ? r1(ptsAgainst / playedGames) : null,
    playedGames,
    forfeitWins,
    forfeitLosses,
    streak,
    longestWinStreak,
    last5: games.slice(-5),
    biggestWin,
    toughestLoss,
    runningPd,
  };
}

export type StandingRow = {
  teamId: string;
  name: string;
  group: string | null;
  wins: number;
  losses: number;
  pd: number;
};

/**
 * Same ordering as StandingsTable / the bracket generator:
 * wins desc → PD desc → losses asc → name asc. Honors manual seed overrides.
 */
export function computeStandings(
  teams: { id: string; name: string; group_name?: string | null }[],
  schedules: any[],
  seeds: { team_id: string; manual_wins?: number | null; manual_losses?: number | null; point_differential?: number | null }[]
): StandingRow[] {
  const rows = new Map<string, StandingRow>();
  for (const t of teams) {
    rows.set(t.id, { teamId: t.id, name: t.name, group: t.group_name ?? null, wins: 0, losses: 0, pd: 0 });
  }

  for (const s of schedules) {
    for (const g of (s.games ?? [])) {
      if (g.home_score == null || g.away_score == null) continue;
      if (g.status && g.status !== 'VERIFIED' && g.status !== 'COMPLETED') continue;
      const h = rows.get(s.home_team_id);
      const a = rows.get(s.away_team_id);
      if (h) { h.pd += g.home_score - g.away_score; g.home_score > g.away_score ? h.wins++ : h.losses++; }
      if (a) { a.pd += g.away_score - g.home_score; g.away_score > g.home_score ? a.wins++ : a.losses++; }
    }
  }

  for (const seed of seeds) {
    const r = rows.get(seed.team_id);
    if (!r) continue;
    if (seed.manual_wins != null) r.wins = seed.manual_wins;
    if (seed.manual_losses != null) r.losses = seed.manual_losses;
    if (seed.point_differential) r.pd = seed.point_differential;
  }

  return Array.from(rows.values()).sort((a, b) => {
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (b.pd !== a.pd) return b.pd - a.pd;
    if (a.losses !== b.losses) return a.losses - b.losses;
    return a.name.localeCompare(b.name);
  });
}

export function formatPct(p: number, gp: number): string {
  if (gp === 0) return '.000';
  return p >= 1 ? '1.000' : p.toFixed(3).replace(/^0/, '');
}
