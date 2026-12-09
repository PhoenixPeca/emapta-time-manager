---
name: Emapta Time Manager
description: A local operator panel where each automated run is a strip of film and the delivered frame is shown as a selected print.
colors:
  film-black: "#121212"
  film-raised: "#1d1d1b"
  film-line: "#2c2c29"
  sprocket: "#34342f"
  film-text: "#e7e5df"
  film-muted: "#9a978f"
  edge-amber: "#e89a2c"
  edge-amber-dim: "#a8865a"
  edge-amber-on-paper: "#94600f"
  grease-pencil: "#d3301f"
  grease-on-film: "#ff7a66"
  ok-on-film: "#7fcf9c"
  print-paper: "#fbfbf8"
  paper-shade: "#f1f0eb"
  paper-line: "#dad8d0"
  ink: "#141413"
  graphite: "#62625c"
  fixer-green: "#26734a"
  weekend-orange: "#a9470b"
  weekend-wash: "#fdf0e3"
  weekend-edge: "#ecbf96"
typography:
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif"
    fontSize: "21px"
    fontWeight: 650
    lineHeight: 1.45
    letterSpacing: "-0.01em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.45
    fontFeature: "tnum"
  body-sm:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
  meta:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
  edge-print:
    fontFamily: "Archivo Narrow, Arial Narrow, sans-serif"
    fontSize: "13px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0.1em"
  mono:
    fontFamily: "ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "13px"
    fontWeight: 400
rounded:
  none: "0px"
  sm: "5px"
  md: "6px"
spacing:
  hair: "4px"
  xs: "8px"
  sm: "14px"
  md: "20px"
  lg: "24px"
  gutter: "40px"
  rail: "248px"
components:
  button-primary:
    backgroundColor: "{colors.film-black}"
    textColor: "{colors.print-paper}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.md}"
    padding: "9px 16px"
  button-primary-hover:
    backgroundColor: "{colors.film-line}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.md}"
    padding: "9px 16px"
  button-ghost-hover:
    backgroundColor: "{colors.paper-shade}"
  button-rail:
    backgroundColor: "transparent"
    textColor: "{colors.film-text}"
    typography: "{typography.meta}"
    rounded: "{rounded.sm}"
    padding: "5px 10px"
  input-field:
    backgroundColor: "#ffffff"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "7px 10px"
  run-item:
    backgroundColor: "{colors.film-black}"
    textColor: "{colors.film-text}"
    typography: "{typography.meta}"
    padding: "12px 0"
  frame:
    backgroundColor: "{colors.paper-shade}"
    rounded: "{rounded.none}"
  contact-thumb:
    backgroundColor: "{colors.paper-shade}"
    rounded: "{rounded.none}"
  contact-thumb-unexposed:
    backgroundColor: "{colors.film-raised}"
  toast:
    backgroundColor: "{colors.film-black}"
    textColor: "{colors.film-text}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.md}"
    padding: "10px 14px"
---

# Design System: Emapta Time Manager

## Overview

**Creative North Star: "The Contact Sheet"**

Every run is a strip of film. The black rebate down the left edge holds the run history as edge-print codes between sprocket perforations; the bright print paper to its right holds the frames that run exposed, laid straight on the paper with no card chrome. The frame that reached the phone sits in a solid ink frame, like a selected print; a failed frame sits in a solid red frame. The operator reads the outcome at a glance from the frame and its caption, not from status pills.

The system is dense and quiet. One working surface, one dark rail, one type size for all metadata with rank carried by weight and case. Colour is almost entirely neutral (film black, paper, ink, graphite); amber appears only as edge-print numerals, and red appears only for failure, live clocking and Philippine holidays. Motion is darkroom motion: frames develop from black to image as each step completes and the safelight glows on the frame being exposed.

This record was written from the shipped build (`public/app.css`, `public/index.html`, `public/app.js`). The delivered-run review screenshot (`.impeccable/review/delivered.png`) shows a stand-in image (the Emapta intro page) inside the delivered frame because no credentials existed at the time; that image is placeholder content, not part of the system.

**Key Characteristics:**
- Black film rebate rail with sprocket perforations on both edges, fixed at the rail width.
- Bright RC print-paper work area; frames sit directly on it, square-cornered, with a single hairline edge.
- Amber condensed edge-print codes (run numbers, frame codes like 2E) as the only typographic ornament.
- Red reserved for failure, live clocking (LIVE tag, Clock in/out buttons) and Philippine holiday tags.
- Frames develop from black to image; the delivered frame sits in a solid ink frame.

## Colors

A monochrome film-and-paper palette with two accents: amber edge print and signal red.

### Primary
- **Signal Red** (grease-pencil): failure and live actions. The solid frame around a failed frame or thumbnail, the frame caption, the failure outcome line, the error toast, the LIVE tag, the live Clock in/out buttons and PH holiday tags.
- **Grease on Film** (grease-on-film): the same red lifted for legibility on the black rebate (failed run outcome, missing-setup crosses).

### Secondary
- **Edge-Print Amber** (edge-amber): film-edge numerals on the black rail: the product mark, run codes, the Setup label, the "exposing" label, the in-progress run line, and text selection.
- **Edge Amber on Paper** (edge-amber-on-paper): the same edge print darkened to hold contrast on print paper; used for frame codes (2A to 2F) under contact-strip thumbnails.
- **Dim Amber** (edge-amber-dim): hover border on rail buttons only.

### Neutral
- **Film Black** (film-black): the rebate rail, the primary button, the toast, a frame's border while exposing.
- **Film Raised** (film-raised): unexposed and pending frames (a frame not yet developed is black), and the frame while a run is exposing.
- **Film Line** (film-line): hairline dividers between runs on the rail; primary button hover.
- **Sprocket** (sprocket): the perforations and the rail's scrollbar.
- **Film Text / Film Muted** (film-text, film-muted): primary and secondary text on the rail.
- **Print Paper** (print-paper): the body and work area.
- **Paper Shade** (paper-shade): the empty frame bed behind letterboxed images; ghost button hover.
- **Paper Line** (paper-line): every hairline on paper: frame and thumbnail edges, schedule form rules, log rule, field and ghost button borders.
- **Ink** (ink): text on paper, focus outline, pressed-thumbnail border, in-progress outcome.
- **Graphite** (graphite): metadata on paper: field labels, step details, timestamps, muted caption text.
- **Fixer Green** (fixer-green, ok-on-film on the rail): success text only, the "Sent to Pushover" outcome and the delivered step detail. Never a fill.

### Caution
- **Weekend Orange** (weekend-orange, on a weekend-wash bed with a weekend-edge border): calendar weekends only, the days where clocking is possible but not recommended. It colours the Sat and Sun weekday labels, a weekend's date code and day name, and the legend swatch; open switches on a weekend take the weekend edge. Past and out-of-window weekends stay neutral, because nothing can be scheduled there. It is a caution, not a failure, so it never replaces signal red, and it is never used outside the calendar.

### Named Rules
**The Solid Frame Rule.** Outcome is shown by the frame itself: ink for delivered, red for failed. No hand-drawn marks (loops, rings, crosses) anywhere.

**The Edge-Print Rule.** Amber only ever appears as condensed edge-print numerals and labels, the way a film manufacturer prints frame numbers on the rebate. On paper it drops to the darker edge-amber-on-paper value.

## Typography

**Edge-print Font:** Archivo Narrow 700 (with Arial Narrow), self-hosted
**Body Font:** the platform UI stack (-apple-system, Segoe UI, Roboto)
**Mono Font:** ui-monospace (SF Mono, Menlo), for cron expressions and `code` only

**Character:** a working instrument. The platform face carries reading; Archivo Narrow uppercase carries codes and captions, like numbers printed along a film edge. Numerals are tabular everywhere.

### Hierarchy
- **Title** (650, 21px, -0.01em): the run title in the header ("Run 2 · Mon, Nov 30, 10:01"). The largest type on the page.
- **Body** (400, 15px, 1.45): base text.
- **Body small** (400 to 600, 14px): outcome line, buttons, empty-frame copy, log summary, toast.
- **Meta** (400 to 600, 13px): every piece of frame and run metadata: rail dates and outcomes, step labels (600) and details (400, graphite), field labels, log lines.
- **Edge print** (700, 13px, 0.1em, uppercase): run codes, frame codes (0.08em), frame captions, the product mark and the rail's Setup label.

### Named Rules
**The One Meta Size Rule.** All frame and run metadata is 13px. Rank comes from weight (600 label vs 400 detail), case (uppercase edge print vs sentence case), and colour (ink, graphite, amber), never from a second size.

## Layout

A two-column grid: the film rail at a fixed 248px on the left, sticky and full height, and the print sheet filling the rest (max 1360px, padding 24px 40px 28px, 20px vertical gap). The sheet stacks a header bar (title and outcome left, actions right), an optional schedule form between two hairlines, the large frame, a six-column contact strip (14px gap), and a collapsible run log capped at 110ch.

The large frame is a crop window onto the top of the captured dashboard; its height is `clamp(320px, 100vh - 390px, 700px)` so the contact strip stays in the first viewport. Contact-strip thumbnails all share one aspect ratio (1440 / 900), so every frame sits at the same scale and crop.

Below 900px the rebate turns into a horizontal strip across the top: perforations hide, runs scroll sideways with snap, setup collapses to an inline row, the sheet gutter drops to 16px, the frame takes the 1440/900 ratio, and the strip goes to three columns. Below 520px the strip is two columns and the header actions stretch full width.

## Elevation & Depth

Flat. Depth comes from the film/paper contrast and from developing: an unexposed frame is black, an exposed one is the image. Frames have no shadow and no lift. The only shadow in the system is the toast, which floats above everything.

### Shadow Vocabulary
- **Toast float** (`box-shadow: 0 8px 24px rgba(0,0,0,.18)`): the transient toast only.
- **Field focus halo** (`box-shadow: 0 0 0 3px rgba(20,20,19,.08)`): focused inputs and selects, paired with an ink border.

### Named Rules
**The Flat Print Rule.** Frames lie flat on the paper. State is shown by marks (ring, cross), by border colour, and by development, never by elevation.

## Shapes

Frames and thumbnails are square-cornered with a 1px hairline edge, like prints on a sheet. Controls carry a small radius: buttons and toast 6px, fields and rail buttons 5px. Outcome frames are solid: a 1px border plus a 1px outer ring of the same colour (2px total), ink for delivered, red for failed. Today's date in the calendar is a filled ink tag (3px radius). Sprocket holes are 9 x 10px rounded rectangles repeating every 19px.

## Components

### Buttons
Small, solid, unadorned.
- **Shape:** gently rounded (6px).
- **Primary:** film black with white text, 600 weight, 9px 16px, leading 15px icon. Used for Run now and Save schedule.
- **Ghost:** transparent with a paper-line border, ink text, 500 weight. Used for the Schedule toggle, which shows the next run time.
- **Hover / Active:** primary lightens to film line; ghost gains paper shade and a darker border; primary presses down 1px. Transitions 0.2s on the ease-out curve. Busy state spins the icon.
- **Rail button:** outline on film, 5px radius, meta size; hover border goes dim amber.

### Inputs / Fields
- **Style:** white field, paper-line border, 5px radius, 7px 10px, minimum 170px, label above in graphite meta.
- **Focus:** ink border plus a faint 3px ink halo.
- **Cron:** monospace.

### Navigation (the rail)
- **Style:** each run is a full-width row separated by a film-line hairline: edge-print code (amber, time in muted 500), date in film text, outcome in film muted (grease-on-film when failed, amber when live).
- **Hover:** the code brightens toward light amber.
- **Selected:** the row is tinted (#262624, 4px radius) and the code turns white.
- **Mobile:** horizontal scroller with snap, no dividers.

### The Frame (signature)
The large print of the current run. Delivered: the dashboard crop in a solid ink frame, captioned below in red edge print with a "Full size" link. Running: a film-raised bed with an amber "exposing" edge label. Failed: the evidence screenshot letterboxed on paper shade, in a solid red frame with a red caption. Inspecting a step swaps in that step's screenshot with a graphite caption and a "Back" link.

### Contact Strip (signature)
Six cells, one per step, same aspect ratio. Each thumbnail is square-cornered with a hairline; under it an amber-on-paper frame code, a 600 step label, and a graphite detail line, all 13px. Pending and skipped cells are unexposed black. The active cell glows with a pulsing amber safelight. A newly finished cell's image develops from black (brightness 0.04, blur 5px) to full over 1.8s. A failed cell gets a red border and a drawn red cross. Clickable thumbnails show a zoom-in cursor and a darker border on hover; the pressed one gets an ink ring.

### Calendar
Two months ahead (today through the same date two months later), one section per month. Each section opens with a pinned head on print paper: the month name in 15px 650 ink with the year in graphite 400, and the Sun to Sat edge-print row (graphite; Sat and Sun in weekend orange). The head stays at the top while its month scrolls and gives way to the next. A week that spans two months is split between them; invisible blank cells keep the columns. Day cells are square-cornered white prints with a paper-line hairline and a 112px floor: an edge-amber-on-paper date code, the day name in graphite, holiday tags, then the In and Out switches. Weekends lie on the weekend wash with a weekend-edge border. Days outside the window are dashed and empty. A holiday expected from last year's date (its year isn't published yet) has a dashed tag in its country's colour with the name in graphite. Today's code is a filled ink tag in an ink-bordered cell. The legend (PH, AU, weekend swatch) sits above the first month, so it is read before the grid. Auto-schedule's holiday switches sit beside the clock times as a field: a 13px graphite legend ("Auto-schedule also on") over two ghost switches, each a checkbox, the country's holiday tag and "holidays", with an ink border when ticked. While auto-schedule is off the field is disabled at half opacity. Ticking one opens the confirm sheet, which lists the affected days one per line ("Fri 11 Dec · Pampanga Day"). On narrow screens the weekday rows hide and days stack in one column under their pinned month name.

### Toast
A film-black panel at the bottom right, 6px radius, slides up 8px and fades in; turns grease red for errors.

## Do's and Don'ts

### Do:
- **Do** lay frames straight on the print paper with a 1px paper-line edge, square corners, and no shadow.
- **Do** keep every frame and thumbnail at one shared aspect ratio (1440 / 900) so the strip reads at one scale.
- **Do** write run and frame codes in Archivo Narrow 700 uppercase at 13px with 0.1em tracking; use edge-amber on film and edge-amber-on-paper on paper.
- **Do** keep all metadata at 13px and rank it by weight, case and colour.
- **Do** show an undeveloped frame as film black, and develop it to the image as its step completes.
- **Do** honour reduced motion: development, safelight, ring draw and toast all switch off.

### Don't:
- **Don't** use red for anything other than failure, live clocking and Philippine holiday tags.
- **Don't** put frames in cards: no rounded corners, padding wrappers, or drop shadows around a print.
- **Don't** express run or step status as filled pills or badges; use the mark, a text line, or the frame's own state.
- **Don't** use hand-drawn marks (loops, rings, crosses); outcome is the frame's own border.
- **Don't** introduce a second metadata size or a second accent hue. Weekend orange is the one sanctioned caution hue, and it stays inside the calendar.
