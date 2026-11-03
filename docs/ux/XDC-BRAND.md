# XDC brand alignment

Follow-up to [issue #1239](https://github.com/XDCIndia/SkyNet/issues/1239) and [draft PR #1240](https://github.com/XDCIndia/SkyNet/pull/1240), requested on 3 November 2026.

## What and why

Make SkyNet feel like an XDC product. Use the current [xdc.network](https://xdc.network/) visual system while keeping dense monitoring pages compact. The source reference is [XDCIndia/xdc.network-web](https://github.com/XDCIndia/xdc.network-web/tree/a7ea23d10c474a0fa89bc5de06a4bda108c98e36). Its current root Next.js application is the reference; older dark Labs style documents describe a different surface.

| Element | XDC reference | SkyNet application |
| --- | --- | --- |
| Brand blue | `#145de9`; hover `#0d47b9` | Navigation, actions and analytical charts |
| Text | Ink `#0c2442`; muted `#52647b` | Page titles, labels and supporting text |
| Surfaces | Paper `#fcfdfd`; soft `#f1f5f7`; hero `#edf4fd` | Canvas, white panels and compact page headers |
| Borders | `#d7e1e8` | Cards, tables and navigation separators |
| Typography | DM Sans body; Manrope headings | Locally served variable WOFF2 fonts with system fallback |
| Actions | Pill primary controls | Compact rounded controls sized for a dashboard |
| Identity | Official XDC wordmark | Light/dark wordmarks plus the SkyNet product descriptor |

Source paths: `src/app/reference-ux.css`, `src/app/ux.css`, `src/app/globals.css`, and `src/components/shell.tsx`. Imported wordmarks are `public/assets/images/xdc-network-logo.svg` and `xdc-network-logo-white.svg`; preview favicon is `src/app/icon.svg`. The SVG geometry is unchanged. Provenance and font source URLs are recorded in [brand-assets.json](brand-assets.json).

## Theme and data behavior

Light is the default for new visitors. An explicit saved light/dark/system preference in the source app remains respected by next-themes. The static preview preserves its saved light/dark preference. The dark option uses the same XDC blue identity and the official white wordmark.

Blue indicates an action, selection or chart series. Green remains reserved for healthy/success labels; warning and critical labels keep separate colors and text. The preview remains sample-backed. No data source, collector, API contract or operational action changes in this follow-up.

Fonts are self-hosted so SkyNet's `font-src 'self'` policy stays intact. The DM Sans and Manrope SIL OFL 1.1 licenses are included beside the font files. No new remote font request or CSP relaxation is required. This does not assert a repository-wide license for the XDC reference site.

## Workflow and validation

Inspect the current reference and effective CSS, apply tokens and exact assets, check each preview template, inspect mobile and both themes, then publish the same private Site and append to the same PR.

- All 20 task templates render a page heading without desktop document-wide overflow.
- The directory still exposes all 73 original product routes.
- Light/dark switching and persistence across reloads were checked.
- The 390px mobile layout fits; closing the drawer restores focus to its trigger; command search finds the calculator.
- Navigation regression tests, focused type checks and syntax checks remain the local validation scope. Full production checks remain required before merge.

## Summary

The same private Site and draft PR now use XDC's official identity, colors and typography. The operational layout and honest sample/unmeasured labels remain intact. Revert the brand alignment commit to undo this follow-up; revert both UX commits to remove the complete redesign.
