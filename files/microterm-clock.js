// On some iOS WebKit builds, even isolated workers see only whole milliseconds
// from performance.now(). Use Temporal only if it actually advances within one
// such tick. Keep the original WASI paths on hosts with a finer monotonic clock.
function createGuestClock() {
  if (typeof Temporal === 'undefined') return null;
  try {
    let step = 1000000n;
    let last = Temporal.Now.instant().epochNanoseconds;
    for (let i = 0; i < 128; i++) {
      const ms = performance.now();
      if (!Number.isInteger(ms)) return null;
      const wall = Temporal.Now.instant().epochNanoseconds;
      if (wall < last) return null;
      if (wall > last && wall - last < step) step = wall - last;
      last = wall;
      if (i >= 32 && step < 1000000n && performance.now() === ms) {
        const epoch = wall - BigInt(ms) * 1000000n;
        const shared = new BigInt64Array(new SharedArrayBuffer(16));
        return { epoch, step, shared };
      }
    }
  } catch (_) { /* Temporal or shared memory unavailable */ }
  return null;
}

// Anchor all CPUs to the boot worker. Wall time can be adjusted, so bound it
// against the existing aligned monotonic clock and fall back for the whole VM
// on a jump. Slot 0 is the last published time; slot 1 latches fallback.
function installGuestClock(imports, memory, clock, origin) {
  if (!clock) return null;
  const { epoch, step, shared } = clock;
  const offset = performance.timeOrigin - origin;
  const coarse = () => BigInt(Math.round(Math.max(0, performance.now() + offset) * 1e6));
  let previous = 0n;

  function now() {
    let ns = coarse();
    if (!Atomics.load(shared, 1)) {
      try {
        const fine = Temporal.Now.instant().epochNanoseconds - epoch;
        // Allow for quantization of both workers' time origins and the anchor.
        if (fine < previous || fine < ns - 3000000n || fine > coarse() + 3000000n) {
          Atomics.store(shared, 1, 1n);
        } else {
          previous = ns = fine;
        }
      } catch (_) {
        Atomics.store(shared, 1, 1n);
      }
    }
    // A per-worker clamp would allow time to regress on CPU migration, notably
    // when switching back to whole milliseconds. Never invent an extra tick.
    let last = Atomics.load(shared, 0);
    while (ns > last) {
      const seen = Atomics.compareExchange(shared, 0, last, ns);
      if (seen === last) return ns;
      last = seen;
    }
    return last;
  }

  const { clock_time_get, clock_res_get } = imports;
  const monotonic = 1; // WASI preview1 CLOCKID_MONOTONIC
  imports.clock_time_get = (id, precision, ptr) => {
    if (id !== monotonic) return clock_time_get(id, precision, ptr);
    new DataView(memory().buffer).setBigUint64(ptr >>> 0, now(), true);
    return 0;
  };
  imports.clock_res_get = (id, ptr) => {
    if (id !== monotonic) return clock_res_get(id, ptr);
    const resolution = Atomics.load(shared, 1) ? 1000000n : step;
    new DataView(memory().buffer).setBigUint64(ptr >>> 0, resolution, true);
    return 0;
  };
  return now;
}
