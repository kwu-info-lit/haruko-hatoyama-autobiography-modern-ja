# EPUB Reader (GitHub Pages)

A dedicated reader for viewing `book.epub` in the browser with its vertical (tategaki) layout preserved. It has no external library dependencies.

## Features

- Vertical (`vertical-rl`) and horizontal (`horizontal-tb`) pagination with book-like proportions and subtle reading-direction page turns
- Table of contents with collapsible chapter subheadings (`h2` / `h3`), active subheading tracking in the running head, EPUB download, and a link to the 1929 original edition
- Local bookmarks (`しおり`) with passage excerpts and keyboard shortcut (`B`)
- Full-text search supporting Kyujitai / historical kanji variants, multi-hit section highlighting, and a floating hit-stepping bar (`F3` / `Shift+F3`, `n` / `N`)
- Display settings (font size, line height, Mincho/Gothic typeface, writing mode, light/sepia/dark/auto themes; ruby toggle appears automatically only when the EPUB contains ruby annotations)

## Structure

| File | Role |
| --- | --- |
| `index.html` | Page skeleton (toolbar, TOC/bookmarks drawer, search, floating search nav, display settings) |
| `reader.css` | UI styles and body typesetting (`@layer book` / `@layer reader`) |
| `reader.js` | Main application (controls, settings, bookmarks, search navigation, progress, persistence) |
| `lib/zip.js` | ZIP extraction with validation (uses the browser's built-in `DecompressionStream`) |
| `lib/epub.js` | EPUB parsing (OPF, table of contents, subheadings, stylesheets, fonts) |
| `lib/pager.js` | Pagination with CSS multi-column layout, heading tracking, excerpts, and anchor management |
| `lib/search.js` | Full-text search (strips ruby, normalizes width/case/Kyujitai variants with exact UTF-16 offset maps) |

## Publishing

When changes are pushed to the `main` branch, GitHub Actions (`.github/workflows/pages.yml`) builds `book.epub` with Re:VIEW and publishes it to GitHub Pages together with the contents of this folder. Because `book.epub` is generated at build time, it is not kept in this folder (it is excluded by `.gitignore`).

## Previewing Locally

```sh
bundle exec rake epub
cp book.epub public/
cd public
python3 -m http.server 8000
# Open http://localhost:8000/
```

`fetch` does not work over `file://`, so always open the reader through an HTTP server.
