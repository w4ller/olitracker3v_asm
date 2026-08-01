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

        ; Legge il numero totale di rows (2 byte, big-endian)
        LDD     ,X
        STD     <totalRows
         ; Calcola la lunghezza occupata dai pattern moltiplicando le rows per la dimensione row (12)
         ; Moltiplica per 4 (due shift a sinistra)
        ASLB              ; Sposta il bit più significativo di B nel Carry
        ROLA              ; Ruota A inserendo il Carry di B
        ASLB              ; Secondo shift di B, bit nel Carry
        ROLA              ; Secondo shift di A, inserisce il Carry
        
        STD   <temp        ; Salva temporaneamente (Valore * 4) nello stack o in RAM
        
        ; Moltiplica per altri 2 per ottenere Valore * 8
        ASLB              ; Terzo shift di B, bit nel Carry
        ROLA              ; Terzo shift di A, inserisce il Carry
        
        ; Somma (Valore * 8) + (Valore * 4)
        ADDD  <temp        ; Registro D contiene ora il risultato finale (Valore * 12)
        STD   <songLen   ; Salva il risultato finale a 16 bit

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
        CLR     <phase0
        CLR     <phase0+1
        CLR     <phase1
        CLR     <phase1+1
        CLR     <phase2
        CLR     <phase2+1

MainLoop:
        CLR     <sum

        ; CH0
        ; --- Aggiorna fase ---
        LDD     <phase0
        ADDD    <freq0
        STD     <phase0

        ; --- Leggi sample dalla wavetable ---
        LDX     <wavePtr
        LDB     <phase0
        ABX
        LDA     ,X             ; A = sample (0..21)

        ; --- Applica volume (tabella di lookup) ---
        LDX     <volPtr
        LDB     <volumeIdx0
        ; B = B * 22 (come prima)
        LSLB
        STB     <temp
        LSLB
        LSLB
        LSLB                ; *16
        ADDB    <temp         ; +2 = *18
        ADDB    <volumeIdx0    ; + volumeIdx = *19
        ADDB    <volumeIdx0    ; + volumeIdx = *20
        ADDB    <volumeIdx0    ; + volumeIdx = *21
        ADDB    <volumeIdx0    ; + volumeIdx = *22
        ABX
        LDA     A,X           ; A = volTable[volumeIdx][sample]

        ADDA    <sum
        STA     <sum

        ; CH1
        ; --- Aggiorna fase ---
        LDD     <phase1
        ADDD    <freq1
        STD     <phase1

        ; --- Leggi sample dalla wavetable ---
        LDX     <wavePtr
        LDB     <phase1
        ABX
        LDA     ,X             ; A = sample (0..21)

        ; --- Applica volume (tabella di lookup) ---
        LDX     <volPtr
        LDB     <volumeIdx1
        ; B = B * 22 (come prima)
        LSLB
        STB     <temp
        LSLB
        LSLB
        LSLB                ; *16
        ADDB    <temp         ; +2 = *18
        ADDB    <volumeIdx1    ; + volumeIdx = *19
        ADDB    <volumeIdx1    ; + volumeIdx = *20
        ADDB    <volumeIdx1    ; + volumeIdx = *21
        ADDB    <volumeIdx1    ; + volumeIdx = *22
        ABX
        LDA     A,X           ; A = volTable[volumeIdx][sample]

        ADDA    <sum
        STA     <sum

       ; CH2
        ; --- Aggiorna fase ---
        LDD     <phase2
        ADDD    <freq2
        STD     <phase2

        ; --- Leggi sample dalla wavetable ---
        LDX     <wavePtr
        LDB     <phase2
        ABX
        LDA     ,X             ; A = sample (0..21)

        ; --- Applica volume (tabella di lookup) ---
        LDX     <volPtr
        LDB     <volumeIdx2
        ; B = B * 22 (come prima)
        LSLB
        STB     <temp
        LSLB
        LSLB
        LSLB                ; *16
        ADDB    <temp         ; +2 = *18
        ADDB    <volumeIdx2    ; + volumeIdx = *19
        ADDB    <volumeIdx2    ; + volumeIdx = *20
        ADDB    <volumeIdx2    ; + volumeIdx = *21
        ADDB    <volumeIdx2    ; + volumeIdx = *22
        ABX
        LDA     A,X           ; A = volTable[volumeIdx][sample]

        ADDA    <sum
        STA     <sum

      

        ; --- Invia al DAC ---
        STA     DAC_DATA

        ; --- Delay per ridurre la frequenza ---
        LDY     #1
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
        JMP     MainLoop

; ---------------------------------------------------------------------------
; ReadRow – Legge la riga corrente e aggiorna freq e volumeIdx
; ---------------------------------------------------------------------------
ReadRow:
        LDY     <patternPtr      ; Y punta alla riga corrente (NON USARE X PER IL PATTERN)

        ; --- Canale 0 ---
        LDA     ,Y+              ; noteIdx CH0
        LDB     ,Y+              ; instIdx CH0
        PSHS    A,B
        LDA     ,Y+              ; volIdx CH0
        STA     <volumeIdx0
        LDB     ,Y+              ; cmd CH0
        PULS    B,A              ; A = noteIdx, B = instIdx

        LDX     <freqPtr
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq0

        ; --- Canale 1 ---
        LDA     ,Y+              ; noteIdx CH1 (Y è ancora al posto giusto!)
        LDB     ,Y+              ; instIdx CH1
        PSHS    A,B
        LDA     ,Y+              ; volIdx CH1
        STA     <volumeIdx1
        LDB     ,Y+              ; cmd CH1
        PULS    B,A

        LDX     <freqPtr
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq1

        ; --- Canale 2 ---
        LDA     ,Y+              ; noteIdx CH2
        LDB     ,Y+              ; instIdx CH2
        PSHS    A,B
        LDA     ,Y+              ; volIdx CH2
        STA     <volumeIdx2
        LDB     ,Y+              ; cmd CH2
        PULS    B,A

        LDX     <freqPtr
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq2

        ; --- Avanzamento patternPtr (Y ora punta alla riga successiva) ---
        STY     <patternPtr      ; Salva Y in patternPtr (ha già avanzato di 12 byte)

        ; --- Controllo fine pattern ---
        LDD     <patternPtr
        SUBD    #SONGDATA+9
        CMPD    <songLen
        BLO     noReset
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

phase0:          RMB 2
freq0:           RMB 2
volumeIdx0:      RMB 1

phase1:          RMB 2
freq1:           RMB 2
volumeIdx1:      RMB 1

phase2:          RMB 2
freq2:           RMB 2
volumeIdx2:      RMB 1

wavePtr:        RMB 2
freqPtr:        RMB 2
volPtr:         RMB 2
totalRows:      RMB 2
songLen:        RMB 2
N:              RMB 1
V:              RMB 1
I:              RMB 1
patternPtr:     RMB 2
rowCounter:     RMB 2
samplesPerRow:  RMB 2

temp:           RMB 1
sum:            RMB 1

; ---------------------------------------------------------------------------
        END     START