import { CarStats } from '../../shared/sim.js';

export type RaceMode = 'quick' | 'timetrial' | 'gp' | 'custom' | 'online';
export type Weather = 'dry' | 'wet' | 'storm';
export type CameraMode = 'broadcast' | 'chase' | 'driver' | 'leader';

export interface RacerSetup {
  name: string;
  color: string;
  stats: CarStats;
  isAI: boolean;
  body: string;
}

export interface StandingRow {
  name: string;
  color: string;
  isPlayer: boolean;
  finished: boolean;
  lapLabel: string;
  progress: number; // 0..1 around lap (for minimap)
  gapSeconds: number | null;
}

export interface HudState {
  speedKmh: number;
  speedRatio: number;
  throttle: number;
  brake: number;
  gripRatio: number;
  slipAngle: number; // rad, + drifting right
  drift: number;     // 0..1 slide intensity
  inLaneZone: boolean;
  inPitZone: boolean;
  deslothed: boolean;
  deslotTimer: number;
  lap: number; // 1-based display lap
  laps: number;
  position: number;
  racerCount: number;
  raceTime: number;
  lapTime: number;
  bestLap: number | null;
  lastLap: number | null;
  countdown: number; // 3,2,1,0 = GO
  message: string | null;
  weather: Weather;
  standings: StandingRow[];
  penaltyTime: number;
  cameraMode: CameraMode;
}

export interface RaceResultRow {
  name: string;
  color: string;
  isPlayer: boolean;
  finishTime: number | null;
  bestLap: number | null;
  deslots: number;
  penalty: number;
  position: number;
  finished?: boolean;
  dnf?: boolean;
}

export interface RaceResults {
  spectator?: boolean;
  rows: RaceResultRow[];
  playerPosition: number;
  playerBestLap: number | null;
  mode: RaceMode;
  hostId?: string; // online: authoritative host socket id (rematch rights)
}

export interface ExternalInput {
  throttle: number;
  brake: number;
  laneChange: boolean;
  reset: boolean;
}
