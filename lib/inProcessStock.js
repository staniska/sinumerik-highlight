'use babel'

// What the program leaves of the blank — computed without running slow debug.
//
// The trace already knows how to do this: run it over every block of the program
// and the grid it ends with IS the remaining stock. Two things stop that from
// being a one-liner.
//
// The first is that the trace keeps its state in one module-level slot, and the
// renderer paints whatever it finds there. A background run in that slot would
// put the removed material on the canvas with slow debug switched off, so this
// runs in a state of its own, swapped in for the length of a chunk.
//
// The second is that a whole program is hundreds of milliseconds of work, which
// is not something to do between two keystrokes. It is taken in slices with the
// event loop given a turn in between, and a new request cancels the one in
// flight rather than queueing behind it — the program has changed, so the
// answer it was computing is no longer about anything.
//
// The feature that borrows this stock as the blank of the next program is
// described in CLAUDE.md, «IPS как заготовка».

import View from './sinumerik'
import {
    advanceMaterialTrace,
    materialTraceState,
    swapMaterialTraceState,
} from './materialTraceRun'
import {stockOutline} from './stockOutline'
import {STOCK_ARC, stockProfile, stockArcSweep, pointOnStockArc} from './stockProfile'
import {alertDialog} from './dialog/alert'
import {confirmDialog} from './dialog/confirm'
import {generateComment} from './inner-comment'
import {pieceSignature} from './ipsReference'
import {create_element} from './createElement'

const fsPromises = require('fs').promises
const {dialog} = require('electron').remote

// How long one slice may take. Short enough that typing stays smooth, long
// enough that the slicing itself is not the cost.
const SLICE_MS = 10

let current = null

const breathe = () => new Promise(resolve => setTimeout(resolve, 0))

// Abandon the run in flight, if any. Called when the program is reparsed: what
// it was computing was about the previous text.
export function cancelStockRun() {
    if (current) current.cancelled = true
    current = null
}

export function stockRunInFlight() {
    return current !== null
}

// The grid the program ends with, as `{status, grid, …}`.
//
//   ok        — `grid` holds the remaining stock
//   notLathe  — no privileged axis for the columns to run along
//   noBlank   — nothing to remove material from
//   noTools   — the program never had a tool outline to sweep, so an empty
//               result would mean "nothing was cut", which is not the same as
//               "nothing is left"
//   toolsNotReady — blocks do name a tool, but its outline has not been read
//               from disk yet. Same empty result, entirely different thing to
//               tell the user: wait, not "declare a tool"
//   cancelled — a newer request took over
//
// `skippedTool` is carried even on success: blocks that passed without a tool
// removed nothing, so the stock still stands where they cut, and the caller
// should say so rather than present the answer as complete.
export async function buildStockGrid(elements, options = {}) {
    const msBudget = options.msBudget ?? SLICE_MS

    cancelStockRun()
    const token = {cancelled: false}
    current = token

    if (!elements || !elements.length) {
        current = null
        return {status: 'noProgram'}
    }

    // Judged before the run, because the run itself cannot tell the two apart:
    // a block whose outline is missing is skipped exactly like a block that
    // never named one.
    const cache = View.sinumerikView.toolGeometry
    const awaitingOutlines = elements.some(el => el && el.toolDef && el.toolDef.path && !cache?.[el.toolDef.path])

    // The trace on screen may already be standing at the end of this very
    // program — slow debug was run to the end — and then the stock is already
    // computed. Reading its grid is free and cannot disturb it.
    const profile = stockProfile(View.sinumerikView.parseData?.blank)
    const shown = materialTraceState()
    // Fine enough is part of "already computed": the animation's grid is
    // coarser than this run asks for, and reusing it would quietly answer at
    // the animation's accuracy. The shortcut stays for the day the two pitches
    // meet.
    if (shown && shown.status === 'ok' && shown.source === elements
        && shown.appliedUpTo >= elements.length
        && !shown.grid.edges && shown.grid.pitch <= IPS_PITCH + 1e-9) {
        current = null
        return report(shown, true, awaitingOutlines, profile)
    }

    let mine = null
    while (true) {
        const displayed = swapMaterialTraceState(mine)
        let state
        try {
            state = advanceMaterialTrace(elements, elements.length, {msBudget, minPitch: IPS_PITCH})
            mine = materialTraceState()
        } finally {
            // Whatever happened, the screen gets its own state back.
            swapMaterialTraceState(displayed)
        }

        if (!state || state.status !== 'ok') {
            current = null
            return {status: state ? state.status : 'noTrace'}
        }
        if (mine.appliedUpTo >= elements.length) break

        // The only place anything else gets to run, so the only place a
        // cancellation can have arrived.
        await breathe()
        if (token.cancelled) return {status: 'cancelled'}
    }

    current = null
    return report(mine, false, awaitingOutlines, profile)
}

function report(state, reused, awaitingOutlines, profile) {
    return {
        // A program whose blocks all passed without an outline swept nothing.
        // Handing back the untouched blank would read as "the program removes
        // nothing", which is a different statement from "this program was not
        // understood".
        //
        // A thread block is the one case where "removed nothing" IS the answer:
        // it was understood, it had a tool on it, and it takes nothing off by
        // design. A program that only cuts a thread hands back its blank.
        status: (state.swept > 0 || state.threaded > 0)
            ? 'ok'
            : (awaitingOutlines ? 'toolsNotReady' : 'noTools'),
        grid: state.grid,
        seed: state.seed,
        profile,
        swept: state.swept,
        threaded: state.threaded ?? 0,
        skippedTool: state.skippedTool,
        skippedPlane: state.skippedPlane,
        removed: state.removed,
        removedArea: state.removedArea,
        reused,
    }
}


// ─── the IPS button ──────────────────────────────────────────────────────────

// How far the contour may stray from the stock the grid holds, in mm.
const TOLERANCE = 0.1

// The column pitch this run asks for, finer than the one the slow-debug
// animation uses.
//
// The two numbers are not independent: the grid holds the axial direction as a
// staircase of half-column steps, so a fitter told to stay within less than
// that cannot certify a line or an arc over it and falls back to emitting the
// staircase. Measured on a cylinder-radius-taper-groove profile: at the
// animation's 0.2 mm pitch, asking for 0.1 mm turned one R8 arc into 52 chords
// and still only reached 0.080 mm of real error; at 0.05 mm pitch the same
// profile comes back as 10 elements with the arc intact and 0.089 mm of error.
// Accuracy in the radial direction — the one that is a diameter — is exact
// either way, and always was.
//
// It costs a linear factor in the sweep (0.29 ms per block at 0.2 mm against
// 0.95 at 0.05) and three grids of 65 bytes per column. Affordable here and
// nowhere else: this run happens once, in the background, sliced, while the
// animation has to keep up with a frame.
const IPS_PITCH = 0.05

// The fitting tolerance a grid of this pitch can actually be held to. Never
// below `TOLERANCE`, and never tighter than the staircase it has to smooth —
// `pickPitch` coarsens the grid on a part too long to hold at `IPS_PITCH`, and
// a fixed 0.1 mm there would return thousands of chords instead of the shape.
export const outlineTolerance = (pitch) => Math.max(TOLERANCE, pitch * 1.5)

export function outlineFromStock(result) {
    const {grid, seed, profile, removed} = result
    return stockOutline(grid, {tolerance: outlineTolerance(grid.pitch), seed, profile, unchanged: removed === 0})
}

// Everything the button knows between presses. Thrown away whenever the program
// is reparsed — what it describes was the previous text.
let computed = null      // [{elements, area, bounds, ...}] from stockOutline
let showing = null       // the piece being drawn in place of the blank
let working = false
let button = null

export function createIpsButton(container) {
    button = document.createElement('button')
    button.className = 'sinumerikButton'
    button.title = 'In-process stock'
    button.addEventListener('click', () => pressed())
    container.appendChild(button)
    paint()
    return button
}

// What the renderers should draw instead of the blank, or null for the blank
// itself. Arcs are tessellated here because the blank is drawn as a filled
// polygon, which reads only straight moves; the file written out keeps them.
export function inProcessStockShape() {
    return showing ? showing.shape : null
}

export function resetInProcessStock() {
    cancelStockRun()
    generation++
    if (chooser) {
        chooser.destroy()
        chooser = null
    }
    computed = null
    showing = null
    working = false
    paint()
}

// A slow-debug run that reached the end leaves the trace standing on the last
// block, which is the stock this feature exists to describe. Taking it then
// costs nothing and saves the user a press.
//
// Called only for a run that played out, not for one an edit cut short: that
// one also ends on the last block, but its wait would land between the
// keystroke and the picture (single-line-debug.js::_slowDebugFinished).
export function noteSlowDebugFinished() {
    if (computed || working || !button) return
    generate({quiet: true})
}

function paint() {
    if (!button) return
    button.textContent = working ? 'IPS…' : showing ? 'save IPS' : computed ? 'show IPS' : 'IPS'
    button.disabled = working
    button.classList.toggle('sinumerikButton--ready', !working && !!computed)
}

function pressed() {
    if (working) return
    if (showing) return save()
    if (computed) return show()
    generate({quiet: false})
}

// A press while a run is in flight starts a newer one; the older must then stop
// touching the button, or it will report itself finished over the top of the run
// that replaced it.
let generation = 0

async function generate(options) {
    const mine = ++generation
    const elements = View.sinumerikView.parseData?.canvas
    working = true
    paint()

    let result
    try {
        result = await buildStockGrid(elements ?? [])
    } finally {
        if (mine === generation) {
            working = false
            paint()
        }
    }

    if (mine !== generation || result.status === 'cancelled') return
    if (result.status !== 'ok') {
        computed = null
        paint()
        if (!options.quiet) alertDialog(refusal(result.status))
        return
    }

    computed = outlineFromStock(result)
        .map(piece => ({...piece, shape: tessellate(piece.elements)}))
    if (!computed.length) {
        computed = null
        paint()
        if (!options.quiet) alertDialog('Nothing is left of the blank.')
        return
    }

    paint()
    if (!options.quiet && result.skippedTool > 0) {
        alertDialog(
            `In-process stock computed, but ${result.skippedTool} block(s) ran without a tool outline. ` +
            'Material still stands where those blocks cut.'
        )
    }
}

const refusal = (status) => ({
    noTools: 'No tool outline anywhere in this program, so there is nothing to cut the blank with. ' +
        'Declare a tool with ;TOOL:NAME.',
    toolsNotReady: 'The outlines of the tools this program uses have not been read yet. ' +
        'Try again in a moment, or press Redraw.',
    notLathe: 'In-process stock is computed for turning only.',
    noBlank: 'This program has no blank to take stock of.',
    noProgram: 'Nothing to run.',
}[status] ?? `In-process stock could not be computed (${status}).`)

function show() {
    // Stock that came apart — parted off, or cut through by a groove — is
    // several pieces, and which one the next operation is about is not something
    // to guess from the areas. The pictures are small but they are the only
    // thing that tells a flange from the slug behind it.
    if (computed.length > 1) return choosePiece()
    choose(computed[0])
}

function choose(piece) {
    showing = piece
    if (piece.approximate) {
        alertDialog('IPS contour was reconstructed from the grid. Uncut edges may be approximated.')
    }
    paint()
    redrawOnly()
}

// ─── choosing between pieces ─────────────────────────────────────────────────

const PREVIEW_W = 170
const PREVIEW_H = 110

function choosePiece() {
    choosePieceDialog(computed, {
        title: `The program leaves ${computed.length} separate pieces — which one?`,
        onChosen: (piece) => {
            choose(piece)
            recordPieceChoice(piece)
        },
    })
}

// The pictures are small, but they are the only thing that tells a flange from
// the slug behind it — which is why the choice is never guessed from the areas.
//
// Shared with the panel of a program that BORROWS this stock: it has to pick
// among the same pieces, and showing it a different set of pictures would be a
// different question (single-line-debug.js, the IPS transform popup).
export function choosePieceDialog(pieces, options = {}) {
    const panel = create_element(['contourEdit_modalWindow', 'native-key-bindings'])
    create_element(['contourEdit_modalWindowHeader'], panel, 'div',
        options.title ?? `${pieces.length} separate pieces — which one?`)

    const row = create_element(['sinumerikIpsPieces'], panel)
    pieces.forEach((piece, index) => {
        const cell = create_element(['sinumerikIpsPiece'], row, 'button')
        const canvas = create_element([], cell, 'canvas')
        canvas.width = PREVIEW_W
        canvas.height = PREVIEW_H
        drawPreview(canvas, piece)
        create_element(['sinumerikIpsPieceLabel'], cell, 'div', describe(piece))
        if (index === options.selected) cell.classList.add('sinumerikIpsPiece--selected')
        cell.addEventListener('click', () => {
            close()
            options.onChosen?.(piece, index)
        })
    })

    const closeButton = create_element(
        ['contourEdit_modalWindow_Button', 'contourEdit_modalWindow_Close'], panel, 'button', 'Cancel')
    closeButton.addEventListener('click', () => close())

    const onKey = (e) => { if (e.key === 'Escape') close() }
    panel.addEventListener('keydown', onKey)

    const modal = atom.workspace.addModalPanel({item: panel})
    chooser = modal
    modal.show()
    closeButton.focus()

    function close() {
        if (chooser) chooser.destroy()
        chooser = null
    }
}

// Write the choice into this program's own auto-comment, so that every
// operation that borrows its stock gets the piece a person looked at and
// picked. A program that wants the other one says so in its own reference.
//
// Confirmed first: it changes the file, like Attach in machineManager.
function recordPieceChoice(piece) {
    const Editor = atom.workspace.getActiveTextEditor()
    const filename = Editor?.getPath()
    const data = filename ? View.sinumerikView.programmData?.[filename] : null
    if (!data) return

    const signature = pieceSignature(piece)
    if (JSON.stringify(data.ipsPiece ?? null) === JSON.stringify(signature)) return

    if (!confirmDialog(
        'Remember this piece as what this program leaves?\n' +
        'A comment will be added to the end of the file.'
    )) return

    data.ipsPiece = signature
    generateComment(['ipsPiece'])
}

let chooser = null

// Axial extent and largest diameter: the two numbers a turner tells pieces
// apart by, in the diameter mode the program runs under.
function describe(piece) {
    const diameters = View.sinumerikView.parseData?.diamon === 1
    const across = piece.bounds.a1max * (diameters ? 2 : 1)
    return `${AXES[0]} ${piece.bounds.a0min.toFixed(1)}…${piece.bounds.a0max.toFixed(1)}` +
        `  ${diameters ? '⌀' : AXES[1]}${across.toFixed(1)}`
}

function drawPreview(canvas, piece) {
    const ctx = canvas.getContext('2d')
    // A piece from the button carries its tessellation already; one handed over
    // by the resolver (a borrowed stock being chosen from another program's
    // panel) is the bare outline, arcs and all.
    const shape = piece.shape ?? tessellate(piece.elements)
    const {a0min, a0max, a1min, a1max} = piece.bounds
    const pad = 8
    const scale = Math.min(
        (PREVIEW_W - 2 * pad) / Math.max(a0max - a0min, 1e-6),
        (PREVIEW_H - 2 * pad) / Math.max(a1max - a1min, 1e-6),
    )
    // Z to the right, X up: the way the section is always drawn.
    const at = (p) => [
        pad + (p[0] - a0min) * scale,
        PREVIEW_H - pad - (p[1] - a1min) * scale,
    ]

    ctx.clearRect(0, 0, PREVIEW_W, PREVIEW_H)
    ctx.beginPath()
    shape.forEach((el, i) => {
        const from = at([el[`${AXES[0]}_start`], el[`${AXES[1]}_start`]])
        const to = at([el[AXES[0]], el[AXES[1]]])
        if (i === 0) ctx.moveTo(from[0], from[1])
        ctx.lineTo(to[0], to[1])
    })
    ctx.closePath()
    const style = getComputedStyle(canvas)
    ctx.fillStyle = style.getPropertyValue('--blank-color').trim() || 'lightgray'
    ctx.fill()
    ctx.strokeStyle = style.color || 'black'
    ctx.stroke()
}

// Redraw without reparsing. `View.redraw()` would do the job and then undo it:
// it goes through the parser, which clears the stock along with everything else
// derived from the program text. That is exactly how the user gets the real
// blank back — press Redraw — so it must not be how it is put on screen.
function redrawOnly() {
    View.sinumerikView.eventRouter?.route('{"emitter": "singleLine", "event": "changeCanvasPrimitives"}')
}

// ─── drawing and writing ─────────────────────────────────────────────────────

// The axes the stock was computed in. The grid runs along the turning plane's
// own pair, which for a lathe is Z and X — never the display axes, which the
// user may have switched.
const AXES = ['Z', 'X']

// Canvas elements, the shape `parseData.blank` has: straight moves only.
//
// Exported because the IPS-as-blank pre-pass needs the same conversion
// (ipsResolve.js) — one tessellation, so the picture and the borrowed blank
// cannot drift apart.
//
// The keys go in X, Y, Z order, as `primitives.js` writes them on a real canvas
// element. Several places in this package read axes back with
// `Object.keys(el).filter(...)`, which depends on insertion order; the pair
// `[a0, a1]` would have put Z first on a lathe (see CLAUDE.md, «Грабли с
// порядком ключей»).
export function tessellate(elements, keepArcs = false) {
    const out = []
    const push = (from, to, arc) => {
        const at = {[AXES[0]]: 0, [AXES[1]]: 1}
        const coord = (p, axis) => (at[axis] === undefined ? 0 : p[at[axis]])
        out.push({
            type: 'G1',
            ...(arc && {[STOCK_ARC]: arc}),
            X_start: coord(from, 'X'), Y_start: 0, Z_start: coord(from, 'Z'),
            X: coord(to, 'X'), Y: 0, Z: coord(to, 'Z'),
        })
    }

    elements.forEach(el => {
        if (el.type === 'line') return push(el.start, el.end)

        const sweep = stockArcSweep(el)
        const steps = Math.max(2, Math.ceil(Math.abs(sweep) * el.radius))
        const arc = keepArcs ? {center: el.center, radius: el.radius, ccw: el.ccw} : null
        let at = el.start
        for (let i = 1; i <= steps; i++) {
            const to = i === steps ? el.end : pointOnStockArc(el, sweep * i / steps)
            push(at, to, arc)
            at = to
        }
    })

    return out
}

async function save() {
    const piece = showing
    const Editor = atom.workspace.getActiveTextEditor()
    const programPath = Editor?.getPath() ?? ''
    const separator = programPath.match(':') ? '\\' : '/'
    const folder = programPath.substring(0, programPath.lastIndexOf(separator))

    const {canceled, filePath} = await dialog.showSaveDialog({
        title: 'Save in-process stock as a contour',
        defaultPath: folder,
    })
    if (canceled || !filePath) return

    let path = filePath
    if (path.indexOf('.', path.lastIndexOf(separator)) < 1) path += '.MPF'

    try {
        await fsPromises.writeFile(path, stockProgramText(piece).join('\n'))
        alertDialog(`In-process stock saved as ${path.slice(path.lastIndexOf(separator) + 1)}`)
    } catch (e) {
        console.log('in-process stock save', e)
        alertDialog(`Could not write ${path}: ${e.message}`)
    }
}

// Stock coordinates are kept in millimetres. Declare the plane, units and
// X mode so the same file can be read under a different machine setup.
export function stockProgramText(piece) {
    const diameters = View.sinumerikView.parseData?.diamon === 1
    const radial = (v) => (diameters ? v * 2 : v)
    const fixed = (v) => Number(v.toFixed(4))

    const point = (p) => `${AXES[0]}${fixed(p[0])} ${AXES[1]}${fixed(radial(p[1]))}`
    const text = [
        ';In-process stock, generated from the material trace',
        'G18',
        'G71',
        diameters ? 'DIAMON' : 'DIAMOF',
        `G0 ${point(piece.elements[0].start)}`,
    ]

    piece.elements.forEach(el => {
        if (el.type === 'line') {
            text.push(`G1 ${point(el.end)}`)
            return
        }
        const sweep = stockArcSweep(el)
        const parts = Math.floor(Math.abs(sweep) / Math.PI) + 1
        for (let i = 1; i <= parts; i++) {
            const end = i === parts ? el.end : pointOnStockArc(el, sweep * i / parts)
            text.push(`G${el.ccw ? 3 : 2} ${point(end)} CR=${fixed(el.radius)}`)
        }
    })

    text.push('M30')
    return text
}
