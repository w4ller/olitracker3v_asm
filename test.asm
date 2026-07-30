; ---------------------------------------------------------------------------
; player1ch.asm – Player a 1 canale con lettura pattern e cambio riga
; Thomson MO6 / Olivetti PC128 (CPU 6809)
;
; OBBIETTIVO: leggere le note dal pattern e cambiarle a ogni riga
; usando il BPM (samplesPerRow).
; ---------------------------------------------------------------------------

        ORG     $3000

; ---------------------------------------------------------------------------
; Costanti hardware
; ---------------------------------------------------------------------------
DAC_CTRL   EQU   $A7CF      ; controllo DAC (bit 2 = enable)
DAC_DATA   EQU   $A7CD      ; dati DAC (6 bit)

; ---------------------------------------------------------------------------
; Punto di ingresso
; ---------------------------------------------------------------------------
START:
        ; Imposta DP = $40 per accesso veloce
        LDA     #$40
        TFR     A,DP

        ; Inizializza DAC
        JSR     InitDAC

        ; --- Legge l'header per calcolare gli offset ---
        LDX     #SONGDATA
        LEAX    4,X           ; salta magic "TH3" + version

        ; Legge songLen (2 byte, big-endian)
        LDD     ,X
        STD     <songLen

        ; Legge N, V, I
        LEAX    2,X
        LDA     ,X
        STA     <N
        LEAX    1,X
        LDA     ,X
        STA     <V
        LEAX    1,X
        LDA     ,X
        STA     <I

        ; --- Calcola wavetableOffset = SONGDATA + 9 + songLen ---
        LDD     #SONGDATA
        ADDD    #9
        ADDD    <songLen
        STD     <wavePtr

        ; --- freqOffset = wavetableOffset + I * 256 ---
        LDD     <wavePtr
        PSHS    D
        LDB     <I
        CLRA
        EXG     A,B
        ADDD    ,S++
        STD     <freqPtr

        ; --- volOffset = freqOffset + N * 2 ---
        LDD     <freqPtr
        PSHS    D
        LDB     <N
        LSLB                ; B = N * 2
        CLRA
        ADDD    ,S++
        STD     <volPtr

        ; --- patternPtr = SONGDATA + 9 (prima riga) ---
        LDD     #SONGDATA
        ADDD    #9
        STD     <patternPtr

        ; --- samplesPerRow (es. 1000 campioni per riga a 120 BPM) ---
        ; In futuro verrà calcolato da Furnace e incluso nel file.
        LDD     #500
        STD     <samplesPerRow
        STD     <rowCounter

        ; --- Legge la prima riga ---
        JSR     ReadRow

        ; Azzera fase
        CLR     <phase
        CLR     <phase+1

MainLoop:
        ; --- Aggiorna fase ---
        LDD     <phase
        ADDD    <freq
        STD     <phase

        ; --- Leggi sample dalla wavetable ---
        LDX     <wavePtr
        LDB     <phase
        ABX
        LDA     ,X             ; A = sample (0..21)

        ; --- Applica volume (tabella di lookup) ---
        LDX     <volPtr
        LDB     <volumeIdx
        ; B = B * 22 (come prima)
        LSLB
        STB     <temp
        LSLB
        LSLB
        LSLB                ; *16
        ADDB    <temp         ; +2 = *18
        ADDB    <volumeIdx    ; + volumeIdx = *19
        ADDB    <volumeIdx    ; + volumeIdx = *20
        ADDB    <volumeIdx    ; + volumeIdx = *21
        ADDB    <volumeIdx    ; + volumeIdx = *22
        ABX
        LDA     A,X           ; A = volTable[volumeIdx][sample]

        ; --- Invia al DAC ---
        STA     DAC_DATA

        ; --- Delay per ridurre la frequenza ---
        LDY     #50
delay:
        LEAY    -1,Y
        BNE     delay

        ; --- Decrementa contatore riga ---
        LDD     <rowCounter
        SUBD    #1
        STD     <rowCounter
        BNE     noNewRow

        ; --- Ricarica contatore e leggi prossima riga ---
        LDD     <samplesPerRow
        STD     <rowCounter
        JSR     ReadRow

noNewRow:
        BRA     MainLoop

; ---------------------------------------------------------------------------
; ReadRow – Legge la riga corrente e aggiorna freq e volumeIdx
; ---------------------------------------------------------------------------
ReadRow:
        LDX     <patternPtr

        ; --- Legge i 4 byte del canale 0 ---
        LDA     ,X+           ; noteIdx
        LDB     ,X+           ; instIdx (ignorato)
        PSHS    A,B
        LDA     ,X+           ; volIdx
        STA     <volumeIdx
        LDB     ,X+           ; cmd (ignorato)
        PULS    B,A           ; A=noteIdx, B=instIdx

        ; --- Aggiorna frequenza: freqPtr + noteIdx*2 ---
        LDX     <freqPtr
        TFR     A,B
        LSLB
        ABX
        LDD     ,X            ; D = frequenza (big-endian)
        STD     <freq

        ; --- patternPtr += 12 ---
        LDD     <patternPtr
        ADDD    #12
        STD     <patternPtr

        ; --- Controlla fine pattern ---
        LDD     <patternPtr
        SUBD    #SONGDATA+9
        CMPD    <songLen
        BLO     noReset
        ; reset all'inizio
        LDD     #SONGDATA+9
        STD     <patternPtr
noReset:
        RTS

; ---------------------------------------------------------------------------
; Inizializzazione DAC
; ---------------------------------------------------------------------------
InitDAC:
        LDA     DAC_CTRL
        ANDA    #$FB
        STA     DAC_CTRL
        LDB     #$3F
        STB     DAC_DATA
        ORA     #$04
        STA     DAC_CTRL
        RTS

; ---------------------------------------------------------------------------
; Fine del codice – i dati della canzone vengono posizionati qui
; ---------------------------------------------------------------------------
CODE_END   EQU   *

        ORG     CODE_END
SONGDATA:
        INCLUDEBIN "prova3ch.bin"

; ---------------------------------------------------------------------------
; Variabili in Direct Page (allineate a $4000)
; ---------------------------------------------------------------------------
        ORG     $4000

phase:          RMB 2
freq:           RMB 2
wavePtr:        RMB 2
freqPtr:        RMB 2
volPtr:         RMB 2
songLen:        RMB 2
N:              RMB 1
V:              RMB 1
I:              RMB 1
patternPtr:     RMB 2
rowCounter:     RMB 2
samplesPerRow:  RMB 2
volumeIdx:      RMB 1
temp:           RMB 1

; ---------------------------------------------------------------------------
        END     START