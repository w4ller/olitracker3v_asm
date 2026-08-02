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

        ; --- Popola waveTableAddrs con gli indirizzi delle wavetable ---
        LDX     <wavePtr          ; X = inizio wavetable
        LDB     <I                ; B = numero di wavetable (almeno 1)
        LDY     #waveTableAddrs   ; Y punta all'array
loopWaves:
        STX     ,Y++              ; salva indirizzo word e incrementa Y di 2
        LEAX    256,X             ; avanza alla prossima wavetable (256 byte)
        DECB
        BNE     loopWaves

        ; --- freqOffset = wavetableOffset + I * 256 ---
        ; (il resto dell'inizializzazione prosegue invariato)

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
        LDD     #700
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
        CLR     <sum         ; azzera somma

        ; ---- CH0 ----
        LDD     <phase0
        ADDD    <freq0
        STD     <phase0

        LDX     <waveBase0
        LDB     <phase0
        ABX
        LDA     ,X           ; A = sample

        LDX     <volBase0
        LDA     A,X          ; A = sample con volume
        ADDA    <sum
        STA     <sum


        ; CH1
        ; --- Leggi sample dalla wavetable ---
        LDD     <phase1
        ADDD    <freq1
        STD     <phase1

        LDX     <waveBase1
        LDB     <phase1
        ABX
        LDA     ,X           ; A = sample

        LDX     <volBase1
        LDA     A,X          ; A = sample con volume
        ADDA    <sum
        STA     <sum

       ; CH2
        ; --- Aggiorna fase ---
        LDD     <phase2
        ADDD    <freq2
        STD     <phase2

        LDX     <waveBase2
        LDB     <phase2
        ABX
        LDA     ,X           ; A = sample

        LDX     <volBase2
        LDA     A,X          ; A = sample con volume
        ADDA    <sum
        STA     <sum

      

        ; --- Invia al DAC ---
        STA     DAC_DATA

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
        LDA     ,Y+          ; noteIdx
        LDB     ,Y+          ; instIdx
        PSHS    A,B
        LDA     ,Y+          ; volIdx
        STA     <volumeIdx0  ; opzionale
        ; calcola volBase0 = volPtr + volIdx*22
        LDX     <volPtr
        TFR     A,B
        LSLB
        STB     <temp
        LSLB
        LSLB
        LSLB
        ADDB    <temp
        ADDB    <volumeIdx0
        ADDB    <volumeIdx0
        ADDB    <volumeIdx0
        ADDB    <volumeIdx0
        ABX
        STX     <volBase0
        LDB     ,Y+          ; cmd (non usato)
        PULS    B,A          ; A=noteIdx, B=instIdx

        ; --- Seleziona wavetable per canale 0 usando instIdx ---
        LDX     #waveTableAddrs
        LSLB                 ; B = instIdx * 2 (indice word)
        ABX                  ; X = &waveTableAddrs[instIdx]
        LDX     ,X           ; carica l'indirizzo della wavetable
        STX     <waveBase0   ; salva per il loop di rendering

        ; calcola freq0 = freqPtr[noteIdx]
        LDX     <freqPtr
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq0

        ; --- Canale 1 ---
        LDA     ,Y+          ; noteIdx
        LDB     ,Y+          ; instIdx
        PSHS    A,B
        LDA     ,Y+          ; volIdx
        STA     <volumeIdx1  ; opzionale
        ; calcola volBase0 = volPtr + volIdx*22
        LDX     <volPtr
        TFR     A,B
        LSLB
        STB     <temp
        LSLB
        LSLB
        LSLB
        ADDB    <temp
        ADDB    <volumeIdx1
        ADDB    <volumeIdx1
        ADDB    <volumeIdx1
        ADDB    <volumeIdx1
        ABX
        STX     <volBase1
        LDB     ,Y+          ; cmd (non usato)
        PULS    B,A          ; A=noteIdx, B=instIdx

        ; --- Seleziona wavetable per canale 0 usando instIdx ---
        LDX     #waveTableAddrs
        LSLB                 ; B = instIdx * 2 (indice word)
        ABX                  ; X = &waveTableAddrs[instIdx]
        LDX     ,X           ; carica l'indirizzo della wavetable
        STX     <waveBase1   ; salva per il loop di rendering

        ; calcola freq0 = freqPtr[noteIdx]
        LDX     <freqPtr
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq1

        ; --- Canale 2 ---
        LDA     ,Y+          ; noteIdx
        LDB     ,Y+          ; instIdx
        PSHS    A,B
        LDA     ,Y+          ; volIdx
        STA     <volumeIdx2  ; opzionale
        ; calcola volBase0 = volPtr + volIdx*22
        LDX     <volPtr
        TFR     A,B
        LSLB
        STB     <temp
1        LSLB
        LSLB
        LSLB
        ADDB    <temp
        ADDB    <volumeIdx2
        ADDB    <volumeIdx2
        ADDB    <volumeIdx2
        ADDB    <volumeIdx2
        ABX
        STX     <volBase2
        LDB     ,Y+          ; cmd (non usato)
        PULS    B,A          ; A=noteIdx, B=instIdx

        ; --- Seleziona wavetable per canale 0 usando instIdx ---
        LDX     #waveTableAddrs
        LSLB                 ; B = instIdx * 2 (indice word)
        ABX                  ; X = &waveTableAddrs[instIdx]
        LDX     ,X           ; carica l'indirizzo della wavetable
        STX     <waveBase2   ; salva per il loop di rendering

        ; calcola freq0 = freqPtr[noteIdx]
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


; ---------------------------------------------------------------------------
; Variabili in Direct Page (allineate a $4000)
; ---------------------------------------------------------------------------
        ORG     $4000

phase0:          RMB 2
freq0:           RMB 2
volumeIdx0:      RMB 1
waveBase0:       RMB 2   ; puntatore alla wavetable per canale 0

phase1:          RMB 2
freq1:           RMB 2
volumeIdx1:      RMB 1
waveBase1:       RMB 2 

phase2:          RMB 2
freq2:           RMB 2
volumeIdx2:      RMB 1
waveBase2:       RMB 2 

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
volBase0:       RMB 2   ; nuovi puntatori
volBase1:       RMB 2
volBase2:       RMB 2

waveTableAddrs:  RMB 32   ; 16 word per indirizzi wavetable
; ---------------------------------------------------------------------------

        ORG     $6000
SONGDATA:
        INCLUDEBIN "bobble.bin"
        END     START