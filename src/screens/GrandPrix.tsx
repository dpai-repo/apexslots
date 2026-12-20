import { SaveData } from '../store/save.js';
import {
  ChampionshipState, GP_POINTS, GP_PURSE, GP_ROUNDS,
  championshipStandings, isChampionshipComplete, playerChampionshipPosition, purseForPosition,
} from '../../shared/championship.js';

interface Props {
  save: SaveData;
  onExit: () => void;
  onCreateChampionship: () => void; // fresh roster (also used to start over after completion)
  onAbandonChampionship: () => void;
  onStartRound: (roundIndex: number) => void;
}

const WEATHER_LABEL: Record<string, string> = { dry: 'Dry', wet: 'Wet', storm: 'Storm' };

export default function GrandPrix(props: Props) {
  const champ: ChampionshipState | null = props.save.championship;

  return (
    <div className="screen">
      <header className="screen-head">
        <button className="btn" onClick={props.onExit}>← Menu</button>
        <div className="head-title">
          <h1>🏆 Grand Prix Championship</h1>
          <p>Seven rounds over every official circuit · points {GP_POINTS.join('/')} · purse ◆{GP_PURSE[0]} for the champion</p>
        </div>
      </header>

      {!champ ? (
        <section className="panel">
          <h2>Start a championship</h2>
          <p>
            Race all seven official circuits in order — Doubled Oval to Paperclip Chicane — against the same five
            rivals every round. Score {GP_POINTS.join(', ')} points per round (DNFs score nothing), and the final
            position pays a purse of ◆{GP_PURSE.join(' / ')} instead of per-race rewards. Every round enforces the
            pit rule: one compliant pass through the blue pit zone at ≤14 earns no penalty; never slowing costs +5s.
          </p>
          <p className="fine-print">Your roster, points and round results are saved — refresh the page mid-championship and pick up where you left off.</p>
          <button className="btn btn-primary btn-block" onClick={props.onCreateChampionship}>Start championship</button>
        </section>
      ) : (
        <>
          <div className="gp-layout">
            <section className="panel">
              <h2>Rounds</h2>
              <div className="gp-rounds">
                {GP_ROUNDS.map((round) => {
                  const done = round.roundIndex < champ.roundIndex;
                  const isNext = round.roundIndex === champ.roundIndex && !isChampionshipComplete(champ);
                  const winner = done ? champ.roundResults[round.roundIndex]?.standings[0] : undefined;
                  return (
                    <div key={round.roundIndex} className={`gp-round ${done ? 'done' : isNext ? 'next' : ''}`}>
                      <span className="seat-slot">R{round.roundIndex + 1}</span>
                      <span className="gp-round-name">
                        {round.trackName}
                        <small>{round.laps} laps · {WEATHER_LABEL[round.weather]} · pit rule</small>
                      </span>
                      <span className="gp-round-state">
                        {done ? `🏁 ${winner?.name ?? ''}` : isNext ? '▶ Next' : '🔒'}
                      </span>
                    </div>
                  );
                })}
              </div>
              {isChampionshipComplete(champ) ? (
                <ChampionPanel champ={champ} onRestart={props.onCreateChampionship} />
              ) : (
                <NextRoundPanel
                  champ={champ}
                  onStartRound={props.onStartRound}
                  onAbandon={props.onAbandonChampionship}
                />
              )}
            </section>

            <section className="panel">
              <h2>Points table</h2>
              <table className="results-table">
                <thead><tr><th>#</th><th>Driver</th><th>Pts</th><th>Wins</th><th>Fastest laps</th></tr></thead>
                <tbody>
                  {championshipStandings(champ).map((r) => (
                    <tr key={r.entrantId} className={r.isPlayer ? 'me' : ''}>
                      <td>{r.position}</td>
                      <td><span className="standing-dot" style={{ background: r.color }} /> {r.name}{r.isPlayer ? ' (you)' : ''}</td>
                      <td>{r.points}</td>
                      <td>{r.wins}</td>
                      <td>{r.bestLaps}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="fine-print">Ties broken by wins, then fastest laps. DNFs score 0. Purse (final position): P1 ◆{GP_PURSE[0]} · P2 ◆{GP_PURSE[1]} · P3 ◆{GP_PURSE[2]}.</p>
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function NextRoundPanel(props: { champ: ChampionshipState; onStartRound: (roundIndex: number) => void; onAbandon: () => void }) {
  const round = GP_ROUNDS[props.champ.roundIndex];
  if (!round) return null;
  return (
    <div className="gp-next">
      <button className="btn btn-primary btn-block" onClick={() => props.onStartRound(round.roundIndex)}>
        Race Round {round.roundIndex + 1} — {round.trackName} ({round.laps} laps · {WEATHER_LABEL[round.weather]})
      </button>
      <button className="btn btn-block" onClick={props.onAbandon}>Abandon championship</button>
    </div>
  );
}

function ChampionPanel(props: { champ: ChampionshipState; onRestart: () => void }) {
  const standings = championshipStandings(props.champ);
  const champion = standings[0];
  const playerPos = playerChampionshipPosition(props.champ);
  const purse = purseForPosition(playerPos);
  return (
    <div className="gp-next">
      <p className="gp-champion">🏆 {champion.name} is champion{champion.isPlayer ? ' — that\'s you!' : ''}</p>
      <p className="fine-print">
        You finished P{playerPos}{purse > 0 ? ` — purse ◆${purse} paid to your credits` : ' — no purse outside the top 3'}.
      </p>
      <button className="btn btn-primary btn-block" onClick={props.onRestart}>New championship</button>
    </div>
  );
}
