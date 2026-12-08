import { slugify, formatGameUrl } from '@/lib/format';
import { createClient } from '@/lib/supabase/server';
import { fetchAll } from '@/lib/supabase/fetch-all';
import { notFound } from 'next/navigation';
import Link from '@/components/HiddenLink';
import BackButton from '@/components/BackButton';
import { averageStats } from '@/lib/stats';
import { toGameLite, summarizeGames, computeStandings, formatPct, type GameLite } from '@/lib/team-record';
import RecentMatchesList from './RecentMatchesList';
import UpcomingSchedulesList from './UpcomingSchedulesList';

const one = (v: any) => (Array.isArray(v) ? v[0] ?? null : v ?? null);

export default async function TeamProfilePage({ params, searchParams }: { params: { slug: string }, searchParams?: { gt?: string; t?: string } }) {
  const supabase = createClient();
  const slug = params.slug.toLowerCase();

  const { data: { user } } = await supabase.auth.getUser();
  const { data: profile } = user ? await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle() : { data: null };
  const isAdmin = profile?.role === 'ADMIN';
  const gameType = isAdmin && searchParams?.gt === 'PLAYOFF' ? 'PLAYOFF' : 'REGULAR';

  // 1. Every team row with this slug (one per tournament)
  const { data: teams } = await supabase
    .from('teams')
    .select('id, name, short_name, logo_url, logo_path, group_name, tournament_id, tournament:tournaments(id, name, format, status, start_date, end_date, match_format)')
    .eq('slug', slug)
    .order('created_at', { ascending: false });

  if (!teams || teams.length === 0) notFound();

  const isActiveTournament = (team: any) => ['IN_PROGRESS', 'SEEDING'].includes(one(team.tournament)?.status);

  // 2. Which tournament are we looking at? ?t=<id|slug> → active → most recent
  const tParam = searchParams?.t;
  const selected =
    (tParam && teams.find(t => t.tournament_id === tParam || slugify(one(t.tournament)?.name ?? '') === tParam)) ||
    teams.find(isActiveTournament) ||
    teams[0];
  const selId = selected.id;
  const selTid = selected.tournament_id as string;
  const selTournament = one(selected.tournament);

  const teamName = selected.name;
  const teamLogo = selected.logo_url || selected.logo_path || teams[0].logo_url || teams[0].logo_path;
  const shortName = selected.short_name;
  const teamIds = teams.map(t => t.id);
  const tournamentIds = teams.map(t => t.tournament_id).filter(Boolean) as string[];

  const [
    { data: seeds },
    { data: championships },
    { data: rosters },
    { data: allTeamSchedules },
    { data: allTeamMatchups },
    { data: selGames },
    { data: upcomingSchedules },
    { data: tournamentTeams },
    { data: tournamentSeeds },
    tournamentScheds,
    playerStats,
  ] = await Promise.all([
    supabase.from('tournament_seeds').select('team_id, tournament_id, seed, manual_wins, manual_losses, point_differential').in('team_id', teamIds),
    tournamentIds.length > 0
      ? supabase.from('championships').select('tournament_id, champion_team_id, runner_up_team_id').in('tournament_id', tournamentIds)
      : Promise.resolve({ data: [] as any[] }),
    supabase.from('tournament_rosters').select('team_id, player_id, player:players(id, gamertag, slug, position, photo_path)').eq('team_id', selId),
    // History: every completed schedule across all of this team's tournaments
    supabase
      .from('schedules')
      .select('tournament_id, game_type, home_team_id, away_team_id, games(home_score, away_score, status)')
      .or(teamIds.map(id => `home_team_id.eq.${id},away_team_id.eq.${id}`).join(','))
      .eq('status', 'COMPLETED'),
    supabase
      .from('bracket_matchups')
      .select('tournament_id, round, bracket_side, status, winner_id, team_a_id, team_b_id')
      .or(teamIds.map(id => `team_a_id.eq.${id},team_b_id.eq.${id}`).join(','))
      .eq('status', 'COMPLETED')
      .neq('bracket_side', 'ROUND_ROBIN'),
    // Selected tournament: this team's games
    supabase
      .from('games')
      .select('id, short_id, home_team_id, away_team_id, home_score, away_score, status, played_at, home:teams!games_home_team_id_fkey(id, name, slug), away:teams!games_away_team_id_fkey(id, name, slug), schedule:schedules(scheduled_date, scheduled_time, round_label, game_type, tournament_id, tournament:tournaments(name))')
      .or(`home_team_id.eq.${selId},away_team_id.eq.${selId}`)
      .in('status', ['VERIFIED', 'COMPLETED'])
      .order('played_at', { ascending: false })
      .limit(500),
    supabase
      .from('schedules')
      .select('id, scheduled_date, scheduled_time, round_label, home_team_id, away_team_id, home:teams!schedules_home_team_id_fkey(id, name, slug), away:teams!schedules_away_team_id_fkey(id, name, slug), tournament_id, tournament:tournaments(name)')
      .or(`home_team_id.eq.${selId},away_team_id.eq.${selId}`)
      .eq('status', 'SCHEDULED')
      .order('scheduled_date', { ascending: true })
      .order('scheduled_time', { ascending: true })
      .limit(50),
    // Selected tournament: everyone, for live standings
    supabase.from('teams').select('id, name, group_name').eq('tournament_id', selTid),
    supabase.from('tournament_seeds').select('team_id, manual_wins, manual_losses, point_differential').eq('tournament_id', selTid),
    fetchAll<any>((from, to) => supabase
      .from('schedules')
      .select('id, home_team_id, away_team_id, games(home_score, away_score, status)')
      .eq('tournament_id', selTid)
      .eq('game_type', 'REGULAR')
      .eq('status', 'COMPLETED')
      .order('id')
      .range(from, to)),
    fetchAll<any>((from, to) => supabase
      .from('player_game_stats')
      .select('id, game_id, player_id, pts, reb, ast, stl, blk, fgm, fga, tpm, tpa, ftm, fta, turnovers, did_not_play, is_verified, team_id, player:players(id, gamertag, slug, position, photo_path), game:games!player_game_stats_game_id_fkey(schedule:schedules(game_type))')
      .eq('team_id', selId)
      .eq('is_verified', true)
      .order('id')
      .range(from, to)),
  ]);

  // ── Selected tournament: game log & summary ────────────────────────────────
  const gameLog = (selGames ?? [])
    .map(g => toGameLite(g, selId))
    .filter(Boolean) as GameLite[];
  gameLog.sort((a, b) => a.date.localeCompare(b.date));

  const regularGames = gameLog.filter(g => g.gameType === 'REGULAR');
  const playoffGames = gameLog.filter(g => g.gameType === 'PLAYOFF');
  const season = summarizeGames(regularGames);
  const playoffs = summarizeGames(playoffGames);

  // ── Live standings rank (replaces stale stored seed numbers) ────────────────
  const standings = computeStandings(tournamentTeams ?? [], tournamentScheds, tournamentSeeds ?? []);
  const myRowIdx = standings.findIndex(r => r.teamId === selId);
  const myRow = myRowIdx >= 0 ? standings[myRowIdx] : null;
  const leader = standings[0];
  const groupRows = myRow?.group ? standings.filter(r => r.group === myRow.group) : null;
  const groupRank = groupRows ? groupRows.findIndex(r => r.teamId === selId) + 1 : null;
  const gamesBehind = myRow && leader && leader.teamId !== myRow.teamId
    ? ((leader.wins - myRow.wins) + (myRow.losses - leader.losses)) / 2
    : 0;

  // Headline record follows standings (so manual overrides stay consistent)
  const recW = myRow?.wins ?? season.wins;
  const recL = myRow?.losses ?? season.losses;
  const recPd = myRow?.pd ?? season.pd;
  const recPct = formatPct(recW + recL > 0 ? recW / (recW + recL) : 0, recW + recL);

  // ── Tournament history (all tournaments with this slug) ─────────────────────
  const tournamentHistory = teams.map(team => {
    const t = one(team.tournament);
    const seed = (seeds ?? []).find(s => s.team_id === team.id);
    const champ = (championships ?? []).find((c: any) => c.tournament_id === team.tournament_id);

    let dynWins = 0, dynLosses = 0, dynPd = 0;
    let poWins = 0, poLosses = 0;
    for (const s of (allTeamSchedules ?? []).filter(s => s.tournament_id === team.tournament_id)) {
      const isHome = s.home_team_id === team.id;
      if (!isHome && s.away_team_id !== team.id) continue;
      for (const g of ((s.games ?? []) as any[])) {
        if (g.status !== 'VERIFIED' && g.status !== 'COMPLETED') continue;
        if (g.home_score == null || g.away_score == null) continue;
        const my = isHome ? g.home_score : g.away_score;
        const opp = isHome ? g.away_score : g.home_score;
        if (s.game_type === 'REGULAR') {
          if (my > opp) dynWins++; else dynLosses++;
          dynPd += my - opp;
        } else {
          if (my > opp) poWins++; else poLosses++;
        }
      }
    }

    const wins = seed?.manual_wins ?? dynWins;
    const losses = seed?.manual_losses ?? dynLosses;
    const pd = seed?.point_differential || dynPd;

    let result = 'Participated';
    let resultColor = 'text-white/40';
    let resultIcon = '';
    const teamPlayoffMatchups = (allTeamMatchups ?? []).filter(m => m.tournament_id === team.tournament_id);

    if (champ && champ.champion_team_id === team.id) {
      result = 'Champion'; resultColor = 'text-flag-gold'; resultIcon = '🏆';
    } else if (champ && champ.runner_up_team_id === team.id) {
      result = 'Runner-Up'; resultColor = 'text-silver-400'; resultIcon = '🥈';
    } else if (teamPlayoffMatchups.length > 0) {
      const eliminationMatches = teamPlayoffMatchups.filter(m => m.winner_id && m.winner_id !== team.id && (m.team_a_id === team.id || m.team_b_id === team.id));
      if (eliminationMatches.length > 0) {
        const lastLoss = eliminationMatches.sort((a, b) => b.round - a.round)[0];
        result = lastLoss.bracket_side === 'PLAY_IN' ? 'Eliminated in Play-In' : `Eliminated in Playoff Round ${lastLoss.round}`;
        resultColor = 'text-red-400';
      } else {
        result = 'Made Playoffs'; resultColor = 'text-white/80';
      }
    } else if (isActiveTournament(team)) {
      result = 'In Progress'; resultColor = 'text-flag-gold';
    }

    return {
      teamId: team.id,
      tournamentId: team.tournament_id as string,
      tournamentName: t?.name || 'Unknown',
      wins, losses, pd, poWins, poLosses,
      result, resultColor, resultIcon,
      isActive: isActiveTournament(team),
    };
  });

  const champCount = tournamentHistory.filter(t => t.result === 'Champion').length;
  const allTimeW = tournamentHistory.reduce((s, t) => s + t.wins + t.poWins, 0);
  const allTimeL = tournamentHistory.reduce((s, t) => s + t.losses + t.poLosses, 0);

  // ── Roster (selected tournament) ───────────────────────────────────────────
  const uniquePlayers = new Map<string, any>();
  for (const r of rosters ?? []) {
    const p = one(r.player);
    if (p && !uniquePlayers.has(p.id)) uniquePlayers.set(p.id, { ...p });
  }
  for (const s of playerStats) {
    const p = one(s.player);
    if (p && !uniquePlayers.has(p.id)) uniquePlayers.set(p.id, { ...p, isPastPlayer: true });
  }
  const statsFor = (playerId: string, gt: string) => playerStats.filter((s: any) => {
    if (s.player_id !== playerId || s.did_not_play) return false;
    const sched = one(one(s.game)?.schedule);
    return sched?.game_type === gt;
  });
  for (const [id, p] of Array.from(uniquePlayers.entries())) {
    const pStats = statsFor(p.id, gameType);
    const avg = pStats.length > 0 ? averageStats(pStats as any, 0, pStats.length) : null;
    uniquePlayers.set(id, { ...p, stats: avg, gamesPlayed: pStats.length });
  }
  const rosterPlayers = Array.from(uniquePlayers.values()).sort((a, b) => (b.stats?.ppg ?? -1) - (a.stats?.ppg ?? -1));

  // Team leaders (regular season, min 40% of team's played games)
  const minGp = Math.max(1, Math.ceil(season.playedGames * 0.4));
  const leaderPool = Array.from(uniquePlayers.values())
    .map(p => {
      const rs = statsFor(p.id, 'REGULAR');
      return rs.length >= minGp ? { player: p, avg: averageStats(rs as any, 0, rs.length) } : null;
    })
    .filter(Boolean) as { player: any; avg: any }[];
  const topBy = (key: 'ppg' | 'rpg' | 'apg' | 'spg') => [...leaderPool].sort((a, b) => b.avg[key] - a.avg[key])[0];
  const teamLeaders = leaderPool.length > 0 ? [
    { label: 'Points', key: 'ppg' as const, row: topBy('ppg') },
    { label: 'Rebounds', key: 'rpg' as const, row: topBy('rpg') },
    { label: 'Assists', key: 'apg' as const, row: topBy('apg') },
    { label: 'Steals', key: 'spg' as const, row: topBy('spg') },
  ] : [];

  const recentGamesDesc = [...(selGames ?? [])].sort((a: any, b: any) => {
    const ka = toGameLite(a, selId)?.date ?? '';
    const kb = toGameLite(b, selId)?.date ?? '';
    return kb.localeCompare(ka);
  });

  const qs = (extra: Record<string, string>) => {
    const p = new URLSearchParams({ t: selTid, ...(gameType === 'PLAYOFF' ? { gt: 'PLAYOFF' } : {}), ...extra });
    return `/teams/${params.slug}?${p.toString()}`;
  };

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      <BackButton />

      {/* --- TEAM HEADER --- */}
      <div className="surface-elevated rounded-xl p-6 md:p-10 relative overflow-hidden">
        <div className="absolute top-0 left-0 right-0 h-1 bg-flag-red" />
        <div className="relative z-10">
          <p className="text-[10px] text-flag-gold font-mono uppercase tracking-[0.3em] mb-4 font-bold">TEAM</p>

          <div className="flex flex-col md:flex-row gap-8 items-start md:items-end">
            <div className="w-24 h-24 md:w-36 md:h-36 border border-white/10 bg-[#111827] rounded-xl shrink-0 relative overflow-hidden shadow-lg flex items-center justify-center">
              {teamLogo ? (
                <img src={teamLogo} alt={teamName} className="w-full h-full object-contain p-3" />
              ) : (
                <span className="text-4xl md:text-5xl font-display text-white/20">{shortName || teamName.charAt(0)}</span>
              )}
            </div>

            <div className="flex-1 min-w-0">
              <h1 className="text-3xl md:text-5xl text-white font-display tracking-widest">{teamName}</h1>
              {shortName && <p className="text-white/30 font-mono text-sm uppercase tracking-widest mt-1">{shortName}</p>}

              <div className="flex flex-wrap gap-6 mt-4">
                <div>
                  <p className="text-[10px] text-white/30 font-mono uppercase tracking-widest truncate max-w-[220px]" title={selTournament?.name}>
                    {selTournament?.name ?? 'Season'} Record
                  </p>
                  <p className="text-xl text-white font-display tracking-wider">
                    <span className="text-emerald-400">{recW}</span>
                    <span className="text-white/30 mx-1">-</span>
                    <span className="text-red-400">{recL}</span>
                  </p>
                </div>
                {myRow && (
                  <div>
                    <p className="text-[10px] text-white/30 font-mono uppercase tracking-widest">Standing</p>
                    <p className="text-xl text-white font-display tracking-wider">
                      #{myRowIdx + 1}<span className="text-white/30 text-sm ml-1">/ {standings.length}</span>
                    </p>
                  </div>
                )}
                {teams.length > 1 && (
                  <div>
                    <p className="text-[10px] text-white/30 font-mono uppercase tracking-widest">All-Time</p>
                    <p className="text-xl text-white/70 font-display tracking-wider">{allTimeW}-{allTimeL}</p>
                  </div>
                )}
                <div>
                  <p className="text-[10px] text-white/30 font-mono uppercase tracking-widest">Tournaments</p>
                  <p className="text-xl text-white font-display tracking-wider">{tournamentHistory.length}</p>
                </div>
                {champCount > 0 && (
                  <div>
                    <p className="text-[10px] text-white/30 font-mono uppercase tracking-widest">Championships</p>
                    <p className="text-xl text-flag-gold font-display tracking-wider">🏆 ×{champCount}</p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Tournament switcher */}
          {teams.length > 1 && (
            <div className="mt-8 inline-flex flex-wrap gap-1 bg-[#111827] rounded-xl p-1.5 border border-white/10">
              {teams.map(t => {
                const tt = one(t.tournament);
                const active = t.id === selId;
                return (
                  <Link
                    key={t.id}
                    href={`/teams/${params.slug}?t=${t.tournament_id}${gameType === 'PLAYOFF' ? '&gt=PLAYOFF' : ''}`}
                    className={`px-4 py-2 text-[10px] font-mono font-bold uppercase tracking-widest rounded-lg transition-all duration-200 flex items-center gap-2 ${active ? 'bg-flag-red text-white' : 'text-white/40 hover:text-white hover:bg-white/5'}`}
                  >
                    {isActiveTournament(t) && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />}
                    {tt?.name ?? 'Tournament'}
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* --- SEASON DASHBOARD (selected tournament) --- */}
      <section className="surface-elevated rounded-xl p-6 md:p-8 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <p className="text-[10px] font-mono uppercase tracking-[0.3em] text-flag-gold font-bold">
              {isActiveTournament(selected) ? 'Current Season' : 'Season Recap'}
            </p>
            <Link href={`/tournaments/${selTid}`} className="text-2xl font-display text-white tracking-widest hover:text-flag-gold transition-colors">
              {selTournament?.name ?? 'Tournament'}
            </Link>
            <p className="text-xs font-mono text-white/40 uppercase mt-0.5">
              {(selTournament?.format ?? '').replace(/_/g, ' ')} · {(selTournament?.status ?? '').replace(/_/g, ' ')}
            </p>
          </div>
          {myRow && (
            <div className="flex gap-3">
              <div className="px-4 py-2 rounded-xl bg-flag-gold/10 border border-flag-gold/20 text-center">
                <p className="text-[9px] font-mono uppercase tracking-widest text-flag-gold/70">League Rank</p>
                <p className="text-2xl font-display text-flag-gold">#{myRowIdx + 1}</p>
              </div>
              {groupRank && myRow.group && (
                <div className="px-4 py-2 rounded-xl bg-white/[0.04] border border-white/10 text-center">
                  <p className="text-[9px] font-mono uppercase tracking-widest text-white/40">{myRow.group}</p>
                  <p className="text-2xl font-display text-white">#{groupRank}</p>
                </div>
              )}
              <div className="px-4 py-2 rounded-xl bg-white/[0.04] border border-white/10 text-center">
                <p className="text-[9px] font-mono uppercase tracking-widest text-white/40">Games Back</p>
                <p className="text-2xl font-display text-white">{gamesBehind === 0 ? '—' : gamesBehind}</p>
              </div>
            </div>
          )}
        </div>

        {season.gp === 0 && recW + recL === 0 ? (
          <p className="text-white/40 font-mono text-sm uppercase tracking-widest text-center py-6">No games played yet this season.</p>
        ) : (
          <>
            {/* Core numbers */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <StatTile label="Record" value={<><span className="text-emerald-400">{recW}</span><span className="text-white/30">-</span><span className="text-red-400">{recL}</span></>} sub={`${recPct} PCT`} />
              <StatTile label="Point Diff" value={<span className={recPd > 0 ? 'text-flag-gold' : recPd < 0 ? 'text-red-400' : 'text-white/40'}>{recPd > 0 ? `+${recPd}` : recPd}</span>} sub={season.gp > 0 ? `${season.pd / season.gp > 0 ? '+' : ''}${(season.pd / season.gp).toFixed(1)} per game` : undefined} />
              <StatTile
                label="Streak"
                value={season.streak ? <span className={season.streak.type === 'W' ? 'text-emerald-400' : 'text-red-400'}>{season.streak.type}{season.streak.count}</span> : '—'}
                sub={season.longestWinStreak > 0 ? `Best: W${season.longestWinStreak}` : undefined}
              />
              <StatTile label="Home / Away" value={<span className="text-white">{season.home.w}-{season.home.l} <span className="text-white/30">/</span> {season.away.w}-{season.away.l}</span>} />
              <StatTile label="Points For" value={season.ppg ?? '—'} sub="per game played" />
              <StatTile label="Points Against" value={season.oppPpg ?? '—'} sub="per game played" />
              <StatTile
                label="Forfeits"
                value={<span className="text-white">{season.forfeitWins}<span className="text-white/30 text-base"> W </span>· {season.forfeitLosses}<span className="text-white/30 text-base"> L</span></span>}
                sub="default results"
              />
              <StatTile label="Remaining" value={(upcomingSchedules ?? []).length} sub="games scheduled" />
            </div>

            {/* Form + momentum */}
            <div className="grid md:grid-cols-2 gap-3">
              <div className="rounded-xl bg-[#111827] border border-white/10 p-4">
                <p className="text-[10px] font-mono uppercase tracking-widest text-white/40 mb-3">Last 5</p>
                <div className="flex gap-2">
                  {season.last5.length === 0 && <span className="text-white/30 font-mono text-xs">—</span>}
                  {season.last5.map(g => (
                    <Link
                      key={g.id}
                      href={formatGameUrl(g.id, g.shortId)}
                      className={`flex-1 rounded-lg py-2 text-center border transition-all hover:-translate-y-0.5 ${g.won ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400' : 'bg-red-500/10 border-red-500/20 text-red-400'}`}
                    >
                      <p className="font-display text-lg leading-none">{g.won ? 'W' : 'L'}</p>
                      <p className="text-[9px] font-mono mt-1 opacity-70">{g.my}-{g.opp}</p>
                    </Link>
                  ))}
                </div>
                <div className="mt-4 space-y-1.5 text-xs font-mono">
                  {season.biggestWin && (
                    <Link href={formatGameUrl(season.biggestWin.id, season.biggestWin.shortId)} className="flex justify-between text-white/50 hover:text-white">
                      <span className="uppercase tracking-widest text-[10px]">Biggest Win</span>
                      <span>+{season.biggestWin.my - season.biggestWin.opp} vs {season.biggestWin.opponent?.name ?? '?'} ({season.biggestWin.my}-{season.biggestWin.opp})</span>
                    </Link>
                  )}
                  {season.toughestLoss && (
                    <Link href={formatGameUrl(season.toughestLoss.id, season.toughestLoss.shortId)} className="flex justify-between text-white/50 hover:text-white">
                      <span className="uppercase tracking-widest text-[10px]">Closest Loss</span>
                      <span>{season.toughestLoss.my - season.toughestLoss.opp} vs {season.toughestLoss.opponent?.name ?? '?'} ({season.toughestLoss.my}-{season.toughestLoss.opp})</span>
                    </Link>
                  )}
                  {playoffs.gp > 0 && (
                    <div className="flex justify-between text-white/50">
                      <span className="uppercase tracking-widest text-[10px]">Playoffs</span>
                      <span><span className="text-emerald-400">{playoffs.wins}</span>-<span className="text-red-400">{playoffs.losses}</span></span>
                    </div>
                  )}
                </div>
              </div>

              <div className="rounded-xl bg-[#111827] border border-white/10 p-4">
                <div className="flex justify-between items-baseline mb-3">
                  <p className="text-[10px] font-mono uppercase tracking-widest text-white/40">Season Momentum</p>
                  <p className="text-[9px] font-mono uppercase tracking-widest text-white/30">running point diff</p>
                </div>
                <Momentum values={season.runningPd} />
              </div>
            </div>

            {/* Team leaders */}
            {teamLeaders.length > 0 && (
              <div>
                <p className="text-[10px] font-mono uppercase tracking-widest text-white/40 mb-3">Team Leaders</p>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {teamLeaders.map(l => l.row && (
                    <Link key={l.label} href={`/${l.row.player.slug || slugify(l.row.player.gamertag)}`} className="flex items-center gap-3 rounded-xl bg-[#111827] border border-white/10 p-3 hover:border-flag-gold/40 transition-all group">
                      <div className="w-10 h-10 rounded-full border border-white/10 overflow-hidden bg-[#1f2937] shrink-0 flex items-center justify-center">
                        {l.row.player.photo_path
                          ? <img src={l.row.player.photo_path} alt={l.row.player.gamertag} className="w-full h-full object-cover" />
                          : <span className="text-[10px] font-mono text-white/40">{l.row.player.gamertag.substring(0, 2).toUpperCase()}</span>}
                      </div>
                      <div className="min-w-0">
                        <p className="text-[9px] font-mono uppercase tracking-widest text-white/40">{l.label}</p>
                        <p className="text-sm text-white truncate group-hover:text-flag-gold transition-colors">{l.row.player.gamertag}</p>
                        <p className="text-flag-gold font-display text-lg leading-none">{l.row.avg[l.key]}</p>
                      </div>
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* --- ROSTER (selected tournament) --- */}
      {rosterPlayers.length > 0 && (
        <section className="surface-elevated rounded-xl p-6 md:p-8">
          <div className="flex justify-between items-start mb-4">
            <h2 className="text-xl font-display text-white tracking-widest">ROSTER</h2>
            {isAdmin && (
              <div className="inline-flex bg-[#111827] rounded-xl p-1 border border-white/10">
                <Link
                  href={qs({ gt: 'REGULAR' })}
                  className={`px-4 py-2 text-[10px] font-mono font-bold uppercase tracking-widest rounded-lg transition-all duration-200 ${gameType === 'REGULAR' ? 'bg-flag-red text-white' : 'text-white/40 hover:text-white hover:bg-white/5'}`}
                >
                  Regular
                </Link>
                <Link
                  href={qs({ gt: 'PLAYOFF' })}
                  className={`px-4 py-2 text-[10px] font-mono font-bold uppercase tracking-widest rounded-lg transition-all duration-200 ${gameType === 'PLAYOFF' ? 'bg-flag-red text-white' : 'text-white/40 hover:text-white hover:bg-white/5'}`}
                >
                  Playoffs
                </Link>
              </div>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs font-mono">
              <thead>
                <tr className="bg-[#1f2937] border-b border-white/10 text-white uppercase tracking-widest text-[10px]">
                  <th className="text-left px-5 py-4">Player</th>
                  <th className="px-3 py-3 text-center">POS</th>
                  <th className="px-3 py-3 text-right">GP</th>
                  <th className="px-3 py-3 text-right">PPG</th>
                  <th className="px-3 py-3 text-right">RPG</th>
                  <th className="px-3 py-3 text-right">APG</th>
                  <th className="px-3 py-3 text-right">FG%</th>
                  <th className="px-3 py-3 text-right">3P%</th>
                </tr>
              </thead>
              <tbody>
                {rosterPlayers.map(p => (
                  <tr key={p.id} className="border-b border-white/10 last:border-0 hover:bg-white/5 transition-colors">
                    <td className="px-5 py-3">
                      <Link href={`/${p.slug || slugify(p.gamertag)}`} className="flex items-center gap-3 text-white hover:text-flag-gold transition-colors hover:underline font-medium">
                        <div className="w-8 h-8 rounded-full border border-white/10 overflow-hidden bg-[#111827] shrink-0">
                          {p.photo_path ? (
                            <img src={p.photo_path} alt={p.gamertag} className="w-full h-full object-cover" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center opacity-50">
                              <img src="/bg-logo.png" className="w-4 h-4 object-contain" />
                            </div>
                          )}
                        </div>
                        {p.gamertag}
                      </Link>
                      {p.isPastPlayer && <span className="ml-2 text-[9px] text-white/30 font-mono uppercase bg-white/5 px-1.5 py-0.5 rounded">Traded</span>}
                    </td>
                    <td className="px-3 py-3 text-center text-white/40 uppercase text-[10px]">{p.position || '—'}</td>
                    <td className="px-3 py-3 text-right text-white/30">{p.gamesPlayed}</td>
                    {p.stats ? (
                      <>
                        <td className="px-3 py-3 text-right text-white font-semibold">{p.stats.ppg}</td>
                        <td className="px-3 py-3 text-right text-white/50">{p.stats.rpg}</td>
                        <td className="px-3 py-3 text-right text-white/50">{p.stats.apg}</td>
                        <td className="px-3 py-3 text-right text-white/30">{p.stats.fgPct}%</td>
                        <td className="px-3 py-3 text-right text-white/40">{p.stats.tpPct}%</td>
                      </>
                    ) : (
                      <td colSpan={5} className="px-3 py-3 text-right text-white/20 italic">No stats</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* --- UPCOMING / RECENT (selected tournament) --- */}
      <UpcomingSchedulesList schedules={upcomingSchedules ?? []} teamIds={[selId]} />
      <RecentMatchesList games={recentGamesDesc} teamIds={[selId]} />

      {/* --- TOURNAMENT HISTORY --- */}
      {tournamentHistory.length > 1 && (
        <section className="surface-elevated rounded-xl p-6 md:p-8">
          <h2 className="text-xl font-display text-white tracking-widest mb-4">TOURNAMENT HISTORY</h2>
          <div className="space-y-2">
            {tournamentHistory.map(t => (
              <Link key={t.teamId} href={`/teams/${params.slug}?t=${t.tournamentId}`} className="block">
                <div className={`flex items-center justify-between p-4 rounded-xl bg-[#1f2937] border transition-all hover:-translate-y-0.5 ${t.teamId === selId ? 'border-flag-red' : 'border-white/10 hover:border-white/30'}`}>
                  <div className="flex items-center gap-3">
                    {t.resultIcon && <span className="text-xl">{t.resultIcon}</span>}
                    <div>
                      <p className="text-white font-medium">{t.tournamentName}</p>
                      <p className={`text-xs font-mono uppercase ${t.resultColor}`}>{t.result}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-5 text-right font-mono text-sm">
                    <div>
                      <p className="text-[9px] text-white/30 uppercase">Regular</p>
                      <p><span className="text-emerald-400">{t.wins}</span><span className="text-white/30">-</span><span className="text-red-400">{t.losses}</span></p>
                    </div>
                    {t.poWins + t.poLosses > 0 && (
                      <div>
                        <p className="text-[9px] text-white/30 uppercase">Playoffs</p>
                        <p><span className="text-emerald-400">{t.poWins}</span><span className="text-white/30">-</span><span className="text-red-400">{t.poLosses}</span></p>
                      </div>
                    )}
                    <div className="hidden sm:block">
                      <p className="text-[9px] text-white/30 uppercase">PD</p>
                      <p className={t.pd > 0 ? 'text-flag-gold' : t.pd < 0 ? 'text-red-400' : 'text-white/30'}>{t.pd > 0 ? `+${t.pd}` : t.pd}</p>
                    </div>
                  </div>
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function StatTile({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div className="rounded-xl bg-[#111827] border border-white/10 p-4">
      <p className="text-[10px] font-mono uppercase tracking-widest text-white/40">{label}</p>
      <p className="text-2xl font-display tracking-wider text-white mt-1">{value}</p>
      {sub && <p className="text-[9px] font-mono uppercase tracking-widest text-white/30 mt-0.5">{sub}</p>}
    </div>
  );
}

/** Tiny server-rendered sparkline of cumulative point differential. */
function Momentum({ values }: { values: number[] }) {
  if (values.length < 2) {
    return <p className="text-white/30 font-mono text-xs py-8 text-center">Needs at least 2 games.</p>;
  }
  const W = 300, H = 90, pad = 6;
  const series = [0, ...values];
  const min = Math.min(...series), max = Math.max(...series);
  const span = max - min || 1;
  const x = (i: number) => pad + (i / (series.length - 1)) * (W - pad * 2);
  const y = (v: number) => pad + (1 - (v - min) / span) * (H - pad * 2);
  const line = series.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(series.length - 1).toFixed(1)},${y(Math.max(min, Math.min(0, max))).toFixed(1)} L${x(0).toFixed(1)},${y(Math.max(min, Math.min(0, max))).toFixed(1)} Z`;
  const last = series[series.length - 1];
  const color = last >= 0 ? '#f5b82e' : '#f87171';
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-24" preserveAspectRatio="none">
        <defs>
          <linearGradient id="momentumFill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.35" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {min < 0 && max > 0 && (
          <line x1={pad} x2={W - pad} y1={y(0)} y2={y(0)} stroke="white" strokeOpacity="0.15" strokeDasharray="3 3" />
        )}
        <path d={area} fill="url(#momentumFill)" />
        <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        <circle cx={x(series.length - 1)} cy={y(last)} r="3" fill={color} />
      </svg>
      <div className="flex justify-between text-[9px] font-mono uppercase tracking-widest text-white/30 mt-1">
        <span>Game 1</span>
        <span style={{ color }}>{last > 0 ? `+${last}` : last}</span>
        <span>Game {values.length}</span>
      </div>
    </div>
  );
}
