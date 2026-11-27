# PNG Squeeze — Squeeze Screenshots into the Smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/zetinhere/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/zetinhere/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for make.fun's "Squeeze screenshots into the
smallest PNG" bounty ($100 in USDC). It reads a set of 8 screenshots
(1280x720 RGBA) from `/input` and writes each one back as a PNG in as few
bytes as it can, losslessly — every pixel's red, green, blue and alpha must
decode exactly as they are.

## How it works

- **Colour reduction**: each image is analysed for opacity, greyness and its
  colour census (at most 256 colours). It is written as a palette image
  (indices ordered by count or by luminance), grey, grey+alpha, RGB or RGBA,
  whichever compresses smallest — with a tRNS key when a single fully
  transparent colour can stand in for the alpha channel.
- **Filter search**: for every row, all five PNG filters are tried — one
  fixed filter for the whole image, adaptive minimum-sum / fewest-pairs /
  entropy-cost choices, and a brute-force search that scores each trial row
  with zlib level 4 against the previous 32 KiB as its dictionary. Candidates
  are screened with zlib level 6 and the two best re-checked at level 9.
- **Deflate**: a custom optimal-parsing deflate (hash-chain LZ77 with a
  128-entry chain, dynamic-programming parse, length-limited Huffman, fixed
  vs dynamic per block, four re-estimation iterations) — falling back to
  zlib level 9 whenever that is smaller. Everything is deterministic: fixed
  block sizes, fixed iteration counts, no clock, no randomness.

Practice-set score (kit grade-local): **718,255 / 1,000,000**, all 8
instances answered, in about 43 seconds of the 60-second wall budget.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png`. Node 22
only, built-in modules only, no dependencies. For local testing the input
and output directories can be overridden with `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR`.

<sub>Entered on [make.fun](https://make.fun/?ref=jc69fpy6)</sub>
