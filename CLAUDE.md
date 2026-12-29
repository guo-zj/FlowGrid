# FlowGrid: handoff notes for Claude Code

FlowGrid is a browser-based flow cytometry analysis app for one user (guozj) on the Linux workstation `riga`. This file was written on 2026-12-14 by the Claude chat session that built the first version, so that a Claude Code session on riga can take over. `README.md` is the user-facing guide; this file is for you.

## What the user wants

The user finds FlowJo awkward because gating and plotting happen in separate windows. They want the interaction model of cytometer acquisition software instead:

- One grid holding any number of plots.
- Draw a gate on one plot and every associated plot updates synchronously, while dragging.
- A separate tree panel listing experiments. Folders are imported by Linux path; each `.fcs` file is one experiment (called a "sample" in the code). Folders can be added and removed, and several folders can be loaded at once to compare across them.
- A top control bar with the tools: polygon, rectangle ("square"), ellipse ("circle") gates.
- Per-axis toggle between log and linear.

Decisions the user made later (do not undo these without asking):

- **Gates belong to a single FCS file**, not to the whole workspace.
- The Populations panel has **Apply gating…**. It puts the Experiments tree into a checkbox mode; ticking a folder ticks every sample under it; applying copies the active sample's gate tree to the ticked samples.
- Dot plots render at high resolution (one bin per device pixel).
- The server must survive a closed terminal.
- Code lives in `~/Code/flowgrid`. The user is happy for `~/flow` to be read as test data.

The user's stated direction is "start from the basic functions", so expect to keep adding features. Ask before large redesigns; they give short, specific instructions and react to what they see.

## State of things right now

- Launched and checked on riga on 2026-12-14: the server runs detached on 8790, and in the browser the user's own data (`~/Documents/flow/20261209_BCR`, 6 files, polygon gate P2) gave counts that exactly match numpy on all six samples.
- The folder is a git repository (initialised 2026-12-14). The user keeps work on the checked-out branch.
- To test without touching the user's saved workspace, run a second instance with its own state folder: `HOME=<tmpdir> python3 server.py --port 8791`, with a copy of `~/.flowgrid/workspace.json` in `<tmpdir>/.flowgrid/`.
- `flowgrid.sh` was copied without an executable bit; it is run as `bash flowgrid.sh …`. `chmod +x` is fine.
- The systemd unit `flowgrid.service` exists but is **not installed**. Do not install it unless the user asks (README has the commands).
- What was verified in the sandbox (headless Chromium via Playwright, against 7 real files copied from `~/flow`): FCS parsing; rectangle, polygon, range and ellipse counts matched independent calculations exactly; live update of a linked plot while dragging a gate; log/linear toggle with gate redraw; sample switching; workspace save and reload; Apply gating including a whole-folder tick; independence of copies; the launcher's start/stop/restart/status and port-clash message.
- Not verified: anything by a human hand. Mouse feel, cursor feedback, HiDPI on the real monitor, very large files, other cytometers' FCS files.

## Run

    bash ~/Code/flowgrid/flowgrid.sh start      # background, own session, survives closed terminal
    bash ~/Code/flowgrid/flowgrid.sh status | stop | restart | logs

URL: http://127.0.0.1:8790. PID file `~/.flowgrid/server.pid`, log `~/.flowgrid/server.log`, saved workspace `~/.flowgrid/workspace.json`. `FLOWGRID_PORT` / `FLOWGRID_HOST` override the defaults.

- Changes under `static/` need only a browser reload (server sends `Cache-Control: no-store`).
- Changes to `server.py` need `flowgrid.sh restart`.
- It does not come back after a reboot unless the systemd unit is installed.

### Other things on riga to stay clear of

From a survey the user shared (2026-12-14); re-check before relying on it.

| App | Port, bind | Notes |
|---|---|---|
| `~/Code/dualmotif_2comp/pipelines` (3 Flask apps in Singularity) | 5000, 5002, 5003 on 0.0.0.0 | foreground only, was not running |
| `~/Code/BCR_constructor` (`python3 -m bcr.web`) | **8765** on 127.0.0.1 | running detached since Oct 26 |
| `~/Code/BCR_binder/cif_viewer` (stdlib http.server, Mol*) | 8770 on 0.0.0.0 with `?key=` | running detached |

FlowGrid's first default port was 8765 and clashed with BCR_constructor; that is why it is 8790. Do not stop or restart those other processes; they are the user's.

## Test data

The user's own data (2026-12-14): `~/Documents/flow/20261209_BCR` (6 files, 15 parameters, no calcium channels) and `~/Documents/flow/20261208/20261208_newBCells-20261209T010109Z-1-001/20261208_newBCells` (14 LSRFortessa files, big-endian float, `$TIMESTEP` 0.01, Indo-1 style ratio `DAPI-A` "Bound" / `BUV496-A` "Unbound", one file per sample, stimulus after about 30 s, `_ION` = ionomycin control). On the latter, Kinetics with All Events, 0–30 s baseline: peaks 1.1–2.5 × R0, ionomycin 11.7 ×; app numbers were checked against numpy. Treat these folders as read-only too.

`~/flow/260710_RAMOS_AD/` (15 files) and `~/flow/260710_RAMOS_test_ZG/` (10 files plus a `concatenated/` subfolder), plus a FlowJo workspace `~/flow/10-Jul-2026.wsp` and a zip. Read-only as far as this project is concerned.

The files are Attune CytPix exports: FCS3.1, `$DATATYPE` F (32-bit float), little-endian, 21 parameters (`Event`, `Time`, `FSC-A`, `SSC-A`, `BL1-A`…`VL1-A`, `FSC-H`, `FSC-W`, `ImageFlag`), 900 to 44,000 events, data starting at byte 8192. Some parameters have a stain label in `$PnS` (for example `VL3-A` = "FuraRed bound-A", `BL3-A` = "FuraRed unbound-A", `YL2-A` = "DCM-7-AAD-A"). Files come in `_baseline` / `_kinetics` pairs: these are calcium-flux style time courses, so Time on the x axis matters to this user. `$SPILLOVER` is present for 13 channels. SSC-A really is small in these files (median near 400, plot range to about 3K); that is the data, not a parsing bug.

## Architecture

No build step, no dependencies, no CDN. Keep it that way unless the user agrees otherwise: riga may be offline and the user starts it with one command.

- `server.py` (Python stdlib, `ThreadingHTTPServer`). Deliberately thin:
  - `GET /api/ls?path=` directory listing for the folder dialog (`dirs`, `nfcs`, `fcs` names (first 5000), `parent`); the dialog uses `fcs` in `folderPrefixMsg` to show a shared prefix before import.
  - `GET /api/scan?path=` recursive tree of a folder, keeping only branches containing `.fcs` (depth 6, 5000-file cap).
  - `GET /api/fcs?path=` raw bytes of one `.fcs` file. Refuses anything not ending in `.fcs`.
  - `GET /api/params?path=` the `$PnN` names from a file's TEXT segment only (`fcs_params`), used to check which samples a derived parameter can be applied to without loading their data.
  - `GET` / `PUT /api/workspace` the saved workspace JSON.
  - `POST /api/package/info` `{folders}` -> file count and bytes. `POST /api/package` `{name, session, folders:[{path, arc:'data/<name>'}]}` zips `session.flowgrid.json` plus every .fcs under each folder into `~/.flowgrid/tmp`, returns a token; `GET /api/package/<token>` serves it once as an attachment, then deletes it.
  - `POST /api/unpack?dest=` (body: the .zip) extracts only `data/**.fcs` members (no `..`, absolute or backslash paths) into a new or empty `dest` (409 otherwise) and returns `{session, dest, prefix:'@pkg/'}`.
  - `POST /api/backup` writes the posted workspace to `~/.flowgrid/backups/workspace-<time>.json`.
  - Static files from `static/`.
  - Binds 127.0.0.1 by default. There is no authentication; with `--host 0.0.0.0` anyone on the network can list directories and read `.fcs` files. If the user wants network access, add a key like cif_viewer has.
- `static/app.js` (plain JS, one file, about 1000 lines): FCS parsing, gating, rendering, all UI. `static/index.html` and `static/style.css` are small.

Everything heavy runs in the browser on typed arrays, which is what makes live gate dragging cheap. Measured in the sandbox: a 44k-event dot plot redraw is about 6 ms at 1x and 14 ms at 2x device pixel ratio.

## Data model (`app.js`)

Persisted state `S`:

- `folders`: `[{path, tree}]` (only paths are saved; trees are rescanned on load). `collapsed`: folder paths collapsed in the tree. `active`: path of the active sample.
- `plots`: `{id, gx, gy, gw, gh, sample, pop, x, y, xs, ys, xr, yr}`.
  - `gx…gh` are position and size in 20 px grid units (`U`).
  - `sample` is `null` (follow the active sample) or a file path (pinned).
  - `pop` is a gate id or `null` for All Events.
  - `x`, `y` are parameter **names** (`$PnN`); `y == null` means histogram.
  - `xs`, `ys` are `'lin' | 'log' | 'biex'`. `xr`, `yr` are axis ranges **in scale units**, or `null` for auto (computed once from the first sample shown, then kept so axes stay put when switching samples).
- `gates`: `{id, sample, name, type, parent, x, y, xs, ys, color, g}`.
  - `sample` is the file path the gate belongs to. **`id` is unique only within a sample.** Apply gating clones gates to other samples keeping the same `id`, so a plot with `pop: 'g3'` resolves to each sample's own `g3`. Look gates up with `gate(path, id)` and `gatesOf(path)`, never by id alone.
  - `parent` is a gate id in the same sample, or `null`.
  - `type` is `polygon | rect | ellipse | range` (range = 1-D gate on a histogram).
  - Geometry `g` is stored **in the gate's own scale units** (`xs`, `ys` at the time it was drawn): polygon `{pts:[[x,y]…]}`, rect `{x0,y0,x1,y1}`, ellipse `{cx,cy,rx,ry}` (axis-aligned), range `{x0,x1}`. Membership is always tested in the gate's own scale, so changing a plot's axis scale never changes counts; the outline is re-projected for drawing (`outlinePx` subdivides edges when scales differ).
- `derived`: `{sample, name, expr, scale}`. Like gates, each belongs to one file. `expr` is stored with `[$PnN]` references (labels typed in the dialog are rewritten on save); `scale` is `'lin' | 'log'`, the default axis scale for it. Order matters: a derived parameter may only reference measured ones and derived ones earlier in its sample's list, so there are no cycles.
- `nextPlot`, `nextGate`: id counters. Workspace format version is `v: 2`; `init()` migrates v1 (gates without `sample`) by giving every file in the tree a copy.

Runtime only:

- `samples`: `Map(path → {state:'loading'|'ok'|'error', path, n, params, cols, pidx, kv, tc, masks, counts})`. `cols` is one `Float32Array` per parameter; `tc` caches transformed columns per scale; `masks` / `counts` cache per-gate membership (`Uint8Array`) and are invalidated by `invalidate(gate)` for that gate and its descendants. At most 60 samples are kept (`evict`).
- `sel` is the selected **gate object** (not an id). `applyMode` is `{src, checked:Set}` while choosing Apply gating targets. `draw` and `drag` hold in-progress pointer interactions.

## Code map (`app.js`, top to bottom)

- Scales: `T` (forward) and `INV`; `fwd(s, pi, sc)` picks the forward function per parameter, because derived parameters use `DLOG` (log floored at 1e-6, so ratios below 1 show). Log otherwise floors at 1 so non-positive events sit on the axis edge where a gate can still include them. Biex is `asinh(v/150)/ln10`, not true logicle.
- `parseFCS`: handles F, D and I data types, both byte orders, doubled-delimiter escapes, `$PnE` log amplification for integer data. Only the Attune float files have been tested.
- `sampleOf` (lazy fetch + parse, then `syncDerived`), `tcol`, `autoRange` (ignores non-finite values).
- Derived parameters: `parseFormula` (tokens, recursive descent to RPN, plain-language errors), `evalFormula` (column-wise on Float32Array), `syncDerived(s)` (truncates a loaded sample to its `nBase` measured parameters, appends derived columns, rebuilds `pidx`, clears `tc`/masks/counts, records per-parameter errors in `s.derr`), `derivedChanged(path, names)`.
- Gates: `gatesOf`, `gate`, `descendants`, `invalidate`, `maskFor`, `countOf`, `computeMask`, `shownGates(plot)` (gates of the plot's sample whose parent is the plot's population and whose parameters match the plot's axes in the same order).
- Coordinates: `u2p` / `p2u` (plot scale units ↔ canvas px), `g2p` / `p2g` (gate units ↔ px, converting scale when they differ), `defPts` / `setDef` (points that define a gate, used for moving), `handles` / `setHandle` (resize handles).
- `gateChanged`, `deleteGate`, `mergePlan`, `applyGating(src, modes)`, `chooseModes`, `askMode` (the `#applyDlg` dialog).
- Drawing: `renderBase` (events + axes on the `base` canvas; density = counts per device pixel, 3-pass box blur, log colour map `LUT`), `renderOverlay` (gates, labels, handles, in-progress shape on the `ov` canvas), `ticks`, `drawAxes`.
- `refresh(base)`: the only way to redraw. `refresh()` redraws overlays and the Populations panel; `refresh([plotIds])` or `refresh(true)` also redraws those plots' events. Batched in one `requestAnimationFrame`.
- Plot DOM: `makePlot`, `geom`, `axisButtons`, `findSpot`, `addPlot`, `defaultPlots`, `headers` (rebuilds every plot's sample and population menus; call it whenever gates, folders, the active sample or a plot's sample change).
- `axisPopover`: parameter list, Linear/Log/Biex, range, Auto.
- Pointer handling on the overlay canvas: `onDown`, `onMove`, `onUp`, `onDbl`, `hitGate`, `finishPolygon`, `newGate`, `commitGate`, `rename`, `setTool`.
- Side panels: `renderTree` (also builds `fileOrder` / `fileInfo` and the checkbox mode; `applyMode.kind` is `'gates'` or `'param'`, and in param mode `applyMode.info` maps each file to `''` if eligible or the reason it is not), `setActive`, `addFolder`, `removeFolder`, `renderPops`, `markGated`; Parameters panel `renderPars` (rebuilt only when its inputs change, via `renderParsIfChanged`), `derivDialog`, `deleteDerived` (refuses while gates or other derived parameters use it), `renameParamRefs`, `startApplyParam` (fetches `/api/params` for unloaded files), `applyParam`.
- Kinetics view (`view` is `'plots'` or `'kin'`; `setView` swaps `#plotsPane` and `#kinView`): settings in `S.kin` (saved; `kcfg()` fills defaults that adapt to the folder), `pairOf` (_kinetics -> _baseline in the same folder), `maskUsing` (a population of one file's gates applied to another file, used when the baseline file has no gates), `colFor` (computes a derived parameter on a file that lacks it, from the kinetics file's formula), `kinRow` (all statistics for one sample; returns `{why}` when it cannot), Selected / Unselected panels (`S.kin.sel` selected paths, default none; only those are loaded and computed; `S.kin.hide` hidden result columns; runtime ticks in `kinTick`, updated in place by `kinTicksUI` because rebuilding rows swallows double-clicks; `kinMove`, `allBox`, `rowBox`, `kinColMenu`), `runKin` (debounced via `scheduleKin`, called from `refresh` while the view is open, so sample loads and gate edits recompute it), `kinForm`, `renderKin`, `drawKin`, `exportKin` (CSV with a UTF-8 BOM). `computeMask(s, g, par)` takes an optional parent mask for `maskUsing`.
- Tools menu (`#toolsBtn`/`#toolsMenu`, next to Save): `hidePre` (display-only prefixes in `S.hidePrefixes`, applied inside `shortName`, so `baseName` and the tree pick them up; `namesChanged` redraws), `suggestPrefixes`, `prefixDialog`; repeated-prefix prompt `repeatedPrefixes` / `offerPrefixes` (after `addFolder` and after opening an analysis; uses names as currently shown; `S.prefixDeclined` remembers Keep showing it; when nothing new is found, `knownPrefixNote` puts a status message saying the shared prefix is already hidden or was declined, because the user expects to hear that the repetition was noticed), grouping rules (shared by Kinetics and Experiments) `GROUP_RULES0`, `groupRules()` (`S.kin.groups.rules`), `ruleRe` (rule kinds `first`, `unit`, `start`, `regex`), `extractKeys(name, rules)` (sequential, each match replaced by `_`; `_rest` is the left over), `groupCmp` (concentrations by amount, else natural order), `groupDialog`. Experiments grouping: `S.treeGroupBy`, `#treeGroup`; `renderTree` puts a folder's files into virtual nodes `{virtual: true, path: '<dir>/#<value>', files}` (the path is only a collapse key), rendered by the same `node()` so Apply gating's folder checkbox works on them; `fileOrder` follows the displayed order. Kinetics uses them via `S.kin.groupBy`, `kinGroups`, `kinCols()` (property columns `g:<name>` before the result columns) and `kinVal`. The user's names (2026-12) look like `Specimen_001_mPGV19_36gA3C3wglPGV19IgG_5nM`; positions are not consistent, which is why rules are sequential and position-free.
- Save and open: `wsData()` (the persisted workspace, also used by `save`), `mapPaths(w, f)` (rewrites every stored path: folders, collapsed, active, gate/derived/plot samples, `kin.folder`; extend it when adding a new path field), `rerooter`, `saveDialog` (session JSON downloaded from a Blob; zip via `/api/package`), `openDialog` (zip -> `/api/unpack`, `@pkg/` -> dest; JSON -> asks for folders that `/api/ls` cannot find), then `/api/backup`, `PUT /api/workspace` and a page reload. `opening` stops a pending autosave from overwriting the opened workspace.
- Layout: the top bar (`#bar`) has the brand, Open/Save (`.ib` icon buttons with inline SVG `.ic`; no icon font or CDN) and the view switch. `#plotsPane` = `#plotBar` (gate tools `#tools`, the `+` menu `#addBtn`/`#addMenu` with `#addDot`/`#addHist`, the tool hint `#toolHint` from `TOOL_HINT`) + `#gridWrap`; `setView` swaps `#plotsPane` and `#kinView`.
- Folder dialog (`browse`), toolbar, keyboard shortcuts (V/P/R/E tools, Esc, Delete, Up/Down to step through samples), `save` (debounced 500 ms), `init`.

## Behaviours worth knowing before you change them

- Display names strip the folder name prefix from file names (`260710_RAMOS_AD_unstim_kinetics.fcs` in folder `260710_RAMOS_AD` shows as `unstim_kinetics`).
- If a plot's population does not exist in the sample it is showing, the plot says so rather than falling back to All Events.
- Apply gating asks per target (decided by the user 2026-12-14): for each ticked sample that has gates the source lacks (`mergePlan(src, t).extras`) or matched gates that differ from the source's (`.changed`, which both modes overwrite), a dialog offers Replace / Merge / Skip this sample / Cancel, with a "Do the same for the remaining" checkbox. Targets with neither are merged silently (nothing of theirs is lost). The user expects the prompt when re-applying an edited gate, so do not narrow this back to extras only. Merge matches target gates to source gates by id, else by name under the same matched parent, re-ids name-matched gates to the source id (re-pointing children and plots), and keeps unmatched gates. Cancel and Esc apply nothing and keep the ticks. Copies are independent afterwards.
- `askMode` resolves Esc through the dialog's `cancel` event, not `close`: `close` is queued and would land on the next prompt.
- New gate names are the lowest unused `Pn` within the sample.
- Double-click inside a gate opens a new plot of that population; double-click a gate label or a Populations row renames.
- Deleting a gate deletes its descendants and moves plots that showed them up to the parent.
- Gates of a removed folder stay in the workspace file (harmless, and they come back if the folder is re-added).

## Known gaps and candidate next steps

Offered to the user, not yet requested. The first two were suggested as most useful for their kinetics files; they had not chosen when the handoff happened.

1. ~~Derived ratio parameter~~ done 2026-12-14 (Parameters panel). Possible follow-ups: functions such as log/sqrt in formulas, applying a parameter together with the derived ones it depends on, warning when Apply gating copies gates on a derived parameter a target lacks.
2. Statistics: the Kinetics view (2026-12-14) covers median-over-time statistics with CSV export. Still open: a general per-population statistics table (count, % parent, median / MFI of any parameter) across samples.
3. Compensation from `$SPILLOVER`.
4. Rotatable ellipses; quadrant gates.
5. Overlaying several samples in one histogram.
6. Per-plot dot size (baseline files have only about 1,000 events and look sparse).
7. Wheel zoom / drag pan on axes; true logicle scale.
8. Import of FlowJo `.wsp` gates (a workspace file sits in `~/flow`).

Smaller rough edges: no hover cursor feedback over gates or handles; axis-swapped plots do not show a gate drawn with the axes the other way round; the Populations panel is rebuilt on every frame during a drag; no undo.

## How to test

There is no test suite in the repo yet. The approach that worked: start the server, drive the page with Playwright (Chromium), and call the page's own globals from `page.evaluate` (`S`, `samples`, `gatesOf`, `countOf`, `addFolder('/path')`, `renderBase`). Check gate counts against an independent calculation, for example numpy reading the float32 block at offset 8192 with shape `(-1, 21)` for these Attune files. Adding a small scripted smoke test along those lines to the repo would be a good early step. You, unlike the previous session, can also just open the page on riga and try it.

## Working conventions

- UI text is plain sentence case; no emoji; errors say what happened and what to do.
- Font: Open Sans (chosen by the user 2026-12-14; installed system-wide on riga by the UW font package, so nothing is bundled), falling back to system-ui. Canvas text sets it explicitly in `ctx.font`.
- Keep `README.md` in step with behaviour changes; it is what the user reads.
- Do not touch `~/flow` contents or the other apps under `~/Code`.
