# Bundled UI Fonts

Paperclip bundles Inter for the board UI so screenshots and packaged installs use
the same sans-serif text stack without relying on host font packages.

## Inter

- Upstream project: https://github.com/rsms/inter
- Version: v4.1
- Source files:
  - https://raw.githubusercontent.com/rsms/inter/v4.1/docs/font-files/InterVariable.woff2
  - https://raw.githubusercontent.com/rsms/inter/v4.1/docs/font-files/InterVariable-Italic.woff2
- License: SIL Open Font License 1.1
- License text: https://github.com/rsms/inter/blob/v4.1/LICENSE.txt

Redistribution note: Inter is redistributed under the SIL Open Font License 1.1.
The bundled WOFF2 files are included unmodified from the upstream v4.1 release.

## Paper Mono

- Upstream project: https://github.com/paper-design/paper-mono
- Version: v1.000
- Release archive: https://github.com/paper-design/paper-mono/releases/download/v1.000/paper-mono-v1.000.zip
- Archive SHA-256: `8642652985dc87bf4cfd07c89942899e611c3c774fc25284c0dd4fe86a993a13`
- Source file: `fonts/webfonts/PaperMono[wght].woff2`, bundled without modification as `PaperMono-Variable.woff2`
- License: SIL Open Font License 1.1; included in `PaperMono-OFL.txt`

The refreshed task-row specimen uses this variable webfont for task identifiers.
It supports upright weights 100–800. Existing uses of the system monospace stack
remain unchanged until their design is reviewed.

## Geist and Geist Mono

- Upstream project: https://github.com/vercel/geist-font
- Source: npm `@fontsource-variable/geist@5.3.0` and `@fontsource-variable/geist-mono@5.3.0`
  (`files/geist-latin-wght-normal.woff2`, `geist-latin-ext-wght-normal.woff2`,
  `geist-latin-wght-italic.woff2`, `geist-mono-latin-wght-normal.woff2`,
  `geist-mono-latin-ext-wght-normal.woff2`), bundled without modification as
  `Geist-Latin.woff2`, `Geist-LatinExt.woff2`, `Geist-Latin-Italic.woff2`,
  `GeistMono-Latin.woff2` and `GeistMono-LatinExt.woff2`.
- License: SIL Open Font License 1.1; included in `Geist-OFL.txt`

Geist is the board UI's sans-serif and Geist Mono its monospace face, matching the
Symphony dashboard. Inter and Paper Mono stay bundled as fallbacks.

## Kortix CompanyOS wallpapers

The wallpaper presets, WebGL renderer, and Dither effect are adapted from
[Kortix CompanyOS](https://github.com/kortix-ai/CompanyOS). The Dither JPEGs
come from CompanyOS, and the gradient thumbnails are rendered from the
adapted shader. These files are covered by [Elastic License 2.0](../wallpapers/Kortix-Elastic-License-2.0.txt).
