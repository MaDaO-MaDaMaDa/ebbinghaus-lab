export const EBBINGHAUS_INTERVALS_HOURS = [1, 9, 24, 48, 144, 744] as const;
export const TOTAL_REVIEW_STEPS = EBBINGHAUS_INTERVALS_HOURS.length;
export const STEP_MEMORY_STRENGTHS = [0.10, 0.25, 0.42, 0.60, 0.78, 0.90, 1.00] as const;
export const RETENTION_ADVANCE_THRESHOLD = 0.25;
export const RETENTION_MAINTAIN_THRESHOLD = 0.10;

export type ReviewOutcome = 'completed' | 'advanced' | 'maintained' | 'regressed' | 'already_completed';

export interface ReviewableItemLike {
  review_step?: number | null;
  is_completed?: number | null;
  last_reviewed_at?: string | null;
  created_at?: string | null;
  interval_days?: number | null;
  memory_strength?: number | null;
  next_review_due?: string | null;
}

export interface ReviewTransitionResult {
  previousStep: number;
  nextStep: number;
  isCompleted: 0 | 1;
  memoryStrength: number;
  intervalHours: number;
  nextReviewDue: string | null;
  lastReviewedAt: string;
  elapsedHours: number;
  retention: number;
  outcome: ReviewOutcome;
}

export function formatUtcDateTime(d: Date): string {
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hours = String(d.getUTCHours()).padStart(2, '0');
  const mins = String(d.getUTCMinutes()).padStart(2, '0');
  const secs = String(d.getUTCSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${mins}:${secs}`;
}

export function parseUtcTimestamp(ts: string | null | undefined): Date | null {
  if (!ts || typeof ts !== 'string') return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;

  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
    normalized = trimmed.replace(' ', 'T') + 'Z';
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
    normalized = trimmed + 'Z';
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

export function addHoursToDate(baseDate: Date, hours: number): Date {
  return new Date(baseDate.getTime() + hours * 3_600_000);
}

export function formatIntervalLabel(hours: number): string {
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 1;
  if (safeHours < 24) {
    return `${safeHours}h`;
  }
  const days = Math.round(safeHours / 24);
  return `${days}d`;
}

export function getMemoryStrengthForStep(step: number): number {
  const idx = Math.max(0, Math.min(STEP_MEMORY_STRENGTHS.length - 1, Math.floor(step)));
  return STEP_MEMORY_STRENGTHS[idx];
}

export function getStabilityHours(step: number): number {
  const idx = Math.max(0, Math.min(EBBINGHAUS_INTERVALS_HOURS.length - 1, Math.floor(step)));
  return EBBINGHAUS_INTERVALS_HOURS[idx] / Math.LN2;
}

export function getElapsedHours(anchorTimestamp: string | null | undefined, nowDate: Date = new Date()): number {
  const anchor = parseUtcTimestamp(anchorTimestamp);
  if (!anchor) return 0;
  return Math.max(0, (nowDate.getTime() - anchor.getTime()) / 3_600_000);
}

export function calculateRetention(step: number, elapsedHours: number): number {
  if (step >= TOTAL_REVIEW_STEPS) return 1.0;
  const s = getStabilityHours(step);
  const t = Math.max(0, elapsedHours);
  const r = Math.exp(-t / s);
  if (!Number.isFinite(r)) return 0;
  return Math.max(0, Math.min(1, r));
}

export function calculateItemRetention(item: ReviewableItemLike, nowDate: Date = new Date()): number {
  const currentStep = Math.max(0, Number(item.review_step ?? 0) || 0);
  if (item.is_completed === 1 || currentStep >= TOTAL_REVIEW_STEPS) {
    return 1.0;
  }
  const anchor = item.last_reviewed_at || item.created_at;
  const elapsedHours = getElapsedHours(anchor, nowDate);
  return calculateRetention(currentStep, elapsedHours);
}

export function predictReviewOutcome(
  retention: number,
  currentStep: number
): 'completed' | 'advanced' | 'maintained' | 'regressed' {
  if (retention >= RETENTION_ADVANCE_THRESHOLD) {
    return currentStep + 1 >= TOTAL_REVIEW_STEPS ? 'completed' : 'advanced';
  }
  if (retention >= RETENTION_MAINTAIN_THRESHOLD) {
    return 'maintained';
  }
  return 'regressed';
}

export function createNewItemRecord(params: {
  id: string;
  user_id: string;
  topic: string;
  memo: string | null;
  now?: Date;
}) {
  const now = params.now ? new Date(params.now.getTime()) : new Date();
  const createdAtStr = formatUtcDateTime(now);
  const firstInterval = EBBINGHAUS_INTERVALS_HOURS[0];
  const nextReviewDue = formatUtcDateTime(addHoursToDate(now, firstInterval));

  return {
    id: params.id,
    user_id: params.user_id,
    topic: params.topic,
    memo: params.memo,
    target_mastery: 1.0,
    memory_strength: STEP_MEMORY_STRENGTHS[0],
    interval_days: firstInterval,
    review_step: 0,
    is_completed: 0,
    last_reviewed_at: null as string | null,
    next_review_due: nextReviewDue as string | null,
    last_notified_at: null as string | null,
    created_at: createdAtStr,
    updated_at: createdAtStr,
    deleted_at: null as string | null,
  };
}

export function computeReviewTransition(
  item: ReviewableItemLike,
  reviewedAt: Date = new Date()
): ReviewTransitionResult {
  const currentStep = Math.max(0, Math.floor(Number(item.review_step ?? 0) || 0));
  const reviewedAtStr = formatUtcDateTime(reviewedAt);

  if (item.is_completed === 1 || currentStep >= TOTAL_REVIEW_STEPS) {
    return {
      previousStep: currentStep,
      nextStep: Math.max(currentStep, TOTAL_REVIEW_STEPS),
      isCompleted: 1,
      memoryStrength: 1.0,
      intervalHours: EBBINGHAUS_INTERVALS_HOURS[TOTAL_REVIEW_STEPS - 1],
      nextReviewDue: null,
      lastReviewedAt: item.last_reviewed_at || reviewedAtStr,
      elapsedHours: 0,
      retention: 1.0,
      outcome: 'already_completed',
    };
  }

  const anchor = item.last_reviewed_at || item.created_at;
  const elapsedHours = getElapsedHours(anchor, reviewedAt);
  const retention = calculateRetention(currentStep, elapsedHours);

  let nextStep: number;
  if (retention >= RETENTION_ADVANCE_THRESHOLD) {
    nextStep = currentStep + 1;
  } else if (retention >= RETENTION_MAINTAIN_THRESHOLD) {
    nextStep = currentStep;
  } else {
    nextStep = Math.max(0, currentStep - 1);
  }

  const isCompleted: 0 | 1 = nextStep >= EBBINGHAUS_INTERVALS_HOURS.length ? 1 : 0;
  const outcome: ReviewOutcome = isCompleted === 1
    ? 'completed'
    : retention >= RETENTION_ADVANCE_THRESHOLD
      ? 'advanced'
      : retention >= RETENTION_MAINTAIN_THRESHOLD
        ? 'maintained'
        : 'regressed';

  const memoryStrength = isCompleted === 1 ? 1.0 : getMemoryStrengthForStep(nextStep);
  const intervalHours = isCompleted === 1
    ? EBBINGHAUS_INTERVALS_HOURS[TOTAL_REVIEW_STEPS - 1]
    : EBBINGHAUS_INTERVALS_HOURS[nextStep];
  const nextReviewDue = isCompleted === 1
    ? null
    : formatUtcDateTime(addHoursToDate(reviewedAt, intervalHours));

  return {
    previousStep: currentStep,
    nextStep,
    isCompleted,
    memoryStrength,
    intervalHours,
    nextReviewDue,
    lastReviewedAt: reviewedAtStr,
    elapsedHours,
    retention,
    outcome,
  };
}
