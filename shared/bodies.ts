// Car body catalog — shared by client (garage/visuals) and server
// (authoritative loadout validation + stat computation).

export interface CarBody {
  id: string;
  name: string;
  era: string;
  description: string;
  price: number; // credits, 0 = starter
  mods: { top: number; grip: number; acc: number }; // small flavour deltas, level-based upgrades dominate
}

export const BODIES: CarBody[] = [
  { id: 'studio-gt', name: 'Studio GT', era: 'Starter', description: 'The trusty club car everyone starts with. Honest, tunable, forgiving.', price: 0, mods: { top: 0, grip: 0, acc: 0 } },
  { id: 'classic-f1', name: '1967 Grand Prix', era: 'Classic F1', description: 'Long nose, huge rear wing, exposed wheels. Twitchy but glorious.', price: 600, mods: { top: 2, grip: -1, acc: 1 } },
  { id: 'groupc', name: 'Group C Prototype', era: 'Le Mans', description: 'Slick wedge from the golden age of endurance racing. Planted at speed.', price: 1200, mods: { top: 1, grip: 2, acc: 0 } },
  { id: 'dtm', name: 'Tourenwagen DTM', era: 'Modern DTM', description: 'Boxy touring car with aero everywhere. Forgiving and quick off the line.', price: 900, mods: { top: 0, grip: 1, acc: 2 } },
  { id: 'vortex', name: 'Vortex Concept', era: 'Sci-fi', description: 'Neon-trimmed concept racer. Who knows how it works. It just works.', price: 2000, mods: { top: 2, grip: 1, acc: 1 } },
];

export function bodyById(id: string): CarBody {
  return BODIES.find((b) => b.id === id) ?? BODIES[0];
}

export function isKnownBody(id: unknown): id is string {
  return typeof id === 'string' && BODIES.some((b) => b.id === id);
}
