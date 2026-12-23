        ORG     $2100

; ===========================================================================
; oliv3 player - THOMSON variant 0x06  (EXPERIMENTAL)
;
; Differences vs the 0x04 player (main_pcm_loop.asm):
;   * 6-byte pattern records (0x04 uses 4-byte records)
;       offset 0  noteIdx   wavetable records (ch0, ch1, and ch2 with ins bit 7):
;                             0..95 = note, 96 = pause (freq 0; ch0/ch1 only,
;                             on ch2 0x60 is the OFF sentinel),
;                             0xFE = "keep" (see below).  Ch2 wavetable records
;                             also accept the legacy 0xFF keep emitted by
;                             pre-v0x06 exports.
;                           ch2 PCM-sample records (ins bit 7 clear):
;                             0xFF = continue, 0x60 = off, 0..95 = note
;       offset 1  insIdx    wavetable index (bit 7 = shared table on ch2)
;       offset 2  volIdx    volume row index
;       offset 3  fxType    0x00 arp, 0x01 slide up, 0x02 slide down
;       offset 4  fxParam   arp = 0xXY (X semitones tick1, Y semitones
;                           tick2); slide = 8-bit unsigned delta
;       offset 5  repeat    read LAST (RLE hold count)
;   * fixed frequency table of N = 97 entries * 2 bytes (notes 0..95 + pause)
;       pcmFreqPtr    = freqPtr + N*2
;       volPtr        = pcmFreqPtr + N*4
;       sampleDirPtr  = volPtr + V*22
;       sampleDataPtr = sampleDirPtr + S*6
;   * tempo is split in TICKS_PER_ROW = 6 ticks per row; ProcessTick runs
;     once per tick, at the tick boundary only (never inside the sample loop,
;     so the per-sample loop keeps its constant cycle count).
;   * effects on channels 0/1 (both wavetable) and on channel 2 when it is in
;     WAVETABLE mode.  Channel 2 in PCM-SAMPLE mode keeps the v1 limitation:
;     its fx bytes are still skipped.  Emitting ch2 effects for sample records
;     needs a matching exporter change, which is not part of this player.
;       fxType 0x00 + fxParam 0xXY -> arpeggio (replaces freq each tick)
;       fxType 0x01 + fxParam V   -> freq += V each tick
;       fxType 0x02 + fxParam V   -> freq -= V each tick
;       anything else             -> no effect
;     Slide direction: 0x01 adds fxParam to the 16-bit phase increment and
;     0x02 subtracts it (raw linear delta, not a semitone-quantized one).
;     (0x00, 0x00) means "no effect" too; NextRow rewrites that pair to
;     fxType 0x03 before storing it, so the arpeggio stage never sees a zero
;     parameter (see FX_NONE).
;   * noteIdx keep on a WAVETABLE record (ch0, ch1, ch2 with ins bit 7):
;     0xFE (and, on channel 2 only, the legacy 0xFF) = "keep": the record
;       brings no new note.  The frequency is NOT reloaded from the table and
;       the waveform phase and the arpeggio phase are NOT reset; the record's
;       fx bytes are still applied, and its volume / instrument bytes are
;       applied exactly as for a normal record.  tempNote0/1/2w keeps the
;       current note index, so the arpeggio base of ProcessTick stays valid
;       (it is never 0xFE or 0xFF).
;       The exporter emits 0xFE only on rows where a real note (0..95) is
;       active, so freq/phase/arpPhase always hold valid values when it
;       appears.  0x06 binaries from older exporters never contain it on
;       ch0/1, so this stays backward compatible.
;       On channel 2 a keep is honoured only while ch2Mode = 1 (a wavetable
;       note is live).  After a PCM-sample record or an OFF the channel has no
;       valid wavetable state, so a keep is ignored and fxType2w is forced to
;       FX_NONE instead of operating on stale freq2w / tempNote2w.
;     arpPhase: a real note record (0..96) resets the arpeggio phase to 0.
;       With TICKS_PER_ROW = 6 (exactly two 3-stage cycles) every row starts
;       arpeggiating from the base note, which is equivalent to Furnace's
;       free-running 3-stage arpeggio cycle.
;
; Cycle cost (isochrony): ProcessTick is exactly 311 cycles on EVERY path -
;   102 for the channel 0 block, 102 for the channel 1 block, 102 for the
;   channel 2 wavetable block, 5 for the RTS.  The paths do different amounts
;   of real work, so the cheaper ones are padded with NOPs; the total is
;   verified mechanically from the asm6809 listing by
;   tools/check_cycles_fx06.js, which fails unless every path costs 311.
;   The exporter folds this constant into C_ROW (thomsonBin2ch1pcmFx.cpp).
;
; Cycle-gap measurement (DCmoto): break on oliv3_TickBoundary and
;   oliv3_ProcessTick, then confirm the gap is 311 cycles.
;
; Tempo note: the 0x04 calibration (C_ROW = 403 + 24) does NOT apply here - it
;   was measured on a player with no tick machinery.  thomsonBin2ch1pcmFx.cpp
;   now prices the row from this listing:
;       6 x 311   ProcessTick, one per tick               exact (isochronous)
;       5 x  61   ordinary oliv3_TickBoundary, PT excluded exact
;           77   row-end path, PT excluded                 exact
;          191   oliv3_NextRow + oliv3_ComputeTicks        placeholder
;       ------
;         2439  = C_ROW  (PROVISIONAL)
;   The 311 terms are guaranteed by the isochrony note above.  C_ROW = 2439 is
;   provisional because the 191 placeholder was derived for the 209-cycle tick
;   and NextRow has since grown a wavetable branch for channel 2, so it has not
;   been revalidated; and ComputeTicks still has a variable cost (it
;   loops samplesPerRow/6 times, ~18 cycles per 6 samples = ~1.5% of a row at
;   125 BPM).  The absolute tempo therefore still needs the DCmoto
;   measurement; the computed value removes the ~1.2% error of the 0x04
;   constant (427) but leaves the ComputeTicks share unmodelled.
; ===========================================================================

; ---------------------------------------------------------------------------
; Hardware constants
; ---------------------------------------------------------------------------
DAC_CTRL        EQU     $A7CF
DAC_DATA        EQU     $A7CD

HEADER_SIZE     EQU     15
ROW_SIZE        EQU     6

TICKS_PER_ROW   EQU     6

NOTE_KEEP       EQU     $FE     ; ch0/1 noteIdx: keep note/freq/phase, apply fx

; fxType 0x03 = reserved "no effect".  oliv3_NextRow rewrites an (0x00, 0x00)
; pair to this value, because fxType 0x00 with fxParam 0x00 would otherwise run
; the arpeggio stage with a zero offset and snap freq back to the note.
FX_NONE         EQU     $03

; ---------------------------------------------------------------------------
; Banked fine-pitch table
;
; A 3072-entry table (32 entries per semitone, 2 bytes each = 6144 bytes) is
; built once at startup inside the 16 KB window that $A7E5 pages into
; $6000-$9FFF, and is read back on every note-space slide/arpeggio tick.
;
; MAME wiring (mo6_map): $6000-$7FFF = TO8_DATA_LO (physical ram+0x2000, page
; stride 0x4000), $8000-$9FFF = TO8_DATA_HI (physical ram+0x0000, page stride
; 0x4000), page = reg_ram & 7.  A contiguous run at $8000-$97FF is therefore
; physically contiguous, and page 6 is never touched by the unbanked player,
; which runs with page 0 mapped (there $8000-$9FFF is video RAM mirror).
;
;   entry[note*32 + fraction] = freqTable[note]
;                             + floor((freqTable[note+1]-freqTable[note])
;                                     * fraction / 32)
;
; The table is EXACTLY 6144 bytes: notes 0..95, 32 fractions each.  Nothing
; outside it is ever addressed: note 95 is a flat block (freqTable[96] is the
; PAUSE slot, never an interpolation anchor), every runtime position is
; clamped to FINE_BASE..FINE_PMAX = notes 0..95 fraction 0 (see the up/down
; slide arms in oliv3_ProcessTick), and every arpeggio offset is clamped to
; 95-note in oliv3_NextRow, so note+offset can never leave notes 0..95.
;
;   FINE_BASE        $8000   note  0 fraction  0
;   FINE_BASE+6143   $97FF   note 95 fraction 31
;   FINE_PMAX        $97C0   note 95 fraction  0   (slide/arp saturation)
; ---------------------------------------------------------------------------
BANK_REG        EQU     $A7E5   ; RAM page register for $6000-$9FFF (0..7)
FINE_BANK       EQU     6       ; page hosting the fine-pitch table
FINE_BASE       EQU     $8000   ; table start inside the banked window
FINE_NOTES      EQU     96      ; notes 0..95 (freqTable[96] is PAUSE)
FINE_STEP       EQU     64      ; bytes per semitone: 32 entries * 2 bytes
FINE_PMAX       EQU     FINE_BASE+95*FINE_STEP  ; last position (note 95, frac 0)
FINE_END        EQU     FINE_BASE+FINE_NOTES*FINE_STEP-1 ; $97FF, last byte

; ---------------------------------------------------------------------------
; START
; ---------------------------------------------------------------------------
oliv3_START:
        ORCC    #$50

        LDS     #oliv3_stackTop        ; private stack: see CODE_END below

        LDA     #$30
        TFR     A,DP

        JSR     oliv3_InitDAC


; ---------------------------------------------------------------------------
; 1. Parsing header
;
; Header:
;   0..3   TH3 + version (0x06)
;   4..5   orderCount
;   6      patCount0
;   7      patCount1
;   8      patCount2
;   9      freq entry count (fixed 97: notes 0..95 + pause)
;   10     V
;   11     I
;   12     S (sample count)
;   13..14 tempoEventCount
; ---------------------------------------------------------------------------
        LDX     #SONGDATA
        LEAX    4,X

        ; orderCount
        LDD     ,X
        STD     <oliv3_orderCount
        LEAX    2,X

        ; pattern count for each channel
        LDA     ,X+
        STA     <oliv3_patCount0

        LDA     ,X+
        STA     <oliv3_patCount1

        LDA     ,X+
        STA     <oliv3_patCount2

        ; N, V, I, S
        LDA     ,X+
        STA     <oliv3_N

        LDA     ,X+
        STA     <oliv3_V

        LDA     ,X+
        STA     <oliv3_I

        LDA     ,X+
        STA     <oliv3_S

        ; number of tempo events
        LDD     ,X
        STD     <oliv3_tempoEventCount
        LEAX    2,X


; ---------------------------------------------------------------------------
; 2. Calculating pointers
; ---------------------------------------------------------------------------

        ; tempoPtr = SONGDATA + HEADER_SIZE
        LDD     #SONGDATA+HEADER_SIZE
        STD     <oliv3_tempoPtr

        ; orderPtr = tempoPtr + tempoEventCount * 4
        LDD     <oliv3_tempoEventCount
        LSLB
        ROLA
        LSLB
        ROLA

        ADDD    <oliv3_tempoPtr
        STD     <oliv3_orderPtr
        STD     <oliv3_orderStart

        ; orderEnd = orderPtr + orderCount * 4
        LDD     <oliv3_orderCount
        LSLB
        ROLA
        LSLB
        ROLA

        ADDD    <oliv3_orderPtr
        STD     <oliv3_orderEnd

        ; dirPtr = orderEnd
        LDD     <oliv3_orderEnd
        STD     <oliv3_dirPtr

        ; patternDataBase =
        ; dirPtr + (patCount0 + patCount1 + patCount2) * 3
        LDA     <oliv3_patCount0
        ADDA    <oliv3_patCount1
        ADDA    <oliv3_patCount2

        LDB     #3
        MUL

        ADDD    <oliv3_dirPtr
        STD     <oliv3_patternDataBase


; ---------------------------------------------------------------------------
; 3. Relocating directory and calculating pattern size
; ---------------------------------------------------------------------------
        LDY     <oliv3_dirPtr

        LDD     #0
        STD     <oliv3_totalPatSize

        ; Channel 0
        LDB     <oliv3_patCount0
        JSR     oliv3_relocChannel

        ; Channel 1
        LDB     <oliv3_patCount1
        JSR     oliv3_relocChannel

        ; Channel 2
        LDB     <oliv3_patCount2
        JSR     oliv3_relocChannel


; ---------------------------------------------------------------------------
; 4. Calculating wavetable/frequency/PCM/volume/sample pointers
; ---------------------------------------------------------------------------

        ; wavePtr = patternDataBase + totalPatSize
        LDD     <oliv3_patternDataBase
        ADDD    <oliv3_totalPatSize
        STD     <oliv3_wavePtr

        ; freqPtr = wavePtr + I * 256
        LDD     <oliv3_wavePtr
        PSHS    D

        LDB     <oliv3_I
        CLRA
        EXG     A,B

        ADDD    ,S++
        STD     <oliv3_freqPtr

        ; pcmFreqPtr = freqPtr + N * 2
        LDD     <oliv3_freqPtr
        PSHS    D

        LDB     <oliv3_N
        CLRA
        LSLB
        ROLA

        ADDD    ,S++
        STD     <oliv3_pcmFreqPtr

        ; volPtr = pcmFreqPtr + N * 4
        LDD     <oliv3_pcmFreqPtr
        PSHS    D

        LDB     <oliv3_N
        CLRA
        LSLB
        ROLA
        LSLB
        ROLA

        ADDD    ,S++
        STD     <oliv3_volPtr

        ; sampleDirPtr = volPtr + V * 22
        LDD     <oliv3_volPtr
        PSHS    D

        LDA     <oliv3_V
        LDB     #22
        MUL

        ADDD    ,S++
        STD     <oliv3_sampleDirPtr

        ; sampleDataPtr = sampleDirPtr + S * 6   (6 bytes/entry: offset, length, loopStart)
        LDD     <oliv3_sampleDirPtr
        PSHS    D

        LDA <oliv3_S
        LDB #6
        MUL

        ADDD    ,S++
        STD     <oliv3_sampleDataPtr


; ---------------------------------------------------------------------------
; 5. Populate wavetable address table
; ---------------------------------------------------------------------------
        LDX     <oliv3_wavePtr
        LDB     <oliv3_I
        LDY     #oliv3_waveTableAddrs

        TSTB
        BEQ     oliv3_wavesDone

oliv3_loopWaves:
        STX     ,Y++
        LEAX    256,X
        DECB
        BNE     oliv3_loopWaves

oliv3_wavesDone:


; ---------------------------------------------------------------------------
; 5b. Build the banked fine-pitch table
;
; freqPtr is valid from step 4 on, and nothing between here and the first
; oliv3_ProcessTick reads $6000-$9FFF, so this is the safe window for it.
; The slide positions are seeded from the startup page so that a slide or an
; arpeggio on the very first tick can never index an uninitialised address.
; ---------------------------------------------------------------------------
        JSR     oliv3_BankSetup         ; map FINE_BANK, remember the old page
        JSR     oliv3_BuildFineTable

        LDD     #FINE_BASE
        STD     <oliv3_noteBase0
        STD     <oliv3_noteBase1
        STD     <oliv3_noteBase2w
        STD     <oliv3_slidePtr0
        STD     <oliv3_slidePtr1
        STD     <oliv3_slidePtr2w

        ; Arpeggio offset tables: one 3-byte entry per phase (0 = plain note,
        ; 1 = param>>4, 2 = param&$0F), all three rewritten per record by
        ; oliv3_NextRow.  There is no 4th entry: the phase steps 0 -> 1 -> 2 ->
        ; 0 through oliv3_arpNext, so entry 3 can never be indexed.
        CLR     <oliv3_arpOff0
        CLR     <oliv3_arpOff1
        CLR     <oliv3_arpOff2w

        LDA     <oliv3_bankSaved
        STA     BANK_REG                ; back to the startup page


; ---------------------------------------------------------------------------
; 6. Initialize repeat counters and first order
; ---------------------------------------------------------------------------
        CLR     <oliv3_repeatCnt0
        CLR     <oliv3_repeatCnt1
        CLR     <oliv3_repeatCnt2

        LDX     <oliv3_orderPtr
        JSR     oliv3_LoadOrderFromX


; ---------------------------------------------------------------------------
; 7. Initialize tempo
; ---------------------------------------------------------------------------
        JSR     oliv3_InitTempo


; ---------------------------------------------------------------------------
; 8. Reset phases
; ---------------------------------------------------------------------------
        CLR     <oliv3_phase0
        CLR     <oliv3_phase0+1

        CLR     <oliv3_phase1
        CLR     <oliv3_phase1+1

        CLR     <oliv3_phase2lo
        CLR     <oliv3_phase2lo+1
        CLR     <oliv3_phase2hi
        CLR     <oliv3_phase2hi+1

                CLR     <oliv3_ch2Mode
        CLR     <oliv3_phase2w
        CLR     <oliv3_phase2w+1

        ; Channel 2 wavetable fx state: must be explicit BEFORE the first
        ; oliv3_ProcessTick, so its ch2 block can never act on uninitialised
        ; state.  fxType2w = FX_NONE makes that block a plain read/restore of
        ; freq2w until a wavetable note record arms it.
        CLR     <oliv3_freq2w
        CLR     <oliv3_freq2w+1
        CLR     <oliv3_tempNote2w
        CLR     <oliv3_arpPhase2w
        CLR     <oliv3_fxParam2w
        CLR     <oliv3_keepNote2w
        LDA     #FX_NONE
        STA     <oliv3_fxType2w


; ---------------------------------------------------------------------------
; 9. Load first row
; ---------------------------------------------------------------------------
        JSR     oliv3_NextRow
        CLR     <oliv3_tick
        JSR     oliv3_ComputeTicks
        JSR     oliv3_ProcessTick       ; tick 0 of the first row
        LDD     <oliv3_tickLen
        STD     <oliv3_curTickLen
        JMP     oliv3_dispatch

; ---------------------------------------------------------------------------
; dispatch: sceglie il MainLoop in base alla modalita' del canale 2
; ---------------------------------------------------------------------------
oliv3_dispatch:
        LDU     <oliv3_curTickLen
        TST     <oliv3_ch2Mode
        LBNE    oliv3_MainLoopWave
        JMP     oliv3_MainLoop

; ---------------------------------------------------------------------------
; 10. MainLoop
; ---------------------------------------------------------------------------
oliv3_MainLoop:

        ; ---- Channel 0 ----
        LDD     <oliv3_phase0
        ADDD    <oliv3_freq0
        STD     <oliv3_phase0

        LDX     <oliv3_waveBase0
        LDB     <oliv3_phase0
        ABX
        LDA     ,X

        LDX     <oliv3_volBase0
        LDA     A,X
        STA     <oliv3_sum


        ; ---- Channel 1 ----
        LDD     <oliv3_phase1
        ADDD    <oliv3_freq1
        STD     <oliv3_phase1

        LDX     <oliv3_waveBase1
        LDB     <oliv3_phase1
        ABX
        LDA     ,X

        LDX     <oliv3_volBase1
        LDA     A,X
        ADDA    <oliv3_sum
        STA     <oliv3_sum


        ; ---- Channel 2 (PCM sample, 32-bit phase) ----
        ; phase2 = phase2 + freq2
        ;
        ; phase2lo and phase2hi form a 16.16 fixed-point accumulator.
        ; phase2hi is the integer sample index.

        ; Add fractional / low word.
        LDD     <oliv3_phase2lo
        ADDD    <oliv3_freq2lo
        STD     <oliv3_phase2lo

        ; Add high word plus carry from the low-word addition.
        LDA     <oliv3_phase2hi+1
        ADCA    <oliv3_freq2hi+1
        STA     <oliv3_phase2hi+1

        LDA     <oliv3_phase2hi
        ADCA    <oliv3_freq2hi
        STA     <oliv3_phase2hi


        ; ---- Read PCM sample ----
        ;
        ; In range:
        ;   LDX <sampleBase2  = 5
        ;   LEAX D,X          = 8
        ;   LDA ,X            = 4
        ;                       --
        ;                       17 cycles
        ;
        ; Out of range:
        ;   CLRA              = 2
        ;   6 x NOP           = 12
        ;   BRA               = 3
        ;                       --
        ;                       17 cycles
        ;
        ; Both paths therefore have exactly the same duration.

        LDD     <oliv3_phase2hi
        CMPD    <oliv3_sampleLen2
        BLO     oliv3_ch2InRange

oliv3_ch2WrapJmp:
        JMP     oliv3_ch2Silence         ; operando riscritto da NextRow / dal trampolino stesso

oliv3_ch2Wrap:
        LDD     <oliv3_loopBase2
        STD     <oliv3_sampleBase2
        LDD     <oliv3_loopLen2
        STD     <oliv3_sampleLen2
        CLR     <oliv3_phase2hi
        CLR     <oliv3_phase2hi+1
        LDX     #oliv3_ch2WrapFast
        STX     oliv3_ch2WrapJmp+1
        BRA     oliv3_ch2InRange

oliv3_ch2WrapFast:
        LDD     #0
        STD     <oliv3_phase2hi
        BRA     oliv3_ch2InRange

oliv3_ch2Silence:
        CLRA
        NOP
        NOP
        NOP
        NOP
        NOP
        NOP
        BRA     oliv3_ch2Merge


oliv3_ch2InRange:
        ; D = integer sample index.
        LDX     <oliv3_sampleBase2
        LEAX    D,X
        LDA     ,X


oliv3_ch2Merge:
        ; Apply channel-2 volume table, then add PCM to the two wavetable channels.
        LDX     <oliv3_volBase2
        LDA     A,X
        ADDA    <oliv3_sum


        ; ---- Send mixed 6-bit value to DAC ----
        STA     DAC_DATA


        ; ---- Row sample counter ----
        ; LEAU does not update the Z flag on 6809, so CMPU is required.
        LEAU    -1,U
        CMPU    #0
        BNE     oliv3_MainLoop

        JSR     oliv3_TickBoundary
        JMP     oliv3_dispatch

        CLR     <oliv3_songFinished
        JSR     oliv3_ResetTempo


oliv3_noSongRestart:
        JMP     oliv3_dispatch

oliv3_ResetTempo:
        ; playRow = 0
        CLR     <oliv3_currentRow
        CLR     <oliv3_currentRow+1

        ; tempoPtr = first event of tempo table
        LDD     #SONGDATA+HEADER_SIZE
        STD     <oliv3_tempoPtr

        ; Reload event 0 and prepare the next one
        JSR     oliv3_InitTempo

        RTS

; ---------------------------------------------------------------------------
; MainLoop WAVETABLE: ch2 si comporta come ch0/ch1.
; Padding 40 cicli per allineare al tempo del loop sample (C_LOOP = 200).
; ---------------------------------------------------------------------------
oliv3_MainLoopWave:

        ; ---- Channel 0 ----
        LDD     <oliv3_phase0
        ADDD    <oliv3_freq0
        STD     <oliv3_phase0
        LDX     <oliv3_waveBase0
        LDB     <oliv3_phase0
        ABX
        LDA     ,X
        LDX     <oliv3_volBase0
        LDA     A,X
        STA     <oliv3_sum

        ; ---- Channel 1 ----
        LDD     <oliv3_phase1
        ADDD    <oliv3_freq1
        STD     <oliv3_phase1
        LDX     <oliv3_waveBase1
        LDB     <oliv3_phase1
        ABX
        LDA     ,X
        LDX     <oliv3_volBase1
        LDA     A,X
        ADDA    <oliv3_sum
        STA     <oliv3_sum

        ; ---- 40 cicli di padding (D libero qui) ----
        MUL                              ; 11
        MUL                              ; 11
        NOP                              ; 2 x9 = 18
        NOP
        NOP
        NOP
        NOP
        NOP
        NOP
        NOP
        NOP

        ; ---- Channel 2 (wavetable, fase 16-bit come ch0/ch1) ----
        LDD     <oliv3_phase2w
        ADDD    <oliv3_freq2w
        STD     <oliv3_phase2w
        LDX     <oliv3_waveBase2
        LDB     <oliv3_phase2w
        ABX
        LDA     ,X
        LDX     <oliv3_volBase2
        LDA     A,X
        ADDA    <oliv3_sum
        STA     DAC_DATA

        LEAU    -1,U
        CMPU    #0
        BNE     oliv3_MainLoopWave

        JSR     oliv3_TickBoundary
        JMP     oliv3_dispatch   



; ---------------------------------------------------------------------------
; TickBoundary: called when the current tick has run out of samples.
; Sets oliv3_curTickLen for the next tick.
; ---------------------------------------------------------------------------
oliv3_TickBoundary:
        INC     <oliv3_tick
        LDA     <oliv3_tick
        CMPA    #TICKS_PER_ROW
        BHS     oliv3_rowEnd

        JSR     oliv3_ProcessTick

        LDA     <oliv3_tick
        CMPA    #TICKS_PER_ROW-1
        BEQ     oliv3_lastTick
        LDD     <oliv3_tickLen
        STD     <oliv3_curTickLen
        RTS

oliv3_lastTick:
        LDD     <oliv3_lastTickLen
        STD     <oliv3_curTickLen
        RTS

oliv3_rowEnd:
        JSR     oliv3_NextRow

        LDA     <oliv3_songFinished
        BEQ     oliv3_rowNoRestart
        CLR     <oliv3_songFinished
        JSR     oliv3_ResetTempo
oliv3_rowNoRestart:

        CLR     <oliv3_tick
        JSR     oliv3_ComputeTicks
        JSR     oliv3_ProcessTick       ; tick 0 of the new row
        LDD     <oliv3_tickLen
        STD     <oliv3_curTickLen
        RTS


; ---------------------------------------------------------------------------
; ComputeTicks: tickLen = samplesPerRow / 6 (min 1)
;               lastTickLen = tickLen + remainder
; ---------------------------------------------------------------------------
oliv3_ComputeTicks:
        LDD     <oliv3_samplesPerRow
        LDX     #0
oliv3_divLoop:
        CMPD    #TICKS_PER_ROW
        BLO     oliv3_divDone
        SUBD    #TICKS_PER_ROW
        LEAX    1,X
        BRA     oliv3_divLoop
oliv3_divDone:
        CMPX    #0
        BNE     oliv3_divNonZero
        LEAX    1,X                     ; guard: avoid a 65536-sample tick
oliv3_divNonZero:
        STX     <oliv3_tickLen
        ADDD    <oliv3_tickLen          ; D = remainder + tickLen
        STD     <oliv3_lastTickLen
        RTS


; ---------------------------------------------------------------------------
; ProcessTick
;
; Runs once per tick (six times per row) from oliv3_TickBoundary, never from
; inside the sample loop, so it cannot disturb the constant per-sample cycle
; budget.  It applies one effect per channel: nothing, a note-space slide up,
; a note-space slide down, or an arpeggio.  The slides and the arpeggio take
; the new pitch from the banked fine-pitch table built at startup by
; oliv3_BuildFineTable: a 16-bit *position* in note space
; (FINE_BASE + note*FINE_STEP + 2*fraction, i.e. already a table address) is
; advanced, clamped to FINE_BASE..FINE_PMAX, and the 16-bit frequency stored
; there is the pitch the sample loop plays.
;
; Arpeggio: pos = noteBase + arpOff[phase]*FINE_STEP, with the phase stepped
; 0 -> 1 -> 2 -> 0 through oliv3_arpNext.  Ticks per row is 6, i.e. exactly two
; 3-stage cycles, so every row restarts on phase 0 and the phase index is
; never greater than 2 (there is no 4th table entry to fall into).
;
; The tick length - and through it the row length - is calibrated in the
; exporter (thomsonBin2ch1pcmFx.cpp, calcSamplesPerRow) from a CONSTANT
; ProcessTick cost, so every path through this routine must take exactly the
; same number of cycles:
;
;       pad NOP + bank select ($A7E5 = FINE_BANK)    9 cycles
;       channel 0 block                             96 cycles
;       channel 1 block                             96 cycles
;       channel 2 wavetable block                   96 cycles
;       bank restore + RTS (oliv3_ptDone)           14 cycles
;       ------------------------------------------------------
;       oliv3_ProcessTick                          311 cycles  <- C_PT (exporter)
;
; The four effect paths of one channel differ by up to 54 cycles, so each
; cheaper path jumps into that channel's shared pad run, whose far end is the
; neediest arm; the arms then fall through into the next channel.  A channel
; block is therefore laid out as
;
;       dispatch (LDA/BEQ/CMPA/BEQ/CMPA/BEQ/BRA)    7..20 cycles, by path
;       arm                                        52..65 cycles, by path
;       pad run, entered at a per-path label       62/26/24/22 cycles left
;       ------------------------------------------------------
;       every path                                 96 cycles
;
; with the pad run
;
;       +62 oliv3_ptPadN0   PSHS X,Y,U + PULS X,Y,U (22) + 7 NOPs (14) + 26
;       +26 oliv3_ptPadU0   1 NOP
;       +24 oliv3_ptPadA0   1 NOP
;       +22 oliv3_ptPadD0   PSHS X,Y,U + PULS X,Y,U (22)
;
; Every entry point lands on an instruction boundary and none falls between a
; PSHS and its PULS, so all four paths keep the stack balanced.  A PSHS/PULS
; pair costs 22 cycles (11 each: 5 + 6 bytes), which is what makes the 22-cycle
; tail segment a single pair.  tools/check_cycles_fx06.js prices the pairs from
; their register lists (self-testing 11/11), rebuilds the 216 paths from the
; asm6809 listing and fails unless every one of them costs exactly 311 cycles.
;
; Only this routine moves the bank: the sample loop and NextRow always run on
; the page the player found at startup, which oliv3_ptDone restores.
; ---------------------------------------------------------------------------
oliv3_ProcessTick:
        NOP                             ;  2     2   pad (see the budget above)
        LDA     #FINE_BANK              ;  2     4
        STA     BANK_REG                ;  5     9   map the fine-table page


; ---- Channel 0 ------------------------------------------------------------
        LDA     <oliv3_fxType0          ;  4        4
        BEQ     oliv3_ptArp0            ;  3        7   FX_ARP
        CMPA    #$02                    ;  2        9
        BEQ     oliv3_ptDown0           ;  3       12   FX_DOWN
        CMPA    #$01                    ;  2       14
        BEQ     oliv3_ptUp0             ;  3       17   FX_UP
        BRA     oliv3_ptNone0           ;  3       20   FX_NONE


oliv3_ptNone0:
        ; No effect: the frequency keeps whatever it holds - a plain note's
        ; freqTable value, or the pitch the last slide left behind.  The
        ; value no-op but part of the isochrony budget, and it is what keeps a
        ; ch2 PCM sample rate alive (see the channel 2 block).
        LDD     >oliv3_freq0            ;  6       26
        STD     <oliv3_freq0            ;  5       31
        BRA     oliv3_ptPadN0           ;  3       34

oliv3_ptUp0:
        ; pos += 2*fxParam, clamped at FINE_PMAX (note 95, fraction 0): the
        ; table ends there, so a slide can never walk into the PAUSE note.
        LDB     <oliv3_fxParam0         ;  4       21
        CLRA                            ;  2       23
        LSLB                            ;  2       25
        ROLA                            ;  2       27   D = 2*param (<= 510)
        ADDD    <oliv3_slidePtr0        ;  6       33
        CMPD    #FINE_PMAX              ;  4       37
        BLS     oliv3_ptUpOk0           ;  3       40
        LDD     #FINE_PMAX              ;  3       43
        BRA     oliv3_ptUpSt0           ;  3       46
oliv3_ptUpOk0:
        NOP                             ;  2       42   pad
        NOP                             ;  2       44   pad
        NOP                             ;  2       46   pad
oliv3_ptUpSt0:
        STD     <oliv3_slidePtr0        ;  5       51
        TFR     D,X                     ;  6       57
        LDD     ,X                      ;  5       62   banked table read
        STD     <oliv3_freq0            ;  5       67
        BRA     oliv3_ptPadU0           ;  3       70

oliv3_ptDown0:
        ; pos -= 2*fxParam, clamped at FINE_BASE (note 0).  FINE_BASE is $8000,
        ; so wrapped below note 0 is simply A < $80 after the subtract.
        LDB     <oliv3_fxParam0         ;  4       16
        CLRA                            ;  2       18
        LSLB                            ;  2       20
        ROLA                            ;  2       22   D = 2*param (<= 510)
        STD     <oliv3_slideStep        ;  5       27
        LDD     <oliv3_slidePtr0        ;  5       32
        SUBD    >oliv3_slideStep        ;  7       39
        CMPA    #$80                    ;  2       41
        BHS     oliv3_ptDnOk0           ;  3       44
        LDD     #FINE_BASE              ;  3       47
        BRA     oliv3_ptDnSt0           ;  3       50
oliv3_ptDnOk0:
        NOP                             ;  2       46   pad
        NOP                             ;  2       48   pad
        NOP                             ;  2       50   pad
oliv3_ptDnSt0:
        STD     <oliv3_slidePtr0        ;  5       55
        TFR     D,X                     ;  6       61
        LDD     ,X                      ;  5       66   banked table read
        STD     <oliv3_freq0            ;  5       71
        BRA     oliv3_ptPadD0           ;  3       74

oliv3_ptArp0:
        ; Arpeggio: pos = noteBase + off*FINE_STEP.  The three offsets of the
        ; current phase live in the channel's 3-byte arpOff table
        ; (0, param>>4, param&$0F), both nibbles already clamped to 95-note by
        ; oliv3_NextRow, so the hot path only indexes it.
        ; The phase steps through oliv3_arpNext (1,2,0): a 3-entry table, so
        ; phase 3 cannot be produced and the 4th offset entry is gone.
        LDB     <oliv3_arpPhase0        ;  4       11
        LDX     #oliv3_arpOff0          ;  3       14
        ABX                             ;  3       17
        LDA     ,X                      ;  4       21   offset for this phase
        LDX     #oliv3_arpNext          ;  3       24
        LDB     B,X                     ;  5       29   0 -> 1 -> 2 -> 0
        STB     <oliv3_arpPhase0        ;  4       33
        LDB     #FINE_STEP              ;  2       35
        MUL                             ; 11       46   D = off*FINE_STEP
        ADDD    >oliv3_noteBase0        ;  7       53
        TFR     D,X                     ;  6       59
        LDD     ,X                      ;  5       64   banked table read
        STD     <oliv3_freq0            ;  5       69   arp REPLACES the frequency
        BRA     oliv3_ptPadA0           ;  3       72

; ---- Channel 0 isochrony pads ---------------------------------------------
; One shared run: each of the four paths enters at its own label and all four
; leave at oliv3_ptPadEnd0, which is channel 1's dispatch.  The residual at
; each entry point is what the arms above leave of the 96-cycle budget:
;
;       +62 at oliv3_ptPadN0   (none arm ends at 34)
;       +26 at oliv3_ptPadU0   (up   arm ends at 70)
;       +24 at oliv3_ptPadA0   (arp  arm ends at 72)
;       +22 at oliv3_ptPadD0   (down arm ends at 74)
;
; and the segments between them are 36 (pair + 7 NOPs), 2, 2 and 22 (one
; pair), i.e. 62 = 22+14+2+2+22.  A PSHS/PULS pair costs 22 cycles (11 each),
; and no entry point lands between a PSHS and its PULS, so every path returns
; with the stack exactly as it found it.
oliv3_ptPadN0:                         ; +62
        PSHS    X,Y,U                   ; 11       45
        PULS    X,Y,U                   ; 11       56
        NOP                             ;  2       58
        NOP                             ;  2       60
        NOP                             ;  2       62
        NOP                             ;  2       64
        NOP                             ;  2       66
        NOP                             ;  2       68
        NOP                             ;  2       70
oliv3_ptPadU0:                         ; +26
        NOP                             ;  2       72
oliv3_ptPadA0:                         ; +24
        NOP                             ;  2       74
oliv3_ptPadD0:                         ; +22
        PSHS    X,Y,U                   ; 11       85
        PULS    X,Y,U                   ; 11       96
oliv3_ptPadEnd0:

; ---- Channel 1 ------------------------------------------------------------
        LDA     <oliv3_fxType1          ;  4        4
        BEQ     oliv3_ptArp1            ;  3        7   FX_ARP
        CMPA    #$02                    ;  2        9
        BEQ     oliv3_ptDown1           ;  3       12   FX_DOWN
        CMPA    #$01                    ;  2       14
        BEQ     oliv3_ptUp1             ;  3       17   FX_UP
        BRA     oliv3_ptNone1           ;  3       20   FX_NONE


oliv3_ptNone1:
        ; No effect: the frequency keeps whatever it holds - a plain note's
        ; freqTable value, or the pitch the last slide left behind.  The
        ; value no-op but part of the isochrony budget, and it is what keeps a
        ; ch2 PCM sample rate alive (see the channel 2 block).
        LDD     >oliv3_freq1            ;  6       26
        STD     <oliv3_freq1            ;  5       31
        BRA     oliv3_ptPadN1           ;  3       34

oliv3_ptUp1:
        ; pos += 2*fxParam, clamped at FINE_PMAX (note 95, fraction 0): the
        ; table ends there, so a slide can never walk into the PAUSE note.
        LDB     <oliv3_fxParam1         ;  4       21
        CLRA                            ;  2       23
        LSLB                            ;  2       25
        ROLA                            ;  2       27   D = 2*param (<= 510)
        ADDD    <oliv3_slidePtr1        ;  6       33
        CMPD    #FINE_PMAX              ;  4       37
        BLS     oliv3_ptUpOk1           ;  3       40
        LDD     #FINE_PMAX              ;  3       43
        BRA     oliv3_ptUpSt1           ;  3       46
oliv3_ptUpOk1:
        NOP                             ;  2       42   pad
        NOP                             ;  2       44   pad
        NOP                             ;  2       46   pad
oliv3_ptUpSt1:
        STD     <oliv3_slidePtr1        ;  5       51
        TFR     D,X                     ;  6       57
        LDD     ,X                      ;  5       62   banked table read
        STD     <oliv3_freq1            ;  5       67
        BRA     oliv3_ptPadU1           ;  3       70

oliv3_ptDown1:
        ; pos -= 2*fxParam, clamped at FINE_BASE (note 0).  FINE_BASE is $8000,
        ; so wrapped below note 0 is simply A < $80 after the subtract.
        LDB     <oliv3_fxParam1         ;  4       16
        CLRA                            ;  2       18
        LSLB                            ;  2       20
        ROLA                            ;  2       22   D = 2*param (<= 510)
        STD     <oliv3_slideStep        ;  5       27
        LDD     <oliv3_slidePtr1        ;  5       32
        SUBD    >oliv3_slideStep        ;  7       39
        CMPA    #$80                    ;  2       41
        BHS     oliv3_ptDnOk1           ;  3       44
        LDD     #FINE_BASE              ;  3       47
        BRA     oliv3_ptDnSt1           ;  3       50
oliv3_ptDnOk1:
        NOP                             ;  2       46   pad
        NOP                             ;  2       48   pad
        NOP                             ;  2       50   pad
oliv3_ptDnSt1:
        STD     <oliv3_slidePtr1        ;  5       55
        TFR     D,X                     ;  6       61
        LDD     ,X                      ;  5       66   banked table read
        STD     <oliv3_freq1            ;  5       71
        BRA     oliv3_ptPadD1           ;  3       74

oliv3_ptArp1:
        ; Arpeggio: see the channel 0 arm.  3-byte offset table, both nibbles
        ; clamped by oliv3_NextRow, phase stepped through oliv3_arpNext
        ; (1,2,0) so phase 3 cannot be produced.
        LDB     <oliv3_arpPhase1        ;  4       11
        LDX     #oliv3_arpOff1          ;  3       14
        ABX                             ;  3       17
        LDA     ,X                      ;  4       21   offset for this phase
        LDX     #oliv3_arpNext          ;  3       24
        LDB     B,X                     ;  5       29   0 -> 1 -> 2 -> 0
        STB     <oliv3_arpPhase1        ;  4       33
        LDB     #FINE_STEP              ;  2       35
        MUL                             ; 11       46   D = off*FINE_STEP
        ADDD    >oliv3_noteBase1        ;  7       53
        TFR     D,X                     ;  6       59
        LDD     ,X                      ;  5       64   banked table read
        STD     <oliv3_freq1            ;  5       69   arp REPLACES the frequency
        BRA     oliv3_ptPadA1           ;  3       72

; ---- Channel 1 isochrony pads ---------------------------------------------
; Same shared run as channel 0 (see the residuals there); all four paths leave
; at oliv3_ptPadEnd1, which is the channel 2 dispatch.
oliv3_ptPadN1:                         ; +62
        PSHS    X,Y,U                   ; 11       45
        PULS    X,Y,U                   ; 11       56
        NOP                             ;  2       58
        NOP                             ;  2       60
        NOP                             ;  2       62
        NOP                             ;  2       64
        NOP                             ;  2       66
        NOP                             ;  2       68
        NOP                             ;  2       70
oliv3_ptPadU1:                         ; +26
        NOP                             ;  2       72
oliv3_ptPadA1:                         ; +24
        NOP                             ;  2       74
oliv3_ptPadD1:                         ; +22
        PSHS    X,Y,U                   ; 11       85
        PULS    X,Y,U                   ; 11       96
oliv3_ptPadEnd1:

; ---- Channel 2 wavetable path ---------------------------------------------
; fxType2w is FX_NONE whenever ch2 runs a PCM sample or is OFF, so the
; no-effect path above is what keeps a sample rate alive here.
        LDA     <oliv3_fxType2w          ;  4        4
        BEQ     oliv3_ptArp2w            ;  3        7   FX_ARP
        CMPA    #$02                    ;  2        9
        BEQ     oliv3_ptDown2w           ;  3       12   FX_DOWN
        CMPA    #$01                    ;  2       14
        BEQ     oliv3_ptUp2w             ;  3       17   FX_UP
        BRA     oliv3_ptNone2w           ;  3       20   FX_NONE


oliv3_ptNone2w:
        ; No effect: the frequency keeps whatever it holds - a plain note's
        ; freqTable value, or the pitch the last slide left behind.  The
        ; value no-op but part of the isochrony budget, and it is what keeps a
        ; ch2 PCM sample rate alive (see the channel 2 block).
        LDD     >oliv3_freq2w            ;  6       26
        STD     <oliv3_freq2w            ;  5       31
        BRA     oliv3_ptPadN2w           ;  3       34

oliv3_ptUp2w:
        ; pos += 2*fxParam, clamped at FINE_PMAX (note 95, fraction 0): the
        ; table ends there, so a slide can never walk into the PAUSE note.
        LDB     <oliv3_fxParam2w        ;  4       21
        CLRA                            ;  2       23
        LSLB                            ;  2       25
        ROLA                            ;  2       27   D = 2*param (<= 510)
        ADDD    <oliv3_slidePtr2w       ;  6       33
        CMPD    #FINE_PMAX              ;  4       37
        BLS     oliv3_ptUpOk2w          ;  3       40
        LDD     #FINE_PMAX              ;  3       43
        BRA     oliv3_ptUpSt2w          ;  3       46
oliv3_ptUpOk2w:
        NOP                             ;  2       42   pad
        NOP                             ;  2       44   pad
        NOP                             ;  2       46   pad
oliv3_ptUpSt2w:
        STD     <oliv3_slidePtr2w       ;  5       51
        TFR     D,X                     ;  6       57
        LDD     ,X                      ;  5       62   banked table read
        STD     <oliv3_freq2w           ;  5       67
        BRA     oliv3_ptPadU2w          ;  3       70

oliv3_ptDown2w:
        ; pos -= 2*fxParam, clamped at FINE_BASE (note 0).  FINE_BASE is $8000,
        ; so wrapped below note 0 is simply A < $80 after the subtract.
        LDB     <oliv3_fxParam2w        ;  4       16
        CLRA                            ;  2       18
        LSLB                            ;  2       20
        ROLA                            ;  2       22   D = 2*param (<= 510)
        STD     <oliv3_slideStep        ;  5       27
        LDD     <oliv3_slidePtr2w       ;  5       32
        SUBD    >oliv3_slideStep        ;  7       39
        CMPA    #$80                    ;  2       41
        BHS     oliv3_ptDnOk2w          ;  3       44
        LDD     #FINE_BASE              ;  3       47
        BRA     oliv3_ptDnSt2w          ;  3       50
oliv3_ptDnOk2w:
        NOP                             ;  2       46   pad
        NOP                             ;  2       48   pad
        NOP                             ;  2       50   pad
oliv3_ptDnSt2w:
        STD     <oliv3_slidePtr2w       ;  5       55
        TFR     D,X                     ;  6       61
        LDD     ,X                      ;  5       66   banked table read
        STD     <oliv3_freq2w           ;  5       71
        BRA     oliv3_ptPadD2w          ;  3       74

oliv3_ptArp2w:
        ; Arpeggio: see the channel 0 arm.  3-byte offset table, both nibbles
        ; clamped by oliv3_NextRow, phase stepped through oliv3_arpNext
        ; (1,2,0) so phase 3 cannot be produced.
        LDB     <oliv3_arpPhase2w       ;  4       11
        LDX     #oliv3_arpOff2w         ;  3       14
        ABX                             ;  3       17
        LDA     ,X                      ;  4       21   offset for this phase
        LDX     #oliv3_arpNext          ;  3       24
        LDB     B,X                     ;  5       29   0 -> 1 -> 2 -> 0
        STB     <oliv3_arpPhase2w       ;  4       33
        LDB     #FINE_STEP              ;  2       35
        MUL                             ; 11       46   D = off*FINE_STEP
        ADDD    >oliv3_noteBase2w       ;  7       53
        TFR     D,X                     ;  6       59
        LDD     ,X                      ;  5       64   banked table read
        STD     <oliv3_freq2w           ;  5       69   arp REPLACES the frequency
        BRA     oliv3_ptPadA2w          ;  3       72

; ---- Channel 2 (wavetable path) isochrony pads ----------------------------
; Same shared run as channel 0; all four paths leave at oliv3_ptPadEnd2w,
; which is oliv3_ptDone.
oliv3_ptPadN2w:                        ; +62
        PSHS    X,Y,U                   ; 11       45
        PULS    X,Y,U                   ; 11       56
        NOP                             ;  2       58
        NOP                             ;  2       60
        NOP                             ;  2       62
        NOP                             ;  2       64
        NOP                             ;  2       66
        NOP                             ;  2       68
        NOP                             ;  2       70
oliv3_ptPadU2w:                        ; +26
        NOP                             ;  2       72
oliv3_ptPadA2w:                        ; +24
        NOP                             ;  2       74
oliv3_ptPadD2w:                        ; +22
        PSHS    X,Y,U                   ; 11       85
        PULS    X,Y,U                   ; 11       96
oliv3_ptPadEnd2w:
; ---- restore the page the player started with -----------------------------
; Single exit path: every channel block above falls through to here.
oliv3_ptDone:
        LDA     <oliv3_bankSaved        ;  4   301   page found at startup
        STA     BANK_REG                ;  5   306
        RTS                             ;  5   311

; ---------------------------------------------------------------------------
; arpNext - successor of oliv3_arpPhase0/1/2w (0 -> 1 -> 2 -> 0).  Ticks per
; row is 6, i.e. exactly two 3-stage cycles, so every row restarts on phase 0.
; It is a 3-entry table on purpose: the old INCA/ANDA #$03 pair could produce
; phase 3 and needed a 4th (always zero) entry in each arpOff table.
; ---------------------------------------------------------------------------
oliv3_arpNext:
        FCB     1, 2, 0


; ---------------------------------------------------------------------------
; oliv3_ArpOffsets
;
; Fills one 3-byte arpeggio offset table for the fine-pitch table:
;
;       table[0] = 0                    phase 0: the plain note
;       table[1] = min(param>>4, lim)   phase 1: the high nibble
;       table[2] = min(param&$0F, lim)  phase 2: the low nibble
;       lim      = max(0, 95 - note)
;
; The clamp is what makes the 6144-byte table sufficient: ProcessTick computes
; noteBase + off*FINE_STEP, so capping off at 95-note keeps every arpeggio
; address inside notes 0..95.  A PAUSE note (96) yields lim = 0, i.e. the
; arpeggio stays on the clamped note base - the same pitch the v0x06
; freqTable[min(note+off,95)] lookup produced.
;
; in:  A = fxParam, B = base note (0..96), X = the 3-byte table
; out: table filled; A, B and the condition codes are scratch
; preserves X and U (U is the sample counter in the main loop, X the pattern
; pointer at every call site in oliv3_NextRow).
; ---------------------------------------------------------------------------
oliv3_ArpOffsets:
        PSHS    X,U,A,B                 ;  11   [,S=A] [1,S=B] [2,S=X] [4,S=U]
        TFR     X,U                     ;  6   U = table

        ; ---- lim = max(0, 95 - note) -------------------------------------
        ; Parked in table[0] while the two nibbles are clamped, then cleared:
        ; table[0] is the phase-0 offset, i.e. the plain note.
        LDB     #FINE_NOTES-1           ;  2
        SUBB    1,S                     ;  4   1,S = B (the note)
        BPL     oliv3_aoLim1            ;  3
        CLRB                            ;  2   note > 95 (PAUSE) -> no offset
oliv3_aoLim1:
        STB     ,U                      ;  4

        ; ---- entry 1 = min(param>>4, lim) ---------------------------------
        LDA     ,S                      ;  4   ,S = A (the parameter)
        LSRA                            ;  2
        LSRA                            ;  2
        LSRA                            ;  2
        LSRA                            ;  2
        CMPA    ,U                      ;  4   A - lim: BLO when A < lim
        BLO     oliv3_aoHi              ;  3
        LDA     ,U                      ;  4
oliv3_aoHi:
        STA     1,U                     ;  4

        ; ---- entry 2 = min(param&$0F, lim) --------------------------------
        LDB     ,S                      ;  4
        ANDB    #$0F                    ;  2
        CMPB    ,U                      ;  4
        BLO     oliv3_aoLo              ;  3
        LDB     ,U                      ;  4
oliv3_aoLo:
        STB     2,U                     ;  4
        CLR     ,U                      ;  6   phase 0 is always the plain note
        PULS    A,B,U,X,PC              ;  12


; ---------------------------------------------------------------------------
; relocChannel
;
; Directory entry:
;   word dataOffset relative to SONGDATA
;   byte physicalLength
;
; Converts dataOffset to absolute address by adding SONGDATA.
; ---------------------------------------------------------------------------
oliv3_relocChannel:
        STB     <oliv3_patRemaining

oliv3_relocLoop:
        ; dataOffset
        LDD     ,Y
        ADDD    #SONGDATA
        STD     ,Y

        ; totalPatSize += physicalLength * 6
        LDB     2,Y
        LDA     #ROW_SIZE
        MUL

        ADDD    <oliv3_totalPatSize
        STD     <oliv3_totalPatSize

        ; next directory entry
        LEAY    3,Y

        DEC     <oliv3_patRemaining
        BNE     oliv3_relocLoop

        RTS


; ---------------------------------------------------------------------------
; LoadOrderFromX
; ---------------------------------------------------------------------------
oliv3_LoadOrderFromX:
        ; Reset repeat counters
        CLR     <oliv3_repeatCnt0
        CLR     <oliv3_repeatCnt1
        CLR     <oliv3_repeatCnt2

        ; Read order
        LDA     ,X+
        STA     <oliv3_patId0

        LDA     ,X+
        STA     <oliv3_patId1

        LDA     ,X+
        STA     <oliv3_patId2

        LDA     ,X+
        STA     <oliv3_rowRemain


        ; patternPtr0 = dirPtr + patId0 * 3
        LDD     <oliv3_dirPtr
        PSHS    D

        LDA     <oliv3_patId0
        LDB     #3
        MUL

        ADDD    ,S++
        STD     <oliv3_patternPtr0


        ; patternPtr1 =
        ; dirPtr + patCount0*3 + patId1*3
        LDD     <oliv3_dirPtr
        PSHS    D

        LDA     <oliv3_patCount0
        LDB     #3
        MUL

        ADDD    ,S++
        PSHS    D

        LDA     <oliv3_patId1
        LDB     #3
        MUL

        ADDD    ,S++
        STD     <oliv3_patternPtr1


        ; patternPtr2 =
        ; dirPtr + (patCount0+patCount1)*3 + patId2*3
        LDD     <oliv3_dirPtr
        PSHS    D

        LDA     <oliv3_patCount0
        ADDA    <oliv3_patCount1
        LDB     #3
        MUL

        ADDD    ,S++
        PSHS    D

        LDA     <oliv3_patId2
        LDB     #3
        MUL

        ADDD    ,S++
        STD     <oliv3_patternPtr2


        ; Read already relocated addresses
        LDX     <oliv3_patternPtr0
        LDD     ,X
        STD     <oliv3_patternPtr0

        LDX     <oliv3_patternPtr1
        LDD     ,X
        STD     <oliv3_patternPtr1

        LDX     <oliv3_patternPtr2
        LDD     ,X
        STD     <oliv3_patternPtr2


        ; Advance orderPtr
        LDD     <oliv3_orderPtr
        ADDD    #4
        STD     <oliv3_orderPtr

        ; Wrap order
        CMPD    <oliv3_orderEnd
        BLO     oliv3_noOrderWrap

        ; End of song: signal loop
        LDD     <oliv3_orderStart
        STD     <oliv3_orderPtr

        LDA     #1
        STA     <oliv3_songFinished

oliv3_noOrderWrap:
        RTS


; ---------------------------------------------------------------------------
; InitTempo
;
; tempoPtr points to the first event:
;
;   word absoluteRow
;   word samplesPerRow
; ---------------------------------------------------------------------------
oliv3_InitTempo:
        CLR     <oliv3_currentRow
        CLR     <oliv3_currentRow+1

        LDD     <oliv3_tempoEventCount
        BEQ     oliv3_tempoTableInvalid

        STD     <oliv3_tempoEventsLeft

        LDX     <oliv3_tempoPtr

        ; Skip absoluteRow of initial event
        LEAX    2,X

        ; Read initial samplesPerRow
        LDD     ,X
        STD     <oliv3_samplesPerRow
        STD     <oliv3_rowCounter
        LEAX    2,X

        ; Remaining eventCount - 1 events
        LDD     <oliv3_tempoEventsLeft
        SUBD    #1
        STD     <oliv3_tempoEventsLeft

        ; X points to next event
        STX     <oliv3_tempoPtr

        BEQ     oliv3_noMoreTempoEvents

        ; Preload the row of the next event
        LDD     ,X
        STD     <oliv3_nextTempoRow

        RTS

oliv3_noMoreTempoEvents:
        LDD     #$FFFF
        STD     <oliv3_nextTempoRow

        RTS

oliv3_tempoTableInvalid:
        LDD     #1
        STD     <oliv3_samplesPerRow
        STD     <oliv3_rowCounter

        CLR     <oliv3_tempoEventsLeft

        LDD     #$FFFF
        STD     <oliv3_nextTempoRow

        RTS


; ---------------------------------------------------------------------------
; CheckTempo
;
; currentRow = row about to be loaded
; tempoPtr points to the next unapplied event
; ---------------------------------------------------------------------------
oliv3_CheckTempo:
        LDD     <oliv3_tempoEventsLeft
        BEQ     oliv3_checkTempoDone

        LDD     <oliv3_currentRow
        CMPD    <oliv3_nextTempoRow
        BNE     oliv3_checkTempoDone

        ; tempoPtr points to:
        ; word absoluteRow
        ; word samplesPerRow
        LDX     <oliv3_tempoPtr

        ; Skip absoluteRow
        LEAX    2,X

        ; Load samplesPerRow
        LDD     ,X
        STD     <oliv3_samplesPerRow

        ; Next event
        LEAX    2,X
        STX     <oliv3_tempoPtr

        ; Consume event
        LDD     <oliv3_tempoEventsLeft
        SUBD    #1
        STD     <oliv3_tempoEventsLeft

        BEQ     oliv3_tempoFinished

        ; Preload next absoluteRow
        LDX     <oliv3_tempoPtr
        LDD     ,X
        STD     <oliv3_nextTempoRow

        RTS

oliv3_tempoFinished:
        LDD     #$FFFF
        STD     <oliv3_nextTempoRow

oliv3_checkTempoDone:
        RTS


; ---------------------------------------------------------------------------
; NextRow
; ---------------------------------------------------------------------------
oliv3_NextRow:
        ; Apply tempo for the row about to be loaded
        JSR     oliv3_CheckTempo


        ; ---- Channel 0 ----
        LDA     <oliv3_repeatCnt0
        LBNE    oliv3_skipRead0

        LDX     <oliv3_patternPtr0

        LDA     2,X                     ; volume byte: bit 7 = volume-only
        LBMI    oliv3_volOnly0

        LDA     ,X+                     ; noteIdx (0..96, or 0xFE = keep)
        CMPA    #NOTE_KEEP
        BNE     oliv3_noteReady0
        LDA     #1
        STA     <oliv3_keepNote0        ; keep: tempNote0 stays the current note
        BRA     oliv3_noteDone0

oliv3_noteReady0:
        STA     <oliv3_tempNote0        ; new note (arp base for ProcessTick)
        CLR     <oliv3_keepNote0
        ; Note base address in the banked fine table: FINE_BASE + note*FINE_STEP
        ; (A = note -> D = 0..6080), saturated at FINE_PMAX.  This is both the
        ; arpeggio base and the slide position a new note re-triggers from.
        ; The PAUSE note (96) would land one block past the last entry ($9800),
        ; which the 6144-byte table does not have: it clamps like any other
        ; overshoot, so an arpeggio on a PAUSE row plays note 95 - exactly what
        ; the old freqTable[min(note+off,95)] lookup did.  Clobbers A/B; X (the
        ; record pointer) and the DP note byte are left alone.
        LDB     #FINE_STEP
        MUL
        ADDD    #FINE_BASE
        CMPD    #FINE_PMAX
        BLS     oliv3_nbOk0
        LDD     #FINE_PMAX
oliv3_nbOk0:
        STD     <oliv3_noteBase0
        STD     <oliv3_slidePtr0        ; new note -> slide position re-triggers

oliv3_noteDone0:
        LDB     ,X+
        STB     <oliv3_tempInst0

        LDA     ,X+
        STA     <oliv3_tempVol0

        LDB     ,X+                     ; fxType
        LDA     ,X+                     ; fxParam
        BNE     oliv3_fxOk0             ; param != 0: arp / slide with a delta
        TSTB
        BNE     oliv3_fxOk0             ; (0x01|0x02, 0x00): slide of 0, keep it
        LDB     #FX_NONE                ; (0x00, 0x00) = no effect: ProcessTick
                                        ; would otherwise arp with a 0 offset
                                        ; and snap freq back to freqTable[note]
oliv3_fxOk0:
        STB     <oliv3_fxType0
        STA     <oliv3_fxParam0
        ; Arpeggio offsets for the fine table: recomputed on every record that
        ; carries FX_ARP, from THIS record's parameter and the channel's
        ; CURRENT base note, and both nibbles clamped to 95-note (see
        ; oliv3_ArpOffsets).  A new note therefore re-clamps an arpeggio whose
        ; effect memory continues, while a keep/volume row (same tempNote0)
        ; recomputes the identical table and never rebases the note.
        TSTB
        BNE     oliv3_fxOffDone0
        PSHS    X                       ; X = the record pointer at this point
        LDB     <oliv3_tempNote0
        LDX     #oliv3_arpOff0
        JSR     oliv3_ArpOffsets        ; in: A = param, B = note, X = table
        PULS    X
oliv3_fxOffDone0:

        LDB     ,X+                     ; repeat (offset 5, read LAST)
        STB     <oliv3_repeatCnt0

        STX     <oliv3_patternPtr0

        ; Wavetable
        LDX     #oliv3_waveTableAddrs
        LDB     <oliv3_tempInst0
        LSLB
        ABX
        LDX     ,X
        STX     <oliv3_waveBase0

        ; Volume (applied on every record, including a 0xFE "keep" row)
        LDA     <oliv3_tempVol0
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase0

        ; 0xFE "keep": freq0 still holds the slid/arped pitch and phase0 /
        ; arpPhase0 are still valid, so only the fx/vol/ins bytes apply.
        TST     <oliv3_keepNote0
        BNE     oliv3_doneCh0

        ; Frequency
        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote0
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq0

        ; New note: reset waveform phase and arpeggio phase
        CLR     <oliv3_phase0
        CLR     <oliv3_phase0+1
        CLR     <oliv3_arpPhase0

        BRA     oliv3_doneCh0

oliv3_skipRead0:
        DEC     <oliv3_repeatCnt0

oliv3_doneCh0:

        ; ---- Channel 1 ----
        LDA     <oliv3_repeatCnt1
        LBNE    oliv3_skipRead1

        LDX     <oliv3_patternPtr1

        LDA     2,X                     ; volume byte: bit 7 = volume-only
        LBMI    oliv3_volOnly1

        LDA     ,X+                     ; noteIdx (0..96, or 0xFE = keep)
        CMPA    #NOTE_KEEP
        BNE     oliv3_noteReady1
        LDA     #1
        STA     <oliv3_keepNote1        ; keep: tempNote1 stays the current note
        BRA     oliv3_noteDone1

oliv3_noteReady1:
        STA     <oliv3_tempNote1        ; new note (arp base for ProcessTick)
        CLR     <oliv3_keepNote1
        LDB     #FINE_STEP              ; note base / slide re-trigger (ch0 above)
        MUL
        ADDD    #FINE_BASE
        CMPD    #FINE_PMAX              ; PAUSE note 96 saturates, see ch0
        BLS     oliv3_nbOk1
        LDD     #FINE_PMAX
oliv3_nbOk1:
        STD     <oliv3_noteBase1
        STD     <oliv3_slidePtr1

oliv3_noteDone1:
        LDB     ,X+
        STB     <oliv3_tempInst1

        LDA     ,X+
        STA     <oliv3_tempVol1

        LDB     ,X+                     ; fxType
        LDA     ,X+                     ; fxParam
        BNE     oliv3_fxOk1             ; param != 0: arp / slide with a delta
        TSTB
        BNE     oliv3_fxOk1             ; (0x01|0x02, 0x00): slide of 0, keep it
        LDB     #FX_NONE                ; (0x00, 0x00) = no effect (see channel 0)
oliv3_fxOk1:
        STB     <oliv3_fxType1
        STA     <oliv3_fxParam1
        TSTB                            ; arp offsets, clamped (see channel 0)
        BNE     oliv3_fxOffDone1
        PSHS    X
        LDB     <oliv3_tempNote1
        LDX     #oliv3_arpOff1
        JSR     oliv3_ArpOffsets
        PULS    X
oliv3_fxOffDone1:

        LDB     ,X+                     ; repeat (offset 5, read LAST)
        STB     <oliv3_repeatCnt1

        STX     <oliv3_patternPtr1

        ; Wavetable
        LDX     #oliv3_waveTableAddrs
        LDB     <oliv3_tempInst1
        LSLB
        ABX
        LDX     ,X
        STX     <oliv3_waveBase1

        ; Volume (applied on every record, including a 0xFE "keep" row)
        LDA     <oliv3_tempVol1
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase1

        ; 0xFE "keep": freq1 still holds the slid/arped pitch and phase1 /
        ; arpPhase1 are still valid, so only the fx/vol/ins bytes apply.
        TST     <oliv3_keepNote1
        BNE     oliv3_doneCh1

        ; Frequency
        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote1
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq1

        ; New note: reset waveform phase and arpeggio phase
        CLR     <oliv3_phase1
        CLR     <oliv3_phase1+1
        CLR     <oliv3_arpPhase1

        BRA     oliv3_doneCh1

oliv3_skipRead1:
        DEC     <oliv3_repeatCnt1

oliv3_doneCh1:

        ; ---- Channel 2 (PCM sample or shared wavetable) ----
        LDA     <oliv3_repeatCnt2
        LBNE     oliv3_skipRead2

        LDX     <oliv3_patternPtr2

        LDA     ,X+                     ; noteIdx (meaning depends on ins bit 7)
        STA     <oliv3_tempNote2

        LDB     ,X+                     ; insIdx (bit 7 = shared wavetable)
        STB     <oliv3_tempInst2

        LDA     ,X+                     ; volIdx
        STA     <oliv3_tempVol2

oliv3_fxPair2:                          ; (label only: the fx-decode check in
                                        ;  tools/emulate_fx06.js starts here)
        LDB     ,X+                     ; fxType
        LDA     ,X+                     ; fxParam

        ; (0x00, 0x00) -> FX_NONE, exactly as on ch0/ch1: arpeggio with a zero
        ; parameter would snap freq2w back to freqTable[tempNote2w].  The pair
        ; is stored for both paths; the sample path then forces FX_NONE.
        BNE     oliv3_fxOk2w            ; param != 0: arp / slide with a delta
        TSTB
        BNE     oliv3_fxOk2w            ; (0x01|0x02, 0x00): slide of 0, keep it
        LDB     #FX_NONE                ; (0x00, 0x00) = no effect
oliv3_fxOk2w:
        STB     <oliv3_fxType2w
        STA     <oliv3_fxParam2w
        ; No arpeggio-offset computation here: on this channel tempNote2w (the
        ; base note) is only known after the ins bit 7 dispatch, so the offsets
        ; are built in oliv3_ch2wIns, which both the new-note and the keep path
        ; reach.  The sample path never gets there and forces FX_NONE below.
oliv3_fxOffDone2w:

        LDB     ,X+                     ; repeat (offset 5, read LAST)
        STB     <oliv3_repeatCnt2

        STX     <oliv3_patternPtr2

        ; Volume (applied on every new record, on both paths)
        LDA     <oliv3_tempVol2
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase2

        ; ins bit 7: 1 = shared wavetable (full fx, mirror of ch0/ch1),
        ;            0 = PCM sample (v1: fx bytes are ignored)
        LDA     <oliv3_tempInst2
        LBMI    oliv3_ch2wStart

        ; ---- PCM sample record ----
        ; The wavetable fx stage of oliv3_ProcessTick runs unconditionally, so
        ; put it in its inert state here: freq2w / tempNote2w / arpPhase2w are
        ; NOT maintained on the sample path and must never be acted upon.
        LDB     #FX_NONE
        STB     <oliv3_fxType2w

        ; Note byte dispatch (sample path):
        ;   0xFF = continue (keep pitch/sample)
        ;   0x60 = note off (silence)
        ;   else = trigger note 0..95
        LDA     <oliv3_tempNote2
        CMPA    #$FF
        LBEQ     oliv3_doneCh2

        CMPA    #$60
        LBEQ     oliv3_offCh2

        ; ---- Trigger note ----
        ; freq2 = pcmFreqPtr + note * 4
        TFR     A,B
        CLRA
        LSLB
        ROLA
        LSLB
        ROLA
        ADDD    <oliv3_pcmFreqPtr
        TFR     D,X
        LDD     ,X
        STD     <oliv3_freq2lo
        LDD     2,X
        STD     <oliv3_freq2hi

        ; sampleBase2 = sampleDataPtr + offset
        ; sampleLen2  = length (End)
        ; loopStart   = Start del loop ($FFFF = no loop)
        ; (ins bit 7 was already dispatched above: wavetable records never
        ;  reach this point, so the index used here is a plain sample index.)
        CLR     <oliv3_ch2Mode
        LDA     <oliv3_tempInst2        ; MUL is A*B, and A no longer holds ins
        LDB     #6                      ; 6 byte per entry nella directory!
        MUL
        ADDD    <oliv3_sampleDirPtr
        TFR     D,X

        ; 1) Calcola base assoluta del sample in RAM
        LDD     ,X                      ; offset relativo
        ADDD    <oliv3_sampleDataPtr
        STD     <oliv3_sampleBase2

        ; 2) Lunghezza totale (End)
        LDD     2,X
        STD     <oliv3_sampleLen2

        ; 3) Controllo loop: Start è $FFFF?
        LDD     4,X                     ; loopStart
        CMPD    #$FFFF
        LBEQ    oliv3_trigNoLoop2       ; long form: the ch2w block grew

        ; --- Sample CON loop: precomputa parametri ---
        ; oliv3_loopBase2 = sampleBase2 + loopStart
        ADDD    <oliv3_sampleBase2
        STD     <oliv3_loopBase2

        ; oliv3_loopLen2 = End - loopStart
        LDD     2,X                     ; rileggi End
        SUBD    4,X                     ; End - Start
        STD     <oliv3_loopLen2

        ; Imposta il salto di wrap alla routine di transizione (prima ripetizione)
        LDD     #oliv3_ch2Wrap
        STD     oliv3_ch2WrapJmp+1
        BRA     oliv3_trigResetPhase2

; ---------------------------------------------------------------------------
; Wavetable record on channel 2 (mirror of the ch0/ch1 record path).
;
; Note byte:
;   0xFE          = keep (v0x06): apply fx / volume / instrument, preserve
;                   freq2w, phase2w and the arpeggio base tempNote2w
;   0xFF          = legacy keep (pre-v0x06 ch2 wavetable records): same
;   0x60          = OFF (silence).  This wins over the "pause" note: on
;                   channel 2 the 0x60 sentinel is checked first, so note 96
;                   is only reachable as a note index on channels 0/1.
;   0..95         = new note
; Neither 0xFE nor 0xFF may be stored in tempNote2w or index freqPtr.
;
; A keep is honoured only while a wavetable note is active.  ch2Mode is set by
; the new-note path below and cleared by a sample trigger or OFF, so
; ch2Mode == 0 means freq2w / arpPhase2w hold no valid state: the keep is then
; ignored and the wavetable fx stage is left inert (see oliv3_ch2wKeepVoid).
; ---------------------------------------------------------------------------
oliv3_ch2wStart:
        LDA     <oliv3_tempNote2
        CMPA    #NOTE_KEEP              ; 0xFE
        BEQ     oliv3_ch2wDoKeep
        CMPA    #$FF                    ; legacy keep
        BEQ     oliv3_ch2wDoKeep
        CMPA    #$60                    ; note off
        LBEQ    oliv3_offCh2

        ; ---- New note 0..95 ----
        STA     <oliv3_tempNote2w       ; arp base (never 0xFE / 0xFF)
        CLR     <oliv3_keepNote2w
        LDB     #FINE_STEP              ; note base / slide re-trigger (ch0 above)
        MUL
        ADDD    #FINE_BASE
        CMPD    #FINE_PMAX              ; PAUSE note 96 saturates, see ch0
        BLS     oliv3_nbOk2w
        LDD     #FINE_PMAX
oliv3_nbOk2w:
        STD     <oliv3_noteBase2w
        STD     <oliv3_slidePtr2w
        BRA     oliv3_ch2wIns

oliv3_ch2wDoKeep:
        ; "keep" keeps the pitch/phase/arp base: only valid with a live note
        TST     <oliv3_ch2Mode
        LBEQ    oliv3_ch2wKeepVoid
        LDA     #1
        STA     <oliv3_keepNote2w       ; tempNote2w stays the current note
        BRA     oliv3_ch2wIns

oliv3_ch2wKeepVoid:
        ; No wavetable note is active: there is nothing to keep and the fx
        ; stage must not act on stale freq2w / tempNote2w.  Leave ch2 as it
        ; is (silent sample or OFF) and force FX_NONE.
        LDB     #FX_NONE
        STB     <oliv3_fxType2w
        BRA     oliv3_doneCh2

oliv3_ch2wIns:
        ; waveBase2 = waveTableAddrs[insIdx & 0x7F]
        LDB     <oliv3_tempInst2
        ANDB    #$7F
        LSLB
        LDX     #oliv3_waveTableAddrs
        ABX
        LDX     ,X
        STX     <oliv3_waveBase2

        ; Arpeggio offsets for the fine table.  This is the channel-2
        ; equivalent of the ch0/ch1 code in oliv3_fxOkX, and it sits here
        ; because tempNote2w is only valid from this point on.  It runs for
        ; both the new-note and the keep path, so an arpeggio whose effect
        ; memory continues is re-clamped against the note that is actually
        ; sounding, while a keep/volume row recomputes the identical table.
        LDA     <oliv3_fxType2w
        BNE     oliv3_ch2wOffDone
        LDA     <oliv3_fxParam2w
        LDB     <oliv3_tempNote2w
        LDX     #oliv3_arpOff2w
        JSR     oliv3_ArpOffsets
oliv3_ch2wOffDone:

        ; "keep": freq2w still holds the slid/arped pitch and phase2w /
        ; arpPhase2w are still valid, so only the fx/vol/ins bytes apply.
        TST     <oliv3_keepNote2w
        BNE     oliv3_doneCh2

        ; Frequency
        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote2w
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq2w

        ; New note: reset waveform phase and arpeggio phase
        CLR     <oliv3_phase2w
        CLR     <oliv3_phase2w+1
        CLR     <oliv3_arpPhase2w

        LDA     #1
        STA     <oliv3_ch2Mode
        BRA     oliv3_doneCh2

oliv3_trigNoLoop2:
        ; Sample SENZA loop: al termine va in silenzio
        LDD     #oliv3_ch2Silence
        STD     oliv3_ch2WrapJmp+1

oliv3_trigResetPhase2:
        ; Reset 32-bit phase
        LDD     #0
        STD     <oliv3_phase2lo
        STD     <oliv3_phase2hi

        BRA     oliv3_doneCh2

oliv3_offCh2:
        CLR     <oliv3_ch2Mode
        ; OFF: the wavetable fx stage must be inert (no live note to act on)
        LDB     #FX_NONE
        STB     <oliv3_fxType2w
        ; Note OFF / Silence: lunghezza 0 forza il bounds check a fallire subito
        LDD     #0
        STD     <oliv3_sampleLen2
        STD     <oliv3_phase2lo
        STD     <oliv3_phase2hi

        ; Indirizza il wrap verso il silenzio
        LDD     #oliv3_ch2Silence
        STD     oliv3_ch2WrapJmp+1

        BRA     oliv3_doneCh2
oliv3_skipRead2:
        DEC     <oliv3_repeatCnt2

oliv3_doneCh2:

        ; End of order/row
        DEC     <oliv3_rowRemain
        LDA     <oliv3_rowRemain
        BNE     oliv3_noNewOrder

        LDX     <oliv3_orderPtr
        JSR     oliv3_LoadOrderFromX

oliv3_noNewOrder:
        ; Next row
        LDD     <oliv3_currentRow
        ADDD    #1
        STD     <oliv3_currentRow

        RTS
; ---------------------------------------------------------------------------
; Volume-only record (bit 7 of the volume byte) - cold path, reached with a
; long branch from channel 0/1. Re-points the volume base only: the note and
; instrument bytes are the running values, so nothing is rebased and no phase
; (waveform or arpeggio) is reset. Effects still apply. No new RAM.
; ---------------------------------------------------------------------------
oliv3_volOnly0:
        LDA     ,X+                     ; noteIdx (the running value: ignored)
        LDA     ,X+                     ; insIdx  (the running value: ignored)
        LDA     ,X+                     ; volIdx
        STA     <oliv3_tempVol0
        LDB     ,X+                     ; fxType
        LDA     ,X+                     ; fxParam
        BNE     oliv3_voFxOk0           ; param != 0: arp / slide with a delta
        TSTB
        BNE     oliv3_voFxOk0           ; (0x01|0x02, 0x00): slide of 0, keep it
        LDB     #FX_NONE                ; (0x00, 0x00) = no effect (see ch0 main)
oliv3_voFxOk0:
        STB     <oliv3_fxType0
        STA     <oliv3_fxParam0
        TSTB
        BNE     oliv3_voFxOffDone0
        PSHS    X
        LDB     <oliv3_tempNote0        ; arp base = the note already playing
        LDX     #oliv3_arpOff0
        JSR     oliv3_ArpOffsets
        PULS    X
oliv3_voFxOffDone0:
        LDA     <oliv3_tempVol0         ; raw volume byte (bit 7 set)
        ANDA    #$0F
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase0

        LDB     ,X+                     ; repeat (offset 5, read LAST)
        STB     <oliv3_repeatCnt0
        STX     <oliv3_patternPtr0
        JMP     oliv3_doneCh0

oliv3_volOnly1:
        ; Same as channel 0 with the channel-1 cells.
        LDA     ,X+                     ; noteIdx (the running value: ignored)
        LDA     ,X+                     ; insIdx  (the running value: ignored)
        LDA     ,X+                     ; volIdx
        STA     <oliv3_tempVol1
        LDB     ,X+                     ; fxType
        LDA     ,X+                     ; fxParam
        BNE     oliv3_voFxOk1
        TSTB
        BNE     oliv3_voFxOk1
        LDB     #FX_NONE
oliv3_voFxOk1:
        STB     <oliv3_fxType1
        STA     <oliv3_fxParam1
        TSTB
        BNE     oliv3_voFxOffDone1
        PSHS    X
        LDB     <oliv3_tempNote1        ; arp base = the note already playing
        LDX     #oliv3_arpOff1
        JSR     oliv3_ArpOffsets
        PULS    X
oliv3_voFxOffDone1:
        LDA     <oliv3_tempVol1         ; raw volume byte (bit 7 set)
        ANDA    #$0F
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase1

        LDB     ,X+                     ; repeat (offset 5, read LAST)
        STB     <oliv3_repeatCnt1
        STX     <oliv3_patternPtr1
        JMP     oliv3_doneCh1




; ---------------------------------------------------------------------------
; InitDAC
; ---------------------------------------------------------------------------
oliv3_InitDAC:
        LDA     DAC_CTRL
        ANDA    #$FB
        STA     DAC_CTRL

        LDB     #$3F
        STB     DAC_DATA

        ORA     #$04
        STA     DAC_CTRL

        RTS


; ---------------------------------------------------------------------------
; oliv3_BankSetup
;
; Map FINE_BANK into $6000-$9FFF and remember the page that was mapped before.
;
; Fail-safe contract: $A7E5 is readable, but a write to it only lands when
; $A7E7 bit 4 is set, and $A7E7 is write-only (reads return video timing), so
; the enable state can never be verified by readback.  Nothing in this player
; depends on it: every page write below is executed unconditionally, and the
; value read from $A7E5 is used only as the value to write back.  If the page
; register is not writable, both writes are ignored, the window never moves,
; and the table is built in - and later read from - the very same page the
; machine had on entry.  There is no code path whose behaviour depends on
; whether the register actually took effect.
; ---------------------------------------------------------------------------
oliv3_BankSetup:
        LDA     BANK_REG                ; current page (readback, see above)
        STA     <oliv3_bankSaved
        LDA     #FINE_BANK
        STA     BANK_REG                ; ignored when the register is disabled
        RTS


; ---------------------------------------------------------------------------
; oliv3_BuildFineTable
;
; Fills FINE_BASE..FINE_BASE+6143 (3072 big-endian words) in the page selected
; by oliv3_BankSetup.  Startup only: measured cost is reported separately, this
; routine is not isochronous.
;
; Per note the 32 fractions come from a Bresenham walk instead of a
; multiply-and-shift: with diff = 32*q + r,
;       base + floor(diff*f/32) == base + q*f + floor(r*f/32)
; so one 16-bit add of the step plus a 0..31 carry accumulator reproduces the
; exact formula with plain 16-bit arithmetic, for any 16-bit diff (no 21-bit
; intermediate, no signed multiply).
;
; in:  <oliv3_freqPtr = &freqTable[0] (97 words; [96] is the PAUSE slot)
; out: 6144 bytes at FINE_BASE (notes 0..95, 32 fractions each) and nothing
;      else: note 95 is a flat block, and oliv3_NextRow clamps the arpeggio
;      offsets to 95-note, so no position outside the 6144 bytes is reachable
; ---------------------------------------------------------------------------
oliv3_BuildFineTable:
        LDY     <oliv3_freqPtr
        LDX     #FINE_BASE
        CLR     <oliv3_fineNote

oliv3_fineNoteLoop:
        ; ---- base = freqTable[n] ----
        LDD     ,Y
        STD     <oliv3_fineBase

        ; ---- diff = freqTable[n+1] - base -------------------------------
        ; Note 95 has no upper anchor (freqTable[96] is PAUSE), and a
        ; non-monotone table must not produce a backwards ramp, so both cases
        ; fall back to a flat block.
        LDD     #0
        STD     <oliv3_fineDiff
        LDA     <oliv3_fineNote
        CMPA    #FINE_NOTES-1
        BEQ     oliv3_fineSplit
        LDD     2,Y
        SUBD    <oliv3_fineBase
        BLO     oliv3_fineSplit
        STD     <oliv3_fineDiff

oliv3_fineSplit:
        ; ---- step = diff >> 5, rem = diff & 31 ----
        ; LSRA/RORB (not LSRB/RORA): A is shifted first so its bit 0 lands in
        ; C and then in B bit 7.  LSRD would be one instruction fewer, but
        ; asm6809 2.17 does not assemble it.
        LDD     <oliv3_fineDiff
        LSRA
        RORB
        LSRA
        RORB
        LSRA
        RORB
        LSRA
        RORB
        LSRA
        RORB
        STD     <oliv3_fineStep
        LDA     <oliv3_fineDiff+1
        ANDA    #$1F
        STA     <oliv3_fineRem

        ; ---- 32 fractions of this note ----
        ; err is the Bresenham remainder, reset per note.  It starts at 0 so
        ; that cell f receives exactly floor(rem*f/32) carries: with err = rem
        ; the first carry would land one cell early and every block would be
        ; off by one at its top end.
        LDD     <oliv3_fineBase
        STD     <oliv3_fineVal
        CLR     <oliv3_fineErr
        LDA     #32
        STA     <oliv3_fineCnt

oliv3_fineCellLoop:
        LDD     <oliv3_fineVal
        STA     ,X+                     ; big-endian, same order as LDD ,Y
        STB     ,X+
        ADDD    <oliv3_fineStep
        STD     <oliv3_fineVal

        LDB     <oliv3_fineErr
        ADDB    <oliv3_fineRem
        CMPB    #32
        BLO     oliv3_fineNoCarry
        SUBB    #32
        STB     <oliv3_fineErr
        LDD     <oliv3_fineVal
        ADDD    #1
        STD     <oliv3_fineVal
        BRA     oliv3_fineCellNext

oliv3_fineNoCarry:
        STB     <oliv3_fineErr

oliv3_fineCellNext:
        DEC     <oliv3_fineCnt
        BNE     oliv3_fineCellLoop

        ; ---- next note ----
        LEAY    2,Y
        INC     <oliv3_fineNote
        LDA     <oliv3_fineNote
        CMPA    #FINE_NOTES
        BNE     oliv3_fineNoteLoop

        ; X now holds FINE_BASE+6144 = $9800, i.e. one byte past FINE_END.
        ; There is no saturation tail: note 95 is a flat block, the arpeggio
        ; offsets are clamped to 95-note by oliv3_NextRow and the slide
        ; positions saturate at FINE_PMAX, so nothing can address $9800.
        RTS

; ---------------------------------------------------------------------------
CODE_END       EQU     *

; ---------------------------------------------------------------------------
; Private stack
;
; The player must not inherit the caller's stack: oliv3_ProcessTick runs with
; the fine-pitch page mapped into $6000-$9FFF, and pushes performed while that
; page is mapped would be popped after the page is restored.  A stack inside
; the banked window would therefore be silently corrupted, so the stack is
; moved to fixed RAM immediately below the direct page.
;
; The stack is placed right after the code so it follows code growth; the IF
; below fails the build if it can ever reach the direct page at $3000.
; ---------------------------------------------------------------------------
oliv3_stackBot  EQU     *
        RMB     64

oliv3_stackTop  EQU     oliv3_stackBot+64

        IF      oliv3_stackTop>$2FDF
FATAL_STACK_OVERLAPS_DIRECT_PAGE
        ENDIF


        ORG     CODE_END


; ---------------------------------------------------------------------------
; Direct Page variables
; ---------------------------------------------------------------------------
        ORG     $3000

oliv3_phase0:          RMB 2
oliv3_freq0:           RMB 2
oliv3_waveBase0:       RMB 2
oliv3_volBase0:        RMB 2
oliv3_patternPtr0:     RMB 2

oliv3_phase1:          RMB 2
oliv3_freq1:           RMB 2
oliv3_waveBase1:       RMB 2
oliv3_volBase1:        RMB 2
oliv3_patternPtr1:     RMB 2

oliv3_phase2lo:        RMB 2
oliv3_phase2hi:        RMB 2
oliv3_freq2lo:         RMB 2
oliv3_freq2hi:         RMB 2
oliv3_sampleBase2:     RMB 2
oliv3_sampleLen2:      RMB 2
oliv3_loopBase2:        RMB 2
oliv3_loopLen2:         RMB 2
oliv3_volBase2:        RMB 2
oliv3_patternPtr2:     RMB 2

oliv3_ch2Mode:        RMB 1          ; 0 = sample PCM, 1 = wavetable
oliv3_phase2w:        RMB 2          ; fase 16-bit per il percorso wave
oliv3_freq2w:         RMB 2
oliv3_waveBase2:      RMB 2

oliv3_wavePtr:         RMB 2
oliv3_freqPtr:         RMB 2
oliv3_pcmFreqPtr:      RMB 2
oliv3_volPtr:          RMB 2
oliv3_sampleDirPtr:    RMB 2
oliv3_sampleDataPtr:   RMB 2
oliv3_patternDataBase: RMB 2
oliv3_totalPatSize:    RMB 2

oliv3_orderPtr:        RMB 2
oliv3_orderStart:      RMB 2
oliv3_orderEnd:        RMB 2
oliv3_orderCount:      RMB 2

oliv3_rowRemain:       RMB 1
oliv3_samplesPerRow:   RMB 2
oliv3_rowCounter:      RMB 2

oliv3_tempoPtr:        RMB 2
oliv3_tempoEventCount: RMB 2
oliv3_tempoEventsLeft: RMB 2
oliv3_currentRow:      RMB 2
oliv3_nextTempoRow:    RMB 2

oliv3_N:               RMB 1
oliv3_V:               RMB 1
oliv3_I:               RMB 1
oliv3_S:               RMB 1

oliv3_patCount0:       RMB 1
oliv3_patCount1:       RMB 1
oliv3_patCount2:       RMB 1

oliv3_patId0:          RMB 1
oliv3_patId1:          RMB 1
oliv3_patId2:          RMB 1

oliv3_sum:             RMB 1
oliv3_dirPtr:          RMB 2
oliv3_patRemaining:    RMB 1

oliv3_repeatCnt0:      RMB 1
oliv3_repeatCnt1:      RMB 1
oliv3_repeatCnt2:      RMB 1

oliv3_tempNote0:       RMB 1
oliv3_tempInst0:       RMB 1
oliv3_tempVol0:        RMB 1

oliv3_tempNote1:       RMB 1
oliv3_tempInst1:       RMB 1
oliv3_tempVol1:        RMB 1

oliv3_tempNote2:       RMB 1
oliv3_tempInst2:       RMB 1
oliv3_tempVol2:        RMB 1

; keep-row flags (0xFE on ch0/ch1, 0xFE or legacy 0xFF on the ch2 wavetable path)
oliv3_keepNote0:       RMB 1          ; 1 = current ch0 record is a keep row
oliv3_keepNote1:       RMB 1          ; 1 = current ch1 record is a keep row

oliv3_waveTableAddrs:  RMB 32
oliv3_songFinished:    RMB 1

oliv3_tick:            RMB 1
oliv3_tickLen:         RMB 2
oliv3_lastTickLen:     RMB 2
oliv3_curTickLen:      RMB 2

oliv3_fxType0:         RMB 1
oliv3_fxParam0:        RMB 1
oliv3_fxType1:         RMB 1
oliv3_fxParam1:        RMB 1
oliv3_arpPhase0:       RMB 1
oliv3_arpPhase1:       RMB 1

; v0x06 channel 2 wavetable fx state (read/written by oliv3_ProcessTick).
;
; Direct-page budget: SONGDATA starts at ORG $3100, so the direct page ends at
; $30FF.  These five bytes are the only allocation of the ch2-wavetable fx
; feature: before them $30A0..$30FF (96 bytes) were free.  The v0x06 banked
; fine-pitch block below takes another 21 bytes ($30A5..$30B9), so
; $30BA..$30FF (70 bytes) stay free.  Nothing may be added past $30FF without
; moving SONGDATA.
oliv3_tempNote2w:      RMB 1          ; arp base for the ch2 wavetable path
oliv3_fxType2w:        RMB 1          ; FX_NONE while ch2 is a sample or OFF
oliv3_fxParam2w:       RMB 1
oliv3_arpPhase2w:      RMB 1
oliv3_keepNote2w:      RMB 1          ; 1 = current ch2 wavetable record is a keep row

; ---------------------------------------------------------------------------
; Banked fine-pitch table state (see oliv3_BuildFineTable / oliv3_BankSetup).
;
; One 16-bit slide position per wavetable channel.  The value is already a
; table *address*: FINE_BASE + note*64 + 2*fraction, i.e. the position lives in
; note space with 1/32-semitone resolution (one step = 2 bytes).  Storing it
; pre-biased saves an ADDD per lookup on the hot path.
;
; oliv3_bankSaved remembers the page that $A7E5 held at startup so every page
; switch can be undone without ever needing to read $A7E7.
;
; The oliv3_fine* block is only used by the startup table builder.
; ---------------------------------------------------------------------------
oliv3_slidePtr0:       RMB 2          ; ch0 slide position (table address)
oliv3_slidePtr1:       RMB 2          ; ch1 slide position
oliv3_slidePtr2w:      RMB 2          ; ch2 wavetable path slide position
oliv3_noteBase0:       RMB 2          ; ch0 FINE_BASE + tempNote0*FINE_STEP
oliv3_noteBase1:       RMB 2          ; ch1 arpeggio base address in the table
oliv3_noteBase2w:      RMB 2          ; ch2 wavetable path arpeggio base
oliv3_slideStep:       RMB 2          ; 2*fxParam of the tick being run
oliv3_arpOff0:         RMB 3          ; ch0 arp offsets: 0, param>>4, param&$0F
oliv3_arpOff1:         RMB 3          ; ch1 ditto
oliv3_arpOff2w:        RMB 3          ; ch2 wavetable path ditto
oliv3_bankSaved:       RMB 1          ; page found in BANK_REG at startup

oliv3_fineBase:        RMB 2          ; freqTable[note]
oliv3_fineDiff:        RMB 2          ; freqTable[note+1] - freqTable[note]
oliv3_fineStep:        RMB 2          ; diff >> 5
oliv3_fineVal:         RMB 2          ; running entry value
oliv3_fineRem:         RMB 1          ; diff & 31
oliv3_fineErr:         RMB 1          ; Bresenham error accumulator (0..31)
oliv3_fineNote:        RMB 1          ; 0..95
oliv3_fineCnt:         RMB 1          ; 32 fractions per note

; ---------------------------------------------------------------------------
; Data
; ---------------------------------------------------------------------------
        ORG     $3100
SONGDATA:
; The song is the last thing in the image and payload may extend to $7FFF; 
; $8000 is the page-6 fine-pitch table
; window. By default the committed test song under songs/ is embedded (see
; songs/README.md), so a clean clone builds. A local song overrides it: put it
; at songs_local/main_pcm_loop_fx06.bin (git-ignored) and build with
; `asm6809 -d LOCAL_SONG=1 main_pcm_loop_fx06.asm` (lwasm: `-DLOCAL_SONG=1`).
; LOCAL_SONG is undefined by default, so a plain build always uses songs/.
        SONGEND EQU     *
                IF      SONGEND>$8000
        FATAL_SONGDATA_OVERLAPS_FINE_TABLE
                ENDIF
        IF      LOCAL_SONG
        INCLUDEBIN "songs_local/main_pcm_loop_fx06c.bin"
        ELSE
        INCLUDEBIN "songs/test_v06_fx.bin"
        ENDIF

        END     oliv3_START
