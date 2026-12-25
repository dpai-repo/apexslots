// Camera cycle order (pure logic extracted from GameCanvas so the cycle —
// shared by the C key, the HUD button (cameraSignal), and the gamepad X
// button — is testable headlessly; semantics unchanged).
import type { CameraMode } from './types.js';

export const CAMERA_ORDER: readonly CameraMode[] = ['broadcast', 'chase', 'driver', 'leader', 'table', 'cinematic', 'reverse'];

/** Race-start default camera index: chase. */
export const CHASE_CAMERA_INDEX = CAMERA_ORDER.indexOf('chase');

/** Next camera in the cycle, wrapping from the last mode back to the first. */
export function nextCameraIndex(idx: number): number {
  return (idx + 1) % CAMERA_ORDER.length;
}
