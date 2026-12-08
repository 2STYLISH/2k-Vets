export const dynamic = 'force-dynamic';
import { createClient } from '@/lib/supabase/server';
import { fetchAll } from '@/lib/supabase/fetch-all';
import Link from '@/components/HiddenLink';
import BracketTree from '@/components/BracketTree';
import StandingsTable from '@/components/StandingsTable';
import MatchesFilter from '@/components/MatchesFilter';
import BackButton from '@/components/BackButton';
import LeaderboardCard from '@/components/TournamentLeaders';
import TournamentPlayerStats from '@/components/TournamentPlayerStats';
import { notFound } from 'next/navigation';
import { formatDate, slugify } from '@/lib/format';
import { averageStats } from '@/lib/stats';
import type { PlayerGameStats } from '@/lib/types';

export default async function TournamentDashboard({ params, searchParams }: { params: { id: string }, searchParams?: { gt?: string } }) {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const { data: profile } = user ? await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle() : { data: null };
  const isAdmin = profile?.role === 'ADMIN';
  const gameType = isAdmin && searchParams?.gt === 'PLAYOFF' ? 'PLAYOFF' : 'REGULAR';

  let tournamentId = params.id;
  let tournament = null;

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.id)) {
    const { data: allTournaments } = await supabase.from('tournaments').select('*');
    const matched = allTournaments?.find(t => slugify(t.name) === params.id);
    if (matched) {
      tournamentId = matched.id;
      tournament = matched;
    }
  } else {
    const { data } = await supabase.from('tournaments').select('*').eq('id', params.id).maybeSingle();
    tournament = data;
  }

  if (!tournament) notFound();

  const [
    { data: matchups },
    { data: seeds },
    { data: upcoming },
    { data: completed },
    { data: rosters },
    { data: championship },
  ] = await Promise.all([
    supabase
      .from('bracket_matchups')
      .select('id, short_id, round, slot, status, match_format, winner_id, is_bye, bracket_side, feeds_into_matchup_id, loser_feeds_into_matchup_id, team_a:teams!bracket_matchups_team_a_id_fkey(id,name,slug,group_name), team_b:teams!bracket_matchups_team_b_id_fkey(id,name,slug,group_name), series(team_a_id, team_b_id, team_a_wins, team_b_wins), schedule:schedules(home_team_id, away_team_id, series_id, series:series(team_a_id, team_b_id, team_a_wins, team_b_wins), games(home_score, away_score))')
      .eq('tournament_id', tournament.id)
      .order('round', { ascending: true })
      .order('slot', { ascending: true }),
    supabase.from('tournament_seeds').select('seed, team_id, manual_wins, manual_losses, point_differential, team:teams(name,slug)').eq('tournament_id', tournament.id).order('seed'),
    supabase.from('schedules').select('id, scheduled_date, scheduled_time, round_label, home:teams!schedules_home_team_id_fkey(name), away:teams!schedules_away_team_id_fkey(name), games(id, short_id)').eq('tournament_id', tournament.id).eq('status', 'SCHEDULED').order('scheduled_date', { ascending: true, nullsFirst: false }).order('round_label', { ascending: true }),
    supabase.from('schedules').select('id, scheduled_date, round_label, home:teams!schedules_home_team_id_fkey(name), away:teams!schedules_away_team_id_fkey(name), games(id, short_id)').eq('tournament_id', tournament.id).eq('status', 'COMPLETED'),
    supabase.from('tournament_rosters').select('team_id, player_id, team:teams(id, name, slug, group_name)').eq('tournament_id', tournament.id),
    supabase.from('championships').select('champion_team_id, runner_up_team_id, champion:teams!championships_champion_team_id_fkey(name,slug), runner_up:teams!championships_runner_up_team_id_fkey(name,slug)').eq('tournament_id', tournament.id).maybeSingle(),
  ]);

  // ── Player Stats ─────────────────────────────────────────────────────────────
  const { data: players } = await supabase.from('players').select('id, gamertag, position, slug, photo_path');

  const statsRaw = await fetchAll<any>((from, to) => supabase
    .from('player_game_stats')
    .select('id, game_id, player_id, team_id, position, pts, reb, ast, stl, blk, fgm, fga, tpm, tpa, ftm, fta, turnovers, did_not_play, is_verified, game:games!player_game_stats_game_id_fkey(home_team_id, away_team_id, home_score, away_score, schedule:schedules(tournament_id, game_type))')
    .eq('is_verified', true)
    .eq('did_not_play', false)
    .order('id')
    .range(from, to));

  const tourneyStats = (statsRaw ?? []).filter((s: any) => s.game?.schedule?.tournament_id === tournament.id && s.game?.schedule?.game_type === gameType);

  const statsByPlayer = new Map<string, { rows: PlayerGameStats[]; wins: number; gamesPlayed: number }>();
  for (const row of tourneyStats as any[]) {
    if (!statsByPlayer.has(row.player_id)) {
      statsByPlayer.set(row.player_id, { rows: [], wins: 0, gamesPlayed: 0 });
    }
    const entry = statsByPlayer.get(row.player_id)!;
    entry.rows.push(row as PlayerGameStats);
    entry.gamesPlayed++;
    const game = Array.isArray(row.game) ? row.game[0] : row.game;
    if (game && row.team_id) {
      const isHome = game.home_team_id === row.team_id;
      const myScore = isHome ? game.home_score : game.away_score;
      const oppScore = isHome ? game.away_score : game.home_score;
      if (myScore != null && oppScore != null && myScore > oppScore) entry.wins++;
    }
  }

  // Build team → players map for stats
  const teamStatsMap = new Map<string, { teamId: string; teamName: string; players: { player: any; avg: any }[] }>();
  for (const roster of (rosters ?? []) as any[]) {
    const teamName = roster.team?.name ?? 'Unknown';
    const teamId = roster.team_id;
    if (!teamStatsMap.has(teamId)) teamStatsMap.set(teamId, { teamId, teamName, players: [] });
    const player = (players ?? []).find(p => p.id === roster.player_id);
    if (!player) continue;
    const entry = statsByPlayer.get(player.id);
    
    // Calculate most frequent positions from tournament stats (up to 2)
    const posCounts: Record<string, number> = {};
    if (entry) {
      for (const r of entry.rows as any[]) {
        if (r.position) posCounts[r.position] = (posCounts[r.position] || 0) + 1;
      }
    }
    const sortedPositions = Object.entries(posCounts).sort((a, b) => b[1] - a[1]);
    const mainRole = sortedPositions[0]?.[0];
    const secRole = sortedPositions[1]?.[0];
    let roleDisplay = '';
    if (mainRole && secRole) roleDisplay = `${mainRole}/${secRole}`;
    else if (mainRole) roleDisplay = mainRole;
    
    const playerObj = { ...player, position: roleDisplay || player.position };
    
    const avg = entry && entry.rows.length > 0 ? averageStats(entry.rows, entry.wins, entry.gamesPlayed) : null;
    teamStatsMap.get(teamId)!.players.push({ player: playerObj, avg });
  }
  for (const team of teamStatsMap.values()) {
    team.players.sort((a, b) => (b.avg?.ppg ?? -1) - (a.avg?.ppg ?? -1));
  }

  const champ = championship as any;

  const completedByRound = new Map<string, any[]>();
  console.log("Tournament ID:", tournament.id);
  console.log("Completed matches count:", completed?.length);
  (completed ?? []).forEach((g: any) => {
    const r = g.round_label || 'OTHER';
    if (!completedByRound.has(r)) completedByRound.set(r, []);
    completedByRound.get(r)!.push(g);
  });

  const upcomingByRound = new Map<string, any[]>();
  (upcoming ?? []).forEach((g: any) => {
    const r = g.round_label || 'OTHER';
    if (!upcomingByRound.has(r)) upcomingByRound.set(r, []);
    upcomingByRound.get(r)!.push(g);
  });
  const sortedUpcomingRounds = [...upcomingByRound.entries()].sort(([a], [b]) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );

  const maxGames = Math.max(...Array.from(statsByPlayer.values()).map(e => e.gamesPlayed), 0);
  const minGamesRequired = Math.max(1, Math.ceil(maxGames * 0.6));

  const allPlayerStats: { player: any; teamName: string; avg: any }[] = [];
  for (const team of teamStatsMap.values()) {
    for (const p of team.players) {
      if (p.avg) allPlayerStats.push({ player: p.player, teamName: team.teamName, avg: p.avg });
    }
  }

  const getTop = (statKey: string) => [...allPlayerStats].sort((a, b) => {
    const aQual = a.avg.gamesPlayed >= minGamesRequired ? 1 : 0;
    const bQual = b.avg.gamesPlayed >= minGamesRequired ? 1 : 0;
    if (aQual !== bQual) return bQual - aQual;
    return b.avg[statKey] - a.avg[statKey];
  }).slice(0, 5);

  const topPts = getTop('ppg');
  const topAst = getTop('apg');
  const topReb = getTop('rpg');
  const topStl = getTop('spg');

  return (
    <div className="space-y-10">
      <BackButton />
      {/* Header Panel */}
      <div className="surface-elevated rounded-xl p-6 md:p-8 relative overflow-hidden">
        {/* Subtle accent glow */}
        <div className="absolute top-0 left-0 w-full h-1 bg-flag-red" />
        
        <div className="flex justify-between items-start">
          <div>
            <p className="text-xs font-mono text-flag-red font-bold uppercase tracking-widest mb-2">{tournament.status.replace(/_/g, ' ')}</p>
            <h1 className="text-3xl md:text-5xl text-white font-display tracking-widest">{tournament.name}</h1>
            <p className="text-white/50 font-mono text-xs md:text-sm mt-3 uppercase tracking-widest font-bold">
              {tournament.format.replace(/_/g, ' ')} · {tournament.match_format} · {tournament.start_date ? new Date(tournament.start_date).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : 'TBD'} – {tournament.end_date ? new Date(tournament.end_date).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : 'TBD'}
            </p>
          </div>
          {isAdmin && (
            <div className="inline-flex bg-[#111827] rounded-xl p-1 border border-white/10 mt-2">
              <Link
                href={`/tournaments/${params.id}?gt=REGULAR`}
                className={`px-4 py-2 text-[10px] font-mono font-bold uppercase tracking-widest rounded-lg transition-all duration-200 ${gameType === 'REGULAR' ? 'bg-flag-red text-white' : 'text-white/40 hover:text-white hover:bg-white/5'}`}
              >
                Regular
              </Link>
              <Link
                href={`/tournaments/${params.id}?gt=PLAYOFF`}
                className={`px-4 py-2 text-[10px] font-mono font-bold uppercase tracking-widest rounded-lg transition-all duration-200 ${gameType === 'PLAYOFF' ? 'bg-flag-red text-white' : 'text-white/40 hover:text-white hover:bg-white/5'}`}
              >
                Playoffs
              </Link>
            </div>
          )}
        </div>
      </div>

      {/* Champion banner */}
      {champ && (
        <div className="surface-elevated rounded-xl border border-flag-gold/30 bg-[#1f2937] p-6 flex items-center gap-5">
          <div className="w-16 h-16 rounded-full bg-[#111827] flex items-center justify-center border border-flag-gold/30 shrink-0">
            <span className="text-3xl">🏆</span>
          </div>
          <div>
            <p className="text-[10px] font-mono text-flag-gold uppercase tracking-[0.2em] mb-1 font-bold">Champion</p>
            <Link href={`/teams/${champ.champion?.slug}`} className="hover:text-flag-gold hover:underline transition-colors block">
              <p className="text-2xl md:text-3xl text-white font-display tracking-widest">{champ.champion?.name}</p>
            </Link>
            {champ.runner_up?.name && (
              <p className="text-xs text-white/50 font-mono mt-1 uppercase tracking-widest">
                RUNNER-UP: <Link href={`/teams/${champ.runner_up.slug}`} className="text-white/80 hover:text-flag-gold hover:underline transition-colors">{champ.runner_up.name}</Link>
              </p>
            )}
          </div>
        </div>
      )}

      {/* Top Section: Leaderboards & Standings/Bracket */}
      {tournament.format === 'VETERANS_LEAGUE' ? (
        <div className="flex flex-col xl:flex-row gap-6">
          {/* Left Column (2 Leaderboards) */}
          <div className="w-full xl:w-[280px] shrink-0 space-y-6 hidden xl:block">
            <LeaderboardCard title="Points Per Game" leaders={topPts} dataKey="ppg" />
            <LeaderboardCard title="Assists Per Game" leaders={topAst} dataKey="apg" />
          </div>

          {/* Center Content (Standings) */}
          <div className="flex-1 min-w-0">
          <section className="surface-elevated rounded-xl p-6 md:p-8 overflow-hidden">
              <h2 className="text-xl font-display text-white tracking-widest mb-6">STANDINGS</h2>
              <StandingsTable matchups={(matchups ?? []) as any} teams={(() => {
                const teamMap = new Map<string, any>();
                for (const r of (rosters ?? []) as any[]) {
                  if (r.team && !teamMap.has(r.team.id)) teamMap.set(r.team.id, r.team);
                }
                for (const m of (matchups ?? []) as any[]) {
                  if (m.team_a && !teamMap.has(m.team_a.id)) teamMap.set(m.team_a.id, m.team_a);
                  if (m.team_b && !teamMap.has(m.team_b.id)) teamMap.set(m.team_b.id, m.team_b);
                }
                return Array.from(teamMap.values());
              })()} seeds={(seeds ?? []) as any} />
            </section>
          </div>

          {/* Right Column (2 Leaderboards) */}
          <div className="w-full xl:w-[280px] shrink-0 space-y-6 hidden xl:block">
            <LeaderboardCard title="Rebounds Per Game" leaders={topReb} dataKey="rpg" />
            <LeaderboardCard title="Steals Per Game" leaders={topStl} dataKey="spg" />
          </div>
        </div>
      ) : (
        <div className="relative">
          {/* Absolute Left Column for 1920px screens */}
          <div className="absolute top-0 -left-[250px] w-[240px] space-y-6 hidden min-[1880px]:block">
            <LeaderboardCard title="Points Per Game" leaders={topPts} dataKey="ppg" />
            <LeaderboardCard title="Assists Per Game" leaders={topAst} dataKey="apg" />
          </div>

          <section className="surface-elevated rounded-xl p-6 md:p-8 overflow-hidden">
            <h2 className="text-xl font-display text-white tracking-widest mb-6">BRACKET</h2>
            <div className="overflow-x-auto pb-4">
              <BracketTree matchups={(matchups ?? []) as any} defaultMatchFormat={tournament.match_format} layout={tournament.playoff_size === 'CROSS_GROUP_PLAYOFF' ? 'cross_group' : undefined} />
            </div>
          </section>

          {/* Absolute Right Column for 1920px screens */}
          <div className="absolute top-0 -right-[250px] w-[240px] space-y-6 hidden min-[1880px]:block">
            <LeaderboardCard title="Rebounds Per Game" leaders={topReb} dataKey="rpg" />
            <LeaderboardCard title="Steals Per Game" leaders={topStl} dataKey="spg" />
          </div>
        </div>
      )}

      {tournament.format === 'VETERANS_LEAGUE' ? (
        <>

          {/* Playoff Bracket — only shown when admin makes it visible */}
          {tournament.playoffs_visible && (matchups ?? []).some((m: any) => m.bracket_side === 'WINNERS' || m.bracket_side === 'PLAY_IN') && (
            <section className="surface-elevated rounded-xl p-6 md:p-8 overflow-hidden">

              <div className="overflow-x-auto pb-4">
                <BracketTree matchups={((matchups ?? []) as any[]).filter((m: any) => m.bracket_side !== 'ROUND_ROBIN')} defaultMatchFormat={tournament.match_format} layout={tournament.playoff_size === 'CROSS_GROUP_PLAYOFF' ? 'cross_group' : undefined} />
              </div>
            </section>
          )}

          <section>
            <h2 className="text-xl font-display text-white tracking-widest mb-3">UPCOMING MATCHES</h2>
            <MatchesFilter 
              rounds={sortedUpcomingRounds.map(([roundName, games]) => ({ roundName, games }))}
              isUpcoming={true}
            />
          </section>
        </>
      ) : (
        <>
          <section>
            <h2 className="text-xl font-display text-white tracking-widest mb-3">UPCOMING MATCHES</h2>
            <MatchesFilter 
              rounds={sortedUpcomingRounds.map(([roundName, games]) => ({ roundName, games }))}
              isUpcoming={true}
            />
          </section>
        </>
      )}

      <section>
        <h2 className="text-xl font-display text-white tracking-widest mb-3">COMPLETED MATCHES</h2>
        <MatchesFilter 
          rounds={[...completedByRound.entries()].map(([roundName, games]) => ({ roundName, games }))}
        />
      </section>

      {/* Player Stats */}
      {teamStatsMap.size > 0 && (
        <TournamentPlayerStats teams={Array.from(teamStatsMap.values())} />
      )}

      {/* Mobile Leaderboards (Bottom) */}
      <div className={`grid grid-cols-1 md:grid-cols-2 gap-6 mt-12 ${tournament.format === 'VETERANS_LEAGUE' ? 'xl:hidden' : 'min-[1880px]:hidden'}`}>
        <LeaderboardCard title="Points Per Game" leaders={topPts} dataKey="ppg" />
        <LeaderboardCard title="Assists Per Game" leaders={topAst} dataKey="apg" />
        <LeaderboardCard title="Rebounds Per Game" leaders={topReb} dataKey="rpg" />
        <LeaderboardCard title="Steals Per Game" leaders={topStl} dataKey="spg" />
      </div>

    </div>
  );
}
