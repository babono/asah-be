// Which moments of the video the AI sees. Each guide step the trainee marked
// becomes a segment (from its mark to the next one); rubric lines tied to that
// step are judged on that segment only. Lines with no step, or whose step was
// never marked, are judged on the whole video.

export type Criterion = { criterion_id: string; title: string; ai_criteria: string; step: string | null };
export type Step = { key: string; title: string; hint?: string | null; start: number | null; end?: number | null };

export type Segment = {
  /** Guide step key; null = the whole video. */
  step: string | null;
  title: string;
  hint: string | null;
  start: number;
  end: number;
  criteria: Criterion[];
  /** Seconds into the video of each still frame, in order. */
  times: number[];
};

export type FrameSettings = { fps: number; maxFrames: number };

/** At least this many frames per segment, so a short step is still seen moving. */
export const MIN_FRAMES = 4;

export function planSegments(
  criteria: Criterion[],
  steps: Step[],
  duration: number,
  settings: FrameSettings,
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

  const byStep = new Map<string | null, Criterion[]>();
  for (const c of criteria) {
    const step = timed.find((s) => s.key === c.step && s.start !== null);
    const key = step ? step.key : null;
    byStep.set(key, [...(byStep.get(key) ?? []), c]);
  }

  const segments: Segment[] = [];
  for (const [key, list] of byStep) {
    const step = key === null ? null : timed.find((s) => s.key === key)!;
    const start = step ? step.start! : 0;
    const end = step ? step.end! : duration;
    segments.push({
      step: key,
      title: step ? step.title : "Seluruh video",
      hint: step?.hint ?? null,
      start,
      end,
      criteria: list,
      times: frameTimes(start, end, duration, settings),
    });
  }
  // Steps in time order, the whole-video segment last.
  segments.sort((a, b) => (a.step === null ? 1 : 0) - (b.step === null ? 1 : 0) || a.start - b.start);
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
