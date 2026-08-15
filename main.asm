; ---------------------------------------------------------------------------
; player3ch.asm – Player a 3 canali con formato TH3 v2 (senza offset)
; Supporto per righe ripetute (repeat count nel byte cmd)
; Thomson MO6 / Olivetti PC128 (CPU 6809)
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

        ; ----------------------------------------------------------------
        ; 1. Parsing header (12 byte senza offset)
        ; ----------------------------------------------------------------
        LDX     #SONGDATA
        LEAX    4,X           ; salta magic "TH3" + version (0x02)

        ; orderCount (2 byte BE)
        LDD     ,X
        STD     <orderCount
        LEAX    2,X

        ; patternCount per canale
        LDA     ,X+
        STA     <patCount0
        LDA     ,X+
        STA     <patCount1
        LDA     ,X+
        STA     <patCount2

        ; N, V, I
        LDA     ,X+
        STA     <N
        LDA     ,X+
        STA     <V
        LDA     ,X+
        STA     <I

        ; ----------------------------------------
        ; Calcola puntatori alle sezioni fisse
        ; ----------------------------------------
        ; orderPtr = SONGDATA + 12
        LDD     #SONGDATA+12
        STD     <orderPtr
        STD     <orderStart

        ; orderEnd = orderPtr + orderCount*4
        LDD     <orderCount
        LSLB
        ROLA
        LSLB
        ROLA            ; D = orderCount * 4
        ADDD    <orderPtr
        STD     <orderEnd

        ; dirPtr = orderPtr + orderCount*4
        LDD     <orderEnd
        STD     <dirPtr

        ; patternDataBase = dirPtr + (patCount0+patCount1+patCount2)*3
        LDA     <patCount0
        ADDA    <patCount1
        ADDA    <patCount2     ; A = somma pattern count
        CLRB
        TFR     A,B            ; B = somma
        LSLB                   ; B = somma*2
        ADDB    <patCount0
        ADDB    <patCount1
        ADDB    <patCount2     ; B = somma*3
        CLRA
        ADDD    <dirPtr
        STD     <patternDataBase

        ; ----------------------------------------------------------------
        ; 2. Rilocazione directory pattern e calcolo dimensione totale
        ; ----------------------------------------------------------------
        LDY     <dirPtr       ; Y punta all'inizio della directory
        LDD     #0
        STD     <totalPatSize

        ; Canale 0
        LDB     <patCount0
        JSR     relocChannel
        ; Canale 1
        LDB     <patCount1
        JSR     relocChannel
        ; Canale 2
        LDB     <patCount2
        JSR     relocChannel

        ; ----------------------------------------------------------------
        ; 3. Calcolo puntatori a wavetable, frequenze, volumi
        ; ----------------------------------------------------------------
        ; wavePtr = patternDataBase + totalPatSize
        LDD     <patternDataBase
        ADDD    <totalPatSize
        STD     <wavePtr

        ; freqPtr = wavePtr + I * 256
        LDD     <wavePtr
        PSHS    D
        LDB     <I
        CLRA
        EXG     A,B
        ADDD    ,S++
        STD     <freqPtr

        ; volPtr = freqPtr + N * 2
        LDD     <freqPtr
        PSHS    D
        LDB     <N
        LSLB
        CLRA
        ADDD    ,S++
        STD     <volPtr

        ; ----------------------------------------------------------------
        ; 4. Popola waveTableAddrs (array di puntatori alle wavetable)
        ; ----------------------------------------------------------------
        LDX     <wavePtr
        LDB     <I
        LDY     #waveTableAddrs
loopWaves:
        STX     ,Y++          ; salva indirizzo word
        LEAX    256,X
        DECB
        BNE     loopWaves

        ; ----------------------------------------------------------------
        ; 5. Inizializza contatori repeat a zero
        ; ----------------------------------------------------------------
        CLR     <repeatCnt0
        CLR     <repeatCnt1
        CLR     <repeatCnt2

        ; ----------------------------------------------------------------
        ; 6. Inizializza ordine corrente e carica primo ordine
        ; ----------------------------------------------------------------
        LDX     <orderPtr
        JSR     LoadOrderFromX

        ; samplesPerRow (es. 600 campioni per riga a 120 BPM)
        LDD     #600
        STD     <samplesPerRow
        STD     <rowCounter

        ; Azzera fasi
        CLR     <phase0
        CLR     <phase0+1
        CLR     <phase1
        CLR     <phase1+1
        CLR     <phase2
        CLR     <phase2+1

        ; Legge la prima riga
        JSR     NextRow

        ; ----------------------------------------------------------------
        ; 7. Loop principale di campionamento
        ; ----------------------------------------------------------------
        LDU     <samplesPerRow
MainLoop:
        ; ---- Canale 0 ----
        LDD     <phase0
        ADDD    <freq0
        STD     <phase0

        LDX     <waveBase0
        LDB     <phase0
        ABX
        LDA     ,X

        LDX     <volBase0
        LDA     A,X
        STA     <sum

        ; ---- Canale 1 ----
        LDD     <phase1
        ADDD    <freq1
        STD     <phase1

        LDX     <waveBase1
        LDB     <phase1
        ABX
        LDA     ,X

        LDX     <volBase1
        LDA     A,X
        ADDA    <sum
        STA     <sum

        ; ---- Canale 2 ----
        LDD     <phase2
        ADDD    <freq2
        STD     <phase2

        LDX     <waveBase2
        LDB     <phase2
        ABX
        LDA     ,X

        LDX     <volBase2
        LDA     A,X
        ADDA    <sum


        ; --- Invia al DAC ---
        STA     DAC_DATA

        ; --- Decrementa contatore riga ---
        LEAU    -1,U
        CMPU    #0
        BNE     MainLoop

        ; --- Fine riga: ricarica contatore e passa alla prossima riga ---
        LDU     <samplesPerRow
        JSR     NextRow
        JMP     MainLoop

; ---------------------------------------------------------------------------
; relocChannel – Riloca una sottodirectory di pattern
;
; Input:
;   B = numero di entry
;   Y = puntatore alla directory corrente
;
; Directory entry:
;   +0: dataOffset, 2 byte big-endian
;   +2: physicalLength, 1 byte
;
; Output:
;   Y avanzato alla directory successiva
;   totalPatSize incrementato
; ---------------------------------------------------------------------------
relocChannel:
        STB     <patRemaining

relocLoop:
        ; Legge e riloca dataOffset
        LDD     ,Y
        ADDD    #SONGDATA
        STD     ,Y

        ; physicalLength * 4 = dimensione del pattern in byte
        LDB     2,Y
        CLRA
        LSLB
        ROLA
        LSLB
        ROLA                    ; D = physicalLength * 4

        ; Accumula nella dimensione totale
        ADDD    <totalPatSize
        STD     <totalPatSize

        ; Passa alla prossima directory entry
        LEAY    3,Y

        DEC     <patRemaining
        BNE     relocLoop

        RTS

; ---------------------------------------------------------------------------
; LoadOrderFromX – Carica un ordine da X e imposta i puntatori pattern
; Input:  X = puntatore all'entry dell'ordine (4 byte)
; ---------------------------------------------------------------------------
LoadOrderFromX:
        ; Azzera i contatori repeat per il nuovo ordine
        CLR     <repeatCnt0
        CLR     <repeatCnt1
        CLR     <repeatCnt2

        ; Legge i tre pattern ID e playLength
        LDA     ,X+
        STA     <patId0
        LDA     ,X+
        STA     <patId1
        LDA     ,X+
        STA     <patId2
        LDA     ,X+
        STA     <rowRemain

        ; Calcola patternPtr0 (dirPtr + patId0*3)
        LDD     <dirPtr
        PSHS    D
        LDB     <patId0
        LSLB
        ADDB    <patId0       ; B = id*3
        CLRA
        ADDD    ,S++
        STD     <patternPtr0

        ; Calcola patternPtr1 (dirPtr + patCount0*3 + patId1*3)
        LDD     <dirPtr
        PSHS    D
        LDB     <patCount0
        LSLB
        ADDB    <patCount0    ; B = patCount0*3
        CLRA
        ADDD    ,S++
        PSHS    D             ; salva base
        LDB     <patId1
        LSLB
        ADDB    <patId1
        CLRA
        ADDD    ,S++
        STD     <patternPtr1

        ; Calcola patternPtr2 (dirPtr + (patCount0+patCount1)*3 + patId2*3)
        LDD     <dirPtr
        PSHS    D
        LDB     <patCount0
        ADDB    <patCount1
        LSLB
        ADDB    <patCount0
        ADDB    <patCount1    ; B = (patCount0+patCount1)*3
        CLRA
        ADDD    ,S++
        PSHS    D             ; salva base
        LDB     <patId2
        LSLB
        ADDB    <patId2
        CLRA
        ADDD    ,S++
        STD     <patternPtr2

        ; Legge i dataOffset (già rilocati) e li usa come indirizzi effettivi
        LDX     <patternPtr0
        LDD     ,X
        STD     <patternPtr0

        LDX     <patternPtr1
        LDD     ,X
        STD     <patternPtr1

        LDX     <patternPtr2
        LDD     ,X
        STD     <patternPtr2

        ; Avanza orderPtr e gestisce wrap
        LDD     <orderPtr
        ADDD    #4
        STD     <orderPtr

        CMPD    <orderEnd
        BLO     noWrap
        LDD     <orderStart
        STD     <orderPtr
noWrap:
        RTS

; ---------------------------------------------------------------------------
; NextRow – Legge la riga corrente da ciascun pattern con supporto repeat
; 
; Ogni riga del pattern è composta da 4 byte:
;   byte 0: noteIdx
;   byte 1: instIdx
;   byte 2: volIdx
;   byte 3: cmd (repeat count)
;
; Se cmd > 0, la riga viene ripetuta cmd+1 volte.
; Il contatore repeatCnt viene decrementato a ogni chiamata.
; Quando raggiunge 0, si passa alla riga successiva.
; ---------------------------------------------------------------------------
NextRow:
        ; ---- Canale 0 ----
        LDA     <repeatCnt0
        BNE     skipRead0

        ; Legge un nuovo record compresso
        LDX     <patternPtr0

        LDA     ,X+
        STA     <tempNote0

        LDB     ,X+
        STB     <tempInst0

        LDA     ,X+
        STA     <tempVol0

        LDB     ,X+
        STB     <repeatCnt0

        ; X punta al record successivo
        STX     <patternPtr0

        ; Lookup wavetable
        LDX     #waveTableAddrs
        LDB     <tempInst0
        LSLB
        ABX
        LDX     ,X
        STX     <waveBase0

        ; Lookup frequenza
        LDX     <freqPtr
        LDA     <tempNote0
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq0

        ; Lookup volume
        LDA     <tempVol0
        LDB     #22
        MUL
        ADDD    <volPtr
        STD     <volBase0

        BRA     doneCh0

skipRead0:
        DEC     <repeatCnt0

doneCh0:

        ; ---- Canale 1 ----
        LDA     <repeatCnt1
        BNE     skipRead1

        ; Legge un nuovo record compresso
        LDX     <patternPtr1

        LDA     ,X+
        STA     <tempNote1

        LDB     ,X+
        STB     <tempInst1

        LDA     ,X+
        STA     <tempVol1

        LDB     ,X+
        STB     <repeatCnt1

        ; X punta al record successivo
        STX     <patternPtr1

        ; Lookup wavetable
        LDX     #waveTableAddrs
        LDB     <tempInst1
        LSLB
        ABX
        LDX     ,X
        STX     <waveBase1

        ; Lookup frequenza
        LDX     <freqPtr
        LDA     <tempNote1
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq1

        ; Lookup volume
        LDA     <tempVol1
        LDB     #22
        MUL
        ADDD    <volPtr
        STD     <volBase1

        BRA     doneCh1

skipRead1:
        DEC     <repeatCnt1

doneCh1:

        ; ---- Canale 2 ----
        LDA     <repeatCnt2
        BNE     skipRead2

        ; Legge un nuovo record compresso
        LDX     <patternPtr2

        LDA     ,X+
        STA     <tempNote2

        LDB     ,X+
        STB     <tempInst2

        LDA     ,X+
        STA     <tempVol2

        LDB     ,X+
        STB     <repeatCnt2

        ; X punta al record successivo
        STX     <patternPtr2

        ; Lookup wavetable
        LDX     #waveTableAddrs
        LDB     <tempInst2
        LSLB
        ABX
        LDX     ,X
        STX     <waveBase2

        ; Lookup frequenza
        LDX     <freqPtr
        LDA     <tempNote2
        TFR     A,B
        LSLB
        ABX
        LDD     ,X
        STD     <freq2

        ; Lookup volume
        LDA     <tempVol2
        LDB     #22
        MUL
        ADDD    <volPtr
        STD     <volBase2

        BRA     doneCh2

skipRead2:
        DEC     <repeatCnt2

doneCh2:

        ; ---- Decrementa rowRemain e, se zero, carica nuovo ordine ----
        DEC     <rowRemain
        LDA     <rowRemain
        BNE     noNewOrder
        LDX     <orderPtr
        JSR     LoadOrderFromX
noNewOrder:
        RTS

; ---------------------------------------------------------------------------
; InitDAC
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
; Fine del codice
; ---------------------------------------------------------------------------
CODE_END   EQU   *

        ORG     CODE_END

; ---------------------------------------------------------------------------
; Variabili in Direct Page (allineate a $4000)
; ---------------------------------------------------------------------------
        ORG     $4000

phase0:          RMB 2
freq0:           RMB 2
waveBase0:       RMB 2
volBase0:        RMB 2
patternPtr0:     RMB 2

phase1:          RMB 2
freq1:           RMB 2
waveBase1:       RMB 2
volBase1:        RMB 2
patternPtr1:     RMB 2

phase2:          RMB 2
freq2:           RMB 2
waveBase2:       RMB 2
volBase2:        RMB 2
patternPtr2:     RMB 2

wavePtr:         RMB 2
freqPtr:         RMB 2
volPtr:          RMB 2
patternDataBase: RMB 2
totalPatSize:    RMB 2
orderPtr:        RMB 2
orderStart:      RMB 2
orderEnd:        RMB 2
orderCount:      RMB 2
rowRemain:       RMB 1
samplesPerRow:   RMB 2
rowCounter:      RMB 2
N:               RMB 1
V:               RMB 1
I:               RMB 1
patCount0:       RMB 1
patCount1:       RMB 1
patCount2:       RMB 1
patId0:          RMB 1
patId1:          RMB 1
patId2:          RMB 1
sum:             RMB 1
dirPtr:          RMB 2
patRemaining:    RMB 1

; Variabili per il supporto repeat
repeatCnt0:      RMB 1
repeatCnt1:      RMB 1
repeatCnt2:      RMB 1

; Variabili temporanee per la lettura delle righe
tempNote0:       RMB 1
tempInst0:       RMB 1
tempVol0:        RMB 1
tempNote1:       RMB 1
tempInst1:       RMB 1
tempVol1:        RMB 1
tempNote2:       RMB 1
tempInst2:       RMB 1
tempVol2:        RMB 1

waveTableAddrs:  RMB 32         ; I word (max 16 wavetable)

; ---------------------------------------------------------------------------
; Dati della canzone (inclusi all'indirizzo $6000)
; ---------------------------------------------------------------------------
        ORG     $3500
SONGDATA:
        INCLUDEBIN "trequarti1shirt.bin"

        END     START