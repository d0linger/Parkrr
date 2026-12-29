# Space management redesign: analysis and concept

Status: proposal for review, 2026-12-17. No application code was changed.
Scope: garages, halls, the hall planner ("Garagenplaner" / "Stellplätze") and every view that shows where a vehicle stands.

**How this was produced**

- Code: `buildGP` (`web/static/js/app.js:9834-12684`) was read in full, plus routes, miniatures, `geometry.js`, planner CSS, the Go handlers, migrations and tests. State: commit `300d930`.
- Running app: the dev instance on `http://localhost:8099` was driven with headless Chromium at 1440×900, 768×1024 and 390×844 (the last two with touch emulation and synthesized touch events). A test garage "UX-Audit Testgarage" with "Halle A" was created for this; it is still in the dev database (two demo vehicles placed).
- Research: vendor help centers and docs were read as text. Nothing comes from hands-on use of competitor products.

**About the images.** Screenshots live in `docs/space-management-redesign/screenshots/`, mockups in `docs/space-management-redesign/mockups/`. Both folders are git-ignored by the repository's own policy (`docs/local-artifacts.md`), so they exist only in this checkout. Every finding therefore also names a code location, and section 5 has text wireframes that survive a fresh clone.

**Not verified**

- Behaviour on a real iPhone or Android device. Touch was emulated in Chromium.
- Performance with large halls. The dev database has four vehicles; statements about redraw cost come from reading the code.
- How the module is used in production (hall sizes, number of vehicles, who uses it on which device).

---

## 1. Summary

**What is good and should stay**

- The to-scale model with real validation: rotated collision check, inside-floor, gate height, floor load, exit path, buffer zones.
- The geometry algorithms in `geometry.js` (packing, placement suggestions, exit path, room areas, DXF). They are pure functions with 44 unit tests.
- Tap-to-place with ranked suggestions, and the rule that an invalid position stays visible but is never saved.
- The wall graph with real openings, room areas and the Innen/Achse/Außen reference.
- Hall miniatures, QR labels with deep links, the `hallendienst` role, exports (PNG, PDF, SVG, DXF).

**The five findings that matter most**

1. **There is one screen for two jobs.** Daily operation ("Stellplätze") carries grid, snap, undo, display mode, icons, templates, export and six area tiles. A vehicle has eight resize handles, and dragging one overwrites the vehicle's master length and width (`app.js:12146`).
2. **The phone cannot navigate the plan.** A finger on the plan neither scrolls the page nor pans the plan; pinch does nothing (measured). Fullscreen collapses the plan to 82 px height and cards overlap. The detail panel for a tapped vehicle opens about 170 px below the visible screen.
3. **"What is free?" has no answer except square metres.** A "spot" is created when a vehicle is dropped and deleted when it leaves. There are no addressable places, no list of placements, and no search for a placed vehicle inside the plan.
4. **The view and the data are the same thing.** Fitting or growing the canvas shifts every stored coordinate (`shiftWorld`, `app.js:10938`). While drawing walls the plan moves under the cursor. Layout edits autosave after 800 ms with no draft and no conflict check; the last writer wins.
5. **Maintenance and power are drawings only.** A power zone and a maintenance zone have no status, no id and no backend meaning beyond one soft warning. "Report a defect" or "the power in this area is out" cannot be recorded today. By decision (Q2, Q3) this stays so: both remain layout markings.

**Recommendation**

- Split the module into a **Hallenansicht** (operate: find, see status, place, move, release) and a separate **Grundriss bearbeiten** editor (admin and editor only, desktop and large tablet, explicit draft and apply).
- Build the Hallenansicht new, as ES modules on an SVG renderer with a real camera (pan, pinch, zoom that never touches stored coordinates). Reuse `geometry.js` and the existing endpoints. Keep the current editor behind "Grundriss bearbeiten" at first and rebuild it tool by tool on the same core (option B in section 6).
- No canvas library and no framework. The object counts do not need them, and SVG keeps theming, accessibility, print and the no-build, strict-CSP setup.
- Phone: responsive PWA, not a native app. List-first, map second, bottom sheet with state-dependent actions, two-tap move. QR entry through the existing label deep links; an in-app scanner is an optional later step. No offline mode: connectivity in the halls is fine (Q6).
- Additive data changes only: a hall revision for conflict detection, ids and labels on zones, an atomic place/move endpoint. Existing layouts keep their coordinates.

Rough total: 61 to 77 developer days (12 to 16 weeks) for phases 0 to 4, plus 4 to 6 days for the optional in-app scanner. Each phase is usable on its own (section 8). Phase 0 (one week) already removes the worst phone defects in the current planner.

Decided on 2026-12-17: halls get numbered places, optional per hall, next to free placement (Q1), power stays a marked area without individual sockets (Q2), and maintenance stays a drawn zone without defect reports (Q3), and connectivity in the halls is fine everywhere, so no offline mode is built (Q6). Layout editing uses draft and apply; vehicle actions keep saving immediately (Q7). The remaining questions in section 9 refine the plan but do not reshape it.

---

## 2. Feature inventory

Everything below must either survive the redesign or be dropped by an explicit decision. References are `web/static/js/app.js` unless noted. The column "Target" says where it goes: **H** = Hallenansicht, **E** = editor, **H+E** = both, **drop?** = candidate to remove (decision in section 9, Q8).

### 2.1 Pages and entry points

| Item | Where | Target |
|---|---|---|
| Garages list `#/garages` with hall miniatures and "N Gefährte sind noch nicht platziert" banner | 9676-9714 | H |
| Garage page `#/garage/{id}`: hall cards with plan, rename, delete with undo, "Etiketten" | 9756-9797 | H |
| Hall planner `#/hall/{id}` with modes "Garagenplaner" and "Stellplätze" | 9805-9834 | split into H and E |
| "Im Plan zeigen" from a vehicle (focuses and pulses the spot) | 5310-5356, 12661 | H |
| "Im Plan platzieren" (opens last hall with the vehicle armed) | 5336, 12670 | H |
| Dashboard occupancy card, Hallendienst worklist "Heute in der Halle" | 2183, 2452 | H (unchanged) |
| Command palette finds halls | 13542 | H, extended to places and placed vehicles |
| Last opened hall remembered (`parkrr-last-hall`) | 9804 | H |

### 2.2 Object types

| Object | Storage | Created by | Edit / delete | Target |
|---|---|---|---|---|
| Garage | `garages` | "+ Garage" | rename, delete (cascades halls and spots, no preview) | H |
| Hall | `halls`, geometry JSON | "+ Halle", "+ Neue Halle", "Duplizieren" | rename, delete | H (CRUD on the garage page, including "Duplizieren", which today exists only in the planner rail), E (geometry) |
| Vehicle placement ("spot") | `spots` + `vehicles.spot_id` | drag, tap-to-place, suggestion, auto-arrange | move, rotate, resize, status, remove | H |
| Empty spot | `spots` without vehicle | only server-side (kept previous spot) | reused by "bisheriger Platz" suggestion | H, see Q1 |
| Wall segment and node (graph) | `geometry.walls` | wall tool, click-click chain | drag node, length and thickness popover, split by double-click, dissolve node | E |
| Wall types | per edge | Außenwand, Tragende Wand, Trennwand, Brandwand | thickness per wall or type default | E |
| Opening: Tor, Tür, Fenster | `edge.ops[]` | click wall, move, click | slide, resize by grips, width field, door flip (F) and hinge (Space) | E |
| Stütze (column) | `geometry.excl[]` | click | move, resize, material | E |
| Zone: Stellfläche, Strom (non-blocking) | `geometry.excl[]` | drag rectangle | move, 8 handles, rotate, type switch, size fields | E |
| Zone: Fahrstraße, Wartung, Notausgang (blocking) | `geometry.excl[]` | drag rectangle | same | E |
| Legacy `wall` blocks and legacy openings in `excl` | old data | not creatable | still rendered and editable (9394) | E, keep rendering |
| Floor polygon | `geometry.floor` | derived from walls | not editable directly | E (derived) |
| Underlay: image or DXF | `geometry.plan` | "Bauplan laden", "DXF laden" | calibrate, opacity, hide, fit to hall, remove | E |
| Room and room area | computed | automatic | click empty area shows "Raum · N m²" | E, H (read) |
| Measure line | transient | measure tool | Esc | E |
| Custom planner icon | `planner_icons` | icon dialog upload | rename, replace, delete | settings, linked from H |
| Wall template | `wall_templates` + localStorage mirror | "Vorlagen" | load, delete | E |
| Materials (Stahlbeton, Ziegel, Leichtbau, Kalksandstein, Holz) | `excl[].mat` | select | display only | E, drop? |

There are no free text labels, no layers and no user-editable zone names (the label is the catalogue name).

### 2.3 Tools, toggles and settings

| Control | Mode today | Persisted | Target |
|---|---|---|---|
| Undo / redo (80 steps, 4 MiB) | both | no | E; H gets per-action "Rückgängig" toasts |
| Grid snap: Frei, 0,1, ¼, ½, 1 m | both | no | E; H uses a fixed default, changeable under "Feinjustierung" |
| Auto-Snap (magnetic to neighbours and wall faces) | both | no | E; always on in H |
| 90° ortho lock | Garagenplaner | no | E |
| Buffer zones on/off and distance 0-5 m, per-vehicle opt-out | both | per-vehicle only | H setting per hall (persist it), not a toolbar button |
| "Auspark-Pfad garantiert" / "Zuparken erlaubt" | both | no | H setting per hall |
| Measure | Garagenplaner | no | E |
| Display mode Symbol / Foto / Rechteck | Stellplätze | localStorage | H view menu |
| Icons manager | Stellplätze | server | settings |
| Rotate 90° | Stellplätze | - | H action |
| Zoom −/+/%, "Passen" | both | no | H+E, corner cluster |
| Export PNG, PDF, SVG, DXF | both | - | all four stay in the H menu (readers have no editor access); also in the E menu |
| Vorlagen | both | server | E |
| Shortcut help "?" | both | - | E, plus a visible list |
| Save "● Speichern" / "✓ Gespeichert" | both | - | E becomes "Übernehmen"; H saves per action |
| Fullscreen | both | no | E is always full window; H not needed |
| Hall switcher | both | - | H+E |
| Torhöhe, Bodenlast | Garagenplaner rail | hall geometry | E inspector (hall properties) |
| Bezug Innen / Achse / Außen | Garagenplaner rail | hall geometry | E inspector (hall properties) |
| Wandstärke for new walls | Garagenplaner rail | no | E, wall tool option |
| Parkfläche "Automatisch an/aus", "Umriss aus Wänden übernehmen" | Garagenplaner rail | no | E, drop? (the floor follows the walls anyway) |
| Metrics: Frei, Belegt, Ausgenommen, Halle, Umfang, Parkfläche / Räume | both | - | H shows occupancy only; E status bar shows areas |
| Vehicle detail: links to Akte, Person, Übergabeprotokoll; status Belegt / Reserviert / Ein-Aus; Prüfung; Pufferzone; Ladebedarf; Symbol; Maße; Drehen; Entfernen | Stellplätze rail | mixed | H detail panel, rare items folded |
| "Platzierte anordnen", "+ Nicht platzierte" (auto-arrange) | Stellplätze rail | batch endpoint | H, desktop and tablet |
| "Platz vorschlagen" with reasons (Strom, an Wand/Nachbar, nah am Tor, Vorjahresplatz) | arm bar | - | H, core of the phone flow |

### 2.4 Interactions that exist only as hidden knowledge

| Feature | How to reach it | Ref |
|---|---|---|
| Pan | Space-drag or middle mouse button | 10499 |
| Zoom to cursor | Ctrl + wheel (the help dialog says "Mausrad") | 10486 |
| Free rotation | Alt while dragging the rotate knob | 12098 |
| Add to marquee selection | Shift/Ctrl + drag | 12067 |
| Group move, group delete | marquee, then drag one member or Entf | 12074, 12263 |
| Copy and paste zones | Ctrl+C / Ctrl+V only | 9946 |
| Insert a wall node | double-click a segment | 12405 |
| Dissolve a node | select node, trash | 10861 |
| T-junction with live distances | click an existing wall with the wall tool | 12212 |
| Door flip, hinge | F, Space, or two unlabeled popover buttons | 9982 |
| Clear width of a gate ("lichte N m") | only while the opening is selected | 11194 |
| Nudge the armed preview | arrow keys, Shift = 0,1 m | 10199 |
| Move the side rail | drag a card header, fullscreen only | 12048 |
| Resizing a vehicle changes its master dimensions | drag a handle | 12146 |
| Room area | click an empty spot inside a room | 9997 |

### 2.5 Validation and feedback

| Check | Blocking | Ref |
|---|---|---|
| Inside floor polygon (2 cm tolerance) | new placement refused; existing stays unsaved | 9839, 12475 |
| Collision (rotated SAT) against vehicles, blocking zones, walls; buffer for vehicle pairs | same | 9845-9850 |
| Height ≤ Torhöhe, weight ≤ Bodenlast | warning only | 9840-9841 |
| Door swing | warning; hard for auto-arrange | 9863 |
| Charging need outside a Strom zone | warning "⚡ ohne Strom" | 10624 |
| Stellfläche below 2,30 × 5,00 m | warning | 9413 |
| Opening: min 0,2 m, no overlap, max 98 % of wall | blocking | 10911 |
| Underlay size, geometry cap 256 KiB | blocking | 10681, `internal/handlers/validation.go:44` |
| Gate **width** against vehicle width | not checked | - |

All of this runs only in the browser. The server accepts any geometry and any assignment.

### 2.6 Backend, data and roles

| Item | Fact | Ref |
|---|---|---|
| Tables | `garages`, `halls(geometry JSONB)`, `spots(geometry JSONB)`, `vehicles.spot_id`, `spot_occupancy_history`, `occupancy_snapshots`, `planner_icons`, `wall_templates`, `vehicle_pauses.prev_spot_id` | migrations 038, 046, 047, 061, 087 |
| Geometry | opaque JSON, server checks only "valid and ≤ 256 KiB"; server reads `park`, `Wm`, `Hm`, `shape`, `floor`, power zones, spot `x,y,w,h,rot` | `stellplatz.go:25-34`, `stats.go:1339` |
| Billing link | none. The tariff is on the vehicle; nothing is priced per spot, hall or m² | `038_stellplatz.sql:1-5` |
| One vehicle, one spot | partial unique index; assigning to an occupied spot returns 409, no swap | `stellplatz.go:576-624` |
| History | written by a DB trigger with transaction time, no actor | `061` |
| Locking | none. `PUT /api/halls/{id}` replaces the whole blob; an omitted `geometry` resets it to `{}` | `stellplatz.go:267` |
| Lifecycle | status abgeholt/storniert clears the spot; a pause can hold or release it; an ended contract does nothing | `pause.go:245` |
| Occupancy | `/api/occupancy` is area-based; the CSV export is count-based; they disagree by design | `stats.go:1318`, `export.go:194` |
| Power | `vehicles.needs_power` plus drawn zones; one soft warning in `/api/vehicles/incomplete` | `incomplete.go:65-123` |
| Maintenance | drawn zones only; `service_tasks` are per vehicle and have no location | `service_tasks.go` |
| QR | `GET /api/vehicles/{id}/label` and `/api/halls/{id}/labels` print QR codes to `#/vehicles/<id>`; there is no deep link to a spot | `label.go:41,121` |
| Offline | service worker bypasses `/api/`; all JSON is `no-store` | `web/static/sw.js:51` |
| Camera | `Permissions-Policy` sets `camera=()`, so in-app scanning is blocked today | `internal/server/server.go:812` |
| Roles | admin and editor: everything. hallendienst: place, move, assign, dimensions; no floor plan, no amounts. reader and buchhaltung: read only. `PRODUCT.md` still lists three roles | `models.go:18-31` |

### 2.7 Tests

`tests/geometry/geometry.test.js` covers the algorithms. Playwright specs cover placement, suggestions, autosave failure handling, roles, miniatures and the phone layout. **No test covers** wall drawing, node editing, openings, zone editing, marquee, undo/redo, calibration, pointer move/resize/rotate, zoom/pan, fullscreen, export output or touch input. That is the part a redesign changes most, so tests have to be written before or with the rebuild.

---

## 3. UX audit

Severity: **Critical** = task cannot be done or data can be damaged. **High** = frequent task is slow, error-prone or needs outside knowledge. **Medium** = friction. **Low** = polish.
Screenshots are in `docs/space-management-redesign/screenshots/`.

### 3.1 Findings, by priority

| # | Sev. | Finding | Evidence |
|---|---|---|---|
| A1 | Critical | **Phone: no pan, no pinch, and the plan traps scrolling.** A vertical swipe on the plan changed neither page scroll nor plan position; a pinch left zoom at 100 %. The only zoom is −/+ behind "⋯ Mehr". | Measured at 390×844 with synthesized touches. `.gp-plan{touch-action:none}` (`style.css:2031`), pointer handlers track one pointer only (12057-12169) |
| A2 | Critical | **Phone and tablet: fullscreen breaks the layout.** The plan wrapper collapses to 338×82 px (phone) and 716×97 px (tablet); rail cards overlap the toolbar. | `p-10-fullscreen.png`, `p-11-fullscreen-fresh.png`, `t-11-fullscreen-fresh.png`; `style.css:2332-2335` |
| A3 | Critical | **Layout edits go live immediately and can be overwritten silently.** Autosave fires 800 ms after any change with no draft. A half-drawn hall is saved (my crooked test ring was). Two sessions overwrite each other. Renaming a hall from the garage page sends back the geometry it loaded earlier. | `d14-walls-closed.png`; 10147-10186, 11507-11572, 9790; no version check in `stellplatz.go:267` |
| A4 | High | **Operation and layout share one screen.** "Stellplätze" shows 20 toolbar controls and six area tiles before the plan. Of these, daily work needs search, zoom and rotate. | `d08-planner-spots-full.png`, `d24-vehicle-placed.png`; 11400-11464 |
| A5 | High | **The plan is below the fold.** At 1440×900 it starts at y≈425; in fullscreen it gets 540 of 900 px. On the phone it starts at y=905 on an 844 px screen, 242×160 px for a 20×12 m hall. | `d07-planner-initial.png`, `p-03-planner-spots-full.png` |
| A6 | High | **Resizing a vehicle on the plan rewrites its master data.** Eight handles on every selected vehicle; a drag changes Länge × Breite of the vehicle record. | `d24-vehicle-placed.png`; `persistDims` 12146 |
| A7 | High | **No addressable places.** Free capacity exists only as m². No list of what stands where, no search for a placed vehicle in the plan (the palette search covers unplaced vehicles only). | 11785; `stats.go:1300` ("free-form, no fixed slots") |
| A8 | High | **The plan moves while you draw.** After a wall click or a new zone the canvas re-frames and all coordinates shift. The next click lands somewhere else. The same mechanism makes a pure view action ("Passen") dirty and re-save every placement. | `d14-walls-closed.png` (result of clicking four intended corners), `d21-zone-rightclick.png` (zones drawn after the shift landed offset); `shiftWorld` 10938, `equalizePadding` 10977 |
| A9 | High | **Phone: tapping a vehicle shows nothing.** The detail panel renders at y≈1011 on an 844 px viewport, below the rail cards. | Measured; `p-08-veh-selected.png` |
| A10 | High | **Undo does not cover the risky actions.** Placing, "Entfernen" (no confirm, no undo), auto-arrange removals, dimension changes and underlay changes are outside the history. | 10110-10139, 12032 |
| A11 | High | **Touch targets on the plan are too small.** Handles are 12 px (28 px hit area), rotate knob 13 px, wall nodes r=5. A 7,2 m caravan is 79×25 px on the phone. | `style.css:2151, 2351`; measured |
| A12 | High | **Navigation needs hidden knowledge.** Pan is Space-drag or middle button, zoom is Ctrl+wheel, and the help text names the wrong gesture. There is no hand tool and no drag-to-pan on empty floor (that starts a marquee). | `d11-shortcuts-help.png`; 10486-10499, 12121 |
| A13 | Medium | **The guide contradicts the behaviour.** It says "Grundriss mit ‚Speichern'", but the layout autosaves and the button is almost always the disabled "✓ Gespeichert". | 9921, 11458 |
| A14 | Medium | **Tool help is out of sight.** The layout rail is taller than the screen (page height 1690 px at 1440×900). The hint for the active tool sits in the rail; placing a gate needs two clicks and a first click followed by Esc discards it silently. | `d10-planner-layout-full.png`, `d17-gate-placed.png`; 12222 |
| A15 | Medium | **Icon-only toggles explained only by tooltip.** Magnet, buffer, exit path. No tooltip on touch. | 11419-11431 |
| A16 | Medium | **Selection conventions missing.** No shift-click, no select-all, no align or distribute, no context menu (right-click only cancels). Zone multi-selection appears unreachable in Garagenplaner (from code, not verified in the browser). | 12407, 10511 |
| A17 | Medium | **No direct move between halls.** Remove in hall A, switch hall, place in hall B. | 11606 |
| A18 | Medium | **Zones can lie outside the walls without any warning.** | `d21-zone-rightclick.png` (Wartung overlaps the south wall) |
| A19 | Medium | **Placed vehicles have no keyboard path.** Blocks are not focusable; only placing from the palette works by keyboard. | no `tabindex` on `.gp-block` |
| A20 | Medium | **Deleting a hall or garage cascades without preview.** Persons and vehicles have `/delete-check`; halls do not. | `stellplatz.go:153, 329` |
| A21 | Medium | **Performance pattern does not scale.** `draw()` rebuilds both SVGs, all blocks, the rail and the toolbar; node, opening and zone drags redraw the floor on every pointer move; `collide` rebuilds the obstacle list per call. Not measured with a large hall. | 10507, 12326-12359, 9845 |
| A22 | Low | **Esc is overloaded.** It closes a dialog and also leaves fullscreen. | observed after closing the export dialog; 10203 |
| A23 | Low | **Occupancy is shown twice** (header bar and "Belegt" tile), and "Digitaler Zwilling" / "Garagenplaner" / "Stellplätze" do not say which is for what. | `d24-vehicle-placed.png` |
| A24 | Low | **Empty-plan hint is hard to read** on the dark plan in the light theme. | `d10-planner-layout-full.png`; 10559 |
| A25 | Low | **On the phone the toast covers the page header.** | `p-09-mehr-open.png` |
| A26 | Low | **Two small backend defects found in passing.** The assign audit's "previous occupant" is always null; `spot_label` and `spot_path` on the vehicle model are never filled. | `stellplatz.go:616-622` |

### 3.2 The questions from the brief

**Too many steps or outside knowledge.** Drawing a hall (A8, A14), panning and zooming (A12), moving a vehicle to another hall (A17), finding a placed vehicle from inside the plan (A7), everything in section 2.4.

**Rarely needed but always visible.** Grid step, Auto-Snap, buffer, exit-path toggle, display mode, Icons, Vorlagen, Export, six area tiles, hall CRUD buttons, Torhöhe and Bodenlast steppers, Bezug, Wandstärke, Parkfläche card, Bauplan card.

**Often needed but buried.** Zoom on the phone (behind "Mehr"), pan (no control at all), the detail panel on the phone (off screen), search for a placed vehicle (does not exist), "what is free" (does not exist), the hint for the active tool (scrolled away).

**Where layout and operation mix.** The mode switch keeps the same toolbar and the same canvas. Vehicles can be moved in "Stellplätze" with layout precision controls, and zones can be selected there but not edited. In "Garagenplaner", fitting the view rewrites vehicle positions. Hallendienst sees undo and grid controls that have no use for that role.

**Consistency and conventions.** Two input systems (DOM hit-testing for vehicles, geometric hit-testing for walls) give two sets of handle behaviour. Delete works for a single zone but not for a single selected vehicle. "P" toggles buffers only in Garagenplaner although buffers matter in Stellplätze.

---

## 4. Comparison with similar products

Evidence levels: **DOC** = vendor help article or documentation read as text. **MKT** = marketing page only. **SNIP** = only a search-result summary; the page could not be opened. No product was used hands-on and no screenshots or videos were inspected.

**No direct competitor was found.** Searches in English, German and Dutch turned up no caravan or motorhome storage tool with a to-scale, free-placement hall plan. Self-storage maps place fixed units; marina maps place boats in fixed slips. The to-scale planner is a real differentiator, and the patterns worth copying come from neighbouring domains.

### 4.1 Storage, marina, campground

| Product | Does well | Adopt | Mobile | Evidence |
|---|---|---|---|---|
| [Stora](https://intercom.help/stora/en/articles/6683223-how-to-use-a-site-map) | "View Mode" vs separate "Build mode". Click a unit for a modal whose actions depend on its status. Seven-colour legend. [Builder](https://intercom.help/stora/en/articles/6683194-how-to-create-a-site-map): left tool list, corner zoom cluster with re-centre, exact dimensions next to handles, lockable background items. | Mode split; state-dependent action panel; lock structural layers | Documented: pinch, pan, tap for the modal. Editing on phones is not described | DOC |
| [6Storage](https://help.6storage.com/sitemap) | "Edit" enters layout mode; unplaced units wait in a left group; eight-colour key; print | Unplaced tray; legend | not documented | DOC |
| [QuikStor](https://help.quikstor.com/en/articles/11701427-creating-a-facility-map-in-settings) | Editor lives in Settings with its own Edit vs Read permission; explicit "Save changes"; leaving discards | Separate permission; explicit apply | not documented | DOC |
| [Storeganise](https://help.storeganise.com/article/242-sitemap-editor) | Pencil icon enters the editor; units carry real width and length | Single explicit entry point | not documented | DOC (editor) |
| [Unit Trac](https://www.unittrac.com/features/map) | One colour overlay at a time (availability, lease standing, lockout) with counts in the legend | Switchable overlays with counts | claims finger editing | MKT |
| [DockMaster VisualMarina](https://portal.dockmaster.com/docs/dockmaster-desktop/marina-management/VisualMarina%C2%AE/) | Display modes Current / Expected Arrivals / Expected Departures / Available with a date range. "Partially Occupied" status. Find highlights the hit. Two-step move: "Select Boat", then "Place Boat" | Date-aware overlays; find and highlight; two-step move | desktop product | DOC |
| [RentalTide](https://docs.rentaltide.com/marina/marina-maps/) | Unplaced slips in a searchable list; drag or select-then-click | Select-then-click as equal to drag | not documented | DOC |
| [Dockwa](https://marinas.dockwa.com/resources/marina-maps) | "Dockwalk": log occupancy and meter readings while walking the docks | A walk-through mode for the hall | dockmaster app (blog page not reachable) | MKT, SNIP |
| [Slipify](https://www.marinadockage.com/?p=20221) | Moves to-scale boat silhouettes to check fit | Closest relative of our planner | unknown | trade press only |

### 4.2 Yard management and warehouse

| Product | Does well | Adopt | Mobile | Evidence |
|---|---|---|---|---|
| [Opendock YMS](https://lp.opendock.com/onboarding-yard-management-system-resource-guide) | "Waiting Assignment" queue dragged onto open spots. Grid View and List View toggle with search. Spots generated from parameters (count, start number, prefix). Moves as tasks that reserve source and target | Queue; list as equal view; generate places from parameters | separate driver login; details not described | DOC |
| [Infor YMS Visual Yard](https://docs.infor.com/yms/2023.x/en-us/ymsug/rnz1586444879883.html) | Equipment drawn to its own dimensions. "Filter equipment" shows one item and hides the rest. Drag creates a move task | "Show only this one"; drag as a confirmed move | mentioned, not read | DOC |
| [SKUSavvy](https://www.skusavvy.com/docs/guides/warehouse) | Nothing is movable until "Edit" is pressed; outside edit mode drag pans and click opens details. Arrow nudge, Ctrl+C/V/Z | Edit gate | pinch zoom; scan button for tasks | DOC |

### 4.3 Seating, desks, restaurants

| Product | Does well | Adopt | Mobile | Evidence |
|---|---|---|---|---|
| [Seats.io designer](https://docs.seats.io/docs/embedded-designer/mode/) | [Draft vs published](https://support.seats.io/en/articles/8446608-embedded-designer-and-drawing-versions-draft-published). "safe" mode blocks destructive edits on objects that are in use. [Validation](https://docs.seats.io/docs/api/validate-a-chart-version/) returns errors and warnings before publishing | Draft and apply; safe mode for occupied places; check list | not documented | DOC |
| [OfficeSpace](https://support.officespacesoftware.com/articles/en_US/Knowledge/Making-Moves-in-Manager-HC) | "Move Queue": drag a person into a holding area, switch floor, drop on the new seat | Holding area for moves between halls | not documented | DOC |
| [resOS](https://resos.com/support/floor-plan-setup-and-walkthrough/) | Separate menu entries for setup and service; x/y and rotation fields; time-range filter on the service plan | Two entries; numeric fields | not documented | DOC |
| Robin | "New Draft" then "Review & Publish" with conflict warnings | same as Seats.io | - | SNIP |
| Eventbrite | States that seat maps cannot be created or edited on a mobile device | Editing is desktop-only by decision | view only | SNIP |

### 4.4 Canvas editors

| Product | Convention | Evidence |
|---|---|---|
| [Figma](https://help.figma.com/hc/en-us/articles/1500007537281) | Design files cannot be edited in the mobile app; it is for viewing and commenting | DOC |
| [tldraw](https://tldraw.dev/blog/release-notes-20230302) | Toolbar at the bottom on mobile, quick actions above it, larger touch targets | DOC, SNIP |
| [Excalidraw](https://github.com/excalidraw/excalidraw) | Compact bottom toolbar on phones; the canvas consumes touch so strokes do not scroll the page; two-finger pan and zoom | SNIP |
| Common desktop conventions | Short tool rail with letter shortcuts, contextual property panel, Space-drag pan, Ctrl+wheel and pinch zoom, shift-click, marquee, smart guides with distances, zoom cluster in a corner | general knowledge, not re-verified |

### 4.5 What transfers

1. Two surfaces with one explicit entry into editing, own permission, explicit apply (Stora, QuikStor, SKUSavvy, resOS).
2. Outside editing nothing structural moves; drag pans, click opens details (SKUSavvy, Stora).
3. Click opens a panel whose actions depend on the state (Stora).
4. A small fixed status vocabulary with counts in the legend, and switchable overlays instead of one overloaded colour scheme (DockMaster, Unit Trac).
5. Find and highlight, "show only this one" (DockMaster, Infor).
6. List as an equal sibling of the map; the natural phone default (Opendock).
7. Queue of unplaced items (Opendock, OfficeSpace, all self-storage builders). Parkrr already has this.
8. Two-step move, select then place, next to drag (DockMaster, RentalTide).
9. Draft, check list, apply; block destructive edits on occupied objects (Seats.io).
10. Generate regular places from parameters instead of drawing each one (Opendock).
11. Phone is for viewing, finding and acting, not for drawing (Stora, Figma, Eventbrite).

Gaps in the research: QR or licence-plate scanning for check-in was not documented by any storage, marina or campground product I could read; licence-plate recognition appears only as gate hardware. Offline behaviour was mentioned in one marketing line. Collision checking of free-placed footprints was not documented anywhere.

---

## 5. Redesign concept

### 5.1 Information architecture

Two surfaces under the existing "Stellplätze" tab:

| Surface | Purpose | Who | Devices |
|---|---|---|---|
| **Hallenansicht** (default for `#/hall/{id}`) | find a vehicle or a free place, see status, place, move, release, short pause, handover | all roles read; admin, editor, hallendienst act | phone, tablet, desktop |
| **Grundriss bearbeiten** (`#/hall/{id}/grundriss`) | walls, openings, zones, places, power areas, underlay, hall properties | admin, editor | desktop and tablets from 1024 px |

Rules that make the split real:

- In the Hallenansicht, walls and zones are a locked background. Dragging empty floor pans.
- In the editor, vehicles are shown dimmed and locked. They are context, not objects.
- The editor works on a draft. "Übernehmen" runs a check list first: walls closed, zones inside, **no placed vehicle ends up outside the floor or inside a blocking zone**. "Verwerfen" drops the draft.
- Vehicle dimensions are edited in a dialog, never by dragging handles.

Role view:

| Role | Hallenansicht | Editor |
|---|---|---|
| admin, editor | all actions, auto-arrange, hall settings | yes |
| hallendienst | place, move, release, status, dimensions; no amounts | no entry shown |
| reader, buchhaltung | read, search, export | no entry shown |

### 5.2 Hallenansicht (operate)

Mockup: `docs/space-management-redesign/mockups/desktop-hallenansicht.png` (source `.html` next to it). Glyphs in the mockups are placeholders; the build uses the shared stroke icon set.

```
┌ Stellplätze ─ Halle A ▾ ── 18 von 24 belegt · 71 % ── [⌕ Suche] [Plan|Liste] [Belegung|Strom|Abholung] [✎ Grundriss] ┐
├──────────────┬───────────────────────────────────────────────┬──────────────────────────┤
│ NICHT        │                                               │ PLATZ A03 · seit 02.10.  │
│ PLATZIERT 3  │   A01   A02   A03*  A04   A05   A06           │ Knaus Sport              │
│ Käfer 1303   │  [███] [███] [███] [res]  frei  [███]         │ Clara Probe              │
│ MG B GT      │  ░░░░░░░░░ Fahrstraße ░░░░░░░░░░░░            │ Maße · Abholung · Strom  │
│ Hymer B 544  │  [███]  frei        frei   Wartung            │ ✓ Prüfungen              │
│──────────────│   A07   A08         A09                       │ [Umstellen] [Auslagern]  │
│ HEUTE        │                                               │ [Kurz weg]  [Übergabe]   │
│ Abholung 14h │ ■ belegt 18 ■ res. 2 □ frei 4 ■ gesperrt 1    │ Akte → Person → Etikett  │
│ Einlag. 16h  │                                  [− 82% + ⤢]  │ ▸ selten gebraucht       │
└──────────────┴───────────────────────────────────────────────┴──────────────────────────┘
```

- **Search** covers placed and unplaced vehicles, persons, licence plates and place labels. A hit pans to the object and pulses it; a "nur dieses" toggle dims the rest.
- **Plan / Liste** toggle. The list has one row per place and per vehicle, sortable by place, person, pickup date and status, and filterable by the same chips as the phone.
- **Overlays**, one at a time, each with counts in the legend: Belegung (default), Strom (power areas, vehicles with Ladebedarf, vehicles standing outside a power area), Abholung (pickup within N days, from `end_date`, which the suggestion scoring already uses).
- **Selection opens the detail panel.** Primary actions depend on the state:

| Selected | Primary actions |
|---|---|
| placed vehicle | Umstellen, Auslagern (remove from plan), Kurz weg, Übergabe |
| reserved vehicle | Einlagern (status), Umstellen, Reservierung lösen |
| free place | Gefährt zuweisen (opens the queue with fitting vehicles first), Reservieren |
| unplaced vehicle in the queue | Platz vorschlagen, Frei positionieren |
| power area | list of vehicles in it (read only) |
| maintenance area | name and size (read only) |

- **Moving** has two forms. "Umstellen" highlights fitting free places and accepts one click on a target (two-step move). Dragging also works after "Umstellen" or with a deliberate long-press, so a casual drag never shifts a caravan. "Frei positionieren" opens the fine controls (grid step, rotate, nudge) for cases without places.
- **Several vehicles at once** stay possible on desktop: Shift+drag draws the selection frame that a plain drag draws today, then the group moves together or is removed after a confirm.
- **Each action has its own "Rückgängig"** in the toast, matching the app-wide pattern in `DESIGN.md`. No global undo stack in this view.
- **Rare items are folded** under "Selten gebraucht": symbol, buffer opt-out, change dimensions, placement history.
- **Hall settings** (buffer distance, exit-path rule, display mode) move into a menu and are stored per hall instead of resetting on every visit.
- **Auto-arrange** stays, under the queue ("Alle vorschlagen lassen …"), with the existing confirm dialog.

### 5.3 Editor (Grundriss bearbeiten)

Mockup: `docs/space-management-redesign/mockups/desktop-editor.png`.

```
┌ ✕  Grundriss bearbeiten · Halle A   [Entwurf · 3 Änderungen]      ↶ ↷  [Einrasten: ½ m ▾] [⋯] [Verwerfen] [Übernehmen] ┐
├────┬──────────────────────────────────────────────────────────────────────┬──────────────────┤
│ ↖ V│                                                                      │ AUSWAHL          │
│ ✋ H│        ┌───────────────────────┬───────────────┐                     │ Wartungsfläche   │
│ ── │        │ (Gefährte gesperrt)   ╎ 4,80 m        │                     │ Art · Bezeichnung│
│ ▱ W│        │                       ○               │                     │ Breite · Tiefe   │
│ ⌷ T│        │░░░░░░ Fahrstraße ░░░░░░░░░░░░░░░░░░░░░│   [⟳ ⧉ 🗑]          │ X · Y · Drehung  │
│ ▭ Z│        │                       ┌─────6,40─────┐│                     │ Sperrt | Markiert│
│    │        │                       │  WARTUNG     ││                     │──────────────────│
│ ▪ U│        └────────  Tor  ────────┴──────────────┘│                     │ PRÜFLISTE        │
│ ── │                                                 [− 100% + ⤢]         │ ✓ Wände zu       │
│ ⟷ M│                                                                      │ ! Zone über Wand │
│ ▨ B│                                                                      │ ✓ kein Gefährt   │
├────┴──────────────────────────────────────────────────────────────────────┴──────────────────┤
│ Parkfläche 230,5 m² · Umfang 65,2 m · 2 Räume                         X 11,2 · Y 4,6 m · ? Kürzel │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Tool rail (left), eight tools with letter shortcuts**

| Tool | Key | Flyout options | Replaces today |
|---|---|---|---|
| Auswahl | V | - | "↖ Auswahl / Bearbeiten" |
| Hand | H, or hold Space | - | Space-drag only |
| Wand | W | Außenwand, Tragend, Trennwand, Brandwand; thickness | four buttons + select |
| Öffnung | T | Tor, Tür, Fenster | three buttons |
| Fläche | Z | Stellplatz, Strom, Fahrstraße, Wartung, Notausgang | five buttons |
| Stütze | U | - | button |
| Messen | M | - | toolbar toggle |
| Unterlage | B | Bild, DXF, Kalibrieren, Deckkraft | "Bauplan" card |

**Inspector (right), contextual**

- With a selection: only that object's fields, with exact numbers (length, thickness, width, x, y, rotation, label, type).
- Without a selection: hall properties (Torhöhe, Bodenlast, Bezug Innen/Achse/Außen), then the check list.
- A small context bar at the object carries rotate 90°, duplicate, delete, and for doors flip and hinge. This replaces right-click and key knowledge.

**Top bar**: close, title, draft state, undo/redo, one "Einrasten" popover (grid step, magnetic snap, 90° lock), "⋯" (Vorlagen, Export SVG/DXF, Parkfläche options), Verwerfen, Übernehmen.

**Status bar**: areas, cursor position, shortcut list.

**Interaction model**

- The camera never moves by itself. The drawing area is unbounded; the stored origin is fixed (D5 in section 6.3).
- Wheel scrolls/pans, Ctrl+wheel and pinch zoom at the cursor, Space or Hand tool pans, 1 = fit, 2 = zoom to selection.
- Click selects, Shift-click adds, drag on empty area is a marquee in the Auswahl tool. Ctrl+A, Ctrl+C/V/D, arrow keys nudge by the grid step (Shift = 0,1 m), Entf deletes.
- Smart guides: alignment lines to edges and centres of neighbours with the distance shown. Align and distribute for multi-selections.
- Wall tool keeps the good parts: click-click chain, node/wall/grid snap, auto-ortho, T-junction distances, live length. New: type a length while drawing and press Enter. "Rechteck-Halle" as a one-step start (width × depth) instead of four clicks.
- "Plätze erzeugen": N places of w × d along a wall or in a row, with prefix and start number, instead of drawing each rectangle.
- One undo history that covers every editor action, including underlay and hall properties. It ends with the draft.

**Progressive disclosure**: Bezug, materials, wall templates, DXF export, Parkfläche "Automatisch", door frame deduction and legacy objects appear only in the inspector or in "⋯".

### 5.4 Visual direction

Stay inside `DESIGN.md` ("Fahrwerk"); no new tokens are needed.

- The plan keeps the dark blueprint surface in both themes, with the existing `--gp*` and `--gpc-*` tokens.
- Status is carried by colour plus shape, as today: occupied solid green, reserved amber dashed, free dashed outline with "frei", blocked hatched, selected plan teal with a light edge. Amber stays a state colour, copper stays money (the open balance in the detail panel).
- Chrome around the plan uses app tokens: one petrol primary per view ("Umstellen" in the panel, "Übernehmen" in the editor), ghost buttons otherwise, `.segments` for view and overlay switches.
- Figures follow the Hallenblick rules: one lead figure ("18 von 24 belegt") instead of six equal tiles; the area figures move to the editor status bar.
- Touch targets 44 px in the Hallenansicht. Editor handles get 12 px visuals with 32 px hit areas, and 44 px on coarse pointers.
- Labels on blocks scale with zoom and switch to a place label only (A03) below a size threshold instead of disappearing.

---

## 6. Technical approach and migration

### 6.1 Foundation today

| Aspect | Today | Consequence |
|---|---|---|
| Rendering | hybrid: SVG for floor, walls, openings; absolutely positioned `div`s for vehicles and zones; second SVG for labels | two hit-testing systems, zone handles implemented twice |
| Structure | one closure of about 2,850 long lines with about 150 inner functions and a shared `P` state object | state, rendering, input and persistence cannot be tested or replaced separately |
| Redraw | full rebuild of plan, rail and toolbar on most changes | fine for small halls, wasteful on phones |
| Camera | none. Zoom scales the pixel size per metre; fitting shifts model coordinates | A8; view actions write data |
| Input | Pointer Events, single pointer | no pinch; easy to extend |
| Libraries | none; lazy-loaded `geometry.js` | keep |
| Storage | hall geometry as one JSON blob (≤ 256 KiB), spots as rows with JSON geometry | additive changes are cheap; no per-zone queries |
| Constraints | no build step, no CDN, strict CSP, all assets local (`PRODUCT.md`) | rules out React-based editors; vendored single-file libraries are possible |

What enables a redesign: opaque geometry (no schema migration for new keys), tested pure algorithms, existing role middleware, deep links, a batch endpoint, Playwright infrastructure.

### 6.2 Options

| | A: evolve in place | B: new core, staged replacement | C: rewrite on a canvas library |
|---|---|---|---|
| What | keep `buildGP`; restyle toolbar and rail, add pinch/pan, hide controls per mode | new ES modules: store, camera, SVG renderer, tools. Hallenansicht built new on them; current editor stays reachable and is replaced tool by tool | new editor and view on Konva (MIT, 57 kB gzip, no dependencies) or Fabric.js |
| Solves mode split | partly (same canvas, same code paths) | yes | yes |
| Solves phone | partly; every fix fights the single closure | yes; the read path is new and small | yes; touch is built in |
| Solves A8 (camera) | no, unless `shiftWorld` is removed, which touches most of the closure | yes | yes |
| Risk | low per change, high in sum: no tests on the edited paths | medium; old and new coexist for a while | high: big-bang, loses CSS theming, DOM accessibility and the SVG/print export path; all drawing features re-implemented at once |
| Effort | 4-6 weeks, then diminishing returns | 14-18 weeks in usable steps | 16-22 weeks before the first usable release |
| Libraries | none | none required; pan/zoom is about 150 lines of Pointer Events | Konva vendored |

**Recommendation: B, on SVG, without a library.**

- A storage hall has hundreds of objects, not tens of thousands. SVG handles that if the camera is a single transform on a group and redraws are per object.
- SVG keeps what the product already relies on: CSS tokens for both themes, focusable elements for keyboard and screen readers, the existing SVG and print export.
- The project memory records that splitting `app.js` into modules is high-risk. Option B does not split it: new files are added and loaded lazily like `geometry.js` (`route-modules.js`), and the old planner is removed only at the end.
- Konva remains the fallback if profiling on real halls shows SVG is too slow. The store and tools would stay; only the renderer would change.

**Module sketch**

| Module | Content |
|---|---|
| `plan-store.js` | hall, placements, zones as plain data; commands (place, move, rotate, addWall …) with inverse for undo; no DOM |
| `plan-camera.js` | pan, wheel, pinch, fit, zoom-to; world↔screen conversion; never writes model data |
| `plan-render.js` | SVG layers: underlay, floor, zones, walls, openings, places, vehicles, overlays, selection; keyed updates |
| `plan-view.js` | Hallenansicht: search, list, overlays, detail panel or sheet, move flow |
| `plan-editor.js` + `tools/*.js` | editor shell, tool rail, inspector, one file per tool |
| `geometry.js` | existing; SAT, point-in-polygon and enclosure code move here from the closure, with tests |

### 6.3 Data model and API changes

All additive. Coordinates of existing halls do not change.

| # | Change | Why | Needed for |
|---|---|---|---|
| D1 | `halls.rev` integer; `PUT /api/halls/{id}` requires the last seen `rev` and answers 409 on mismatch; the response returns the new `rev` | ends silent overwrites (A3) | editor draft/apply, phone actions |
| D2 | `PATCH /api/halls/{id}` for name and sort order without geometry | rename can no longer reset or overwrite geometry (9790, `stellplatz.go:267`) | phase 0 |
| D3 | Stable `id` and editable `label` on every `geometry.excl[]` entry, plus `v: 2` on the geometry | zones become addressable (places, power, maintenance) | Hallenansicht |
| D4 | `POST /api/halls/{id}/placements` `{vehicle_id, geometry}` and `POST /api/placements/{id}/move` `{hall_id, geometry}`, each one transaction | replaces create-spot-then-link with rollback (12482); enables moves between halls | phone actions |
| D5 | Fixed world origin: stop shifting coordinates on fit and grow; negative coordinates allowed | A8; view actions no longer write data | new core |
| D6 | Per-hall settings in geometry: `bufferM`, `allowBlocking`, `render` | settings stop resetting | Hallenansicht |
| D7 | Server-side sanity check on placement (vehicle active, not archived, spot in hall) | the API accepts archived vehicles today | phone actions |
| D8 (decided) | Places: a `stell` zone with a label is a place; occupancy derives from the vehicle whose centre lies in it. No new table | "what is free", QR per place, lists | bays phase |
| D9 | dropped (Q2 decided: power stays an area). Power areas keep the existing `power` zone kind and get an id and label through D3. No socket points, no status table | - | - |
| D10 | dropped (Q3 decided: maintenance stays a drawn zone). No `hall_issues` table, no defect reports | - | - |
| D11 | Deep link `#/hall/{id}?platz=A03` and `?fz={vehicleId}`; labels for places | QR on a place, "show on plan" for search | QR phase |
| D12 | `Permissions-Policy: camera=(self)` | in-app scanning | QR phase |
| D13 | Draft storage: `halls.draft_geometry JSONB NULL`, `draft_by`, `draft_at`. The draft autosaves there while editing; "Übernehmen" copies it to `geometry` under the revision check (D1) and clears it; "Verwerfen" clears it. One draft per hall; a second editor sees who holds it | decided (Q7). The draft survives a reload and a change of device, and nothing is lost if the tab closes | editor rebuild |

Design notes:

- D8 keeps free placement. A vehicle may stand anywhere valid; a place is a named marking that makes capacity countable. Halls without places behave as today.
- With D9 and D10 dropped, the only state a phone action writes is a placement (D4). It never writes hall geometry, which removes the main conflict source.
- The area-based occupancy and the count-based CSV can then both be explained: area utilisation for the dashboard, "N von M Plätzen" where places exist.

### 6.4 Migration of existing layouts

1. **Read**: the new core loads today's geometry unchanged. Missing `v` means version 1. Entries without `id` get one in memory.
2. **First write by the new code**: ids, labels and `v: 2` are stored. Coordinates are written as they are.
3. **Compatibility window**: `currentGeometry()` in the old planner serialises a fixed list of keys per zone (`app.js:11507`). It would drop `id` and other new keys. The first release that introduces D3 must therefore also teach the old serialiser to pass unknown keys through. This is a small change and has to be in the same release.
4. **Legacy objects** (`wall` blocks, openings stored in `excl`, halls without a wall graph that only have a `floor` polygon) keep rendering. The editor offers "In Wände umwandeln" for the floor polygon; nothing is converted automatically.
5. **Spots**: existing rows stay. Empty spot rows left behind by departed vehicles remain usable as "bisheriger Platz" suggestions.
6. **Rollback**: because all changes are additive and the old planner ignores unknown keys after step 3, switching back to the old planner is possible at any phase.

### 6.5 Tests

- Before replacing an editor tool, add a Playwright spec for its current behaviour (wall chain, opening, zone, undo). These are the gaps listed in 2.7.
- The store and camera are pure and get unit tests next to `tests/geometry/`.
- Touch gets its own specs with synthesized touch events (the method used for this audit works in the existing Playwright setup).
- Known baseline: specs that press Enter on `.gp-vpick` flake at 5 to 20 %; compare with `--repeat-each` before blaming a change.

### 6.6 Rollout to production

Production already holds halls with placed vehicles and deploys itself: an approved release is pulled by Watchtower at night. That shapes how each phase has to ship.

**What happens to an existing hall with vehicles in it**

| Topic | Effect | What to do |
|---|---|---|
| Positions, walls, zones | unchanged. No coordinate is converted | nothing |
| Places (Q1) | an existing hall has none, so it behaves exactly as today: free placement, occupancy in m². Existing Stellflächen all carry the same catalogue name "Stellfläche" and do **not** become places by themselves | per hall, opt in with "Plätze nummerieren" (labels existing Stellflächen) or "Plätze erzeugen" |
| Vehicle to place | derived from the vehicle's centre. A vehicle that stands across two places, or outside any place, needs a rule | centre decides; outside any place the vehicle shows "ohne Platz" and still counts as placed |
| Spot labels (`<Gefährt> #id`) | stay. They are not place labels | CSV export and history keep working; "N von M Plätzen" is added only for halls with places |
| Old planner next to the new view | both read and write the same rows. The old planner still shifts all coordinates on "Passen" and re-saves every placement until phase 4 removes it | accepted during the transition; the new view never does this |
| New keys (zone ids, labels, hall settings) | the old planner's serialiser writes a fixed key list and would delete them on its next save (`app.js:11507`) | patch the serialiser in the same release that first writes a new key (6.4, step 3) |
| Hall revision (D1) | a browser tab that still runs the old script sends no revision | accept a missing revision for one release, then require it. Otherwise open tabs fail after the nightly update |
| Vehicles made invalid by a layout change | today they turn red and stay unsaved. With draft and apply, the check list names them before "Übernehmen" | nothing to migrate |
| Footprints of vehicles without dimensions | keep their category default size | nothing |
| Spot status "Ein/Aus" | existing values keep rendering even if the button is demoted (Q8) | nothing |

**Deployment**

- **Opt-in, default off.** Ship the Hallenansicht behind a setting, as earlier programmes in this repo did, and switch it on in production after checking it against the real halls. `#/hall/{id}` keeps opening the old planner until then.
- **Backup before the first release with a migration.** Two schema changes remain after your decisions, both additive columns on `halls`: `rev` (phase 2) and the draft columns (phase 4, D13). They are additive, and a restore of an older backup must still migrate cleanly.
- **Database roles.** Production runs with a separate owner and request login. A new column needs no extra grant; any future new table does.
- **Migration numbers.** Other sessions add migrations in this checkout (097 is the latest). Take the number at merge time.
- **Service worker.** New script files must be added to the precache list in `web/static/sw.js` and to `route-modules.js`, or the installed app on phones loads a mix of old and new files.
- **Routes and audit.** New endpoints (place, move, hall `PATCH`) have to be added to the role matrix test (`internal/server/roles_integration_test.go`) and the audit coverage test, and need audit entries like the existing ones.
- **Tests.** About 17 Playwright spec files use the old planner's selectors. They keep passing while the old planner exists and must be ported when a mode is retired, not deleted.
- **Texts.** `docs/betreiber-handbuch.md`, the in-app help and the "Bedienung & Speichern" guide describe the old screen. `PRODUCT.md` still lists three roles instead of five.
- **Printed labels.** Existing QR labels point to `#/vehicles/<id>` and stay valid. Nothing has to be reprinted.

**Controls and functions that change or go away**

Nothing was removed by your four decisions: sockets and defect reports never existed, and the Strom and Wartung zones stay. The changes below come from the concept itself.

| Today | After | Lost? |
|---|---|---|
| Resize a placed vehicle by its eight handles | "Maße" dialog only | the gesture, on purpose (A6) |
| Global undo/redo in "Stellplätze", up to 80 steps | "Rückgängig" per action in the toast | multi-step undo of placements. Kept in the editor |
| Plain drag on empty floor selects several vehicles | plain drag pans; Shift+drag selects | no, but the gesture changes |
| Grid step, Auto-Snap, free rotation with Alt in "Stellplätze" | inside "Frei positionieren" | no, one step deeper |
| Buffer and exit-path toggles in the toolbar | hall settings, stored per hall | no; they stop resetting on each visit |
| Tiles Frei, Ausgenommen, Umfang, Parkfläche in "Stellplätze" | editor status bar | not visible to hallendienst and readers any more |
| Fullscreen button, draggable rail in fullscreen | gone; the view uses the full width, the editor the full window | yes (Q8) |
| Hall "Neu", "Umbenennen", "Duplizieren", "Löschen" in the planner rail | garage page and editor menu | no |
| Layout autosave | draft, check list, "Übernehmen" (decided, Q7). The draft itself still autosaves, so no work is lost | the habit changes: closing without "Übernehmen" keeps a draft, it does not publish. Vehicle actions are not affected |
| Wall materials, Parkfläche "Automatisch", "Umriss aus Wänden übernehmen" | in "⋯" or the inspector (Q8) | no |
| Layout editing on a phone | not offered below 1024 px | yes, on purpose. It does not work today either (A1, A2) |
| "P" for buffers, "F" for fit | new shortcut set with letters per tool | key bindings change |

**New**

- Search for placed vehicles, persons and places, with highlight on the plan.
- List view of a hall next to the plan.
- Overlays: Belegung, Strom, Abholung within N days.
- Numbered places per hall, "N von M Plätzen frei", QR label per place.
- Two-step move, and a move to another hall in one action.
- Pinch, pan and a bottom sheet on phones and tablets.
- Action panel that depends on the state of the selection.
- Hall settings that persist.
- Conflict detection instead of silent overwrite; placement as one transaction.
- Editor: draft and apply with a check list, tool rail with letter keys, exact number fields, smart guides, align and distribute, typed wall lengths, "Rechteck-Halle", "Plätze erzeugen", one undo history for everything.
- Keyboard access to placed vehicles.

---

## 7. Mobile concept

### 7.1 What people need while standing in the hall

Assumed tasks, to be confirmed (Q5): a person walks the hall with one hand free, wants to know where a vehicle stands or what a given vehicle is, parks or re-parks one, hands one over, and notes that something is broken. Nobody draws walls there.

| On the phone | Why |
|---|---|
| Find a vehicle, person, plate or place; see where it is | the most frequent question; today it needs the vehicle list and a detour |
| See free places, with size and power | deciding where the arriving caravan goes |
| Place an unplaced vehicle via suggestions | exists today and is good; make it the main path |
| Move in two taps; release a place | daily |
| Status: reserviert → eingelagert → abgeholt; "Kurz weg"; Übergabeprotokoll | already phone-friendly elsewhere in the app; link them from the sheet |
| Call the customer | one tap, if a phone number is recorded for the person |

| Stays desktop or large tablet | Why |
|---|---|
| Walls, openings, zones, places, underlay, calibration, templates, icons | precision work with hover, keyboard and a large surface; every researched product keeps this off the phone |
| Auto-arrange of a whole hall | needs overview and a deliberate confirm |
| DXF/SVG export, hall CRUD, hall settings | administrative |
| Changing vehicle dimensions | possible via the existing dialog, but not on the map |

### 7.2 Screens

Mockup: `docs/space-management-redesign/mockups/mobile.png` (three states).

```
1 Finden               2 Plan + Blatt          3 Umstellen
┌───────────────┐      ┌───────────────┐       ┌───────────────┐
│Stellplätze [▦]│      │‹ Halle A ▾ ☰  │       │ Zielplatz     │
│⌕ Name, Platz… │      │ [██][██*][res]│       │ antippen  [x] │
│(A)(B)(frei 4) │      │ ░░░░░░░░░░░░  │       │ ░░░░░░░░░░░░  │
│A03 Knaus  14h │      │  frei         │       │ [A08] [A09⚡] │
│A01 Hobby  bel.│      │───────────────│       │───────────────│
│A04 reserviert │      │Platz A03      │       │Knaus umstellen│
│A05 frei ⚡    │      │Knaus Sport    │       │[A08] [A09 ⚡] │
│ — MG B GT     │      │[Umst.][Ausl.] │       │Frei position… │
│[tab bar]      │      │[Kurz][Überg.] │       │               │
└───────────────┘      └───────────────┘       └───────────────┘
```

- **Start is a list, not a map.** Search field, hall and filter chips (frei, Strom, heute), rows with place label, vehicle, person, state. Unplaced vehicles appear in the same list with "nicht platziert". On a 390 px screen a 36 m hall gives about 7 px per metre, so a list is the only way to make every vehicle tappable.
- **Map on demand**, full screen, with the app header collapsed. One finger pans, two fingers zoom, tap selects, long-press on a vehicle starts a drag. Buttons for "fit" and "where is my selection". Labels switch from names to place labels when small.
- **Bottom sheet** for the selection, with the same state-dependent actions as the desktop panel, four large primary buttons, and a row of quiet links. Pulling it up shows details and the check results.
- **Two-tap move**: "Umstellen" dims everything except fitting free places (using the existing suggestion scoring), which are also listed as buttons in the sheet. "andere Halle" switches the hall while the vehicle stays "in hand". Without places, the sheet offers the three ranked suggestions that exist today, plus "Frei positionieren" with nudge buttons and rotate.
- **Tablet (768-1023 px)**: Hallenansicht with the list as a left column and the map beside it; drag works. No editor.

### 7.3 QR codes and licence plates

- **Works today without any change**: the printed vehicle labels carry a QR code to `#/vehicles/<id>`. Scanning with the phone's own camera opens the vehicle in the PWA or browser. Phase 2 adds "Im Plan zeigen" and the action sheet at that entry, so a scan leads to the actions in one step.
- **QR per place** (after D8, D11): a label on the wall or floor opens the place sheet: who stands here, or "frei: Gefährt zuweisen".
- **In-app scanner** (optional, later): a "Scannen" button in the list. It needs `camera=(self)` in the Permissions-Policy. `BarcodeDetector` works on Chrome for Android; on iOS Safari it is disabled by default and reported broken on iOS 18, so iOS needs a vendored decoder. Candidates: `qr-scanner` (MIT, 5,6 kB main file, last release 2022) or the `barcode-detector` polyfill (MIT, active, uses WebAssembly, which needs `'wasm-unsafe-eval'` in the CSP; not tested here). The gain over the system camera is small: staying inside the app and scanning several items in a row.
- **Licence-plate scanning: not recommended.** It is OCR, there is no maintained browser library for it, and plates of stored caravans are often removed or covered. A plate search with type-ahead in the search field covers the need. Whether plates are recorded for all vehicles should be checked (`/api/vehicles/incomplete` already lists `no_plate`).

### 7.4 Connectivity

Decided (Q6): the phones are online everywhere in the halls, so no offline mode is built. No cached copy of the hall, no write queue.

What stays, because a connection can still drop for a moment:

- A failed read shows a clear "Keine Verbindung" state with "Erneut versuchen" instead of an empty plan.
- A failed action is not applied on screen, says so in the toast, and can be repeated. The existing rule holds: nothing looks saved that is not saved.
- The app shell keeps loading from the service worker as today.

If this changes later (a new hall with poor reception), the read cache and write queue can be added on top of the phone actions without touching the rest. On iPhones a queue could only be sent while the app is open, because Background Sync does not exist in iOS Safari.

### 7.5 Responsive web, PWA or native

**Recommendation: keep the responsive PWA.**

- It exists: manifest, standalone display, shortcut "Stellplätze", local assets, one codebase in Go and vanilla JS.
- Everything in this concept works in a PWA on both platforms: Pointer Events, pinch, photo upload from the camera through a file input, deep links from QR codes.
- A native app would add store accounts, a second codebase and a release process to a self-hosted product for small operators, in exchange for a native scanner. That is not worth it.
- Limits to accept: camera permission prompts per origin if the in-app scanner is built.

---

## 8. Roadmap

Estimates are developer days for one person who knows the codebase, including tests and review. They are rough.

| Phase | Content | Value on its own | Effort |
|---|---|---|---|
| **0 Repairs in the current planner** | Pinch and one-finger pan on the plan (A1). Fix fullscreen below 900 px (A2). Bring the selection into view on phones (A9). Zoom buttons out of "Mehr". Correct the guide and help texts (A12, A13). `PATCH` for hall rename (D2). Remove vehicle resize handles in "Stellplätze" or route them through the dimensions dialog (A6). Confirm or undo for "Entfernen" (A10) | The existing planner becomes usable on tablets and tolerable on phones; the data-loss paths close | 5-7 |
| **1 New core and read-only Hallenansicht** | `plan-store`, `plan-camera`, `plan-render`; Hallenansicht with search and highlight, list, overlays, detail panel and bottom sheet with links only; deep links `?fz=`; clear no-connection state (7.4). Old planner stays for all editing | "Where is vehicle X" and "what is in hall A" work on every device | 14-17 |
| **2 Actions in the Hallenansicht** | D1, D4, D6, D7. Place via suggestions, two-tap move, move between halls, release, status, Kurz weg, Übergabe from the sheet; per-action undo; Hallendienst flow | Daily operation moves completely to the new view; the old "Stellplätze" mode can be retired | 12-15 |
| **3 Places** (decided, Q1) | D3, D8, D11. Places as labelled zones, "Plätze erzeugen" in the old editor as an interim tool, free/occupied in list, legend and dashboard, QR labels per place | "What is free" gets an answer; scan a place | 8-10 |
| **4 Editor rebuild** | Editor shell with draft and apply, tool rail, inspector, context bar, camera, smart guides, align, complete undo, check list; tools ported one by one with specs written first; old planner removed at the end | Modern, uncluttered editor; `buildGP` and its CSS are deleted | 22-28 |
| **5** | dropped (Q2 and Q3 decided: power and maintenance stay layout markings) | - | 0 |
| **6 In-app scanner** (optional) | D12, "Scannen" button with a fallback decoder for iOS | Scan several labels in a row without leaving the app | 4-6 |

Order and dependencies: 0 → 1 → 2 are fixed. 3 and 4 can be swapped after 2; 4 is the largest and has no user-visible dependency on 3. Phase 6 needs 2.

Draft and apply (Q7) arrives with phase 4. Until then the old editor keeps its autosave; from phase 2 on it is at least protected by the revision check (D1), so two sessions can no longer overwrite each other silently. Decided 2026-12-17: wait for phase 4; the draft model is not retrofitted into the old editor.

Total: 61 to 77 days for phases 0-4, 65 to 83 with phase 6. (An earlier version of this report said 70 to 90 days for phases 0-4; that did not match the sum of the table, which was 62 to 78.)

---

## 9. Open questions

| # | Question | Why it matters | My default if unanswered |
|---|---|---|---|
| Q1 | Should halls get **numbered places** (A01 …) next to free placement? | Decides whether "free" can be counted and listed, and whether QR labels on places make sense. Changes phases 2, 3 and the phone list | **Decided 2026-12-17: yes, optional per hall**, as labelled Stellflächen (D8). Halls without places behave as today |
| Q2 | **Power connections**: individual sockets with a state, or is "this area has power" enough? | Decided: D9 is dropped | **Decided 2026-12-17: a power area is enough.** No sockets, no socket state, no metering. The existing Strom zone and the "⚡ ohne Strom" warning stay |
| Q3 | **Maintenance**: permanent part of the layout, temporary block, or defect report? | Decided: D10 is dropped | **Decided 2026-12-17: the drawn zone is enough.** No defect reports, no status. Maintenance areas stay a blocking layout zone |
| Q4 | **Real sizes**: how many halls, how large is the biggest, how many vehicles per hall at peak? | Confirms the SVG decision and the list-first phone design | Up to about 300 vehicles per hall |
| Q5 | **Who uses a phone in the hall**, and for which of the tasks in 7.1? Is there a Hallendienst user today? | Orders phase 2 and decides what the sheet shows first | Operator and one helper; find, place, move, hand over |
| Q6 | **Connectivity** inside the halls: none, patchy, or fine? | Decided whether offline work is needed | **Decided 2026-12-17: fine everywhere.** No offline cache, no write queue. Phase 6 is only the optional scanner |
| Q7 | Should **layout changes require an explicit "Übernehmen"**, or keep autosave for the editor? | The draft model is the core of the editor concept (A3) | **Decided 2026-12-17: draft and apply**, for layout only. Everything done with vehicles keeps saving immediately |
| Q8 | May these be **dropped or demoted**: wall materials (display only), Parkfläche "Automatisch aus", "Umriss aus Wänden übernehmen", spot status "Ein/Aus", free vehicle resize by handles, the fullscreen button? | Each one kept costs space in the new editor | Demote to "⋯"; remove resize handles and fullscreen |
| Q9 | Is **auto-arrange** used in practice, and on which device? | It is the heaviest feature to carry over | Keep, desktop and tablet only |
| Q10 | The test garage "UX-Audit Testgarage" is still in the dev database. Delete it or keep it as a fixture for the redesign work? | Housekeeping | Keep until phase 0 is done |

---

## 10. Implementation status (2026-12-17)

Phases 0 to 4 and a reduced phase 6 are implemented on branch `feat/hallenansicht`. Since 2026-12-18 the Hallenansicht is the default for `#/hall/{id}`; the previous planner stays as the alternate view until the new one has been checked in production (see 10.6).

### 10.1 Where to find it

| Step | Where |
|---|---|
| Open the new view | Open a hall. |
| Switch to the previous planner | **"Bisherige Ansicht"** in the header of the new view. The choice is kept per browser until switched back. `#/hall/{id}?ansicht=neu` or `?ansicht=alt` sets it by address. |
| Switch back | **"Neue Ansicht"** in the planner header. |
| Edit the layout | **"Grundriss bearbeiten"** in the new view (admin and editor, from 1024 px width). |
| Deep links | `#/hall/{id}?fz={vehicleId}` selects a vehicle, `?platz=A3` shows a place. |

### 10.2 What was built

| Phase | Built | Checked by |
|---|---|---|
| 0 | Pinch and pan, fullscreen and selection on phones, zoom buttons, rename without geometry, no vehicle resize handles, undo for "Entfernen", corrected guide texts | touch emulation at 390×844 and 768×1024, 86 existing planner specs |
| 1 | `plan-core.js` (model, rules, camera, SVG renderer), `hall-view.js` (list, search with highlight, overlays Belegung / Strom / Abholung, detail panel, bottom sheet, no-connection notice) | `tests/a11y/hallenansicht.spec.js` |
| 2 | Place with suggestions, move with tap or drag, move to another hall, remove with undo, spot status, dimensions, hand-over, Kurz weg / Wieder da, minimum distance per hall; revision check on layout saves | same spec; `internal/handlers/hall_view_test.go` |
| 3 | Numbered places (a named Stellplatz area), "Plätze" tab with free and occupied, free places suggested first, snap into a place, place signs with QR, place name on vehicle labels | `internal/handlers/places_test.go`, both specs |
| 4 | `hall-editor.js`: tools V H W T Z P M B, inspector with number fields, guides, align and distribute, undo and redo, rectangle hall, floor from walls; draft on the server, "Übernehmen" with a check list | `tests/a11y/hallen-editor.spec.js` |
| 6 | "Scannen" in the new view, using the browser's own `BarcodeDetector` | spec with a replaced camera and detector |

### 10.3 Deviations from this proposal

| Proposal | Built | Reason |
|---|---|---|
| The new view replaces the planner | Both exist; the new view is the default, the previous planner the alternate | Lets the operator fall back while the new view is checked in production. Removing the old planner is a later, separate step. |
| `PATCH /api/halls/{id}` | `PUT /api/halls/{id}/name` | The server has no PATCH routes. |
| `POST /api/placements/{id}/move` | `POST /api/spots/{id}/move` | A placement is a spot row; this matches the existing routes. |
| Stable zone id in `id`, place name in `label` | `zid` and `name` | The previous planner already uses `id` and `label` for other things. |
| Phase 3: "Plätze erzeugen" in the old editor | Only in the new editor (tool P) | The new editor arrived in the same delivery. |
| Phase 6: fallback decoder for iOS | None. Without `BarcodeDetector` the button explains that the phone's camera app opens the same codes | A QR decoder in plain JavaScript without a library is a project of its own. Android Chrome and Edge scan in the app; Safari on iPhone does not. |
| Editor: underlay import (image, DXF) and calibration | Not ported. A stored image underlay is shown and can be hidden; import stays in the previous planner | Effort. DXF underlays are not drawn in the new editor. |
| Editor: auto-arrange, wall materials, templates, room detection, SVG/DXF export | Not ported; available in the previous planner | Effort; see Q8 and Q9. |
| Editor from 1024 px | As proposed. Tablets in portrait get the view, not the editor. | |
| Free/occupied places on the dashboard | Not done; the hall view shows them | The dashboard read a stored area figure that only the previous planner wrote (since then worked out from the layout, see 10.20). |

### 10.4 Known gaps

- **Area figure (`park`)**: settled in 10.20. The dashboard's "Flächenauslastung" is worked out from the layout and no longer uses the number the previous planner stores.
- **Two views, two rule sets**: the previous planner and the new view check collisions with their own code. Both use the same rules (floor, walls, blocking areas, minimum distance); they were not compared case by case.
- **Minimum distance**: now stored per hall (`geometry.settings`). The previous planner reads it as its starting value; its own switch still changes only the open session.
- **Not exercised with real data**: everything was tested on a demo database and with synthetic fixtures, not on the production halls.
- **Roles**: the Hallendienst role may place, move and remove (same as before); only admin and editor reach the editor. Checked by the role matrix test for the routes, not by a browser session as Hallendienst.

### 10.5 Changes after the first review (2026-12-17)

- **Rotation**: a handle on the selected vehicle and on the ghost turns it in 15° steps (free with Alt), so diagonal positions are possible again.
- **Snapping**: the footprint catches floor corners, wall faces, areas and neighbours (with the minimum distance when it is on); a catch that would make the position invalid is not taken.
- **Screen size**: the hall view and the editor use the full window width; only a zoom the user chose is remembered, otherwise the plan fills the stage.
- **Way out**: suggestions use the scoring and the exit-path check of the previous planner (`PG.suggestPlacements`, `PG.hasExitPath`) and never park in a vehicle that can leave today. A manual position without a way out, or one that parks someone in, is allowed but shown as a warning.
- **Alle automatisch einstellen**: places all unplaced vehicles with the previous planner's packer (`PG.packRects`), free numbered places first; vehicles already placed are not moved. Re-arranging placed vehicles stays in the previous planner.
- **Statistics**: free, occupied and excluded area, hall size and gate height at the bottom of the plan.

### 10.6 New view as the default (2026-12-18)

- `#/hall/{id}` opens the Hallenansicht unless this browser has chosen the previous planner. A browser that never chose gets the new view, so no setting has to be changed after the update.
- "Bisherige Ansicht" stores the choice `alt` in this browser (`localStorage` key `parkrr-hall-ui`); "Neue Ansicht" stores `neu`. Nothing is stored on the server.
- Functions that exist only in the previous planner (building-plan underlay, DXF import, templates, export, auto-arrange of placed vehicles) are reached through "Bisherige Ansicht".
- The browser tests of the previous planner select it explicitly (`classicHallView` in `tests/a11y/helpers/ui-fixture.js`, `?ansicht=alt` in `planner.spec.js`). When the planner is removed, these tests go with it.

### 10.7 Rolling back to the release before this one

The alternate view ("Bisherige Ansicht") inside this release is the supported way back: it keeps place names, zone ids and hall settings, and its saves advance the hall revision.

Going back to the previous *release* on the same database works (migration 098 only adds columns), with two limits:

- **Layout saves by the previous release drop what it does not know.** A hall saved there loses place names, zone ids and the spacing settings. Vehicle labels then show the old spot label again, and printed place signs no longer find their place.
- **The previous release does not advance the hall revision.** A draft left over from this release would later be offered without the "layout has changed" warning. Discard open drafts before rolling back, or discard them after returning to this release.

Placed vehicles are not affected either way.

### 10.8 Changes after the first review of the pull request (2026-12-18)

- **Two people at once.** Placing or moving a vehicle is refused if another vehicle stands there by now; undoing a move is refused if the vehicle was moved again. In both cases the plan reloads. A draft that another editor took over can no longer be applied or discarded from an older tab, and taking over names the draft that was shown.
- **Editor saving.** One save path: applying, discarding and leaving wait for a save in flight; a failed discard or apply keeps the pending change and keeps saving. Editing starts only after the draft is loaded.
- **Editor geometry.** Openings in one wall cannot overlap; "An Wände anpassen" refuses two separate outlines.
- **Automatic placement.** Numbered places are checked for a way to the lane like free positions. Collected vehicles are no longer offered for placing.
- **Smaller points.** Search finds unplaced vehicles by plate; changing "Abstand" no longer rewrites the layout; a layout save no longer undoes a rename; a re-placed vehicle gets a free label; moves within a hall record old and new position in the audit trail; wall types set in the previous planner survive a save in the new editor.
- **Previous planner.** A second finger ends a wall, opening or zone drag; a saved spacing of 0 m stays 0 m; undo after "Entfernen" restores the right position and the no-spacing mark.

### 10.9 Changes after the second review of the pull request (2026-12-18)

- **Draft version.** Every draft write names the draft this window last saw. A second window of the same user, or an older tab, gets a conflict and must reload the draft; it can no longer overwrite, discard or publish over newer work.
- **Editor.** No editing while apply or discard is running; discard no longer needs a successful save first; a failed last save on leaving is kept and offered when the editor is reopened; a draft that cannot be loaded keeps the editor closed with "Erneut versuchen"; crossing walls are refused by "An Wände anpassen".
- **Way to the lane.** A wall between a vehicle and a nearby lane now counts: the vehicle is shut in. This applies to suggestions, "Alle automatisch einstellen" and the previous planner's suggestions and auto-arrange (shared geometry code).
- **Undo of a move** names the version of the move, so it is refused even if the vehicle was moved away and back.
- **Spacing ("Abstand")** is saved through its own request (`PUT /api/halls/{id}/settings`) and leaves the rest of the stored layout alone.
- **Place signs** link to `#/hall/{id}?platz=…`; the link shows the new view once without changing the view chosen in that browser.
- **Locks.** Hall before spot everywhere in the new requests, so a move and a hall deletion cannot block each other.

Known limit, kept on purpose: the "space still free" check on the server covers the new view's requests only. The previous planner saves as before (its own client-side validation, its group moves and auto-arrange go out as several requests, and its overlap tolerance is 2 cm instead of 1 cm), so a previous-planner save and a new-view placement made at the same moment by two people can still end overlapping. The overlap is visible on the plan and either view can move the vehicle. This goes away with the previous planner.

### 10.10 Changes after the third review of the pull request (2026-12-18)

- **Moves and placements name what they were computed against.** Every move sends the version of the spot and the vehicle the operator saw; every placement and move sends the layout revision. If the spot was moved, its vehicle replaced, or the layout republished in the meantime, the request is refused and the plan reloads.
- **Editor recovery.** "Entwurf neu laden" also reloads the valid layout when it changed; a discard that fails is reported before the editor opens; an unsaved state kept from a failed last save does not replace a newer draft without asking.
- **Previous planner.** Moving a vehicle no longer sends the layout along, and a layout conflict no longer stops vehicle positions from being saved (this dependency came in with the revision check of this pull request).
- **Signs and labels** use the same defaults as the plan for a numbered place without a stored size, and read layout and spots from one snapshot. "Abstand" works on halls with an empty legacy layout.

### 10.11 Changes after the fourth review of the pull request (2026-12-18)

- **Previous planner, settled rule.** Moving, rotating or placing vehicles never sends the layout. A real layout change that meets a newer layout on the server stops saving until the page is reloaded; no vehicle positions are written after that conflict. (The third round had let positions through after a conflict; that is taken back.) Opening a hall whose content the planner has to re-fit counts as a layout change.
- **Deletes are conditional.** "Aus dem Plan nehmen" and the undo of "Alle platzieren" name the spot version and the vehicle they saw; a spot someone else moved or re-assigned stays, and the undo says how many it could not take back. An empty spot is moved or deleted only while it is still empty.
- **Undo of a move** is offered only if the old position is still valid in the current layout.
- **Place identifier.** A numbered place goes by the first 40 characters of its trimmed name, the same on the server and in the plan; longer stored names get a working sign.
- **Editor.** Opening compares the revision of the draft answer with the plan and starts over on a mismatch (at most twice, then "Erneut versuchen"); reloading also takes current vehicle positions; restoring kept work warns when the valid layout changed as well.
- **Navigation.** A hall page whose data arrives after the user has moved on is no longer mounted.
- "Abstand" is disabled with a reason on a hall whose stored layout has an unexpected shape.

### 10.12 Changes after the fifth review of the pull request (2026-12-18)

- **Undo of "Alle platzieren"** deletes only placements whose answer this run received, on the condition of the version that answer named. A placement whose answer was lost is never deleted by Undo; the message asks to check the plan. A delete whose answer was lost is reported as taken back, not taken back or unknown, depending on what the reloaded plan shows.
- Leaving the hall closes an open "Alle platzieren" question. A run or an undo already under way finishes the request it is on and starts no further one; what was placed shows in the plan when the hall is opened again.
- **Previous planner.** A layout conflict also cancels a save that was already scheduled.
- **Editor.** A hall that was deleted in the meantime keeps the editor closed.
- A delete precondition sent with an empty value is refused instead of ignored.

Known limits, stated on the pull request:

- Two numbered places whose names agree in their first 40 characters share one sign and one link. Place names are short labels; a separate id per place would be a change of the stored layout.
- Undo of a placement does not notice that the same vehicle was taken off and put back on the same spot in between; the plan is the same in that case.

### 10.13 Changes after the sixth review of the pull request (2026-12-18)

- **Previous planner, bound to the layout.** Every position it saves names the layout revision it was checked against; the server refuses the save if the layout was republished since, and the planner stops saving until reload, as for a layout conflict. A write that was queued before a conflict no longer goes out after it.
- **"Alle platzieren"** and its undo stop starting requests once the hall is left. A delete that was refused as missing or whose answer was lost counts as taken back only if the reloaded plan shows the vehicle unplaced; otherwise it is reported as open.

### 10.14 Changes after the seventh review of the pull request (2026-12-18)

- **Apply is tied to the positions that were reviewed.** "Übernehmen" reads the vehicle positions again before it shows its review, and the request names every spot with its version. If a vehicle was placed, moved or removed since, the server publishes nothing and the review is shown again from the new positions. The review counts every spot, occupied or empty, so a change of the vehicle on an unchanged spot does not alter it and is not part of the comparison.
- **Previous planner.** Auto-arrange and the undo of a removal start no further request once the planner is left or saving is halted; the deletes of auto-arrange name the layout revision and are refused against a republished layout.

### 10.15 Changes after the eighth review of the pull request (2026-12-18)

- **Vehicle dimensions.** Changing a vehicle's length or width counts as a change of the spot it stands on, so "Übernehmen" asks for a new review and a move worked out with the old size is refused once.
- **"Kurz weg".** A spot that a paused vehicle returns to is kept: moving another vehicle from it to a different hall leaves the spot in place, and the hall view cannot delete it while the pause runs.
- **Previous planner.** A vehicle is not linked to a spot once saving is halted; a spot created for it is removed again.

Known limits, stated on the pull request:

- A spot stored without its own width and length takes its size from the vehicle. Editing a tariff's default size, or giving a vehicle another tariff, does not count as a change of such a spot for the apply check. Both views store the size with the spot when they place a vehicle, so this concerns spots written through the API directly.
- The previous planner's auto-arrange removes vehicles that do not fit and then saves the new positions as separate steps, as before this change. If the layout is republished exactly between the two, the removal stays and the rest is refused; the planner halts and asks for a reload.

### 10.16 Changes after the ninth review of the pull request (2026-12-18)

- **"Kurz weg", continued.** A spot any running pause returns to is kept on a move to another hall, also for the paused vehicle's own move; the kept spot counts as changed. The previous planner's clean-up of a spot it created but could not link deletes it only while it is still empty and not held by a pause, and auto-arrange ends without saving when the server refuses one of its removals.

### 10.17 Changes after the tenth review of the pull request (2026-12-18)

- A vehicle returning from "Kurz weg" to its spot counts as a change of that spot, so an open layout review is asked again.
- Previous planner: the clean-up of a spot it created deletes it only while it is still the spot it created.

### 10.18 Changes after the eleventh review of the pull request (2026-12-18)

Design rule for the previous planner, stated on the pull request: it is the temporary alternate view. Its sequences of several requests (create a spot, then link the vehicle; remove spots, then save the new arrangement) are deliberately not one transaction. When the server refuses any step, it stops saving and asks for a reload; it then writes nothing more, except removing a spot it has just created and could not link, and only while that spot is still empty and unchanged. It does not try to repair positions on its own; the reload shows what the server holds.

- Auto-arrange that meets a refused removal therefore halts instead of putting vehicles back (the round-ten repair is taken out).
- A refused or failed clean-up halts as well, instead of showing a guessed spot in the plan.
- After such a refusal, and after a layout conflict, only a reload lifts the halt; "Speichern" does not, and a layout save that was waiting for vehicle saves is not sent.

Known limits, stated on the pull request:

- Linking a vehicle to a freshly created spot in the previous planner does not name the layout revision; a layout published exactly between creating and linking is not noticed by that link. The new hall view places in one transaction.
- Assigning a vehicle to an existing spot in the previous planner does not count as a change of that spot for the apply check. It matters only for a spot stored without its own size; both views store the size on every spot they create (the development database has none without).

### 10.19 The previous planner on server-enforced writes (2026-12-18)

The review rounds 6 to 13 patched the previous planner with client-side guards; each guard became the next finding. This is replaced by a rule the server enforces. Sections 10.13 to 10.18 describe the intermediate states; where they differ, this section applies.

- **Every spot write names what it was based on.** Saving a position sends the spot's version (`expect_version`) and the layout revision (`hall_rev`); the server refuses a write over someone else's change with 409. Each answer returns the new version, which the planner uses for its next write. Saving a vehicle's dimensions returns the new version of its spot as well.
- **Placing is one transaction.** Placing a vehicle from the list and the undo of "Entfernen" use the same placement request as the new hall view (create the spot and link the vehicle together, with layout and overlap check). Linking a vehicle to an existing spot names the spot's version and that it must be empty.
- **Auto-arrange is one request.** Removals, moves and new placements go to the server together and are applied completely or not at all. The plan on screen changes from the server's answer.
- **One client rule.** Any refused write (409, 401, 403) stops saving with one message; only a reload lifts it. Server errors and lost connections keep the existing retry with backoff.
- The client-side machinery of the earlier rounds (rollback of a created spot, separate halt flags, waits and re-checks between requests, repairing positions after a refusal) is removed.

- **The occupant counts too.** Every spot write also names the vehicle it expects on the spot (or that it is empty); the version alone does not change when a vehicle leaves.
- **Related writes go together.** A layout save takes the spots it moved along in the same request; linking a vehicle to an existing spot carries the new footprint in the same request; a dimensions change names the spot version it was based on.
- **One lock order.** Every write that touches a spot and a vehicle locks the hall, then the spot, then the vehicle (including pause start, return and deletion), so concurrent requests wait for each other instead of failing.
- **One overlap rule.** Before sending, the previous planner checks placements with the server's rule (1 cm tolerance); a shared table of test cases (`tests/fixtures/overlap-cases.json`) is checked in Go and in the browser code. A placement is sent only after the pending position saves have succeeded. Auto-arrange with more than 500 changes is not sent; the message points to a smaller scope.
- The new hall view's status, spacing and dimension changes name the spot version, layout revision and occupant as well.

- **Moving the origin is one server operation.** When the previous planner widens the canvas to the left or top, the layout save carries the shift; the server moves every spot of the hall with it in the same transaction (also spots another session added meanwhile). Writes sent before that save use the server's coordinates.
- **Pause-held spots are fixed.** The plan marks a spot an unended pause will return its vehicle to (`held`). Auto-arrange packs around it and never moves or removes it. A pause that frees its spot advances the spot's version.
- The previous planner never saves a position it shows as invalid, whichever action triggers the write.

- Unlinking a vehicle from its spot ("freigeben") advances the spot's version; the plan shows draft holder details to editors only.
- **Dimensions and footprint are one write.** In the new hall view a new length or width goes to the server together with the spot's new footprint (`spot_geometry`, with the spot's version and the layout revision). The server stores both or neither, so a lost answer or a closed page can no longer leave the dimensions saved and the spot at its old size. Height or weight alone leave the spot as it stands. The client-side "footprint still owed" bookkeeping is removed. The server checks the new footprint against the other spots like a placement; one that reaches into another spot refuses the dimensions as well. The previous planner sends the footprint the same way when it stands valid (otherwise it is saved later, as before). In the new hall view a new size that does not stand where the vehicle is (outside the floor, in a wall or blocking zone, over another spot) is refused in the form and nothing is written; the vehicle is moved first. A dimensions change sent without a footprint never moves a plan footprint: a spot without a size of its own keeps the size it was drawn with, stored at that moment.
- **Moves are checked where spots end up.** Auto-arrange and the previous planner's layout save check every spot they move explicitly, in its final position, against the hall's other spots, so a plan loaded earlier cannot cover a vehicle placed since. Single spot edits and linking a vehicle to a spot are checked the same way whenever they change the spot's footprint; an edit that leaves the footprint as it is (a status change) is not refused. The previous planner holds back a position between its own 2 cm and the server's 1 cm rule instead of sending it (compared as the server stores both spots, rotation in whole degrees), refuses a placement while such a held-back spot still stands at its old place on the server, and saves several changed spots together in one all-or-nothing request, so a group move is checked in its final positions. Coordinates stored as numeric strings ("10", spaces around them allowed, nothing else) are read as numbers by the server and both views alike. The previous planner sends spots inside its layout save only when an origin shift moves them with it; otherwise the layout goes alone, so a refused spot no longer costs the layout work. After a save, a spot takes exactly the rounded values it sent, so unchanged spots are compared as the server stores them.
- **Apply compares footprints.** Publishing a layout draft sends, for every spot, the footprint the review drew (not only its version). The server recomputes each spot's footprint as the plan draws it and refuses on any difference, so a vehicle collected, unlinked or moved to another hall from a spot sized by that vehicle is noticed.
- **Undo restores one removal.** "Rückgängig" after "Entfernen" names the spot the vehicle was taken from (`undo_of_spot`). The server accepts it only while that spot is still the last one the vehicle stood on (occupancy history); if someone placed and removed the vehicle again meanwhile, the old Undo is refused. It names the size the vehicle had too (`expect_size`, 409 `resized`): measured anew since, the vehicle does not come back on a spot of its former size. Every placement from the hall view names the size its position was worked out for.
- Known limit: a printed place sign names its hall and place number. If a place is retired and its number reused for another zone in the same hall, an old sign leads to the new zone; replace the sign when reusing a number.

Known limits: vehicle edits other than dimensions, collection and the end of a pause do not advance a spot's version (publication compares footprints instead); occupant changes are guarded by naming the vehicle (`vehicle_id`) or an empty spot (`expect_empty`) instead.

### 10.20 What the hall view takes over from the previous planner (2026-12-22)

First of two steps to retire the previous planner. This one adds what only it could do; the second removes it (10.21).

- **Rearrange ("Neu anordnen").** Finds a new, space-saving arrangement for the vehicles on the plan. Vehicles standing properly on a numbered place or, needing power, in a power area, absent ones ("Kurz weg"), spots held by a pause, collected vehicles and empty spots stay. The question before it names how many move, who finds no room and whether it can be taken back. It is one request, all or nothing. It holds for the hall as the question found it: the request names every spot (`spots_seen`, as publishing a layout does), and the server refuses it (409 `spots_changed`) once a vehicle was placed, moved or removed since, because that one may stand in the way out. It names who stands there too, with everything that decides who stays (`occupant`: needs power, away, held, closed): someone who needs power since then is not moved out of the power area. The server holds the spots, the vehicles and the tariffs (default sizes) while it compares and writes, so a change under way counts as well. "Alle automatisch einstellen" names the spots with each placement, without who stands there: a place depends on where the others stand, not on what they need.
- **Undo ("Anordnung rückgängig")** is a button that stays until it is used, also after leaving the hall (within the same page session). It is one request too, and puts vehicles that lost their spot back. The server refuses it, changing nothing, once the layout is another one or one of the spots it moves was written since (its version) or holds another vehicle. Other fields of a vehicle, its need for power for example, do not matter. While a vehicle it would move is "kurz weg" it is refused too, but can be used once the vehicle is back. Positions that overlapped before cannot be restored (server rule); the question says so beforehand. A vehicle is put back only while its removal by this arrangement is the last thing that happened to it and its size is the same (`undo_of_spot`, `expect_size`). The request also names the one it takes back (`undo_of`), which the hall has to have carried out: a page left open while an older backup was restored cannot take back a change the backup does not know. Each request carries a name (`op`); the server keeps its result for 90 days (`hall_spot_batches`, ids and versions only) and a name counts only for the user whose request it was: for anyone else it is a name that was never used. A request without an answer is settled with the next plan that loads and before anything is taken back (`POST …/spots/batches/{op}/settle`): it was carried out, or it is cancelled and refused should it still arrive. So its outcome is always final. It cannot be found out any more where its result may have been removed (`unknown`). That is told by number, not by a clock: results are numbered as they are stored (`seq`), the hall keeps the highest number removed (`batches_removed`), and the page names the number it had heard when it sent the request (`batch_seq` of the plan and of the answer to settling, `after_seq`). A number only counts with the epoch it was heard with, because after a restore the numbers begin lower again. If nothing above that was removed, a request without a result was not carried out. Nor can it be found out where the server went back to a version without this question, or where the hall is gone. The page tells the last two from a proxy or a maintenance page by the plan: only the server has one, and an older one's has no `batch_epoch`. It says that the outcome cannot be found out, loads the plan and no longer offers to take back that request and the older ones on the same spots. The hourly clean-up (`RetireSpotBatches`) removes a result past the 90 days only once the hall's own `batch_epoch` (see below) is above the one in its name: a repeat that arrives even later is refused instead of being carried out again. The clean-up raises it for that, at most once per 90 days and hall, and only once no named request was carried out in the hall for 12 hours (for a result older than 120 days it no longer waits for that). A page left open that long cannot take the change back any more, and settling it answers `unknown`; the plan it loads shows what is true. A cancellation stores nothing about the request: the plan carries a `batch_epoch`, every name begins with it (`<batch_epoch>-<32 hex digits>`), and a cancellation raises it for the user who cancels (`hall_user_epochs`, one row per hall and user). What counts is the higher of theirs and the hall's own, which only the clean-up and a restore raise. A name with an older epoch is refused (409 `cancelled`), however late and however often it is sent; one with an epoch above both what counts for the user and the server's clock is a 400. Settling a name that is refused already raises nothing, so asking again disturbs nobody. A restore of the database raises the epoch of every hall, and a new hall starts at the time it is made: one that gets the id of a hall gone with the restore is not touched by what an open page still settles. So a cancellation holds up nobody else, whatever name it is asked with: what other users prepared from an older plan goes through. Only another window of the same user is refused once, and loads the plan again then. Request and question name the user whose page they come from (`user_id`). With another account signed in by now in the same browser both are refused (409 `other_user`): an answer would not be final, because the request may still arrive as the first one's. The step stays open until that account is back. An error of the server itself (5xx) counts as no answer: it can come after everything was stored.
- **Building plan ("Bauplan", key U)** in the layout editor: picture or DXF as an underlay, moved and scaled by dragging or by numbers, with opacity and visibility. It is part of the draft and shown in the editor only; the server sends it to administrators and editors, not to other roles (the previous planner showed it to everyone).
- **Export** as PNG, PDF (print), SVG and DXF (release 12, metres). DXF now holds the wall faces instead of the wall axes, and the names.
- **Previous place.** An unplaced vehicle that stood in this hall before gets its old spot as the first suggestion while that spot is still there, empty and valid for it ("Vorjahresplatz" for a vehicle stored again, by its predecessor's spot). Taking it cuts the spot to the vehicle and links it in one request, on the spot version and layout revision the plan showed, and only while the vehicle can be placed and stands nowhere (`expect_unplaced`): one that someone else placed meanwhile stays where it is. The way out is not a condition for this one suggestion; if there is none, the usual warning says so.
- **Icons** (their management) and **"braucht Strom"** per vehicle are reachable from the hall view.
- **Display ("Symbol", "Foto", "Rechteck")** as a select above the plan, kept per browser (`parkrr-plan-show`, the previous planner's key is read on). Without a photo, or when it cannot be loaded, the symbol is shown.
- **Several vehicles at once.** "Mehrere wählen" makes a press add or take out, also on a phone; on desktop Shift or Ctrl + click and a frame drawn with Shift + drag do the same. Spots nobody stands on do not join. The group moves together, by dragging, tapping or the arrow keys, and keeps its distances; each vehicle is checked where it ends up. Taking the group off the plan asks first; a spot held for a vehicle that is "kurz weg" stays, also while the vehicle still counts as standing on it. A single such vehicle can be taken off after a question. The server checks it too (`expect_away`: whether the plan showed the vehicle as away): one that went away after the plan was loaded keeps its spot where it is, whether it is to be moved, rearranged, taken off or a move is taken back (409 `away`), and the place kept is not taken from under one that is back (409 `back`). A vehicle archived or collected since is not taken off as one that could be placed again (`expect_placeable`, 409 `not_eligible`): the reloaded plan asks accordingly.
- **Edits of the vehicle from the plan** change what they name: "braucht Strom" leaves the symbol alone (`partial` says so, see the next point), and the form of the dimensions names the values it started from (`expect_dims`, 409 `resized`). Both are one request, all or nothing.
- **A page of this version and a server of an older one** (after a rollback, until the page is loaded again): every write that rests on something the older server does not know carries it in the body, where that server refuses it (400) instead of passing over it. Taking a single vehicle off the plan is therefore a batch of one as well, not a `DELETE` with conditions in the address. The page then says that another version is running. A 401 of that server can also mean that the session could not be looked up. It still leads back to the sign-in, as it did, but a sign-out is not taken as done because of it: where the browser has another session than the page's own, the page stays locked until the server says whose it is or the page is loaded again. The mark of a sign-out that is still pending (`parkrr.logoutPending` in the session storage) keeps the one value the older version knows. An entry of its own says whose sign-out it is and which session it was meant for, known by the first characters of its token. The older version does not read that and ends whatever session it finds because of the mark. So the mark goes when such a page is left and the browser has got another session since the first try, by a new sign-in or a new password in another tab: it can no longer end the one that was meant, which may still be valid on the server. This version says so on the next page, from an entry of its own that the older one does not read either. In two cases the mark stays in the tab although the session is not the one that was meant, and the older version, loaded in that very tab, ends it, while this one leaves it alone: the browser already had another account's session when the sign-out was tried and the server did not say whose it was, or the tab was never left, since it crashed or the phone discarded it in the background. The mark lives in the tab and goes with it. The operator guide therefore says for a rollback what it says for an update: close every Parkrr tab and open Parkrr anew instead of loading the page again, and finish a pending sign-out before that.
- **Copy a hall ("Duplizieren")** is on the garage page now: the published layout goes into a new hall, vehicles do not.
- **Undo is one stack** for rearranging, moving and removing groups: the button names the last step, and after it the one before can be taken back. A vehicle put back on a new spot keeps its older steps; after a change by someone else, or a single move in between, the steps on the vehicles concerned are dropped, after a new layout all of them. A vehicle archived meanwhile (a settled Pauschale has ended) stays on the plan until it is taken off; it is left out of rearranging, and the question before taking it off says that it cannot be placed again (`vehicle_closed`).
- **Area utilisation** on the dashboard is the figure of the hall view, worked out by the page with the same function (`occupancy` in `plan-core.js`: floor minus blocking areas, each only where it lies on the floor, overlaps counted once). `/occupancy` only delivers what is stored (outline, areas, spots), so the server works out nothing and every number on the card comes from one answer. The page works out one hall at a time after it is drawn. No figure is given for a layout with more than 200 blocking areas, with more to cut than a fixed amount of work, or with sizes past any number; the dashboard says why a percentage is missing. The value the previous planner stored (`geometry.park`) is no longer read, so percentages can shift slightly.

Not taken over: wall templates (copying a hall covers whole layouts), the wall material picker (stored values are kept), the area label per room and the "Zuparken erlaubt" switch. On screens under 900 px export and rearranging are available; the layout editor, spacing and icon management need a wider one.

### 10.21 The previous planner is removed (2026-12-22)

Everything above that describes the previous planner, the alternate view or the switch between the two is history.

- `#/hall/{id}` always opens the hall view. A saved link with `?ansicht=alt` or `?ansicht=neu` opens it too, and the choice a browser kept is ignored.
- Removed with it: `buildGP` and its helpers in `app.js`, the `gp-*` styles and `--gp*` tokens, `PUT /halls/{id}/park-area` and the `/wall-templates` endpoints. Nothing reads `geometry.park` any more; what is stored stays, also when a draft with an older value is published.
- The `wall_templates` table and its rows stay in the database. Dropping stored data is a decision of its own.
- Taken out on 28 December 2026, since nothing in the app called it any more: `spots` and `shift` in `PUT /halls/{id}` (the previous planner's layout save), `DELETE /spots/{id}`, `DELETE /spots/{id}/vehicle` ("freigeben") and `label` when linking a vehicle. Vehicles are taken off the plan through `PUT /halls/{id}/spots/geometry` (`remove`). That is not the same as the old "freigeben", which kept the empty spot: `remove` deletes the spot, with its label and geometry. Layouts are published through the draft. A tab still open with the previous planner gets 400 for a layout save with spots, and nothing of it is stored: the floor alone would leave the spots in the old coordinates.
- Creating, updating and linking a spot stay, and so does `PUT /halls/{id}` for the hall itself (name, order, floor plan).
- `geometry.js` stays: suggestions, the way out, rearranging and DXF use it.
- Two things only the previous planner still offered to the hall service moved along: sizes of a vehicle not placed yet ("Maße" while placing it; the suggestions then use the new size, and the answer names the sizes that count, the category's for one left empty; nothing is stored once somebody else has placed it, `expect_unplaced`, 409 `already_placed`, because the new size would leave the footprint there behind) and the symbol per vehicle (in the detail, next to "braucht Strom"). `PUT /vehicles/{id}/planner` now changes only what it is sent, so choosing a symbol cannot put back the need for power as it was before someone else changed it.
- `geometry.js` lost what only the previous planner used: the area per room and its own reading of numbers.
- The handover form opens from the hall view only while the vehicle it was asked for is still selected. If the plan, loaded again meanwhile, shows another vehicle on that spot, it does not open. The same goes for the notice that the vehicle belongs to another person by now, also when it had to wait for a question still open. A question belongs to the page it was asked on: leaving that page ("back", or the end of the session) declines it, open or still waiting. This holds for the whole app. While the sign-in page is shown, nothing opens over it: a form whose data arrive in that time counts as cancelled. A reload in the background, such as something saved on the page before that is only answered now, does not leave the page: the hall view takes in the new data in place and the layout editor goes on, so an open question keeps its answer, and placing and the undo steps are kept. The hall view reads again all it was opened with: the plan, the halls to choose from and the symbols. If the hall was deleted meanwhile, the page is built anew and says so, in the editor as well, and a question still open there counts as declined. After any other failure the plan stays on screen with a note that tells a lost connection from an error of the server.
- A single change refused because its spot or the whole hall is gone loads the plan again too. A size refused because the vehicle, its spot or the layout changed meanwhile cannot be saved from the same form a second time, since the form keeps the stand it was opened on: it asks to be closed and opened again.
- The notice with "Rückgängig" for the newest change replaces an older one at once, in the whole app (DESIGN.md, "Toasts and undo"). Before, it waited until the older one had run out, and Ctrl+Z took back the earlier change. It still waits behind a delete that has yet to run and behind another offer, such as "Im Plan platzieren".
- Touching a notice stops its time. On a phone it could stay stopped for good, since `:hover` outlasts the tap, and a delete that runs when its notice expires then never ran. Now it goes on once the finger is lifted, also when the keyboard goes into the notice and out of it afterwards; a mouse resting on the notice, or the focus in it, still keeps it stopped.
- A confirmed delete runs when its notice expires. If somebody signs out before, or the session has expired, it is not carried out any more, and a notice names what was left undone. That holds from the press on "Abmelden", whether the server then confirms the sign-out or not. Before, it could run under the next account signed in in the same tab. The request carries the token of the session in which the question was asked, or it is not sent, so a new sign-in in another tab does not carry it out either, not even one of the same account. The rule is part of the question itself (`confirmDialog`, and the choice before a Pauschale with vehicles is deleted), so it holds for every one in the app, however long it stays open: a yes counts in the session the question was asked in; otherwise nothing is carried out, and a notice says why. The same rule (`askedNow`) holds for these dialogs, which carry out themselves what cannot be taken back: a form with a red warning, such as restoring from S3 or turning the second factor off, the reminders to everybody overdue, and "Entwurf übernehmen?" in the layout editor. What counts is the yes: several steps it has set going (reminders in batches of ten) are finished in a new session of the same account, and stop with another one. Exempt are a yes that sends nothing (dropping a form's input, removing a saved view) and the questions of the layout editor whose no loses a draft or an unsaved change as well. Any other form is not a question, nor is the change of season, a selection with its options: what is done there after a new sign-in of the same account is done in the new session. A "Rückgängig" still offered then goes too, and the selection of extra costs is cleared, as the one of vehicles was already.
- A loaded page belongs to the account that signed in on it, while the sign-in belongs to the whole browser. After another account had signed in in another tab, whatever this page still sent ran under that account: a confirmed delete, a form, the rest of several steps (the second photo of a protocol). Now a page sends the CSRF token of its own sign-in (the one exception is below), and the server accepts that with no other session. When the cookie carries another token, the page first asks whose session it is (`GET /auth/me`), and a request goes out only once the server has named this page's account (a new password, signed out and in again). With another account the page sends neither writes nor reads. Should the session change at that very moment, between this check and the request, the server is the guard for writes, since it refuses the token. A read it answers, for the account it finds, so the answer names that account (`X-Parkrr-Account`, a refusal too), and the page drops one that is for another: nothing of it is shown or counted, and the page asks whose session it is. An older server does not name it; such an answer is used as before. In the same way a refusal (401, 403) that comes back when the browser has another session than the one the request was sent with says nothing about the new one: the page asks whose that is and says to try again instead of signing out. Before, a request still under way while the same account got a new password in another tab could end the new session there. With sliding sessions the server extends a session only if it is still there; before, a request that did so in the moment the session ended could put its cookies back over the new ones. One extended just before that, whose answer arrives after the new cookies, still does; the browser is then back at the sign-in. The requests for backups are refused just the same, but show the server's own message. The strip at the bottom says who is signed in, an open form keeps its input (one with a red warning closes like a question when it is sent), and a view that would be built again says why it was not loaded. Coming back to the tab asks as well. On the sign-in page it asks nothing, and the strip then names the other account only if the browser still has that session. While the server does not say whose session it is (no answer within eight seconds, an error other than 401, a page of a gateway), nothing is sent either, and the next request asks again: a view says why it was not loaded, and a write says "Nicht ausgeführt", since here it is certain that it was not. If it answers 401, or that the session lacks a second factor it needs, the page signs out. While nobody is signed in on a page, only what starting, signing in and signing out take goes out, so a view that was still loading reads nothing more. Signing out on a page whose browser has another account's session leaves that session alone, since its own is no longer in this browser. The server clears the cookies only together with the session they name: if that one is gone already, they may be those of a new sign-in or a new password in another tab by the time the answer arrives, and clearing them would sign that tab out as well. Signing out locks the page at once, not only with the answer: nothing can be confirmed any more, nothing but the sign-out goes out, and the form to sign in comes back with the answer. It waits eight seconds at most, whatever it has to ask on the way. A sign-out without an answer by then, with an error, or with an answer that is not from Parkrr is tried again with the button or when the page is loaded anew (at once; the sign-in form then follows once `GET /auth/capabilities`, the question what the server offers, is settled, as at any start, and until then the page keeps showing "Wird abgemeldet …", or after four seconds that the server is not answering yet), unless the browser has another session by then, by a new sign-in or a new password in another tab: that one is left alone. If it is the same account's, the page opens with it, also when the tab had crashed; if another account's, the page is unlocked, and after loading it anew it opens with that one. As a rule the session that was meant has ended by then, on the server too: a new sign-in ends the session it replaces in that browser, whoever's it is, and a new password ends every session of the account. Before, the replaced one stayed valid until it expired, and nothing in that browser could end it. The server ends it before the browser has the new cookies: should that answer be lost, somebody has to sign in once more, and a form open in another tab loses its input, as whenever a session ends. That order is deliberate, since the other one would leave the old session valid. It can still be valid if two sign-ins in one browser overlapped, since neither brings the cookie of the other, or if its cookies were cleared by hand; "Aktive Sitzungen" in the settings of its account ends it. The page cannot see that. So once a sign-out is over or given up, the strip names the account, says that its sign-out is not confirmed and points to "Aktive Sitzungen", unless its end is proven or there was nothing to end. Proof is only the answer to the sign-out itself: `ended` in it says that the session it came with, by cookie and token, is not there any more, deleted now or before. It counts if the page knows that session to be its account's. There was nothing to end if the browser has no token of a sign-in and had none at the first try either: as a rule that is the second tab of a browser in which somebody has signed out already, or a session that ran out together with its cookies. Cookies cleared by hand before look the same. In every other case the strip comes up, also when no session cookie arrived (`status: no_session`) and when an older server answers, which says `ok` in either case. That nobody is signed in with the cookie there is (401 with `code: no_session`) is no proof, since the cookie of the session alone may be missing. So the strip also comes up if a sign-out was carried out, its answer was lost and the page was loaded anew without its mark saying that the session was its account's. A mark left by an older version does not say whose sign-out it was: the page stays locked and ends nothing by itself, the button ends the session the browser has then, as the page says, and no strip follows. The strip stays in that tab until somebody presses "Verstanden", also when the page is loaded anew, and goes with the tab, like the mark of a pending sign-out. To sign out, the page asks whose session it is only if it does not know it to be its account's. Once it knows, the mark says so, and a page loaded anew ends such a session without asking. Otherwise it needs the answer, since the session may be another account's: without a request a sign-out is over when the server names another account, says for certain that nobody is signed in (`code: no_session`), or answers 401 and no cookie is left. As long as the server does not say, the page stays locked and offers to try again; until then it cannot end that session. The one exception: a session that lacks its second factor is signed out with the token found, whoever's it is, since nothing else can be done with it. When another account signs in on the same page, the page is loaded anew, so nothing the one before had under way goes on. A way back such as "Anordnung rückgängig" and a draft that could not be stored outlast signing out and in again, but not another account in between. All this holds for every request the app sends under a sign-in, except the report of a browser error (`POST /client-error`), which writes a log line only and takes the cookie as it is. The progress of a restore, which ends every session, is asked for by the number of its job and needs no sign-in. Links to files (a PDF, an export) and pictures are fetched by the browser with the sign-in it has at that moment, and an audit entry about one names that account.
- When the database could not be asked about a session, the server answered 401, as if there were none. An open page then went back to the sign-in, what was typed on it was lost, and not even the sign-out could be confirmed. Now that answer is 503 with the cause in the server log, and an open page stays. A request that needs a sign-in and arrives without a valid session gets 401 with `code: no_session`.
- If the plan loaded again brings a new size for a vehicle while it is being dragged, the vehicle stays under the pointer.
- When the editor of a hall that was deleted is left, nothing unsaved is kept for a next one, and no notice advises to open it again. If "Verwerfen" or "Übernehmen" itself is refused because the hall is gone, the notice says so.
- The symbols are read again with every plan until that has worked once, and afterwards with a reload in the background, after a change under "Icons" (also when an icon is deleted only after the dialog is closed) and when saving a symbol failed, since it may be gone. The symbol a vehicle has stays on offer while the list cannot be loaded; before, saving the vehicle form then dropped it.
- Placing goes on with the plan and the vehicle as they are after a reload: the suggestions are worked out again, a new size counts at once, and the position chosen stays. It ends when the vehicle is no longer in the list: standing in this hall by now, it is shown there; otherwise (placed in another hall, or collected) a notice says that it cannot be placed any more.
- The browser tests of the previous planner are gone; those of behaviour that lives on run against the hall view.

### 10.22 Undo and "Kurz weg" when something changed meanwhile (2026-12-25)

- **A freed spot takes its vehicle back only at the size it left with.** A pause that frees the spot stores the size the vehicle was drawn with (`prev_length_m`, `prev_width_m`). On its return the spot is linked again unless somebody else stands there (`taken`), the vehicle was measured anew (`resized`, an old footprint would be drawn for it) or it has a place already (`elsewhere`). The answer says which (`relink_refused`), and the notice leads to placing the vehicle in that hall (`prev_hall_id`). Deleting a pause answers and says the same. Of a pause that began before this version the size is taken from the vehicle at the time of the update; a length or width that neither the vehicle nor its tariff had then is not compared.
- **"Kurz weg" is offered where the server takes it:** to administrators and editors, for a vehicle that is stored and not archived.
- **Undo goes back step by step, also where the steps are of different kinds.** Taking a step back leaves the spot as it was but under a new version, the vehicle on a new spot, or off the plan with another spot left last. The page therefore keeps a trail for each vehicle, where its own steps led it in whichever hall, and every earlier step goes by that: moved, taken off, moved or taken off with others, placed by "Alle automatisch einstellen". Before, a second step on the same vehicle was refused as changed meanwhile, and a quick second press did nothing. Ctrl+Z takes back one step per press while its notice is on offer (4.5 to 9 seconds, longer for a long text). A change of several keeps its button above the list as well, "Neu anordnen" has only that button.
- **What a press waits for.** In a hall the presses are carried out one after the other, and none while a vehicle there is still being placed, moved or taken off, also when the hall was left or opened again in between. What is under way in another hall holds nothing up, except when it concerns the same vehicle: a step that is being taken back there, or one still being saved. Back here too early, a vehicle would end the run of "Alle automatisch einstellen" that is about to place it there. A request that hangs holds the next press up for ten seconds, not for good. A placement of "Alle automatisch einstellen" that has no answer by then ends the run, as a lost connection does; what was placed before can be taken back.
- **What became of a change of several without an answer** is asked before a step on one of its vehicles is taken back in that hall. If its request has not reached the server by then, the question calls it off, and with it any other change of several of this user that is still on its way to this hall. Should such a request arrive after that, the server refuses it, and a notice says so. Without an answer to the question within ten seconds, or with a web page in its place (such as the sign-in page of a Wi-Fi), nothing is sent, and a notice says so. It is asked again by the next step on one of those vehicles, and once the request itself has failed, with every plan that loads. A step on other vehicles does not ask.
- **If the server cannot be reached, the step is offered again.** That holds for an undo without an answer, for one that failed on the server and while the server cannot confirm the sign-in: the notice gives the reason and offers the step once more, on every page. What was pressed after it, in the same hall or for the same vehicle in another, is not sent then but offered again as well: an earlier step could otherwise bring a vehicle back to a spot that the later one still needs. Behind an undo that hangs the next press goes ahead after ten seconds all the same; if it cannot be carried out then, it is offered again, for it may need the other one to go first, whatever became of that one by the time the refusal arrives. Behind any other request that hangs it goes ahead as well; if the server carried that one out first and therefore refuses the undo, it is not offered again, for the next try would be refused too. The undo of a change of several that is pressed while a vehicle in that hall is being moved or placed is offered again too: that has to be finished or cancelled first. A notice says that nothing was changed only if that is certain: if an earlier press of the same undo stayed without an answer, it says that this is still open. Any other step that was refused is not offered again. Nor is one in a hall that is gone, one refused because another account is signed in by now, or one of which nobody can say any more what became of it. An undo counts for the session it was pressed in: once somebody signed in anew while it waited, also with the same account, it is not sent, nor is the server asked for it what became of another change. If that was in another tab, it is offered again; after signing out here only the reason is given. If the button above the list was pressed, that stays, and the notice gives only the reason. Of several notices that wait, the one of the step made last comes first, whichever answer or plan came first; before, a slow connection turned the order round. The one the mouse rests on stays; if it is pressed while a later step that came to nothing waits, that one comes up first. Of "Alle automatisch einstellen" the next press sends only the vehicles not taken back yet. What became of an undo for one vehicle the server cannot be asked: if it was carried out although no answer came, the next press is refused, and the steps before it on that vehicle cannot be taken back any more.
- **A web page in place of an answer is no success any more.** The sign-in page of a Wi-Fi or of a gateway answers with success, but not with what the server says. Whatever the app asks through its shared `api` fails then as it does without a connection: a save says so, and its form stays open. Before, it counted as saved. In the backup section "Sofort herunterladen" does not store such a page as a backup, and the two buttons for S3 do not report success for it. Restoring a backup, and what a customer sends from the portal (a message, accepting a contract), ask on their own and never took one for a success; opening an invoice or a contract there still shows whatever came. The strip about the connection does not go by it: it only asks whether anything answers.
- **Reading the plan again has ten seconds.** After that it counts as failed for whatever waits for it, above all the notice with "Rückgängig" after a change, and the strip above the plan says that there is no answer yet. A plan that comes later is still shown. The strip names the time at which the plan was read last, not the time of the first failure as before.
- **A later step goes first.** While one of the same page still stands on the same vehicle, an earlier step is not sent, and a notice names the later one. If the later step overtakes an undo that is on its way, the server refuses that undo. For a change of several the button offers it again once the later step was taken back. Of "Alle automatisch einstellen" only that vehicle stays: the others go back, and a notice counts those that do not and names the later step.
- **The button above the list** offers the newest change of several that is still kept and whose spots the plan shows as that change left them, their status included. While one is without an answer, there is no button. If a newer one is still kept, it says "Frühere Änderung rückgängig", and its tooltip names the vehicles. One that could not be taken back from the start is not kept. A single move between two changes no longer ends the older one (10.20): its button comes back once the single move was taken back. Whether the old places are still free, and whether somebody else placed a vehicle and took it off again, only the server says. If it refuses because somebody else changed one of the spots, that change is not offered again; if a place is merely taken or a vehicle "kurz weg", it stays on offer.
- **A change by anyone else still ends the steps before it.** The server decides that by the version of the spot and by the spot the vehicle left last (`undo_of_spot`). A placement answers which spot that was before it (`left_spot`). So a removal can be taken back after the placement that followed it was, unless somebody else had placed the vehicle and taken it off in between. One case cannot be told apart: the undo of "Alle automatisch einstellen" got no answer, and the next plan shows the vehicle off. The page takes that for its own doing, as it nearly always is, so that the step before can still go. Had somebody else taken off that very vehicle in the meantime, the step before would, if pressed, put it back on its former place. The server compares which spot a vehicle left last, not who took it off. A spot kept without its vehicle ("Kurz weg", collected) can be left twice: what followed the first time does not count for the second.
- **An undo is carried out also after the hall was left,** for one vehicle, several and "Alle automatisch einstellen". It reads the plan first, since the page has heard of nothing since; without an answer within ten seconds nothing is sent, and a notice says so. A change that could be taken back in the hall (a move within it, a removal, a change of several, "Alle automatisch einstellen") is offered on another page as well if it is answered only there, except for "Neu anordnen", which has only its button. Placing one vehicle, or moving it over from another hall, has no undo, here or there. This replaces the rule of 10.13 for the undo. A run of "Alle automatisch einstellen" itself still stops when the hall is left, but no longer without a word: a notice says how many were placed ("Abgebrochen: 2 von 3 Gefährten eingestellt"), and they can be taken back like any other step, before the ones that came earlier. On another page a notice says what came of it, as a rule with the name of the step: also when it was taken back already, when nothing was left to take off, and when it cannot be taken back any more. If a later one has to go first, the notice names that one. If a change of the plan or an undo is refused because the session ended, the sign-in page says so and no second notice repeats it, except for "Alle automatisch einstellen": how many were placed, or how many stay. What fails at that moment for another reason is still reported, without the button, also an undo not sent because somebody had signed in anew just before. After the user's own sign-out nobody has said it, so what the server refuses then is reported.
- **A vehicle that was still being placed, moved or taken off when the hall was left** shows in the plan as it stands then, also if the hall was opened again before the answer came or was just opening, and also in the hall it came from. The same goes for its status and "ohne Abstand", not for its sizes and the spacing of the hall. Before, that held only for a change of several; after a single move, a removal or "Alle automatisch einstellen" the plan kept showing the old stand.
- **Filling a numbered place** ("Gefährt hier einstellen") counts with the plan as the page has it at "Weiter", not as it was when the form opened. If the vehicle stands somewhere by now or cannot be placed any more, or the place is filled or gone, the form stays open and says so. Before, it closed and nothing happened, or placing went on with a place that was no longer free.
- **The forms of the hall go with their page** (sizes, another hall, filling a place, spacing, and in the editor numbered places and the rectangle hall), as questions do: when the hall view or the editor is left, and when the hall turns out to be gone. Before, they stayed open over the next page, where "Weiter" did nothing and "Halle öffnen" led away from it. Saving that is under way is finished; if it fails, a notice names the form. The pause and handover forms stay open: they do not depend on the plan.
- **The icon dialog** opens at once and loads its list then, so it cannot open over another page any more, and it goes with its page too. It says when its list could not be loaded instead of calling it empty, a notice names it when an upload fails after it was closed, and it follows the light and the dark theme (its "Schließen" was hardly readable in the light one).
- A cancelled "Rechteck-Halle" leaves the zoom of the editor as it was.
