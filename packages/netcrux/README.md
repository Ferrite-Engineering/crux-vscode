# NetCrux — Netlist Driver Tracing

**See a Yosys netlist as a schematic without leaving the editor, and ask "what
drives this?" with the cursor already on the signal.**

Open a Yosys JSON netlist, or right-click your Verilog, SystemVerilog or VHDL
and let your own Yosys elaborate it, and NetCrux draws it as a schematic next to your RTL:
hierarchy, search, Cone View, and a click on any element to open its source line.
Too big for the preview, or you want the Pro features? One click hands it to the
NetCrux desktop app. Select an identifier in Verilog, SystemVerilog or VHDL, run
one command, and NetCrux resolves that name through the design's stems index and
highlights it in a running NetCrux schematic.

- **Registries:** [Marketplace](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.netcrux)
  · [Open VSX](https://open-vsx.org/extension/ferrite-engineering/netcrux) (Cursor, Windsurf, VSCodium, Theia)
- **Licence:** Apache-2.0 · **Home:** [netcrux.app](https://netcrux.app/)

---

## Schematic preview

Right-click a `.json` netlist (the file Yosys writes with `write_json`) in the
Explorer or on its tab and choose **Open Schematic Preview**. You can also
choose **Open With...** on the file and pick **NetCrux Schematic Preview**, or
use the preview button in the title bar of a netlist open as text.

It is never the default editor for `.json`: double-clicking a file still opens
text, and the command checks the start of the file and tells you when it is not
a Yosys netlist.

In the preview:

- **Navigate the hierarchy**: push into an instance, pop back out, and filter
  the tree.
- **Search** instances, cells and nets by substring, glob or regex, and trace
  fan-in and fan-out one step at a time.
- **Select** an element for its properties, then **Cone View** to see only
  what drives it.
- **Go to Source in Editor**, from the right-click menu on the schematic or the
  Inspector, opens the RTL behind an element at its line. Relative paths are
  looked for next to the netlist and in your open folders, and a path written on
  another machine is matched by its file name. Only files inside the folders you
  have opened are shown.
- It follows your VS Code theme, reloads when a synthesis run rewrites the
  netlist, and works offline: the viewer is bundled, nothing is fetched.

The viewer is the same NetCrux web viewer that runs in a browser.

### From Verilog, SystemVerilog or VHDL

Right-click a `.v`, `.sv`, `.svh`, `.vhd` or `.vhdl` file, a `.f` filelist or a
`.crux-project` manifest, in the Explorer or in the editor, and choose **Open
Schematic Preview**. The extension elaborates it with the Yosys installed on
your machine and opens the preview on the result.

- **The design.** A source file is a design of one file. A `.f` filelist is
  read as NetCrux reads it: sources relative to the filelist, nested `-f`
  filelists, `+define+`, `+incdir+`, `-v` cell models, `//` and `#` comments
  and `$VAR` expansion. A `.crux-project` manifest gives `design.sources` and
  `design.top`; if it names a netlist under `artifacts.netlist`, that netlist
  opens as it is. A Liberty library is refused.
- **Your folders only.** The file you chose and every file the filelist or
  manifest names must be inside a folder you have opened; otherwise nothing is
  elaborated and the message names the file.
- **The run.** Elaboration is NetCrux's: `read_verilog` for Verilog,
  `read_verilog -sv` for SystemVerilog, `hierarchy -check`, `proc`,
  `write_json`. VHDL is first turned into Verilog by
  `ghdl --synth --out=verilog`. When Yosys's own reader stops at a
  SystemVerilog construct it does not support and your Yosys has yosys-slang,
  the design is read again with `read_slang`. A progress notification shows
  the run and can cancel it; a run that takes longer than NetCrux's time budget
  (at least 30 seconds, more for large sources) is stopped.
- **The top module.** Yosys picks the module at the root of the deepest
  hierarchy. When two or more roots are equally deep, you are asked which one,
  and the answer is kept for that design until you run the command again. A
  manifest's `design.top` is used as given. For VHDL, GHDL picks the top
  entity, and you are asked when it cannot.
- **Errors** from Yosys and GHDL go to the Problems panel at their file and
  line. A run that fails leaves the last schematic that elaborated in the
  preview and says so.
- **Reload on save.** Once the preview is open, saving any file of the design
  (a source, the filelist, the manifest, or a file in one of its include
  folders) elaborates it again half a second later, and the preview follows.
  If the first run failed or you cancelled it, saving does nothing until you
  run **Open Schematic Preview** again.
- **Which Yosys.** Set `netcrux.yosysPath` to a path or a program name. Empty
  looks for `yosys` on `PATH` and then in `/opt/homebrew/bin`, `/usr/local/bin`
  and `~/.local/bin`. GHDL is looked for beside that Yosys, then on `PATH`.
  NetCrux Desktop's own Engines setting is not read. The
  [OSS CAD Suite](https://github.com/YosysHQ/oss-cad-suite-build) has all three
  tools.
- **Trusted folders only.** Running Yosys is executing a program, so the menu
  entry is hidden and the command refuses in a folder you have not trusted.

Paths and defines that Yosys cannot take in a script are refused before
anything runs: a double quote, a semicolon or a line break anywhere, and white
space in a define. An include folder holding white space is reached through a
temporary link in a white-space-free temporary folder, removed after the run;
it is refused only when no such folder exists or the link cannot be made (for
example a junction to a network share on Windows). The netlist is written to the
extension's own storage, never into your folders.

### Open in NetCrux

**Open in NetCrux**, in the preview's title bar and on the right-click menu,
hands the netlist to the desktop app. It opens in a running NetCrux; if none is
running but one is installed, it starts it with the netlist; if none is
installed, it says so and links to the [download page](https://netcrux.app/).
The desktop app has the Pro features and reads a netlist from disk, so it takes
a design of any size.

### Large netlists

The preview reads the whole netlist into the editor's memory, so it stops at
**100 MB** by default. Above that it does not load the file; it offers **Open in
NetCrux** instead. Raise the limit, up to 256 MB, with
`netcrux.preview.maxFileSizeMB`.

## What the cursor questions do

Two commands on the editor context menu for Verilog, SystemVerilog and VHDL ask
a running NetCrux desktop about the code under the cursor: **What Drives This?
(NetCrux)** about a name, and **Show in Schematic (NetCrux)** about lines.

### What Drives This?

**What Drives This? (NetCrux)**, on the editor context menu for Verilog,
SystemVerilog and VHDL.

1. Takes your selection — or the word under the caret.
2. Resolves it to a hierarchical element path through the **stems index**, the
   same source-to-netlist mapping the rest of the suite uses. When a bare
   identifier matches more than one path, it **asks** rather than guessing.
3. Finds a running NetCrux desktop peer over CXP and sends it
   `request_highlight`.

Every branch is answered rather than left to fail silently: no selection, no
netlist index in the workspace at all, a name the index does not contain, a peer
that never acknowledges, a peer whose socket is unreachable, and a peer that
declines all say what happened. If no
NetCrux is running but it is installed, the extension **offers to launch it**.
If it is not installed, you get one honest sentence and one link.

### Show in Schematic: what did these lines become?

**Show in Schematic (NetCrux)**, next to What Drives This? on the same menu, asks
the question the other way round: what did this line of RTL become?

1. Takes your selection's lines, or the line the caret is on. A selection that
   ends at the very start of a line, which is what selecting whole lines leaves
   behind, does not count that last line.
2. Finds a running NetCrux desktop peer over CXP and sends it
   `request_highlight` for a `source` element whose path is the absolute file
   and the lines, in the form the CXP specification defines:
   `<file>:<line>` for one line and `<file>:<first>-<last>` for several, lines
   starting at 1 and including both ends, with `/` separators on every platform
   (`c:/work/rtl/alu.sv:12-20` on Windows, where the drive letter is sent as
   VS Code reports it, which is lowercase).
3. NetCrux selects and frames the cells whose synthesis source locations fall in
   those lines.

It needs no stems index, because the question is about lines, not a name. The
file must be one of the sources of the design open in NetCrux, and inside a
folder NetCrux has open.

The answers are the same as for What Drives This?: no NetCrux running (launch
it, or get it), a peer that cannot be reached, a peer that does not acknowledge
in time, a peer that refuses the connection, and a peer that declines. A decline
carries NetCrux's own reason, for example that no cell of the open design comes
from those lines. When NetCrux shows the lines but says part of the answer is
elsewhere, for example that some cells from those lines are in other modules,
the extension relays that reason, so a partial answer is not read as complete. A file that is not saved to disk has no path to send, so the
command asks you to save it first.

### The netlist index

What Drives This? needs a `*.stems` file in the workspace folder. Without one it says
so, and says how to make one: in WaveCrux Desktop, **Tools > Generate RTL
Stems**, then save the file inside the folder you have open. Run the command
again and it is picked up.

### Language ids

The menu entry appears on files whose language is Verilog, SystemVerilog or
VHDL. A fresh editor with no HDL language extension opens `.v` and `.sv` as
Plain Text, so this extension registers those three language ids for `.v` `.vh`
`.sv` `.svh` `.vhd` `.vhdl` (and nothing else: no grammar, no highlighting).
An HDL language extension you install keeps providing the highlighting, and
VSCode merges the registrations by id. If another extension also claims `.v`,
for example a Coq one, choose with `files.associations` in your settings.

## Why this reaches outside your editor

This is the part an in-editor extension API structurally cannot do. **CXP** is a
cross-process peer protocol, so the target is a real NetCrux desktop
application, on your machine, over loopback — with its full schematic canvas,
its layout engine, and your netlist already loaded. The editor is where you ask
the question; the schematic is where the answer is worth looking at.

Discovery is on demand. There is no background poller added by this extension:
the manifest directory is scanned once, at the moment you invoke the command.

Your VSCode window is one CXP peer no matter how many of the four extensions you
install — one identity, one manifest, one heartbeat, capabilities composed from
whatever is installed.

Install the [**EDACrux Suite**](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.edacrux)
pack to get all four at once.

## Opening a link to a design

A `netcrux://open?file=<path>&cell=<name>` (or `&net=<name>`) link, the link
the NetCrux desktop app opens, opens here too: as
`vscode://ferrite-engineering.netcrux/open?…` with the same query, pasted into
**EDACrux: Open NetCrux Link...**, or clicked in a terminal.

A Yosys JSON netlist opens in the schematic preview, which selects the cell or
net and frames it once the netlist has loaded, finding the name as NetCrux
Desktop does; a name the netlist does not have is said, and nothing is
selected. A Verilog, SystemVerilog or
VHDL source opens in the editor at the line the netlist index (`.stems`) gives
for the cell or net, when the index places it in that file. The file must be a
full local path to one of those kinds: a project, session, workspace,
`.crux-project` manifest or `.f` filelist is refused, and nothing is opened in
its place. A file that is not open in this window is opened only after you
confirm it.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `edacrux.crossProbe.revealSelection` | `true` | Bring the matching tab forward when a connected Crux app announces a selection |
| `edacrux.crossProbe.openSourceFocusesEditor` | `true` | Move the cursor into the editor when a peer asks to open a source location |
| `netcrux.preview.maxFileSizeMB` | `100` | The largest netlist, in MB, the schematic preview loads; a larger one is offered to NetCrux Desktop instead (1 to 256) |
| `netcrux.yosysPath` | empty | The Yosys **Open Schematic Preview** runs on RTL: a path, or a name looked up on `PATH`. Empty searches `PATH` and the usual tool folders. A machine setting: a workspace cannot change it |
| `edacrux.crossProbe.followWaveformSelection` | `false` | Contributed by WaveCrux, so it appears once WaveCrux is installed: reveal a signal's RTL declaration when you select it in a waveform tab in this window |

## Commands

| Command | Id |
|---|---|
| Open Schematic Preview | `netcrux.openSchematicPreview` |
| Open in NetCrux | `netcrux.openInNetCrux` |
| What Drives This? (NetCrux) | `netcrux.whatDrivesThis` |
| Show in Schematic (NetCrux) | `netcrux.showInSchematic` |
| Open NetCrux Link... | `netcrux.openLink` |
| Send Selection to Crux App | `edacrux.sendSelectionToPeer` |
| Highlight Selection in Crux App | `edacrux.highlightSelectionInPeer` |
| Open Capabilities Panel | `edacrux.openCapabilitiesPanel` |

## What this extension does not do

- **It does not bundle an engine.** The RTL preview runs the Yosys and GHDL you
  installed; the extension carries neither. The Pro features and anything past
  the preview's size limit are the job of
  [NetCrux Desktop](https://netcrux.app/), and the extension offers to open it
  for you.
- **It advertises no inbound capabilities**, because a NetCrux-only VSCode
  window genuinely has nothing to highlight. It will not accept a request it
  cannot honour just to look well-connected.
- **Restricted workspaces.** It runs with limited support in a folder you
  have not trusted: it reads the source, stems and netlist files you open,
  draws a netlist with its own bundled viewer, and sends selections to a
  NetCrux app already running on this machine. **Open Schematic Preview** on
  RTL, which runs Yosys, waits until you trust the folder. It never runs a
  program named by workspace content.

## Telemetry

Off unless *you* have VSCode telemetry on. The extension checks
`vscode.env.isTelemetryEnabled` at send time, not once at startup. The viewer
inside the preview sends nothing of its own and checks for no updates.

## Localization

English, 简体中文, 日本語 and 한국어 — hand-translated, commands and settings
included.

---

## The rest of the suite

| Extension | What it is for |
|---|---|
| [WaveCrux](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.wavecrux) | Nine protocol decoders, X-trace, waveform diff, FSM views — on VCD/FST/GHW in an editor tab |
| [LintCrux](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.lintcrux) | RTL lint results as Problems-panel diagnostics, with waivers filed from a quick fix |
| [SimCrux](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.simcrux) | RTL regressions in the Test Explorer; a failing proof's counterexample opens in a waveform tab beside it |
| [EDACrux Suite](https://marketplace.visualstudio.com/items?itemName=ferrite-engineering.edacrux) | All four, installed together |

Built by Ferrite Engineering. Apache-2.0. [edacrux.app](https://edacrux.app/)
