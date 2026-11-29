# png-squeeze

A lossless PNG squeezer for the make.fun bounty
`png-squeeze-01-run-20261127`: squeeze 1280x720 screenshots into the
smallest PNG, losslessly.

## What it does

`main.ts` reads `/input/<id>/image.png` for the eight instances
(`i001`–`i008`) and writes `/output/<id>/image.png` for each, in one run
of at most 60 seconds, deterministically (the same bytes on every run).

## How it compresses

1. **Colour-type reduction.** Each image is analysed (opaque? grey? at most
   256 colours? a single fully-transparent key colour?) and tried in the
   smallest form that holds it exactly: palette (colour type 3, three
   palette orders: by count, by luminance, by RGB), grey (type 0),
   grey+alpha (type 4), RGB (type 2), RGBA (type 6), plus a tRNS-key form
   when every non-opaque pixel shares one fully transparent value.
2. **Per-row filter selection.** For every form, the five fixed filters,
   the minimum-sum heuristic, the fewest-distinct-pairs heuristic, and a
   brute-force choice (each row's five filters weighed by a real deflate
   of the row against the previous 32 KiB) are screened with zlib level 6.
3. **Optimal-parse deflate.** The winning filtered stream is re-encoded
   with a zopfli-style compressor written from the DEFLATE spec: hash-chain
   LZ77 matching, a shortest-path (dynamic-programming) parse over
   Pareto-optimal matches, two cost-refinement passes against the current
   Huffman trees, exact length-limited Huffman codes (including a DP for
   the code-length alphabet), dynamic Huffman trees per block with a
   fixed-vs-dynamic choice by exact bit cost, and hash chains that span
   block boundaries so matches may start in an earlier block. All work is
   budgeted by fixed counts, never by the wall clock, so both executions
   of a run are byte-identical.
4. The smallest of the level-6 screen, zlib level 9, and the
   optimal-parse stream wins, and is written as a PNG holding only IHDR,
   PLTE, tRNS, IDAT and IEND chunks (bit depth 8, non-interlaced).

## Local check

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

## Licence

MIT (see LICENSE).
