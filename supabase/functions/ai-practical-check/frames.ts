// Which moments of the video the AI sees. Each guide step the trainee marked
// becomes a segment (from its mark to the next one); rubric lines tied to that
// step are judged on that segment only. Lines with no step, or whose step was
// never marked, are judged on the whole video.
// Movement lines (a nod, a bow) are judged with more frames per second, since
// a quick movement falls between frames at 1 fps, and in short overlapping
// windows: over a long run of frames the model stops looking and calls a
// movement near the end missing. The worker then counts a line as passed if
// any window shows it done right (see combineWindows in worker.ts).

export type CheckKind = "still" | "movement";
export type Criterion = {
  criterion_id: string;
  title: string;
  ai_criteria: string;
  step: string | null;
  /** Missing in checks queued before movement lines existed: still. */
  kind?: CheckKind;
};
export type Step = { key: string; title: string; hint?: string | null; start: number | null; end?: number | null };

export type Segment = {
  /** Guide step key; null = the whole video. */
  step: string | null;
  kind: CheckKind;
  title: string;
  hint: string | null;
  start: number;
  end: number;
  criteria: Criterion[];
  /** Seconds into the video of each still frame, in order. */
  times: number[];
};

export type FrameSettings = { fps: number; maxFrames: number };
export type MovementSettings = { fps: number; windowSeconds: number; maxWindows: number };
/** Frame rate for still lines, and optionally the movement-line windows. */
export type PlanSettings = FrameSettings & { movement?: MovementSettings };

/** Movement lines when no setting is given: 3 s windows at 4 frames a second, at most 12 windows. */
export const MOVEMENT_DEFAULTS: MovementSettings = { fps: 4, windowSeconds: 3, maxWindows: 12 };
/** Overlap between windows, so a movement on a boundary is seen whole in one of them. */
export const WINDOW_OVERLAP = 0.5;

/**
 * [start, end] windows covering start..end. A span longer than maxWindows
 * windows gets wider windows (each window keeps the same number of frames, so
 * fewer per second) rather than more calls.
 */
export function movementWindows(start: number, end: number, { windowSeconds, maxWindows }: MovementSettings): [number, number][] {
  const len = end - start;
  if (len <= windowSeconds) return [[start, end]];
  const n = Math.min(maxWindows, Math.ceil((len - WINDOW_OVERLAP) / (windowSeconds - WINDOW_OVERLAP)));
  const width = Math.max(windowSeconds, (len + (n - 1) * WINDOW_OVERLAP) / n);
  const stride = n > 1 ? (len - width) / (n - 1) : 0;
  const round = (x: number) => Math.round(x * 10) / 10;
  return Array.from({ length: n }, (_, i) => [round(start + i * stride), round(Math.min(end, start + i * stride + width))]);
}

/** At least this many frames per segment, so a short step is still seen moving. */
export const MIN_FRAMES = 4;

export function planSegments(
  criteria: Criterion[],
  steps: Step[],
  duration: number,
  settings: PlanSettings,
): { segments: Segment[]; steps: Step[] } {
  if (!(duration > 0)) throw new Error("video has no duration yet");
  const marked = steps
    .filter((s) => typeof s.start === "number" && s.start! >= 0 && s.start! < duration)
    .sort((a, b) => a.start! - b.start!);
  const timed: Step[] = steps.map((s) => {
    const i = marked.indexOf(s);
    if (i < 0) return { ...s, start: null, end: null };
    return { ...s, end: i + 1 < marked.length ? marked[i + 1].start! : duration };
  });

  // One segment per step and kind of line.
  const groups = new Map<string, { key: string | null; kind: CheckKind; list: Criterion[] }>();
  for (const c of criteria) {
    const step = timed.find((s) => s.key === c.step && s.start !== null);
    const key = step ? step.key : null;
    const kind: CheckKind = c.kind === "movement" ? "movement" : "still";
    const id = `${key ?? ""}|${kind}`;
    if (!groups.has(id)) groups.set(id, { key, kind, list: [] });
    groups.get(id)!.list.push(c);
  }

  const segments: Segment[] = [];
  for (const { key, kind, list } of groups.values()) {
    const step = key === null ? null : timed.find((s) => s.key === key)!;
    const start = step ? step.start! : 0;
    const end = step ? step.end! : duration;
    const base = { step: key, kind, title: step ? step.title : "Seluruh video", hint: step?.hint ?? null, criteria: list };
    if (kind === "still") {
      segments.push({ ...base, start, end, times: frameTimes(start, end, duration, settings) });
      continue;
    }
    const m = settings.movement ?? MOVEMENT_DEFAULTS;
    const perWindow = { fps: m.fps, maxFrames: Math.max(MIN_FRAMES, Math.round(m.windowSeconds * m.fps)) };
    for (const [a, b] of movementWindows(start, end, m)) {
      segments.push({ ...base, start: a, end: b, times: frameTimes(a, b, duration, perWindow) });
    }
  }
  // Steps in time order, the whole-video segment last; still before movement.
  segments.sort((a, b) =>
    (a.step === null ? 1 : 0) - (b.step === null ? 1 : 0) || a.start - b.start ||
    (a.kind === "movement" ? 1 : 0) - (b.kind === "movement" ? 1 : 0)
  );
  return { segments, steps: timed };
}

/** Evenly spaced frames, one in the middle of each slice, never past the end of the video. */
export function frameTimes(start: number, end: number, duration: number, { fps, maxFrames }: FrameSettings): number[] {
  const len = Math.max(0.1, end - start);
  const n = Math.max(MIN_FRAMES, Math.min(maxFrames, Math.round(len * fps)));
  const last = Math.max(0, duration - 0.1);
  const times = new Set<number>();
  for (let i = 0; i < n; i++) {
    times.add(Math.min(last, Math.round((start + ((i + 0.5) * len) / n) * 10) / 10));
  }
  return [...times].sort((a, b) => a - b);
}
