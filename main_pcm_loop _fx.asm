        ORG     $2100

; ---------------------------------------------------------------------------
; Hardware constants
; ---------------------------------------------------------------------------
DAC_CTRL        EQU     $A7CF
DAC_DATA        EQU     $A7CD

HEADER_SIZE     EQU     15
ROW_SIZE        EQU     4

TICKS_PER_ROW   EQU     6
FX_TEST_VALUE   EQU     $01         ; 0 = no effects (baseline), nonzero = fake effect on all 3 channels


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
;   0..3   TH3 + version (0x04)
;   4..5   orderCount
;   6      patCount0
;   7      patCount1
;   8      patCount2
;   9      N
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


; ---------------------------------------------------------------------------
; 9. Load first row
; ---------------------------------------------------------------------------
        LDA     #FX_TEST_VALUE
        STA     <oliv3_fx
        STA     <oliv3_fx+1
        STA     <oliv3_fx+2
        CLR     <oliv3_fxCount
        CLR     <oliv3_fxCount+1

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
; ProcessTick: for each channel, read the effect byte; if nonzero, apply it.
; Preserves U (sample counter).
; ---------------------------------------------------------------------------
oliv3_ProcessTick:
        LDX     #oliv3_fx
        LDB     #3
oliv3_fxLoop:
        LDA     ,X+
        BEQ     oliv3_fxNone
        PSHS    B,X
        JSR     oliv3_ApplyFx
        PULS    B,X
oliv3_fxNone:
        DECB
        BNE     oliv3_fxLoop
        RTS

; A = effect byte (low 2 bits select the handler)
oliv3_ApplyFx:
        ANDA    #$03
        LSLA
        LDX     #oliv3_fxTable
        JSR     [A,X]
        RTS

oliv3_fxStub:                           ; fake effect: just count
        LDD     <oliv3_fxCount
        ADDD    #1
        STD     <oliv3_fxCount
        RTS

oliv3_fxTable:
        FDB     oliv3_fxStub,oliv3_fxStub,oliv3_fxStub,oliv3_fxStub 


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

        ; physicalLength * 4
        LDB     2,Y
        CLRA

        LSLB
        ROLA
        LSLB
        ROLA

        ; totalPatSize += physicalLength * 4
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

        LDA     ,X+
        STA     <oliv3_tempNote0

        LDB     ,X+
        STB     <oliv3_tempInst0

        LDA     ,X+
        STA     <oliv3_tempVol0

        LDB     ,X+
        STB     <oliv3_repeatCnt0

        STX     <oliv3_patternPtr0

        ; Wavetable
        LDX     #oliv3_waveTableAddrs
        LDB     <oliv3_tempInst0
        LSLB
        ABX
        LDX     ,X
        STX     <oliv3_waveBase0

        ; Frequency
        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote0
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq0

        ; Volume
        LDA     <oliv3_tempVol0
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase0

                ; New record: reset phase
        CLR     <oliv3_phase0
        CLR     <oliv3_phase0+1

        BRA     oliv3_doneCh0

oliv3_skipRead0:
        DEC     <oliv3_repeatCnt0

oliv3_doneCh0:


        ; ---- Channel 1 ----
        LDA     <oliv3_repeatCnt1
        BNE     oliv3_skipRead1

        LDX     <oliv3_patternPtr1

        LDA     ,X+
        STA     <oliv3_tempNote1

        LDB     ,X+
        STB     <oliv3_tempInst1

        LDA     ,X+
        STA     <oliv3_tempVol1

        LDB     ,X+
        STB     <oliv3_repeatCnt1

        STX     <oliv3_patternPtr1

        ; Wavetable
        LDX     #oliv3_waveTableAddrs
        LDB     <oliv3_tempInst1
        LSLB
        ABX
        LDX     ,X
        STX     <oliv3_waveBase1

        ; Frequency
        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote1
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq1

        ; Volume
        LDA     <oliv3_tempVol1
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase1

                ; New record: reset phase
        CLR     <oliv3_phase1
        CLR     <oliv3_phase1+1

        BRA     oliv3_doneCh1

oliv3_skipRead1:
        DEC     <oliv3_repeatCnt1

oliv3_doneCh1:
        ; ---- Channel 2 (PCM sample) ----
        LDA     <oliv3_repeatCnt2
        LBNE     oliv3_skipRead2

        LDX     <oliv3_patternPtr2

        LDA     ,X+
        STA     <oliv3_tempNote2

        LDB     ,X+
        STB     <oliv3_tempInst2        ; sample index

        LDA     ,X+
        STA     <oliv3_tempVol2

        LDB     ,X+
        STB     <oliv3_repeatCnt2

        STX     <oliv3_patternPtr2

        ; Volume (applied on every new record)
        LDA     <oliv3_tempVol2
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase2

        ; Note byte dispatch:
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
        ; instrument byte: bit 7 = 1 -> wavetable condivisa, 0 -> sample PCM
        LDA     <oliv3_tempInst2
        BMI     oliv3_trigWave2

        CLR     <oliv3_ch2Mode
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
; Trigger WAVETABLE sul canale 2
; Usa waveTableAddrs e freqPtr, esattamente come i canali 0 e 1.
; ---------------------------------------------------------------------------
oliv3_trigWave2:
        ANDA    #$7F
        LSLA
        LDX     #oliv3_waveTableAddrs
        LEAX    A,X
        LDD     ,X
        STD     <oliv3_waveBase2

        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote2
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq2w

        CLR     <oliv3_phase2w
        CLR     <oliv3_phase2w+1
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

oliv3_waveTableAddrs:  RMB 32
oliv3_songFinished:    RMB 1

oliv3_tick:            RMB 1
oliv3_tickLen:         RMB 2
oliv3_lastTickLen:     RMB 2
oliv3_curTickLen:      RMB 2
oliv3_fx:              RMB 3
oliv3_fxCount:         RMB 2


; ---------------------------------------------------------------------------
; Data
; ---------------------------------------------------------------------------
        ORG     $3100
SONGDATA:
        INCLUDEBIN "thurrican3vpcm.bin"

        END     oliv3_START