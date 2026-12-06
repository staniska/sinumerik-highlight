'use babel';

import {STOCK_ARC} from './stockProfile';
import {interpolateAngles, polarAngleNear} from './rotaryAxes'

const fs = require('fs-extra')

export const normalizeFileName = (name) => name.replace(/\./g, '_').toUpperCase()

// `;TOOL:NAME` — the marker naming the tool that works from here on.
//
// One regex for everyone who reads it: the parser (`applyToolMarker`) and the
// Tools panel, which reads the tool off the cursor line and writes a new name
// over it in place. A panel that recognised a spelling the parser ignores
// would offer to edit a marker that does nothing, and one that recognised
// less would write a second marker next to the first.
//
// Anchored at the start of the line, like the parser's: a `;TOOL:` further
// along a line is inside a comment that has already begun, and is not read.
export const TOOL_MARKER_RE = /^(\s*;\s*TOOL:\s*)(\S+)/i

// The name that unloads the tool: `;TOOL:0` means no tool is in the holder from
// that line on. `T0` on a control says exactly that, so the spelling needs no
// explaining to anyone who writes the programs.
//
// Reserved, which is enforced where a name ENTERS — `tools.js::toolFromFile`
// refuses a file declaring `;NAME:0`, by the same rule that refuses a duplicate.
// A machine stocked before this existed can still carry one, and `;TOOL:0` then
// shadows it; that is reported once per parse rather than silently resolved one
// way, because which way it went would be invisible either way.
export const NO_TOOL_NAME = '0'

export const isNoToolName = name => String(name ?? '').trim() === NO_TOOL_NAME

// `{name, start, end}` for the name's span in the line, or null. The span is
// what lets the name be replaced without touching the rest of the line — the
// author's own spacing, a note after the marker.
export function toolMarkerOf(line) {
    const match = String(line ?? '').replace(/\r$/, '').match(TOOL_MARKER_RE)
    if (!match) return null
    return {name: match[2], start: match[1].length, end: match[1].length + match[2].length}
}

// Linear axes carry length values and scale with unitMult (inch/metric).
// Excludes rotary axes (A/B/C) and any spindle axis name (e.g. C1/C2 on a
// lathe), which are angular/degrees and must never be scaled.
export const isLinearAxis = (name) => /^[XYZUVW]$/.test(name)

// The axes a frame is built on. TRANS/MIRROR/ROT name no others — and the
// operands of those words go through the same `checkCoordinates` as a move, so
// since that one learned the additional axes, the frame region has to say that
// it did not. `frame.mirror` holds X/Y/Z alone, and a `TRANS U10` reaching it
// multiplies by `undefined`: the error the row deserves would turn into a NaN
// translation that quietly resets the frame instead.
export const isFrameAxis = (name) => /^[XYZ]$/.test(name)

// Move types, as they appear in `element.type` and in `parseData.moveGroup`.
//
// One place for the four questions the rest of the package keeps asking about
// a canvas element, because they are four DIFFERENT questions and the hand
// written regexes that used to answer them had drifted apart. A thread block
// has a straight path and a tool on it, but it removes no material; an arc
// reaches the canvas already chopped into `G1` chords, so `G2`/`G3` only ever
// appear as a move GROUP, never as a drawn element; and `transform` is drawn
// like a line but is not a move at all.
export const isThreadType = (type) => type === 'G33' || type === 'G34' || type === 'G35'

// Removes material. The one predicate the material trace subtracts with.
export const isCuttingType = (type) => type === 'G0' || type === 'G1'

// Has a programmed straight path, so a tool can be placed along it and a
// holder checked against the part — whether or not it cuts.
export const isPathType = (type) => isCuttingType(type) || isThreadType(type)

// Drawn as a straight segment on the canvas.
export const isSegmentType = (type) => isPathType(type) || type === 'transform'

// A move group that produces a canvas element at all.
export const isMoveGroupType = (type) => isSegmentType(type) || type === 'G2' || type === 'G3'

// Where the additional axes stand, for an element that has no block of its own:
// a chamfer, a fillet, a chord of an arc. Both ends get the same value — those
// elements are a corner or a piece of an arc in the working plane, and an axis
// outside it does not move along them.
//
// An element born of a block already carries its own pair and is left alone,
// the same asymmetry `feed` has (see `feedSnapshot` in primitives.js). An axis
// not yet named anywhere leaves no key: absence is what the panel reads as "not
// programmed", and it is not the same as zero.
//
// Lives here, and takes its state as arguments, because its one caller is
// `CanvasElementsArray.push` in interpretator.js — a file jest cannot even
// import.
export function fillAuxAxes(element, auxAxes, auxPos) {
    (auxAxes ?? []).forEach(axis => {
        if (element[axis] !== undefined) return
        const at = auxPos?.[axis]
        if (at === undefined) return
        element[axis] = at
        element[`${axis}_start`] = at
    })
}

// A feed value is usable only if it computes to a positive finite number.
//
// `calcValue` hands back a string for a literal (`F100`), a number for an
// expression (`F=R1*(R2+3)`) and **null** when the expression could not be
// evaluated — an unclosed bracket, or an R-parameter that was never assigned
// (on a real control it would read as zero, here the name survives and `eval`
// throws). A null reaching `feed.value` is divided by in `time.js` and comes
// out as `Infinity` in the time field, which is why it is caught here instead.
//
// Returns `{value}` or `{error: 'nan' | 'nonpositive'}`. `FB=0` is rejected by
// the control too, and a negative feed has no meaning.
export function normalizeFeedValue(calculated) {
    const value = parseFloat(calculated)
    if (!Number.isFinite(value)) return {error: 'nan'}
    if (value <= 0) return {error: 'nonpositive'}
    return {value}
}

// A wheel event does not say which device it came from, and the two want very
// different sensitivity: a mouse detent is one deliberate act, a trackpad sends
// a stream of events for one swipe of a finger. So this reads the numbers. A
// mouse reports whole detents — an exact multiple of 100 or 120 pixels, or a
// count of lines, which nothing but a wheel reports. A trackpad reports the
// distance the fingers moved: small, arbitrary, and many times a second.
//
// The doubt is resolved towards the mouse on purpose. Taking a trackpad for a
// mouse costs one step too many; taking a mouse for a trackpad would mean
// several clicks of the wheel for one step, which is worse than being too eager.
export function wheelIsMouse(e) {
    if (e.deltaMode !== 0) return true
    const delta = Math.abs(e.deltaY)
    if (delta < 100) return false
    return delta % 100 === 0 || delta % 120 === 0
}

// Sinumerik string literals may contain spaces ("HELLO WORLD"), but the parser
// tokenizes rows with programRow.split(' '), which would tear such literals
// apart. We mask spaces *inside double-quoted literals* with a sentinel before
// parsing (maskStringSpaces), let the masked strings flow through the whole
// evaluation core untouched (comparison / assignment / << concatenation stay
// consistent because the sentinel is just an ordinary char everywhere), and
// unmask only at the "leaves" where a string leaves the interpreter:
//   - MSG          → shown to the user
//   - EXECSTRING   → re-executed as G-code (needs real spaces to re-tokenize)
//   - WRITE        → future, writes to file/screen
//   - error texts  → echo program source back to the user
// READ (future) is symmetric: mask spaces on input and everything stays consistent.
//
// The sentinel is a single Private-Use-Area char: it never occurs in G-code,
// keeps substring/indexOf offsets intact (single char), and is regex/eval-safe.
export const STRING_SPACE_SENTINEL = String.fromCharCode(0xE000)

// Replace spaces inside double-quoted literals with the sentinel. Non-greedy
// per-literal ("[^"]*") so structural spaces between literals / around << are
// left untouched. Only double quotes — single quotes are binary/hex constants.
export const maskStringSpaces = (line) =>
    typeof line === 'string'
        ? line.replace(/"[^"]*"/g, m => m.split(' ').join(STRING_SPACE_SENTINEL))
        : line

// Reverse of maskStringSpaces. Safe to call on any string (no-op without a
// sentinel), so leaves can unmask unconditionally.
export const unmaskStringSpaces = (str) =>
    typeof str === 'string' ? str.split(STRING_SPACE_SENTINEL).join(' ') : str

// Subdivide a canvas element into smaller pieces for slow-debug animation.
// step = max(1, 0.16 × length^0.7) → ~4mm pieces at 100mm, ~20mm at 1000mm.
// `auxAxes` is passed in rather than read from the parse state, so this module
// stays free of `View` and testable without a harness. The list cannot be
// discovered from the element's own keys either: the block that names an axis
// first carries the end alone, and everything else on an element — `row`,
// `feed`, `RND`, the arc centres — would have to be blacklisted to tell an axis
// from a field, which the next new field would quietly break.
export function subdivideElement(element, auxAxes = [], maxPieces = Infinity) {
    const axes = ['X', 'Y', 'Z']
    const len  = Math.sqrt(axes.reduce((s, ax) => s + (element[ax] - element[`${ax}_start`]) ** 2, 0))
    if (len <= 1) return [element]
    const result = []
    // A shallow copy, deliberately. The deep one this replaces was 6x the cost
    // of the whole function on a roughing pass, and it was also lossy: JSON
    // turns NaN into null, which `Number.isNaN` does not catch and arithmetic
    // reads as zero. `structuredClone` keeps NaN but measured *slower* than
    // JSON, so it buys nothing here.
    //
    // Nothing writes into a piece's nested state (`feed`, `activeTool`,
    // `toolDef`, `spindleSpeed`, `callStack`), so sharing it between the pieces
    // and the block they came from is safe: the one place that mutates an
    // element, `el.value` for the program end, works on `pause` elements, which
    // buildAnimationPieces passes through whole and never subdivides. The tool
    // caches (`geometry._colliders`, `section._mesh2d`) live on the geometry
    // objects in `View.sinumerikView.toolGeometry`, looked up by path, so they
    // were shared across every element already.
    // Decided once per block rather than once per piece: none of it depends on
    // which piece is being built, and a program using no additional axis then
    // pays an empty list per piece instead of a walk over one.
    const aux = auxAxes
        .filter(axis => element[axis] !== undefined)
        .map(axis => ({axis, from: element[`${axis}_start`], to: element[axis]}))

    // Which slice of its block's length a piece covers, for a thread block.
    // Its marks sit at whole revolutions measured from the block's own start,
    // so a piece has to know where in the block it is to draw the ones that
    // fall inside it.
    //
    // A FRACTION of the block rather than a count of revolutions: under
    // G34/G35 the pitch changes along the block, so the two are not
    // proportional and only the fraction can be interpolated linearly.
    const thread = element.thread
        ? {from: element.thread_from ?? 0, to: element.thread_to ?? 1}
        : null

    // Where the pieces are cut, as fractions of the block from 0 to 1.
    //
    // A thread block is cut at its own TURNS rather than at an even step: the
    // tool is drawn at the end of the piece that has been reached, so cutting
    // anywhere else draws the insert between two turns — hanging in the crest
    // instead of standing in the groove it is cutting. Every boundary being a
    // mark is also every frame of the animation being a revolution, which is
    // the thing the block is actually made of.
    const bounds = threadBounds(element, thread) ?? evenBounds(len, maxPieces)
    const nums = bounds.length - 1

    for (let i = 0; i < nums; i++) {
        const at0 = bounds[i]
        const at1 = bounds[i + 1]
        const sub = {...element}
        axes.forEach(ax => {
            sub[`${ax}_start`] = element[`${ax}_start`] + (element[ax] - element[`${ax}_start`]) * at0
            sub[ax]            = element[`${ax}_start`] + (element[ax] - element[`${ax}_start`]) * at1
        })

        aux.forEach(({axis, from, to}) => {
            if (Number.isFinite(from)) {
                sub[`${axis}_start`] = from + (to - from) * at0
                sub[axis]            = from + (to - from) * at1
                return
            }
            // The block that names the axis first: there is no value to come
            // from, so nothing can be divided. The axis arrives at the end of
            // the block and the pieces before it carry no key — which is what
            // the panel reads as "not programmed yet", so it keeps saying
            // nothing about the axis until the block that names it is done.
            if (i === nums - 1) {
                sub[`${axis}_start`] = to
                sub[axis] = to
            } else {
                delete sub[axis]
                delete sub[`${axis}_start`]
            }
        })

        if (element.rotaryMotion) {
            const {from, to} = element.rotaryMotion
            sub.rotaryMotion = {
                from: interpolateAngles(from, to, at0),
                to: interpolateAngles(from, to, at1),
            }
        }

        if (element.transmitAxis) {
            const axis = element.transmitAxis
            const start = element[axis + '_start']
            const stop = element[axis]
            sub[axis + '_start'] = polarAngleNear(sub.X_start, sub.Y_start, start)
            sub[axis] = at1 === 1 ? stop : polarAngleNear(sub.X, sub.Y, sub[axis + '_start'])
        }

        if (thread) {
            sub.thread_from = thread.from + (thread.to - thread.from) * at0
            sub.thread_to = thread.from + (thread.to - thread.from) * at1
        }

        result.push(sub)
    }
    return result
}

// An even step, which is what every block but a thread is cut at:
// max(1, 0.16 × length^0.7) → ~4 mm pieces at 100 mm, ~20 mm at 1000 mm.
function evenBounds(len, maxPieces) {
    const step = Math.max(1, 0.16 * Math.pow(len, 0.7))
    const nums = Math.min(Math.round(len / step), maxPieces)
    const bounds = []
    for (let i = 0; i <= nums; i++) bounds.push(i / nums)
    return bounds
}

// The turns of a thread block, as the fractions to cut it at — or null when
// this is not one, or carries no turn to cut at.
//
// Bounded by `MAX_MARKS_PER_BLOCK` upstream, so a pitch typo cannot turn one
// block into a hundred thousand pieces of animation.
function threadBounds(element, thread) {
    const marks = element.thread?.marks
    if (!thread || !marks || !marks.length) return null

    const span = thread.to - thread.from
    if (!(span > 0)) return null

    const bounds = [0]
    marks.forEach(mark => {
        // The mark is a fraction of the BLOCK; the piece being divided may be
        // a slice of it (nothing subdivides twice today, but the slice is what
        // the field means).
        const at = (mark - thread.from) / span
        if (at > bounds[bounds.length - 1] + 1e-9 && at < 1 - 1e-9) bounds.push(at)
    })
    bounds.push(1)
    return bounds.length > 2 ? bounds : null
}

// Read a program file as an array of lines.
// Prefers the live editor buffer if the file is open in Pulsar so that
// unsaved changes in the subroutine are picked up without saving.
export async function readProgramLines(filePath) {
    const openEditor = atom.workspace.getTextEditors().find(e => e.getPath() === filePath)
    if (openEditor) return openEditor.getText().split('\n')
    return (await fs.promises.readFile(filePath, 'utf8')).split('\n')
}

// Read shape program (blank / contour / any future shape) lines from disk,
// ignoring unsaved buffer changes. The visual difference between live
// trajectory (buffer) and saved shape (disk) makes shape edits immediately
// visible while editing.
export async function readShapeLines(filePath) {
    return (await fs.promises.readFile(filePath, 'utf8')).split('\n')
}

const BOUNDING_BEGIN_RE = /^\s*;\s*BOUNDING_CONTOUR_BEGIN\b/
const BOUNDING_END_RE   = /^\s*;\s*BOUNDING_CONTOUR_END\b/

// Extract the bounding-contour block from a subroutine source.
// Returns { body, beginRow, endRow } where body is the array of inner
// lines with the leading `;` and surrounding whitespace stripped, or
// null when no block is present. Logs a warning and returns null on
// malformed input (duplicate BEGIN, END without BEGIN, BEGIN without END).
export function extractBoundingContourBlock(lines) {
    let beginIdx = -1
    let endIdx = -1

    for (let i = 0; i < lines.length; i++) {
        if (BOUNDING_BEGIN_RE.test(lines[i])) {
            if (beginIdx !== -1) {
                console.warn(`extractBoundingContourBlock: duplicate BEGIN at line ${i + 1}`)
                return null
            }
            beginIdx = i
            continue
        }
        if (BOUNDING_END_RE.test(lines[i])) {
            if (beginIdx === -1) {
                console.warn(`extractBoundingContourBlock: END without BEGIN at line ${i + 1}`)
                return null
            }
            endIdx = i
            break
        }
    }

    if (beginIdx === -1) return null
    if (endIdx === -1) {
        console.warn('extractBoundingContourBlock: BEGIN without matching END')
        return null
    }

    const body = []
    for (let i = beginIdx + 1; i < endIdx; i++) {
        const raw = lines[i]
        if (!raw.trim().length) continue
        if (!/^\s*;/.test(raw)) {
            console.warn(`extractBoundingContourBlock: non-comment line at ${i + 1} ignored: ${raw}`)
            continue
        }
        const stripped = raw.replace(/^\s*;\s*/, '').trimEnd()
        if (stripped.length > 0) body.push(stripped)
    }
    return { body, beginRow: beginIdx, endRow: endIdx }
}

// Build the slow-debug animation list, and say where each piece came from.
//
// `frameOf[i]` is the index in `canvas` of the program block piece `i` belongs
// to, and `endFracOf[i]` how far along that block the piece ends. The material
// trace runs on blocks, not pieces — a compensated block takes its correction
// up across the whole block, so a piece of one is not a smaller block — and
// these two arrays are what let it tell which block the animation is inside and
// how much of it to show.
export function buildAnimationPieces(canvas, auxAxes = []) {
    const elements = []
    const frameOf = []
    const endFracOf = []
    let inInitialApproach = true

    ;(canvas ?? []).forEach((element, frame) => {
        if (element.type === 'msg' || element.type === 'pause') {
            elements.push(element)
            frameOf.push(frame)
            endFracOf.push(1)
            return
        }
        // The approach from the parser's far-away start can span several rapid blocks.
        const endsApproach = inInitialApproach && element.type !== 'G0' && isPathType(element.type) &&
            ['X', 'Y', 'Z'].some(axis => {
                const travel = element[axis] - element[`${axis}_start`]
                return Number.isFinite(travel) && travel !== 0
            })
        if (endsApproach) inInitialApproach = false
        const pieces = inInitialApproach && element.type === 'G0'
            ? subdivideElement({...element, rapidSpeedMultiplier: 10}, auxAxes, 5)
            : subdivideElement(element, auxAxes)
        pieces.forEach((sub, i) => {
            elements.push(sub)
            frameOf.push(frame)
            // How much of the block has been drawn once this piece is. The
            // count of pieces says it only while they are all the same length,
            // which a thread block's are not — it is cut at its turns.
            endFracOf.push(sub.thread_to ?? (i + 1) / pieces.length)
        })
    })

    return {elements, frameOf, endFracOf}
}

// The MSG in force once `idx` animation pieces have been drawn.
//
// The hanging message is a function of the position, not a state machine: that
// is what makes rewinding work. Scrubbing the progress bar only moves
// `drawnElementsNums` and redraws, so whoever shows the message asks this again
// and gets the message that belongs to the new position.
//
// Walks back from the last drawn piece. `idx` pieces drawn means pieces
// `0..idx-1`, so a MSG standing exactly at `idx` has not been reached yet and
// does not count. An empty value (`MSG()` or `MSG("")`) is a real answer — it is
// how a program takes its message down — and comes back as ''.
export function stickyMsgAt(elements, idx) {
    const list = elements ?? []
    for (let i = Math.min(idx, list.length) - 1; i >= 0; i--) {
        if (list[i]?.type === 'msg') return list[i].value ?? ''
    }
    return ''
}

// Which program blocks the trace owes, and which one is only being shown.
//
// `pieceLimit` is how many animation pieces have been drawn. A block is applied
// once its last piece is drawn; the block the animation is inside is handed back
// as `partial` instead, for the overlay that paints without applying.
//
// Without the mapping (slow debug off, or a stale list) pieces ARE blocks.
export function traceFrameTarget(frameOf, endFracOf, pieceLimit, frameCount) {
    if (!frameOf || frameOf.length !== (endFracOf?.length ?? -1)) {
        return {limit: Math.min(pieceLimit, frameCount), partial: null}
    }

    const limit = pieceLimit >= frameOf.length ? frameCount : frameOf[pieceLimit]
    if (pieceLimit <= 0) return {limit, partial: null}

    const index = frameOf[pieceLimit - 1]
    const fraction = endFracOf[pieceLimit - 1]
    const partial = index >= limit && fraction < 1 ? {index, fraction} : null
    return {limit, partial}
}


// Pull a flagged shape — the blank or the contour — off the front of a canvas.
//
// Both are parsed into the canvas ahead of the program and carry a flag; this
// takes them back out, in place, and closes the ring: element[0] was the
// approach move and is dropped, and a connector joins the last edge back to the
// start of the first real one.
//
// Shared by `single-line-debug.js::extractBlankAndContour`, which does it for
// the drawing, and by the IPS pre-pass, which does it for a program it is only
// measuring — and must not touch the panel while doing so.
export function extractFlaggedShape(canvas, kind) {
    if (!canvas || !canvas.length || canvas[0]?.[kind] === undefined) return []

    let result = []
    while (canvas.length && canvas[0]?.[kind] !== undefined) result.push(canvas.shift())

    result = result.filter(el => el.type?.match(/G[0-3]/))

    if (result.length > 1) {
        const axes_names = ['X', 'Y', 'Z']
        const connector = {...result[result.length - 1]}
        delete connector[STOCK_ARC]
        axes_names.forEach(axis => {
            connector[axis] = result[1][`${axis}_start`]
            connector[`${axis}_start`] = result[result.length - 1][axis]
        })
        result.shift()
        result.push(connector)
    }
    return result
}


// The program files of one folder, as `{name, path}` — the uppercase basename
// and the path, the way `progParser` builds its subroutine list.
//
// One scan, two users: resolving an `ips` reference by name, and the
// autocomplete behind the Blank / IPS / Contour fields. An unreadable folder is
// no folder, not an error: both callers ask about several and only care what
// they find.
export async function programFilesIn(dir) {
    let files
    try {
        files = await fs.promises.readdir(dir)
    } catch (e) {
        return []
    }
    return files
        .filter(file => /\.(MPF|SPF)$/i.test(file))
        // Forward slash even on Windows, as `progParser` builds them: the two
        // lists meet in `parseData.calledSubroutines`, which compares paths.
        .map(file => ({name: file.slice(0, file.lastIndexOf('.')).toUpperCase(), path: `${dir}/${file}`}))
}
