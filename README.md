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
- To compare samples side by side, pick a specific file in a plot's sample menu. That plot stays on that file.
- **+ Dot plot / + Histogram** add plots. Drag a plot by its header, resize from the bottom-right corner.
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
