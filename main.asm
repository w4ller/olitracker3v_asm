        ; player.asm – 1 channel MO6/PC128 DAC player, asm6809
        ; ORG $3000 come richiesto

        ORG     $3000

; --------------------------------------------------------------------------
; Costanti hardware MO6/PC128
; --------------------------------------------------------------------------

DAC_CTRL   EQU   $A7CF      ; registro controllo DAC (bit 2 = enable)
DAC_DATA   EQU   $A7CD      ; registro dati DAC (6 bit) [web:93]

; --------------------------------------------------------------------------
; Costanti formato olitracker3v / Furnace
; --------------------------------------------------------------------------

HEADER_SIZE   EQU   5       ; 5 byte di header
ROW_SIZE      EQU   12      ; 12 byte per row (3 canali × 4) [web:130]
INC1          EQU   $0100   ; incremento di fase fisso (big endian)

; --------------------------------------------------------------------------
; Song data – incluso dal binario Furnace
; --------------------------------------------------------------------------

SONGDATA:
        INCLUDEBIN "binarySong.bin"   ; intero file olitracker3v

; --------------------------------------------------------------------------
; Variabili (RAM) – puoi adattare gli indirizzi a seconda della mappa MO6
; --------------------------------------------------------------------------

phaseHi    RMB   1          ; byte alto dell'accumulatore di fase (A)
phaseLo    RMB   1          ; byte basso dell'accumulatore di fase (B)
wavePtr    RMB   2          ; puntatore base alla wavetable instrument 0
addrTmp    RMB   2      ; puntatore temporaneo 16-bit

; --------------------------------------------------------------------------
; Inizializzazione DAC
; --------------------------------------------------------------------------
InitDAC:
        LDA   DAC_CTRL
        ANDA  #$FB          ; clear bit 2 → disabilita DAC
        STA   DAC_CTRL

        LDB   #$3F          ; valore iniziale
        STB   DAC_DATA

        ORA   #$04          ; set bit 2 → abilita DAC
        STA   DAC_CTRL
        RTS

; --------------------------------------------------------------------------
; Inizializzazione player 1 canale
; - calcola waveOffset = SONGDATA + HEADER_SIZE + (songSize * ROW_SIZE)
;   ma per ora assumiamo songSize=1 e prendiamo la wavetable immediatamente
;   dopo la prima row, come nel tuo esempio (1 row).
; --------------------------------------------------------------------------
InitPlayer:
        ; X = SONGDATA
        LDX   #SONGDATA

        ; salta header (5 byte)
        LEAX  HEADER_SIZE,X

        ; salta 1 row (12 byte) – per ora usiamo solo la prima row e 1 strumento
        LEAX  ROW_SIZE,X        ; X = base wavetable instrument 0

        ; salva puntatore wavetable in RAM
        STX   wavePtr

        ; azzera accumulatore di fase
        CLR   phaseHi
        CLR   phaseLo

        RTS

; --------------------------------------------------------------------------
; PLAY_STEP – un passo di output:
; - incrementa ACC1 di INC1
; - usa phaseHi come indice 0..255 nella wavetable
; - legge wavetable[phaseHi] e manda al DAC [web:130]
; --------------------------------------------------------------------------
PlayStep:
        ; --- aggiorna accumulatore di fase ---
        LDA   phaseHi
        LDB   phaseLo
        ADDD  #INC1            ; phase += INC1
        STA   phaseHi
        STB   phaseLo

        ; --- calcola indirizzo base + phaseHi (unsigned 0..255) ---
        LDD   wavePtr          ; D = base wavetable (16 bit)
        ADDB  phaseHi          ; somma indice al byte basso
        ADCA  #0               ; propaga il carry al byte alto
        STD   addrTmp          ; addrTmp = wavePtr + phaseHi

        ; --- legge il sample dalla wavetable ---
        LDx   addrTmp          ; X = addrTmp
        LDA   ,X               ; sample = wavetable[phaseHi]
        STA   DAC_DATA         ; manda al DAC

        RTS

; --------------------------------------------------------------------------
; MAIN – init + loop
; --------------------------------------------------------------------------
START:
        JSR   InitDAC
        JSR   InitPlayer

MainLoop:
        JSR   PlayStep
        ; TODO: qui inserirai un delay legato al BPM/note
        BRA   MainLoop

        END   START
