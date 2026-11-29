// scheduler.js: port of the Anki 26.09.4 v3 SM-2 answering logic (FSRS off).
//
// Source: rslib/src/scheduler/{states,answering,timing.rs,timespan.rs} of Anki 26.09.4,
// plus rand 0.9.4 / rand_core 0.9.3 / rand_chacha 0.9.0 for the seeded fuzz.
// ES module, no dependencies. Works in Safari and in node.
//
// Exports: answerCard, nextIntervalLabels, today, plus a few helpers used by the tests.

const f = Math.fround; // emulate Rust f32 arithmetic: round after every operation
const DAY_SECS = 86400;
const U32_MAX = 4294967295;

// ---------------------------------------------------------------------------
// Rust numeric helpers

/** Rust f32/f64::round(): half away from zero. */
function rround(x) {
  const t = Math.trunc(x);
  return Math.abs(x - t) >= 0.5 ? t + Math.sign(x) : t;
}

/** Rust `x as u32` for floats: truncates, saturates, NaN becomes 0. */
function asU32(x) {
  if (!(x > 0)) return 0;
  if (x >= U32_MAX) return U32_MAX;
  return Math.trunc(x);
}

/** Rust f32::clamp. */
function clampF(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function clampInt(x, lo, hi) {
  return Math.min(Math.max(x, lo), hi);
}

// ---------------------------------------------------------------------------
// StdRng (rand 0.9 = ChaCha12) seeded with seed_from_u64 (PCG32 fill)

function rotl32(v, n) {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

/** One ChaCha block (`doubleRounds` double rounds), returns 16 u32 words. */
function chachaBlock(key, counterLo, counterHi, doubleRounds) {
  const s = [
    0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
    key[0], key[1], key[2], key[3], key[4], key[5], key[6], key[7],
    counterLo >>> 0, counterHi >>> 0, 0, 0,
  ];
  const x = s.slice();
  const qr = (a, b, c, d) => {
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl32(x[d] ^ x[a], 16);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl32(x[b] ^ x[c], 12);
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl32(x[d] ^ x[a], 8);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl32(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < doubleRounds; i++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  for (let i = 0; i < 16; i++) x[i] = (x[i] + s[i]) >>> 0;
  return x;
}

/** rand_core::SeedableRng::seed_from_u64: PCG32 output words become the 32-byte key. */
function keyFromU64(seed) {
  const MUL = 6364136223846793005n;
  const INC = 11634580027462260723n;
  const M64 = (1n << 64n) - 1n;
  let state = BigInt.asUintN(64, BigInt(seed));
  const key = [];
  for (let i = 0; i < 8; i++) {
    state = (state * MUL + INC) & M64;
    const xorshifted = Number((((state >> 18n) ^ state) >> 27n) & 0xffffffffn) >>> 0;
    const rot = Number(state >> 59n);
    key.push(rot === 0 ? xorshifted : ((xorshifted >>> rot) | (xorshifted << (32 - rot))) >>> 0);
  }
  return key;
}

export class ChaChaRng {
  /** seed: u64 as BigInt or Number; doubleRounds 6 = ChaCha12 (StdRng), 10 = ChaCha20. */
  constructor(seed, doubleRounds = 6, key = null) {
    this.key = key || keyFromU64(seed);
    this.doubleRounds = doubleRounds;
    this.counter = 0n;
    this.buf = [];
    this.idx = 0;
  }
  static fromKey(key, doubleRounds) {
    return new ChaChaRng(0, doubleRounds, key);
  }
  nextU32() {
    if (this.idx >= this.buf.length) {
      const lo = Number(this.counter & 0xffffffffn);
      const hi = Number((this.counter >> 32n) & 0xffffffffn);
      this.buf = chachaBlock(this.key, lo, hi, this.doubleRounds);
      this.counter += 1n;
      this.idx = 0;
    }
    return this.buf[this.idx++];
  }
}

/** rng.random::<f32>-based range sample (UniformFloat::sample_single for 0.0..1.0). */
function unitF32(rng) {
  return (rng.nextU32() >>> 9) / 8388608; // exact in f32
}

/** rng.random_range(low..highExclusive) for u32 (Canon's method, biased variant). */
function randomRangeU32(rng, low, highExclusive) {
  const range = BigInt(highExclusive - 1 - low + 1);
  const p = BigInt(rng.nextU32()) * range;
  let result = Number(p >> 32n);
  const lo = p & 0xffffffffn;
  const neg = (0x100000000n - range) & 0xffffffffn;
  if (lo > neg) {
    const p2 = BigInt(rng.nextU32()) * range;
    const newHi = p2 >> 32n;
    if (lo + newHi > 0xffffffffn) result += 1;
  }
  return low + result;
}

/** Anki fuzz seed: card id + reps (wrapping u64). */
export function fuzzSeed(cardId, reps) {
  return BigInt.asUintN(64, BigInt(cardId) + BigInt(reps));
}

/** get_fuzz_factor(): StdRng::seed_from_u64(seed).random_range(0.0..1.0) as f32. */
export function fuzzFactor(seed) {
  return unitF32(new ChaChaRng(seed));
}

/** learning_ivl_with_fuzz(): up to 25% more seconds, at most 5 minutes. */
export function learningIvlWithFuzz(seed, secs) {
  if (seed === null || seed === undefined) return secs;
  const upperExclusive = secs + Math.floor(Math.min(f(f(secs) * 0.25), 300));
  if (secs >= upperExclusive) return secs;
  return randomRangeU32(new ChaChaRng(seed), secs, upperExclusive);
}

// ---------------------------------------------------------------------------
// Day computation (sched_timing_today)

function localOffsetFor(nowMs, ctx) {
  if (ctx && typeof ctx.localOffsetMinutes === 'number') return ctx.localOffsetMinutes;
  return new Date(nowMs).getTimezoneOffset();
}

/** Returns {daysElapsed, nextDayAt} like SchedTimingToday. */
export function timing(nowMs, ctx) {
  const now = Math.floor(nowMs / 1000);
  const crt = ctx.crt;
  const rolloverHour = ctx.rollover === undefined || ctx.rollover === null ? 4 : ctx.rollover;
  const curOff = localOffsetFor(nowMs, ctx); // minutes west of UTC
  const creationOff = ctx.creationOffsetMinutes;
  if (creationOff === undefined || creationOff === null) {
    // v2 scheduler with legacy cutoff handling
    const rollAt = (stamp) => {
      const local = stamp - curOff * 60;
      const day = Math.floor(local / DAY_SECS);
      return day * DAY_SECS + (rolloverHour % 24) * 3600 + curOff * 60;
    };
    const crtAtRollover = rollAt(crt);
    const daysElapsed = Math.trunc((now - crtAtRollover) / DAY_SECS);
    let nextDayAt = rollAt(now);
    if (nextDayAt < now) nextDayAt += DAY_SECS;
    return { daysElapsed: daysElapsed < 0 ? 0 : daysElapsed, nextDayAt };
  }
  const createdLocalDay = Math.floor((crt - creationOff * 60) / DAY_SECS);
  const nowLocalDay = Math.floor((now - curOff * 60) / DAY_SECS);
  const rolloverToday = nowLocalDay * DAY_SECS + (rolloverHour % 24) * 3600 + curOff * 60;
  const passed = rolloverToday <= now;
  const nextDayAt = passed ? rolloverToday + DAY_SECS : rolloverToday;
  let days = nowLocalDay - createdLocalDay;
  if (!passed) days -= 1;
  return { daysElapsed: Math.max(0, days), nextDayAt };
}

/** Anki "today": days elapsed since collection creation, honouring the rollover hour. */
export function today(nowMs, ctx) {
  return timing(nowMs, ctx).daysElapsed;
}

// ---------------------------------------------------------------------------
// Config

function buildConf(ctx) {
  const c = ctx.conf || {};
  const n = c.new || {};
  const r = c.rev || {};
  const l = c.lapse || {};
  const ints = n.ints || [1, 4, 0];
  const num = (v, d) => (v === undefined || v === null ? d : v);
  return {
    learnSteps: (n.delays || [1, 10]).map((v) => f(v)),
    relearnSteps: (l.delays || [10]).map((v) => f(v)),
    graduatingGood: ints[0] >>> 0,
    graduatingEasy: ints[1] >>> 0,
    initialEase: f(f(num(n.initialFactor, 2500)) / 1000),
    easyMultiplier: f(num(r.ease4, 1.3)),
    hardMultiplier: f(num(r.hardFactor, 1.2)),
    intervalMultiplier: f(num(r.ivlFct, 1)),
    maximumReviewInterval: num(r.maxIvl, 36500) >>> 0,
    lapseMultiplier: f(num(l.mult, 0)),
    minimumLapseInterval: num(l.minInt, 1) >>> 0,
    leechThreshold: num(l.leechFails, 8) >>> 0,
    leechAction: num(l.leechAction, 1), // 0 = suspend, 1 = tag only
    capAnswerSecs: Math.max(0, num(c.maxTaken, 60)),
  };
}

// ---------------------------------------------------------------------------
// Learning steps (states/steps.rs)

function toSecs(v) {
  return asU32(f(v * 60));
}

function maybeRoundInDays(secs) {
  if (secs > DAY_SECS) {
    return asU32(rround(f(f(secs) / DAY_SECS))) * DAY_SECS;
  }
  return secs;
}

class Steps {
  constructor(steps) {
    this.steps = steps;
  }
  getIndex(remaining) {
    const total = this.steps.length;
    return Math.min(Math.max(0, total - (remaining % 1000)), Math.max(0, total - 1));
  }
  secsAt(i) {
    return i < this.steps.length ? toSecs(this.steps[i]) : null;
  }
  againDelaySecsLearn() {
    return this.secsAt(0);
  }
  hardDelaySecs(remaining) {
    const idx = this.getIndex(remaining);
    let current = this.secsAt(idx);
    if (current === null) current = this.steps.length ? toSecs(this.steps[0]) : null;
    if (current === null) return null;
    if (idx === 0) {
      const next = this.secsAt(1);
      if (next !== null) return maybeRoundInDays(Math.floor((current + next) / 2));
      const secs = Math.min(Math.floor((current * 3) / 2), current + DAY_SECS);
      return maybeRoundInDays(secs);
    }
    return current;
  }
  goodDelaySecs(remaining) {
    return this.secsAt(this.getIndex(remaining) + 1);
  }
  currentDelaySecs(remaining) {
    const s = this.secsAt(this.getIndex(remaining));
    return s === null ? 0 : s;
  }
  remainingForGood(remaining) {
    return Math.max(0, this.steps.length - (this.getIndex(remaining) + 1));
  }
  remainingForFailed() {
    return this.steps.length;
  }
}

// ---------------------------------------------------------------------------
// Fuzz (states/fuzz.rs)

const FUZZ_RANGES = [
  { start: f(2.5), end: f(7.0), factor: f(0.15) },
  { start: f(7.0), end: f(20.0), factor: f(0.1) },
  { start: f(20.0), end: Infinity, factor: f(0.05) },
];

function fuzzDelta(interval) {
  if (interval < 2.5) return 0;
  let delta = f(1);
  for (const r of FUZZ_RANGES) {
    const span = f(Math.min(interval, r.end) - r.start);
    delta = f(delta + f(r.factor * Math.max(span, 0)));
  }
  return delta;
}

function fuzzBounds(interval) {
  const delta = fuzzDelta(interval);
  return [asU32(rround(f(interval - delta))), asU32(rround(f(interval + delta)))];
}

export function constrainedFuzzBounds(interval, minimum, maximum) {
  minimum = Math.min(minimum, maximum);
  interval = clampF(interval, f(minimum), f(maximum));
  let [lower, upper] = fuzzBounds(interval);
  lower = clampInt(lower, minimum, maximum);
  upper = clampInt(upper, minimum, maximum);
  if (upper === lower && upper > 2 && upper < maximum) upper = lower + 1;
  return [lower, upper];
}

function plainReviewFuzz(fuzz, interval, minimum, maximum) {
  if (fuzz === null) {
    return clampInt(asU32(rround(interval)), minimum, maximum);
  }
  const [lower, upper] = constrainedFuzzBounds(interval, minimum, maximum);
  return asU32(Math.floor(f(f(lower) + f(fuzz * f(1 + upper - lower)))));
}

// ---------------------------------------------------------------------------
// Load balancer (states/load_balancer.rs)

const MAX_LOAD_BALANCE_INTERVAL = 90;
const SIBLING_MODIFIER_STEPS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5];
const SIBLING_MODIFIER_RANGE = [1.0, 0.8, 0.6, 0.4, 0.2, 0.000001, 0.2, 0.4, 0.6, 0.8, 1.0].map(f);

function easyDayModifierKind(p) {
  return p === 1 ? 'normal' : p === 0 ? 'minimum' : 'reduced';
}
const EASY_LOAD = { minimum: f(0.0001), reduced: f(0.5), normal: f(1.0) };

function weekdayForInterval(interval, nextDayAt, offMinutes) {
  const t = nextDayAt + (interval - 1) * DAY_SECS - offMinutes * 60;
  const days = Math.floor(t / DAY_SECS);
  return (((days + 3) % 7) + 7) % 7; // 0 = Monday (1970-01-01 was a Thursday)
}

function powi3(x) {
  return f(x * f(x * x));
}

function loadBalancedInterval(lb, interval, minimum, maximum, seed) {
  if (seed === null) return null;
  if (asU32(interval) > MAX_LOAD_BALANCE_INTERVAL || minimum > MAX_LOAD_BALANCE_INTERVAL) return null;
  const counts = lb.dueCounts || [];
  let any = false;
  for (const c of counts) if (c) { any = true; break; }
  if (!any) return null; // preset absent from the balancer: plain fuzz
  const [before, after] = constrainedFuzzBounds(interval, minimum, maximum);
  const n = after - before + 1;
  const reviewCounts = [];
  const weekdays = [];
  for (let i = 0; i < n; i++) {
    reviewCounts.push(counts[before + i] || 0);
    weekdays.push(lb.nextDayAt !== undefined ? weekdayForInterval(before + i, lb.nextDayAt, lb.offMinutes || 0) : 0);
  }
  // easy days
  const easy = (lb.easyDaysPercentages && lb.easyDaysPercentages.length === 7
    ? lb.easyDaysPercentages : [1, 1, 1, 1, 1, 1, 1]).map((p) => easyDayModifierKind(f(p)));
  const totalReviews = reviewCounts.reduce((a, b) => a + b, 0);
  let totalPercents = f(0);
  for (const w of weekdays) totalPercents = f(totalPercents + EASY_LOAD[easy[w]]);
  const easyMods = weekdays.map((w, i) => {
    let kind = easy[w];
    if (kind === 'reduced') {
      const otherTotal = f(totalReviews - reviewCounts[i]);
      const otherPct = f(totalPercents - 0.5);
      const normalized = f(f(reviewCounts[i]) / 0.5);
      const threshold = f(otherTotal / otherPct);
      kind = normalized > threshold ? 'minimum' : 'normal';
    }
    return EASY_LOAD[kind];
  });
  // siblings
  const sib = new Array(n).fill(f(1));
  if (lb.siblingDays && lb.siblingDays.length) {
    for (const sday of new Set(lb.siblingDays)) {
      for (let k = 0; k < SIBLING_MODIFIER_STEPS.length; k++) {
        const target = sday + SIBLING_MODIFIER_STEPS[k] - before;
        if (target >= 0 && target < n) sib[target] = f(sib[target] * SIBLING_MODIFIER_RANGE[k]);
      }
    }
  }
  const exp = f(2.15);
  const weights = reviewCounts.map((count, i) => {
    if (count === 0) return f(1);
    const target = before + i;
    const cw = f(Math.pow(f(1 / f(count)), exp));
    const iw = powi3(f(1 / f(target)));
    return f(f(f(cw * iw) * sib[i]) * easyMods[i]);
  });
  // WeightedIndex::new + sample
  let total = weights[0];
  const cumulative = [];
  for (let i = 1; i < weights.length; i++) {
    cumulative.push(total);
    total = f(total + weights[i]);
  }
  if (!(total > 0)) return null;
  // UniformFloat::new(0, total) -> new_bounded
  const maxRand = f(1 - 1.1920928955078125e-7);
  let scale = total;
  const f32buf = new Float32Array(1);
  const u32buf = new Uint32Array(f32buf.buffer);
  while (f(f(scale * maxRand) + 0) > total) {
    f32buf[0] = scale;
    u32buf[0] -= 1;
    scale = f32buf[0];
  }
  const rng = new ChaChaRng(seed);
  const chosen = f(f(unitF32(rng) * scale) + 0);
  let idx = 0;
  while (idx < cumulative.length && cumulative[idx] <= chosen) idx++;
  return before + idx;
}

// ---------------------------------------------------------------------------
// State context and state transitions (states/*.rs)

function minMax(sctx, minimum) {
  const maximum = Math.max(sctx.conf.maximumReviewInterval, 1);
  return [clampInt(minimum, 1, maximum), maximum];
}

function withReviewFuzz(sctx, interval, minimum, maximum) {
  if (sctx.lb) {
    const v = loadBalancedInterval(sctx.lb, interval, minimum, maximum, sctx.seed);
    if (v !== null) return v;
  }
  return plainReviewFuzz(sctx.fuzz, interval, minimum, maximum);
}

function leechThresholdMet(lapses, threshold) {
  if (threshold > 0) {
    const half = Math.max(Math.ceil(f(f(threshold) / 2)), 1);
    return lapses >= threshold && (lapses - threshold) % half === 0;
  }
  return false;
}

function reviewState(o) {
  return Object.assign({ kind: 'review', scheduledDays: 0, elapsedDays: 0, ease: f(2.5), lapses: 0, leeched: false, memory: null }, o);
}

function learnNext(sctx, st) {
  const steps = sctx.learnSteps;
  const c = sctx.conf;
  const graduate = () => {
    const [mn, mx] = minMax(sctx, 1);
    return reviewState({
      scheduledDays: withReviewFuzz(sctx, Math.max(rround(f(c.graduatingGood)), 1), mn, mx),
      ease: c.initialEase,
    });
  };
  const again = (() => {
    const d = steps.againDelaySecsLearn();
    if (d !== null) return { kind: 'learn', remaining: steps.remainingForFailed(), scheduledSecs: d };
    return graduate();
  })();
  const hard = (() => {
    const d = steps.hardDelaySecs(st.remaining);
    if (d !== null) return { kind: 'learn', remaining: st.remaining, scheduledSecs: d };
    return graduate();
  })();
  const good = (() => {
    const d = steps.goodDelaySecs(st.remaining);
    if (d !== null) return { kind: 'learn', remaining: steps.remainingForGood(st.remaining), scheduledSecs: d };
    return graduate();
  })();
  const easy = (() => {
    const [mn, mx] = minMax(sctx, 1);
    return reviewState({ scheduledDays: withReviewFuzz(sctx, f(c.graduatingEasy), mn, mx), ease: c.initialEase });
  })();
  return { again, hard, good, easy };
}

function failingReviewInterval(sctx, rv) {
  const c = sctx.conf;
  const [mn, mx] = minMax(sctx, c.minimumLapseInterval);
  return withReviewFuzz(sctx, f(Math.max(f(rv.scheduledDays), 1) * c.lapseMultiplier), mn, mx);
}

function constrainPassing(sctx, interval, minimum, fuzz) {
  interval = f(interval * sctx.conf.intervalMultiplier);
  const [mn, mx] = minMax(sctx, minimum);
  if (fuzz) return withReviewFuzz(sctx, interval, mn, mx);
  return clampInt(asU32(rround(interval)), mn, mx);
}

function reviewNext(sctx, rv) {
  const c = sctx.conf;
  const daysLate = rv.elapsedDays - rv.scheduledDays;
  let hardI, goodI, easyI;
  if (daysLate < 0) {
    // passing_early_review_intervals (only reachable from filtered decks)
    const scheduled = Math.max(f(rv.scheduledDays), 1);
    const elapsed = f(rv.elapsedDays);
    const factor = c.hardMultiplier;
    const halfUsual = f(factor / 2);
    hardI = constrainPassing(sctx, Math.max(f(elapsed * factor), f(scheduled * halfUsual)), 0, false);
    goodI = constrainPassing(sctx, Math.max(f(elapsed * rv.ease), scheduled), 0, false);
    const reducedBonus = f(c.easyMultiplier - f(f(c.easyMultiplier - 1) / 2));
    easyI = constrainPassing(sctx, f(Math.max(f(elapsed * rv.ease), scheduled) * reducedBonus), 0, false);
  } else {
    const cur = Math.max(f(rv.scheduledDays), 1);
    const late = f(Math.max(daysLate, 0));
    const hf = c.hardMultiplier;
    const hardMin = hf <= 1 ? 0 : rv.scheduledDays + 1;
    hardI = constrainPassing(sctx, f(cur * hf), hardMin, true);
    const goodMin = hf <= 1 ? rv.scheduledDays + 1 : hardI + 1;
    goodI = constrainPassing(sctx, f(f(cur + f(late / 2)) * rv.ease), goodMin, true);
    easyI = constrainPassing(sctx, f(f(f(cur + late) * rv.ease) * c.easyMultiplier), goodI + 1, true);
  }
  // again
  const lapses = rv.lapses + 1;
  const leeched = leechThresholdMet(lapses, c.leechThreshold);
  const failDays = failingReviewInterval(sctx, rv);
  const againReview = reviewState({
    scheduledDays: Math.max(failDays, 1),
    elapsedDays: 0,
    ease: Math.max(f(rv.ease + f(-0.2)), f(1.3)),
    lapses,
    leeched,
  });
  const relearnDelay = sctx.relearnSteps.againDelaySecsLearn();
  const again = relearnDelay !== null
    ? { kind: 'relearn', learning: { remaining: sctx.relearnSteps.remainingForFailed(), scheduledSecs: relearnDelay }, review: againReview }
    : againReview;
  return {
    again,
    hard: reviewState({ ...rv, scheduledDays: hardI, elapsedDays: 0, ease: Math.max(f(rv.ease + f(-0.15)), f(1.3)), memory: null }),
    good: reviewState({ ...rv, scheduledDays: goodI, elapsedDays: 0, memory: null }),
    easy: reviewState({ ...rv, scheduledDays: easyI, elapsedDays: 0, ease: f(rv.ease + f(0.15)), memory: null }),
  };
}

function relearnNext(sctx, st) {
  const steps = sctx.relearnSteps;
  const again = (() => {
    const failDays = failingReviewInterval(sctx, st.review);
    const d = steps.againDelaySecsLearn();
    if (d !== null) {
      return {
        kind: 'relearn',
        learning: { remaining: steps.remainingForFailed(), scheduledSecs: d },
        review: reviewState({ ...st.review, scheduledDays: Math.max(failDays, 1), elapsedDays: 0, memory: null }),
      };
    }
    return reviewState({ ...st.review });
  })();
  const hard = (() => {
    const d = steps.hardDelaySecs(st.learning.remaining);
    if (d !== null) {
      return { kind: 'relearn', learning: { ...st.learning, scheduledSecs: d, memory: null }, review: reviewState({ ...st.review, elapsedDays: 0, memory: null }) };
    }
    return reviewState({ ...st.review });
  })();
  const good = (() => {
    const d = steps.goodDelaySecs(st.learning.remaining);
    if (d !== null) {
      return {
        kind: 'relearn',
        learning: { remaining: steps.remainingForGood(st.learning.remaining), scheduledSecs: d },
        review: reviewState({ ...st.review, elapsedDays: 0, memory: null }),
      };
    }
    return reviewState({ ...st.review });
  })();
  const easy = reviewState({ ...st.review, scheduledDays: st.review.scheduledDays + 1, elapsedDays: 0, memory: null });
  return { again, hard, good, easy };
}

function nextStates(sctx, current) {
  switch (current.kind) {
    case 'new':
      return learnNext(sctx, { remaining: sctx.learnSteps.remainingForFailed(), scheduledSecs: 0 });
    case 'learn':
      return learnNext(sctx, current);
    case 'review':
      return reviewNext(sctx, current);
    case 'relearn':
      return relearnNext(sctx, current);
    default:
      throw new Error('unknown state');
  }
}

// IntervalKind: {secs} or {days}
function intervalKind(state) {
  switch (state.kind) {
    case 'new': return { secs: 0 };
    case 'learn': return { secs: state.scheduledSecs };
    case 'review': return { days: state.scheduledDays };
    case 'relearn': return { secs: state.learning.scheduledSecs };
    default: throw new Error('unknown state');
  }
}

function maybeAsDays(kind, secsUntilRollover) {
  if (kind.secs !== undefined && kind.secs >= secsUntilRollover) {
    return { days: Math.floor((kind.secs - secsUntilRollover) / DAY_SECS) + 1 };
  }
  return kind;
}

function asSeconds(kind) {
  return kind.secs !== undefined ? kind.secs : Math.min(kind.days * DAY_SECS, U32_MAX);
}

function asRevlogInterval(kind) {
  return kind.days !== undefined ? kind.days : (kind.secs === 0 ? 0 : -Math.min(kind.secs, 2147483647));
}

function revlogKind(state) {
  switch (state.kind) {
    case 'new':
    case 'learn':
      return 0; // Learning
    case 'review':
      return state.elapsedDays - state.scheduledDays < 0 ? 3 : 1; // Filtered (early) : Review
    case 'relearn':
      return 2;
    default:
      throw new Error('unknown state');
  }
}

function isLeeched(state) {
  if (state.kind === 'review') return !!state.leeched;
  if (state.kind === 'relearn') return !!state.review.leeched;
  return false;
}

// ---------------------------------------------------------------------------
// Card -> current state (answering/current.rs)

function parseData(data) {
  if (!data) return {};
  if (typeof data === 'string') {
    try {
      const v = JSON.parse(data);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (e) {
      return {};
    }
  }
  return { ...data };
}

/** Shortest decimal that reads back as the same f32 (serde_json / ryu output for f32). */
function f32Shortest(x) {
  for (let p = 1; p <= 9; p++) {
    const v = Number(x.toPrecision(p));
    if (f(v) === x) return v;
  }
  return x;
}

function f32Field(v) {
  return typeof v === 'number' && isFinite(v) ? f(v) : null;
}

/**
 * The cards.data column as Anki rewrites it after answering (storage/card/data.rs, FSRS off):
 * only known keys survive; FSRS memory state and desired retention are cleared;
 * decay is rounded to 3 places; lrt is the answer time.
 */
function rewriteData(raw, newPos, memory, lrt) {
  const out = {};
  if (raw.cd !== undefined && raw.cd !== null && typeof raw.cd !== 'string') {
    raw = {}; // invalid custom data makes the whole column fall back to defaults
  }
  const pos = newPos !== null ? newPos : raw.pos;
  if (typeof pos === 'number' && Number.isInteger(pos) && pos >= 0 && pos <= U32_MAX) out.pos = pos;
  const decay = f32Field(raw.decay);
  if (memory) {
    out.s = f32Shortest(f(rround(f(memory.s * 10000)) / 10000));
    out.d = f32Shortest(f(rround(f(memory.d * 1000)) / 1000));
  }
  if (decay !== null) out.decay = f32Shortest(f(rround(f(decay * 1000)) / 1000));
  out.lrt = lrt;
  if (typeof raw.cd === 'string' && raw.cd !== '' && raw.cd !== '{}') out.cd = raw.cd;
  return out;
}

/** FSRS memory state kept in cards.data (s = stability, d = difficulty), or null. */
function memoryFromData(raw) {
  const st = f32Field(raw.s);
  const df = f32Field(raw.d);
  return st !== null && df !== null ? { s: st, d: df } : null;
}

function difficultyShifted(m) {
  return f(f(f(m.d - 1) / 9) + f(0.1));
}

function currentState(card, sctx, daysElapsed) {
  const memory = memoryFromData(parseData(card.data));
  if (card.odid && card.odid !== 0) {
    throw new Error('cards in filtered decks are not supported');
  }
  const ease = f(f(card.factor) / 1000);
  const remaining = (card.left >>> 0) % 1000;
  switch (card.type) {
    case 0:
      return { kind: 'new', position: Math.max(card.due, 0) };
    case 1:
      return { kind: 'learn', remaining, scheduledSecs: sctx.learnSteps.currentDelaySecs(remaining) };
    case 2: {
      const due = Math.min(card.due, daysElapsed);
      return reviewState({
        scheduledDays: card.ivl,
        elapsedDays: Math.max(0, card.ivl - (due - daysElapsed)),
        ease,
        lapses: card.lapses,
        memory,
      });
    }
    case 3:
      return {
        kind: 'relearn',
        learning: { remaining, scheduledSecs: sctx.relearnSteps.currentDelaySecs(remaining) },
        review: reviewState({ scheduledDays: card.ivl, elapsedDays: card.ivl, ease, lapses: card.lapses, memory }),
      };
    default:
      throw new Error('unknown card type ' + card.type);
  }
}

function buildContext(card, nowMs, ctx) {
  const conf = buildConf(ctx);
  const t = timing(nowMs, ctx);
  const nowSecs = Math.floor(nowMs / 1000);
  const seed = ctx.noFuzz ? null : fuzzSeed(card.id, card.reps);
  let lb = null;
  if (ctx.loadBalancer && ctx.loadBalancer.dueCounts) {
    lb = {
      dueCounts: ctx.loadBalancer.dueCounts,
      siblingDays: ctx.loadBalancer.siblingDays || null,
      easyDaysPercentages: ctx.loadBalancer.easyDaysPercentages || null,
      nextDayAt: t.nextDayAt,
      offMinutes: localOffsetFor(nowMs, ctx),
    };
  }
  const sctx = {
    conf,
    learnSteps: new Steps(conf.learnSteps),
    relearnSteps: new Steps(conf.relearnSteps),
    seed,
    fuzz: seed === null ? null : fuzzFactor(seed),
    lb,
  };
  return { sctx, timing: t, nowSecs, secsUntilRollover: Math.max(0, t.nextDayAt - nowSecs) };
}

const RATING_KEYS = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' };

/**
 * Answer a card like Anki's answer_card().
 * Returns {card: newCard, revlog, leech} where newCard has the cards-row fields Anki writes.
 */
export function answerCard(card, rating, nowMs, ctx) {
  const key = RATING_KEYS[rating];
  if (!key) throw new Error('invalid rating');
  const { sctx, timing: t, nowSecs, secsUntilRollover } = buildContext(card, nowMs, ctx);
  const current = currentState(card, sctx, t.daysElapsed);
  const next = nextStates(sctx, current)[key];

  const out = {
    id: card.id,
    type: card.type,
    queue: card.queue,
    due: card.due,
    ivl: card.ivl,
    factor: card.factor,
    reps: card.reps + 1,
    lapses: card.lapses,
    left: card.left,
    odue: card.odue || 0,
    odid: card.odid || 0,
    data: parseData(card.data),
  };
  // copy any extra fields the caller keeps (nid, did, flags, ...)
  for (const k of Object.keys(card)) if (!(k in out)) out[k] = card[k];


  const placeLearning = (secs) => {
    const kind = maybeAsDays({ secs }, secsUntilRollover);
    if (kind.secs !== undefined) {
      out.queue = 1;
      out.due = nowSecs + learningIvlWithFuzz(sctx.seed, kind.secs);
    } else {
      out.queue = 3;
      out.due = t.daysElapsed + kind.days;
    }
  };

  let revlogEase;
  let memory = null;
  switch (next.kind) {
    case 'learn':
      out.left = next.remaining;
      out.type = 1;
      placeLearning(next.scheduledSecs);
      memory = null;
      revlogEase = 0;
      break;
    case 'review':
      out.queue = 2;
      out.type = 2;
      out.ivl = next.scheduledDays;
      out.due = t.daysElapsed + next.scheduledDays;
      out.factor = asU32(rround(f(next.ease * 1000)));
      out.lapses = next.lapses;
      out.left = 0;
      memory = next.memory;
      revlogEase = memory ? difficultyShifted(memory) : next.ease;
      break;
    case 'relearn':
      out.ivl = next.review.scheduledDays;
      out.left = next.learning.remaining;
      out.type = 3;
      out.lapses = next.review.lapses;
      out.factor = asU32(rround(f(next.review.ease * 1000)));
      placeLearning(next.learning.scheduledSecs);
      memory = null; // relearning states never carry a memory state with FSRS off
      revlogEase = memory ? difficultyShifted(memory) : next.review.ease;
      break;
    default:
      throw new Error('unexpected next state');
  }
  const leech = isLeeched(next);
  if (leech && sctx.conf.leechAction === 0) out.queue = -1;

  out.data = rewriteData(out.data, current.kind === 'new' ? current.position : null, memory, Math.floor(nowMs / 1000));
  out.mod = nowSecs;
  out.usn = -1;

  const taken = Math.min(Math.max(0, Math.floor(ctx.timeTakenMs || 0)), sctx.conf.capAnswerSecs * 1000);
  const revlog = {
    id: nowMs,
    cid: card.id,
    usn: -1,
    ease: rating,
    ivl: asRevlogInterval(maybeAsDays(intervalKind(next), secsUntilRollover)),
    lastIvl: asRevlogInterval(maybeAsDays(intervalKind(current), secsUntilRollover)),
    factor: asU32(rround(f(revlogEase * 1000))),
    time: taken,
    type: revlogKind(current),
  };
  return { card: out, revlog, leech };
}

// ---------------------------------------------------------------------------
// Button labels (timespan.rs + describe_next_states)

const T_MINUTE = 60;
const T_HOUR = 3600;
const T_DAY = 86400;
const T_YEAR = f(365 * T_DAY);
const T_MONTH = f(T_YEAR / 12);

function formatAmount(a) {
  a = f(rround(f(a * 100)) / 100); // Number::round for f32
  let s = a.toFixed(2);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

export function answerButtonTime(seconds) {
  const secs = f(seconds);
  const abs = Math.abs(secs);
  let unit, div, suffix;
  if (abs < T_MINUTE) { unit = 's'; div = 1; suffix = 's'; }
  else if (abs < T_HOUR) { unit = 'm'; div = T_MINUTE; suffix = 'm'; }
  else if (abs < T_DAY) { unit = 'h'; div = T_HOUR; suffix = 'h'; }
  else if (abs < T_MONTH) { unit = 'd'; div = T_DAY; suffix = 'd'; }
  else if (abs < T_YEAR) { unit = 'mo'; div = T_MONTH; suffix = 'mo'; }
  else { unit = 'y'; div = T_YEAR; suffix = 'y'; }
  const asUnit = f(secs / div);
  const amount = unit === 's' || unit === 'm' || unit === 'd'
    ? rround(asUnit)
    : f(rround(f(asUnit * 10)) / 10);
  return formatAmount(amount) + suffix;
}

export function answerButtonTimeCollapsible(seconds, collapseSecs) {
  const s = answerButtonTime(seconds);
  if (seconds === 0) return '(end)';
  if (seconds < collapseSecs) return '<' + s;
  return s;
}

/** Labels for Again/Hard/Good/Easy, as Anki's describe_next_states (English). */
export function nextIntervalLabels(card, nowMs, ctx) {
  const { sctx, timing: t, secsUntilRollover } = buildContext(card, nowMs, ctx);
  const current = currentState(card, sctx, t.daysElapsed);
  const states = nextStates(sctx, current);
  const collapse = ctx.learnAheadSecs === undefined ? 1200 : ctx.learnAheadSecs;
  return ['again', 'hard', 'good', 'easy'].map((k) =>
    answerButtonTimeCollapsible(asSeconds(maybeAsDays(intervalKind(states[k]), secsUntilRollover)), collapse));
}

/** Serialise card data the way Anki writes the cards.data column (key order pos,s,d,dr,decay,lrt,cd). */
export function cardDataString(data) {
  const o = {};
  for (const k of ['pos', 's', 'd', 'dr', 'decay', 'lrt']) if (data[k] !== undefined && data[k] !== null) o[k] = data[k];
  if (data.cd && data.cd !== '{}') o.cd = data.cd;
  return JSON.stringify(o);
}
