---
name: Parkrr Fahrwerk
description: Slate-and-petrol operating system for self-hosted vehicle storage, from the hall plan to the invoice, with standalone review workbenches in the same world.
colors:
  schiefer-canvas: "#0C1312"
  schiefer-surface: "#121B19"
  schiefer-raised: "#182321"
  schiefer-rule: "#24312E"
  schiefer-text: "#E8F0EE"
  schiefer-muted: "#8CA09B"
  papier-canvas: "#F2F6F5"
  papier-surface: "#FFFFFF"
  papier-raised: "#EBF1F0"
  papier-rule: "#DCE5E3"
  papier-text: "#14201E"
  papier-muted: "#5C6E68"
  petrol: "#2FB3A8"
  petrol-bright: "#4CC9BE"
  petrol-ink: "#5ED4C9"
  on-petrol: "#06211E"
  petrol-deep: "#0F7A73"
  petrol-deeper: "#0C615C"
  petrol-ink-on-papier: "#0B615B"
  kupfer: "#E07A3F"
  kupfer-text: "#F0A171"
  on-kupfer: "#241800"
  kupfer-deep: "#B4531F"
  kupfer-text-on-papier: "#9C4416"
  danger: "#E4606E"
  danger-bright: "#F2909B"
  on-danger: "#2A090D"
  danger-deep: "#B42331"
  danger-deeper: "#9C1F2B"
  success: "#4CC985"
  success-text: "#7BD8A4"
  success-deep: "#1B7F4D"
  success-text-on-papier: "#14663E"
  amber: "#D9A03F"
  amber-text: "#E5B85C"
  amber-deep: "#B87700"
  amber-text-on-papier: "#7A5200"
  beleg-paper: "#FFFFFF"
  beleg-ink: "#191919"
  beleg-ink-strong: "#141414"
  beleg-ink-muted: "#5A5A5A"
  beleg-rule: "#DCE0E4"
  beleg-rule-strong: "#B4B9BE"
  beleg-fill: "#EBEEF2"
  plan-ground: "#070D14"
  plan-ground-raised: "#0A141E"
  plan-ink: "#EEF4FB"
  plan-teal: "#2EE6CF"
  plan-faint: "#5F7488"
  plan-occupied: "#2F9E63"
  calendar-due: "#B4552F"
  chart-revenue: "#2FB3A8"
  chart-revenue-on-papier: "#008A7E"
  chart-previous: "#8E78CF"
  chart-previous-on-papier: "#7A62B8"
  chart-forecast: "#2A7D75"
  chart-forecast-on-papier: "#9DD4CE"
  status-fill-reserved: "#C8902F"
  status-fill-reserved-on-papier: "#B87700"
  status-fill-stored: "#35AE70"
  status-fill-stored-on-papier: "#1B7F4D"
  calendar-wish: "#8A6D1F"
  workbench-emphasis: "#1E2B28"
  workbench-rule: "#293A36"
  workbench-rule-strong: "#3A504A"
  workbench-muted: "#9AADA8"
  workbench-rule-on-papier: "#D4E0DD"
  workbench-rule-strong-on-papier: "#B7CBC6"
typography:
  display:
    fontFamily: "Bricolage Grotesque, Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "2.25rem"
    fontWeight: 800
    lineHeight: 1.05
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Bricolage Grotesque, Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "1.75rem"
    fontWeight: 800
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Bricolage Grotesque, Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 800
    letterSpacing: "-0.02em"
  title-small:
    fontFamily: "Bricolage Grotesque, Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 700
  body-large:
    fontFamily: "Hanken Grotesk, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: "Hanken Grotesk, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  caption:
    fontFamily: "Hanken Grotesk, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
  label:
    fontFamily: "JetBrains Mono, ui-monospace, SF Mono, Menlo, Consolas, monospace"
    fontSize: "0.6875rem"
    fontWeight: 700
    letterSpacing: "0.09em"
  micro:
    fontFamily: "JetBrains Mono, ui-monospace, SF Mono, Menlo, Consolas, monospace"
    fontSize: "0.625rem"
    fontWeight: 700
    letterSpacing: "0.12em"
  workbench-display:
    fontFamily: "Bricolage Grotesque, Hanken Grotesk, system-ui, sans-serif"
    fontSize: "clamp(2.4rem, 5.4vw, 4.6rem)"
    fontWeight: 800
    lineHeight: 0.98
    letterSpacing: "-0.035em"
  workbench-body:
    fontFamily: "Hanken Grotesk, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.55
rounded:
  hairline: "3px"
  chip: "6px"
  row-control: "8px"
  control: "9px"
  field: "10px"
  action: "12px"
  card: "14px"
  surface: "16px"
  pill: "999px"
components:
  button-primary:
    backgroundColor: "{colors.petrol}"
    textColor: "{colors.on-petrol}"
    rounded: "{rounded.action}"
    padding: "0.6rem 1rem"
    height: "44px"
  button-primary-hover:
    backgroundColor: "{colors.petrol-bright}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.schiefer-text}"
    rounded: "{rounded.action}"
    padding: "0.35rem 0.7rem"
    height: "36px"
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.on-danger}"
    rounded: "{rounded.action}"
    padding: "0.6rem 1rem"
    height: "44px"
  input:
    backgroundColor: "{colors.schiefer-canvas}"
    textColor: "{colors.schiefer-text}"
    rounded: "{rounded.action}"
    padding: "0.65rem 0.75rem"
  card:
    backgroundColor: "{colors.schiefer-surface}"
    textColor: "{colors.schiefer-text}"
    rounded: "{rounded.card}"
    padding: "1rem"
  badge:
    rounded: "{rounded.pill}"
    padding: "0.15rem 0.5rem"
    typography: "{typography.label}"
  segmented-control:
    backgroundColor: "{colors.schiefer-raised}"
    rounded: "{rounded.pill}"
    padding: "2px"
  toast:
    backgroundColor: "{colors.schiefer-raised}"
    textColor: "{colors.schiefer-text}"
    rounded: "{rounded.pill}"
    padding: "0.6rem 1.2rem"
  tab-active:
    textColor: "{colors.petrol-ink}"
---

# Design System: Parkrr Fahrwerk

## Overview

**Creative North Star: "Fahrwerk"**

Fahrwerk is the running gear of a storage yard: the part that carries the daily load and is only noticed when it fails. Parkrr's interface follows that idea. A slate ground with a petrol tint carries dense operational screens (persons, vehicles, extra costs, invoices, the tax year) without decoration competing for attention. Petrol marks what can be acted on, copper marks money, amber marks a state that needs a look, and the faint garage-plan linework behind every page ties the tool to its spatial core, the scale hall planner.

The app is mobile-first and operated with one hand on a phone in the yard as often as at a desk. Controls are direct (one-tap sliders, segmented switches, whole-card navigation), numbers line up, and every state is readable without color. Dark is the default and is designed on its own terms; light is a full counterpart, not an inversion.

The standalone review workbenches (security audit, product roadmap, before/after comparisons) share the same world: the same slate and petrol, the same three typefaces, the same plan linework. They differ in density and composition, not in material.

**Key Characteristics:**
- Slate ground, petrol action, copper money, amber state.
- Three voices: Bricolage Grotesque for numbers and headings, Hanken Grotesk for reading, JetBrains Mono for labels and data.
- One-tap controls and whole-card targets over forms and small buttons.
- Garage-plan linework as the recurring signature, always behind content.
- Every state carried by text, shape or position as well as color.

## Colors

A green-tinted slate in two themes, one petrol voice for action, one copper voice for money, and state hues that only ever describe state.

### Primary
- **Petrol** (#2FB3A8 on slate, #0F7A73 on paper): primary buttons, the active tab, focus rings, links, selection, and the brand mark. Hover lifts to **Bright Petrol** (#4CC9BE) on slate and deepens to **Deep Petrol** (#0C615C) on paper.
- **Petrol Ink** (#5ED4C9 on slate, #0B615B on paper): petrol used as text and line work, e.g. the active tab label and section-add actions.

### Secondary
- **Kupfer** (#E07A3F on slate, #B4531F on paper; text #F0A171 / #9C4416): money only. Open balances, the "Offen gesamt" hero edge, the highlighted month in charts, the left edge of balance cards.

### Neutral
- **Schiefer** (canvas #0C1312, surface #121B19, raised #182321, rule #24312E, text #E8F0EE, muted #8CA09B): the dark theme, default.
- **Papier** (canvas #F2F6F5, surface #FFFFFF, raised #EBF1F0, rule #DCE5E3, text #14201E, muted #5C6E68): the light theme.
- **Beleg ink** (paper #FFFFFF, ink #191919, strong #141414, muted #5A5A5A, rules #DCE0E4 / #B4B9BE, fill #EBEEF2): the invoice facsimile. Identical to the PDF the customer receives, in every theme and in print.

### State
- **Success** (#4CC985, text #7BD8A4; on paper #1B7F4D / #14663E): paid, stored, healthy backup.
- **Amber** (#D9A03F, text #E5B85C; on paper #B87700 / #7A5200): reserved, overdue-soon, needs a look. Never decoration.
- **Danger** (#E4606E, bright #F2909B; on paper #B42331 / #9C1F2B): irreversible actions, failures, invalid placements.

### Hallenplan
The plan in the hall view and the layout editor uses the app's own tokens and follows the theme; its rules are the `.pl-*` classes in `style.css`. Colors written into an exported plan are in `plan-export.js`. Only the hall miniatures keep the dark blueprint ground in both themes.

### Charts and status fills
Money charts use their own series tokens, defined per theme at the end of `style.css` (`--c-rev`, `--c-prev`, `--c-fc`, `--sb-*`) and measured with the dataviz palette check in both themes:
- **Revenue** (`--c-rev`, #2FB3A8 on slate, #008A7E on paper): completed months and invoiced parts of a balance.
- **Running month** uses Kupfer (`--accent`): it is money that is not yet a completed period.
- **Forecast** (`--c-fc`, #2A7D75 / #9DD4CE): a lighter step of the revenue hue stacked after the actual value, always labelled.
- **Prior year / scenario** (`--c-prev`, #8E78CF / #7A62B8): the prior year as a short mark, the reservation scenario at 50 %.
- **Status fills** for the segmented status bar: reserved #C8902F / #B87700 with ink #0C1312 / #14201E, stored #35AE70 / #1B7F4D with ink #06210F / #FFFFFF (both ≥ 4.5:1). Collected and cancelled are counts beside the bar, not segments.
Overdue parts are hatched (a 135° stripe in the card colour), never colour alone. Values and labels stay in text tokens.

### Calendar
Event fills: pickup in Deep Petrol, reservation in Amber, due invoice #B4552F, portal pickup wish #8A6D1F. Each event also carries its icon and, for screen readers, its kind as text.

### Workbench
The standalone dossiers add emphasis #1E2B28, rules #293A36 / #3A504A and muted #9AADA8 on slate, and rules #D4E0DD / #B7CBC6 on paper.

**The Copper-Is-Money Rule.** Kupfer appears only where money is meant: a balance, an amount owed, the current month of a money chart. Never for decoration, never for a warning.

**The Amber-Is-State Rule.** Amber describes a state (reserved, due soon, backup stale). It is not a second accent.

**The Paper-Stays-Paper Rule.** The invoice preview uses the Beleg ink in every theme, because the operator must read on screen exactly what the customer receives.

**The Restrained Petrol Rule.** Petrol directs attention; it does not wash large areas. Large surfaces stay slate or paper.

## Typography

**Display Font:** Bricolage Grotesque (with Segoe UI Variable Display, system-ui)
**Body Font:** Hanken Grotesk (with system-ui, -apple-system, Segoe UI)
**Label/Mono Font:** JetBrains Mono (with ui-monospace, SF Mono, Menlo, Consolas)

**Character:** A compact grotesque with a slightly wide, confident display cut for numbers and headings, a calm humanist grotesque for reading, and a monospace that turns labels, IDs and figures into data. All three are local WOFF2 files.

### Hierarchy
- **Display** (800, 2.25rem, 1.05): the person balance hero and the largest page figures.
- **Headline** (800, 1.75rem): page titles on desktop.
- **Title** (800, 1.375rem): section titles, dashboard hero numbers.
- **Title Small** (700, 1.125rem): card headings, dialog titles.
- **Body Large** (400, 1rem, 1.5): form fields, buttons, menu items, base reading size.
- **Body** (400, 0.875rem, 1.5): card metadata, lists, legends. Reading text stays within about 70 characters.
- **Caption** (600, 0.75rem): segmented-control labels, secondary chips.
- **Label** (JetBrains Mono 700, 0.6875rem, 0.09em, uppercase): eyebrows, KPI labels, badges, tab labels.
- **Micro** (JetBrains Mono 700, 0.625rem, 0.12em, uppercase): menu group headings.
- **Workbench Display / Body** (800 clamp(2.4rem, 5.4vw, 4.6rem), 0.98 · 400 15px, 1.55): thesis headlines and reading text in the standalone dossiers.

**The Ladder Rule.** Every size comes from the nine app steps above. Two exceptions are deliberate: the icon-button glyph and invoice title (1.2rem), and single display figures between 1.3 and 2.5rem that each carry their own level of the hierarchy.

**The Tabular Rule.** Money, counts and dates that line up use tabular numerals.

**The Day Rule.** A calendar day, such as a payment day or a due date, is the same day everywhere and is never converted to the browser's time zone. Show it with `fmtDate`.

## Layout

Mobile-first. Below 1024px a glass tab bar (64px) carries the five main destinations at the bottom and secondary places live in the menu sheet; from 1024px the same tab bar becomes a 224px left rail. The header is 56px. Page content is a single column up to 900px with 16px minimum side gutters; the planner takes the full width.

Breakpoints: 640px (two-column forms and KPI grids), 900px (the hall view switches between list and plan), 1024px (rail navigation). Tab labels shorten (Übers., Pers., Stellpl.) exactly when they no longer fit and give way to icons only below that, always keeping the full name as the accessible name. Status rows put name and value on top and the bar below when a row gets too narrow.

A tiled garage-plan pattern (parking bays, dashed lane centre lines, direction arrows) sits fixed behind all pages at 7–9% opacity, with a soft petrol glow at the top. Page heads and subtitles get a blurred scrim in the canvas color so linework never crosses text.

Workbenches use a container up to 1760px: thesis and provenance, a summary strip, then a three-column master-detail bench (control rail, dense register 300–430px, flexible dossier). The dossier becomes a full-screen layer on phones.

## Elevation & Depth

Surfaces are tonal layers (canvas, surface, raised) separated by 1px rules. App cards add a soft double shadow (`0 1px 2px rgba(0,0,0,.35), 0 10px 28px rgba(0,0,0,.35)` on slate; `0 1px 2px rgba(16,34,31,.05), 0 8px 24px rgba(16,34,31,.08)` on paper) so they sit just above the plan linework. Overlays (dialogs, menu sheet, toasts) use the stronger overlay shadow. The header and tab bar are translucent glass with a 14px blur.

**The Border-Before-Shadow Rule.** Establish structure with rules and surface contrast first. Workbenches stay flat; app cards get only the soft card shadow; only true overlays float.

## Shapes

Crisp but friendly. Cards 14px, larger surfaces 16px, buttons and fields 12px, quiet controls 8–10px, small chips 6px, rails and bar ends 3px, pills fully round. Most structure is a 1px line. Icons are inline SVG strokes (1.8px, round caps and joins) from one shared set; no emoji and no font-dependent glyphs.

## Components

### Buttons
- **Shape:** gently rounded (12px), 44px tall, 36px for small buttons.
- **Primary:** petrol fill with dark petrol ink, Bricolage 700. One per view.
- **Ghost:** transparent with a muted-text border, because the border is the only cue that it is a control (≥3:1).
- **Danger:** red fill for the confirming step of a destructive dialog; **Ghost Danger** (red outline) for irreversible side actions such as Storno.
- **Hover / Focus:** fill lightens; a 2px petrol focus outline with offset; 1px press feedback.

### Chips, badges and switches
- **Badges:** pill, mono label size, tinted background with state-colored text.
- **Two switch patterns only:** `.segments` (pill track, soft petrol active) for views and filters, `.seg-mini` (sliding thumb) for states such as stored/reserved/collected and open/paid. Each state group is named with its record ("Lagerstatus · Demo Wohnmobil 1").

### Cards / Containers
- **Corner Style:** 14px.
- **Background:** surface token with a 1px rule and the soft card shadow.
- **Whole-card navigation:** cards that open a record are one target (the title link spans the card) with a single chevron at the right; buttons inside stay their own targets.
- **Folds:** secondary blocks (key figures, history, cost statistics) are `details` cards whose summary line already names the key values; their open state is remembered.

### Inputs / Fields
- **Style:** canvas fill, 1px rule, 12px corners, 16px text.
- **Focus:** petrol border plus a 3px soft petrol halo.
- **Required:** a visual asterisk (hidden from screen readers, which hear aria-required) and one sentence under the form explaining it.
- **Refused by the server:** a form that saves while it is open (`save` of `formModal`) stays open with everything typed. An error that it ties to a field (`err.field`) stands at that field, which takes the focus; any other stands at the top of the form and is scrolled into view.
- **Enter:** in a one-line field of a `formModal` it sends the form. Where there is nothing to send (a `contentModal`, or a `formModal` without `fields` and `save`), Enter in a field does not close the dialog.

### Navigation
- **Tab bar / rail:** five destinations with stroke icons in a pill; active in Petrol Ink on a soft petrol pill. The menu sheet groups places (Betrieb, Verwaltung) and commands (Sitzung), marks the current page, and has its own close button.

### Toasts and undo
Pill toasts at the bottom (top on phones). Destructive actions ask first and then still offer "Rückgängig" while the toast is visible; the server call runs only when the toast expires.

When the session ends, by signing out or because it expired, the toasts with a button go with it: nobody signed in next in the same tab should run or undo what someone else did. A delete whose toast has not expired by then is not carried out, and a toast names it. It belongs to the session in which its question was asked, so it is not carried out either when the sign-in changed in another tab, even if the same account signed in again.

The same goes for every question, and for these dialogs, which carry out themselves what cannot be taken back: a form with a red warning, the reminders to everybody overdue, publishing a layout. A yes counts in the session they were opened in; otherwise nothing is carried out, and a toast says why. Two kinds are exempt: a yes that sends nothing (dropping a form's input, removing a saved view), and the questions of the layout editor whose no loses a draft or an unsaved change as well. What is not a question goes on when the same account signs in again: any other form with its input, the change of season, and a "Rückgängig" still on offer.

A question belongs to the page it was asked on, and so does a form that works with the plan it was opened over (hall view and layout editor, with the icon dialog). Leaving the page, or its hall being gone, declines the question and closes the form together with what was typed. Saving that is under way is finished; if it fails, a toast names the form and the reason. Every other form stands for itself and stays open.

A dialog that works through a selection (the reminders to everybody overdue, the change of season) does it once: its button then says "Fertig" and only closes. However it is closed, the page behind it is loaded again, so the same work is not offered a second time. While it works it stays open, like a form that is saving. If it is closed all the same, for example with the session, the work is finished, a toast says what came of it, and only then can it be opened again.

A dialog that must not go yet stays (`holdDialog`): a form with entries asks first; a form that is saving, a selection being worked through and backup codes not confirmed as saved do not close at all. That holds for Escape, however often, and for a tap beside the dialog. The back gesture on a phone cannot be stopped; the dialog then opens again at once with its content. Only the end of the session closes them all.

At the start the app has nothing to show until the server has said who is signed in. If that takes longer than four seconds, a notice says so and offers to load the page again; when the answer does come, the app goes on by itself. The customer portal does the same while it waits for its summary.

A card that saves a setting as a whole shows it only once it was loaded. If that fails, the card says so and offers to try again. It never shows empty values with a button that would store them over the real ones.

A page belongs to the account that signed in on it. Once another account signs in in another tab of the same browser, the page neither saves nor loads anything itself, and it drops an answer that is for that account. Nor does a refusal that was for the session before end the one the browser has now. What remains is what the browser fetches with the sign-in it has at that moment, links to files and pictures, the report of a browser error, and the progress of a restore, which needs no sign-in. The strip at the bottom that otherwise reports a lost connection then says who is signed in and offers "Neu laden", and an action that is refused says the same. An open form keeps its input, except one with a red warning, which closes like a question when it is sent; a view that would be built again says why it was not loaded. The same holds as long as the server has not said whose the browser's new session is; an action then says "Nicht ausgeführt", never that it may have been carried out. When another account signs in on the page itself, the page is loaded anew.

Ctrl+Z and the button take back what the visible toast names. A new "Rückgängig" therefore replaces an older one at once, so the newest change goes back first. In the hall view the newest is the one made last, also when an earlier one is answered after it. The older one returns when nothing newer is waiting and its time is not up; a plain toast from before it waits until then. Once back, or if it came up only after the newer one, it also gives way to an error that comes after it, such as that the newer step could not be taken back. After Ctrl+Z it returns at once and before the plain toasts still waiting, so pressing again takes back the step before; only what the first press had to say itself ("Abgebrochen") comes in between. One press is one step, however long it is held. In the hall view a "Rückgängig" also works once the hall was left: a toast says what came of it, and the page open by then is loaded again. The server still checks that undo and may refuse it. Three toasts are not replaced: an offer other than "Rückgängig" (such as "Im Plan platzieren"), one someone is touching, until they let go, and one whose delete runs when it expires. If a later step could not be taken back meanwhile and waits to be offered again, the "Rückgängig" of the one touched brings that up first, for the earlier step may need it to go first; a delete is called off at once all the same. Deletes run in the order they were asked for, since one may depend on the one before (the last vehicle of a tariff, then the tariff); of those waiting, only the first may replace a toast.

### Hall planner (signature)
A scale floor plan: vehicles as true-to-size blocks, walls as mitred polygons, numbered places. A vehicle is placed by picking a suggestion or tapping the plan, adjusted by dragging, and saved only with an explicit confirmation; an invalid position is red, names its reason and cannot be saved.

### Figures, bars and the register (Hallenblick)
- **Key figures band:** one lead figure (Display step) with its comparison chip, at most two supporting figures with their own encoding (pips for "4 von 10", a two-part bar for placed/unplaced), counts as one inline row of buttons, a status line (backup) last. No row of identical tiles.
- **Bars without tracks:** shares (top balances, occupancy, rent per month) are bars with a 4px rounded data end and no grey track behind them; stacked parts are separated by a 2px gap.
- **Revenue chart:** one column per month; periods with revenue are bracketed with their sum only when a gap of two or more months separates them; extra charges are a strip under the same month axis; the value card floats beside the column when there is no room above. Years are horizontal bars with the values beside them.
- **Balance composition:** one bar of open invoices (oldest first) and the not-yet-invoiced rest, a legend row per part, then the equation Miete + Zusatzkosten − Eingegangen = Saldo in a raised strip.
- **Facts and specs strips:** master data as a raised strip of label/value pairs; dimensions as four values with hairline dividers, muted when they are tariff defaults.
- **Register:** from 1200px a detail view keeps a compact, filterable list of its kind on the left (sticky, scrolling on its own, current row tinted with a leading rule); it follows the record in the DOM.
- **Hall miniatures:** the plan surface in small (`planMini`): always the dark plan ground, floor outline in plan teal, vehicles muted green, empty spots dashed, the meant vehicle in plan teal with a light edge. Drawn from `/occupancy` (all halls in one read) or `/halls/{id}/plan`; decorative (`aria-hidden`) where the surrounding control names the hall, labelled where it stands alone. No outline, no miniature. On the garages page each hall chip carries one; on a garage's page the plan spans the hall card under its name.
- **List status band:** above a list whose question is a state (invoices, extra charges), one card with a lead sentence, one segmented bar in lifecycle order (overdue in the danger tone, open in the reservation amber, paid in the stored green) with counts in the segments, and a legend that names every part, so nothing rests on color. It counts every loaded entry, not the filter below it.
- **Equation tiles:** when three figures are a calculation (tax year: income − expenses = surplus), keep the tiles and put the operators between them; the result tile is copper. They stack on narrow screens with the operator as its own short row.
- **Facts instead of equal tiles:** a handful of technical facts (backup) is a facts strip with a state dot, and the state is also said in words.

### Invoice document
A white paper facsimile with the Beleg ink, laid out like the delivered PDF.

### Workbench
Filter rail, compact register and dossier for large inspectable sets. Rows lead with identifiers and titles; selection is a tinted row with a leading rule; the dossier is URL-addressable. Before/after comparisons use a slider, side-by-side and flip views.

## Do's and Don'ts

### Do:
- **Do** keep copper for money and amber for state, and pair every color with text, an icon or a position.
- **Do** use the nine-step type ladder and tabular numerals for figures that line up.
- **Do** make the common action one tap: sliders, whole-card targets, tap-to-place in the hall plan.
- **Do** keep icons in the shared SVG set and draw new ones with the same 1.8px stroke.
- **Do** let the garage-plan linework sit behind content, with a scrim under page heads.
- **Do** design dark and light separately and measure every ink/ground pair (WCAG AA).

### Don't:
- **Don't** use copper or amber as decoration, and don't use petrol as a large fill.
- **Don't** introduce emoji or font-dependent Unicode glyphs as icons.
- **Don't** add font sizes outside the ladder, or radii outside the scale, without documenting why.
- **Don't** put the invoice preview into theme colors.
- **Don't** add external fonts, CDNs or hosted services; all assets are local.
- **Don't** introduce raster imagery into the workbenches without a documented need and provenance.
