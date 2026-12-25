// Gamepad analog scaling (pure helper extracted from GameCanvas's poll so
// the deadzone curve is testable headlessly; semantics unchanged).

export const GAMEPAD_DEADZONE = 0.1;

/** Rescale a trigger axis value past the deadzone, clamped to 0..1. */
export function applyGamepadDeadzone(v: number): number {
  const scaled = (v - GAMEPAD_DEADZONE) / (1 - GAMEPAD_DEADZONE);
  return Math.min(1, Math.max(0, scaled));
}
