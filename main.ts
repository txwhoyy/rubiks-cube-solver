// rubiks-cube-solver: an original Herbert Kociemba two-phase solver.
//
// One program answers ten scrambled 3x3x3 cubes (Kociemba facelet order,
// faces U, R, F, D, L, B) with short move strings in the half-turn metric.
// Phase 1 drives the cube into the subgroup H (every edge oriented, every
// corner oriented, the four middle-slice edges in the middle slice) with an
// iterative-deepening search guided by exact pruning tables; phase 2
// finishes the cube inside H, where only U, D, R2, F2, L2, B2 are needed.
// For every phase-1 solution found the solver runs a phase-2 search and
// keeps the shortest total, so answers come out well under the 22 moves a
// first-solution search returns.
//
// Deterministic by construction: the search is cut off by counting nodes,
// never by the clock, and uses no randomness, so two runs write the same
// bytes. Every lookup table is built at start-up from the cube's own move
// definitions (a few seconds); nothing is read from disk besides the input
// cubes. Node 22, erasable TypeScript only, no dependencies.
//
// Work budget per cube, counted in search nodes: 1,500,000 nodes in total,
// at most 150,000 on one phase-1 solution's phase-2 attempts, at most 12
// phase-1 solutions per phase-1 depth. The search stops early once a
// solution of 18 moves or fewer is found. When the best solution is still
// longer than 18 moves and budget is left, a polish pass re-searches the
// phase-1 depths around the best solution with more phase-1 solutions
// (24) and a larger phase-2 allowance (300,000 nodes) per solution.
//
// SPDX-License-Identifier: MIT

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- the cube
//
// The mechanics follow the kit's cube definition: faces in the order
// U, R, F, D, L, B; a move is face * 3 + power (0 a clockwise quarter
// turn, 1 a half turn, 2 a counter-clockwise quarter turn); the facelet
// string is Kociemba's, 54 letters read row by row with U up.

const FACES = 'URFDLB';

// A cubie state: cp[i] is the corner piece at position i, co[i] its twist
// (0..2); ep[i] the edge piece at position i, eo[i] its flip (0..1).
// A move table has the same shape: where each piece goes and how its
// orientation changes.
type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

// The six face turns. A quarter turn of a face cycles four corners and
// four edges; U and D leave orientations alone, R and L twist corners,
// F and B twist corners and flip edges.
const BASIC: Cubie[] = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Compose two moves: apply a, then b.
function composeMove(a: Cubie, b: Cubie): Cubie {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const src = b.cp[i];
    cp[i] = a.cp[src];
    const t = a.co[src] + b.co[i];
    co[i] = t >= 3 ? t - 3 : t;
  }
  for (let i = 0; i < 12; i++) {
    const src = b.ep[i];
    ep[i] = a.ep[src];
    eo[i] = (a.eo[src] + b.eo[i]) & 1;
  }
  return { cp, co, ep, eo };
}

// The 18 moves as tables, built by composing each face turn with itself.
const MOVE18: Cubie[] = [];
for (let f = 0; f < 6; f++) {
  let acc = BASIC[f];
  for (let p = 0; p < 3; p++) {
    MOVE18[f * 3 + p] = acc;
    acc = composeMove(acc, BASIC[f]);
  }
}

const moveName = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// The net: facelet index of a face's square n (1..9), and the colours of
// each corner and edge piece, in the kit's numbering.
const fIdx = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fIdx('U', 9), fIdx('R', 1), fIdx('F', 3)],
  [fIdx('U', 7), fIdx('F', 1), fIdx('L', 3)],
  [fIdx('U', 1), fIdx('L', 1), fIdx('B', 3)],
  [fIdx('U', 3), fIdx('B', 1), fIdx('R', 3)],
  [fIdx('D', 3), fIdx('F', 9), fIdx('R', 7)],
  [fIdx('D', 1), fIdx('L', 9), fIdx('F', 7)],
  [fIdx('D', 7), fIdx('B', 9), fIdx('L', 7)],
  [fIdx('D', 9), fIdx('R', 9), fIdx('B', 7)],
];
const EDGE_FACELET = [
  [fIdx('U', 6), fIdx('R', 2)],
  [fIdx('U', 8), fIdx('F', 2)],
  [fIdx('U', 4), fIdx('L', 2)],
  [fIdx('U', 2), fIdx('B', 2)],
  [fIdx('D', 6), fIdx('R', 8)],
  [fIdx('D', 2), fIdx('F', 8)],
  [fIdx('D', 4), fIdx('L', 8)],
  [fIdx('D', 8), fIdx('B', 8)],
  [fIdx('F', 6), fIdx('R', 4)],
  [fIdx('F', 4), fIdx('L', 6)],
  [fIdx('B', 6), fIdx('L', 4)],
  [fIdx('B', 4), fIdx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// ---------------------------------------------------------------- state

function freshState(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

function resetState(s: Cubie): void {
  for (let i = 0; i < 8; i++) {
    s.cp[i] = i;
    s.co[i] = 0;
  }
  for (let i = 0; i < 12; i++) {
    s.ep[i] = i;
    s.eo[i] = 0;
  }
}

const _tcp = [0, 0, 0, 0, 0, 0, 0, 0];
const _tco = [0, 0, 0, 0, 0, 0, 0, 0];
const _tep = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const _teo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

// Apply move m to the state, in place.
function applyMove(s: Cubie, m: number): void {
  const mv = MOVE18[m];
  const { cp, co, ep, eo } = s;
  for (let i = 0; i < 8; i++) {
    const src = mv.cp[i];
    _tcp[i] = cp[src];
    const t = co[src] + mv.co[i];
    _tco[i] = t >= 3 ? t - 3 : t;
  }
  for (let i = 0; i < 12; i++) {
    const src = mv.ep[i];
    _tep[i] = ep[src];
    _teo[i] = (eo[src] + mv.eo[i]) & 1;
  }
  for (let i = 0; i < 8; i++) {
    cp[i] = _tcp[i];
    co[i] = _tco[i];
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = _tep[i];
    eo[i] = _teo[i];
  }
}

// The facelet string of a state.
function stateToFacelets(s: Cubie): string {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++)
    for (let n = 0; n < 3; n++)
      out[CORNER_FACELET[i][(n + s.co[i]) % 3]] = CORNER_COLOR[s.cp[i]][n];
  for (let i = 0; i < 12; i++)
    for (let n = 0; n < 2; n++)
      out[EDGE_FACELET[i][(n + s.eo[i]) % 2]] = EDGE_COLOR[s.ep[i]][n];
  return out.join('');
}

// The cube a facelet string names, or null when it names no cube.
function cubeFromFacelets(text: string): Cubie | null {
  if (typeof text !== 'string' || !/^[URFDLB]{54}$/.test(text)) return null;
  for (let i = 0; i < 6; i++) if (text[9 * i + 4] !== FACES[i]) return null;
  const s = freshState();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && text[CORNER_FACELET[i][ori]] !== 'U' && text[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = text[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = text[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex(
      (cc) => cc[0] === text[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2,
    );
    if (j < 0) return null;
    s.cp[i] = j;
    s.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = text[EDGE_FACELET[i][0]];
    const b = text[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0) return null;
    s.ep[i] = j;
    s.eo[i] = o;
  }
  if (stateToFacelets(s) !== text) return null;
  return s;
}

// ---------------------------------------------------------------- numbers

const FACT = [1, 1, 2, 6, 24, 120, 720];

// Binomial coefficients C(n, k) for n <= 12, by Pascal's rule.
const CNK: number[][] = [];
for (let n = 0; n <= 12; n++) {
  CNK[n] = [];
  for (let k = 0; k <= 12; k++) {
    if (k === 0 || k === n) CNK[n][k] = 1;
    else if (k > n) CNK[n][k] = 0;
    else CNK[n][k] = CNK[n - 1][k - 1] + CNK[n - 1][k];
  }
}
const cnk = (n: number, k: number): number => (k < 0 || k > n ? 0 : CNK[n][k]);

// Lehmer code of a permutation of 0..n-1, and its inverse.
function lehmerEncode(vals: number[], n: number): number {
  let b = 0;
  for (let j = 0; j < n; j++) {
    let c = 0;
    for (let k = j + 1; k < n; k++) if (vals[k] < vals[j]) c++;
    b = b * (n - j) + c;
  }
  return b;
}

function lehmerDecode(perm: number, n: number, out: number[]): void {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  let rem = perm;
  for (let j = 0; j < n - 1; j++) {
    const f = FACT[n - 1 - j];
    const d = (rem / f) | 0;
    rem -= d * f;
    out[j] = avail.splice(d, 1)[0];
  }
  out[n - 1] = avail[0];
}

// The combination part of a coordinate: given the ascending slots holding
// the tracked pieces, its colexicographic rank.
function combRank(slots: number[]): number {
  let c = 0;
  for (let k = 0; k < slots.length; k++) c += cnk(slots[k], k + 1);
  return c;
}

// The inverse: the ascending slots of a combination rank.
function combSlots(rank: number, count: number, out: number[]): void {
  let rem = rank;
  for (let x = count - 1; x >= 0; x--) {
    let j = x;
    while (cnk(j + 1, x + 1) <= rem) j++;
    out[x] = j;
    rem -= cnk(j, x + 1);
  }
}

// ---------------------------------------------------------------- coordinates
//
// Phase 1 tracks three coordinates: corner twist (3^7 = 2187), edge flip
// (2^11 = 2048) and the slice (which 4 of the 12 slots hold the middle
// edges, C(12,4) = 495). Phase 2 tracks the corners URF..DLF (20160),
// the edges UR..DF (20160), the order of the slice edges (24) and the
// corner parity (2). Each coordinate is a combination rank times a Lehmer
// code, so a cube is a single number per coordinate and a move is a table
// lookup.

function getTwist(s: Cubie): number {
  let v = 0;
  for (let i = 0; i < 7; i++) v = 3 * v + s.co[i];
  return v;
}

function setTwist(s: Cubie, t: number): void {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    const d = t % 3;
    t = (t / 3) | 0;
    s.co[i] = d;
    sum += d;
  }
  s.co[7] = (3 - (sum % 3)) % 3;
}

function getFlip(s: Cubie): number {
  let v = 0;
  for (let i = 0; i < 11; i++) v = 2 * v + s.eo[i];
  return v;
}

function setFlip(s: Cubie, t: number): void {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    const d = t % 2;
    t = (t / 2) | 0;
    s.eo[i] = d;
    sum += d;
  }
  s.eo[11] = (2 - (sum % 2)) % 2;
}

// The four middle-slice edges (FR, FL, BL, BR = pieces 8..11): which slots
// they sit in (495 combinations) times their order (24). Index = comb * 24
// + perm; the slice alone is the index over 24.
function getFRtoBR(s: Cubie): number {
  const slots: number[] = [];
  const vals: number[] = [];
  for (let j = 0; j < 12; j++) {
    if (s.ep[j] >= 8) {
      slots.push(j);
      vals.push(s.ep[j] - 8);
    }
  }
  return combRank(slots) * 24 + lehmerEncode(vals, 4);
}

function setFRtoBR(s: Cubie, idx: number): void {
  const slots = [0, 0, 0, 0];
  combSlots((idx / 24) | 0, 4, slots);
  const vals = [0, 0, 0, 0];
  lehmerDecode(idx % 24, 4, vals);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7];
  let k = 0;
  let r = 0;
  for (let j = 0; j < 12; j++) {
    if (k < 4 && slots[k] === j) {
      s.ep[j] = 8 + vals[k];
      k++;
    } else {
      s.ep[j] = rest[r];
      r++;
    }
  }
}

// The six corners URF..DLF (pieces 0..5): which 6 of the 8 slots they sit
// in (28 combinations) times their order (720).
function getURFtoDLF(s: Cubie): number {
  const slots: number[] = [];
  const vals: number[] = [];
  for (let j = 0; j < 8; j++) {
    if (s.cp[j] <= 5) {
      slots.push(j);
      vals.push(s.cp[j]);
    }
  }
  return combRank(slots) * 720 + lehmerEncode(vals, 6);
}

function setURFtoDLF(s: Cubie, idx: number): void {
  const slots = [0, 0, 0, 0, 0, 0];
  combSlots((idx / 720) | 0, 6, slots);
  const vals = [0, 0, 0, 0, 0, 0];
  lehmerDecode(idx % 720, 6, vals);
  const rest = [6, 7];
  let k = 0;
  let r = 0;
  for (let j = 0; j < 8; j++) {
    if (k < 6 && slots[k] === j) {
      s.cp[j] = vals[k];
      k++;
    } else {
      s.cp[j] = rest[r];
      r++;
    }
  }
}

// The six edges UR..DF (pieces 0..5): which 6 of the 8 U/D slots they sit
// in (28 combinations) times their order (720). Only ever read for
// phase-2 moves, under which these edges never leave the U/D slots.
function getURtoDF(s: Cubie): number {
  const slots: number[] = [];
  const vals: number[] = [];
  for (let j = 0; j < 12; j++) {
    if (s.ep[j] <= 5) {
      slots.push(j);
      vals.push(s.ep[j]);
    }
  }
  return combRank(slots) * 720 + lehmerEncode(vals, 6);
}

function setURtoDF(s: Cubie, idx: number): void {
  const slots = [0, 0, 0, 0, 0, 0];
  combSlots((idx / 720) | 0, 6, slots);
  const vals = [0, 0, 0, 0, 0, 0];
  lehmerDecode(idx % 720, 6, vals);
  const rest = [6, 7, 8, 9, 10, 11];
  let k = 0;
  let r = 0;
  for (let j = 0; j < 12; j++) {
    if (k < 6 && slots[k] === j) {
      s.ep[j] = vals[k];
      k++;
    } else {
      s.ep[j] = rest[r];
      r++;
    }
  }
}

// Parity of the corner permutation: 1 when it is an odd permutation.
function cornerParity(s: Cubie): number {
  let inv = 0;
  for (let i = 7; i >= 1; i--)
    for (let j = i - 1; j >= 0; j--) if (s.cp[j] > s.cp[i]) inv++;
  return inv & 1;
}

// ---------------------------------------------------------------- tables

const tableState = freshState();

// A move table for one coordinate: for every value of the coordinate and
// every move, the value after the move. Built by setting a cube to the
// coordinate, turning one face four times (a quarter turn, a half turn, a
// counter-quarter, back to the start) and reading the coordinate back.
function buildMoveTable(
  size: number,
  setFn: (s: Cubie, i: number) => void,
  getFn: (s: Cubie) => number,
): Int32Array {
  const t = new Int32Array(size * 18);
  for (let i = 0; i < size; i++) {
    resetState(tableState);
    setFn(tableState, i);
    for (let f = 0; f < 6; f++) {
      for (let p = 0; p < 3; p++) {
        applyMove(tableState, f * 3);
        t[i * 18 + f * 3 + p] = getFn(tableState);
      }
      applyMove(tableState, f * 3);
    }
  }
  return t;
}

// Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

// A quarter turn flips the corner parity, a half turn leaves it.
const PARITY_MOVE = new Int8Array(36);
for (let p = 0; p < 2; p++)
  for (let m = 0; m < 18; m++) PARITY_MOVE[p * 18 + m] = p ^ (m % 3 === 1 ? 0 : 1);

// The moves allowed after a move of a face: never the same face twice
// running, and opposite faces only in the order U D, R L, F B (the other
// order reaches the same cubes). Last face 6 means "no previous move".
function buildNext(moves: number[]): number[][] {
  const out: number[][] = [];
  for (let last = 0; last <= 6; last++) {
    const list: number[] = [];
    for (const m of moves) {
      const face = (m / 3) | 0;
      if (last === 6 || (face !== last && face !== last - 3)) list.push(m);
    }
    out.push(list);
  }
  return out;
}
const ALL_MOVES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const NEXT1 = buildNext(ALL_MOVES);
const NEXT2 = buildNext(MOVES2);

let twistMove: Int32Array;
let flipMove: Int32Array;
let frtobrMove: Int32Array;
let urftodlfMove: Int32Array;
let urtodfMove: Int32Array;
let sliceMove: Int32Array;
let slicePermMove: Int32Array;
let sliceTwist: Uint8Array;
let sliceFlip: Uint8Array;
let sliceURFtoDLFParity: Uint8Array;
let sliceURtoDFParity: Uint8Array;

// Breadth-first search over (twist, slice): exact phase-1 distance of
// the pair, indexed twist * 495 + slice. Queue-based, one pass.
function bfsSliceTwist(): Uint8Array {
  const size = 495 * 2187;
  const t = new Uint8Array(size).fill(255);
  const q = new Int32Array(size);
  // Root is the phase-1 goal: twist 0 AND the four middle edges in the
  // middle slice (slots 8..11, combination rank 494) — not slice 0.
  t[494] = 0;
  q[0] = 494;
  let head = 0;
  let tail = 1;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const i = q[head++];
      const twist = (i / 495) | 0;
      const slice = i % 495;
      const twBase = twist * 18;
      const slBase = slice * 18;
      for (let m = 0; m < 18; m++) {
        const j = twistMove[twBase + m] * 495 + sliceMove[slBase + m];
        if (t[j] === 255) {
          t[j] = depth;
          q[tail++] = j;
        }
      }
    }
  }
  return t;
}

function bfsSliceFlip(): Uint8Array {
  const size = 495 * 2048;
  const t = new Uint8Array(size).fill(255);
  const q = new Int32Array(size);
  // Root is the phase-1 goal: flip 0 AND the four middle edges in the
  // middle slice (slots 8..11, combination rank 494) — not slice 0.
  t[494] = 0;
  q[0] = 494;
  let head = 0;
  let tail = 1;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const i = q[head++];
      const flip = (i / 495) | 0;
      const slice = i % 495;
      const flBase = flip * 18;
      const slBase = slice * 18;
      for (let m = 0; m < 18; m++) {
        const j = flipMove[flBase + m] * 495 + sliceMove[slBase + m];
        if (t[j] === 255) {
          t[j] = depth;
          q[tail++] = j;
        }
      }
    }
  }
  return t;
}

// Breadth-first search over (coordinate, slice permutation, parity) with
// phase-2 moves only: exact phase-2 distance of the triple, indexed
// (coord * 24 + perm) * 2 + parity.
function bfsPhase2(coordMove: Int32Array): Uint8Array {
  const size = 24 * 20160 * 2;
  const t = new Uint8Array(size).fill(255);
  const q = new Int32Array(size);
  t[0] = 0;
  q[0] = 0;
  let head = 0;
  let tail = 1;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const i = q[head++];
      const parity = i & 1;
      const tmp = i >> 1;
      const perm = tmp % 24;
      const c = (tmp / 24) | 0;
      const cBase = c * 18;
      const pBase = perm * 18;
      for (let k = 0; k < 10; k++) {
        const m = MOVES2[k];
        const j =
          (coordMove[cBase + m] * 24 + slicePermMove[pBase + m]) * 2 +
          PARITY_MOVE[parity * 18 + m];
        if (t[j] === 255) {
          t[j] = depth;
          q[tail++] = j;
        }
      }
    }
  }
  return t;
}

function buildTables(): void {
  twistMove = buildMoveTable(2187, setTwist, getTwist);
  flipMove = buildMoveTable(2048, setFlip, getFlip);
  frtobrMove = buildMoveTable(11880, setFRtoBR, getFRtoBR);
  urftodlfMove = buildMoveTable(20160, setURFtoDLF, getURFtoDLF);
  urtodfMove = buildMoveTable(20160, setURtoDF, getURtoDF);
  // The slice alone, from the FRtoBR table with the order fixed to 0.
  sliceMove = new Int32Array(495 * 18);
  for (let s = 0; s < 495; s++)
    for (let m = 0; m < 18; m++)
      sliceMove[s * 18 + m] = (frtobrMove[s * 24 * 18 + m] / 24) | 0;
  // The slice order alone, from the FRtoBR table with the slice fixed to
  // its phase-2 slots (8, 9, 10, 11), combination rank 494.
  slicePermMove = new Int32Array(24 * 18);
  for (let p = 0; p < 24; p++)
    for (let m = 0; m < 18; m++)
      slicePermMove[p * 18 + m] = frtobrMove[(494 * 24 + p) * 18 + m] % 24;
  sliceTwist = bfsSliceTwist();
  sliceFlip = bfsSliceFlip();
  sliceURFtoDLFParity = bfsPhase2(urftodlfMove);
  sliceURtoDFParity = bfsPhase2(urtodfMove);
}

// ---------------------------------------------------------------- search

// Work budget per cube, counted in search nodes (never the clock).
const BUDGET = 1500000;
const ATTEMPT_CAP = 150000;
const K1 = 12;
const POLISH_K1 = 24;
const POLISH_ATTEMPT_CAP = 300000;
const MAX_D1 = 13;
const EARLY_STOP = 18;

const path = new Int8Array(64);
let spent = 0;
let stopSearch = false;
let attemptAbort = false;
let attemptStart = 0;
let attemptCap = ATTEMPT_CAP;
let k1Limit = K1;
let best: number[] | null = null;
let bestLen = 26;
let bestD1 = -1;
let foundThisLevel = 0;

function dist1(flip: number, twist: number, slice: number): number {
  const a = sliceFlip[flip * 495 + slice];
  const b = sliceTwist[twist * 495 + slice];
  return a > b ? a : b;
}

function dist2(c1: number, c2: number, perm: number, parity: number): number {
  const a = sliceURFtoDLFParity[(c1 * 24 + perm) * 2 + parity];
  const b = sliceURtoDFParity[(c2 * 24 + perm) * 2 + parity];
  return a > b ? a : b;
}

// Phase 2: iterative-deepening search inside the subgroup. Returns the
// depth at which the cube is solved, or -1 when no solution fits togo.
// Writes the moves into path after the phase-1 moves (offset d1).
function searchPhase2(
  depth: number,
  togo: number,
  c1: number,
  c2: number,
  perm: number,
  parity: number,
  lastFace: number,
  d1: number,
): number {
  if (++spent > BUDGET) {
    stopSearch = true;
    return -1;
  }
  if (spent - attemptStart > attemptCap) {
    attemptAbort = true;
    return -1;
  }
  if (c1 === 0 && c2 === 0 && perm === 0 && parity === 0) return depth;
  if (togo === 0) return -1;
  if (dist2(c1, c2, perm, parity) > togo) return -1;
  const next = NEXT2[lastFace];
  for (let k = 0; k < next.length; k++) {
    const m = next[k];
    path[d1 + depth] = m;
    const r = searchPhase2(
      depth + 1,
      togo - 1,
      urftodlfMove[c1 * 18 + m],
      urtodfMove[c2 * 18 + m],
      slicePermMove[perm * 18 + m],
      PARITY_MOVE[parity * 18 + m],
      (m / 3) | 0,
      d1,
    );
    if (r >= 0) return r;
    if (stopSearch || attemptAbort) return -1;
  }
  return -1;
}

const replayState = freshState();

// The scrambled cube being solved: phase-1 moves must be replayed from it,
// not from the solved cube, to get the phase-2 coordinates.
let solveStart: Cubie | null = null;

function copyState(dst: Cubie, src: Cubie): void {
  for (let i = 0; i < 8; i++) {
    dst.cp[i] = src.cp[i];
    dst.co[i] = src.co[i];
  }
  for (let i = 0; i < 12; i++) {
    dst.ep[i] = src.ep[i];
    dst.eo[i] = src.eo[i];
  }
}

// Try to finish a phase-1 solution of length d1: replay its moves to get
// the phase-2 coordinates, then search phase 2 from its shortest possible
// length upward, keeping the best total found.
function tryPhase2(d1: number): void {
  foundThisLevel++;
  // A phase-1 solution ending in a phase-2 move is the same solution with
  // that move counted in phase 2 instead, so skip it: the shorter phase-1
  // version covers it.
  if (d1 === 0 || !IN_MOVES2[path[d1 - 1]]) {
    copyState(replayState, solveStart!);
    for (let i = 0; i < d1; i++) applyMove(replayState, path[i]);
    const c1 = getURFtoDLF(replayState);
    const c2 = getURtoDF(replayState);
    const perm = getFRtoBR(replayState) % 24;
    const par = cornerParity(replayState);
    const lastFace = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    attemptStart = spent;
    attemptAbort = false;
    const d2min = dist2(c1, c2, perm, par);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      const r = searchPhase2(0, d2, c1, c2, perm, par, lastFace, d1);
      if (stopSearch || attemptAbort) return;
      if (r >= 0) {
        best = Array.from(path.subarray(0, d1 + r));
        bestLen = d1 + r;
        bestD1 = d1;
        if (bestLen <= EARLY_STOP) stopSearch = true;
        return;
      }
    }
  }
}

// Phase 1: iterative-deepening search to the subgroup, enumerating up to
// K1 solutions at this depth and trying phase 2 on each.
function dfs1(
  depth: number,
  togo: number,
  flip: number,
  twist: number,
  slice: number,
  lastFace: number,
): void {
  if (++spent > BUDGET) {
    stopSearch = true;
    return;
  }
  if (togo === 0) {
    if (dist1(flip, twist, slice) === 0) tryPhase2(depth);
    return;
  }
  if (dist1(flip, twist, slice) > togo) return;
  const next = NEXT1[lastFace];
  for (let k = 0; k < next.length; k++) {
    const m = next[k];
    path[depth] = m;
    dfs1(
      depth + 1,
      togo - 1,
      flipMove[flip * 18 + m],
      twistMove[twist * 18 + m],
      sliceMove[slice * 18 + m],
      (m / 3) | 0,
    );
    if (stopSearch || foundThisLevel >= k1Limit) return;
  }
}

// Solve one cube: the shortest solution the budget finds, or null.
function solveCube(st: Cubie): number[] | null {
  const flip0 = getFlip(st);
  const twist0 = getTwist(st);
  const slice0 = (getFRtoBR(st) / 24) | 0;
  solveStart = st;
  spent = 0;
  stopSearch = false;
  best = null;
  bestLen = 26;
  bestD1 = -1;
  k1Limit = K1;
  attemptCap = ATTEMPT_CAP;
  for (let d1 = 0; d1 <= MAX_D1 && d1 < bestLen && !stopSearch; d1++) {
    foundThisLevel = 0;
    dfs1(0, d1, flip0, twist0, slice0, 6);
  }
  // Polish pass: when the best solution is still longer than 18 moves
  // and budget is left, re-search the phase-1 depths around the best
  // solution with more phase-1 solutions and a larger phase-2 allowance.
  // The first solutions at each depth are tried again with the larger
  // allowance, which can rescue a phase-1 state whose phase-2 search was
  // cut off by the smaller cap.
  if (best !== null && bestLen > EARLY_STOP && !stopSearch && bestD1 >= 0) {
    k1Limit = POLISH_K1;
    attemptCap = POLISH_ATTEMPT_CAP;
    for (let d1 = bestD1; d1 <= bestD1 + 1 && d1 <= MAX_D1 && d1 < bestLen && !stopSearch; d1++) {
      foundThisLevel = 0;
      dfs1(0, d1, flip0, twist0, slice0, 6);
    }
  }
  return best;
}

// ---------------------------------------------------------------- driver

buildTables();

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  if (!/^i[0-9]+$/.test(id)) continue;
  const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = cubeFromFacelets(text);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), (moves ?? []).map(moveName).join(' ') + '\n');
}
