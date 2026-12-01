/*
 * TH3 variant manifest.
 *
 * Mirrors memory-bank/systemPatterns.md. This is a *classic* script (not an
 * ES module) on purpose: `<script type="module">` imports are blocked by CORS
 * when the page is opened over file://, and this tool must work when opened
 * directly in a browser.
 *
 * The property names below are numeric literals, so `MANIFEST.variants[3]`,
 * `[4]` and `[5]` resolve them (0x03 === 3, etc.).
 */
'use strict';

const MANIFEST = {
  magic: "TH3",
  variants: {
    0x03: {
      description: "3ch wavetable + volume",
      player: "main.asm",
      exporter: "thomsonBin3ch.cpp",
      layout: {
        headerSize: 14,
        rowSize: 4,
        sections: ["tempo", "orders", "directory", "patternData", "wavetables", "freqTable", "volTable"]
      }
    },
    0x04: {
      description: "2ch wavetable + 1ch PCM (with loop support)",
      player: "main_pcm_loop.asm",
      exporter: "thomsonBin2ch1pcm.cpp",
      layout: {
        headerSize: 15,
        rowSize: 4,
        sections: ["tempo", "orders", "directory", "patternData", "wavetables", "freqTable", "pcmFreqTable", "volTable", "sampleDir", "sampleData"]
      }
    },
    0x05: {
      description: "3ch wavetable, no volume, fixed instrument",
      player: "main_simple.asm",
      exporter: "thomsonBin3chSimple.cpp",
      layout: {
        headerSize: 12,
        rowSize: 2,
        sections: ["tempo", "orders", "directory", "patternData", "wavetables", "freqTable"]
      }
    },
    /* Experimental: the player (main_pcm_loop_fx06.asm) is not written yet, but
     * the exporter is committed and its output must be inspectable. */
    0x06: {
      description: "Thomson 2ch+1pcm FX (experimental)",
      player: "main_pcm_loop_fx06.asm (player pending)",
      exporter: "thomsonBin2ch1pcmFx.cpp",
      status: "experimental",
      layout: {
        headerSize: 15,
        rowSize: 6,
        sections: ["tempo", "orders", "directory", "patternData", "wavetables", "freqTable", "pcmFreqTable", "volTable", "sampleDir", "sampleData"]
      }
    }
  }
};
