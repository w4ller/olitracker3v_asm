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
 * Six things are covered:
 *   * the tick stage  - oliv3_ProcessTick, entry to RTS, every path;
 *   * the note space  - the tick seeded the way a record decode leaves it
 *                       (slidePtr/noteBase/arpOff already computed), so the
 *                       FINE_BASE..FINE_PMAX clamps, the PAUSE note 96 and the
 *                       arpeggio offsets are exercised on table addresses, not
 *                       on synthetic frequencies;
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
 *                       The arp<->slide hand-off is then run as one continuous
 *                       sequence (decode, tick, decode, tick, ...) with no
 *                       reseeding, which is the only way a stale slidePtr or a
 *                       missed arpOff reload can show up;
 *   * oliv3_BuildFineTable - the startup builder, writing through the same
 *                       window the tick reads through: exactly 6144 bytes in
 *                       FINE_BANK, guard bands intact, entry page untouched and
 *                       the page restored afterwards;
 *   * the fail-safe  - $A7E7 bit 4 (the bank gate) has no readback, so the whole
 *                       suite is repeated with it closed: the window never
 *                       moves, the builder fills whatever page is mapped (the
 *                       player's own) and the tick reads that page back.
 *
 * The interpreter itself is exercised first: a built-in self-test assembles
 * nothing but runs hand-written operand cases (PSHS/PULS, JSR/RTS, indexed
 * modes, the 0x8e opcode) against known-good results, so a mistranslated
 * opcode fails loudly instead of silently changing the numbers above.
 *
 * Usage:
 *   node tools/emulate_fx06.js [--lst <file>] [--bin <file>] [--expect <n>]
 *                              [--tick-only] [--quiet]
 *
 * --tick-only skips the fx-decode, NextRow and hand-off sections (negative
 * control: if the tick cases alone still fail, the bug is in the tick path).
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
// Physical memory and the banked window
//
// The player builds its fine-pitch table inside the 16 KB window that $A7E5
// pages into $6000-$9FFF (see the "Banked fine-pitch table" comment block in
// main_pcm_loop_fx06.asm).  The window is modelled PHYSICALLY, the way the
// MAME mo6_map wiring behaves, so a wrong page shows up as wrong data instead
// of being hidden by a flat, always-identity address space:
//
//   $6000-$7FFF  ->  phys[page*$4000 + $2000 + (addr-$6000)]
//   $8000-$9FFF  ->  phys[page*$4000 +          (addr-$8000)]
//
// page is the value last written to $A7E5, and only while $A7E7 bit 4 is set.
// $A7E7 is write-only on the machine (reads return video timing), and $A7E5
// reads back the live page - both are modelled so the player's fail-safe
// contract ("no code path depends on whether the write landed") can be tested
// by closing the gate and running the same code again.
// ---------------------------------------------------------------------------
const PAGE_STRIDE = 0x4000;
const PAGE_COUNT = 8;
const physRam = new Uint8Array(PAGE_STRIDE * PAGE_COUNT);
const WIN_LO = 0x6000;
const WIN_HI = 0x9fff;
const BANK_REG = 0xa7e5;
const BANK_ENABLE_REG = 0xa7e7;
const BANK_ENABLE_BIT = 0x10;
const BANK_READ_FAKE = 0x5a; // what a read of the write-only $A7E7 returns

let bankReg = 0;             // live value of the $A7E5 page register
let bankWriteEnable = false; // $A7E7 bit 4: lets writes to $A7E5 land
let bankWritesIgnored = 0;   // instrumentation: writes dropped by the gate

// CPU address -> physical address inside the banked window.
function windowPhys(addr, page) {
  const off = (addr & 0xffff) - WIN_LO;
  return page * PAGE_STRIDE + (off < 0x2000 ? 0x2000 + off : off - 0x2000);
}

// Physical address of a fine-table position (FINE_BASE..FINE_END) under `page`.
function finePhys(page, offsetFromFineBase) {
  return windowPhys(0x8000 + offsetFromFineBase, page);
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

// PSHS/PULS mask bits, in PUSH order: the last register pushed sits at ,S.
// (Hardware encoding: $01 CC, $02 A, $04 B, $08 DP, $10 X, $20 Y, $40 U,
// $80 PC.  A common mistake is reading the bits as if they were register
// numbers, or charging 5 cycles flat.)
const PP_ORDER = [
  { bit: 0x80, reg: 'PC', bytes: 2 },
  { bit: 0x40, reg: 'U', bytes: 2 },
  { bit: 0x20, reg: 'Y', bytes: 2 },
  { bit: 0x10, reg: 'X', bytes: 2 },
  { bit: 0x08, reg: 'DP', bytes: 1 },
  { bit: 0x04, reg: 'B', bytes: 1 },
  { bit: 0x02, reg: 'A', bytes: 1 },
  { bit: 0x01, reg: 'CC', bytes: 1 },
];

function pushOrder(mask) {
  return PP_ORDER.filter((r) => (mask & r.bit) !== 0);
}

// PSHS/PULS cost 5 cycles plus one per byte moved.
function pushPullBytes(mask) {
  return pushOrder(mask).reduce((n, r) => n + r.bytes, 0);
}

// primary opcode -> instruction
const OPS = {
  0x12: { m: 'NOP', mode: 'inh', cy: 2 },
  0x39: { m: 'RTS', mode: 'inh', cy: 5 },
  0x3a: { m: 'ABX', mode: 'inh', cy: 3 },
  0x44: { m: 'LSRA', mode: 'inh', cy: 2 },
  0x34: { m: 'PSHS', mode: 'inh', cy: 5 },
  0x35: { m: 'PULS', mode: 'inh', cy: 5 },
  0x4a: { m: 'DECA', mode: 'inh', cy: 2 },
  0x4c: { m: 'INCA', mode: 'inh', cy: 2 },
  0x8c: { m: 'CMPX', mode: 'imm', cy: 4, w: 2 },
  0x4f: { m: 'CLRA', mode: 'inh', cy: 2 },
  0x58: { m: 'LSLB', mode: 'inh', cy: 2 },
  0x5d: { m: 'TSTB', mode: 'inh', cy: 2 },
  0x1f: { m: 'TFR', mode: 'inh', cy: 6 },
  0x0a: { m: 'DEC', mode: 'dir', cy: 6 },
  0x0c: { m: 'INC', mode: 'dir', cy: 6 },
  0x0d: { m: 'TST', mode: 'dir', cy: 6 },
  0x0f: { m: 'CLR', mode: 'dir', cy: 6 },

  0x30: { m: 'LEAX', mode: 'idx', cy: 5 },
  0x31: { m: 'LEAY', mode: 'idx', cy: 5 },
  0x3d: { m: 'MUL', mode: 'inh', cy: 11 },
  0x7e: { m: 'JMP', mode: 'ext', cy: 4 },
  0x46: { m: 'RORA', mode: 'inh', cy: 2 },
  0x49: { m: 'ROLA', mode: 'inh', cy: 2 },
  0x54: { m: 'LSRB', mode: 'inh', cy: 2 },
  0x56: { m: 'RORB', mode: 'inh', cy: 2 },

  0x20: { m: 'BRA', mode: 'rel', cy: 3 },
  0x22: { m: 'BHI', mode: 'rel', cy: 3 },
  0x23: { m: 'BLS', mode: 'rel', cy: 3 },
  0x24: { m: 'BHS', mode: 'rel', cy: 3 },
  0x25: { m: 'BLO', mode: 'rel', cy: 3 },
  0x26: { m: 'BNE', mode: 'rel', cy: 3 },
  0x27: { m: 'BEQ', mode: 'rel', cy: 3 },
  0x2a: { m: 'BPL', mode: 'rel', cy: 3 },

  0x81: { m: 'CMPA', mode: 'imm', cy: 2 },
  0x82: { m: 'SBCA', mode: 'imm', cy: 2 },
  0x83: { m: 'SUBD', mode: 'imm', cy: 4, w: 2 },
  0x84: { m: 'ANDA', mode: 'imm', cy: 2 },
  0x86: { m: 'LDA', mode: 'imm', cy: 2 },
  0x89: { m: 'ADCA', mode: 'imm', cy: 2 },
  0x8e: { m: 'LDX', mode: 'imm', cy: 3, w: 2 },
  0x96: { m: 'LDA', mode: 'dir', cy: 4 },
  0x97: { m: 'STA', mode: 'dir', cy: 4 },
  0x93: { m: 'SUBD', mode: 'dir', cy: 6 },
  0xb3: { m: 'SUBD', mode: 'ext', cy: 7 },
  0x9b: { m: 'ADDA', mode: 'dir', cy: 4 },
  0x9d: { m: 'JSR', mode: 'dir', cy: 7 },
  0x9e: { m: 'LDX', mode: 'dir', cy: 6 },
  0x9f: { m: 'STX', mode: 'dir', cy: 6 },
  0xa1: { m: 'CMPA', mode: 'idx', cy: 4 },
  0xa3: { m: 'SUBD', mode: 'idx', cy: 6 },
  0xa6: { m: 'LDA', mode: 'idx', cy: 4 },
  0xa7: { m: 'STA', mode: 'idx', cy: 4 },
  0xae: { m: 'LDX', mode: 'idx', cy: 6 },
  0xb6: { m: 'LDA', mode: 'ext', cy: 5 },
  0xb7: { m: 'STA', mode: 'ext', cy: 5 },
  0xbd: { m: 'JSR', mode: 'ext', cy: 8 },
  0xc0: { m: 'SUBB', mode: 'imm', cy: 2 },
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
  0xe0: { m: 'SUBB', mode: 'idx', cy: 4 },
  0xe1: { m: 'CMPB', mode: 'idx', cy: 4 },
  0xe6: { m: 'LDB', mode: 'idx', cy: 4 },
  0xe7: { m: 'STB', mode: 'idx', cy: 4 },
  0xe4: { m: 'LSRD', mode: 'inh', cy: 2 },
  0xec: { m: 'LDD', mode: 'idx', cy: 5 },
  0xed: { m: 'STD', mode: 'idx', cy: 5 },
  0x6f: { m: 'CLR', mode: 'idx', cy: 6 },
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
  0x93: { m: 'CMPD', mode: 'dir', cy: 6 },
  0xa3: { m: 'CMPD', mode: 'idx', cy: 6 },
  0xae: { m: 'LDY', mode: 'idx', cy: 6 },
  0x9e: { m: 'LDY', mode: 'dir', cy: 6 },
  0x8e: { m: 'LDY', mode: 'imm', cy: 4, w: 2 },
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
    addr &= 0xffff;
    if (addr === BANK_REG) return bankReg;
    if (addr === BANK_ENABLE_REG) return BANK_READ_FAKE;
    if (addr >= WIN_LO && addr <= WIN_HI) return physRam[windowPhys(addr, bankReg)];
    return this.mem[addr];
  }

  wr(addr, value) {
    addr &= 0xffff;
    value &= 0xff;
    if (addr === BANK_REG) {
      // Only lands while $A7E7 bit 4 is set (see the fail-safe contract).
      if (bankWriteEnable) bankReg = value & (PAGE_COUNT - 1);
      else bankWritesIgnored += 1;
      return;
    }
    if (addr === BANK_ENABLE_REG) {
      bankWriteEnable = (value & BANK_ENABLE_BIT) !== 0;
      return;
    }
    if (addr >= WIN_LO && addr <= WIN_HI) {
      physRam[windowPhys(addr, bankReg)] = value;
      return;
    }
    this.mem[addr] = value;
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
      // INCA / DECA appear in oliv3_ProcessTick's arpeggio phase counter.
      case 'INCA':
        this.a = this.nz8(this.a + 1);
        break;
      case 'DECA':
        this.a = this.nz8(this.a - 1);
        break;
      // CMPX #imm: only the oliv3_BuildFineTable tail loop uses it (Z/C).
      case 'CMPX': {
        const v = word();
        const r = (this.x - v) & 0xffff;
        this.nz16(r);
        this.c = this.x < v ? 1 : 0;
        this.v = 0;
        break;
      }
      // PSHS/PULS: 5 cycles + one per byte moved, hardware mask bits, and the
      // push order PC,U,Y,X,DP,B,A,CC (so ,S is the last register pushed).
      case 'PSHS': {
        const mask = this.rd(this.pc++);
        for (const r of pushOrder(mask)) this.pushReg(r);
        extra += pushPullBytes(mask);
        break;
      }
      case 'PULS': {
        const mask = this.rd(this.pc++);
        for (const r of pushOrder(mask).reverse()) this.pullReg(r);
        extra += pushPullBytes(mask);
        break;
      }
      case 'RTS':
        this.pc = this.rdw(this.s);
        this.s = (this.s + 2) & 0xffff;
        break;
      // JMP >addr: only the volume-only cold blocks use it (a long reach back to
      // the channel tail), but it is a plain absolute jump.
      case 'JMP':
        this.pc = this.memAddr;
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
      case 'LSRB':
        this.c = (this.b & 1) !== 0 ? 1 : 0;
        this.b = this.nz8(this.b >>> 1);
        break;
      case 'RORB': {
        const c = this.c;
        this.c = this.b & 1;
        this.b = this.nz8((this.b >>> 1) | (c << 7));
        break;
      }
      case 'LSRD': {
        const d = (this.a << 8) | this.b;
        this.c = d & 1;
        const v = (d >>> 1) & 0xffff;
        this.a = (v >> 8) & 0xff;
        this.b = v & 0xff;
        this.nz16(v);
        this.n = 0; // LSRD always clears N
        break;
      }
      case 'TSTB':
        this.nz8(this.b);
        break;
      case 'ROLA': {
        const c = this.c;
        this.c = (this.a & 0x80) !== 0 ? 1 : 0;
        this.a = this.nz8(((this.a << 1) | c) & 0xff);
        break;
      }
      case 'RORA': {
        const c = this.c;
        this.c = this.a & 1;
        this.a = this.nz8((this.a >>> 1) | (c << 7));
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
      case 'LEAY':
        this.y = this.nz16(this.memAddr);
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
        // Push the return address at ,S (6809 predecrement), then jump to the
        // operand address.  The offset matters: oliv3_ArpOffsets returns with
        // PULS A,B,U,X,PC, which pops exactly this word back into PC.
        this.s = (this.s - 2) & 0xffff;
        this.wrw(this.s, this.pc);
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
      case 'BPL':
        this.branch(this.n === 0);
        break;
      case 'BHS':
        this.branch(this.c === 0);
        break;
      case 'BLO':
        this.branch(this.c === 1);
        break;
      case 'BLS':
        this.branch(this.c === 1 || this.z === 1);
        break;
      case 'BHI':
        this.branch(this.c === 0 && this.z === 0);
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

  // PSHS/PULS helpers.  `bytes` decides 8- or 16-bit; CC is stack-only
  // because no modelled path tests the interrupt mask.
  pushReg({ reg, bytes }) {
    if (bytes === 2) {
      this.s = (this.s - 2) & 0xffff;
      this.wrw(this.s, this.readReg(reg));
    } else {
      this.s = (this.s - 1) & 0xffff;
      this.wr(this.s, reg === 'CC' ? 0x50 : this.readReg(reg));
    }
  }

  pullReg({ reg, bytes }) {
    let v;
    if (bytes === 2) {
      v = this.rdw(this.s);
      this.s = (this.s + 2) & 0xffff;
    } else {
      v = this.rd(this.s);
      this.s = (this.s + 1) & 0xffff;
    }
    if (reg === 'CC') return;
    this.assign(reg, v);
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
      case 'DP':
        return this.dp;
      case 'CC':
        return 0x50;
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
      case 'DP':
        this.dp = value & 0xff;
        break;
      case 'PC':
        this.pc = value & 0xffff;
        break;
      default:
        throw new Error(`bad TFR destination ${dst}`);
    }
  }
}


// Register code table for TFR/EXG postbytes (D=0 X=1 Y=2 U=3 S=4 PC=5 CC=6 A=8 B=9).
const TFR_CODES = { 0: 'D', 1: 'X', 2: 'Y', 3: 'U', 4: 'S', 5: 'PC', 6: 'CC', 8: 'A', 9: 'B' };


// ---------------------------------------------------------------------------
// CPU self-test
//
// Every cycle number this tool reports comes from the interpreter below, so the
// interpreter is proven before it is used.  PSHS/PULS are the opcodes that got
// this wrong twice (a flat 5 cycles, and mask bits read as register numbers), so
// the masks, the push order and the byte-based cost are all asserted here with
// hand-assembled bytes, not with anything derived from the player listing.
// ---------------------------------------------------------------------------
function cpuSelfTest() {
  const problems = [];

  // Unbanked by design: a stack inside $6000-$9FFF would follow the page.
  const UNBANKED_STACK = 0x4ffc;

  const exec = (bytes, count, setup, init) => {
    const m = new Uint8Array(0x10000);
    bytes.forEach((b, i) => {
      m[0x1000 + i] = b;
    });
    for (const [addr, value] of init || []) m[addr] = value;
    const c = new CPU(m);
    Object.assign(
      c,
      { pc: 0x1000, s: UNBANKED_STACK, a: 0xa5, b: 0x5a, x: 0x1234, y: 0x5678, u: 0x9abc, dp: DP_BASE },
      setup || {}
    );
    for (let i = 0; i < count; i++) c.step();
    return c;
  };

  const expect = (what, got, want) => {
    if (got !== want) problems.push(`${what}: ${hex16(got)} != ${hex16(want)}`);
  };

  // NOP: the isochrony pads are all NOPs, so its cost is load-bearing.
  {
    const c = exec([0x12], 1);
    expect('NOP cycles', c.cycles, 2);
  }

  // PSHS X,Y,U (mask $70 = X|Y|U): 5 + 6 bytes = 11 cycles.
  {
    const c = exec([0x34, 0x70], 1);
    expect('PSHS X,Y,U cycles', c.cycles, 11);
    expect('PSHS X,Y,U S', c.s, UNBANKED_STACK - 6);
    // Push order PC,U,Y,X -> ,S = X, then Y, then U.
    expect('PSHS X,Y,U ,S', c.rdw(c.s), 0x1234);
    expect('PSHS X,Y,U 2,S', c.rdw(c.s + 2), 0x5678);
    expect('PSHS X,Y,U 4,S', c.rdw(c.s + 4), 0x9abc);
  }

  // PULS X,Y,U: 11 cycles, restores the same registers, leaves S as found.
  {
    const c = exec([0x34, 0x70, 0x35, 0x70], 2);
    expect('PSHS+PULS X,Y,U cycles', c.cycles, 22);
    expect('PULS X,Y,U S', c.s, UNBANKED_STACK);
    expect('PULS X,Y,U X', c.x, 0x1234);
    expect('PULS X,Y,U Y', c.y, 0x5678);
    expect('PULS X,Y,U U', c.u, 0x9abc);
  }

  // PSHS X (mask $10): 5 + 2 = 7, i.e. the 22-cycle pad tail needs TWO
  // instructions (a PSHS and a PULS), never one.
  {
    const c = exec([0x34, 0x10], 1);
    expect('PSHS X cycles', c.cycles, 7);
  }
  {
    const c = exec([0x35, 0x10], 1);
    expect('PULS X cycles', c.cycles, 7);
  }

  // PSHS A,B (mask $06): 7 cycles, and ,S = A, 1,S = B.
  {
    const c = exec([0x34, 0x06], 1);
    expect('PSHS A,B cycles', c.cycles, 7);
    expect('PSHS A,B ,S', c.rd(c.s), 0xa5);
    expect('PSHS A,B 1,S', c.rd(c.s + 1), 0x5a);
  }

  // PSHS X,U,A,B (mask $56), the oliv3_ArpOffsets prologue: 11 cycles and the
  // layout the subroutine's ,S / 1,S offsets rely on.
  {
    const c = exec([0x34, 0x56], 1);
    expect('PSHS X,U,A,B cycles', c.cycles, 11);
    expect('PSHS X,U,A,B ,S', c.rd(c.s), 0xa5);
    expect('PSHS X,U,A,B 1,S', c.rd(c.s + 1), 0x5a);
    expect('PSHS X,U,A,B 2,S', c.rdw(c.s + 2), 0x1234);
    expect('PSHS X,U,A,B 4,S', c.rdw(c.s + 4), 0x9abc);
  }

  // PULS A,B,U,X,PC (mask $D6), the ArpOffsets epilogue: 5 + (1+1+2+2+2) = 13
  // cycles per direction, and the pulled PC is taken as the new address.
  {
    const c = exec([0x34, 0xd6, 0x35, 0xd6], 2);
    expect('PSHS+PULS A,B,U,X,PC cycles', c.cycles, 26);
    expect('PULS A,B,U,X,PC X', c.x, 0x1234);
    expect('PULS A,B,U,X,PC U', c.u, 0x9abc);
    expect('PULS A,B,U,X,PC A', c.a, 0xa5);
    expect('PULS A,B,U,X,PC B', c.b, 0x5a);
    expect('PULS A,B,U,X,PC S', c.s, UNBANKED_STACK);
    expect('PULS A,B,U,X,PC jump', c.pc, 0x1002);
  }

  // PSHS PC (mask $80) pushes the address of the next instruction: 7 cycles.
  {
    const c = exec([0x34, 0x80], 1);
    expect('PSHS PC cycles', c.cycles, 7);
    expect('PSHS PC value', c.rdw(c.s), 0x1002);
  }

  // LDX #imm (0x8E, 3 cycles) and LDY #imm (0x10 0x8E, 4 cycles): the two
  // immediate forms, which differ by both page and cost.  Address arithmetic
  // around FINE_BASE is built from these two.
  {
    const c = exec([0x8e, 0x80, 0x00], 1);
    expect('LDX #imm cycles', c.cycles, 3);
    expect('LDX #imm X', c.x, 0x8000);
    expect('LDX #imm Y untouched', c.y, 0x5678);
  }
  {
    const c = exec([0x10, 0x8e, 0x80, 0x00], 1);
    expect('LDY #imm cycles', c.cycles, 4);
    expect('LDY #imm Y', c.y, 0x8000);
    expect('LDY #imm X untouched', c.x, 0x1234);
  }

  // JSR <dir> + RTS: 7 + 5 cycles, and the pushed return address points at the
  // instruction after the JSR operand.  Every measured run ends by popping the
  // SENTINEL through RTS, so the push and the pull are both load-bearing.
  {
    const c = exec([0x9d, 0x20, 0x12], 1, { dp: 0x20 }, [[0x2020, 0x39]]);
    expect('JSR <dir> cycles', c.cycles, 7);
    expect('JSR <dir> S', c.s, UNBANKED_STACK - 2);
    expect('JSR <dir> pushed pc', c.rdw(c.s), 0x1002);
    expect('JSR <dir> jumps', c.pc, 0x2020);
  }
  {
    const c = exec([0x9d, 0x20, 0x12], 2, { dp: 0x20 }, [[0x2020, 0x39]]);
    expect('JSR+RTS cycles', c.cycles, 7 + 5);
    expect('JSR+RTS returned pc', c.pc, 0x1002);
    expect('JSR+RTS S', c.s, UNBANKED_STACK);
  }
  // JSR extended: one more operand byte than JSR direct, so 8.  oliv3_NextRow
  // calls oliv3_ArpOffsets this way, which is what the reported C_ROW cost
  // contains.
  {
    const c = exec([0xbd, 0x20, 0x20, 0x12], 1, null, [[0x2020, 0x39]]);
    expect('JSR >ext cycles', c.cycles, 8);
    expect('JSR >ext jumps', c.pc, 0x2020);
    expect('JSR >ext pushed pc', c.rdw(c.s), 0x1003);
  }

  // CMPD #imm + BLS: the note-base saturation (4 + 3 = 7 cycles).
  {
    const c = exec([0x10, 0x83, 0x97, 0xc0, 0x23, 0x02], 2, { a: 0x97, b: 0xc0 });
    expect('CMPD #+BLS (equal) cycles', c.cycles, 7);
    expect('CMPD #+BLS (equal) pc', c.pc, 0x1008);
  }
  {
    const c = exec([0x10, 0x83, 0x97, 0xc0, 0x23, 0x02], 2, { a: 0x97, b: 0xc1 });
    expect('CMPD #+BLS (greater) pc', c.pc, 0x1006);
  }
  {
    const c = exec([0x10, 0x83, 0x97, 0xc0, 0x23, 0x02], 2, { a: 0x00, b: 0x00 });
    expect('CMPD #+BLS (less) pc', c.pc, 0x1008);
  }

  // CLR ,X (6 cycles) and SUBB 1,S: the two new indexed forms ArpOffsets uses.
  {
    const c = exec([0x6f, 0x04], 1, { x: 0x2000 });
    expect('CLR ,X cycles', c.cycles, 6);
    expect('CLR ,X store', c.rd(0x2000), 0x00);
  }
  {
    const c = exec([0xe0, 0x61], 1, { s: 0x4f00, b: 0x63 }, [[0x4f01, 0x07]]);
    expect('SUBB 1,S cycles', c.cycles, 4);
    expect('SUBB 1,S result', c.b, 0x63 - 0x07);
  }

  // The banked window is physical: $6000-$7FFF and $8000-$9FFF are the upper
  // and lower halves of the selected page, so the same physical byte is
  // reachable at two different CPU addresses and two pages never alias.
  {
    const savedReg = bankReg;
    const savedEnable = bankWriteEnable;
    bankReg = 0;
    bankWriteEnable = false;
    const c = exec([0x97, 0x10], 1, { dp: 0x60 }); // STA $6010 under page 0
    expect('window $6010 -> phys page0+$2010', physRam[0x2000 + 0x10], 0xa5);
    physRam[0x0010] = 0x33; // page 0, low half  ($8010)
    physRam[0x2010] = 0x22; // page 0, high half ($6010)
    physRam[0x8010] = 0x11; // page 2, low half  ($8010)
    physRam[0xa010] = 0x44; // page 2, high half ($6010)
    bankReg = 0;
    expect('window $8010 under page 0', c.rd(0x8010), 0x33);
    expect('window $6010 under page 0', c.rd(0x6010), 0x22);
    bankReg = 2;
    expect('window $8010 under page 2', c.rd(0x8010), 0x11);
    expect('window $6010 under page 2', c.rd(0x6010), 0x44);
    bankReg = savedReg;
    bankWriteEnable = savedEnable;
  }

  if (problems.length > 0) {
    console.error('CPU self-test FAILED:');
    for (const p of problems) console.error(`  ${p}`);
    return false;
  }
  return true;
}


// ---------------------------------------------------------------------------
// Reference model of the documented tick behaviour
// ---------------------------------------------------------------------------
// Derived from the comment block above oliv3_ProcessTick, not from the code:
//   fxType 0x00 -> arp: pos = noteBase + arpOff[phase]*FINE_STEP, phase steps
//                  0 -> 1 -> 2 -> 0, freq = fine[pos]
//   fxType 0x01 -> pos = min(slidePtr + 2*param, FINE_PMAX)
//   fxType 0x02 -> pos = max(slidePtr - 2*param, FINE_BASE)
//   otherwise   -> freq and slidePtr unchanged
// The arpeggio never moves slidePtr: it re-derives its position from noteBase,
// so an arpeggio after a slide snaps back to the note base and a slide after an
// arpeggio continues from where the slide stopped.
function refTick(state) {
  const FB = 0x8000;              // FINE_BASE in main_pcm_loop_fx06.asm
  const FPMAX = FB + 95 * 64;     // FINE_PMAX: note 95, fraction 0
  const table = state.fineTable;
  const at = (pos) => {
    if (pos < FB || pos > FPMAX || (pos - FB) % 2 !== 0) {
      throw new Error(
        `reference model addressed $${pos.toString(16)}, outside FINE_BASE..FINE_PMAX`
      );
    }
    return table[(pos - FB) / 2];
  };

  let phase = state.arpPhase;
  let pos;
  let slidePtr = state.slidePtr;

  switch (state.fxType) {
    case 0x00: {
      if (phase < 0 || phase > 2) throw new Error(`arp phase ${phase} outside 0..2`);
      // One 3-byte offset table per channel: [0, param>>4, param&$0F], both
      // nibbles clamped to 95-note by oliv3_NextRow, so note+off <= 95.
      pos = state.noteBase + state.arpOff[phase] * 64;
      phase = (phase + 1) % 3;
      break;
    }
    case 0x01:
      pos = Math.min(state.slidePtr + 2 * state.fxParam, FPMAX);
      slidePtr = pos;
      break;
    case 0x02:
      pos = Math.max(state.slidePtr - 2 * state.fxParam, FB);
      slidePtr = pos;
      break;
    default:
      // No effect (FX_NONE and anything unknown): the stored frequency keeps
      // whatever it holds - a plain note's value or the pitch a slide left -
      // and the slide position is not touched.
      return { freq: state.freq, phase, slidePtr: state.slidePtr };
  }

  return { freq: at(pos), phase, slidePtr };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
// Every scratch address is UNBANKED on purpose: $6000-$9FFF is the paged
// window, so a stack or a record placed there would silently move between
// pages as the player changes the bank.
const FREQ_TABLE_ADDR = 0x4000; // scratch RAM above the image, outside $6000-$9FFF
const STACK_TOP = 0x4ffe;      // S for the RTS under test
const SENTINEL = 0x1234;       // return address pushed for that RTS
const FINE_PAGE = 6;           // FINE_BANK in main_pcm_loop_fx06.asm
const FINE_BASE = 0x8000;      // FINE_BASE
const FINE_PMAX = FINE_BASE + 95 * 64;
const FINE_NOTES = 96;
const FINE_STEP = 64;
const FINE_BYTES = FINE_NOTES * FINE_STEP; // 6144: the table has no tail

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

  if (!cpuSelfTest()) {
    console.error('refusing to run against an unproven cycle model');
    process.exit(1);
  }

  const { instructions, labels } = parseListing(opts.lst);
  const image = fs.readFileSync(opts.bin);
  const loadAddr = need(labels, 'oliv3_START');

  const mem = new Uint8Array(0x10000);
  for (let i = 0; i < image.length; i++) mem[(loadAddr + i) & 0xffff] = image[i];

  // A fake frequency table: value = $0100 + slot*$0101, so every entry is
  // distinct, monotone and neither zero nor $ffff can hide a bug.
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
    phase0: need(labels, 'oliv3_phase0'),
    phase1: need(labels, 'oliv3_phase1'),
    waveBase0: need(labels, 'oliv3_waveBase0'),
    waveBase1: need(labels, 'oliv3_waveBase1'),
    volBase0: need(labels, 'oliv3_volBase0'),
    volBase1: need(labels, 'oliv3_volBase1'),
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
    // v0x06 note-space slide state (banked fine table, built at startup)
    slidePtr0: need(labels, 'oliv3_slidePtr0'),
    slidePtr1: need(labels, 'oliv3_slidePtr1'),
    slidePtr2w: need(labels, 'oliv3_slidePtr2w'),
    noteBase0: need(labels, 'oliv3_noteBase0'),
    noteBase1: need(labels, 'oliv3_noteBase1'),
    noteBase2w: need(labels, 'oliv3_noteBase2w'),
    arpOff0: need(labels, 'oliv3_arpOff0'),
    arpOff1: need(labels, 'oliv3_arpOff1'),
    arpOff2w: need(labels, 'oliv3_arpOff2w'),
    bankSaved: need(labels, 'oliv3_bankSaved'),
  };

  // freqPtr holds a big-endian word: the routine does LDX <oliv3_freqPtr.
  mem[sym.freqPtr] = (FREQ_TABLE_ADDR >> 8) & 0xff;
  mem[sym.freqPtr + 1] = FREQ_TABLE_ADDR & 0xff;

  const cpu = new CPU(mem);
  const failures = [];
  let runs = 0;
  let cycleSummary = new Map();

  // ---- banked fine table -----------------------------------------------
  // The player builds this at startup (oliv3_BuildFineTable) inside the page
  // $A7E5 selects; here it is modelled in JS and written PHYSICALLY into page
  // 6, so every table read the tick stage performs goes through the window and
  // a missing/incorrect bank select shows up as wrong data.  Exactly 6144
  // bytes: notes 0..95, 32 fractions each, no tail (the arpeggio offsets are
  // clamped to 95-note, so no position outside notes 0..95 can be addressed).
  const fineTable = refFineTable(freqTable);
  const pokeFine = (i, v) => {
    const p = finePhys(FINE_PAGE, i * 2);
    physRam[p] = (v >> 8) & 0xff;
    physRam[p + 1] = v & 0xff;
  };
  for (let i = 0; i < fineTable.length; i++) pokeFine(i, fineTable[i]);

  // The player's own page: what oliv3_BankSetup finds on entry and what
  // oliv3_ptDone must restore.  Page 0, gate open (a normal boot).  The gate is
  // $A7E7 bit 4; it has no readback, so the whole suite is also run with it
  // closed (see the fail-safe pass at the end).
  let bankGateOpen = true;
  const resetBank = () => {
    bankReg = 0;
    bankWriteEnable = bankGateOpen;
    bankWritesIgnored = 0;
  };
  resetBank();

  // Every measured run ends with the routine's RTS popping this word, so the
  // return address is placed exactly where a real 6809 RTS reads it: at ,S.
  const armSentinel = () => {
    mem[STACK_TOP] = (SENTINEL >> 8) & 0xff;
    mem[STACK_TOP + 1] = SENTINEL & 0xff;
  };

  // arpOff = [0, param>>4, param&$0F] with both nibbles clamped to 95-note,
  // which is what oliv3_ArpOffsets computes in oliv3_NextRow.
  const arpOffFor = (note, param) => {
    const lim = Math.max(0, 95 - note);
    return [0, Math.min(param >> 4, lim), Math.min(param & 0x0f, lim)];
  };

  // NextRow saturates noteBase at FINE_PMAX, so a PAUSE note (96) behaves as
  // note 95 and the position can never leave the 6144-byte table.
  const noteBaseFor = (note) => Math.min(FINE_BASE + note * 64, FINE_PMAX);

function runTick(ch0, ch1, ch2w) {
    // The RTS at the end of the routine returns into SENTINEL.
    armSentinel();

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

    // State a record decode leaves behind: the slide position (already a table
    // address), the arpeggio note base and the 3-byte offset table.
    const seed = (c, ptr, base, off) => {
      const nb = noteBaseFor(c.tempNote);
      mem[ptr] = (nb >> 8) & 0xff;
      mem[ptr + 1] = nb & 0xff;
      mem[base] = (nb >> 8) & 0xff;
      mem[base + 1] = nb & 0xff;
      const offs = arpOffFor(c.tempNote, c.fxParam);
      for (let i = 0; i < 3; i++) mem[off + i] = offs[i];
    };
    seed(ch0, sym.slidePtr0, sym.noteBase0, sym.arpOff0);
    seed(ch1, sym.slidePtr1, sym.noteBase1, sym.arpOff1);
    seed(ch2w, sym.slidePtr2w, sym.noteBase2w, sym.arpOff2w);

    resetBank();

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
      slide0: (mem[sym.slidePtr0] << 8) | mem[sym.slidePtr0 + 1],
      slide1: (mem[sym.slidePtr1] << 8) | mem[sym.slidePtr1 + 1],
      slide2w: (mem[sym.slidePtr2w] << 8) | mem[sym.slidePtr2w + 1],
      cycles: cpu.cycles,
      bank: bankReg,
    };

    const wantState = (c) => ({
      fineTable,
      noteBase: noteBaseFor(c.tempNote),
      slidePtr: noteBaseFor(c.tempNote),
      arpOff: arpOffFor(c.tempNote, c.fxParam),
      arpPhase: c.arpPhase,
      fxType: c.fxType,
      fxParam: c.fxParam,
      freq: c.freq,
    });
    const want0 = refTick(wantState(ch0));
    const want1 = refTick(wantState(ch1));
    const want2w = refTick(wantState(ch2w));

    runs += 1;
    cycleSummary.set(got.cycles, (cycleSummary.get(got.cycles) || 0) + 1);

    const problems = [];
    if (got.freq0 !== want0.freq) problems.push(`freq0 ${hex16(got.freq0)} != ${hex16(want0.freq)}`);
    if (got.freq1 !== want1.freq) problems.push(`freq1 ${hex16(got.freq1)} != ${hex16(want1.freq)}`);
    if (got.freq2w !== want2w.freq) problems.push(`freq2w ${hex16(got.freq2w)} != ${hex16(want2w.freq)}`);
    if (got.phase0 !== want0.phase) problems.push(`arpPhase0 ${got.phase0} != ${want0.phase}`);
    if (got.phase1 !== want1.phase) problems.push(`arpPhase1 ${got.phase1} != ${want1.phase}`);
    if (got.phase2w !== want2w.phase) problems.push(`arpPhase2w ${got.phase2w} != ${want2w.phase}`);
    // A slide moves its own position and nothing else; an arp moves nothing.
    if (got.slide0 !== want0.slidePtr) problems.push(`slidePtr0 ${hex16(got.slide0)} != ${hex16(want0.slidePtr)}`);
    if (got.slide1 !== want1.slidePtr) problems.push(`slidePtr1 ${hex16(got.slide1)} != ${hex16(want1.slidePtr)}`);
    if (got.slide2w !== want2w.slidePtr) problems.push(`slidePtr2w ${hex16(got.slide2w)} != ${hex16(want2w.slidePtr)}`);
    if (got.cycles !== opts.expect) problems.push(`${got.cycles} cycles, expected ${opts.expect}`);
    // oliv3_ptDone must put the player's own page back.
    if (got.bank !== 0) problems.push(`bank restored to ${got.bank}, expected 0`);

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

  // The scratch world lives above the image and outside the banked window:
  //   0x4400 + i*0x20  waveTableAddrs[i]  (16 entries)
  //   0x4800..0x4984   pcmFreqPtr table   (97 entries * 4 bytes)
  //   0x4a00           sampleDirPtr       (2 entries * 6 bytes)
  //   0x4c00           sampleDataPtr
  //   0x5800           volPtr             (22 bytes per volume row)
  //   0x5200/0x5300/0x5400  the ch0/ch1/ch2 pattern records
  // None of these may sit in $6000-$9FFF: that range is the page window, so it
  // would follow whatever page the player has mapped at the time.
  const NR_REC0 = 0x5200;
  const NR_REC1 = 0x5300;
  const NR_REC2 = 0x5400;
  const NR_FAKE_REC = 0x5500; // record used by the fx-decode slice test
  const NR_WAVE = 0x4400;
  const NR_WAVE_STRIDE = 0x20;
  const NR_PCM_FREQ = 0x4800;
  const NR_SAMPLE_DIR = 0x4a00;
  const NR_SAMPLE_DATA = 0x4c00;
  const NR_VOL = 0x5800;
  const FX_NONE = 0x03;

  // ---- fx decode: (0x00, 0x00) must be stored as FX_NONE ------------------
  // Executes the real oliv3_NextRow snippets.  For ch0/ch1 the run starts at
  // oliv3_noteDoneX, which loads tempInst, tempVol and then the
  // (fxType, fxParam) pair, so the pair load is the 5th instruction after the
  // label.  Channel 2 reads its pair in the record parse shared by both of its
  // paths, and oliv3_fxPair2 sits directly on that load (offset 0).
  // (The volume-only dispatch sits before the note decode, so it does not move
  // these offsets; it has its own machine-code case below.)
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
      mem[NR_FAKE_REC] = fxType; // fake pattern record, above the stack
      mem[NR_FAKE_REC + 1] = fxParam;

      cpu.a = 0;
      cpu.b = 0;
      cpu.x = NR_FAKE_REC;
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

  const nrFailures = [];
  const nrTiming = [];
  let nrRuns = 0;
  const goldenSequence = []; // arp/slide hand-off, one line per tick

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
    armSentinel();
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

  function stepTickInPlace() {
    cpuResetAt(sym.entry);
    while (cpu.pc !== SENTINEL && cpu.steps < 1000) cpu.step();
    if (cpu.pc !== SENTINEL) throw new Error('runaway execution inside oliv3_ProcessTick');
    return {
      cycles: cpu.cycles,
      freq0: rdWord(sym.freq0),
      freq1: rdWord(sym.freq1),
      freq2w: rdWord(sym.freq2w),
      arpPhase0: mem[sym.arpPhase0],
      arpPhase1: mem[sym.arpPhase1],
      arpPhase2w: mem[sym.arpPhase2w],
      noteBase0: rdWord(sym.noteBase0),
      slidePtr0: rdWord(sym.slidePtr0),
      arpOff0: [mem[sym.arpOff0], mem[sym.arpOff0 + 1], mem[sym.arpOff0 + 2]],
      bankSaved: mem[sym.bankSaved],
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
    // Opt-in ch0/ch1 seeding: only the fields a case names are written, so the
    // "no state reseeded" continuity tests keep working. Must be one-liners.
    const seedW = (symAddr, v) => { if (v !== undefined) wrWord(symAddr, v); };
    const seedB = (symAddr, v) => { if (v !== undefined) mem[symAddr] = v; };
    seedB(sym.tempNote0, pre.tempNote0);
    seedB(sym.tempNote1, pre.tempNote1);
    seedW(sym.freq0, pre.freq0);
    seedW(sym.freq1, pre.freq1);
    seedW(sym.phase0, pre.phase0);
    seedW(sym.phase1, pre.phase1);
    seedW(sym.waveBase0, pre.waveBase0);
    seedW(sym.waveBase1, pre.waveBase1);
    seedW(sym.volBase0, pre.volBase0);
    seedW(sym.volBase1, pre.volBase1);
    seedW(sym.noteBase0, pre.noteBase0);
    seedW(sym.noteBase1, pre.noteBase1);
    seedW(sym.slidePtr0, pre.slidePtr0);
    seedW(sym.slidePtr1, pre.slidePtr1);
    seedB(sym.arpPhase0, pre.arpPhase0);
    seedB(sym.arpPhase1, pre.arpPhase1);
    seedB(sym.fxType0, pre.fxType0);
    seedB(sym.fxType1, pre.fxType1);
    seedB(sym.fxParam0, pre.fxParam0);
    seedB(sym.fxParam1, pre.fxParam1);

    cpuResetAt(sym.nextRow);
    while (cpu.pc !== SENTINEL && cpu.pc >= 0x2000 && cpu.steps < 4000) cpu.step();
    if (cpu.pc !== SENTINEL) {
      if (process.env.DBG_TRACE) {
        console.error(
          `nextRow "${o.name}" left pc=${hex16(cpu.pc)}; trace tail: ` +
            cpu.trace.slice(-40).map(hex16).join(' ')
        );
      }
      throw new Error(
        `runaway execution inside oliv3_NextRow (pc ${hex16(cpu.pc)}, ${cpu.steps} steps)`
      );
    }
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
      // Note-space state: the base a new arpeggio derives from, the position a
      // slide advances, and the 3-byte offset table the arpeggio indexes.
      noteBase0: rdWord(sym.noteBase0),
      noteBase1: rdWord(sym.noteBase1),
      noteBase2w: rdWord(sym.noteBase2w),
      slidePtr0: rdWord(sym.slidePtr0),
      slidePtr1: rdWord(sym.slidePtr1),
      slidePtr2w: rdWord(sym.slidePtr2w),
      freq0: rdWord(sym.freq0),
      freq1: rdWord(sym.freq1),
      phase0: rdWord(sym.phase0),
      phase1: rdWord(sym.phase1),
      waveBase0: rdWord(sym.waveBase0),
      waveBase1: rdWord(sym.waveBase1),
      volBase0: rdWord(sym.volBase0),
      volBase1: rdWord(sym.volBase1),
      arpOff0: [mem[sym.arpOff0], mem[sym.arpOff0 + 1], mem[sym.arpOff0 + 2]],
      arpOff1: [mem[sym.arpOff1], mem[sym.arpOff1 + 1], mem[sym.arpOff1 + 2]],
      arpOff2w: [mem[sym.arpOff2w], mem[sym.arpOff2w + 1], mem[sym.arpOff2w + 2]],
      arpPhase0: mem[sym.arpPhase0],
      arpPhase1: mem[sym.arpPhase1],
      fxType0: mem[sym.fxType0],
      fxType1: mem[sym.fxType1],
      fxParam0: mem[sym.fxParam0],
      fxParam1: mem[sym.fxParam1],
      tempNote0: mem[sym.tempNote0],
      tempNote1: mem[sym.tempNote1],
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
    // ch2 as well: a record decode needs all three pointers, and a PCM note
    // with no fx keeps the ch2 block quiet.
    const base3 = { ch0: FILL, ch1: FILL, ch2: FILL };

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
    nrTickCheck('ch2 wave note: slide-up lands 2 steps into the fine table', {
      // note 10 fraction 0 is $0B0A; the slide adds 2*fxParam = 4 bytes, i.e.
      // two 1/32-semitone steps -> $0B0A + 2*(257/32) = $0B1A
      freq2w: 0x0b1a,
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

    // 11b. volume-only record (bit 7 of the volume byte): the note and the
    //      instrument bytes are the running values and must be ignored, so
    //      nothing in note space or the waveform phase moves - only the volume
    //      base is re-pointed.  Equivalent to a 0xFE keep plus a volume, which
    //      is what lets a fade survive an in-progress slide.
    nrCase('ch0 volume-only record keeps note, phase and slide position', {
      ...base3,
      ch0: [0x05, 0x00, 0x85, 0x00, 0x00, 0x00],
      pre: {
        tempNote0: 0x05, freq0: 0x1234, phase0: 0x4321,
        waveBase0: NR_WAVE + NR_WAVE_STRIDE, volBase0: NR_VOL,
        noteBase0: 0x8000 + 5 * 64, slidePtr0: 0x8000 + 5 * 64 + 4,
        arpPhase0: 2, fxType0: 0x01, fxParam0: 0x02,
      },
    }, {
      tempNote0: 0x05,
      freq0: 0x1234, phase0: 0x4321,
      waveBase0: NR_WAVE + NR_WAVE_STRIDE,
      volBase0: NR_VOL + 5 * 22,
      noteBase0: 0x8000 + 5 * 64, slidePtr0: 0x8000 + 5 * 64 + 4,
      arpPhase0: 2, fxType0: FX_NONE, fxParam0: 0x00,
    });

    // 12. $60 wins over note 96 on channel 2 (0x60 is the OFF sentinel there,
    //     so the "pause" note is only reachable on ch0/ch1)
    nrCase('ch2 $60 is OFF, not pause-note 96', {
      ...base, ch2: [0x60, 0x82, 0x00, 0x00, 0x00, 0x00],
      pre: { ch2Mode: 1, tempNote2w: 0x0a, freq2w: 0x0b0c, arpPhase2w: 1 },
    }, {
      ch2Mode: 0, fxType2w: FX_NONE, tempNote2w: 0x0a, freq2w: 0x0b0c, sampleLen2: 0x0000,
    });

    // ---- note-space state: saturation and arp clamping --------------------
    // Every channel derives noteBase/slidePtr from its note byte, and the arp
    // offsets from its own fx parameter.  Both operations saturate: without the
    // clamp, note 95 + a climb of $F nibbles would read past the last table
    // byte on the very next tick.

    // The PAUSE note 96 would put the base 64 bytes past the table; it is
    // saturated, so the tick still reads a real byte.
    nrCase('ch0 note 96 (PAUSE) saturates noteBase and slidePtr', {
      ...base3, ch0: [0x60, 0x00, 0x00, 0x03, 0x00, 0x00],
    }, {
      tempNote0: 0x60,
      noteBase0: FINE_PMAX,
      slidePtr0: FINE_PMAX,
      // lim = 95 - 96 is negative, so both nibbles clamp to 0: no climb at all.
      arpOff0: (v) => v[0] === 0 && v[1] === 0 && v[2] === 0,
      // freq0 comes from the table slot the note asks for, 96, which exists in
      // the ROM's freq table only as the PAUSE slot (0 = silent).
      freq0: 0x0000,
    });

    // note 90 + $9F: offsets (9, 15) clamp to (5, 5), so all three phases are
    // at most note 95 = the last block of the table.
    nrCase('ch0 arp offsets clamp to note 95', {
      ...base3, ch0: [0x5a, 0x01, 0x22, 0x00, 0x9f, 0x00],
    }, {
      tempNote0: 0x5a,
      noteBase0: 0x8000 + 90 * 64,
      slidePtr0: 0x8000 + 90 * 64,
      fxType0: 0x00, fxParam0: 0x9f,
      arpOff0: (v) => v[0] === 0 && v[1] === 5 && v[2] === 5,
    });

    // A new note re-clamps an arpeggio whose effect memory continues: the same
    // parameter against a lower note keeps the raw (9, 15) offsets.
    nrCase('ch1 arp offsets are recomputed per note', {
      ...base3, ch1: [0x0a, 0x01, 0x22, 0x00, 0x9f, 0x00],
    }, {
      noteBase1: 0x8000 + 10 * 64,
      arpOff1: (v) => v[0] === 0 && v[1] === 9 && v[2] === 15,
    });

    // ---- golden sequence: arp <-> slide, no state reseeded ----------------
    // The only test that follows the hand-off between the two routines: the
    // record decode creates noteBase/slidePtr/arpOff, the ticks move slidePtr
    // and arpPhase, and a later record must not resynchronise them by accident
    // (a 0xFE keep row touches nothing in note space).
    //
    // The harness ships the fake frequency table note n = $0100 + n*$0101, so
    // every fine-table value below is base + floor(diff*f/32), diff = $0101.
    {
      const seqProblem = (msg) =>
        nrFailures.push({ name: 'golden arp/slide sequence', problems: [msg] });

      // Decode one record, then run ticks one at a time: the decode and the
      // tick alternate exactly as they do in the player, and nothing is reseeded.
      // FX ids in the record: $00 arp, $01 slide up, $02 slide down, $03 none.
      const decode = (name, rec) => runNextRow({ name, ...base3, ch0: rec });
      const tick = (label, want, wantSlide) => {
        const t = stepTickInPlace();
        if (t.freq0 !== want) seqProblem(`${label}: freq0 ${hex16(t.freq0)} != ${hex16(want)}`);
        if (t.slidePtr0 !== wantSlide)
          seqProblem(`${label}: slidePtr0 ${hex16(t.slidePtr0)} != ${hex16(wantSlide)}`);
        if (t.cycles !== opts.expect)
          seqProblem(`${label}: ${t.cycles} cycles, expected ${opts.expect}`);
        if (t.bankSaved !== 0) seqProblem(`${label}: bankSaved ${t.bankSaved} != 0`);
        goldenSequence.push(
          `${label.padEnd(18)} ${hex16(t.freq0)}  slide ${hex16(t.slidePtr0)}  phase ${t.arpPhase0}`
        );
        return t;
      };

      // 1. note 12, no fx: noteBase = slidePtr = $8000 + 12*64 = $8300,
      //    freq0 = freqTable[12] = $0D0C, arpPhase cleared.
      const s1 = decode('golden 1: note 12', [0x0c, 0x00, 0x00, 0x03, 0x00, 0x00]);
      if (s1.noteBase0 !== 0x8300 || s1.slidePtr0 !== 0x8300)
        seqProblem(`note 12: base/slide ${hex16(s1.noteBase0)}/${hex16(s1.slidePtr0)} != $8300`);
      if (s1.freq0 !== 0x0d0c) seqProblem(`note 12: freq0 ${hex16(s1.freq0)} != $0D0C`);
      if (s1.arpPhase0 !== 0) seqProblem(`note 12: arpPhase0 ${s1.arpPhase0} != 0`);

      // 2. keep row with slide up 2: slidePtr $8300 -> $8304 -> $8308,
      //    freq0 = fine[$8304] = $0D0C+16 and fine[$8308] = $0D0C+32.
      const s2 = decode('golden 2: keep + slide up 2', [0xfe, 0x00, 0x00, 0x01, 0x02, 0x00]);
      if (s2.noteBase0 !== 0x8300) seqProblem(`keep row rebased the note to ${hex16(s2.noteBase0)}`);
      if (s2.slidePtr0 !== 0x8300) seqProblem(`keep row moved slidePtr to ${hex16(s2.slidePtr0)}`);
      tick('slide up 2 #1', 0x0d1c, 0x8304);
      tick('slide up 2 #2', 0x0d2c, 0x8308);

      // 3. keep row with arp $47 = (4, 7): the offsets come from the CURRENT
      //    base note, still 12 - not from the slid pitch.
      const s3 = decode('golden 3: keep + arp $47', [0xfe, 0x00, 0x00, 0x00, 0x47, 0x00]);
      if (!(s3.arpOff0[0] === 0 && s3.arpOff0[1] === 4 && s3.arpOff0[2] === 7))
        seqProblem(`arp $47 offsets ${s3.arpOff0.join(',')} != 0,4,7`);
      if (s3.slidePtr0 !== 0x8308) seqProblem(`arp row moved slidePtr to ${hex16(s3.slidePtr0)}`);
      //    phase 0 -> base ($0D0C); phase 1 -> note 16 ($1110); phase 2 -> note
      //    19 ($1413).  The arpeggio reads noteBase, so the slid position is
      //    never used and slidePtr must stay at $8308.
      tick('arp #1 (phase 0)', 0x0d0c, 0x8308);
      tick('arp #2 (phase 1)', 0x1110, 0x8308);
      const back = tick('arp #3 (phase 2)', 0x1413, 0x8308);
      if (back.arpPhase0 !== 0) seqProblem(`arp phase ${back.arpPhase0} after 3 ticks, expected 0`);

      // 4. keep row with slide down 1: the slide resumes where the arpeggio
      //    never touched it, $8308 - 2 = $8306, fraction 3 -> $0D0C+24 = $0D24.
      decode('golden 4: keep + slide down 1', [0xfe, 0x00, 0x00, 0x02, 0x01, 0x00]);
      tick('slide down 1', 0x0d24, 0x8306);

      // 5. and the up slide clamps at the last position of the table, not past
      //    it: note 95, slide up $FF, one tick.
      decode('golden 5: note 95 + slide up $FF', [0x5f, 0x00, 0x00, 0x01, 0xff, 0x00]);
      tick('note 95 + up $FF', refFineTable(freqTable)[95 * 32], FINE_PMAX);
    }

  }

  // ---- oliv3_BuildFineTable -----------------------------------------------
  // The builder runs once at startup, so it is checked for *content* and
  // measured for cost, never for isochrony.  Three synthetic frequency tables
  // cover the arithmetic corners:
  //   small   - small diffs (what a 1 MHz phase-increment table looks like),
  //             including a repeated note, i.e. a zero-width block;
  //   extreme - one semitone with diff = $0F00, so diff*fraction reaches
  //             119040: a builder that kept the product in 16 bits, or divided
  //             before multiplying, breaks here;
  //   dip     - non-monotone (one note lower than the previous one) and a
  //             nonzero PAUSE slot: both must yield a flat block instead of a
  //             backwards ramp, and note 95 must never read freqTable[96].
  const FINE_TOTAL = FINE_BYTES;
  const builderEntry = need(labels, 'oliv3_BuildFineTable');
  const builderSetup = need(labels, 'oliv3_BankSetup');
  const builderFailures = [];
  const builderTiming = [];

  function refFineTable(tab) {
    const out = new Array(96 * 32);
    for (let n = 0; n < 96; n++) {
      const base = tab[n];
      let diff = 0;
      if (n !== 95 && tab[n + 1] >= base) diff = tab[n + 1] - base;
      for (let f = 0; f < 32; f++) {
        out[n * 32 + f] = (base + Math.floor((diff * f) / 32)) & 0xffff;
      }
    }
    return out;
  }

  function runBuilder(tab, gateOpen) {
    for (let i = 0; i < 97; i++) {
      mem[FREQ_TABLE_ADDR + i * 2] = (tab[i] >> 8) & 0xff;
      mem[FREQ_TABLE_ADDR + i * 2 + 1] = tab[i] & 0xff;
    }
    mem[sym.freqPtr] = (FREQ_TABLE_ADDR >> 8) & 0xff;
    mem[sym.freqPtr + 1] = FREQ_TABLE_ADDR & 0xff;

    // Startup order, as the player does it: oliv3_BankSetup maps FINE_BANK,
    // then oliv3_BuildFineTable fills it.  A normal boot happens to have page 0
    // mapped; with the $A7E7 gate closed the writes are dropped and the table
    // lands in that entry page instead - that is the fail-safe case.
    bankGateOpen = gateOpen;
    resetBank();
    const entryPage = bankReg; // page the machine had before the player ran
    const tablePage = gateOpen ? FINE_PAGE : entryPage;
    if (gateOpen && entryPage !== tablePage) {
      // Sentinel page: if the write went anywhere but FINE_BANK it shows up here.
      physRam.fill(0xa5, entryPage * PAGE_STRIDE, (entryPage + 1) * PAGE_STRIDE);
    }
    physRam.fill(0xa5, tablePage * PAGE_STRIDE, (tablePage + 1) * PAGE_STRIDE);

    const tick = (entry, limit) => {
      armSentinel();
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
      cpu.pc = entry;
      cpu.cycles = 0;
      cpu.steps = 0;
      cpu.trace.length = 0;
      while (cpu.pc !== SENTINEL && cpu.steps < limit) cpu.step();
      if (cpu.pc !== SENTINEL) throw new Error(`runaway execution at ${hex16(entry)}`);
      return { cycles: cpu.cycles, steps: cpu.steps };
    };

    tick(builderSetup, 100);
    const setupOk = bankReg === tablePage && mem[sym.bankSaved] === entryPage;
    const { cycles, steps } = tick(builderEntry, 400000);

    const out = new Array(96 * 32);
    for (let i = 0; i < out.length; i++) {
      const p = finePhys(tablePage, i * 2);
      out[i] = (physRam[p] << 8) | physRam[p + 1];
    }
    return {
      out,
      cycles,
      steps,
      setupOk,
      tablePage,
      // $9800 ($8000+6144) to $9FFF must still hold the guard byte: the builder
      // writes exactly 6144 bytes and has no saturation tail.
      guardHigh:
        physRam[finePhys(tablePage, FINE_TOTAL)] === 0xa5 &&
        physRam[finePhys(tablePage, 0x1fff)] === 0xa5,
      // With the gate open the table must have gone to FINE_BANK, not to the
      // page that was mapped on entry.
      entryPageUntouched: gateOpen ? physRam[windowPhys(0x8000, entryPage)] === 0xa5 : true,
      bankAfter: bankReg,
    };
  }

  const builderCases = [];

  builderCases.push({
    name: 'small diffs + repeated note',
    tab: (() => {
      const t = [];
      let v = 0x0008;
      for (let n = 0; n < 97; n++) {
        t.push(v);
        v += n % 7 === 3 ? 0 : 1 + (n % 5);
      }
      t[96] = 0x0000; // PAUSE slot
      return t;
    })(),
  });

  builderCases.push({
    name: 'extreme diff $0F00 (needs > 16-bit product)',
    tab: (() => {
      const t = [];
      for (let n = 0; n < 97; n++) t.push(0x0010 + n);
      t[51] = 0xf000;
      t[52] = 0xff00;
      for (let n = 53; n < 96; n++) t[n] = 0xff00 + (n - 52) * 2;
      t[96] = 0x0000;
      return t;
    })(),
  });

  builderCases.push({
    name: 'non-monotone dip + nonzero PAUSE slot',
    tab: (() => {
      const t = [];
      for (let n = 0; n < 97; n++) t.push(0x1000 + n * 50);
      t[20] = t[19] - 5; // dip: block 19 must stay flat
      t[21] = t[20] + 3;
      t[96] = 0x7777; // must never reach note 95's block
      return t;
    })(),
  });

  for (const c of builderCases) {
    const got = runBuilder(c.tab, true);
    const want = refFineTable(c.tab);
    builderTiming.push({ name: c.name, cycles: got.cycles, steps: got.steps, page: got.tablePage });
    const problems = [];
    for (let i = 0; i < want.length; i++) {
      if (got.out[i] !== want[i]) {
        const note = Math.floor(i / 32);
        const frac = i % 32;
        problems.push(
          `note ${note} frac ${frac}: ${hex16(got.out[i])} != ${hex16(want[i])}`
        );
        if (problems.length >= 4) break;
      }
    }
    if (!got.setupOk) problems.push('oliv3_BankSetup did not map FINE_BANK / save the entry page');
    if (!got.guardHigh) problems.push(`wrote past FINE_BASE+${FINE_BYTES - 1} (no tail allowed)`);
    if (!got.entryPageUntouched) problems.push('wrote into the entry page instead of FINE_BANK');
    if (got.bankAfter !== FINE_PAGE) problems.push(`left page ${got.bankAfter} mapped, expected ${FINE_PAGE}`);
    if (problems.length > 0) builderFailures.push({ name: c.name, problems });
  }

  // ---- fail-safe: $A7E7 bit 4 never set -----------------------------------
  // BANK_REG is write-only, so the player can never know whether its select
  // lands.  With the gate closed every store to it is dropped: the window never
  // moves, oliv3_BankSetup's select is a no-op, and oliv3_BuildFineTable fills
  // the page that is already mapped - the player's own, page 0.  The tick then
  // reads that same page back, so the path works unchanged.  Only the address
  // arithmetic (clamping, PAUSE slot) decides what goes in, and that is page
  // independent, so the table content must come out identical.
  const failSafeProblems = [];
  let failSafeRuns = 0;
  {
    const built = runBuilder(freqTable, false);
    if (built.tablePage !== 0)
      failSafeProblems.push(`table landed in page ${built.tablePage}, expected the entry page 0`);
    const want = refFineTable(freqTable);
    for (let i = 0; i < want.length; i++) {
      if (built.out[i] !== want[i]) {
        failSafeProblems.push(
          `note ${Math.floor(i / 32)} frac ${i % 32}: ${hex16(built.out[i])} != ${hex16(want[i])}`
        );
        break;
      }
    }
    if (!built.guardHigh) failSafeProblems.push('the builder wrote past the last table byte');
    if (bankWritesIgnored === 0) failSafeProblems.push('no store was dropped: the closed gate is not exercised');
    if (bankReg !== 0) failSafeProblems.push(`page ${bankReg} is still mapped, expected the unmoved page 0`);

    // Same tick cases, same model, every bank select dropped.  Page 6 is
    // poisoned first so a read that somehow still reached the gate-open table
    // would return zeroes and fail the model instead of matching by luck.
    physRam.fill(0x00, FINE_PAGE * PAGE_STRIDE, (FINE_PAGE + 1) * PAGE_STRIDE);
    const before = failures.length;
    const runsBefore = runs;
    for (let i = 0; i < combos.length; i += 37) {
      runTick(combos[i], combos[i], combos[i]);
      runTick(combos[i], combos[(i * 7 + 13) % combos.length], combos[(i * 11 + 7) % combos.length]);
    }
    failSafeRuns = runs - runsBefore;
    if (failures.length !== before)
      failSafeProblems.push(`${failures.length - before} tick case(s) mismatch with the gate closed`);
  }
  bankGateOpen = true;
  resetBank();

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
    if (!opts.tickOnly) {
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
    if (!opts.tickOnly && goldenSequence.length > 0) {
      // One line per tick of the arp/slide hand-off, in the order the player
      // runs them: the record decodes are interleaved, nothing is reseeded.
      console.log('arp <-> slide hand-off (oliv3_NextRow then oliv3_ProcessTick):');
      for (const line of goldenSequence) console.log(`  ${line}`);
      console.log('');
    }
    console.log('oliv3_BuildFineTable (startup only, 6144 bytes at $8000):');
    for (const t of builderTiming) {
      // 32-bit: one full pass is well past $FFFF, so a 4-digit hex would lie.
      const ms = (t.cycles / 1000).toFixed(1);
      console.log(`  ${String(t.cycles).padStart(6)} cyc (~${ms} ms @1MHz)  ${t.name}`);
    }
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

  if (builderFailures.length > 0) {
    console.error(`${builderFailures.length} oliv3_BuildFineTable case(s) mismatch:`);
    for (const f of builderFailures) {
      console.error(`  ${f.name}`);
      for (const p of f.problems) console.error(`        ${p}`);
    }
  }

  if (failSafeProblems.length > 0) {
    console.error(`${failSafeProblems.length} fail-safe (closed $A7E7 gate) problem(s):`);
    for (const p of failSafeProblems) console.error(`  ${p}`);
  }

  const ok =
    failures.length === 0 &&
    normBad.length === 0 &&
    nrFailures.length === 0 &&
    builderFailures.length === 0 &&
    failSafeProblems.length === 0;
  if (ok) {
    console.log(`PASS  ${runs} tick runs, every path ${opts.expect} cycles, model match on all three fx blocks`);
    if (!opts.tickOnly) {
      console.log('PASS  fx decode: (0x00, 0x00) stored as FX_NONE on ch0, ch1 and the ch2 wavetable path');
      console.log(`PASS  ${nrRuns} oliv3_NextRow machine-code runs (sample/wavetable/keep/OFF)`);
      console.log(
        `PASS  arp <-> slide hand-off: ${goldenSequence.length} consecutive ticks, exact frequencies`
      );
    }
    console.log(
      `PASS  oliv3_BuildFineTable: ${builderCases.length} tables, 6144 bytes each, guard bands intact`
    );
    console.log(
      `PASS  fail-safe: with the $A7E7 gate closed the table lands in the unmoved page and ${failSafeRuns} ticks still match`
    );
  } else {
    console.log('FAIL  see the messages above');
  }
  process.exit(ok ? 0 : 1);
}

main();
