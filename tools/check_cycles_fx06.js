#!/usr/bin/env node
/*
 * check_cycles_fx06.js - mechanical cycle re-derivation for oliv3_ProcessTick
 *
 * Reads the assembler listing produced by asm6809 (main_pcm_loop_fx06.lst),
 * extracts every instruction of the ProcessTick routine, builds its control
 * flow graph and enumerates *every* path from the entry label to the final
 * RTS. Each path's 6809 cycle count is summed from the opcodes and addressing
 * modes that are actually in the listing - nothing is hand counted.
 *
 * Why this exists
 * ---------------
 * ProcessTick is the only code that runs at a tick boundary (it is never
 * reached from inside the sample loop), so its duration is pure overhead that
 * delays the next row. Every path must cost exactly the same number of cycles;
 * only then is the tick cost a constant the exporter can fold into its C_ROW
 * calibration (see thomsonBin2ch1pcmFx.cpp, calcSamplesPerRow).
 *
 * Usage:
 *   node tools/check_cycles_fx06.js [--lst <file>] [--entry <label>]
 *                                   [--expect <cycles>] [--verbose]
 *
 * Defaults: --lst main_pcm_loop_fx06.lst --entry oliv3_ProcessTick
 *           --expect 311
 *
 * Exit code 0 -> every path costs exactly --expect.
 * Exit code 1 -> mismatch, or the listing could not be parsed unambiguously.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// 6809 cycle table.
//
// Indexed timing is a base value (the "no offset" / "constant 5-bit offset"
// form, which is what ",X" and "n,X" with |n| <= 15 use) plus the extra
// returned by indexedExtra(). Sources: MC6809E datasheet timing tables.
// ---------------------------------------------------------------------------
const CYCLES = {
  LDA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  LDB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  LDD: { imm: 3, dir: 5, idx: 5, ext: 6 },
  LDX: { imm: 3, dir: 6, idx: 6, ext: 7 },
  LDY: { imm: 4, dir: 6, idx: 6, ext: 7 },
  LDU: { imm: 4, dir: 6, idx: 6, ext: 7 },
  LDS: { imm: 4, dir: 6, idx: 6, ext: 7 },

  STA: { dir: 4, idx: 4, ext: 5 },
  STB: { dir: 4, idx: 4, ext: 5 },
  STD: { dir: 5, idx: 5, ext: 6 },
  STX: { dir: 6, idx: 6, ext: 7 },
  STY: { dir: 6, idx: 6, ext: 7 },

  ADDA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ADDB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ADCA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ADCB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ADDD: { imm: 4, dir: 6, idx: 6, ext: 7 },
  SUBA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  SUBB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  SBCA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  SBCB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  SUBD: { imm: 4, dir: 6, idx: 6, ext: 7 },
  CMPA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  CMPB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  CMPD: { imm: 4, dir: 6, idx: 6, ext: 7 },
  CMPX: { imm: 4, dir: 6, idx: 6, ext: 7 },
  CMPY: { imm: 5, dir: 6, idx: 6, ext: 7 },
  CMPU: { imm: 5, dir: 6, idx: 6, ext: 7 },
  CMPS: { imm: 5, dir: 6, idx: 6, ext: 7 },
  ANDA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ANDB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ORA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ORB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  EORA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  EORB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  BITA: { imm: 2, dir: 4, idx: 4, ext: 5 },
  BITB: { imm: 2, dir: 4, idx: 4, ext: 5 },
  ANDCC: { imm: 1 },
  ORCC: { imm: 1 },

  INC: { dir: 6, idx: 6, ext: 7 },
  DEC: { dir: 6, idx: 6, ext: 7 },
  TST: { dir: 6, idx: 6, ext: 7 },
  CLR: { dir: 6, idx: 6, ext: 7 },
  NEG: { dir: 6, idx: 6, ext: 7 },
  COM: { dir: 6, idx: 6, ext: 7 },

  JMP: { dir: 3, idx: 3, ext: 4 },
  JSR: { dir: 7, idx: 7, ext: 8 },

  NOP: { inh: 2 },
  RTS: { inh: 5 },
  RTI: { inh: 6 },
  SWI: { inh: 19 },
  SWI2: { inh: 20 },
  SWI3: { inh: 20 },
  SYNC: { inh: 4 },
  SEX: { inh: 2 },
  MUL: { inh: 11 },
  ABX: { inh: 3 },
  DAA: { inh: 2 },
  TFR: { inh: 6 },
  EXG: { inh: 8 },

  LSRA: { inh: 2 }, LSLA: { inh: 2 }, LSRB: { inh: 2 }, LSLB: { inh: 2 },
  ASRA: { inh: 2 }, ASLA: { inh: 2 }, ASRB: { inh: 2 }, ASLB: { inh: 2 },
  RORA: { inh: 2 }, ROLA: { inh: 2 }, RORB: { inh: 2 }, ROLB: { inh: 2 },
  DECA: { inh: 2 }, DECB: { inh: 2 }, INCA: { inh: 2 }, INCB: { inh: 2 },
  NEGA: { inh: 2 }, NEGB: { inh: 2 }, COMA: { inh: 2 }, COMB: { inh: 2 },
  CLRA: { inh: 2 }, CLRB: { inh: 2 }, TSTA: { inh: 2 }, TSTB: { inh: 2 },

  BRA: { rel: 3 }, BRN: { rel: 3 }, BSR: { rel: 7 },
  BEQ: { rel: 3 }, BNE: { rel: 3 },
  BCC: { rel: 3 }, BCS: { rel: 3 }, BHS: { rel: 3 }, BLO: { rel: 3 },
  BHI: { rel: 3 }, BLS: { rel: 3 }, BMI: { rel: 3 }, BPL: { rel: 3 },
  BVC: { rel: 3 }, BVS: { rel: 3 },
  LBRA: { rel: 5 }, LBSR: { rel: 9 },
  LBEQ: { rel: 5 }, LBNE: { rel: 5 },
  LBCC: { rel: 5 }, LBCS: { rel: 5 }, LBHS: { rel: 5 }, LBLO: { rel: 5 },
  LBHI: { rel: 5 }, LBLS: { rel: 5 }, LBMI: { rel: 5 }, LBPL: { rel: 5 },
  LBVC: { rel: 5 }, LBVS: { rel: 5 },

  // Push/pull: 5 cycles + one cycle per BYTE transferred (see pushPullBytes).
  // The byte count, not the register count, is what the CPU charges: X, Y, U
  // and D are two bytes each, so PSHS X,Y,U costs 5+6 = 11 cycles, not 8.
  PSHS: { inh: 5 }, PULS: { inh: 5 }, PSHU: { inh: 5 }, PULU: { inh: 5 },
};

const PUSH_PULL = { PSHS: true, PULS: true, PSHU: true, PULU: true };

// Register widths for the push/pull byte count.
const REG_BYTES = {
  A: 1, B: 1, D: 2, X: 2, Y: 2, U: 2, S: 2, PC: 2, CC: 1, DP: 1,
};

// PSHS/PULS cost is 5 + bytes transferred.  Returns {bytes} or {error}.
function pushPullBytes(mnemonic, operand) {
  const op = operand.trim();
  if (op === '') {
    return { error: `${mnemonic} needs a register list` };
  }
  const regs = op.split(',').map((s) => s.trim());
  let bytes = 0;
  const seen = new Set();
  for (const r of regs) {
    if (r === '') return { error: `${mnemonic} with an empty register in "${operand}"` };
    const up = r.toUpperCase();
    const w = REG_BYTES[up];
    if (w === undefined) return { error: `${mnemonic}: unknown register "${r}"` };
    if (seen.has(up)) return { error: `${mnemonic}: duplicate register "${r}"` };
    if (up === 'D' && (seen.has('A') || seen.has('B'))) {
      return { error: `${mnemonic}: D cannot be mixed with A/B` };
    }
    if ((up === 'A' || up === 'B') && seen.has('D')) {
      return { error: `${mnemonic}: A/B cannot be mixed with D` };
    }
    seen.add(up);
    bytes += w;
  }
  return { bytes };
}
const LEA = { LEAX: true, LEAY: true, LEAS: true, LEAU: true };
const REG_ONLY = { TFR: true, EXG: true };

// ---------------------------------------------------------------------------
// Operand classification
// ---------------------------------------------------------------------------
function stripComment(text) {
  const i = text.indexOf(';');
  return (i >= 0 ? text.slice(0, i) : text).trim();
}

function addressingMode(mnemonic, operand) {
  const spec = CYCLES[mnemonic];
  if (!spec) return null;

  if (spec.rel !== undefined) return 'rel';
  if (REG_ONLY[mnemonic] || PUSH_PULL[mnemonic]) return 'inh';
  if (LEA[mnemonic]) return 'idx';

  const op = operand.trim();
  if (spec.inh !== undefined && op === '') return 'inh';
  if (op === '') return spec.inh !== undefined ? 'inh' : null;
  if (op.startsWith('#')) return 'imm';
  if (op.startsWith('<')) return 'dir';
  if (op.startsWith('>')) return 'ext';
  if (op.includes('[') || op.includes(',')) return 'idx';
  // a bare symbol assembles to extended (absolute) addressing
  return 'ext';
}

function indexedExtra(operand) {
  const op = operand.trim();
  if (op.includes('[')) return 3; // indirect postbyte

  const parts = op.replace(/[[\]]/g, '').split(',').map((s) => s.trim());
  if (parts.length !== 2) return null;

  const offset = parts[0];
  const reg = parts[1];

  if (/^[ABD]$/.test(offset)) return 1;   // accumulator offset: A,X  B,X  D,X
  if (offset === '') {
    if (reg.startsWith('-')) return 1;    // ,-R
    if (reg.endsWith('++')) return 2;     // ,R++
    if (reg.endsWith('+')) return 1;      // ,R+
    return 0;                             // ,R
  }

  const v = Number(offset);
  if (!Number.isFinite(v)) return null;
  if (v >= -16 && v <= 15) return 0;      // 5-bit constant offset
  if (v >= -128 && v <= 127) return 1;    // 8-bit constant offset
  return 2;                               // 16-bit constant offset
}

function instructionCycles(mnemonic, operand) {
  const spec = CYCLES[mnemonic];
  if (!spec) return { error: `unknown mnemonic ${mnemonic}` };

  const mode = addressingMode(mnemonic, operand);
  if (mode === null) return { error: `cannot classify operand "${operand}" for ${mnemonic}` };

  if (mode === 'rel') return { cycles: spec.rel, mode };
  if (mode === 'inh') {
    if (PUSH_PULL[mnemonic]) {
      const b = pushPullBytes(mnemonic, operand);
      if (b.error) return { error: b.error };
      return { cycles: 5 + b.bytes, mode };
    }
    if (spec.inh === undefined) return { error: `${mnemonic} is not an inherent instruction` };
    return { cycles: spec.inh, mode };
  }
  if (mode === 'imm') {
    if (spec.imm === undefined) return { error: `${mnemonic} has no immediate form` };
    return { cycles: spec.imm, mode };
  }
  if (mode === 'dir') {
    if (spec.dir === undefined) return { error: `${mnemonic} has no direct form` };
    return { cycles: spec.dir, mode };
  }
  if (mode === 'ext') {
    if (spec.ext === undefined) return { error: `${mnemonic} has no extended form` };
    return { cycles: spec.ext, mode };
  }
  if (spec.idx === undefined) return { error: `${mnemonic} has no indexed form` };
  const extra = indexedExtra(operand);
  if (extra === null) return { error: `cannot price indexed operand "${operand}" for ${mnemonic}` };
  return { cycles: spec.idx + extra, mode: 'idx' };
}

// ---------------------------------------------------------------------------
// Self-test of the timing table itself.
//
// The pad blocks in oliv3_ProcessTick are built out of PSHS/PULS pairs, so an
// off-by-N in the push/pull cost silently re-bases every pad decision.  These
// assertions pin the values that the pads rely on to the MC6809 rule
// "5 cycles + 1 per byte", using cases whose cost is independently known.
// They run on every invocation, before the listing is even opened.
// ---------------------------------------------------------------------------
function selfTest() {
  const cases = [
    ['NOP', '', 2],
    ['RTS', '', 5],
    ['MUL', '', 11],
    ['TFR', 'D,X', 6],
    ['LDA', '<$30', 4],
    ['LDA', ',X', 4],
    ['LDA', 'B,X', 5],
    ['LDD', ',X', 5],
    ['LDD', '>$8000', 6],
    ['PSHS', 'A', 6],
    ['PSHS', 'D', 7],
    ['PSHS', 'X', 7],
    ['PSHS', 'X,Y,U', 11],
    ['PULS', 'X,Y,U', 11],
    ['PULS', 'A,B,CC', 8],
    ['PSHU', 'Y,U', 9],
  ];
  const bad = [];
  for (const [m, o, want] of cases) {
    const got = instructionCycles(m, o);
    if (got.error) bad.push(`${m} ${o}: ${got.error}`);
    else if (got.cycles !== want) bad.push(`${m} ${o}: ${got.cycles} != ${want}`);
  }
  if (bad.length) {
    console.error('SELF-TEST FAIL (cycle table):');
    for (const b of bad) console.error('  ' + b);
    return false;
  }
  console.log('self-test: cycle table ok, PSHS X,Y,U = PULS X,Y,U = 11 cycles');
  return true;
}

// ---------------------------------------------------------------------------
// Listing parser
// ---------------------------------------------------------------------------
// asm6809 emits one line per source line, shaped as
//   "235C 969A                     LDA     <oliv3_fxType0"
//   "235C                  oliv3_ProcessTick:"
// i.e. 4-hex-digit address, the assembled bytes as a contiguous run of hex
// digits, then (optionally) the mnemonic and operand.
function parseListing(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const instructions = [];
  const labels = new Map();

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([0-9A-Fa-f]{4})(.*)$/);
    if (!m) continue;

    const addr = parseInt(m[1], 16);
    let rest = m[2].replace(/^\s+/, '');

    let bytes = '';
    const bm = rest.match(/^(?:[0-9A-Fa-f]{2})+(?=\s|$)/);
    if (bm) {
      bytes = bm[0];
      rest = rest.slice(bm[0].length).replace(/^\s+/, '');
    }

    const text = stripComment(rest);
    if (text === '') continue;

    const labelMatch = text.match(/^([A-Za-z_.][A-Za-z0-9_.]*):$/);
    if (labelMatch) {
      labels.set(labelMatch[1], addr);
      continue;
    }

    const im = text.match(/^([A-Za-z][A-Za-z0-9_]*)\s*(.*)$/);
    if (!im) continue;
    const mnemonic = im[1].toUpperCase();
    const operand = im[2].trim();

    if (!CYCLES[mnemonic] && !PUSH_PULL[mnemonic] && !LEA[mnemonic]) continue;

    // Do not trust bytes.length: a listing line can legitimately carry no
    // bytes (should not happen for an instruction). Fail loudly instead.
    if (bytes.length === 0 || bytes.length % 2 !== 0) {
      instructions.push({ addr, len: null, mnemonic, operand, lstLine: i + 1 });
      continue;
    }

    instructions.push({
      addr,
      len: bytes.length / 2,
      mnemonic,
      operand,
      lstLine: i + 1,
    });
  }

  // Fill in next-instruction addresses from the address sequence itself; this
  // is more faithful than trusting the byte count and it also catches
  // instructions the parser failed to recognise (an address gap).
  for (let i = 0; i < instructions.length; i++) {
    const cur = instructions[i];
    if (i + 1 < instructions.length) {
      cur.nextAddr = instructions[i + 1].addr;
    } else {
      cur.nextAddr = null;
    }
  }

  return { instructions, labels };
}

// ---------------------------------------------------------------------------
// Control flow graph (built lazily: only instructions reachable from the entry
// label are ever priced, so branches elsewhere in the binary cannot make the
// check fail for unrelated reasons).
// ---------------------------------------------------------------------------
function isBranch(mnemonic) {
  const s = CYCLES[mnemonic];
  return s !== undefined && s.rel !== undefined;
}

function isUnconditional(mnemonic) {
  return mnemonic === 'BRA' || mnemonic === 'LBRA' || mnemonic === 'JMP';
}

function isTerminal(mnemonic) {
  return mnemonic === 'RTS' || mnemonic === 'RTI';
}

function makeGraph(instructions, labels, errors) {
  const indexByAddr = new Map();
  instructions.forEach((ins, i) => {
    if (!indexByAddr.has(ins.addr)) indexByAddr.set(ins.addr, i);
  });

  const cache = new Map();

  function resolveTarget(ins) {
    const op = ins.operand.trim();
    if (labels.has(op)) return labels.get(op);
    if (/^[0-9]+$/.test(op)) return Number(op);
    return null;
  }

  function successorsOf(i) {
    if (cache.has(i)) return cache.get(i);

    const ins = instructions[i];
    const out = [];

    if (isTerminal(ins.mnemonic)) {
      cache.set(i, out);
      return out;
    }

    if (isBranch(ins.mnemonic)) {
      const target = resolveTarget(ins);
      if (target === null) {
        errors.push(`line ${ins.lstLine}: cannot resolve branch target "${ins.operand}"`);
      } else if (!indexByAddr.has(target)) {
        errors.push(`line ${ins.lstLine}: branch target 0x${target.toString(16)} is not an instruction in the listing`);
      } else {
        out.push(indexByAddr.get(target));
      }
      if (!isUnconditional(ins.mnemonic) && !/^BSR$/.test(ins.mnemonic)) {
        if (i + 1 >= instructions.length) {
          errors.push(`line ${ins.lstLine}: conditional branch at the end of the listing`);
        } else {
          out.push(i + 1);
        }
      }
    } else {
      // JSR/BSR are straight-line edges: the callee's internal paths happen
      // outside ProcessTick and its full cost is already in the cycle table.
      if (i + 1 >= instructions.length) {
        errors.push(`line ${ins.lstLine}: instruction falls off the end of the listing`);
      } else {
        const next = instructions[i + 1];
        if (ins.len !== null && next.addr !== ins.addr + ins.len) {
          errors.push(
            `line ${ins.lstLine}: address gap after ${ins.mnemonic} (0x${ins.addr.toString(16)} + ${ins.len} != 0x${next.addr.toString(16)}) - a directive or unknown opcode sits in the fall-through path`
          );
        }
        out.push(i + 1);
      }
    }

    cache.set(i, out);
    return out;
  }

  return { indexByAddr, successorsOf };
}

function enumeratePaths(graph, instructions, entryIndex, errors) {
  const paths = [];
  const MAX_PATHS = 200000;

  const stack = [{ node: entryIndex, cost: 0, trail: [] }];

  while (stack.length) {
    const { node, cost, trail } = stack.pop();
    const ins = instructions[node];
    const priced = instructionCycles(ins.mnemonic, ins.operand);

    if (priced.error) {
      errors.push(`line ${ins.lstLine}: ${priced.error}`);
      continue;
    }

    const total = cost + priced.cycles;
    const nextTrail = trail.concat([`${ins.mnemonic}${ins.operand ? ' ' + ins.operand : ''}`]);
    const outs = graph.successorsOf(node);

    if (outs.length === 0) {
      if (!isTerminal(ins.mnemonic)) {
        errors.push(`line ${ins.lstLine}: path ends on ${ins.mnemonic} without RTS`);
        continue;
      }
      paths.push({ cost: total, trail: nextTrail });
      if (paths.length > MAX_PATHS) {
        errors.push(`more than ${MAX_PATHS} paths - refusing to continue`);
        return paths;
      }
      continue;
    }

    for (const next of outs) {
      stack.push({ node: next, cost: total, trail: nextTrail });
    }
  }

  return paths;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const USAGE =
  'usage: node tools/check_cycles_fx06.js [--lst <file>] [--entry <label>] [--expect <n>] [--verbose]';

function main() {
  const argv = process.argv.slice(2);
  const opt = {
    lst: 'main_pcm_loop_fx06.lst',
    entry: 'oliv3_ProcessTick',
    expect: 311,
    verbose: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lst') opt.lst = argv[++i];
    else if (a === '--entry') opt.entry = argv[++i];
    else if (a === '--expect') opt.expect = Number(argv[++i]);
    else if (a === '--verbose' || a === '-v') opt.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`unknown argument: ${a}\n${USAGE}`);
      return 1;
    }
  }

  if (!Number.isFinite(opt.expect)) {
    console.error('--expect must be a number');
    return 1;
  }

  const lstPath = path.resolve(process.cwd(), opt.lst);
  if (!fs.existsSync(lstPath)) {
    console.error(`listing not found: ${lstPath}`);
    console.error('build it first: asm6809 main_pcm_loop_fx06.asm -o main_pcm_loop_fx06.bin -l main_pcm_loop_fx06.lst');
    return 1;
  }

  const errors = [];
  if (!selfTest()) return 1;

  const { instructions, labels } = parseListing(lstPath);

  if (instructions.length === 0) {
    console.error(`no instructions parsed from ${lstPath}`);
    return 1;
  }

  const entryAddr = labels.get(opt.entry);
  if (entryAddr === undefined) {
    console.error(`entry label "${opt.entry}" not found in ${opt.lst}`);
    return 1;
  }

  const graph = makeGraph(instructions, labels, errors);
  const entryIndex = graph.indexByAddr.get(entryAddr);
  if (entryIndex === undefined) {
    console.error(`no instruction at entry label "${opt.entry}" (0x${entryAddr.toString(16)})`);
    return 1;
  }

  const paths = enumeratePaths(graph, instructions, entryIndex, errors);
  if (errors.length) {
    errors.forEach((e) => console.error('ERROR ' + e));
    return 1;
  }
  if (paths.length === 0) {
    console.error('no complete path from the entry label to an RTS was found');
    return 1;
  }

  // Number of distinct instructions actually executed by at least one path.
  const executed = new Set();
  for (const p of paths) for (const t of p.trail) executed.add(t);

  const byCost = new Map();
  for (const p of paths) {
    if (!byCost.has(p.cost)) byCost.set(p.cost, []);
    byCost.get(p.cost).push(p);
  }
  const costs = [...byCost.keys()].sort((a, b) => a - b);

  console.log(`listing : ${path.relative(process.cwd(), lstPath)}`);
  console.log(`routine : ${opt.entry} (0x${entryAddr.toString(16)})`);
  console.log(`paths   : ${paths.length} complete paths, ${executed.size} distinct instructions executed`);
  console.log('');
  console.log('  cycles   paths');
  console.log('  ------   -----');
  for (const c of costs) {
    console.log(`  ${String(c).padStart(6)}   ${String(byCost.get(c).length).padStart(5)}${c === opt.expect ? '   <- expected' : ''}`);
  }
  console.log('');

  if (opt.verbose) {
    console.log('path detail:');
    for (const p of paths) {
      console.log(`  ${String(p.cost).padStart(4)} | ${p.trail.join(' ; ')}`);
    }
    console.log('');
  }

  const bad = costs.filter((c) => c !== opt.expect);
  if (bad.length === 0) {
    console.log(`OK: every path through ${opt.entry} costs exactly ${opt.expect} cycles.`);
    return 0;
  }

  console.error(`FAIL: ${opt.entry} is not isochronous - expected ${opt.expect} cycles on every path.`);
  for (const c of bad) {
    const group = byCost.get(c);
    const sample = group[0];
    const delta = c > opt.expect ? `+${c - opt.expect}` : `${c - opt.expect}`;
    console.error(`  ${c} cycles (${delta}), ${group.length} path(s), e.g.:`);
    console.error(`    ${sample.trail.join(' ; ')}`);
  }
  return 1;
}

process.exit(main());
