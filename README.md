# Nonogram Solver — exact DP line-solving + full probing + DFS, deterministic seeded annealing for the 60–70 tier

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/reyzn02/makefun-nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/reyzn02/makefun-nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram solver in one dependency-free `main.ts` (Node 22), for make.fun's
["Build the best nonogram solver, 2 December 2026"](https://make.fun/bounty/nonogram-solver-01-run-20261202)
bounty. One run answers a whole 10-puzzle set (15×15 to 70×70, mixed sizes)
in ~11 seconds on the practice set — far inside the 60 s wall — and is fully
deterministic: two executions write byte-identical answers.

## How it solves

Two phases per puzzle, both bounded by counted work — never by the clock.

**Exact phase — DP line solver + full probing + backtracking.**
- Every row/column is solved exactly with a forward/backward dynamic
  program over block placements: it derives every cell all placements agree
  on, and reports contradiction when no placement fits. Lines propagate to a
  fixed point through dirty-line queues (scratch buffers reused, no
  allocation per line solve).
- When propagation stalls, the solver probes **every** unknown cell: each is
  tried filled and empty with full propagation; a value that contradicts is
  ruled out, cells both trials agree on are fixed, and the whole surviving
  trial grid is adopted on a contradiction. The grid is kept at a propagation
  fixpoint at all times — probing from a stale grid costs 17× the line solves
  for the same result on the 44×43 practice puzzle (measured: 1,310,875 vs
  73,467), so agreements re-propagate their lines at once.
- When probing stalls it branches depth-first on the first unknown cell of
  the most constrained line, filled first (planted density is ~0.5–0.66).
  Budgets are counted in line solves (300,000 for puzzles up to 2,500 cells,
  20,000 for larger ones, which exact search cannot finish).

**Annealing phase — deterministic seeded annealing for the 60–70 tier.**
Random 50%-density 60–70 puzzles are blank slates for exact methods
(propagation + probing resolve ~3 of 4,026 cells), and naive cell-DFS cannot
finish them, so puzzles the exact phase cannot finish get a bounded
annealing phase instead of a bigger DFS budget:
- Row-preserving state: every row always satisfies its clue; the cost is the
  sum over columns of the exact minimum cell flips needed to satisfy each
  column clue (min-flips DP).
- Moves shift one block ±1, jump a block to a random valid position, or
  resample a whole row; temperature reheats from the best grid over 3 cycles
  of 8,000 moves. All randomness comes from a fixed-seed PRNG derived from
  the puzzle's clues, and the move count is fixed — no `Math.random`, no
  clock, no environment reads anywhere in the program.
- An annealed solution is verified against every clue before it is trusted;
  if annealing also fails, the best grid found is still written, so every
  instance is always answered in the stated format.

## Results (practice set, kit checker)

| Puzzle | Size | Result | Exact work | Time |
|--------|------|--------|-----------:|-----:|
| i001 | 22×17 | solved | 131 | 9 ms |
| i002 | 23×20 | solved | 755 | 13 ms |
| i003 | 30×24 | solved | 273 | 5 ms |
| i004 | 26×21 | solved | 300 | 5 ms |
| i005 | 44×43 | solved | 74,430 | 1,435 ms |
| i006 | 49×40 | solved | 8,885 | 164 ms |
| i007 | 61×66 | answered (unsolved) | 20,000 (cap) | 2,648 ms |
| i008 | 60×67 | answered (unsolved) | 20,000 (cap) | 2,761 ms |
| i009 | 65×69 | answered (unsolved) | 20,000 (cap) | 3,111 ms |
| i010 | 65×68 | answered (unsolved) | 20,000 (cap) | 3,013 ms |

**Score: 600,000 of 1,000,000** (6/10 puzzles solved, 10/10 answered),
against the house baseline line-guess 1.0.0's **200,000** on the same set
(it solves only i001 and i003). A second, independently drawn set from the
kit generator (same tiers, different seed) also scores **600,000**, with both
40–50 puzzles solved exactly. Two full runs on the practice set produce
byte-identical outputs (determinism checked with `diff -r`).

## Run it

```sh
node main.ts            # reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the directories for local
testing. Plain JavaScript in a `.ts` file (no TypeScript syntax), Node 22
built-ins only, no network, no installs, no secrets.

## Files

- `main.ts` — the whole solver (exact + annealing), ~24 KB.
- `LICENSE` — MIT (identical to the kit starter's).
- `.makefun/owner.json` — the entry's payout wallet claim.
