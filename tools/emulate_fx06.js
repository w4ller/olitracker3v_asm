#!/usr/bin/env node
/*
 * emulate_fx06.js - behaviour check for the fx06 player, executed from the
 *                   assembled bytes (not from a model of the assembler).
 *
 * Why this exists
 * ---------------
 * tools/check_cycles_fx06.js proves that oliv3_ProcessTick is isochronous
 * (311 cycles on every path). It says nothing about what the routine *does*.
 * This tool loads main_pcm_loop_fx06.bin into a minimal 6809 interpreter,
 * runs the real machine code of oliv3_ProcessTick for every combination of
 * note / fxType / fxParam / arpPhase / freq that the tick stage can see, and
 * compares freq0/freq1/freq2w and arpPhase0/arpPhase1/arpPhase2w against a
 * reference model of the documented behaviour. It also re-counts the cycles of
 * every run and fails unless the routine took exactly 311.
 *
 * Three things are covered:
 *   * the tick stage  - oliv3_ProcessTick, entry to RTS, every path;
 *   * the fx decode   - the oliv3_NextRow snippets that rewrite (0x00, 0x00)
 *                       to FX_NONE (0x03), which is what keeps the arpeggio
 *                       stage away from a zero parameter.  The ch0/ch1 code and
 *                       the ch2 record parse are both exercised;
 *   * oliv3_NextRow   - the real record decode, driven with synthetic 6-byte
 *                       records: sample vs wavetable dispatch, the 0xFE and
 *                       legacy 0xFF keeps (pitch/phase/arp preserved, vol/ins
 *                       applied), 0x60 OFF, repeat holds and the
 *                       sample<->wavetable transitions.  It also reports the
 *                       measured cycle cost of NextRow per record type, which
 *                       is what the exporter's C_ROW placeholder stands for.
 *
 * Usage:
 *   node tools/emulate_fx06.js [--lst <file>] [--bin <file>] [--expect <n>]
 *                              [--tick-only] [--quiet]
 *
 * --tick-only skips the fx-decode and NextRow sections (negative control).
 *
 * Defaults: --lst main_pcm_loop_fx06.lst --bin main_pcm_loop_fx06.bin
 *           --expect 311
 *
 * Exit code 0 -> behaviour and cycle count match on every case.
 * Exit code 1 -> a mismatch, an unsupported opcode or an unparsable listing.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Listing: instructions (address + text) and labels
// ---------------------------------------------------------------------------
// asm6809 emits one line per source line, shaped as
//   "235C 969A                     LDA     <oliv3_fxType0"
//   "235C                  oliv3_ProcessTick:"
function stripComment(text) {
  const i = text.indexOf(';');
  return (i >= 0 ? text.slice(0, i) : text).trim();
}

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

    let text = stripComment(rest);
    if (text === '') continue;

    // "label:" may stand alone or be followed by the statement on the same
    // line ("oliv3_freqPtr:         RMB 2").
    const labelMatch = text.match(/^([A-Za-z_.][A-Za-z0-9_.]*):(.*)$/);
    if (labelMatch) {
      labels.set(labelMatch[1], addr);
      text = labelMatch[2].trim();
      if (text === '') continue;
    }

    const im = text.match(/^([A-Za-z][A-Za-z0-9_]*)\s*(.*)$/);
    if (!im) continue;
    if (bytes.length === 0 || bytes.length % 2 !== 0) continue;

    instructions.push({
      addr,
      len: bytes.length / 2,
      mnemonic: im[1].toUpperCase(),
      operand: im[2].trim(),
      lstLine: i + 1,
    });
  }

  return { instructions, labels };
}


// ---------------------------------------------------------------------------
// Minimal 6809 interpreter
//
// Only the opcodes used by the fx stage of this player are implemented; an
// unknown opcode is a hard error so the tool can never "pass" by ignoring an
// instruction. Registers/flags: A B X Y U S PC DP + N Z C (H and V are not
// tested by any path of the routine).
// ---------------------------------------------------------------------------
const DP_BASE = 0x30; // the player sets DP = $30 at init: LDA #$30 / TFR A,DP

// primary opcode -> instruction
const OPS = {
  0x12: { m: 'NOP', mode: 'inh', cy: 2 },
  0x39: { m: 'RTS', mode: 'inh', cy: 5 },
  0x3a: { m: 'ABX', mode: 'inh', cy: 3 },
  0x44: { m: 'LSRA', mode: 'inh', cy: 2 },
  0x4f: { m: 'CLRA', mode: 'inh', cy: 2 },
  0x58: { m: 'LSLB', mode: 'inh', cy: 2 },
  0x5d: { m: 'TSTB', mode: 'inh', cy: 2 },
  0x1f: { m: 'TFR', mode: 'inh', cy: 6 },
  0x0a: { m: 'DEC', mode: 'dir', cy: 6 },
  0x0c: { m: 'INC', mode: 'dir', cy: 6 },
  0x0d: { m: 'TST', mode: 'dir', cy: 6 },
  0x0f: { m: 'CLR', mode: 'dir', cy: 6 },

  0x30: { m: 'LEAX', mode: 'idx', cy: 5 },
  0x3d: { m: 'MUL', mode: 'inh', cy: 11 },
  0x49: { m: 'ROLA', mode: 'inh', cy: 2 },

  0x20: { m: 'BRA', mode: 'rel', cy: 3 },
  0x24: { m: 'BHS', mode: 'rel', cy: 3 },
  0x25: { m: 'BLO', mode: 'rel', cy: 3 },
  0x26: { m: 'BNE', mode: 'rel', cy: 3 },
  0x27: { m: 'BEQ', mode: 'rel', cy: 3 },

  0x81: { m: 'CMPA', mode: 'imm', cy: 2 },
  0x82: { m: 'SBCA', mode: 'imm', cy: 2 },
  0x83: { m: 'SUBD', mode: 'imm', cy: 4, w: 2 },
  0x84: { m: 'ANDA', mode: 'imm', cy: 2 },
  0x86: { m: 'LDA', mode: 'imm', cy: 2 },
  0x89: { m: 'ADCA', mode: 'imm', cy: 2 },
  0x8e: { m: 'LDX', mode: 'imm', cy: 3, w: 2 },
  0x96: { m: 'LDA', mode: 'dir', cy: 4 },
  0x97: { m: 'STA', mode: 'dir', cy: 4 },
  0x9b: { m: 'ADDA', mode: 'dir', cy: 4 },
  0x9d: { m: 'JSR', mode: 'dir', cy: 7 },
  0x9e: { m: 'LDX', mode: 'dir', cy: 6 },
  0x9f: { m: 'STX', mode: 'dir', cy: 6 },
  0xa3: { m: 'SUBD', mode: 'idx', cy: 6 },
  0xa6: { m: 'LDA', mode: 'idx', cy: 4 },
  0xae: { m: 'LDX', mode: 'idx', cy: 6 },
  0xbd: { m: 'JSR', mode: 'ext', cy: 9 },
  0xc1: { m: 'CMPB', mode: 'imm', cy: 2 },
  0xc3: { m: 'ADDD', mode: 'imm', cy: 4, w: 2 },
  0xc4: { m: 'ANDB', mode: 'imm', cy: 2 },
  0xc6: { m: 'LDB', mode: 'imm', cy: 2 },
  0xcb: { m: 'ADDB', mode: 'imm', cy: 2 },
  0xcc: { m: 'LDD', mode: 'imm', cy: 3, w: 2 },
  0xd0: { m: 'SUBB', mode: 'dir', cy: 4 },
  0xd3: { m: 'ADDD', mode: 'dir', cy: 6 },
  0xd6: { m: 'LDB', mode: 'dir', cy: 4 },
  0xd7: { m: 'STB', mode: 'dir', cy: 4 },
  0xdb: { m: 'ADDB', mode: 'dir', cy: 4 },
  0xdc: { m: 'LDD', mode: 'dir', cy: 5 },
  0xdd: { m: 'STD', mode: 'dir', cy: 5 },
  0xe6: { m: 'LDB', mode: 'idx', cy: 4 },
  0xec: { m: 'LDD', mode: 'idx', cy: 5 },
  0xf3: { m: 'ADDD', mode: 'ext', cy: 7 },
  0xfc: { m: 'LDD', mode: 'ext', cy: 6 },
  0xfd: { m: 'STD', mode: 'ext', cy: 6 },
};

// 0x10-prefixed (page 2) opcodes
const OPS10 = {
  0x26: { m: 'LBNE', mode: 'rel', cy: 5 },
  0x27: { m: 'LBEQ', mode: 'rel', cy: 5 },
  0x2b: { m: 'LBMI', mode: 'rel', cy: 5 },
  0x83: { m: 'CMPD', mode: 'imm', cy: 4, w: 2 },
  0xae: { m: 'LDY', mode: 'idx', cy: 6 },
};


class CPU {
  constructor(mem) {
    this.mem = mem;
    this.a = 0;
    this.b = 0;
    this.x = 0;
    this.y = 0;
    this.u = 0;
    this.s = 0;
    this.pc = 0;
    this.dp = DP_BASE;
    this.n = 0;
    this.z = 0;
    this.c = 0;
    this.cycles = 0;
    this.steps = 0;
    this.trace = [];
  }

  rd(addr) {
    return this.mem[addr & 0xffff];
  }

  wr(addr, value) {
    this.mem[addr & 0xffff] = value & 0xff;
  }

  rdw(addr) {
    return ((this.rd(addr) << 8) | this.rd(addr + 1)) & 0xffff;
  }

  wrw(addr, value) {
    this.wr(addr, (value >> 8) & 0xff);
    this.wr(addr + 1, value & 0xff);
  }

  nz8(v) {
    v &= 0xff;
    this.z = v === 0 ? 1 : 0;
    this.n = (v & 0x80) !== 0 ? 1 : 0;
    return v;
  }

  nz16(v) {
    v &= 0xffff;
    this.z = v === 0 ? 1 : 0;
    this.n = (v & 0x8000) !== 0 ? 1 : 0;
    return v;
  }

  // Resolve an indexed effective address; returns the extra cycles the
  // postbyte costs (accumulator offsets 1, 8-bit offset 1, 16-bit offset 2,
  // postincrement/predecrement 1..2).
  indexed() {
    const pb = this.rd(this.pc++);
    const regName = ['x', 'y', 'u', 's'][(pb >> 5) & 3];
    const base = this[regName];

    if ((pb & 0x80) === 0) {
      let off = pb & 0x1f; // 5-bit signed constant offset
      if (off & 0x10) off -= 0x20;
      return { addr: (base + off) & 0xffff, extra: 0 };
    }

    switch (pb & 0x1f) {
      case 0x00: // ,R+
        this[regName] = (base + 1) & 0xffff;
        return { addr: base, extra: 1 };
      case 0x01: // ,R++
        this[regName] = (base + 2) & 0xffff;
        return { addr: base, extra: 2 };
      case 0x02: // ,-R
        this[regName] = (base - 1) & 0xffff;
        return { addr: this[regName], extra: 1 };
      case 0x03: // ,--R
        this[regName] = (base - 2) & 0xffff;
        return { addr: this[regName], extra: 2 };
      case 0x04: // ,R
      case 0x0c:
        return { addr: base, extra: 0 };
      case 0x05: // B,R
        return { addr: (base + this.b) & 0xffff, extra: 1 };
      case 0x06: // A,R
        return { addr: (base + this.a) & 0xffff, extra: 1 };
      case 0x07: // D,R
        return { addr: (base + ((this.a << 8) | this.b)) & 0xffff, extra: 1 };
      case 0x08: {
        let off = this.rd(this.pc++);
        if (off & 0x80) off -= 0x100;
        return { addr: (base + off) & 0xffff, extra: 1 };
      }
      case 0x09: {
        const off = this.rdw(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        return { addr: (base + off) & 0xffff, extra: 2 };
      }
      default:
        throw new Error(
          `unsupported indexed postbyte 0x${pb.toString(16)} at 0x${(this.pc - 1).toString(16)}`
        );
    }
  }

  // Execute one instruction; returns its cycle cost.
  step() {
    const startPc = this.pc;
    let op = this.rd(this.pc++);
    let ins;

    if (op === 0x10) {
      op = this.rd(this.pc++);
      ins = OPS10[op];
    } else {
      ins = OPS[op];
    }
    if (!ins) throw new Error(`unsupported opcode 0x${op.toString(16)} at 0x${startPc.toString(16)}`);

    this.trace.push(startPc);

    let extra = 0;
    switch (ins.mode) {
      case 'inh':
      case 'rel':
        break;
      case 'imm':
        this.immAddr = this.pc;
        this.pc = (this.pc + (ins.w || 1)) & 0xffff;
        break;
      case 'dir':
        this.memAddr = ((this.dp << 8) | this.rd(this.pc++)) & 0xffff;
        break;
      case 'ext':
        this.memAddr = this.rdw(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        break;
      case 'idx': {
        const r = this.indexed();
        this.memAddr = r.addr;
        extra = r.extra;
        break;
      }
      default:
        throw new Error(`bad addressing mode ${ins.mode}`);
    }

    const byte = () =>
      ins.mode === 'imm' ? this.rd(this.immAddr) : this.rd(this.memAddr);
    const word = () =>
      ins.mode === 'imm'
        ? ((this.rd(this.immAddr) << 8) | this.rd(this.immAddr + 1)) & 0xffff
        : this.rdw(this.memAddr);

    switch (ins.m) {
      case 'NOP':
        break;
      case 'RTS':
        this.pc = this.rdw(this.s + 1);
        this.s = (this.s + 2) & 0xffff;
        break;
      case 'ABX':
        this.x = (this.x + this.b) & 0xffff;
        break;
      case 'LSRA':
        this.c = this.a & 1;
        this.a = this.nz8(this.a >> 1);
        break;
      case 'CLRA':
        this.a = this.nz8(0);
        break;
      case 'LSLB':
        this.c = (this.b & 0x80) !== 0 ? 1 : 0;
        this.b = this.nz8(this.b << 1);
        break;
      case 'TSTB':
        this.nz8(this.b);
        break;
      case 'ROLA': {
        const c = this.c;
        this.c = (this.a & 0x80) !== 0 ? 1 : 0;
        this.a = this.nz8(((this.a << 1) | c) & 0xff);
        break;
      }
      case 'MUL': {
        const p = this.a * this.b;
        this.a = (p >> 8) & 0xff;
        this.b = p & 0xff;
        this.c = (p & 0x80) !== 0 ? 1 : 0;
        this.nz16(p);
        break;
      }
      case 'LEAX':
        this.x = this.nz16(this.memAddr);
        break;
      case 'INC': {
        const v = this.nz8(this.rd(this.memAddr) + 1);
        this.wr(this.memAddr, v);
        break;
      }
      case 'DEC': {
        const v = this.nz8(this.rd(this.memAddr) - 1);
        this.wr(this.memAddr, v);
        break;
      }
      case 'CLR':
        this.wr(this.memAddr, this.nz8(0));
        break;
      case 'TST':
        this.nz8(this.rd(this.memAddr));
        break;
      case 'TFR': {
        const pb = this.rd(this.pc++);
        const src = TFR_CODES[pb >> 4];
        const dst = TFR_CODES[pb & 0x0f];
        if (!src || !dst) throw new Error(`bad TFR postbyte 0x${pb.toString(16)}`);
        this.assign(dst, this.readReg(src));
        break;
      }
      case 'LDA':
        this.a = this.nz8(byte());
        break;
      case 'LDB':
        this.b = this.nz8(byte());
        break;
      case 'LDD': {
        const v = word();
        this.a = (v >> 8) & 0xff;
        this.b = v & 0xff;
        this.nz16(v);
        break;
      }
      case 'LDX':
        this.x = this.nz16(word());
        break;
      case 'LDY':
        this.y = this.nz16(word());
        break;
      case 'STA':
        this.wr(this.memAddr, this.a);
        this.nz8(this.a);
        break;
      case 'STB':
        this.wr(this.memAddr, this.b);
        this.nz8(this.b);
        break;
      case 'STD': {
        const v = (this.a << 8) | this.b;
        this.wrw(this.memAddr, v);
        this.nz16(v);
        break;
      }
      case 'ADDA':
        this.addReg('a', byte(), false);
        break;
      case 'ADDB':
        this.addReg('b', byte(), false);
        break;
      case 'ADCA':
        this.addReg('a', byte(), true);
        break;
      case 'SUBB':
        this.subReg('b', byte(), false, false);
        break;
      case 'SBCA':
        this.subReg('a', byte(), true, false);
        break;
      case 'CMPA':
        this.subReg('a', byte(), false, true);
        break;
      case 'CMPB':
        this.subReg('b', byte(), false, true);
        break;
      case 'ANDA':
        this.a = this.nz8(this.a & byte());
        break;
      case 'ANDB':
        this.b = this.nz8(this.b & byte());
        break;
      case 'ADDD':
        this.addD(word());
        break;
      case 'SUBD':
        this.subD(word(), false);
        break;
      case 'CMPD':
        this.subD(word(), true);
        break;
      case 'JSR': {
        // Push the return address, then jump to the operand address.
        this.s = (this.s - 2) & 0xffff;
        this.wrw(this.s + 1, this.pc);
        this.pc = this.memAddr;
        break;
      }
      case 'STX':
        this.wrw(this.memAddr, this.x);
        this.nz16(this.x);
        break;
      case 'BRA':
        this.branch(true);
        break;
      case 'BEQ':
        this.branch(this.z === 1);
        break;
      case 'BNE':
        this.branch(this.z === 0);
        break;
      case 'BHS':
        this.branch(this.c === 0);
        break;
      case 'BLO':
        this.branch(this.c === 1);
        break;
      case 'LBNE':
        this.lbranch(this.z === 0);
        break;
      case 'LBEQ':
        this.lbranch(this.z === 1);
        break;
      case 'LBMI':
        this.lbranch(this.n === 1);
        break;
      default:
        throw new Error(`unimplemented instruction ${ins.m}`);
    }

    const cost = ins.cy + extra;
    this.cycles += cost;
    this.steps += 1;
    return cost;
  }

  branch(taken) {
    let off = this.rd(this.pc++);
    if (off & 0x80) off -= 0x100;
    if (taken) this.pc = (this.pc + off) & 0xffff;
  }

  lbranch(taken) {
    let off = this.rdw(this.pc);
    this.pc = (this.pc + 2) & 0xffff;
    if (off & 0x8000) off -= 0x10000;
    if (taken) this.pc = (this.pc + off) & 0xffff;
  }

  addD(value) {
    const d = ((this.a << 8) | this.b) + value;
    this.c = d > 0xffff ? 1 : 0;
    const r = this.nz16(d & 0xffff);
    this.a = (r >> 8) & 0xff;
    this.b = r & 0xff;
  }

  subD(value, compareOnly) {
    const d = (this.a << 8) | this.b;
    const diff = d - value;
    this.c = diff < 0 ? 1 : 0;
    const r = this.nz16(diff & 0xffff);
    if (!compareOnly) {
      this.a = (r >> 8) & 0xff;
      this.b = r & 0xff;
    }
  }

  addReg(name, value, withCarry) {
    const sum = this[name] + value + (withCarry ? this.c : 0);
    this.c = sum > 0xff ? 1 : 0;
    this[name] = this.nz8(sum);
  }

  subReg(name, value, withCarry, compareOnly) {
    const diff = this[name] - value - (withCarry ? this.c : 0);
    this.c = diff < 0 ? 1 : 0;
    const r = this.nz8(diff);
    if (!compareOnly) this[name] = r;
  }

  readReg(name) {
    switch (name) {
      case 'A':
        return this.a;
      case 'B':
        return this.b;
      case 'D':
        return (this.a << 8) | this.b;
      case 'X':
        return this.x;
      case 'Y':
        return this.y;
      case 'U':
        return this.u;
      case 'S':
        return this.s;
      case 'PC':
        return this.pc;
      case 'CC':
        return 0;
      default:
        throw new Error(`bad register ${name}`);
    }
  }

  assign(dst, value) {
    switch (dst) {
      case 'A':
        this.a = value & 0xff;
        break;
      case 'B':
        this.b = value & 0xff;
        break;
      case 'D':
        this.a = (value >> 8) & 0xff;
        this.b = value & 0xff;
        break;
      case 'X':
        this.x = value & 0xffff;
        break;
      case 'Y':
        this.y = value & 0xffff;
        break;
      case 'U':
        this.u = value & 0xffff;
        break;
      case 'S':
        this.s = value & 0xffff;
        break;
      default:
        throw new Error(`bad TFR destination ${dst}`);
    }
  }
}


// Register code table for TFR/EXG postbytes (D=0 X=1 Y=2 U=3 S=4 PC=5 CC=6 A=8 B=9).
const TFR_CODES = { 0: 'D', 1: 'X', 2: 'Y', 3: 'U', 4: 'S', 5: 'PC', 6: 'CC', 8: 'A', 9: 'B' };


// ---------------------------------------------------------------------------
// Reference model of the documented tick behaviour
// ---------------------------------------------------------------------------
// Derived from the comment block above oliv3_ProcessTick, not from the code:
//   fxType 0x00 -> arp: slot = tempNote + (0 | param>>4 | param&0x0F),
//                  saturated to 95, freq = freqTable[slot]; phase advances
//   fxType 0x01 -> freq += param
//   fxType 0x02 -> freq -= param
//   otherwise   -> freq unchanged
// The arp phase advances only on the arp path.
function refTick(state) {
  let freq = state.freq;
  let phase = state.arpPhase;

  if (state.fxType === 0x00) {
    const off = phase === 0 ? 0 : phase === 1 ? state.fxParam >> 4 : state.fxParam & 0x0f;
    let slot = state.tempNote + off;
    if (slot > 95) slot = 95;
    freq = state.freqTable[slot];
    phase = (phase + 1) % 3;
  } else if (state.fxType === 0x01) {
    freq = (freq + state.fxParam) & 0xffff;
  } else if (state.fxType === 0x02) {
    freq = (freq - state.fxParam) & 0xffff;
  }

  return { freq, phase };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
const FREQ_TABLE_ADDR = 0x4000; // scratch RAM above the image, outside the player
const STACK_TOP = 0x6ffe; // S for the RTS under test
const SENTINEL = 0x1234; // return address pushed for that RTS

function parseArgs(argv) {
  const opts = {
    lst: path.resolve(__dirname, '..', 'main_pcm_loop_fx06.lst'),
    bin: path.resolve(__dirname, '..', 'main_pcm_loop_fx06.bin'),
    expect: 311,
    quiet: false,
    tickOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lst') opts.lst = path.resolve(argv[++i]);
    else if (a === '--bin') opts.bin = path.resolve(argv[++i]);
    else if (a === '--expect') opts.expect = parseInt(argv[++i], 10);
    else if (a === '--tick-only') opts.tickOnly = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node tools/emulate_fx06.js [--lst f] [--bin f] [--expect n] [--quiet]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(opts.expect)) {
    console.error('--expect needs an integer');
    process.exit(2);
  }
  return opts;
}

function need(labels, name) {
  const v = labels.get(name);
  if (v === undefined) throw new Error(`label ${name} not found in the listing`);
  return v;
}

function hex(v, width) {
  return `$${v.toString(16).toUpperCase().padStart(width, '0')}`;
}

function hex8(v) {
  return hex(v & 0xff, 2);
}

function hex16(v) {
  return hex(v & 0xffff, 4);
}


function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { instructions, labels } = parseListing(opts.lst);
  const image = fs.readFileSync(opts.bin);
  const loadAddr = need(labels, 'oliv3_START');

  const mem = new Uint8Array(0x10000);
  for (let i = 0; i < image.length; i++) mem[(loadAddr + i) & 0xffff] = image[i];

  // A fake frequency table: value = $0100 + slot*$0101, so every entry is
  // distinct and neither zero nor $ffff can hide a bug.
  const freqTable = new Array(96);
  for (let slot = 0; slot < 96; slot++) {
    freqTable[slot] = (0x0100 + slot * 0x0101) & 0xffff;
    mem[FREQ_TABLE_ADDR + slot * 2] = (freqTable[slot] >> 8) & 0xff;
    mem[FREQ_TABLE_ADDR + slot * 2 + 1] = freqTable[slot] & 0xff;
  }

  const sym = {
    entry: need(labels, 'oliv3_ProcessTick'),
    freqPtr: need(labels, 'oliv3_freqPtr'),
    freq0: need(labels, 'oliv3_freq0'),
    freq1: need(labels, 'oliv3_freq1'),
    fxType0: need(labels, 'oliv3_fxType0'),
    fxType1: need(labels, 'oliv3_fxType1'),
    fxParam0: need(labels, 'oliv3_fxParam0'),
    fxParam1: need(labels, 'oliv3_fxParam1'),
    arpPhase0: need(labels, 'oliv3_arpPhase0'),
    arpPhase1: need(labels, 'oliv3_arpPhase1'),
    tempNote0: need(labels, 'oliv3_tempNote0'),
    tempNote1: need(labels, 'oliv3_tempNote1'),
    // channel 2 wavetable block
    freq2w: need(labels, 'oliv3_freq2w'),
    fxType2w: need(labels, 'oliv3_fxType2w'),
    fxParam2w: need(labels, 'oliv3_fxParam2w'),
    arpPhase2w: need(labels, 'oliv3_arpPhase2w'),
    tempNote2w: need(labels, 'oliv3_tempNote2w'),
    // oliv3_NextRow state (machine-code record tests)
    nextRow: need(labels, 'oliv3_NextRow'),
    phase2w: need(labels, 'oliv3_phase2w'),
    ch2Mode: need(labels, 'oliv3_ch2Mode'),
    waveBase2: need(labels, 'oliv3_waveBase2'),
    volBase2: need(labels, 'oliv3_volBase2'),
    sampleLen2: need(labels, 'oliv3_sampleLen2'),
    sampleBase2: need(labels, 'oliv3_sampleBase2'),
    freq2lo: need(labels, 'oliv3_freq2lo'),
    freq2hi: need(labels, 'oliv3_freq2hi'),
    tempNote2: need(labels, 'oliv3_tempNote2'),
    tempInst2: need(labels, 'oliv3_tempInst2'),
    tempVol2: need(labels, 'oliv3_tempVol2'),
    keepNote2w: need(labels, 'oliv3_keepNote2w'),
    keepNote0: need(labels, 'oliv3_keepNote0'),
    keepNote1: need(labels, 'oliv3_keepNote1'),
    repeatCnt0: need(labels, 'oliv3_repeatCnt0'),
    repeatCnt1: need(labels, 'oliv3_repeatCnt1'),
    repeatCnt2: need(labels, 'oliv3_repeatCnt2'),
    patternPtr0: need(labels, 'oliv3_patternPtr0'),
    patternPtr1: need(labels, 'oliv3_patternPtr1'),
    patternPtr2: need(labels, 'oliv3_patternPtr2'),
    rowRemain: need(labels, 'oliv3_rowRemain'),
    currentRow: need(labels, 'oliv3_currentRow'),
    tempoEventsLeft: need(labels, 'oliv3_tempoEventsLeft'),
    volPtr: need(labels, 'oliv3_volPtr'),
    pcmFreqPtr: need(labels, 'oliv3_pcmFreqPtr'),
    sampleDirPtr: need(labels, 'oliv3_sampleDirPtr'),
    sampleDataPtr: need(labels, 'oliv3_sampleDataPtr'),
    waveTableAddrs: need(labels, 'oliv3_waveTableAddrs'),
  };

  // freqPtr holds a big-endian word: the routine does LDX <oliv3_freqPtr.
  mem[sym.freqPtr] = (FREQ_TABLE_ADDR >> 8) & 0xff;
  mem[sym.freqPtr + 1] = FREQ_TABLE_ADDR & 0xff;

  const cpu = new CPU(mem);
  const failures = [];
  let runs = 0;
  let cycleSummary = new Map();

  function runTick(ch0, ch1, ch2w) {
    // The RTS at the end of the routine returns into SENTINEL.
    mem[STACK_TOP + 1] = (SENTINEL >> 8) & 0xff;
    mem[STACK_TOP + 2] = SENTINEL & 0xff;

    mem[sym.fxType0] = ch0.fxType;
    mem[sym.fxParam0] = ch0.fxParam;
    mem[sym.arpPhase0] = ch0.arpPhase;
    mem[sym.tempNote0] = ch0.tempNote;
    mem[sym.freq0] = (ch0.freq >> 8) & 0xff;
    mem[sym.freq0 + 1] = ch0.freq & 0xff;

    mem[sym.fxType1] = ch1.fxType;
    mem[sym.fxParam1] = ch1.fxParam;
    mem[sym.arpPhase1] = ch1.arpPhase;
    mem[sym.tempNote1] = ch1.tempNote;
    mem[sym.freq1] = (ch1.freq >> 8) & 0xff;
    mem[sym.freq1 + 1] = ch1.freq & 0xff;

    mem[sym.fxType2w] = ch2w.fxType;
    mem[sym.fxParam2w] = ch2w.fxParam;
    mem[sym.arpPhase2w] = ch2w.arpPhase;
    mem[sym.tempNote2w] = ch2w.tempNote;
    mem[sym.freq2w] = (ch2w.freq >> 8) & 0xff;
    mem[sym.freq2w + 1] = ch2w.freq & 0xff;

    cpu.a = 0;
    cpu.b = 0;
    cpu.x = 0;
    cpu.y = 0;
    cpu.u = 0;
    cpu.s = STACK_TOP;
    cpu.dp = DP_BASE;
    cpu.n = 0;
    cpu.z = 0;
    cpu.c = 0;
    cpu.pc = sym.entry;
    cpu.cycles = 0;
    cpu.steps = 0;
    cpu.trace.length = 0;

    while (cpu.pc !== SENTINEL && cpu.steps < 1000) cpu.step();
    if (cpu.pc !== SENTINEL) throw new Error('runaway execution inside oliv3_ProcessTick');

    const got = {
      freq0: (mem[sym.freq0] << 8) | mem[sym.freq0 + 1],
      freq1: (mem[sym.freq1] << 8) | mem[sym.freq1 + 1],
      freq2w: (mem[sym.freq2w] << 8) | mem[sym.freq2w + 1],
      phase0: mem[sym.arpPhase0],
      phase1: mem[sym.arpPhase1],
      phase2w: mem[sym.arpPhase2w],
      cycles: cpu.cycles,
    };

    const want0 = refTick({ ...ch0, freqTable });
    const want1 = refTick({ ...ch1, freqTable });
    const want2w = refTick({ ...ch2w, freqTable });

    runs += 1;
    cycleSummary.set(got.cycles, (cycleSummary.get(got.cycles) || 0) + 1);

    const problems = [];
    if (got.freq0 !== want0.freq) problems.push(`freq0 ${hex16(got.freq0)} != ${hex16(want0.freq)}`);
    if (got.freq1 !== want1.freq) problems.push(`freq1 ${hex16(got.freq1)} != ${hex16(want1.freq)}`);
    if (got.freq2w !== want2w.freq) problems.push(`freq2w ${hex16(got.freq2w)} != ${hex16(want2w.freq)}`);
    if (got.phase0 !== want0.phase) problems.push(`arpPhase0 ${got.phase0} != ${want0.phase}`);
    if (got.phase1 !== want1.phase) problems.push(`arpPhase1 ${got.phase1} != ${want1.phase}`);
    if (got.phase2w !== want2w.phase) problems.push(`arpPhase2w ${got.phase2w} != ${want2w.phase}`);
    if (got.cycles !== opts.expect) problems.push(`${got.cycles} cycles, expected ${opts.expect}`);

    if (problems.length > 0) {
      failures.push({ ch0, ch1, ch2w, problems });
    }
  }

function describeChannel(c) {
  return `note ${hex8(c.tempNote)} type ${hex8(c.fxType)} param ${hex8(c.fxParam)} phase ${c.arpPhase} freq ${hex16(c.freq)}`;
}

  // ---- Case matrix --------------------------------------------------------
  // 0x5F is note 95, 0x60 (96) is the pause marker: NextRow never lets it
  // reach tempNote, but the saturation must still hold if it ever did.
  const NOTES = [0x00, 0x01, 0x02, 0x3c, 0x5e, 0x5f, 0x60];
  const PARAMS = [0x00, 0x01, 0x0f, 0x12, 0x7f, 0xf0, 0xff];
  const PHASES = [0, 1, 2];
  const TYPES = [0x00, 0x01, 0x02, 0x03];
  const FREQS = [0x0000, 0x0001, 0x1234, 0x7fff, 0x8000, 0xffff];

  const combos = [];
  for (const tempNote of NOTES)
    for (const fxType of TYPES)
      for (const fxParam of PARAMS)
        for (const arpPhase of PHASES)
          for (const freq of FREQS) combos.push({ tempNote, fxType, fxParam, arpPhase, freq });

  for (let i = 0; i < combos.length; i++) {
    runTick(combos[i], combos[i], combos[i]); // all three blocks in the same state
    runTick(combos[i], combos[(i * 7 + 13) % combos.length],
            combos[(i * 11 + 7) % combos.length]); // and mixed
  }

  // ---- fx decode: (0x00, 0x00) must be stored as FX_NONE ------------------
  // Executes the real oliv3_NextRow snippets.  For ch0/ch1 the run starts at
  // oliv3_noteDoneX, which loads tempInst, tempVol and then the
  // (fxType, fxParam) pair, so the pair load is the 5th instruction after the
  // label.  Channel 2 reads its pair in the record parse shared by both of its
  // paths, and oliv3_fxPair2 sits directly on that load (offset 0).
  // Execution stops at the oliv3_fxOkX label; the two stores that follow
  // commit the normalised pair.
  const addrToIndex = new Map();
  instructions.forEach((ins, idx) => addrToIndex.set(ins.addr, idx));

  const FX_DECODE_TARGETS = [
    {
      ch: '0', start: 'oliv3_noteDone0', fxOk: 'oliv3_fxOk0', loadOffset: 4,
      typeAddr: sym.fxType0, paramAddr: sym.fxParam0,
    },
    {
      ch: '1', start: 'oliv3_noteDone1', fxOk: 'oliv3_fxOk1', loadOffset: 4,
      typeAddr: sym.fxType1, paramAddr: sym.fxParam1,
    },
    {
      ch: '2w', start: 'oliv3_fxPair2', fxOk: 'oliv3_fxOk2w', loadOffset: 0,
      typeAddr: sym.fxType2w, paramAddr: sym.fxParam2w,
    },
  ];

  function checkFxNormalisation(t) {
    const startIdx = addrToIndex.get(need(labels, t.start));
    const fxOk = need(labels, t.fxOk);
    if (startIdx === undefined) throw new Error(`no instruction at ${t.start}`);

    const load = instructions[startIdx + t.loadOffset];
    if (!load || load.mnemonic !== 'LDB' || load.operand !== ',X+') {
      throw new Error(
        `${t.start}: expected the (fxType, fxParam) load ${t.loadOffset} instructions later, ` +
          `found ${load ? `${load.mnemonic} ${load.operand}` : 'nothing'}`
      );
    }

    const cases = [
      [0x00, 0x00],
      [0x01, 0x00],
      [0x02, 0x00],
      [0x03, 0x00],
      [0x00, 0x12],
      [0x00, 0xf0],
      [0x01, 0x05],
      [0x02, 0xff],
    ];

    const rows = [];
    for (const [fxType, fxParam] of cases) {
      mem[0x5000] = fxType; // fake pattern record
      mem[0x5001] = fxParam;

      cpu.a = 0;
      cpu.b = 0;
      cpu.x = 0x5000;
      cpu.y = 0;
      cpu.u = 0;
      cpu.s = STACK_TOP;
      cpu.dp = DP_BASE;
      cpu.n = 0;
      cpu.z = 0;
      cpu.c = 0;
      cpu.pc = load.addr;
      cpu.steps = 0;
      cpu.cycles = 0;
      cpu.trace.length = 0;

      while (cpu.pc !== fxOk && cpu.steps < 40) cpu.step();
      if (cpu.pc !== fxOk) {
        throw new Error(`fx decode ${t.ch}: did not reach ${t.fxOk}`);
      }

      cpu.step(); // STB <oliv3_fxTypeX
      cpu.step(); // STA <oliv3_fxParamX

      rows.push({
        ch: t.ch,
        inType: fxType,
        inParam: fxParam,
        outType: mem[t.typeAddr],
        outParam: mem[t.paramAddr],
      });
    }
    return rows;
  }

  const normRows = opts.tickOnly ? [] : FX_DECODE_TARGETS.flatMap(checkFxNormalisation);
  const normBad = normRows.filter(
    (r) =>
      r.outType !== (r.inType === 0x00 && r.inParam === 0x00 ? 0x03 : r.inType) ||
      r.outParam !== r.inParam
  );

  // ---- oliv3_NextRow: machine-code record tests ---------------------------
  // Isolated ProcessTick runs cannot see the record decode, which is where the
  // sample/wavetable/keep/OFF decisions are made.  These cases run the real
  // oliv3_NextRow against synthetic 6-byte records and assert the direct-page
  // state it leaves behind, including the rule that 0xFE/0xFF never reach
  // tempNote2w or index the frequency table.
  //
  // The scratch world lives above the image and outside the player's own RAM:
  //   0x4400 + i*0x20  waveTableAddrs[i]  (16 entries)
  //   0x4800..0x4984   pcmFreqPtr table   (97 entries * 4 bytes)
  //   0x4a00           sampleDirPtr       (2 entries * 6 bytes)
  //   0x4c00           sampleDataPtr
  //   0x5800           volPtr             (22 bytes per volume row)
  //   0x6000/0x6100/0x6200  the ch0/ch1/ch2 pattern records
  const NR_REC0 = 0x6000;
  const NR_REC1 = 0x6100;
  const NR_REC2 = 0x6200;
  const NR_WAVE = 0x4400;
  const NR_WAVE_STRIDE = 0x20;
  const NR_PCM_FREQ = 0x4800;
  const NR_SAMPLE_DIR = 0x4a00;
  const NR_SAMPLE_DATA = 0x4c00;
  const NR_VOL = 0x5800;
  const FX_NONE = 0x03;

  const nrFailures = [];
  const nrTiming = [];
  let nrRuns = 0;

  const wrWord = (addr, v) => {
    mem[addr] = (v >> 8) & 0xff;
    mem[addr + 1] = v & 0xff;
  };
  const rdWord = (addr) => (mem[addr] << 8) | mem[addr + 1];

  wrWord(sym.volPtr, NR_VOL);
  wrWord(sym.pcmFreqPtr, NR_PCM_FREQ);
  wrWord(sym.sampleDirPtr, NR_SAMPLE_DIR);
  wrWord(sym.sampleDataPtr, NR_SAMPLE_DATA);
  for (let i = 0; i < 16; i++) wrWord(sym.waveTableAddrs + i * 2, NR_WAVE + i * NR_WAVE_STRIDE);

  // pcmFreqPtr[n] = (0x0100+n, 0x0200+n): freq2lo/freq2hi are distinguishable.
  for (let n = 0; n < 97; n++) {
    wrWord(NR_PCM_FREQ + n * 4, 0x0100 + n);
    wrWord(NR_PCM_FREQ + n * 4 + 2, 0x0200 + n);
  }
  // directory 0: no loop (loopStart = $FFFF), 0x20 bytes at offset 0
  wrWord(NR_SAMPLE_DIR + 0, 0x0000);
  wrWord(NR_SAMPLE_DIR + 2, 0x0020);
  wrWord(NR_SAMPLE_DIR + 4, 0xffff);
  // directory 1: 0x10 bytes at offset 0x10, loopStart 0x20, End 0x40
  wrWord(NR_SAMPLE_DIR + 6, 0x0010);
  wrWord(NR_SAMPLE_DIR + 8, 0x0040);
  wrWord(NR_SAMPLE_DIR + 10, 0x0020);

  function writeRecord(base, rec) {
    for (let i = 0; i < 6; i++) mem[base + i] = rec[i];
  }

  function cpuResetAt(pc) {
    cpu.a = 0;
    cpu.b = 0;
    cpu.x = 0;
    cpu.y = 0;
    cpu.u = 0;
    cpu.s = STACK_TOP;
    cpu.dp = DP_BASE;
    cpu.n = 0;
    cpu.z = 0;
    cpu.c = 0;
    cpu.pc = pc;
    cpu.cycles = 0;
    cpu.steps = 0;
    cpu.trace.length = 0;
    mem[STACK_TOP + 1] = (SENTINEL >> 8) & 0xff;
    mem[STACK_TOP + 2] = SENTINEL & 0xff;
  }

  // Run oliv3_ProcessTick on the CURRENT direct-page state (no reseeding), so
  // the interaction between a record decode and the following ticks is tested.
  function runTickInPlace() {
    const freq2wBefore = rdWord(sym.freq2w);
    const arpPhaseBefore = mem[sym.arpPhase2w];
    cpuResetAt(sym.entry);
    while (cpu.pc !== SENTINEL && cpu.steps < 1000) cpu.step();
    if (cpu.pc !== SENTINEL) throw new Error('runaway execution inside oliv3_ProcessTick');
    return {
      cycles: cpu.cycles,
      freq2wBefore,
      freq2wAfter: rdWord(sym.freq2w),
      arpPhaseBefore,
      arpPhaseAfter: mem[sym.arpPhase2w],
    };
  }

  function runNextRow(o) {
    writeRecord(NR_REC0, o.ch0);
    writeRecord(NR_REC1, o.ch1);
    writeRecord(NR_REC2, o.ch2);

    wrWord(sym.patternPtr0, NR_REC0);
    wrWord(sym.patternPtr1, NR_REC1);
    wrWord(sym.patternPtr2, NR_REC2);
    mem[sym.repeatCnt0] = 0;
    mem[sym.repeatCnt1] = 0;
    mem[sym.repeatCnt2] = o.repeatCnt2 || 0;
    mem[sym.rowRemain] = 0x7f;
    wrWord(sym.currentRow, 0x0000);
    wrWord(sym.tempoEventsLeft, 0x0000);

    const pre = o.pre || {};
    mem[sym.ch2Mode] = pre.ch2Mode === undefined ? 0 : pre.ch2Mode;
    mem[sym.tempNote2w] = pre.tempNote2w === undefined ? 0 : pre.tempNote2w;
    mem[sym.arpPhase2w] = pre.arpPhase2w === undefined ? 0 : pre.arpPhase2w;
    mem[sym.keepNote2w] = pre.keepNote2w === undefined ? 0 : pre.keepNote2w;
    mem[sym.fxParam2w] = pre.fxParam2w === undefined ? 0 : pre.fxParam2w;
    mem[sym.fxType2w] = pre.fxType2w === undefined ? FX_NONE : pre.fxType2w;
    wrWord(sym.freq2w, pre.freq2w === undefined ? 0x1111 : pre.freq2w);
    wrWord(sym.phase2w, pre.phase2w === undefined ? 0x2222 : pre.phase2w);
    mem[sym.tempNote2] = pre.tempNote2 === undefined ? 0 : pre.tempNote2;
    wrWord(sym.waveBase2, pre.waveBase2 === undefined ? 0 : pre.waveBase2);
    mem[sym.keepNote0] = 0;
    mem[sym.keepNote1] = 0;

    cpuResetAt(sym.nextRow);
    while (cpu.pc !== SENTINEL && cpu.steps < 4000) cpu.step();
    if (cpu.pc !== SENTINEL) throw new Error('runaway execution inside oliv3_NextRow');
    nrRuns += 1;

    const snap = {
      cycles: cpu.cycles,
      tempNote2: mem[sym.tempNote2],
      tempInst2: mem[sym.tempInst2],
      tempVol2: mem[sym.tempVol2],
      tempNote2w: mem[sym.tempNote2w],
      freq2w: rdWord(sym.freq2w),
      phase2w: rdWord(sym.phase2w),
      arpPhase2w: mem[sym.arpPhase2w],
      keepNote2w: mem[sym.keepNote2w],
      fxType2w: mem[sym.fxType2w],
      fxParam2w: mem[sym.fxParam2w],
      ch2Mode: mem[sym.ch2Mode],
      waveBase2: rdWord(sym.waveBase2),
      volBase2: rdWord(sym.volBase2),
      sampleLen2: rdWord(sym.sampleLen2),
      sampleBase2: rdWord(sym.sampleBase2),
      freq2lo: rdWord(sym.freq2lo),
      freq2hi: rdWord(sym.freq2hi),
      repeatCnt2: mem[sym.repeatCnt2],
      keepNote0: mem[sym.keepNote0],
      keepNote1: mem[sym.keepNote1],
    };

    // Invariant: a keep sentinel must never become the arpeggio base, because
    // ProcessTick would then index freqPtr[0xFE*2] / freqPtr[0xFF*2].
    if (snap.tempNote2w > 96) {
      nrFailures.push({
        name: o.name,
        problems: [`tempNote2w ${hex8(snap.tempNote2w)} would index past the freq table`],
      });
    }
    nrTiming.push({ name: o.name, cycles: snap.cycles });
    return snap;
  }

  function nrCase(name, o, want) {
    const snap = runNextRow({ name, ...o });
    const problems = [];
    for (const [field, spec] of Object.entries(want)) {
      const got = snap[field];
      if (typeof spec === 'function') {
        if (!spec(got, snap)) problems.push(`${field} (${hex16(got)}) failed its predicate`);
      } else if (got !== spec) {
        problems.push(`${field} ${hex16(spec)} != ${hex16(got)}`);
      }
    }
    if (problems.length > 0) nrFailures.push({ name, problems });
    return snap;
  }

  // Run one ProcessTick on the state a record decode just produced.
  function nrTickCheck(name, want) {
    const t = runTickInPlace();
    const problems = [];
    if (want.freq2w !== undefined && t.freq2wAfter !== want.freq2w) {
      problems.push(`freq2w ${hex16(want.freq2w)} != ${hex16(t.freq2wAfter)}`);
    }
    if (want.arpPhase2w !== undefined && t.arpPhaseAfter !== want.arpPhase2w) {
      problems.push(`arpPhase2w ${want.arpPhase2w} != ${t.arpPhaseAfter}`);
    }
    if (t.cycles !== opts.expect) problems.push(`${t.cycles} cycles, expected ${opts.expect}`);
    if (problems.length > 0) nrFailures.push({ name, problems });
    return t;
  }

  if (!opts.tickOnly) {
    // ch0/ch1 carry a plain note so the channel 2 assertions stay isolated.
    const FILL = [0x05, 0x00, 0x00, 0x00, 0x00, 0x00];
    const base = { ch0: FILL, ch1: FILL };

    // 1. startup with a PCM sample record
    nrCase('ch2 sample note (startup)', {
      ...base, ch2: [0x05, 0x00, 0x00, 0x00, 0x12, 0x00],
      pre: { ch2Mode: 0, freq2w: 0x1111, phase2w: 0x2222 },
    }, {
      ch2Mode: 0, fxType2w: FX_NONE, fxParam2w: 0x12,
      tempNote2w: 0, freq2w: 0x1111, phase2w: 0x2222, arpPhase2w: 0,
      sampleBase2: NR_SAMPLE_DATA, sampleLen2: 0x0020,
      freq2lo: 0x0105, freq2hi: 0x0205,
    });

    // 2. ... and its fx pair must not leak into the wavetable stage
    runNextRow({
      name: 'ch2 sample note with an arp fx pair',
      ...base, ch2: [0x05, 0x00, 0x00, 0x00, 0x12, 0x00],
      pre: { ch2Mode: 0, freq2w: 0x1111, arpPhase2w: 2 },
    });
    nrTickCheck('ch2 sample note: wave fx stage inert on the following tick', {
      freq2w: 0x1111,
      arpPhase2w: 2,
    });

    // 3. sample -> wavetable note
    nrCase('ch2 sample -> wavetable note', {
      ...base, ch2: [0x0a, 0x82, 0x03, 0x01, 0x02, 0x00],
      pre: { ch2Mode: 0, freq2w: 0x1111, phase2w: 0x2222, arpPhase2w: 2 },
    }, {
      ch2Mode: 1, tempNote2w: 0x0a, keepNote2w: 0,
      freq2w: 0x0b0a, phase2w: 0x0000, arpPhase2w: 0,
      waveBase2: NR_WAVE + 2 * NR_WAVE_STRIDE, volBase2: NR_VOL + 3 * 22,
      fxType2w: 0x01, fxParam2w: 0x02,
    });
    nrTickCheck('ch2 wave note: slide-up applies on the next tick', {
      freq2w: 0x0b0c,
      arpPhase2w: 0,
    });

    // 4. wavetable note -> legacy 0xFF keep (pre-v0x06 ch2 records)
    nrCase('ch2 wavetable: legacy $FF keep', {
      ...base, ch2: [0xff, 0x83, 0x05, 0x00, 0x12, 0x00],
      pre: {
        ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234,
        arpPhase2w: 1, fxType2w: 0x01, fxParam2w: 0x02,
      },
    }, {
      ch2Mode: 1, tempNote2w: 0x0a, tempNote2: 0xff, keepNote2w: 1,
      freq2w: 0x0b0c, phase2w: 0x1234, arpPhase2w: 1,
      waveBase2: NR_WAVE + 3 * NR_WAVE_STRIDE, volBase2: NR_VOL + 5 * 22,
      fxType2w: 0x00, fxParam2w: 0x12,
    });
    nrTickCheck('ch2 $FF keep: arp advances from the preserved base', {
      freq2w: 0x0c0b,
      arpPhase2w: 2,
    });

    // 5. wavetable note -> 0xFE keep
    nrCase('ch2 wavetable: $FE keep', {
      ...base, ch2: [0xfe, 0x82, 0x09, 0x00, 0x00, 0x00],
      pre: {
        ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234,
        arpPhase2w: 1, fxType2w: 0x02, fxParam2w: 0x10,
      },
    }, {
      ch2Mode: 1, tempNote2w: 0x0a, tempNote2: 0xfe, keepNote2w: 1,
      freq2w: 0x0b0c, phase2w: 0x1234, arpPhase2w: 1,
      waveBase2: NR_WAVE + 2 * NR_WAVE_STRIDE, volBase2: NR_VOL + 9 * 22,
      fxType2w: FX_NONE, fxParam2w: 0x00,
    });

    // 6. keep with no live wavetable note: nothing may be operated on
    nrCase('ch2 wavetable: keep with no live note is ignored', {
      ...base, ch2: [0xfe, 0x82, 0x03, 0x00, 0x12, 0x00],
      pre: { ch2Mode: 0, freq2w: 0x1111, phase2w: 0x2222, arpPhase2w: 2, tempNote2w: 0 },
    }, {
      ch2Mode: 0, tempNote2w: 0, keepNote2w: 0,
      freq2w: 0x1111, phase2w: 0x2222, arpPhase2w: 2,
      fxType2w: FX_NONE, fxParam2w: 0x12,
      waveBase2: 0, volBase2: NR_VOL + 3 * 22,
    });
    nrTickCheck('ch2 dead keep: fx stage stays inert', { freq2w: 0x1111, arpPhase2w: 2 });

    // 7. wavetable -> PCM sample
    nrCase('ch2 wavetable -> PCM sample', {
      ...base, ch2: [0x07, 0x01, 0x02, 0x02, 0x10, 0x00],
      pre: {
        ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234,
        arpPhase2w: 1, fxType2w: 0x02, fxParam2w: 0x10,
      },
    }, {
      ch2Mode: 0, fxType2w: FX_NONE, fxParam2w: 0x10,
      tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234, arpPhase2w: 1,
      sampleBase2: NR_SAMPLE_DATA + 0x10, sampleLen2: 0x0040,
      freq2lo: 0x0107, freq2hi: 0x0207, volBase2: NR_VOL + 2 * 22,
    });
    nrTickCheck('ch2 sample after wavetable: fx stage inert', { freq2w: 0x0b0c, arpPhase2w: 1 });

    // 8. wavetable -> $60 OFF
    nrCase('ch2 wavetable -> $60 OFF', {
      ...base, ch2: [0x60, 0x82, 0x03, 0x00, 0x00, 0x00],
      pre: {
        ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234,
        arpPhase2w: 1, fxType2w: 0x01, fxParam2w: 0x02,
      },
    }, {
      ch2Mode: 0, fxType2w: FX_NONE,
      tempNote2w: 0x0a, freq2w: 0x0b0c, arpPhase2w: 1, sampleLen2: 0x0000,
    });
    nrTickCheck('ch2 OFF: fx stage inert', { freq2w: 0x0b0c, arpPhase2w: 1 });

    // 9. startup with OFF (sample path form of the same sentinel)
    nrCase('ch2 sample -> $60 OFF (startup)', {
      ...base, ch2: [0x60, 0x00, 0x00, 0x00, 0x00, 0x00],
      pre: { ch2Mode: 0, freq2w: 0x1111, phase2w: 0x2222, arpPhase2w: 0 },
    }, {
      ch2Mode: 0, fxType2w: FX_NONE, sampleLen2: 0x0000,
      tempNote2w: 0, freq2w: 0x1111, arpPhase2w: 0,
    });

    // 10. repeat hold: the record is not re-read at all
    nrCase('ch2 repeat hold does not re-read the record', {
      ...base, ch2: [0x0a, 0x82, 0x03, 0x00, 0x00, 0x00], repeatCnt2: 2,
      pre: {
        ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234,
        arpPhase2w: 1, fxType2w: 0x01, fxParam2w: 0x02,
      },
    }, {
      repeatCnt2: 1, ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, phase2w: 0x1234,
      arpPhase2w: 1, fxType2w: 0x01, fxParam2w: 0x02,
    });

    // 11. ch0/ch1 keep rows still decode (regression: the ch2 branch must not
    //     disturb the two original channels)
    nrCase('ch0/ch1 keep rows still decode', {
      ch0: [0xfe, 0x00, 0x00, 0x00, 0x00, 0x00],
      ch1: [0xfe, 0x00, 0x01, 0x00, 0x00, 0x00],
      ch2: [0x05, 0x00, 0x00, 0x00, 0x00, 0x00],
    }, { keepNote0: 1, keepNote1: 1, ch2Mode: 0 });

    // 12. $60 wins over note 96 on channel 2 (0x60 is the OFF sentinel there,
    //     so the "pause" note is only reachable on ch0/ch1)
    nrCase('ch2 $60 is OFF, not pause-note 96', {
      ...base, ch2: [0x60, 0x82, 0x00, 0x00, 0x00, 0x00],
      pre: { ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, arpPhase2w: 1 },
    }, {
      ch2Mode: 0, fxType2w: FX_NONE, tempNote2w: 0x0a, freq2w: 0x0b0c, sampleLen2: 0x0000,
    });
  }

  // ---- Report -------------------------------------------------------------
  if (!opts.quiet) {
    console.log(`binary    : ${path.basename(opts.bin)}, ${image.length} bytes at ${hex16(loadAddr)}`);
    console.log(`tick entry: oliv3_ProcessTick ${hex16(sym.entry)}`);
    console.log(`tick runs : ${runs}`);
    const cycles = [...cycleSummary.keys()].sort((a, b) => a - b);
    console.log(
      `cycles    : ${cycles.map((c) => `${c} (${cycleSummary.get(c)} runs)`).join(', ')}`
    );
    console.log('');
    console.log('fx decode inside oliv3_NextRow, stored (fxType, fxParam):');
    for (const r of normRows) {
      console.log(
        `  ch${r.ch} ${hex8(r.inType)},${hex8(r.inParam)} -> ${hex8(r.outType)},${hex8(r.outParam)}  ${
          normBad.includes(r) ? 'FAIL' : 'ok'
        }`
      );
    }
    console.log('');
    console.log(`oliv3_NextRow machine-code runs: ${nrRuns}`);
    for (const t of nrTiming) console.log(`  ${hex16(t.cycles)}  ${t.name}`);
    console.log('');
  }

  if (failures.length > 0) {
    console.error(`${failures.length} tick case(s) mismatch:`);
    for (const f of failures.slice(0, 15)) {
      console.error(`  ch0  ${describeChannel(f.ch0)}`);
      console.error(`  ch1  ${describeChannel(f.ch1)}`);
      console.error(`  ch2w ${describeChannel(f.ch2w)}`);
      for (const p of f.problems) console.error(`        ${p}`);
    }
    if (failures.length > 15) console.error(`  ... ${failures.length - 15} more`);
  }

  if (normBad.length > 0) {
    console.error(`${normBad.length} fx decode case(s) mismatch:`);
    for (const r of normBad) {
      console.error(
        `  ch${r.ch} ${hex8(r.inType)},${hex8(r.inParam)} -> ${hex8(r.outType)},${hex8(r.outParam)}`
      );
    }
  }

  if (nrFailures.length > 0) {
    console.error(`${nrFailures.length} oliv3_NextRow case(s) mismatch:`);
    for (const f of nrFailures) {
      console.error(`  ${f.name}`);
      for (const p of f.problems) console.error(`        ${p}`);
    }
  }

  const ok = failures.length === 0 && normBad.length === 0 && nrFailures.length === 0;
  if (ok) {
    console.log(`PASS  ${runs} tick runs, every path ${opts.expect} cycles, model match on all three fx blocks`);
    console.log('PASS  fx decode: (0x00, 0x00) stored as FX_NONE on ch0, ch1 and the ch2 wavetable path');
    if (!opts.tickOnly) {
      console.log(`PASS  ${nrRuns} oliv3_NextRow machine-code runs (sample/wavetable/keep/OFF)`);
    }
  } else {
    console.log('FAIL  see the messages above');
  }
  process.exit(ok ? 0 : 1);
}

main();
