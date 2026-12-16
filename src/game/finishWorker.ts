// Finish Circuit planner worker: planFinish is a synchronous search that
// can run for seconds on hard layouts — keep it off the UI thread.
import { planFinish, type SeqPiece, type TrackDefinition } from '../../shared/trackModel.js';

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<{ def: TrackDefinition }>) => void) | null;
  postMessage: (m: unknown) => void;
};

ctx.onmessage = (e) => {
  try {
    ctx.postMessage({ plan: planFinish(e.data.def) });
  } catch (err) {
    ctx.postMessage({ plan: null, error: String(err) });
  }
};
export type { SeqPiece };
