# WaveCrux: Waveform Analysis for RTL

**The waveform is not the hard part. Working out what the waveform means is.**

WaveCrux puts a full debug-analysis layer in a VSCode tab: nine protocol
decoders with a transaction table, X-trace to find where an unknown came from,
waveform diff across two runs, FSM state views, and switching-activity
analysis. Then it connects that tab to the rest of your toolchain, including
the tools that are not running inside your editor.

Open a `.vcd`, `.fst`, `.ghw`, `.lxt` or `.lxt2` and it opens here, in an
editor tab, beside the RTL that produced it.

- **Registries:** [Marketplace](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.wavecrux)
  · [Open VSX](https://open-vsx.org/extension/ferrite-engineering/wavecrux) (Cursor, Windsurf, VSCodium, Theia)
- **License:** Apache-2.0 · **Home:** [wavecrux.app](https://wavecrux.app/)

---

## The analysis layer

Everything below ships in the extension. No account, no key, no separate
download: it is the WaveCrux open-core build, embedded.

| | |
|---|---|
| **Protocol decoders** | Nine, decoding into a transaction table rather than a squashed bus row: SPI, I²C, UART, AXI4-Lite, APB, AHB-Lite, Wishbone, SPI-Flash (stacked on SPI), and a RISC-V instruction-trace decoder. |
| **X-trace** | Walk an `x` backwards to the driver that produced it, instead of scrolling until you spot the transition. |
| **Waveform diff** | Two runs side by side, with the divergence found for you. "It passed yesterday" becomes a timestamp. |
| **FSM state visualization** | State encodings rendered as states, and the transition you did not expect made visible. |
| **Switching activity** | Which nets are actually toggling, and how much: the input to a power conversation, or to finding a runaway clock. |
| **Multi-signal pattern search** | Search for a *condition across several signals*, not one value on one signal. |
| **cocotb log correlation** | Line up a cocotb run's log against the trace it produced. |
| **GTKWave `.gtkw` import** | Bring your existing saved sessions across. Signal order, groups, and radices survive the move. |

Rendering, navigation, formatting and netlist search are table stakes and are
built on [wellen](https://github.com/ekiwi/wellen) compiled to WebAssembly,
the same parsing engine several other open-source viewers use. We are not
claiming to draw a nicer square wave. The claim is everything above.

## Built for the editor, not merely hosted in it

- **Real editor integration.** A `CustomReadonlyEditorProvider`, so waveforms
  are tabs: they split, they go to a second editor group, they restore with
  the window, and `workbench.editorAssociations` works on them.
- **Live theme bridge.** The viewer follows your VSCode theme (light, dark and
  high-contrast) with a WCAG contrast floor enforced on signal colors, so a
  high-contrast theme does not produce an unreadable trace.
- **Large files stream.** Bytes reach the viewer in 4 MiB chunks rather than as
  one allocation, with a 256 MiB ceiling. Cold start measured at 246–406 ms.
- **Remote SSH reads the dump where it lies.** On a Linux x86-64 host with
  glibc 2.28 or newer (RHEL 8 onwards), VS Code installs the Linux build of the
  extension, which carries a reader that runs on that host. VCD, FST and GHW
  files are read there and only what the viewer draws crosses the connection,
  so the 256 MiB ceiling does not apply to them. The same goes for WSL, dev
  containers and VS Code on a Linux desktop.
- **RTL value annotation:** *the feature that is better here than on the
  desktop.* Turn it on and signal values from the waveform render as inline
  decorations in your own Verilog/VHDL, following the waveform cursor. The
  desktop app needs a second pane for this; in an editor, your source is
  already open at the line you are reading. Only stems-exact name matches are
  annotated and an ambiguous name is shown as *ambiguous* rather than guessed.
  Off until you opt in (`edacrux.rtlAnnotation.enabled`).
- **Generate RTL Stems, in the editor.** Annotation reads a `.stems` file.
  **EDACrux: Generate RTL Stems** opens WaveCrux's generator in the waveform
  tab: pick HDL files or a folder in VS Code's own dialog, and save the result
  where you choose (the workspace folder by default). It works on Remote WSL,
  SSH and containers, because VS Code reads and writes the files. WaveCrux
  then says how many of the stems paths match the open waveform and names one
  that does not, so a scope your simulator added (Icarus's `$ivl_for_loop0`,
  or a testbench prefix) shows up at once instead of as missing annotations.

## Connected to tools that are not in your editor

WaveCrux, LintCrux, SimCrux and NetCrux speak **CXP**, a cross-process peer
protocol. That is the part an in-editor extension API cannot do: CXP reaches
the desktop applications, on the same machine, over loopback, so a running
NetCrux or LintCrux desktop session is a peer of this window.

Your VSCode window is **one** CXP peer no matter how many of the four
extensions you install: one identity, one manifest, one heartbeat, capabilities
composed from whatever is installed. A peer that asks this window to open a
source location gets the file opened at the right line.

Install the [**EDACrux Suite**](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.edacrux)
pack to get all four at once.

## Getting started

1. Open any `.vcd`, `.fst`, `.ghw`, `.lxt` or `.lxt2` file in the explorer.
2. It opens in a WaveCrux tab. Add signals from the hierarchy and navigate.
   (If your editor opens a `.vcd` as plain text instead, see
   [Default editor for `.vcd`](#default-editor-for-vcd).)
3. Optional: run **EDACrux: Generate RTL Stems** with a waveform tab open to
   index your sources, then **EDACrux: Toggle RTL Value Annotation** with a
   Verilog or VHDL file open to see cursor values inline in your source.

## Default editor for `.vcd`

WaveCrux claims `.vcd` with default priority, which VSCode honors. Some VSCode
forks that install from Open VSX open `.vcd` in the plain text editor anyway and
list WaveCrux only under **Reopen Editor With...**. When that happens WaveCrux
asks **once** whether to make it the default for `*.vcd`. Say yes and it writes
`workbench.editorAssociations` in your user settings and reopens the tab; say no
or dismiss the message and it never asks again. Where the default already works
the question never appears, and an existing association for `.vcd` is left
alone. You can always change it later in `workbench.editorAssociations`.

## Language ids

RTL annotation needs the editor to know a file is Verilog, SystemVerilog or
VHDL. A fresh editor with no HDL language extension calls `.v` and `.sv` Plain
Text, so this extension registers those three language ids for `.v` `.vh` `.sv`
`.svh` `.vhd` `.vhdl`, and nothing else (no grammar, no highlighting). An HDL
language extension you install keeps providing the highlighting; VSCode merges
the registrations by id. If another extension also claims `.v`, choose with
`files.associations`.

## Selecting a signal, inside one window

Selecting a signal in a waveform tab reveals its declaration in the editor when
`edacrux.crossProbe.followWaveformSelection` is on. It is off by default, so
nothing happens in the editor when you click. The other EDACrux extensions in
the same window do not receive waveform selections: the window is one CXP peer,
and a selection goes to a peer in another application only when you send it,
from the Cross-Probe panel or with **EDACrux: Send Selection to Crux App**. The
WaveCrux output channel says this once per session when a selection is not
followed.

## Opening a link to a waveform

A `wavecrux://open?file=<path>&signal=<name>&t=<time>` link (the link the
WaveCrux desktop app opens, and the one a CI log, a report or a coding agent
writes) opens here too, in three ways:

- `vscode://ferrite-engineering.wavecrux/open?…` with the same query opens in
  VS Code. VS Code asks first whether WaveCrux may open the link.
- **EDACrux: Open WaveCrux Link...** takes either form, pasted.
- A `wavecrux://` link printed in a terminal is clickable.

The file opens in the waveform editor (or its tab comes forward), the signal is
added and selected, and the cursor goes to the time. The file must be a full
local path to a `.vcd`, `.fst`, `.ghw`, `.lxt` or `.lxt2` file; anything else
is refused with the reason, and nothing is opened in its place. A file that is
not open in this window is opened only after you confirm it. A link with a
time but no signal moves the cursor there and selects nothing.

## Times and signal names in the terminal

While a waveform is open, a simulator's log in the terminal links into it:

- A time (`@ 50000`, `50,000 ns`, `12.5us`, `3 ps`) moves the cursor there,
  with or without a signal selected. Seconds and milliseconds count only after an `@`. A bare `@` number is read in
  the waveform's own timescale, so a log printed in a different time unit (a
  UVM log in ns over a dump in ps) needs the unit written out.
- A signal name (`top.u_core.alu.result`) adds the signal to the waveform and
  selects it. A scope name (`top.u_core`) shows the scope in the signal tree,
  selected, and adds nothing. Only names the open waveform holds are links, so
  ordinary dotted text stays plain, in every waveform format.
- The timestamp that heads a cocotb log line is a time in every form the
  desktop app reads, a bare tick count and `ms` or `s` included.

With several waveforms open, the one you used last is the one that moves. With
none open, nothing in the terminal is a link.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `edacrux.rtlAnnotation.enabled` | `false` | Inline signal values in Verilog/VHDL source, following the waveform cursor |
| `edacrux.crossProbe.revealSelection` | `true` | Bring the matching tab forward when a connected Crux app announces a selection |
| `edacrux.crossProbe.openSourceFocusesEditor` | `true` | Move the cursor into the editor when a peer asks to open a source location |
| `edacrux.crossProbe.followWaveformSelection` | `false` | Reveal a signal's RTL declaration in the editor when you select it in a waveform tab in this window |

## Colors

The annotations take their color from your theme and stay muted by default.
Each has its own color id, so a theme can style it, and you can raise the
contrast (for a projector or a screen recording, say) in
`workbench.colorCustomizations` without recoloring CodeLenses:

| Color id | Default | Used for |
|---|---|---|
| `edacrux.rtlAnnotationForeground` | `editorCodeLens.foreground` | A signal value at the end of a source line |
| `edacrux.rtlAnnotationAmbiguousForeground` | `editorWarning.foreground` | A name that matches more than one signal |

```jsonc
"workbench.colorCustomizations": {
  "edacrux.rtlAnnotationForeground": "#4fc1ff"
}
```

## Commands

| Command | Id |
|---|---|
| Open Waveform Panel | `wavecrux.openPanel` |
| Open WaveCrux Link... | `wavecrux.openLink` |
| Generate RTL Stems... | `wavecrux.generateRtlStems` |
| Toggle RTL Value Annotation | `edacrux.toggleRtlAnnotation` |
| Send Selection to Crux App | `edacrux.sendSelectionToPeer` |
| Highlight Selection in Crux App | `edacrux.highlightSelectionInPeer` |
| Open Capabilities Panel | `edacrux.openCapabilitiesPanel` |

Send and Highlight take the identifier under your cursor to a running Crux app: one connected app is sent to directly, several are offered in a quick pick.

Six more commands (`wavecrux.openDocument` and the rest) are for other extensions and are hidden from the Command Palette: see [For extension authors](#for-extension-authors).

## For extension authors

Another extension can drive the WaveCrux viewer: open a waveform, add and
remove signals, move either cursor, read values, put a saved list of signals
back, and hear what the user selects. The API is the extension's exports and
nine commands. Version 1; it only grows (a field or a
method is added, never removed or changed in meaning), so test for an
operation with `typeof viewer.<name> === 'function'`.

```ts
const wavecrux = vscode.extensions.getExtension('ferrite-engineering.wavecrux');
const viewer = (await wavecrux?.activate())?.viewer;
if (viewer !== undefined) {
  const opened = await viewer.openDocument({ uri: vscode.Uri.file('/work/run/dump.vcd') });
  if (opened.outcome === 'loaded') {
    await viewer.addSignals({ paths: ['top.u_core.pc'] });
    await viewer.setCursor({ time: '1500ns' });
    const read = await viewer.getValuesAtCursor({ paths: ['top.u_core.pc'] });
    if (read.outcome === 'answered') console.log(read.values['top.u_core.pc']);
  }
  context.subscriptions.push(
    viewer.onDidChangeSelection((event) => console.log(event.uri.toString(), event.elements)),
  );
}
```

The same calls are commands: `await vscode.commands.executeCommand('wavecrux.addSignals', { paths: ['top.u_core.pc'] })`
returns what `viewer.addSignals` returns. Use the exports to receive events;
use the commands to call from another extension host as well (an extension on
your machine driving a Remote SSH window), since VS Code routes a command
between hosts and the exports reach only the host WaveCrux runs in (beside
the workspace, so on the remote machine in a Remote SSH window).

Rules every call follows:

- **It never throws.** It answers with an `outcome`. A bad argument is
  `invalid-argument` with a `detail` saying why.
- **Which waveform:** pass `uri` (a `Uri`, a URI string or an absolute path),
  or leave it out to act on the waveform used last (the last active tab, or
  before any was active the last one opened). A `uri` that names no open
  waveform is `no-document`. Only `openDocument` opens a file. From another
  extension host pass a `Uri`, which VS Code translates between the hosts; a
  `vscode-remote://` URI written as a string is not translated, so it is
  `invalid-argument`.
- **It waits for the waveform** to finish opening first (`load-failed` when
  its tab shows why it could not, `not-answered` when it took too long), and
  says so before anything else.
- **At most 256 paths** per call (4096 names in a `loadViewerState`). Names
  are full, dot separated (`top.u_core.pc`).

| Export | Command | What it does | Desktop WCP equivalent |
|---|---|---|---|
| `openDocument({ uri, preserveFocus? })` | `wavecrux.openDocument` | Opens the file in the WaveCrux editor (its tab comes forward when open) and answers `loaded`, `load-failed` or `not-answered`. Focus stays where it is unless `preserveFocus: false`. | `load` |
| `getOpenDocuments()` | `wavecrux.getOpenDocuments` | `{ documents, lastActiveDocument }`. | `wavecrux.getState` (`tabs`) |
| `addSignals({ uri?, paths, scope? })` | `wavecrux.addSignals` | Adds each signal, selects it and brings it into view; per path `shown`, `not-found` or `not-answered`. With `scope: true` each path is a scope and every variable beneath it, at any depth, is added. | `add_items`, `focus_item` |
| `setCursor({ uri?, time, signal?, which? })` | `wavecrux.setCursor` | Moves the primary cursor, through `signal` when you give one, or with `which: 'secondary'` the secondary cursor: `placed`, `placed-elsewhere` (with the viewer's reason), `signal-not-found` or `not-answered`. | `set_cursor` (`cursor: "secondary"`) |
| `getValuesAtCursor({ uri?, paths })` | `wavecrux.getValuesAtCursor` | `answered`, with `values` (formatted as the viewer shows them) at the cursor as it is when you call, for the paths that have one, and `cursorLabel`; `not-answered` when the viewer did not answer. | `wavecrux.getValueAt` |
| `getViewerState({ uri? })` | `wavecrux.getViewerState` | `{ uri, fileName, format, loaded, selectedSignal?, cursor?, displayedSignals? }`, or `undefined` for no waveform. | `wavecrux.getState`, `get_item_list` |
| `removeSignals({ uri?, paths })` | `wavecrux.removeSignals` | Removes every row showing each path; per path `removed` (with how many `rows`) or `not-shown`. | `get_item_list`, `remove_items` |
| `getValuesAtTime({ uri?, time, paths })` | `wavecrux.getValuesAtTime` | `answered`, with `values` as the dump stores them (bits, most significant first) at `time`, the `time` in ticks, and the paths it does not hold in `notFound`. | `wavecrux.getValueAt` |
| `loadViewerState({ uri?, state })` | `wavecrux.loadViewerState` | Replaces the displayed signals with `state.displayedSignals`, in order, and places the primary cursor at `state.cursor.time` when it is given: per name `shown` or `not-found`, and the cursor's outcome. A state `getViewerState` returned will do. | `clear`, `add_items`, `set_cursor` |
| `onDidChangeSelection(listener)` | | The user selected in a waveform tab: `{ uri, elements, source: 'viewer' }`. The viewer does not announce a cleared selection. | |
| `onDidMoveCursor(listener)` | | The viewer reported a new primary cursor time: `{ uri, time, source: 'viewer' }`. The user moved the cursor, or it is the tab's first report of where the cursor is (its first, and its first after a `setCursor`). | |
| `onDidOpenDocument(listener)`, `onDidCloseDocument(listener)` | | A waveform finished opening, or its tab closed: `{ uri }`. | |
| `onDidAddSignal(listener)`, `onDidRemoveSignal(listener)` | | Signals were added to or removed from the viewer, by anyone (the user, a link, this API): `{ uri, paths, count }`. A reorder or a rename is not reported. | |

Details that matter:

- **Exact names.** For a `.vcd` the extension reads the dump's own names, so
  a name the dump does not hold is `not-found` and `exact` is `true` on every
  result. For `.fst`, `.ghw` and `.lxt` the viewer resolves the name: it tries
  the exact name first and then a signal with the same last segment (so a
  netlist name finds a testbench-rooted signal), and `exact` is `false` to
  say so. A scope is matched by its exact name.
- **The cursor** moves on its own, leaving the selection as it is. Give
  `signal` to place it through that signal, which is then added, selected
  and brought into view too. The secondary cursor takes no `signal`.
  `needs-signal` is no longer answered.
- **Times** use the `wavecrux://` link grammar: whole ticks of the dump's
  timescale (`50000`) or a number with fs, ps, ns, us, µs, ms or s (`50ns`,
  `1.5us`). `onDidMoveCursor` reports ticks, which `setCursor` takes back.
- **Selection and cursor events report the user**, in the tab, while the
  viewer's **Broadcast selection automatically** setting is on (the default).
  A selection or cursor move your own call made is reported by that call's
  result, not by an event (the one exception is the tab's first cursor report
  after a `setCursor`, as the table says); a marker placement is not a
  selection. `onDidAddSignal` and `onDidRemoveSignal` report every change to
  the displayed list, your own `addSignals`, `removeSignals` and
  `loadViewerState` calls included.
- **Values are read fresh.** Each `getValuesAtCursor` asks the viewer again,
  so a read after `setCursor`, or in an `onDidMoveCursor` listener, sees the
  cursor where it is now. Reads on one tab run one at a time.
  `getValuesAtTime` takes exact names only (no last-segment match) and
  gives the stored bits, not the viewer's formatting.
- **The displayed list** in `getViewerState` is as of the last signal added
  or removed, in display order, one entry per row. It is absent until the
  viewer first reports it and while more than 4096 rows are shown.
- **A large waveform in a background tab.** To save memory, the viewer in a
  tab holding a waveform over 64 MiB is unloaded while the tab is hidden, and
  loads again, with its cursor at the start and nothing selected, when the
  tab is shown. Meanwhile `getViewerState` answers `loaded: false` with no
  `selectedSignal`, `cursor` or `displayedSignals`. A call that acts on the
  waveform brings the tab forward (focus stays where it is) and answers once
  it has loaded again; `onDidOpenDocument` is not reported a second time. A
  tab opened through the extension's bundled backend is not unloaded while
  its backend is running; if the backend stops, the tab is unloaded when
  hidden like any other.
- **An older viewer.** `removeSignals`, `getValuesAtTime`,
  `loadViewerState` and a cursor with no signal run the viewer's own WCP
  commands over the panel's bridge. A viewer from before that answers
  `not-answered` with a `detail` saying so.

### From VaporView's API

Extensions written against VaporView's API map onto this one as follows.
WaveCrux does not register VaporView's `waveformViewer.*` commands: VS Code
allows one registration per command id, so two viewers cannot both answer
them.

| VaporView | WaveCrux | Notes |
|---|---|---|
| `vaporview.openFile { uri }` | `wavecrux.openDocument { uri }` | `loadAll` and `maxSignals` are not taken; add a scope with `wavecrux.addSignals` |
| `waveformViewer.addVariable { instancePath }` | `wavecrux.addSignals { paths: [instancePath] }` | the signal is also selected |
| `waveformViewer.addVariable { scopePath, name }` | `wavecrux.addSignals { paths: [scopePath + '.' + name] }` | |
| `waveformViewer.addVariable { instancePath, recursive: true }` on a scope | `wavecrux.addSignals { paths: [instancePath], scope: true }` | always recursive |
| `waveformViewer.revealVariableInNetlistView` | `wavecrux.addSignals` | brings the signal into view and selects it, adding it if it is not shown |
| `waveformViewer.removeVariable { instancePath }` | `wavecrux.removeSignals { paths: [instancePath] }` | removes every row showing it |
| `waveformViewer.setMarker { time, units }` | `wavecrux.setCursor { time: time + units }` | the main marker |
| `waveformViewer.setMarker { time, units, markerType: 1 }` | `wavecrux.setCursor { time: time + units, which: 'secondary' }` | the alt marker |
| `waveformViewer.getOpenDocuments` | `wavecrux.getOpenDocuments` | same shape |
| `waveformViewer.getViewerState` | `wavecrux.getViewerState` | file, loaded, selected signal, cursor and `displayedSignals` |
| `waveformViewer.getValuesAtTime { time, instancePaths }` | `wavecrux.getValuesAtTime { time, paths }` | one value per path, as the dump stores it; `wavecrux.getValuesAtCursor` reads at the cursor, formatted as the viewer shows it |
| `loadViewerState` | `wavecrux.loadViewerState { state }` | takes `{ displayedSignals, cursor? }` as `getViewerState` returns it, not VaporView's saved file |
| `onDidSelectSignal` | `viewer.onDidChangeSelection` | the user's selections |
| `onDidSetMarker` | `viewer.onDidMoveCursor` | the cursor time the tab reports, in ticks |
| `onDidAddVariable`, `onDidRemoveVariable` | `viewer.onDidAddSignal`, `viewer.onDidRemoveSignal` | one event per change, with every path it added or removed |
| `addSignalValueLink`, `netlistId`, `msb`/`lsb` | none | not in version 1 |

## What this extension does not do

- **FSDB is refused, with an explanation.** `.fsdb` requires Synopsys libraries
  that cannot be redistributed. The extension tells you that instead of failing
  obscurely.
- **NetCrux → waveform highlight is not wired yet.** WaveCrux's surface
  advertises *no* highlight capability rather than accepting the request and
  dropping it. When the webview command lands, the capability is advertised in
  the same change.
- **Restricted workspaces.** It runs with limited support in a folder you
  have not trusted. Waveforms open, decode and cross-probe normally: the
  extension only reads the files you open or pick, writes only a stems file
  you save, and never runs a program. One
  setting is held back: a workspace value for `edacrux.rtlAnnotation.enabled`
  is ignored, because an untrusted folder should not put text into your
  source. Switch it on in your own user settings, or trust the folder.
- **Pro and Enterprise features are not bundled.** No AI debug advisor, no SV
  assertion visualization, no collaborative viewing, no Stage Pro custom widget
  SDK. Those live in [WaveCrux Desktop](https://wavecrux.app/) and are linked,
  never quietly disabled here.
- **The desktop app is still the deeper tool** for multi-tab workspaces, the
  Stage instrument panel, interactive VCD over a pipe, and the WCP remote
  control API.

## Telemetry

Off unless *you* have VSCode telemetry on. The extension checks
`vscode.env.isTelemetryEnabled` at send time, not once at startup, so turning
telemetry off in VSCode turns it off here immediately.

## Localization

English, 简体中文, 日本語 and 한국어. Hand-translated, commands and settings
included.

---

## The rest of the suite

| Extension | What it is for |
|---|---|
| [LintCrux](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.lintcrux) | RTL lint results as Problems-panel diagnostics, with waivers filed from a quick fix |
| [SimCrux](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.simcrux) | RTL regressions in the Test Explorer; a failing proof's counterexample opens in a waveform tab beside it |
| [NetCrux](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.netcrux) | "What drives this signal?" on a selection, resolved through the stems index |
| [EDACrux Suite](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.edacrux) | All four, installed together |

Built by Ferrite Engineering. Apache-2.0. [edacrux.app](https://edacrux.app/)
