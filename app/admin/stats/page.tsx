import Link from '@/components/HiddenLink';
import { createClient } from '@/lib/supabase/server';
import { fetchAll } from '@/lib/supabase/fetch-all';
import { averageStats } from '@/lib/stats';
import type { PlayerGameStats } from '@/lib/types';
import BackButton from '@/components/BackButton';
import TournamentFilter from '@/components/TournamentFilter';
import { slugify } from '@/lib/format';

export const metadata = {
  title: 'Admin Stats — 2K Veterans League',
};

export default async function AdminStatsPage({ searchParams }: { searchParams: { t?: string } }) {
  const supabase = createClient();

  const { data: tournaments } = await supabase.from('tournaments').select('id, name, status').order('created_at', { ascending: false });
  const activeParam = searchParams.t;
  
  const activeTournamentObj = tournaments?.find(t => t.id === activeParam || slugify(t.name) === activeParam) ?? tournaments?.[0];
  const activeTournament = activeTournamentObj?.id || '';
  const activeTournamentSlug = activeTournamentObj ? slugify(activeTournamentObj.name) : '';

  const { data: teams } = await supabase
    .from('teams')
    .select('id, name, tournament_id')
    .eq('tournament_id', activeTournament)
    .order('name');

  const { data: players } = await supabase
    .from('players')
    .select('id, gamertag, position, slug');

  const { data: rosters } = await supabase
    .from('tournament_rosters')
    .select('tournament_id, team_id, player_id')
    .eq('tournament_id', activeTournament);

  // Admins see ALL stats (RLS allows admin to see unverified too)
  const allStats = await fetchAll<any>((from, to) => supabase
    .from('player_game_stats')
    .select(
      'id, player_id, team_id, pts, reb, ast, stl, blk, fgm, fga, tpm, tpa, ftm, fta, turnovers, did_not_play, is_verified, game:games!player_game_stats_game_id_fkey(id, home_team_id, away_team_id, home_score, away_score, status, schedule:schedules(tournament_id))'
    )
    .order('id')
    .range(from, to));

  const tournamentStats = (allStats ?? []).filter((s: any) => s.game?.schedule?.tournament_id === activeTournament);

  const verifiedStats = tournamentStats.filter((s: any) => s.is_verified && !s.did_not_play);
  const pendingStats = tournamentStats.filter((s: any) => !s.is_verified && !s.did_not_play);

  const buildPlayerMap = (rows: any[]) => {
    const map = new Map<string, { rows: PlayerGameStats[]; wins: number; gamesPlayed: number }>();
    for (const row of rows) {
      if (!map.has(row.player_id)) {
        map.set(row.player_id, { rows: [], wins: 0, gamesPlayed: 0 });
      }
      const entry = map.get(row.player_id)!;
      entry.rows.push(row as PlayerGameStats);
      entry.gamesPlayed++;
      const game = row.game;
      if (game && row.team_id) {
        const isHome = game.home_team_id === row.team_id;
        const myScore = isHome ? game.home_score : game.away_score;
        const oppScore = isHome ? game.away_score : game.home_score;
        if (myScore != null && oppScore != null && myScore > oppScore) entry.wins++;
      }
    }
    return map;
  };

  const verifiedByPlayer = buildPlayerMap(verifiedStats);
  const pendingByPlayer = buildPlayerMap(pendingStats);

  const totalVerifiedGames = new Set(verifiedStats.map((s: any) => s.game?.id)).size;
  const totalPendingGames = new Set(pendingStats.map((s: any) => s.game?.id)).size;

  return (
    <div className="space-y-10">
      <BackButton />

      {/* Header */}
      <div className="section-header !mb-6 !pb-0 !border-b-0">
        <p className="text-[10px] text-flag-gold font-mono uppercase tracking-[0.3em] mb-1 font-bold">Admin / Stats</p>
        <h1 className="text-4xl md:text-5xl text-white font-display tracking-[0.12em] uppercase mb-4">PLAYER STATS</h1>
        <div className="flex gap-6 text-sm text-white/40 mb-6">
          <span>
            <span className="text-white font-mono">{totalVerifiedGames}</span> verified games
          </span>
          {totalPendingGames > 0 && (
            <span>
              <span className="text-white/30 font-mono">{totalPendingGames}</span> pending review
            </span>
          )}
        </div>

        <div className="flex items-center gap-4 bg-[#1f2937] p-2 rounded-xl border border-white/10 w-fit mt-6">
          <p className="text-[10px] font-mono text-white/40 uppercase tracking-widest font-bold pl-2">Tournament</p>
          <TournamentFilter tournaments={tournaments ?? []} activeId={activeTournamentSlug} basePath="/admin/stats" />
        </div>
      </div>

      {(!teams || teams.length === 0) && (
        <div className="surface-elevated rounded-xl p-8 text-center border border-white/10">
          <p className="text-white/40 font-mono text-[10px] uppercase font-bold tracking-widest">No teams registered yet.</p>
        </div>
      )}

      {(teams ?? []).map((team) => {
        const teamRosterIds = new Set((rosters ?? []).filter(r => r.team_id === team.id).map(r => r.player_id));
        const roster = (players ?? []).filter((p) => teamRosterIds.has(p.id));
        const rows = roster
          .map((player) => {
            const verified = verifiedByPlayer.get(player.id);
            const pending = pendingByPlayer.get(player.id);
            const verifiedAvg = verified?.rows.length
              ? averageStats(verified.rows, verified.wins, verified.gamesPlayed)
              : null;
            const pendingAvg = pending?.rows.length
              ? averageStats(pending.rows, pending.wins, pending.gamesPlayed)
              : null;
            return { player, verifiedAvg, pendingAvg };
          })
          .sort((a, b) => {
            const aPPG = a.verifiedAvg?.ppg ?? a.pendingAvg?.ppg ?? -1;
            const bPPG = b.verifiedAvg?.ppg ?? b.pendingAvg?.ppg ?? -1;
            return bPPG - aPPG;
          });

        const hasAnyStats = rows.some((r) => r.verifiedAvg || r.pendingAvg);

        return (
          <section key={team.id}>
            <div className="flex items-center gap-4 mb-4">
              <h2 className="text-lg text-white font-display tracking-widest">{team.name}</h2>
              <Link href={`/teams/${team.id}`} className="text-[10px] font-mono text-white/40 hover:text-white transition-colors uppercase tracking-widest">
                Public view →
              </Link>
            </div>

            <div className="surface-elevated rounded-xl border border-white/10 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs stat-mono">
                  <thead>
                    <tr className="bg-[#111827] border-b border-white/10 text-white/50 uppercase tracking-widest text-[9px] font-bold">
                      <th className="text-left px-6 py-4 font-bold">Player</th>
                      <th className="px-4 py-4 text-right">GP</th>
                      <th className="px-4 py-4 text-right">PPG</th>
                      <th className="px-4 py-4 text-right">RPG</th>
                      <th className="px-4 py-4 text-right">APG</th>
                      <th className="px-4 py-4 text-right">SPG</th>
                      <th className="px-4 py-4 text-right">BPG</th>
                      <th className="px-4 py-4 text-right">FG%</th>
                      <th className="px-4 py-4 text-right">3P%</th>
                      <th className="px-4 py-4 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!hasAnyStats && (
                      <tr>
                        <td colSpan={10} className="px-5 py-6 text-white/40 text-[10px] font-bold text-center font-mono uppercase tracking-widest">
                          No game stats recorded yet.
                        </td>
                      </tr>
                    )}
                    {rows.map(({ player, verifiedAvg, pendingAvg }) => {
                      const avg = verifiedAvg ?? pendingAvg;
                      if (!avg) return null;
                      const isPending = !verifiedAvg && !!pendingAvg;
                      return (
                        <tr key={player.id} className={`border-b border-white/5 last:border-b-0 hover:bg-white/[0.03] transition-colors group/row ${isPending ? 'opacity-60' : ''}`}>
                          <td className="px-6 py-4">
                            <Link href={`/${player.slug}`} className="text-white font-bold font-body hover:text-flag-gold transition-colors">{player.gamertag}</Link>
                            {player.position && (
                              <span className="ml-3 px-1.5 py-0.5 bg-[#111827] border border-white/10 rounded-xl text-[9px] text-white/30 uppercase">{player.position}</span>
                            )}
                          </td>
                          <td className="px-4 py-4 text-right text-white/30">{avg.gamesPlayed}</td>
                          <td className="px-4 py-4 text-right text-white font-bold">{avg.ppg}</td>
                          <td className="px-4 py-4 text-right text-white/50">{avg.rpg}</td>
                          <td className="px-4 py-4 text-right text-white/50">{avg.apg}</td>
                          <td className="px-4 py-4 text-right text-white/50">{avg.spg}</td>
                          <td className="px-4 py-4 text-right text-white/50">{avg.bpg}</td>
                          <td className="px-4 py-4 text-right text-white/30">{avg.fgPct}%</td>
                          <td className="px-4 py-4 text-right text-white/30">{avg.tpPct}%</td>
                          <td className="px-4 py-4 text-right">
                            <span className={`text-[9px] font-mono font-bold px-2 py-1 rounded-full border ${
                              isPending
                                ? 'text-white/30 bg-white/[0.03] border-white/[0.06]'
                                : 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30 shadow-[0_0_10px_rgba(16,185,129,0.1)]'
                            }`}>
                              {isPending ? 'PENDING' : 'VERIFIED'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}

