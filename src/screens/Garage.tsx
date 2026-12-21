import { SaveData, UPGRADE_COST, MAX_LEVEL, MAX_DRIVER_NAME } from '../store/save.js';
import { BODIES, bodyById } from '../game/bodies.js';
import { statsForLevels } from '../../shared/sim.js';
import CarPreview from './CarPreview.js';

interface Props {
  save: SaveData;
  onChange: (save: SaveData) => void;
  onExit: () => void;
}

const STAT_ROWS: Array<{ key: 'top' | 'acc' | 'grip' | 'lane'; label: string; desc: string; fmt: (v: number) => string }> = [
  { key: 'top', label: 'Top Speed', desc: 'Flat-out pace on the straights', fmt: (v) => `${Math.round(v)} u/s` },
  { key: 'acc', label: 'Acceleration', desc: 'Snap off the line & out of hairpins', fmt: (v) => `${Math.round(v)} u/s²` },
  { key: 'grip', label: 'Cornering Grip', desc: 'How fast you can dare a curve', fmt: (v) => `${v.toFixed(0)} g-units` },
  { key: 'lane', label: 'Lane Change', desc: 'Speed of the overtake wiggle', fmt: (v) => `${v.toFixed(1)} lanes/s` },
];

const PAINTS = ['#e3402e', '#2e7fe3', '#f2b705', '#37b24d', '#9b59d0', '#ff7a1a', '#e8e4d8', '#22252b', '#e3438f', '#20c2b2'];

export default function Garage(props: Props) {
  const { save, onChange } = props;
  const stats = statsForLevels(save.upgrades.top, save.upgrades.acc, save.upgrades.grip, save.upgrades.lane);
  const body = bodyById(save.selectedBody);

  const buyUpgrade = (key: 'top' | 'acc' | 'grip' | 'lane') => {
    const level = save.upgrades[key];
    const cost = UPGRADE_COST(level);
    if (level >= MAX_LEVEL || save.credits < cost) return;
    onChange({ ...save, credits: save.credits - cost, upgrades: { ...save.upgrades, [key]: level + 1 } });
  };

  const statValue = (key: string) => key === 'top' ? stats.topSpeed + body.mods.top : key === 'acc' ? stats.acceleration + body.mods.acc : key === 'grip' ? stats.grip + body.mods.grip : stats.laneChangeSpeed;

  return (
    <div className="screen">
      <header className="screen-head">
        <button className="btn" onClick={props.onExit}>← Menu</button>
        <div className="head-title">
          <h1>The Garage Rack</h1>
          <p>Your collection, upgrades and paint. Everything is earnable in-game — no pay-to-win.</p>
        </div>
        <div className="credits-chip">◆ {save.credits} credits</div>
      </header>

      <div className="garage-layout">
        {/* display rack */}
        <section className="panel rack-panel">
          <div className="rack-shelf">
            <CarPreview body={save.selectedBody} color={save.color} number={7} height={230} />
          </div>
          <h2 style={{ margin: '10px 0 2px' }}>{body.name}</h2>
          <p className="fine-print" style={{ marginTop: 0 }}>{body.era} · {body.description}</p>
          <h3>Tuning</h3>
          <div className="stat-list">
            {STAT_ROWS.map((row) => {
              const level = save.upgrades[row.key];
              const cost = UPGRADE_COST(level);
              const maxed = level >= MAX_LEVEL;
              return (
                <div key={row.key} className="stat-row">
                  <div className="stat-info">
                    <b>{row.label}</b> <span className="stat-value">{row.fmt(statValue(row.key))}</span>
                    <small>{row.desc}</small>
                  </div>
                  <div className="pips">{Array.from({ length: MAX_LEVEL }, (_, i) => <span key={i} className={`pip ${i < level ? 'on' : ''}`} />)}</div>
                  <button className="btn btn-upgrade" disabled={maxed || save.credits < cost} onClick={() => buyUpgrade(row.key)}>
                    {maxed ? 'MAX' : `Upgrade ◆${cost}`}
                  </button>
                </div>
              );
            })}
          </div>
          <h3>Paint</h3>
          <div className="paint-row">
            {PAINTS.map((c) => (
              <button key={c} className={`paint-swatch ${save.color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => onChange({ ...save, color: c })} aria-label={`Paint ${c}`} />
            ))}
          </div>
          <label className="field-label" style={{ marginTop: 14 }}>Driver name
            <input value={save.name} maxLength={MAX_DRIVER_NAME} onChange={(e) => onChange({ ...save, name: e.target.value })} placeholder="Your racing name" />
          </label>
          <p className="fine-print">Career: {save.races} races · {save.wins} wins</p>
        </section>

        {/* bodies */}
        <section className="panel bodies-panel">
          <h2>Car Bodies</h2>
          <p className="fine-print">Bodies carry small handling flavours; tuning levels are where the real pace lives.</p>
          <div className="body-grid">
            {BODIES.map((b) => {
              const owned = save.ownedBodies.includes(b.id);
              const selected = save.selectedBody === b.id;
              return (
                <div key={b.id} className={`body-card ${selected ? 'selected' : ''}`}>
                  <CarPreview body={b.id} color={save.color} number={3} height={120} />
                  <h4>{b.name}</h4>
                  <p className="fine-print">{b.era}</p>
                  <p className="body-desc">{b.description}</p>
                  <p className="body-mods">
                    {b.mods.top !== 0 && <span>Speed {b.mods.top > 0 ? '+' : ''}{b.mods.top}</span>}
                    {b.mods.grip !== 0 && <span>Grip {b.mods.grip > 0 ? '+' : ''}{b.mods.grip}</span>}
                    {b.mods.acc !== 0 && <span>Accel {b.mods.acc > 0 ? '+' : ''}{b.mods.acc}</span>}
                    {b.mods.top === 0 && b.mods.grip === 0 && b.mods.acc === 0 && <span>Balanced</span>}
                  </p>
                  {selected ? (
                    <button className="btn btn-primary btn-block" disabled>On the rack ✓</button>
                  ) : owned ? (
                    <button className="btn btn-block" onClick={() => onChange({ ...save, selectedBody: b.id })}>Put on rack</button>
                  ) : (
                    <button className="btn btn-block" disabled={save.credits < b.price} onClick={() => onChange({ ...save, credits: save.credits - b.price, ownedBodies: [...save.ownedBodies, b.id], selectedBody: b.id })}>
                      Buy ◆{b.price}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
