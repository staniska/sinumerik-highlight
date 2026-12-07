## sinumerik-highlight package

**Always verify the toolpath in a proper simulator, e.g. Sinutrain.**

**Please report issues as accurately as possible, with a minimal G-code example for reproduction.**

***

Press `Ctrl + Alt + O` to activate syntax highlighting and show the right panel.
UI and syntax highlight colors follow the active Pulsar theme — both light and dark themes are supported.

### Machine Manager

Select Lathe or Mill type in the Machine Manager. The selected type affects the DIAMON setting (for lathes) and the default plane (G17 for mill, G18 for lathe).

Existing machines can be edited — including renaming — via the Edit button in the machine's panel; subroutine/snippet folder links and the default-machine flag move with a rename.

Each machine also has a metric/inch unit setting, used as the default when a program has no explicit `G70`/`G71`. Machines created before this setting existed default to metric.

A subroutine folder path can be configured for each machine. The CNC type selector (Sinumerik / FANUC variants) is used by the companion **sinumerik-to-nc** package for G-code translation and has no effect on highlighting or debugging in this package.

Machine settings can be saved to a file as an inline comment in the program. On the next open, settings are restored automatically from that comment.

Paths to snippet files can be defined for each machine.
See snippet syntax at https://github.com/staniska/cnc-subroutines/tree/master/snippets/DMG_CTX510.
`Alt + Spacebar` — open snippets menu. Navigate through items with the arrow keys.

### Single Line Debugger

Displays an approximate toolpath for the active program. Press `Ctrl + Alt + R` to redraw without resetting the viewport.

- **Selecting lines** in the editor highlights the corresponding toolpath segment (thicker lines). If a subroutine call line is selected, the entire subroutine is highlighted.
- **Details** button shows parsing errors. Works in Canvas 2D, WebGL, and 3D views.
- Click the canvas to focus it, then use arrow keys and `+` / `-` to navigate. Scroll and drag also work.
- **Machining time** is calculated and displayed after parsing.
- **Click a trajectory element** to jump to its source line in the editor. **Double-click** a subroutine element to open a popup with syntax-highlighted code and a clickable call-stack: each nesting level is a chip — click it to inspect and navigate any intermediate call site. An "Edit" button opens the file at the active level.
- **Pin mode** — lock the SLD to a specific file while navigating subroutines. A suggestion to unpin appears when switching to an unrelated file.

Blank and part contours can be programmed as G-code files and drawn on the canvas.
Default names: `BLANK.MPF` and `CONTOUR.MPF`. The three name fields offer the programs of the
folder as you type — including the file being edited, which is a legitimate blank or contour for
itself: the shape comes off the disk while the trajectory comes off the buffer, so the file draws
the edits in hand over the version it was last saved as. In **IPS** mode its own name is not
offered, since a program cannot borrow stock from itself.

The **Blank** label is a switch. Clicked, it reads **IPS**, and the field then names not a shape
file but the *previous program of the same part* — what that program leaves becomes this one's
blank. See [Borrowing the previous program's stock](#borrowing-the-previous-programs-stock).

Shapes (blank, contour) are always read from the saved file on disk, while the main program trajectory follows the live editor buffer. Editing a shape file and comparing the saved shape against the live trajectory makes the effect of every change immediately visible — save the file when the new shape is the one you want.

The active machine name and **Units** selector sit in the header, to the left of **Save panel width**, and appear only on the SLDebug tab. Units controls how the ruler numbers are displayed. It is display-only: the toolpath follows the machine's configured units or an explicit `G70`/`G71` in the code. This selector is independent of ContourEdit's own metric/inch selector.

#### WebGL renderer

A WebGL-based 2D renderer is available alongside the default Canvas 2D renderer. Toggle with the **Canvas / WebGL** segmented control in the footer; the choice is remembered between sessions. The WebGL renderer adds hover highlighting (thicker line) and editor selection glow on the trajectory.

#### Slow debug

Press the **Slow debug** button to animate the toolpath step by step — it re-parses the program and starts straight away, and the button is green while the run is on. (An edit on its own does not re-parse, so the press is what shows you the program as it now stands.) Scroll the button to pick the speed: seven positions from 1× to 100×, shown as a fill, 10× in the middle — a mouse steps on every detent, a trackpad takes five events to a position. A spinner over the button shows the first frame being worked out. The button to the left of the progress bar holds the run and resumes it where it stopped; at the end of a run it replays from the start. The progress bar supports scrubbing: click to jump to a position, then use arrow keys to step frame by frame; the hold button is also the way back to running. The active source line is highlighted with a yellow background — your cursor is not moved. If the frame comes from a subroutine, both the main editor and the open subroutine editor scroll to and highlight the active line. Slow debug works in all three renderers (Canvas 2D, WebGL 2D, 3D).

#### Axes and variables panel

While slow debug is on, a **Slow debug** tab opens in Pulsar's left dock, beside the project tree.
It follows the run: X/Y/Z in the active frame (diameters marked with ⌀ under `DIAMON`, inches when
the program is in inches), any of `A B C U V W` and the spindle axis the program has named, and under
a divider the values of the program's variables — from a `.DEF` file, declared in the program, passed
to a subroutine as a `PROC` parameter, or an assigned R-parameter. The list is alphabetical and
scrolls on its own, so the coordinates stay on screen.

Everything on the panel follows the position, not the end of the parse: drag the timeline back and a
variable shows what it held then. An axis or a variable appears only once the program has named it —
a value never programmed is not zero. Variables of the blank and the contour are not shown, and at
any moment the list holds the shared variables plus the locals of the program the current block
belongs to, which is what an expression on that line could read.

The tab closes with slow debug, putting the project tree back in front; if the dock was shut, opening
it widens the layout rather than covering the program.

`$AA_IW[<axis>]` reads the position of any axis the program has named — X, Y, Z in the active frame,
`A`, `B`, `C` and the spindle axis under whatever name the machine gives it. An axis the program has
never named has no position here and is refused by name rather than guessed at: a control would
answer with wherever the axis physically stands, and a guessed position would enter the geometry
silently.

**Frames work with X, Y and Z only.** `TRANS`, `ROT`, `MIRROR` and their additive forms are built on
those three throughout the parser, and an additional axis named in such a block is reported as an
error rather than applied. Nothing shown on the panel and nothing `$AA_IW` returns is
frame-corrected for `A`, `B`, `C`, `U`, `V`, `W` or the spindle axis: those are read exactly as the
program wrote them.

So the additional axes are read, stored, divided with the block, displayed and available to
`$AA_IW`, but they are not full axes here. Whether a real control moves an additional axis with the
frame — a linear `U` under an active `TRANS`, say — is not something this package has checked, so a
program that relies on it will see different numbers here than on the machine.

#### 3D viewport

Displays the toolpath in perspective mode. Camera position is preserved when switching between 2D and 3D views. Switching to a new file automatically returns to 2D view.
Mouse controls:
- LMB — rotate view
- Wheel — zoom
- Shift + LMB — pan view
- Ctrl — decrease rotate / pan / zoom speed

Pan and zoom speed scale automatically with camera distance, so large scenes and fine details are equally navigable.

### ContourEdit

Helps create roughing cycles. Still in testing. The contour must be closed.
Calculated intersection points are shown in red. Starting elements are highlighted in green, ending elements in blue. The resulting code is inserted into the program when the cursor position changes.

When two lines overlap (fully or partially) in the same area, hover picks one or the other based on which side of the line the cursor sits on, so a microscopic mouse movement is enough to switch between coincident lines.

The plane (G17/G18/G19) and units (metric/inch) selectors sit at the top of the panel. Switching units changes the precision snap grid (`1 / 0.5 / 0.1 / 0.01` mm vs. `0.1 / 0.05 / 0.01 / 0.001"`), the coordinate/radius fields in the element properties panel, the cursor-position readout, and the numbers written into generated turning cycles. All of this is display and code-generation only — the underlying contour geometry is always stored in millimeters, so switching units never moves or rescales the contour itself.

### Bounding contour from a parametric subroutine

A subroutine such as `YAMA(X_START, X_END, Z_LEFT, Z_RIGHT, MAX_DEPTH, _ANG, _RND)` can carry a parametric outer-contour description between special comment markers:

```
;BOUNDING_CONTOUR_BEGIN
; IF (_ANG<20)
;   _ANG=30
; ENDIF
; G0 X=X_START Z=Z_LEFT
; G1 X=X_END ANG=-_ANG RND=_RND+12.5
; Z=Z_RIGHT-(X_START-X_END)/2/TAN(_ANG) RND=_RND+12.5
; X=X_START ANG=_ANG
; Z=Z_LEFT
;BOUNDING_CONTOUR_END
```

Every line of the block is prefixed with `;` so the block is inert at the machine and in normal parsing. Right-click the call line in the main program → **Create bounding contour** to materialize the shape: PROC parameters and `$AA_IW[X/Y/Z]` are resolved at the moment of the call, the generated shape lands in the contourEdit folder list as `SUBNAME · row N` and can be used as one of the sources for building a remnant-blank contour. Clicking the entry highlights the call row in the editor; moving the cursor clears the highlight.

Default values from the body's `IF/ENDIF` chain must be duplicated at the top of the bounding block — local `DEF` variables aren't visible because the body hasn't run yet. Calls inside `WHILE` / `FOR` / `REPEAT` are refused to keep the result unambiguous.

### Sectioned shape files (fixtures and tools)

Fixtures (chuck, steady rest) and tool outlines are plain G-code files split into coloured sections:

```
;NAME:TURN35 COLOR:#3b7dd8
;---VARIABLES
; T103 R0.4
; $TC_DP10=80
;---SECTION COLOR:#d8a13b ROLE:cut
G0 X0 Z0
G1 X-10 Z0
;---SECTION COLOR:#888888 ROLE:body
G0 X-10 Z-5
G1 X-30 Z-5
```

- `;NAME:` names the file and colours section 0. `COLOR:` is optional everywhere (default `#3b7dd8`).
- `;---SECTION` starts a section. `ROLE:` is `cut` (the cutting edge, which legitimately removes material), `body` (holder — anything it touches is a collision) or `ignore`. **A section without `ROLE:` counts as `body`**: a missing role then shows a false collision, which is visible and fixable, rather than a false all-clear.
- `;---VARIABLES` is optional and holds tool data as commented `KEY=VALUE` lines, so the block stays inert at the machine. `T10X R..` is shorthand for `$TC_DP2` and `$TC_DP6`. Keys are not validated against a list, values are converted to numbers only where they are used, and an index is optional (`$TC_DP6` and `$TC_DP6[1]` are the same field). No field is required — the outline alone is enough to draw a file.
- The leading `G0` of each section is the approach to its first point and is not drawn, as for `BLANK`/`CONTOUR`.
- Each section is parsed in isolation and inherits the program's plane, so a lathe outline (`G18`) lines up with the trajectory it rides on. It does **not** inherit `TRANS`/`MIRROR`/`ROT` or an active `G41`/`G42`: the file is drawn in its own coordinates.

**Tool files are measured and written in radii (`DIAMOF`)**, not in diameters — a tool has no diametral feature, its zero is the tool reference point and its dimensions are local, so a 0.4 mm nose radius is written as `R0.4` and a 10 mm flank as `X-10`. Fixtures are different: they are drawn in machine coordinates and follow the program's diameter mode, so their `X` is a diameter on a lathe.

Zero in a tool file is the **reference point of the compensation system** — the imaginary sharp tip for cutting-edge positions 1…8, the nose centre for a round insert (position 9). That is the point which rides along the trajectory, and it must be the same point any hand-computed radius compensation in the program was measured from.

### Tools

A machine carries a list of tools: **Tool list** opens it, both in Machine Manager and in the
SLDebug footer next to Equipment. Each entry is a sectioned shape file (above) describing the insert
and its holder; the list is stored per machine, because a tool lives in a turret rather than in a
file.

The window is a list on the left and a preview of the selected tool on the right, with the actions
in the footer. Clicking a row selects it; `Up` and `Down` walk the list and wrap round its ends.
The search field above the list is not implemented yet and is disabled rather than absent, so that
it cannot silently do nothing when typed into.

**Add** takes several files at once — a shop stocks a new machine with the tools it shares with the
others, and one trip through the dialog per tool is the wrong shape for that. A file that cannot be
read, or whose first row names nothing, is skipped rather than abandoning the rest of the selection,
and the skipped ones are reported together in one message. A name the machine already has is refused,
including when two of the picked files carry it: `;TOOL:NAME` resolves by name, so two tools sharing
one would leave which of them gets drawn to the order of a list you cannot see.

A program names a tool and nothing more. **Insert**, or `Enter`, writes `;TOOL:NAME` at the cursor
and from that line on the tool is drawn translucently on the trajectory during slow debug, in the
WebGL and the 3D view. The marker may stand anywhere a comment may, the program's header included.
It is modal and leaks into subroutines, like the rest of the modal state; the last one executed
wins.

The list begins with a standing **No tool** row, which writes `;TOOL:0` — from that line on no tool
is loaded, the way `T0` says it at the machine. It is as modal as any other marker, leaking into
subroutines and out of them, so a reset at the end of a subroutine unloads the tool for whatever
called it. Blocks travelled with no tool are left out of the material trace and counted as blocks
that ran without a tool outline — the same count a block whose tool file is missing lands in, so an
unloaded stretch reads there as "the stock may be wrong" even though a block with no tool cuts
nothing. `0` is reserved for this: a tool file whose first row says `;NAME:0` is refused by
**Add**, and a machine stocked with one before this existed says so when a `;TOOL:0` is met. `;TOOL:`
with no name at all is not a marker and changes nothing — the tool in force stays in force.

The window works with the line the cursor is on. Opening it on a line that already carries a
`;TOOL:` marker selects that tool, and `Enter` then writes the new name **over** the old marker
instead of adding a second one next to it — only the name is replaced, so the spacing and anything
else on the line stay as they were. On a line without a marker the new one goes on a line of its
own, and `Enter` closes the window either way. `Escape` closes it without writing anything.

Reading a tool file and parsing the program use the same machinery and cannot run at once, so the
**Tool list** buttons are disabled while a parse is in flight, and while the window is open the
program is not redrawn: `Ctrl + Alt + R` says to close the window first, and an edit made to the
program behind it is drawn when it closes.

The preview is drawn in the axes of the machine the list belongs to — the same arrangement as the
nine cutting-edge positions in Machine Manager and as the trajectory on the SLDebug canvas, so a
tool faces the same way everywhere. It shows the sections in their own colours with the cutting edge
over the body, the reference point `P` the file is drawn about, and two nose circles: a solid one
measured from the drawing and a dashed one computed from the declared numbers. The nose circle —
which is what tool-radius compensation turns about — comes from the declared `$TC_DP6` (nose radius)
and `$TC_DP2` (cutting-edge position), the drawing being used only when neither is given, so when
the two circles do not coincide the file describes two different tools and the compensation will not
be the one the picture promises. The line under the preview says how many sections cut, where each
nose sits and whether the radii differ.

The nine positions mean the same thing on every lathe; what changes from machine to machine is only
how they are seen, which is why Machine Manager shows them arranged differently per machine type and
carriage.

### Material trace

With **Slow debug** running and a tool declared, the stock the tool removes is painted as it goes,
and three kinds of damage are reported on the line under the canvas:

- **a cut into the finished part** — the contour, where one is named, is material that must survive.
  It is judged only by what the tool actually swept, never by where the trajectory ran: a program
  with hand-computed compensation legitimately runs its line inside the part, and comparing the two
  would light up every finishing block;
- **a holder strike** — a section with `ROLE:body` meeting stock that is still there. What the
  cutting edge removes in the same block is discounted, since a holder trails the edge through
  material it cleared a moment earlier;
- **a rapid that cuts** — `G0` is a positioning move and its edge is not meant to meet anything.

Depths are distances into the part, radial or axial whichever the cut really was, and are given in
diameters when the program works in diameters.

The material is held as columns along the turning axis, each with exact radial intervals, so the
picture is exact across the diameter however long the part is. The default step along the axis is
0.2 mm, coarsened automatically only for a part too long to hold at that. The optional adaptive
grid is described below. Scrubbing the progress bar and
stepping back are served by keyframes and an undo log rather than by replaying from the blank.

One report comes before the others and says the rest cannot be trusted: **TRACE IS OFF** means the
painted boundary did not land on the path a compensated block programmed, which is what happens when
a tool file's zero is not the point the control compensates about. Nothing else gives that away —
there is no crash and no warning, only a picture that is quietly wrong by the same amount
everywhere.

Turning only (G18). Milling is not covered: the column model needs a privileged axis.

#### Adaptive grid

The **adaptiveGrid** button below **Slow debug** selects the material grid:

- **Grey (off, default):** uniform 0.2 mm columns along the turning axis.
- **Green (on):** variable-width columns, up to 0.02 mm around faces, slopes, curves and
  pass ends, and up to 0.5 mm where the radial sections remain constant.

You can choose the grid before starting Slow debug. While Slow debug is enabled, clicking
adaptiveGrid in either direction restarts drawing from the beginning with the newly selected
grid. The previous material calculation, animation timers, pause and scrub position are reset.
With Slow debug disabled, clicking the button only selects the grid for the next run.

The grid is planned once before tracing and stays fixed throughout the run. Refinement follows
the full swept cutting-edge and holder outlines, including their offsets, compensation and
corner motion. A 10 mm wide insert therefore refines the region it actually covers, rather than
just a narrow band around the programmed reference point. Pass endpoints and changes in the
blank and finished-part profiles are included, even when a toolpath is horizontal or absent.

For a straight axial boundary, 0.02 mm columns reduce the sampling displacement to about
0.01 mm on either side, compared with 0.1 mm at the default step. This is an axial sampling
limit, not a guarantee of overall geometric accuracy. Fine regions cost more time and memory;
a mostly tapered or curved job can approach the cost of a uniform 0.02 mm grid. If the adaptive
layout exceeds its 100 MB array budget, a message is shown instead of silently reducing its
accuracy. The default grid and IPS keep their existing 30 MB material-grid budget. Rewind history
and rendering use additional memory, so these budgets are not limits on total application memory.

The selected grid is shared by material removal, gouge and holder checks, rendering and rewind.
It controls the turning-material trace shown in WebGL 2D; it does not add material rendering to
Canvas 2D or 3D. IPS uses its own calculation, independently of adaptiveGrid.

#### In-process stock (IPS)

**IPS**, beside Equipment and Tool list, works out what the program leaves of the blank and can save
it as a contour for the next operation. It does not need slow debug: pressing it runs the trace over
the whole program in the background. A slow-debug run that reaches the end hands its own result over
instead.

When the stock is ready the button turns green and reads **show IPS** — pressing it draws the stock
in place of the blank — and then **save IPS**, which writes a shape program into the program's own
folder. Redraw brings the real blank back.

The contour is lines and arcs within 0.1 mm of the stock, so it is a handful of elements rather than
a staircase, and it is written in the units and the diameter mode the program runs under. To hold
that figure IPS computes on its own uniform 0.05 mm grid, independently of the animation's
adaptiveGrid selection. This is finer than the default 0.2 mm animation grid and runs once in
the background. On a part too long to hold at that pitch the grid is
coarsened and the tolerance opens up with it, because a fitter held tighter than the steps it is
smoothing returns the steps. Stock that came apart — parted off, or cut through by a groove
— is offered as a row of small drawings to choose from.

A program with no tool outline anywhere is refused rather than answered: an untouched blank would
read as "this program removes nothing", which is not the same as "this program was not understood".
A program where only some blocks lacked one is answered with a warning, since material still stands
where those blocks cut.

#### Borrowing the previous program's stock

A part is often split across several programs — op10 roughs, op20 finishes, op30 works the other
end. The blank of each is what the one before it left. Saving that as a file and naming the file by
hand works until the first program is edited, after which the copy is wrong and says nothing about
it.

Click the **Blank** label to switch the row to **IPS** and name the previous program instead. Its
stock is then computed when this one is parsed, and the chain can be any length: op30 borrows from
op20, which borrows from op10, which has a blank of its own. Programs written before this existed
are untouched — a program declares either a blank or a stock source, never both.

A spinner in the middle of the canvas shows that stock being worked out — the same one that appears
over the Slow debug button. Until it finishes the canvas still holds the last whole picture, so
without it there was nothing to say why the drawing had not moved yet. A computation that finishes
quickly, a cached one above all, never shows it.

Editing the previous program and **saving** it is enough: the blank here follows. An edit in the
program you are looking at never recomputes anything, since that is a parse and a trace run of
another program — seconds of work, not something to do between two keystrokes — so a source changed
but not yet saved leaves the blank one press of Redraw behind and says so under the canvas. If the
previous program is open with unsaved changes, you are asked once whether to take its stock from the
editor or from the file on disk.

A source needs a machine to be parsed at all, and a part split across three operations is made on one
machine — so if the previous program's auto-comment names none, you are offered the machine of the
program you are looking at. The offer names it, with its type and its units, because those are what
make a borrowed machine the wrong one: a program for another machine that merely carries no comment
would be traced with the wrong tool list, the wrong units and the wrong subroutine folders. Cancel
leaves the stock uncomputed, as before. Either answer is remembered for the session and for that file
alone; **saving** that file asks again, which is also how a mistaken Cancel is taken back. The
borrowed machine is only lent for the length of the computation — open the previous program and it
still shows no machine of its own.

The **sliders** button beside the field places that stock: an offset and a mirror per axis, for the
usual case of the part being turned round between two operations. The offset is in the machine's own
units and moves the stock in this program's datum; a mirror applies before it, so the number keeps
its direction whatever the mirror does. An offset in X acts on the side, as it does on the machine.

A program that parts off leaves several pieces. Press **IPS** there, pick the one it is about, and
the choice is remembered in that program — every operation borrowing from it then gets that piece.
Where one program feeds two — one takes the flange, the other the slug — the same button offers a
piece of this program's own choosing. The choice is remembered as a shape rather than as a position
in a list, so editing the source does not silently switch the piece; if it can no longer be
identified, you are asked to choose again rather than given the nearest one.

Turning only, like the trace it is computed from.

### Interpolation

Linear interpolation is supported including the ANG modifier.
Circular interpolation:
- end point + center
- end point + radius CR (including arcs > 180° with CR < 0)
- end point + AR
- center point + AR

### Thread cutting (G33, G34, G35)

A thread block is drawn apart from an ordinary move: its line is pale, and a
point is placed on it at every turn of the thread, so at any zoom it is plain
where the edge has already been. The pitch comes from the vector of the plane —
`K` along Z, `I` along X, `J` along Y — and for a taper it has to be given for
the axis that travels furthest, as the control requires; a 45° taper accepts
either. `SF` offsets the start of the count, which is what sets the starts of a
multi-start thread apart from one another. `G34` and `G35` raise and lower the
pitch along the block, by the change in mm/rev² written as `F` — on those two
blocks `F` is not a feedrate and the program's own feed is left alone.

The phase carries across a chain of thread blocks, so the run-out of a thread
continues the turns of the thread itself rather than starting them again;
anything that moves and is not a thread ends the chain.

**A thread removes no material.** The contour of a part is drawn as full
material with no thread in it, so cutting one would be reported as a gouge on
every pass. Instead, where the geometry of the tool is known, the trace paints
in blue what the edge actually met at each turn — the intersection of the
outline with the stock as it stands. In slow debug the blue follows the pass
turn by turn, because the block is cut into animation pieces at its own turns,
which also keeps the tool drawn standing in the groove rather than hanging
between two of them.

The holder is still checked for collision — a thread pass runs into a shoulder
like any other — with two exceptions:

- The thread block itself is forgiven the channel its own edge has swept: its
  blade rides inside the helix it is cutting. A holder wider than the groove is
  not forgiven, and neither is the shoulder at the end of the thread, the chuck,
  or a step between two threads. Nothing else is forgiven anywhere: a turn is a
  spiral, so to every other block the part is whole, blue trace or not.
- The block right after a thread is the retract, and it is judged by nothing and
  cuts nothing. In this plane it climbs out through metal and would report a
  strike, a gouge and a rapid on every pass; on the machine it leaves at the
  angle of the helix. A retract that really does go into the part is caught by
  the block after it.

Machining time counts one revolution per turn at the spindle speed, which is
what a thread runs at.

Only in the WebGL renderer. A thread is never cut under `G41`/`G42`, and writing
it is an error; so is a corner or an arc word in the same block, a pitch given
for an axis the block does not move, and a `G35` whose pitch would reach zero
before the end point. `G331`/`G332` (tapping) are not supported.

### Supported features

- Polar coordinates (AP, RP)
- Rounding between two lines, a line and an arc, or two arcs: one-shot (RND) or modal (RNDM, applies to every following corner until RNDM=0). A radius too large for the corner is reduced to the largest that fits, with a warning
- Chamfer between lines: per-edge trim distance (CHR) or diagonal length (CHF)
- Thread cutting: G33 (constant pitch), G34 / G35 (progressive and degressive pitch), with SF — see above
- DIAMON / DIAMOF / DIAM90
- G70 / G700 (inch) and G71 / G710 (metric) — mid-program unit switching; the machine's own unit setting is the default when neither appears
- G96 (constant surface speed) and G97 (fixed spindle RPM). G95 selects feed per revolution and also cancels constant surface speed unless G96 is present in the same block. Both `G95 G96` and `G96 G95` retain constant surface speed. These modes remain active for subsequent blocks and are used by machining-time estimation
- [A]TRANS, [A]ROT & [A]MIRROR
- Subroutines called from the same directory as the program or from the machine subroutine path, with parameters
- Direct calls and `MCALL` preserve omitted `PROC` argument slots, including trailing arguments. For example, `DRILL(10,,0)` omits the second argument and supplies zero for the third. Omitted numeric parameters default to zero and omitted strings to an empty string. A quoted value such as `"2,4"` occupies one slot.
- R-variables
- User variable definitions and assignments. A single `DEF` can declare multiple scalar variables of the same type, each with an optional initial value, as in `DEF REAL HH2,_FAK1=1,_AD24`. This also works in machine `.DEF` files.
- Fixed-size, one-dimensional `INT` and `REAL` arrays work in programs and machine `.DEF` files. For example, `DEF REAL DEPTH[8],STEP=2` creates eight elements initially set to zero. Read or write an element with an integer index from 0 to 7, as in `DEPTH[IDX+1]=-3.75` and `G1 Z=DEPTH[IDX+1]`. Arrays can hold 1–32767 elements. Invalid indices report the source line, and Slow Debug shows the array values at the selected position.
- Scalar and array `INT` values use the signed 32-bit range after rounding to the nearest integer. Exact halves round toward positive infinity, so `3.5` becomes `4` and `-3.5` becomes `-3`.
- User variables from a `.DEF` file placed in the subroutine folder (REAL, INT and STRING types; CHAN is ignored)
- `$P_SUBPAR[n]` returns 1 if argument `n` was supplied and 0 if it was omitted. Argument numbering starts at 1.
- `$P_GG[6]` reads the active plane (1 for G17, 2 for G18, 3 for G19). `$P_GG[29]` reads the diameter mode (1 for DIAMOF, 2 for DIAMON, 3 for DIAM90). Both work in expressions and `IF` conditions.
- `$P_AXN1`, `$P_AXN2`, and `$P_AXN3` return the first in-plane axis, the second in-plane axis, and the perpendicular axis. Declare one or more axis variables with `DEF AXIS`, then assign an address for use in `AX[...]` moves or `IP[...]` arc centers. For example, with G18 active, `DRILL_AXIS=$P_AXN3` makes `G1 AX[DRILL_AXIS]=-5` equivalent to `G1 Y=-5`. `IP[...]` maps X, Y, and Z to I, J, and K.
- G40 / G41 / G42 rendered in different colors
- OFFN
- `$AA_IW[axis]`
- Tool orientation via `$TC_DP2`: tools T101–T109, units digit = orientation (see help image in Machine Manager)
  > T103
- Tool orientation can also be parsed from a comment on the previous line:
  > ;T103
- Tool radius via `$P_TOOLR` set as a comment before tool change:
  > ;T103 R0.8
  > T="FINE_TOOL" D1 M6
- Lathe tool radius compensation (G41/G42). The programmed path is what is drawn — not the tool centre path, which is what a control shows and what users of this package did not want. The tool itself is drawn on the reference-point path it really travels, and the material trace sweeps the outline along it. An approach ends standing normal to the contour it is about to cut, and a departure leaves from where the contour ended, as NORM does; where two compensated blocks meet, both stop at the crossing of their offset paths, or the nose rolls around the corner (G450) when the material does not fill it. `G451` is not told apart from `G450`, and `KONT` is not reproduced
- Math: SIN, COS, TAN, ASIN, ACOS, ATAN2, POT, SQRT, TRUNC, ROUND
- GOTO[BF] jumps
- IF – ELSE – ENDIF
- REPEAT
- WHILE – ENDWHILE
- FOR TO – ENDFOR
- MSG(" ")
- EXECSTRING(" ")
- String concatenation (<<): works for strings without spaces; EXECSTRING has no such restriction
- `MCALL` runs the selected subprogram once after each positioning block, including straight and circular moves in nested positioning subprograms. The modal subprogram and its helpers execute without retriggering the call. A bare `MCALL` cancels it.

Compatibility with the standard `CYCLE81`, `HOLES2` and `CYCLE83` files is still in progress. The [cycle compatibility report](docs/sinumerik-cycle-compatibility.pdf) lists the remaining parser work and the tests planned for each cycle after removing ARTIS.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + Alt + O` | Open / close right panel |
| `Ctrl + Alt + ;` | Comment / uncomment selected lines |
| `Ctrl + Alt + R` | Redraw toolpath without resetting viewport |
| `Alt + Spacebar` | Open snippets menu |

![A screenshot of your package](images/Screenshot_1.png)
