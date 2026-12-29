# FlowGrid

A browser-based flow cytometry viewer with linked plots on one grid: draw a gate on one plot and every plot that shows that population updates as you drag.

## Run

    bash ~/Code/flowgrid/flowgrid.sh start

Then open http://127.0.0.1:8790 in a browser on the same machine. The server runs in the background, detached from the terminal, so you can close the terminal. Python 3.7+ is the only requirement; nothing needs installing.

    bash ~/Code/flowgrid/flowgrid.sh status     # is it running?
    bash ~/Code/flowgrid/flowgrid.sh stop
    bash ~/Code/flowgrid/flowgrid.sh restart    # after server.py changes
    bash ~/Code/flowgrid/flowgrid.sh logs       # ~/.flowgrid/server.log

Changes to files in `static/` only need a browser reload.

Port 8790 was chosen to stay clear of the other apps on riga (5000-5003, 8765, 8770). To use another: `FLOWGRID_PORT=9000 bash flowgrid.sh start`. `FLOWGRID_HOST=0.0.0.0` exposes it to the network; anyone who can reach that address can then list folders and read .fcs files.

From another computer, forward the port first:

    ssh -L 8790:127.0.0.1:8790 riga

To run it in the foreground instead (stops when the terminal closes): `python3 server.py`.

### Start at login

The background start above does not come back after a reboot. For that, use the systemd user unit instead of `flowgrid.sh` (not both, they would compete for the port):

    bash ~/Code/flowgrid/flowgrid.sh stop
    mkdir -p ~/.config/systemd/user
    cp ~/Code/flowgrid/flowgrid.service ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now flowgrid

It then restarts on failure and starts when you log in. `journalctl --user -u flowgrid` shows its log. To start at boot without logging in, also run `loginctl enable-linger $USER`.

## Use

- **+ Folder** imports a folder by path, including subfolders. Add as many as you like; the × on a folder row removes it. Each .fcs file is one sample.
- Click a sample (or use the up/down arrow keys) to make it active. Every plot set to "(active)" switches to it.
- Gates belong to the FCS file they were drawn on. A dot after a sample's name means it has gates.
- **Apply gating…** (Populations panel) copies the active sample's gates to other samples: tick samples or whole folders in the Experiments panel, then Apply. If a ticked sample would lose something (it has gates the active sample does not, or a shared gate such as P2 that differs from the active sample's), FlowGrid asks what to do with it: **Replace** (it gets exactly the active sample's gates), **Merge** (its own gates are kept; gates it shares with the active sample are updated, matched by earlier copy or by name under the same parent), **Skip this sample**, or **Cancel** (nothing is applied; your ticks stay). Tick "Do the same for the remaining samples" to answer once for the rest. Samples with no gates, or with gates identical to the active sample's, are updated without asking. Each copy is independent afterwards, so you can adjust it per sample.
- **Parameters panel** (below Populations) lists the active sample's measured parameters, with derived ones in their own group above them. **+** adds a derived parameter: give it a name and a formula using `+ - * /`, parentheses, numbers and parameters in square brackets, for example `[VL3-A] / [BL3-A]` (click a parameter in the dialog to insert it; stain names such as `[FuraRed bound-A]` also work). The dialog previews the values in the active sample. **Scale** (Linear or Log) is the axis scale used when you put the parameter on a plot; Log goes below 1, so it suits ratios. Click a derived parameter to edit or rename it; × deletes it, unless a gate or another derived parameter uses it. Division by zero gives no value, and those events sit at the axis edge.
- Derived parameters belong to one sample, like gates. **Apply…** on a derived parameter lets you tick other samples or folders to give them the same formula. Samples that lack a parameter the formula needs cannot be ticked and show what is missing. A ticked sample that already has a parameter of the same name gets the new formula.
- **Kinetics** (top bar, next to Plots; replaces the plot grid and its toolbar) summarises calcium flux and other time courses. Pick a parameter (usually a derived ratio), a population, and which samples (a folder, optionally only names containing some text). For each sample it takes the median of the parameter in time bins and divides by a baseline median **R0**, taken either from the paired `_baseline` file (`x_kinetics.fcs` → `x_baseline.fcs`) or from a time window at the start of the same file. Folders with `_kinetics`/`_baseline` pairs default to the first, others to a 0–30 s window. Samples are listed in two panels. **Unselected** shows names only; **Selected** samples are computed, drawn in the chart and listed with their results. Nothing is selected at first. Tick samples (the box in a panel's header ticks them all) and click **Add to Selected** or **Remove from Selected**, or double-click a sample to move it. **Columns** in the Selected panel shows or hides each result column. The selection and hidden columns are saved with the analysis; **Export CSV** saves the selected samples with every column. The results are:
- **Save…** (Ctrl+S) writes the analysis to a file in your browser's download folder. **Session only** is a small `.flowgrid.json` file: folders, gates, derived parameters, plots and Kinetics settings, with the .fcs files left where they are. **Session and data** is a `.zip` that also contains every .fcs file of the analysis's folders, for moving it to another computer or archiving it.
- **Open…** (Ctrl+O) loads either kind and replaces the current analysis; the current one is first backed up to `~/.flowgrid/backups/`. For a session file whose data folders have moved, FlowGrid asks where each one is now. For a `.zip`, it asks where to put the data (default `~/flowgrid-data/<name>`, which must be new or empty) and opens the analysis from there.
- **Tools** (the wrench next to Save):
  - **Hide name prefixes…** leaves text such as `Specimen_001_` out of sample names wherever they are shown (tree, plot headers, Kinetics, CSV sample column). Files are not renamed. **Suggest from loaded files** finds the prefix the files in each folder share. Saved with the analysis. When you add a folder (or open an analysis) whose file names all start with the same text, FlowGrid offers to hide it; if you choose **Keep showing it**, it does not ask about that text again. If the text is already hidden (or you chose to keep it), a message in the top bar says so instead of asking. The **+ Folder** dialog also says, while you browse, whether the files in a folder share such a prefix and whether it is already hidden, and it tells you when a folder is already loaded.
  - **Grouping rules…** (also **Rules…** next to Group by in Kinetics) finds properties in sample names. The default rules are: **Cell / condition** = the first keyword (before the first `_`); **Concentration** = a number followed by nM, pM or uM, wherever it is (also inside `50nM36gA3C3`); **Antigen** = what follows `36g` (an `_` right after it is skipped) up to the next `_`. Rules run from top to bottom and each takes its match out of the name before the next looks; text no rule takes is shown as Left over. You can rename, reorder, remove and add rules, including your own patterns (regular expressions; the value is the first group in parentheses), with a live preview of every sample. **Group by** in Kinetics then groups both sample panels by one property, each group with its own tick box, and the properties appear as columns in the Selected table (and the CSV).
- **Grouping in Experiments**: the menu next to the Experiments heading (**No grouping**, **By Cell / condition**, …) sorts the samples of each folder into virtual subfolders by a property found in their names with the grouping rules. They are not folders on disk. In Apply gating mode, ticking such a group ticks all its samples, so you can copy gates to one cell line at a time.
  - **Peak / R0**: the highest 3-bin moving average of the binned median in the analysis window, divided by R0. **Time to peak** counts from the start of the analysis window.
  - **Median / R0**: the median of all events in the analysis window over R0; less sensitive to noise than the peak.
  - **AUC**: the area of (binned median / R0 − 1) over the analysis window, in fold × seconds; captures sustained responses.
  - **% responders**: events in the analysis window above a threshold, either a percentile of the baseline or a multiple of R0. A percentile threshold is inflated by debris and dead cells in the baseline (the table shows **Threshold / R0**), so gate the population, or use a multiple of R0.
  - The analysis window defaults to the end of the baseline window (or the start of the file) through the end. A population is matched in each sample by gate, as Apply gating copies them; samples without it say so. **Export CSV** saves the table with the settings in its first line.
- To compare samples side by side, pick a specific file in a plot's sample menu. That plot stays on that file.
- The bar above the plots (Plots view only) holds the gate tools, shown as icons (pointer, polygon, rectangle, ellipse; hover for names and shortcuts) with a one-line hint for the current tool, and **+**, which adds a dot plot or a histogram. The top bar has Open and Save (folder and disk icons) and the Plots / Kinetics switch.
- Drag a plot by its header, resize it from the bottom-right corner.
- **Polygon (P), Rectangle (R), Ellipse (E)** draw gates. Polygon: click each point, double-click to close. On a histogram, any tool draws a range.
- **Pointer (V)**: click a gate to select it, drag it to move, drag the square handles to reshape. Delete removes it and its children.
- Double-click inside a gate to open a new plot of that population. Double-click a gate label, or a row in Populations, to rename.
- Click an axis label to change the parameter, switch Linear / Log / Biex, or set the range.

The workspace (folders, plots, gates) is saved automatically to `~/.flowgrid/workspace.json`.

## Notes

- Log axes floor at 1, so zero and negative events sit on the axis edge.
- Biex is an arcsinh scale with a cofactor of 150.
- Gates keep the scale they were drawn in. If you switch the axis scale afterwards, the gate outline is redrawn in the new scale and membership does not change.
- Compensation (`$SPILLOVER`) is not applied.
- Ellipses are axis-aligned.

## Files

- `flowgrid.sh`: start/stop the server in the background.
- `flowgrid.service`: optional systemd user unit.
- `server.py`: lists folders, serves .fcs files, stores the workspace.
- `static/app.js`: FCS parsing, gating and drawing, all in the browser.
