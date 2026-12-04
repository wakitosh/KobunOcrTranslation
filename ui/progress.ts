/** Remaining-time text for a running local translation; null when the worker has no estimate yet. */
export type JobProgress = { phase?: string; eta_seconds?: number | null };

export function remainingTimeText(progress?: JobProgress | null): string | null {
  const seconds = Number(progress?.eta_seconds);
  if (progress?.eta_seconds === null || progress?.eta_seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 5) return 'まもなく完了';
  const rounded = Math.max(5, Math.round(seconds / 5) * 5);
  if (rounded < 60) return `残り約${rounded}秒`;
  return `残り約${Math.max(1, Math.round(seconds / 60))}分`;
}
