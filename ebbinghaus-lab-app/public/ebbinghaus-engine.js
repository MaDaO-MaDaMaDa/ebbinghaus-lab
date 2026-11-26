"use strict";
var EbbinghausEngine = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/ebbinghaus.ts
  var ebbinghaus_exports = {};
  __export(ebbinghaus_exports, {
    EBBINGHAUS_INTERVALS_HOURS: () => EBBINGHAUS_INTERVALS_HOURS,
    RETENTION_ADVANCE_THRESHOLD: () => RETENTION_ADVANCE_THRESHOLD,
    RETENTION_MAINTAIN_THRESHOLD: () => RETENTION_MAINTAIN_THRESHOLD,
    STEP_MEMORY_STRENGTHS: () => STEP_MEMORY_STRENGTHS,
    TOTAL_REVIEW_STEPS: () => TOTAL_REVIEW_STEPS,
    addHoursToDate: () => addHoursToDate,
    calculateItemRetention: () => calculateItemRetention,
    calculateRetention: () => calculateRetention,
    computeReviewTransition: () => computeReviewTransition,
    createNewItemRecord: () => createNewItemRecord,
    formatIntervalLabel: () => formatIntervalLabel,
    formatUtcDateTime: () => formatUtcDateTime,
    getElapsedHours: () => getElapsedHours,
    getMemoryStrengthForStep: () => getMemoryStrengthForStep,
    getStabilityHours: () => getStabilityHours,
    parseUtcTimestamp: () => parseUtcTimestamp,
    predictReviewOutcome: () => predictReviewOutcome
  });
  var EBBINGHAUS_INTERVALS_HOURS = [1, 9, 24, 48, 144, 744];
  var TOTAL_REVIEW_STEPS = EBBINGHAUS_INTERVALS_HOURS.length;
  var STEP_MEMORY_STRENGTHS = [0.1, 0.25, 0.42, 0.6, 0.78, 0.9, 1];
  var RETENTION_ADVANCE_THRESHOLD = 0.25;
  var RETENTION_MAINTAIN_THRESHOLD = 0.1;
  function formatUtcDateTime(d) {
    const year = d.getUTCFullYear();
    const month = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    const hours = String(d.getUTCHours()).padStart(2, "0");
    const mins = String(d.getUTCMinutes()).padStart(2, "0");
    const secs = String(d.getUTCSeconds()).padStart(2, "0");
    return `${year}-${month}-${day} ${hours}:${mins}:${secs}`;
  }
  function parseUtcTimestamp(ts) {
    if (!ts || typeof ts !== "string") return null;
    const trimmed = ts.trim();
    if (!trimmed) return null;
    let normalized = trimmed;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
      normalized = trimmed.replace(" ", "T") + "Z";
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
      normalized = trimmed + "Z";
    }
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed;
  }
  function addHoursToDate(baseDate, hours) {
    return new Date(baseDate.getTime() + hours * 36e5);
  }
  function formatIntervalLabel(hours) {
    const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 1;
    if (safeHours < 24) {
      return `${safeHours}h`;
    }
    const days = Math.round(safeHours / 24);
    return `${days}d`;
  }
  function getMemoryStrengthForStep(step) {
    const idx = Math.max(0, Math.min(STEP_MEMORY_STRENGTHS.length - 1, Math.floor(step)));
    return STEP_MEMORY_STRENGTHS[idx];
  }
  function getStabilityHours(step) {
    const idx = Math.max(0, Math.min(EBBINGHAUS_INTERVALS_HOURS.length - 1, Math.floor(step)));
    return EBBINGHAUS_INTERVALS_HOURS[idx] / Math.LN2;
  }
  function getElapsedHours(anchorTimestamp, nowDate = /* @__PURE__ */ new Date()) {
    const anchor = parseUtcTimestamp(anchorTimestamp);
    if (!anchor) return 0;
    return Math.max(0, (nowDate.getTime() - anchor.getTime()) / 36e5);
  }
  function calculateRetention(step, elapsedHours) {
    if (step >= TOTAL_REVIEW_STEPS) return 1;
    const s = getStabilityHours(step);
    const t = Math.max(0, elapsedHours);
    const r = Math.exp(-t / s);
    if (!Number.isFinite(r)) return 0;
    return Math.max(0, Math.min(1, r));
  }
  function calculateItemRetention(item, nowDate = /* @__PURE__ */ new Date()) {
    const currentStep = Math.max(0, Number(item.review_step ?? 0) || 0);
    if (item.is_completed === 1 || currentStep >= TOTAL_REVIEW_STEPS) {
      return 1;
    }
    const anchor = item.last_reviewed_at || item.created_at;
    const elapsedHours = getElapsedHours(anchor, nowDate);
    return calculateRetention(currentStep, elapsedHours);
  }
  function predictReviewOutcome(retention, currentStep) {
    if (retention >= RETENTION_ADVANCE_THRESHOLD) {
      return currentStep + 1 >= TOTAL_REVIEW_STEPS ? "completed" : "advanced";
    }
    if (retention >= RETENTION_MAINTAIN_THRESHOLD) {
      return "maintained";
    }
    return "regressed";
  }
  function createNewItemRecord(params) {
    const now = params.now ? new Date(params.now.getTime()) : /* @__PURE__ */ new Date();
    const createdAtStr = formatUtcDateTime(now);
    const firstInterval = EBBINGHAUS_INTERVALS_HOURS[0];
    const nextReviewDue = formatUtcDateTime(addHoursToDate(now, firstInterval));
    return {
      id: params.id,
      user_id: params.user_id,
      topic: params.topic,
      memo: params.memo,
      target_mastery: 1,
      memory_strength: STEP_MEMORY_STRENGTHS[0],
      interval_days: firstInterval,
      review_step: 0,
      is_completed: 0,
      last_reviewed_at: null,
      next_review_due: nextReviewDue,
      last_notified_at: null,
      created_at: createdAtStr,
      updated_at: createdAtStr,
      deleted_at: null
    };
  }
  function computeReviewTransition(item, reviewedAt = /* @__PURE__ */ new Date()) {
    const currentStep = Math.max(0, Math.floor(Number(item.review_step ?? 0) || 0));
    const reviewedAtStr = formatUtcDateTime(reviewedAt);
    if (item.is_completed === 1 || currentStep >= TOTAL_REVIEW_STEPS) {
      return {
        previousStep: currentStep,
        nextStep: Math.max(currentStep, TOTAL_REVIEW_STEPS),
        isCompleted: 1,
        memoryStrength: 1,
        intervalHours: EBBINGHAUS_INTERVALS_HOURS[TOTAL_REVIEW_STEPS - 1],
        nextReviewDue: null,
        lastReviewedAt: item.last_reviewed_at || reviewedAtStr,
        elapsedHours: 0,
        retention: 1,
        outcome: "already_completed"
      };
    }
    const anchor = item.last_reviewed_at || item.created_at;
    const elapsedHours = getElapsedHours(anchor, reviewedAt);
    const retention = calculateRetention(currentStep, elapsedHours);
    let nextStep;
    if (retention >= RETENTION_ADVANCE_THRESHOLD) {
      nextStep = currentStep + 1;
    } else if (retention >= RETENTION_MAINTAIN_THRESHOLD) {
      nextStep = currentStep;
    } else {
      nextStep = Math.max(0, currentStep - 1);
    }
    const isCompleted = nextStep >= EBBINGHAUS_INTERVALS_HOURS.length ? 1 : 0;
    const outcome = isCompleted === 1 ? "completed" : retention >= RETENTION_ADVANCE_THRESHOLD ? "advanced" : retention >= RETENTION_MAINTAIN_THRESHOLD ? "maintained" : "regressed";
    const memoryStrength = isCompleted === 1 ? 1 : getMemoryStrengthForStep(nextStep);
    const intervalHours = isCompleted === 1 ? EBBINGHAUS_INTERVALS_HOURS[TOTAL_REVIEW_STEPS - 1] : EBBINGHAUS_INTERVALS_HOURS[nextStep];
    const nextReviewDue = isCompleted === 1 ? null : formatUtcDateTime(addHoursToDate(reviewedAt, intervalHours));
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
      outcome
    };
  }
  return __toCommonJS(ebbinghaus_exports);
})();
