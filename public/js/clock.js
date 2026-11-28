// Clock models used for synchronization.
//
// Three clocks are involved in getting a sample from the host to a speaker:
//   host capture frame index  --(host ContextClock)-->  host performance.now()
//   host performance.now()    --(ClockSync offset)-->    listener performance.now()
//   listener performance.now() --(listener ContextClock)--> listener AudioContext time
// Every link is modelled as a line fitted over a sliding window, so slow drift between
// crystals is tracked instead of accumulating.

/** Least-squares line y = a + b·x over the most recent points, with a sanity-bounded slope. */
export class LinearFit {
  /**
   * @param {{ max?: number, defaultSlope?: number, maxDeviation?: number, minSpan?: number }} opts
   *   defaultSlope: slope assumed until the points span at least `minSpan` on x.
   *   maxDeviation: fitted slope is clamped to defaultSlope·(1 ± maxDeviation).
   */
  constructor({ max = 64, defaultSlope = 1, maxDeviation = 1e-3, minSpan = 0, outlierTolerance = Infinity } = {}) {
    this.max = max;
    this.defaultSlope = defaultSlope;
    this.maxDeviation = maxDeviation;
    this.minSpan = minSpan;
    // Points further than this from a first-pass fit are ignored (e.g. the first, stale
    // getOutputTimestamp reading after an AudioContext starts).
    this.outlierTolerance = outlierTolerance;
    this.clear();
  }

  clear() {
    this.xs = [];
    this.ys = [];
    this.model = null;
  }

  get size() {
    return this.xs.length;
  }

  add(x, y) {
    this.xs.push(x);
    this.ys.push(y);
    if (this.xs.length > this.max) {
      this.xs.shift();
      this.ys.shift();
    }
    this.model = null;
  }

  /** @returns {{ x0: number, y0: number, slope: number } | null} */
  fit() {
    if (this.model) return this.model;
    if (this.xs.length === 0) return null;
    let idx = this.xs.map((_, i) => i);
    this.model = this.#solve(idx);
    if (Number.isFinite(this.outlierTolerance) && idx.length >= 4) {
      // Two passes: drop points far from the current line, refit on the rest.
      for (let pass = 0; pass < 2; pass++) {
        const m = this.model;
        const res = idx.map((i) => Math.abs(this.ys[i] - (m.y0 + (this.xs[i] - m.x0) * m.slope)));
        const sorted = [...res].sort((a, b) => a - b);
        const mad = sorted[Math.floor(sorted.length / 2)];
        const limit = Math.max(this.outlierTolerance, mad * 4);
        const kept = idx.filter((_, k) => res[k] <= limit);
        if (kept.length === idx.length || kept.length < 2) break;
        idx = kept;
        this.model = this.#solve(idx);
      }
    }
    return this.model;
  }

  #solve(idx) {
    const n = idx.length;
    let mx = 0;
    let my = 0;
    for (const i of idx) {
      mx += this.xs[i];
      my += this.ys[i];
    }
    mx /= n;
    my /= n;
    let slope = this.defaultSlope;
    const span = this.xs[idx[n - 1]] - this.xs[idx[0]];
    if (n >= 3 && Math.abs(span) >= this.minSpan) {
      let sxx = 0;
      let sxy = 0;
      for (const i of idx) {
        const dx = this.xs[i] - mx;
        sxx += dx * dx;
        sxy += dx * (this.ys[i] - my);
      }
      if (sxx > 0) slope = sxy / sxx;
      const lim = Math.abs(this.defaultSlope) * this.maxDeviation;
      if (this.defaultSlope === 0) {
        slope = Math.max(-this.maxDeviation, Math.min(this.maxDeviation, slope));
      } else {
        slope = Math.max(this.defaultSlope - lim, Math.min(this.defaultSlope + lim, slope));
      }
    }
    this.model = { x0: mx, y0: my, slope };
    return this.model;
  }

  predict(x) {
    const m = this.fit();
    return m ? m.y0 + (x - m.x0) * m.slope : NaN;
  }

  invert(y) {
    const m = this.fit();
    return m ? m.x0 + (y - m.y0) / m.slope : NaN;
  }

  /** Root-mean-square residual of the points around the fitted line. */
  residual() {
    const m = this.fit();
    if (!m || this.xs.length < 2) return NaN;
    let s = 0;
    for (let i = 0; i < this.xs.length; i++) {
      const r = this.ys[i] - (m.y0 + (this.xs[i] - m.x0) * m.slope);
      s += r * r;
    }
    return Math.sqrt(s / this.xs.length);
  }
}

/**
 * NTP-style estimate of `hostClock - localClock` (both performance.now(), in ms).
 * Each exchange gives (t0 local send, t1 host receive, t2 host send, t3 local receive).
 * Only exchanges with near-minimal round-trip time are trusted: queueing delay is
 * asymmetric noise, and the fastest exchanges carry the least of it.
 */
export class ClockSync {
  constructor({ windowSize = 48, maxDriftPpm = 300 } = {}) {
    this.windowSize = windowSize;
    this.maxDrift = maxDriftPpm * 1e-6;
    this.samples = [];
    this.fit = null;
    this.suspicious = 0;
    this.minRtt = NaN;
    this.jitter = NaN;
  }

  reset() {
    this.samples = [];
    this.fit = null;
    this.suspicious = 0;
  }

  get ready() {
    return this.fit !== null && this.samples.length >= 5;
  }

  addSample(t0, t1, t2, t3) {
    const rtt = t3 - t0 - (t2 - t1);
    if (!(rtt >= 0) || rtt > 5000) return;
    const sample = { t: (t0 + t3) / 2, offset: (t1 - t0 + (t2 - t3)) / 2, rtt };

    // A device that slept or a clock that jumped shows up as a run of fast exchanges
    // that all disagree with the model by a lot: start over from those.
    if (this.ready && rtt <= this.minRtt * 2 + 5) {
      const err = Math.abs(sample.offset - this.offsetAt(sample.t));
      this.suspicious = err > 25 ? this.suspicious + 1 : 0;
      if (this.suspicious >= 4) {
        this.samples = this.samples.slice(-3);
        this.suspicious = 0;
      }
    }

    this.samples.push(sample);
    if (this.samples.length > this.windowSize) this.samples.shift();
    this.#recompute();
  }

  #recompute() {
    const rtts = this.samples.map((s) => s.rtt).sort((a, b) => a - b);
    this.minRtt = rtts[0];
    const keepCount = Math.max(3, Math.ceil(rtts.length * 0.35));
    const limit = Math.max(rtts[Math.min(keepCount, rtts.length) - 1], this.minRtt + 1.5);
    const good = this.samples.filter((s) => s.rtt <= limit);
    const fit = new LinearFit({ max: good.length, defaultSlope: 0, maxDeviation: this.maxDrift, minSpan: 15000 });
    for (const s of good) fit.add(s.t, s.offset);
    fit.fit();
    this.fit = fit;
    this.jitter = fit.residual();
  }

  /** Host clock minus local clock (ms) at local time `t`, or NaN before the first sample. */
  offsetAt(t) {
    return this.fit ? this.fit.predict(t) : NaN;
  }

  /** Rough bound on the offset error in ms (half the best round trip plus residual noise). */
  get uncertainty() {
    return this.minRtt / 2 + (Number.isFinite(this.jitter) ? this.jitter : 0);
  }

  get driftPpm() {
    const m = this.fit?.fit();
    return m ? m.slope * 1e6 : 0;
  }
}

/**
 * Maps an AudioContext's timeline to performance.now() at the moment samples
 * actually leave the speaker (getOutputTimestamp accounts for output latency).
 */
export class ContextClock {
  constructor(ctx, { intervalMs = 250 } = {}) {
    this.ctx = ctx;
    this.fit = new LinearFit({ max: 160, defaultSlope: 1000, maxDeviation: 5e-4, minSpan: 5, outlierTolerance: 3 });
    this.approximate = null; // null: no sample yet; true: fallback estimates; false: real timestamps
    this.seenReal = false;
    // Dense sampling for the first second so the line is solid before anyone relies on it.
    let fast = 0;
    const tick = () => {
      this.sample();
      this.timer = setTimeout(tick, ++fast < 20 ? 50 : intervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop() {
    clearTimeout(this.timer);
  }

  sample() {
    const ctx = this.ctx;
    if (ctx.state !== 'running') return;
    const now = performance.now();
    const ts = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0 && Math.abs(ts.performanceTime - now) < 1000) {
      // The first reading after the context starts is often stale by tens of ms: skip it.
      if (!this.seenReal) {
        this.seenReal = true;
        return;
      }
      // Estimates from the fallback carry a different bias: drop them once real timestamps flow.
      if (this.approximate) this.fit.clear();
      this.approximate = false;
      // A run of readings far off the line is a real jump (output device switched,
      // audio thread stalled), not noise: start the line over.
      const off = this.fit.size >= 8 && Math.abs(this.fit.predict(ts.contextTime) - ts.performanceTime) > 10;
      this.jumps = off ? (this.jumps ?? 0) + 1 : 0;
      if (this.jumps >= 6) {
        this.fit.clear();
        this.jumps = 0;
      }
      this.fit.add(ts.contextTime, ts.performanceTime);
    } else if (this.approximate !== false) {
      // Fallback (no getOutputTimestamp yet or at all): rendered now, heard after the latencies.
      const latency = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
      this.approximate = true;
      this.fit.add(ctx.currentTime, now + latency * 1000);
    }
  }

  /** Enough real timestamps for the outlier filter to work (or any estimate, on fallback). */
  get ready() {
    return this.approximate === false ? this.fit.size >= 4 : this.fit.size > 0;
  }

  /** performance.now() at which the frame rendered at `ctxTime` is heard. */
  perfAt(ctxTime) {
    return this.fit.predict(ctxTime);
  }

  /** AudioContext time whose frame is heard at performance time `perf`. */
  ctxAt(perf) {
    return this.fit.invert(perf);
  }
}
