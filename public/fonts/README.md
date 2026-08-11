# Vendored fonts

Both typefaces are shipped here rather than fetched from a font CDN, so the site
renders correctly with the venue network unplugged. Nothing on any page reaches
the internet for a font.

| Family | Weights | Licence |
| --- | --- | --- |
| **Lato** — body copy | 400, 700 | [SIL Open Font License 1.1](https://openfontlicense.org/) — full text in [`OFL.txt`](OFL.txt) |
| **Atkinson Hyperlegible** — headings and labels, designed by the Braille Institute for maximum legibility | 400, 700 | See [the Braille Institute's font page](https://www.brailleinstitute.org/freefont/) |

Both are freely redistributable, which is why they can live in this repo.

> **Check before you publish.** Atkinson Hyperlegible's licence changed with the
> 2025 release — earlier cuts ship under the Braille Institute's own free font
> licence, later ones under the SIL OFL. These WOFF2 files were subset from
> Google Fonts and the release they came from is not recorded, so confirm which
> terms apply to the exact files here and add the matching licence text beside
> `OFL.txt`. Lato has always been OFL 1.1, so it needs nothing further.

Files were subset from Google Fonts as WOFF2, split into `latin` and `latin-ext`;
the `@font-face` blocks in `public/css/hcs.css` carry the matching
`unicode-range`, so a browser only pulls the subset it needs (~25 KB for an
English page).

## Replacing them

Drop in a new WOFF2 with the same filename and it's picked up on the next
request — no build step. If you add a weight, add the `@font-face` block too;
the stylesheet only declares 400 and 700, and anything else gets synthesised.

If you swap in a differently-licensed family, update the table above and the
Licence section of the top-level `README.md`.
