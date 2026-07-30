; ---------------------------------------------------------------------------
; test_freq.asm – Legge la frequenza dalla tabella frequenze del file
; Thomson MO6 / Olivetti PC128 (CPU 6809)
;
; OBBIETTIVO: leggere la prima frequenza dalla tabella frequenze del file binario
; e usarla per generare il suono. La wavetable è già letta dal file.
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

        ; Legge N (numero di note), V (numero di volumi), I (numero di strumenti)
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

        ;  --- Calcola freqOffset = wavetableOffset + I * 256 ---
        LDD     <wavePtr
        PSHS    D              ; salva wavePtr
        LDB     <I             ; B = I
        CLRA                   ; A = 0
        EXG     A,B            ; A = I, B = 0 → D = I * 256
        ADDD    ,S++           ; D = wavePtr + I*256
        STD     <freqPtr

                ; --- volOffset = freqOffset + N * 2 ---
        LDD     <freqPtr
        PSHS    D
        LDB     <N
        LSLB                ; B = N * 2
        CLRA
        ADDD    ,S++
        STD     <volPtr

        ; --- Legge la PRIMA frequenza dalla tabella (big-endian) ---
        LDX     <freqPtr
        LDD     ,X            ; D = prima frequenza (big-endian)
        STD     <freq         ; la usa come incremento di fase

        ;  --- Usa il PRIMO volume (indice compatto 0) ---
        LDA     #0
        STA     <volumeIdx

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

        ; --- Applica volume (tabella di lookup) ---
        LDX     <volPtr       ; X = base tabella volumi
        LDB     <volumeIdx    ; B = indice compatto (0..V-1)
        ; B = B * 22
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
        ABX                 ; X = volPtr + volumeIdx * 22
        LDA     A,X           ; A = volTable[volumeIdx][sample]

        ; --- Invia al DAC ---
        STA     DAC_DATA

        ; --- Delay per ridurre la frequenza ---
        LDY     #100
delay:
        LEAY    -1,Y
        BNE     delay

        BRA     MainLoop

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

phase:          RMB 2          ; accumulatore di fase
freq:           RMB 2          ; frequenza (incremento di fase)
wavePtr:        RMB 2          ; puntatore alla wavetable
freqPtr:        RMB 2          ; puntatore alla tabella frequenze     
volPtr:         RMB 2          ; puntatore alla tabella volumi
songLen:        RMB 2          ; lunghezza pattern data
N:              RMB 1          ; numero di note
V:              RMB 1          ; numero di volumi
I:              RMB 1          ; numero di strumenti
volume:         RMB 1
temp:           RMB 1
volumeIdx       RMB 1
; ---------------------------------------------------------------------------
        END     START