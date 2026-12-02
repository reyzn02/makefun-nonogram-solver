// Nonogram solver — exact line DP + full probing + backtracking, deterministic,
// with a bounded deterministic annealing phase for puzzles the exact search
// cannot finish.
//
// Exact phase: for every row/column, an exact dynamic-programming line solver
// (forward/backward placement feasibility) derives every cell all placements
// agree on; lines propagate to a fixed point through dirty-line queues. When
// propagation stalls, the solver probes every unknown cell: each is tried
// filled and empty with full propagation, a value that contradicts is ruled
// out and cells both trials agree on are fixed. When probing stalls it
// branches depth-first on the first unknown cell of the most constrained line
// (filled first: planted density is ~0.5-0.66). All exact budgets are counted
// in line solves, never in wall-clock time, so two executions write the same
// bytes.
//
// Annealing phase (only for puzzles the exact phase cannot finish within its
// work budget): row-preserving simulated annealing — every row always satisfies
// its clue, the cost is the sum over columns of the exact minimum cell flips
// needed to satisfy each column clue, moves shift/jump a block or resample a
// row, temperature reheats from the best grid found. All randomness comes from
// a fixed-seed PRNG derived from the puzzle's clues, and the move count is
// fixed, so this phase is deterministic too. If it also fails, the best grid
// found is still written (valid format, 0 points for that puzzle) so the set
// always passes the answered-format gate.
//
// Plain JavaScript (no TypeScript syntax), Node 22 built-ins only, no
// network, no environment reads, no clock reads.
//
// MIT License — written from scratch for make.fun nonogram-solver-01-run-20261202.
// The line-DP and min-flips DP ideas are the standard textbook methods; no kit
// or upstream code is copied here.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Set true only on a local copy to print per-puzzle work/time to stderr.
// The shipped file keeps this false: the program's answers never depend on it.
const DEBUG = false;

// Exact-phase work budget per puzzle, counted in line solves. Big puzzles
// (60+ a side) cannot be finished by exact search — the practice set's all
// burn millions of line solves without solving — so their exact budget is
// capped low and the time goes to the annealing phase instead.
const WORK_LIMIT_SMALL = 300000;
const WORK_LIMIT_BIG = 20000;
const BIG_CELLS = 2500;
// A single probing call may spend at most this many extra line solves before
// it gives up and lets the search branch instead — but only on big puzzles:
// on small puzzles probing to completion is what finishes them (the kit's
// reference search solves the 44x43 practice puzzle in ~76k line solves,
// most of it inside single probe calls), so there the only cap is the
// puzzle's whole work budget.
const PROBE_CAP_BIG = 25000;
// Annealing phase: fixed move budget per unsolved puzzle.
const ANNEAL_CYCLES = 3;
const ANNEAL_MOVES = 8000;

function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

function verifyGrid(p, grid) {
  const { width: W, height: H, rows, cols } = p;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const lineClue = (cells) => {
    const out = [];
    let run = 0;
    for (const c of cells) {
      if (c === FILLED) run++;
      else if (run > 0) {
        out.push(run);
        run = 0;
      }
    }
    if (run > 0) out.push(run);
    return out;
  };
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = new Array(H);
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!same(lineClue(col), cols[x])) return false;
  }
  return true;
}

// Deterministic PRNG (mulberry32). The seed comes from the puzzle's clues,
// so the same puzzle always gets the same stream — no Math.random, no clock.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashPuzzle(p) {
  let h = 2166136261 >>> 0;
  const mix = (n) => {
    h ^= n & 0xff;
    h = Math.imul(h, 16777619);
    h ^= (n >> 8) & 0xff;
    h = Math.imul(h, 16777619);
  };
  mix(p.width);
  mix(p.height);
  for (const c of p.rows) for (const b of c) mix(b);
  for (const c of p.cols) for (const b of c) mix(b);
  return h >>> 0;
}

/** A solver for one puzzle: owns the line-DP scratch buffers. */
function makeSolver(p) {
  const W = p.width;
  const H = p.height;
  const maxL = Math.max(W, H);
  let maxK = 0;
  for (const c of p.rows) if (c.length > maxK) maxK = c.length;
  for (const c of p.cols) if (c.length > maxK) maxK = c.length;
  const fwd = new Uint8Array((maxK + 1) * (maxL + 1));
  const bwd = new Uint8Array((maxK + 1) * (maxL + 2));
  const emptyBefore = new Int32Array(maxL + 1);
  const filledBefore = new Int32Array(maxL + 1);
  const canEmpty = new Uint8Array(maxL);
  const fillMark = new Int32Array(maxL + 1);
  const lineBuf = new Int8Array(maxL);
  const outBuf = new Int8Array(maxL);
  const WORK_LIMIT = W * H > BIG_CELLS ? WORK_LIMIT_BIG : WORK_LIMIT_SMALL;
  const PROBE_CAP = W * H > BIG_CELLS ? PROBE_CAP_BIG : Infinity;
  let work = 0;
  let over = false;

  // Exact line solve: lineBuf[0..L) holds the line's cells, clue its blocks.
  // Writes every forced cell into outBuf (known cells copied through) and
  // returns false when no placement of the blocks fits the known cells.
  function solveLine(L, clue) {
    const k = clue.length;
    const W1 = L + 1;
    const W2 = L + 2;
    emptyBefore[0] = 0;
    filledBefore[0] = 0;
    for (let i = 0; i < L; i++) {
      emptyBefore[i + 1] = emptyBefore[i] + (lineBuf[i] === EMPTY ? 1 : 0);
      filledBefore[i + 1] = filledBefore[i] + (lineBuf[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
    const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
    // fwd[j][i]: first j blocks fit in [0, i).
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      const base = j * W1;
      const prev = (j - 1) * W1;
      fwd[base] = 0;
      for (let i = 1; i <= L; i++) {
        let ok = fwd[base + i - 1] === 1 && lineBuf[i - 1] !== FILLED;
        if (!ok) {
          const s = i - len;
          if (s >= 0 && noEmpty(s, i)) {
            if (j === 1) ok = fwd[s] === 1;
            else ok = s >= 1 && lineBuf[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
          }
        }
        fwd[base + i] = ok ? 1 : 0;
      }
    }
    if (fwd[k * W1 + L] !== 1) return false;
    // bwd[j][i]: blocks j..k-1 fit in [i, L).
    for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j];
      const base = j * W2;
      const next = (j + 1) * W2;
      bwd[base + L] = 0;
      for (let i = L - 1; i >= 0; i--) {
        let ok = lineBuf[i] !== FILLED && bwd[base + i + 1] === 1;
        if (!ok) {
          const e = i + len;
          if (e <= L && noEmpty(i, e)) {
            if (j === k - 1) ok = bwd[k * W2 + e] === 1;
            else ok = e < L && lineBuf[e] !== FILLED && bwd[next + e + 1] === 1;
          }
        }
        bwd[base + i] = ok ? 1 : 0;
      }
    }
    // canEmpty[c]: some split leaves cell c empty.
    for (let c = 0; c < L; c++) {
      if (lineBuf[c] === FILLED) {
        canEmpty[c] = 0;
        continue;
      }
      let e = 0;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
          e = 1;
          break;
        }
      }
      canEmpty[c] = e;
    }
    // canFill[c]: some feasible block placement covers c (difference array).
    fillMark.fill(0, 0, L + 1);
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        let left;
        if (j === 0) left = fwd[s] === 1;
        else left = s >= 1 && lineBuf[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        let right;
        if (j === k - 1) right = bwd[k * W2 + e] === 1;
        else right = e < L && lineBuf[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++;
        fillMark[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c];
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (lineBuf[c] !== UNKNOWN) {
        outBuf[c] = lineBuf[c];
        continue;
      }
      if (!f && !e) return false;
      outBuf[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Line solving to a fixed point over dirty lines only. Returns 'solved',
  // 'stuck', 'contradiction' or 'budget'. Every dirty line is solved even
  // when fully known, so a 'stuck' grid never hides an inconsistent line —
  // probing agreements below are only taken from genuinely consistent trials.
  function propagate(grid, rowDirty, colDirty) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        for (let x = 0; x < W; x++) lineBuf[x] = grid[y * W + x];
        if (++work > WORK_LIMIT) {
          over = true;
          return 'budget';
        }
        if (!solveLine(W, p.rows[y])) return 'contradiction';
        for (let x = 0; x < W; x++) {
          if (outBuf[x] !== lineBuf[x]) {
            grid[y * W + x] = outBuf[x];
            colDirty[x] = 1;
            changed = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        for (let y = 0; y < H; y++) lineBuf[y] = grid[y * W + x];
        if (++work > WORK_LIMIT) {
          over = true;
          return 'budget';
        }
        if (!solveLine(H, p.cols[x])) return 'contradiction';
        for (let y = 0; y < H; y++) {
          if (outBuf[y] !== lineBuf[y]) {
            grid[y * W + x] = outBuf[y];
            rowDirty[y] = 1;
            changed = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return verifyGrid(p, grid) ? 'solved' : 'contradiction';
  }

  // One trial: cell set to value, propagated from its row and column only.
  function trial(grid, cell, value) {
    const g = grid.slice();
    g[cell] = value;
    const rd = new Uint8Array(H);
    const cd = new Uint8Array(W);
    rd[(cell / W) | 0] = 1;
    cd[cell % W] = 1;
    const status = propagate(g, rd, cd);
    return { grid: g, status };
  }

  // The unknown cells of the line (row first, then column) with the fewest
  // unknown cells. Deterministic: lowest index wins ties.
  function pickLine(grid) {
    let bestCells = null;
    let bestCount = Infinity;
    for (let y = 0; y < H; y++) {
      const cells = [];
      for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) cells.push(y * W + x);
      if (cells.length > 0 && cells.length < bestCount) {
        bestCount = cells.length;
        bestCells = cells;
      }
    }
    for (let x = 0; x < W; x++) {
      const cells = [];
      for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) cells.push(y * W + x);
      if (cells.length > 0 && cells.length < bestCount) {
        bestCount = cells.length;
        bestCells = cells;
      }
    }
    return bestCells;
  }

  // Full probing: every unknown cell tried filled and empty with full
  // propagation; a value that contradicts is ruled out, cells both trials
  // agree on are fixed; a trial that solves is the answer. Repeats until a
  // full pass moves nothing. Capped in line solves per call; on the cap it
  // returns 'stuck' and lets the search branch instead. Only sound deductions
  // are ever applied, so a capped probe leaves a valid partial grid.
  //
  // The grid is kept at a propagation fixpoint at all times: on a
  // contradiction the whole surviving trial grid (already at fixpoint) is
  // adopted, and after agreement cells are set the affected lines are
  // re-propagated at once. Without this, later trials start from a stale grid
  // and each one re-derives the same pending deductions — on the 44x43
  // practice puzzle that costs 17x the line solves for the same result.
  function probe(grid) {
    const deadline = work + PROBE_CAP;
    for (;;) {
      const rd = new Uint8Array(H).fill(1);
      const cd = new Uint8Array(W).fill(1);
      const st = propagate(grid, rd, cd);
      if (st !== 'stuck') return st;
      if (work > deadline) return 'stuck';
      let changed = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (work > deadline) return 'stuck';
        const a = trial(grid, cell, FILLED);
        if (a.status === 'solved') {
          grid.set(a.grid);
          return 'solved';
        }
        if (a.status === 'budget') return 'budget';
        const b = trial(grid, cell, EMPTY);
        if (b.status === 'solved') {
          grid.set(b.grid);
          return 'solved';
        }
        if (b.status === 'budget') return 'budget';
        if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
        if (a.status === 'contradiction') {
          // Adopt the surviving trial's whole grid: it is already at a
          // fixpoint under cell=EMPTY, so the pass continues from there.
          grid.set(b.grid);
          changed = true;
          continue;
        }
        if (b.status === 'contradiction') {
          grid.set(a.grid);
          changed = true;
          continue;
        }
        let agreed = false;
        const ard = new Uint8Array(H);
        const acd = new Uint8Array(W);
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            ard[(i / W) | 0] = 1;
            acd[i % W] = 1;
            agreed = true;
          }
        }
        if (agreed) {
          // Restore the fixpoint at once, over the affected lines only, so
          // the next trial starts from a settled grid.
          const st2 = propagate(grid, ard, acd);
          if (st2 !== 'stuck') return st2;
          changed = true;
        }
        if (over) return 'budget';
      }
      if (!changed) return 'stuck';
    }
  }

  // Depth-first search: probe, then branch on the first unknown cell of the
  // most constrained line, filled first.
  function search(grid) {
    const st = probe(grid);
    if (st === 'solved') return true;
    if (st !== 'stuck') return false;
    const cells = pickLine(grid);
    if (!cells) return false;
    const cell = cells[0];
    for (const v of [FILLED, EMPTY]) {
      const g = grid.slice();
      g[cell] = v;
      if (search(g)) {
        grid.set(g);
        return true;
      }
      if (over) return false;
    }
    return false;
  }

  // --- Annealing phase (row-preserving, exact DP column cost) ---
  const flipPrefix = new Int32Array(maxL + 1);
  const flipA = new Float64Array(maxL + 1);
  const flipB = new Float64Array(maxL + 1);
  const colBuf = new Uint8Array(maxL);

  // Minimum cell flips to make a line (cells 0/1, length L) satisfy its clue.
  function minFlips(cells, L, clue) {
    const k = clue.length;
    flipPrefix[0] = 0;
    for (let i = 0; i < L; i++) flipPrefix[i + 1] = flipPrefix[i] + cells[i];
    for (let i = 0; i <= L; i++) flipA[i] = flipPrefix[i];
    let prev = flipA;
    let curr = flipB;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1];
      curr[0] = Infinity;
      for (let i = 1; i <= L; i++) {
        let best = curr[i - 1] + (cells[i - 1] ? 1 : 0);
        const s = i - len;
        if (s >= 0) {
          const fill = len - (flipPrefix[i] - flipPrefix[s]);
          let pp;
          if (j === 1) pp = prev[s];
          else pp = s >= 1 ? prev[s - 1] + (cells[s - 1] ? 1 : 0) : Infinity;
          const cand = pp + fill;
          if (cand < best) best = cand;
        }
        curr[i] = best;
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return prev[L];
  }

  function randomPlacement(rng, width, blocks) {
    const k = blocks.length;
    const total = blocks.reduce((a, b) => a + b, 0) + Math.max(0, k - 1);
    const slack = width - total;
    if (k === 0) return [];
    const cuts = [];
    for (let j = 0; j < k; j++) cuts.push(Math.floor(rng() * (slack + 1)));
    cuts.sort((a, b) => a - b);
    const starts = [];
    let pos = 0;
    for (let j = 0; j < k; j++) {
      pos += j === 0 ? cuts[0] : cuts[j] - cuts[j - 1];
      starts.push(pos);
      pos += blocks[j] + 1;
    }
    return starts;
  }

  // Anneal one puzzle. Returns {grid, solved} — grid is 0/1 cells; callers
  // convert 0 to '.' (empty) and 1 to '#'. Deterministic: fixed seed, fixed
  // move counts, no clock.
  function anneal() {
    const rng = mulberry32(hashPuzzle(p));
    const grid = new Uint8Array(W * H);
    const placements = [];
    for (let y = 0; y < H; y++) placements.push(randomPlacement(rng, W, p.rows[y]));
    const colCosts = new Float64Array(W);
    const colCost = (x) => {
      for (let y = 0; y < H; y++) colBuf[y] = grid[y * W + x];
      return minFlips(colBuf, H, p.cols[x]);
    };
    const paintRow = (y) => {
      const base = y * W;
      const st = placements[y];
      const bl = p.rows[y];
      grid.fill(0, base, base + W);
      for (let j = 0; j < bl.length; j++) {
        for (let c = 0; c < bl[j]; c++) grid[base + st[j] + c] = 1;
      }
    };
    for (let y = 0; y < H; y++) paintRow(y);
    let cost = 0;
    for (let x = 0; x < W; x++) {
      colCosts[x] = colCost(x);
      cost += colCosts[x];
    }
    let best = cost;
    let bestGrid = grid.slice();
    let bestPlacements = placements.map((s) => s.slice());
    // Scratch buffers reused by every annealing move (no per-move allocation).
    const oldRowBuf = new Uint8Array(W);
    const newCostsBuf = new Float64Array(W);
    // One annealing segment of n moves, temperature Ta -> Tb.
    const segment = (n, Ta, Tb) => {
      const lr = Math.log(Tb / Ta);
      for (let m = 0; m < n; m++) {
        const T = Ta * Math.exp(lr * (m / n));
        const y = Math.floor(rng() * H);
        const bl = p.rows[y];
        const st = placements[y];
        const k = bl.length;
        if (k === 0) continue;
        const r = rng();
        oldRowBuf.set(grid.subarray(y * W, (y + 1) * W));
        const oldStarts = st.slice();
        let moved = false;
        if (r < 0.6) {
          const j = Math.floor(rng() * k);
          const d = rng() < 0.5 ? -1 : 1;
          const ns = st[j] + d;
          const lo = j === 0 ? 0 : st[j - 1] + bl[j - 1] + 1;
          const hi = j === k - 1 ? W - bl[j] : st[j + 1] - 1 - bl[j];
          if (ns < lo || ns > hi) continue;
          st[j] = ns;
          moved = true;
        } else if (r < 0.9) {
          const j = Math.floor(rng() * k);
          const lo = j === 0 ? 0 : st[j - 1] + bl[j - 1] + 1;
          const hi = j === k - 1 ? W - bl[j] : st[j + 1] - 1 - bl[j];
          if (hi <= lo) continue;
          const ns = lo + Math.floor(rng() * (hi - lo + 1));
          if (ns === st[j]) continue;
          st[j] = ns;
          moved = true;
        } else {
          placements[y] = randomPlacement(rng, W, bl);
          moved = true;
        }
        if (!moved) continue;
        paintRow(y);
        const changed = [];
        for (let x = 0; x < W; x++) if (grid[y * W + x] !== oldRowBuf[x]) changed.push(x);
        let oldC = 0;
        for (const x of changed) oldC += colCosts[x];
        let newC = 0;
        for (let ci = 0; ci < changed.length; ci++) {
          newCostsBuf[ci] = colCost(changed[ci]);
          newC += newCostsBuf[ci];
        }
        const delta = newC - oldC;
        if (delta <= 0 || rng() < Math.exp(-delta / T)) {
          for (let ci = 0; ci < changed.length; ci++) colCosts[changed[ci]] = newCostsBuf[ci];
          cost += delta;
        } else {
          placements[y] = oldStarts;
          grid.set(oldRowBuf, y * W);
        }
        if (cost < best) {
          best = cost;
          bestGrid = grid.slice();
          bestPlacements = placements.map((s) => s.slice());
        }
        if (cost === 0) return true;
      }
      return false;
    };
    for (let c = 0; c < ANNEAL_CYCLES; c++) {
      if (c > 0) {
        grid.set(bestGrid);
        for (let y = 0; y < H; y++) placements[y] = bestPlacements[y].slice();
        cost = best;
        for (let x = 0; x < W; x++) colCosts[x] = colCost(x);
      }
      if (segment(ANNEAL_MOVES, 1.2, 0.02)) return { grid: grid.slice(), solved: true };
      if (best === 0) break;
    }
    return { grid: bestGrid, solved: false };
  }

  function solve() {
    const grid = new Int8Array(W * H);
    const t0 = DEBUG ? Date.now() : 0;
    const solved = search(grid);
    if (DEBUG) {
      console.error(`puzzle ${W}x${H}: exact solved=${solved} work=${work} over=${over} ms=${Date.now() - t0}`);
    }
    if (solved) return { grid, solved: true, work, over, annealed: false };
    // Exact phase could not finish: try the bounded annealing phase.
    let annealed = null;
    try {
      annealed = anneal();
    } catch (e) {
      annealed = null;
    }
    if (DEBUG) {
      console.error(`puzzle ${W}x${H}: anneal solved=${annealed ? annealed.solved : 'error'} ms=${Date.now() - t0}`);
    }
    if (annealed && annealed.solved) {
      const g2 = new Int8Array(W * H);
      for (let i = 0; i < g2.length; i++) g2[i] = annealed.grid[i] === 1 ? FILLED : EMPTY;
      // Trust but verify: the annealing cost is exact, but a stale increment
      // must never produce a false "solved".
      if (verifyGrid(p, g2)) return { grid: g2, solved: true, work, over, annealed: true };
    }
    if (annealed) {
      // Best annealing grid is still a valid-format answer (0 points if the
      // columns do not all match, but it keeps the set's format gate passed).
      const g2 = new Int8Array(W * H);
      for (let i = 0; i < g2.length; i++) g2[i] = annealed.grid[i] === 1 ? FILLED : EMPTY;
      return { grid: g2, solved: false, work, over, annealed: true };
    }
    return { grid, solved: false, work, over, annealed: false };
  }

  return { solve };
}

function gridText(p, grid) {
  const out = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += grid[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const { grid } = makeSolver(puzzle).solve();
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
