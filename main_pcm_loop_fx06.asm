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
; START
; ---------------------------------------------------------------------------
oliv3_START:
        ORCC    #$50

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
; Runs once per tick from oliv3_TickBoundary (never inside the sample loop),
; so it cannot disturb the constant per-sample cycle budget.
; Applies the two-byte effect of the two wavetable channels (0 and 1) and of
; channel 2 when it is in wavetable mode.  Channel 2 in PCM-sample mode (and
; after an OFF) has fxType2w forced to FX_NONE by oliv3_NextRow, so this stage
; is inert for it.
; Preserves U (sample counter); X and Y are scratch.
;
;   fxType 0x00 + fxParam 0xXY -> arpeggio: slot = note + (0 | X | Y),
;                                 freq = freqTable[slot], saturated at 95
;   fxType 0x01 + fxParam V    -> freq += V
;   fxType 0x02 + fxParam V    -> freq -= V
;   anything else              -> no effect
;   fxType 0x00 + fxParam 0x00 -> no effect; oliv3_NextRow rewrites that pair
;                                 to fxType 0x03, so the arpeggio stage is
;                                 never entered with a zero parameter.
;
; ISOCHRONY - do not "optimise" this routine without re-running
;   tools/check_cycles_fx06.js
; ---------------------------------------------------------------------------
; The tick length - and through it the row length - is calibrated in the
; exporter (thomsonBin2ch1pcmFx.cpp, calcSamplesPerRow) from a CONSTANT
; ProcessTick cost, so every path through this routine must take exactly the
; same number of cycles:
;
;       channel 0 block      102 cycles
;       channel 1 block      102 cycles
;       channel 2 wavetable  102 cycles
;       oliv3_ptDone (RTS)     5 cycles
;       ---------------------------------
;       oliv3_ProcessTick    311 cycles      <- C_PT in the exporter
;
; The three effect paths do different amounts of real work (the arpeggio path
; is ~25 cycles longer than the "no effect" path), so every cheaper path is
; padded to the common length with NOPs.  The trailing comment of each block
; states its running cycle total, and the pads are marked "; pad".
; tools/check_cycles_fx06.js re-derives all of it from the asm6809 listing and
; fails unless EVERY path costs exactly 311 cycles.
; ---------------------------------------------------------------------------
oliv3_ProcessTick:

; ---- Channel 0 ------------------------------------------------------------
; arp offset for the current phase: three paths, 27 cycles each
        LDB     <oliv3_arpPhase0        ;  4     4
        BEQ     oliv3_arpPh0_0          ;  3     7   phase 0 -> offset 0
        LDA     <oliv3_fxParam0         ;  4    11
        CMPB    #$02                    ;  2    13
        BEQ     oliv3_arpPh2_0          ;  3    16   phase 2 -> offset Y
        LSRA                            ;  2    18   phase 1 -> offset X
        LSRA                            ;  2    20
        LSRA                            ;  2    22
        LSRA                            ;  2    24
        BRA     oliv3_arpOff0           ;  3    27
oliv3_arpPh2_0:                         ;      16
        ANDA    #$0F                    ;  2    18
        NOP                             ;  2    20   pad
        NOP                             ;  2    22   pad
        NOP                             ;  2    24   pad
        BRA     oliv3_arpOff0           ;  3    27
oliv3_arpPh0_0:                         ;       7
        CLRA                            ;  2     9
        NOP                             ;  2    11   pad
        NOP                             ;  2    13   pad
        NOP                             ;  2    15   pad
        NOP                             ;  2    17   pad
        NOP                             ;  2    19   pad
        NOP                             ;  2    21   pad
        NOP                             ;  2    23   pad
        NOP                             ;  2    25   pad
        NOP                             ;  2    27   pad
oliv3_arpOff0:                          ;      27
; slot = tempNote + offset, saturated to 95 (a pause cannot arp): 41 each way
        ADDA    <oliv3_tempNote0        ;  4    31
        CMPA    #96                     ;  2    33
        BHS     oliv3_arpSat0           ;  3    36
        NOP                             ;  2    38   pad
        BRA     oliv3_arpSlot0          ;  3    41
oliv3_arpSat0:                          ;      36
        LDA     #95                     ;  2    38
        BRA     oliv3_arpSlot0          ;  3    41
oliv3_arpSlot0:                         ;      41
; arp candidate -> Y (23 cycles, once per tick and per channel)
        TFR     A,B                     ;  6    47
        LSLB                            ;  2    49   slot*2 (slot <= 95 -> < 256)
        LDX     <oliv3_freqPtr          ;  6    55
        ABX                             ;  3    58
        LDY     ,X                      ;  6    64
; fx dispatch - arm entries: 71 (arp), 76 (down), 81 (up), 84 (no effect)
        LDA     <oliv3_fxType0          ;  4    68
        BEQ     oliv3_fxArp0            ;  3    71
        CMPA    #$02                    ;  2    73
        BEQ     oliv3_fxDown0           ;  3    76
        CMPA    #$01                    ;  2    78
        BEQ     oliv3_fxUp0             ;  3    81
        BRA     oliv3_fxNone0           ;  3    84
; every arm below reaches oliv3_ptCommit0 at 97
oliv3_fxDown0:                          ;      76
        LDD     >oliv3_freq0            ;  6    82
        SUBB    <oliv3_fxParam0         ;  4    86   16-bit -= 8-bit unsigned
        SBCA    #0                      ;  2    88
        NOP                             ;  2    90   pad
        NOP                             ;  2    92   pad
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit0         ;  3    97
oliv3_fxUp0:                            ;      81
        LDD     <oliv3_freq0            ;  5    86
        ADDB    <oliv3_fxParam0         ;  4    90   16-bit += 8-bit unsigned
        ADCA    #0                      ;  2    92
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit0         ;  3    97
oliv3_fxNone0:                          ;      84
        LDD     >oliv3_freq0            ;  6    90   no effect: re-store freq
        NOP                             ;  2    92   pad
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit0         ;  3    97
oliv3_fxArp0:                           ;      71
        LDB     <oliv3_arpPhase0        ;  4    75   advance 0 -> 1 -> 2 -> 0
        LDX     #oliv3_arpNext          ;  3    78
        ABX                             ;  3    81
        LDA     ,X                      ;  4    85
        STA     <oliv3_arpPhase0        ;  4    89
        TFR     Y,D                     ;  6    95   arp REPLACES the frequency
        NOP                             ;  2    97   pad
oliv3_ptCommit0:                        ;      97
        STD     <oliv3_freq0            ;  5   102

; ---- Channel 1 ------------------------------------------------------------
; arp offset for the current phase: three paths, 27 cycles each
        LDB     <oliv3_arpPhase1        ;  4     4
        BEQ     oliv3_arpPh0_1          ;  3     7   phase 0 -> offset 0
        LDA     <oliv3_fxParam1         ;  4    11
        CMPB    #$02                    ;  2    13
        BEQ     oliv3_arpPh2_1          ;  3    16   phase 2 -> offset Y
        LSRA                            ;  2    18   phase 1 -> offset X
        LSRA                            ;  2    20
        LSRA                            ;  2    22
        LSRA                            ;  2    24
        BRA     oliv3_arpOff1           ;  3    27
oliv3_arpPh2_1:                         ;      16
        ANDA    #$0F                    ;  2    18
        NOP                             ;  2    20   pad
        NOP                             ;  2    22   pad
        NOP                             ;  2    24   pad
        BRA     oliv3_arpOff1           ;  3    27
oliv3_arpPh0_1:                         ;       7
        CLRA                            ;  2     9
        NOP                             ;  2    11   pad
        NOP                             ;  2    13   pad
        NOP                             ;  2    15   pad
        NOP                             ;  2    17   pad
        NOP                             ;  2    19   pad
        NOP                             ;  2    21   pad
        NOP                             ;  2    23   pad
        NOP                             ;  2    25   pad
        NOP                             ;  2    27   pad
oliv3_arpOff1:                          ;      27
; slot = tempNote + offset, saturated to 95 (a pause cannot arp): 41 each way
        ADDA    <oliv3_tempNote1        ;  4    31
        CMPA    #96                     ;  2    33
        BHS     oliv3_arpSat1           ;  3    36
        NOP                             ;  2    38   pad
        BRA     oliv3_arpSlot1          ;  3    41
oliv3_arpSat1:                          ;      36
        LDA     #95                     ;  2    38
        BRA     oliv3_arpSlot1          ;  3    41
oliv3_arpSlot1:                         ;      41
; arp candidate -> Y (23 cycles, once per tick and per channel)
        TFR     A,B                     ;  6    47
        LSLB                            ;  2    49   slot*2 (slot <= 95 -> < 256)
        LDX     <oliv3_freqPtr          ;  6    55
        ABX                             ;  3    58
        LDY     ,X                      ;  6    64
; fx dispatch - arm entries: 71 (arp), 76 (down), 81 (up), 84 (no effect)
        LDA     <oliv3_fxType1          ;  4    68
        BEQ     oliv3_fxArp1            ;  3    71
        CMPA    #$02                    ;  2    73
        BEQ     oliv3_fxDown1           ;  3    76
        CMPA    #$01                    ;  2    78
        BEQ     oliv3_fxUp1             ;  3    81
        BRA     oliv3_fxNone1           ;  3    84
; every arm below reaches oliv3_ptCommit1 at 97
oliv3_fxDown1:                          ;      76
        LDD     >oliv3_freq1            ;  6    82
        SUBB    <oliv3_fxParam1         ;  4    86   16-bit -= 8-bit unsigned
        SBCA    #0                      ;  2    88
        NOP                             ;  2    90   pad
        NOP                             ;  2    92   pad
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit1         ;  3    97
oliv3_fxUp1:                            ;      81
        LDD     <oliv3_freq1            ;  5    86
        ADDB    <oliv3_fxParam1         ;  4    90   16-bit += 8-bit unsigned
        ADCA    #0                      ;  2    92
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit1         ;  3    97
oliv3_fxNone1:                          ;      84
        LDD     >oliv3_freq1            ;  6    90   no effect: re-store freq
        NOP                             ;  2    92   pad
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit1         ;  3    97
oliv3_fxArp1:                           ;      71
        LDB     <oliv3_arpPhase1        ;  4    75   advance 0 -> 1 -> 2 -> 0
        LDX     #oliv3_arpNext          ;  3    78
        ABX                             ;  3    81
        LDA     ,X                      ;  4    85
        STA     <oliv3_arpPhase1        ;  4    89
        TFR     Y,D                     ;  6    95   arp REPLACES the frequency
        NOP                             ;  2    97   pad
oliv3_ptCommit1:                        ;      97
        STD     <oliv3_freq1            ;  5   102

; ---- Channel 2 (wavetable path only) --------------------------------------
; Verbatim mirror of the channel 1 block.  Only the wavetable path of channel 2
; reads these variables: oliv3_NextRow forces fxType2w = FX_NONE while channel 2
; is a PCM sample or OFF, so this block then degenerates to a read-and-restore
; of freq2w and touches nothing else.
; arp offset for the current phase: three paths, 27 cycles each
        LDB     <oliv3_arpPhase2w       ;  4     4
        BEQ     oliv3_arpPh0_2w         ;  3     7   phase 0 -> offset 0
        LDA     <oliv3_fxParam2w        ;  4    11
        CMPB    #$02                    ;  2    13
        BEQ     oliv3_arpPh2_2w         ;  3    16   phase 2 -> offset Y
        LSRA                            ;  2    18   phase 1 -> offset X
        LSRA                            ;  2    20
        LSRA                            ;  2    22
        LSRA                            ;  2    24
        BRA     oliv3_arpOff2w          ;  3    27
oliv3_arpPh2_2w:                        ;      16
        ANDA    #$0F                    ;  2    18
        NOP                             ;  2    20   pad
        NOP                             ;  2    22   pad
        NOP                             ;  2    24   pad
        BRA     oliv3_arpOff2w          ;  3    27
oliv3_arpPh0_2w:                        ;       7
        CLRA                            ;  2     9
        NOP                             ;  2    11   pad
        NOP                             ;  2    13   pad
        NOP                             ;  2    15   pad
        NOP                             ;  2    17   pad
        NOP                             ;  2    19   pad
        NOP                             ;  2    21   pad
        NOP                             ;  2    23   pad
        NOP                             ;  2    25   pad
        NOP                             ;  2    27   pad
oliv3_arpOff2w:                         ;      27
; slot = tempNote + offset, saturated to 95 (a pause cannot arp): 41 each way
        ADDA    <oliv3_tempNote2w       ;  4    31
        CMPA    #96                     ;  2    33
        BHS     oliv3_arpSat2w          ;  3    36
        NOP                             ;  2    38   pad
        BRA     oliv3_arpSlot2w         ;  3    41
oliv3_arpSat2w:                         ;      36
        LDA     #95                     ;  2    38
        BRA     oliv3_arpSlot2w         ;  3    41
oliv3_arpSlot2w:                        ;      41
; arp candidate -> Y (23 cycles, once per tick and per channel)
        TFR     A,B                     ;  6    47
        LSLB                            ;  2    49   slot*2 (slot <= 95 -> < 256)
        LDX     <oliv3_freqPtr          ;  6    55
        ABX                             ;  3    58
        LDY     ,X                      ;  6    64
; fx dispatch - arm entries: 71 (arp), 76 (down), 81 (up), 84 (no effect)
        LDA     <oliv3_fxType2w         ;  4    68
        BEQ     oliv3_fxArp2w           ;  3    71
        CMPA    #$02                    ;  2    73
        BEQ     oliv3_fxDown2w          ;  3    76
        CMPA    #$01                    ;  2    78
        BEQ     oliv3_fxUp2w            ;  3    81
        BRA     oliv3_fxNone2w          ;  3    84
; every arm below reaches oliv3_ptCommit2w at 97
oliv3_fxDown2w:                         ;      76
        LDD     >oliv3_freq2w           ;  6    82
        SUBB    <oliv3_fxParam2w        ;  4    86   16-bit -= 8-bit unsigned
        SBCA    #0                      ;  2    88
        NOP                             ;  2    90   pad
        NOP                             ;  2    92   pad
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit2w        ;  3    97
oliv3_fxUp2w:                           ;      81
        LDD     <oliv3_freq2w           ;  5    86
        ADDB    <oliv3_fxParam2w        ;  4    90   16-bit += 8-bit unsigned
        ADCA    #0                      ;  2    92
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit2w        ;  3    97
oliv3_fxNone2w:                         ;      84
        LDD     >oliv3_freq2w           ;  6    90   no effect: re-store freq
        NOP                             ;  2    92   pad
        NOP                             ;  2    94   pad
        BRA     oliv3_ptCommit2w        ;  3    97
oliv3_fxArp2w:                          ;      71
        LDB     <oliv3_arpPhase2w       ;  4    75   advance 0 -> 1 -> 2 -> 0
        LDX     #oliv3_arpNext          ;  3    78
        ABX                             ;  3    81
        LDA     ,X                      ;  4    85
        STA     <oliv3_arpPhase2w       ;  4    89
        TFR     Y,D                     ;  6    95   arp REPLACES the frequency
        NOP                             ;  2    97   pad
oliv3_ptCommit2w:                       ;      97
        STD     <oliv3_freq2w           ;  5   102

oliv3_ptDone:
        RTS                             ;  5   311

; ---------------------------------------------------------------------------
; arpNext - successor of oliv3_arpPhase0/1 (0 -> 1 -> 2 -> 0).  Ticks per row
; is 6, i.e. exactly two 3-stage cycles, so every row restarts on phase 0.
; ---------------------------------------------------------------------------
oliv3_arpNext:
        FCB     1, 2, 0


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
        BNE     oliv3_skipRead0

        LDX     <oliv3_patternPtr0

        LDA     ,X+                     ; noteIdx (0..96, or 0xFE = keep)
        CMPA    #NOTE_KEEP
        BNE     oliv3_noteReady0
        LDA     #1
        STA     <oliv3_keepNote0        ; keep: tempNote0 stays the current note
        BRA     oliv3_noteDone0

oliv3_noteReady0:
        STA     <oliv3_tempNote0        ; new note (arp base for ProcessTick)
        CLR     <oliv3_keepNote0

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
        BNE     oliv3_skipRead1

        LDX     <oliv3_patternPtr1

        LDA     ,X+                     ; noteIdx (0..96, or 0xFE = keep)
        CMPA    #NOTE_KEEP
        BNE     oliv3_noteReady1
        LDA     #1
        STA     <oliv3_keepNote1        ; keep: tempNote1 stays the current note
        BRA     oliv3_noteDone1

oliv3_noteReady1:
        STA     <oliv3_tempNote1        ; new note (arp base for ProcessTick)
        CLR     <oliv3_keepNote1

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
        BEQ     oliv3_trigNoLoop2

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
; End of code
; ---------------------------------------------------------------------------
CODE_END       EQU     *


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
; feature: before them $30A0..$30FF (96 bytes) were free, after them
; $30A5..$30FF (91 bytes) stay free.  Nothing may be added past $30FF without
; moving SONGDATA.
oliv3_tempNote2w:      RMB 1          ; arp base for the ch2 wavetable path
oliv3_fxType2w:        RMB 1          ; FX_NONE while ch2 is a sample or OFF
oliv3_fxParam2w:       RMB 1
oliv3_arpPhase2w:      RMB 1
oliv3_keepNote2w:      RMB 1          ; 1 = current ch2 wavetable record is a keep row

; ---------------------------------------------------------------------------
; Data
; ---------------------------------------------------------------------------
        ORG     $3100
SONGDATA:
        INCLUDEBIN "90s.bin"

        END     oliv3_START
