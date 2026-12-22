/**
 * Fast scan mode (docs/EVENT_GROUPS.md, "Fast scan mode"): the pure rules
 * and the sound/vibration feedback shared by the desk and the door station.
 * Kept free of React so the rules are unit tested.
 */

export type FastScanOutcome = "checked-in" | "added" | "already" | "full" | "not-registered" | "error";

/** How long a result fills the screen before the desk is ready again. */
export const FAST_SCAN_RESULT_MS = 1200;
/** The same code is ignored for this long, so one badge held up isn't read again and again. */
export const FAST_SCAN_REPEAT_MS = 4000;

export const FAST_SCAN_STORAGE_KEY = "yuyu.checkIn.fastScan";
export const FAST_SCAN_SOUND_STORAGE_KEY = "yuyu.checkIn.fastScanSound";

/** The headline for each result. Status is never shown by colour alone. */
export const FAST_SCAN_TITLES: Record<FastScanOutcome, string> = {
  "checked-in": "Checked in",
  added: "Added and checked in",
  already: "Already checked in",
  full: "Full",
  "not-registered": "Not registered",
  error: "Not checked in",
};

type ScanResponse =
  | { ok: true; data?: { alreadyCheckedIn: boolean; walkIn?: "added" | "promoted" | null } }
  | { ok: false; error: string; code?: string };

/** Which result a fast-scan answer is. */
export function fastScanOutcome(response: ScanResponse): FastScanOutcome {
  if (response.ok) {
    if (response.data?.alreadyCheckedIn) return "already";
    return response.data?.walkIn ? "added" : "checked-in";
  }
  if (response.code === "CAPACITY_FULL") return "full";
  if (response.code === "NOT_REGISTERED") return "not-registered";
  return "error";
}

/** Whether the last result can be undone: only a check-in this scan made. */
export function canUndoFastScan(outcome: FastScanOutcome): boolean {
  return outcome === "checked-in" || outcome === "added";
}

/**
 * Remembers recently scanned codes. `seen` answers true (ignore it) when the
 * same code came in within `FAST_SCAN_REPEAT_MS`, and records it otherwise.
 * Only an opaque in-memory map: codes are never stored or logged.
 */
export function createRepeatFilter(windowMs = FAST_SCAN_REPEAT_MS) {
  const lastSeen = new Map<string, number>();
  return {
    seen(code: string, now: number = Date.now()): boolean {
      for (const [key, at] of lastSeen) if (now - at >= windowMs) lastSeen.delete(key);
      const at = lastSeen.get(code);
      if (at !== undefined && now - at < windowMs) return true;
      lastSeen.set(code, now);
      return false;
    },
    forget(code: string) {
      lastSeen.delete(code);
    },
  };
}

/** "18 of 20 checked in": against the capacity for walk-in events, else the confirmed guests. */
export function fastScanCountLabel(checkedIn: number, of: number | null): string {
  return of == null ? `${checkedIn} checked in` : `${checkedIn} of ${of} checked in`;
}

/* ---------- Feedback ---------- */

/** Tones (Hz, ms) and vibration pattern for each result; each one is distinct. */
const FEEDBACK: Record<FastScanOutcome, { tones: Array<[number, number]>; vibrate: number[] }> = {
  "checked-in": { tones: [[880, 120]], vibrate: [40] },
  added: { tones: [[660, 90], [990, 140]], vibrate: [40, 60, 40] },
  already: { tones: [[520, 80]], vibrate: [20] },
  full: { tones: [[220, 380]], vibrate: [200, 80, 200] },
  "not-registered": { tones: [[520, 110], [330, 170]], vibrate: [120, 60, 120] },
  error: { tones: [[260, 120], [260, 120]], vibrate: [60, 40, 60] },
};

let audioContext: AudioContext | null = null;

/**
 * Create (or resume) the shared audio context. Browsers only allow sound
 * after a user gesture, so call this from the click that turns fast scan or
 * its sound on.
 */
export function unlockFastScanAudio() {
  if (typeof window === "undefined" || typeof AudioContext === "undefined") return;
  try {
    audioContext ??= new AudioContext();
    void audioContext.resume();
  } catch {
    audioContext = null;
  }
}

/** Plays the result's tones (when sound is on) and vibration. Never throws. */
export function playFastScanFeedback(outcome: FastScanOutcome, options: { sound: boolean }) {
  const feedback = FEEDBACK[outcome];
  if (options.sound) {
    try {
      unlockFastScanAudio();
      const ctx = audioContext;
      if (ctx) {
        let at = ctx.currentTime;
        for (const [frequency, ms] of feedback.tones) {
          const oscillator = ctx.createOscillator();
          const gain = ctx.createGain();
          oscillator.frequency.value = frequency;
          gain.gain.value = 0.08;
          oscillator.connect(gain);
          gain.connect(ctx.destination);
          oscillator.start(at);
          oscillator.stop(at + ms / 1000);
          at += ms / 1000 + 0.04;
        }
      }
    } catch {
      /* sound is best effort */
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      navigator.vibrate(feedback.vibrate);
    } catch {
      /* vibration is best effort */
    }
  }
}
