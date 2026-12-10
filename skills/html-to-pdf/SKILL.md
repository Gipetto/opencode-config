---
name: HTML to PDF
description: Render HTML or Markdown to a PDF through headless Chrome and verify the result actually looks right, including page count and a visual check of the rendered layout. Use when asked to "make me a PDF of this", "turn this into a PDF", "generate a report or PDF summary", "convert HTML or Markdown to PDF", or to verify a PDF that was just produced. Do not use when the project already has a chosen document pipeline or LaTeX toolchain, or when the deliverable is a Word document, Google Doc, or HTML page.
---

# HTML to PDF

## 1. Probe before choosing

Check what is installed before writing anything:

```
command -v pandoc wkhtmltopdf weasyprint soffice cupsfilter
test -d "/Applications/Google Chrome.app" && echo chrome
```

Prefer an installed converter that already fits the source. On macOS Chrome is
usually present and is the fallback that needs no install. Report which tool
was chosen and why. Never install a package to make a PDF when Chrome or
`cupsfilter` is present.

## 2. Build the HTML in scratch space

Never write intermediates into the repo. Everything goes under
`$TMPDIR/opencode/`, e.g. `$TMPDIR/opencode/pdf/`.

Write the HTML in appended chunks, not one large write; large single writes
fail on local model servers.

If the source is Markdown, convert it to the template by hand. Do not add a
dependency for it.

Print CSS that works:

```css
@page { size: letter; margin: 14mm 12mm; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  font-size: 10pt; color: #111;
}
table { border-collapse: collapse; font-size: 8.6pt; width: 100%; }
th, td { border: 1px solid #bbb; padding: 2px 5px; vertical-align: top; }
td.date { white-space: nowrap; font-variant-numeric: tabular-nums; }
tr.shade td { background: #eef2f7; }
.callout { border: 1px solid #7a8b9a; background: #f4f7fa; padding: 6px 8px; }
```

Set explicit column widths on tables; auto layout blows out on wide content.
Use `tr.shade` for emphasis rows and `.callout` for caveats.

## 3. Render

```
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless --disable-gpu --no-pdf-header-footer \
  --user-data-dir="$TMPDIR/opencode/pdf/profile" \
  --print-to-pdf="<absolute output path>" "file://<absolute input path>"
```

`--user-data-dir` points at a scratch directory on purpose: without it Chrome
contends with the user's running profile and emits allocator/profile errors.

Success signal is a line reading `N bytes written to file <path>`. The
CVDisplayLink and allocator warnings are harmless noise.

## 4. Verify

Three common checks are false. Do not rely on them.

- `mdls -name kMDItemNumberOfPages` returns stale cached metadata immediately
  after writing. Do not trust it.
- Decompressing PDF streams and grepping for expected words proves nothing.
  Chrome subsets fonts and encodes glyphs, so ASCII probes return "not found"
  on a perfectly correct PDF. Absence of extracted text is not a defect.
- `qlmanage -t` thumbnails are cached per filename. Re-rendering a PDF with the
  same name returns the previous page image, silently validating the old file.

What works — count pages from the object table:

```
python3 -c "import re,sys; print(len(re.findall(rb'/Type\s*/Page\b', open(sys.argv[1],'rb').read())))" "<path>"
```

Then look at the rendering. Screenshot the HTML at print content width; a
screen-width screenshot does not reflect print layout. For letter with 12 mm
side margins the content width is about 730 px at 96 dpi:

```
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless --disable-gpu \
  --user-data-dir="$TMPDIR/opencode/pdf/profile" \
  --screenshot="$TMPDIR/opencode/pdf/check.png" \
  --window-size=730,2100 --default-background-color=FFFFFFFF \
  "file://<absolute input path>"
```

Read the PNG image. To check one section of a long document, write a trimmed
HTML containing only that section and screenshot that.

A byte count alone is not evidence the document is correct.

## 5. Deliver

Write the PDF to the requested location with an absolute path. Report the page
count and size from the object-table check, and say which page(s) were visually
inspected.
