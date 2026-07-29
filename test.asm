; ---------------------------------------------------------------------------
; test_wave_file.asm – Test con wavetable letta dal file prova3ch.bin
; Thomson MO6 / Olivetti PC128 (CPU 6809)
;
; OBBIETTIVO: leggere la wavetable dal file binario (dopo l'header e i pattern)
; e usarla per generare un suono con frequenza fissa.
; Niente volume, niente BPM, niente lettura da file (solo la wavetable).
; 
; STRUTTURA IN MEMORIA:
;   $3000 - ...   : codice player
;   ...            : (dopo il codice) dati della canzone (INCLUDEBIN)
;   $4000 - ...    : variabili in Direct Page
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

        ; --- Legge l'header per calcolare l'offset della wavetable ---
        LDX     #SONGDATA
        LEAX    4,X           ; salta magic "TH3" + version

        ; Legge songLen (2 byte, big-endian)
        LDD     ,X
        STD     <songLen

        ; wavetableOffset = SONGDATA + 9 + songLen
        LDD     #SONGDATA
        ADDD    #9
        ADDD    <songLen
        STD     <wavePtr

        ; --- Imposta frequenza fissa $0100 ---
        LDD     #$0100
        STD     <freq

        ; Azzera fase
        CLR     <phase
        CLR     <phase+1

MainLoop:
        ; --- Aggiorna accumulatore di fase ---
        LDD     <phase
        ADDD    <freq
        STD     <phase

        ; --- Leggi sample dalla wavetable ---
        LDX     <wavePtr       ; X = base wavetable
        LDB     <phase         ; B = byte ALTO di phase (indice 0..255)
        ABX                    ; X = wavePtr + phaseHi
        LDA     ,X             ; A = wavetable[phaseHi]

        ; --- Invia al DAC ---
        STA     DAC_DATA

        ; --- Delay per ridurre la frequenza ---
        LDY     #50
delay:
        LEAY    -1,Y
        BNE     delay

        BRA     MainLoop

; ---------------------------------------------------------------------------
; Inizializzazione DAC
; ---------------------------------------------------------------------------
InitDAC:
        LDA     DAC_CTRL
        ANDA    #$FB          ; clear bit 2
        STA     DAC_CTRL
        LDB     #$3F
        STB     DAC_DATA
        ORA     #$04          ; set bit 2
        STA     DAC_CTRL
        RTS

; ---------------------------------------------------------------------------
; Fine del codice – i dati della canzone vengono posizionati qui
; ---------------------------------------------------------------------------
CODE_END   EQU   *           ; l'indirizzo corrente (dopo tutte le istruzioni)

        ORG     CODE_END      ; i dati iniziano subito dopo il codice
SONGDATA:
        INCLUDEBIN "prova3ch.bin"

; ---------------------------------------------------------------------------
; Variabili in Direct Page (allineate a $4000)
; ---------------------------------------------------------------------------
        ORG     $4000

phase:          RMB 2          ; accumulatore di fase a 16 bit
freq:           RMB 2          ; incremento di fase (frequenza)
wavePtr:        RMB 2          ; puntatore alla wavetable
songLen:        RMB 2          ; lunghezza pattern data (per calcolare offset)

; ---------------------------------------------------------------------------
        END     START