        ORG     $3000

; ---------------------------------------------------------------------------
; Hardware constants
; ---------------------------------------------------------------------------
DAC_CTRL        EQU     $A7CF
DAC_DATA        EQU     $A7CD

HEADER_SIZE     EQU     14
ROW_SIZE        EQU     4


; ---------------------------------------------------------------------------
; START
; ---------------------------------------------------------------------------
oliv3_START:
        ORCC    #$50

        LDA     #$40
        TFR     A,DP

        JSR     oliv3_InitDAC


; ---------------------------------------------------------------------------
; 1. Parsing header
;
; Header:
;   0..3   TH3 + version
;   4..5   orderCount
;   6      patCount0
;   7      patCount1
;   8      patCount2
;   9      N
;   10     V
;   11     I
;   12..13 tempoEventCount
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

        ; N, V, I
        LDA     ,X+
        STA     <oliv3_N

        LDA     ,X+
        STA     <oliv3_V

        LDA     ,X+
        STA     <oliv3_I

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
; 4. Calculating wavetable/frequency/volume pointers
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

        ; volPtr = freqPtr + N * 2
        LDD     <oliv3_freqPtr
        PSHS    D

        LDB     <oliv3_N
        LSLB
        CLRA

        ADDD    ,S++
        STD     <oliv3_volPtr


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

        CLR     <oliv3_phase2
        CLR     <oliv3_phase2+1


; ---------------------------------------------------------------------------
; 9. Load first row
; ---------------------------------------------------------------------------
        JSR     oliv3_NextRow

        LDU     <oliv3_samplesPerRow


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


        ; ---- Channel 2 ----
        LDD     <oliv3_phase2
        ADDD    <oliv3_freq2
        STD     <oliv3_phase2

        LDX     <oliv3_waveBase2
        LDB     <oliv3_phase2
        ABX
        LDA     ,X

        LDX     <oliv3_volBase2
        LDA     A,X
        ADDA    <oliv3_sum


        ; Send to DAC
        STA     DAC_DATA


        ; Row sample counter
        LEAU    -1,U
        CMPU    #0
        BNE     oliv3_MainLoop


        ; End of row
        JSR     oliv3_NextRow

        LDA     <oliv3_songFinished
        BEQ     oliv3_noSongRestart

        CLR     <oliv3_songFinished
        JSR     oliv3_ResetTempo

oliv3_noSongRestart:
        LDU     <oliv3_samplesPerRow
        JMP     oliv3_MainLoop


oliv3_ResetTempo:
        ; playRow = 0
        CLR     <oliv3_currentRow
        CLR     <oliv3_currentRow+1

        ; tempoPtr = first event of tempo table
        LDD     #SONGDATA+14
        STD     <oliv3_tempoPtr

        ; Reload event 0 and prepare the next one
        JSR     oliv3_InitTempo

        RTS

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
        BMI     oliv3_volOnly0        ; bit 7 set = volume-only record (keep note/phase)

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

oliv3_volOnly0:
        ; Volume-only record: wavetable, frequency and phase are inherited
        ; from the running note. A still holds the raw volume byte (bit 7 set).
        LDB     ,X+
        STB     <oliv3_repeatCnt0
        STX     <oliv3_patternPtr0

        ANDA    #$0F
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase0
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
        BMI     oliv3_volOnly1        ; bit 7 set = volume-only record (keep note/phase)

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

oliv3_volOnly1:
        ; Volume-only record: wavetable, frequency and phase are inherited
        ; from the running note. A still holds the raw volume byte (bit 7 set).
        LDB     ,X+
        STB     <oliv3_repeatCnt1
        STX     <oliv3_patternPtr1

        ANDA    #$0F
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase1
        BRA     oliv3_doneCh1

oliv3_skipRead1:
        DEC     <oliv3_repeatCnt1

oliv3_doneCh1:


        ; ---- Channel 2 ----
        LDA     <oliv3_repeatCnt2
        BNE     oliv3_skipRead2

        LDX     <oliv3_patternPtr2

        LDA     ,X+
        STA     <oliv3_tempNote2

        LDB     ,X+
        STB     <oliv3_tempInst2

        LDA     ,X+
        STA     <oliv3_tempVol2
        BMI     oliv3_volOnly2        ; bit 7 set = volume-only record (keep note/phase)

        LDB     ,X+
        STB     <oliv3_repeatCnt2

        STX     <oliv3_patternPtr2

        ; Wavetable
        LDX     #oliv3_waveTableAddrs
        LDB     <oliv3_tempInst2
        LSLB
        ABX
        LDX     ,X
        STX     <oliv3_waveBase2

        ; Frequency
        LDX     <oliv3_freqPtr
        LDA     <oliv3_tempNote2
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <oliv3_freq2

        ; Volume
        LDA     <oliv3_tempVol2
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase2

                ; New record: reset phase
        CLR     <oliv3_phase2
        CLR     <oliv3_phase2+1

        BRA     oliv3_doneCh2

oliv3_volOnly2:
        ; Volume-only record: wavetable, frequency and phase are inherited
        ; from the running note. A still holds the raw volume byte (bit 7 set).
        LDB     ,X+
        STB     <oliv3_repeatCnt2
        STX     <oliv3_patternPtr2

        ANDA    #$0F
        LDB     #22
        MUL
        ADDD    <oliv3_volPtr
        STD     <oliv3_volBase2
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
        ORG     $4000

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

oliv3_phase2:          RMB 2
oliv3_freq2:           RMB 2
oliv3_waveBase2:       RMB 2
oliv3_volBase2:        RMB 2
oliv3_patternPtr2:     RMB 2

oliv3_wavePtr:         RMB 2
oliv3_freqPtr:         RMB 2
oliv3_volPtr:          RMB 2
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


; ---------------------------------------------------------------------------
; Data
; ---------------------------------------------------------------------------
        ORG     $6000
SONGDATA:
; The song is the last thing in the image. By default the committed test song
; under songs/ is embedded (see songs/README.md), so a clean clone builds.
; A local song overrides it: put it at songs_local/main.bin (git-ignored) and
; build with `asm6809 -d LOCAL_SONG=1 main.asm` (lwasm: `-DLOCAL_SONG=1`).
; LOCAL_SONG is undefined by default, so a plain build always uses songs/.
        IF      LOCAL_SONG
        INCLUDEBIN "songs_local/main.bin"
        ELSE
        INCLUDEBIN "songs/test_v03.bin"
        ENDIF

        END     oliv3_START