# CubeTwist — two-phase Rubik's Cube solver

[![make.fun](https://img.shields.io/badge/make.fun-bounty-8b5cf6)](https://make.fun)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node 22](https://img.shields.io/badge/Node-22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

**Two-phase Rubik's Cube solver — ≤21-move solutions, deterministic, 10/10 cubes answered in one run.**

An entry for the make.fun bounty `rubiks-cube-solver-01-run-20261129` ($175, 50 paid places, deadline 2 Dec 2026 19:00 WIB). One program, `main.ts`, reads ten scrambled cubes and writes a solving move string for each — short, in the half-turn metric, with no clock and no randomness anywhere in the search.

## How it works

Herbert Kociemba's two-phase algorithm, implemented from scratch:

1. **Phase 1** — an iterative-deepening search drives the cube into the subgroup where every corner and edge is oriented and the four middle-slice edges sit in the middle slice. Exact pruning tables (corner twist × slice, edge flip × slice), built at start-up by breadth-first search, guide it.
2. **Phase 2** — inside the subgroup only `U D R2 F2 L2 B2` are needed; a second iterative-deepening search finishes the cube, guided by pruning tables over corner/edge permutation × slice permutation × parity.
3. **Shorter, not first** — instead of stopping at the first solution, the solver tries several phase-1 solutions at each depth and keeps the shortest total. That is what beats a first-solution two-phase baseline, which stops at 22 moves.
4. **Polish pass** — when the best solution is still longer than 18 moves and node budget is left, the solver re-searches the phase-1 depths around the best solution with more candidates (24 instead of 12) and a larger phase-2 allowance (300,000 nodes instead of 150,000). A phase-1 state whose phase-2 search was cut off by the smaller cap gets a second chance, and fresh phase-1 solutions at the same depths get their turn.

Everything is deterministic: the search is budgeted by counting nodes (1,500,000 per cube, at most 150,000 on one phase-1 solution's phase-2 attempts — 300,000 in the polish pass), never by the clock, and it uses no randomness — two runs write byte-identical outputs. The search stops as soon as a solution of 18 moves or fewer is found, so easy cubes cost almost nothing and the budget goes to the hard ones. All tables are generated at run time from the cube's move definitions; the repository ships no lookup tables and stays far under the 1 MiB cap.

## Grade locally

From the kit directory:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

or with the kit's own grader:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

## Referral

Referral code: `g586rfkm` — try make.fun at https://make.fun

## License

MIT — see [LICENSE](LICENSE).
