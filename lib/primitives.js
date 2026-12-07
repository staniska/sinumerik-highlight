'use babel';

const fs = require("fs-extra");
const fsPromises = fs.promises;

import View from './sinumerik';
import sinumerikMath from './degreesMath';
import {normalizeFileName, readProgramLines, unmaskStringSpaces, isLinearAxis, isFrameAxis, isThreadType, isMoveGroupType, isSegmentType} from './utils';
import {mathParse, calcValue} from './mathParser';
import {threadMarks, resolveThreadPitch, MAX_MARKS_PER_BLOCK} from './threadMarks';
import {interpolateAngles, machineFor, rotaryAxis, rotaryEnabled, setRotaryFrame, spindleAxis, spindleNumber, resetSpindleAngle, updateTransmitAngle} from './rotaryAxes';
import {getCoordinatesInFrame, getCoordinatesInBase, generateFrame} from './coordinates';
import {insertChr, insertRnd, insertRndArcArc} from './element-insert';
import {parseAutoComment} from './inner-comment';
import stringParse from './stringParse';
import {intValue} from './defParser';
import {STOCK_ARC, planarStockArc} from './stockProfile';

const myMath = new sinumerikMath();

const DEG_FULL = 360;
const DEG_HALF = 180;
const CR_EPSILON = 1e-4;

// The feed an element was cut at, taken when the element is CREATED rather
// than when it is pushed.
//
// An element carrying RND/CHR/CHF waits in `prevMove` and reaches the canvas
// only on the next move block — by then the modal `F` of that next block is
// already applied, and a block-local `FB` is gone entirely.
// `CanvasElementsArray.push` (interpretator.js) fills `feed` in only when it is
// still missing, so every element that is not pre-stamped here keeps its old
// push-time snapshot.
//
// Only `feed` is pre-stamped on purpose. The other modal fields stamped at push
// time (`offn`, `toolRadiusCompensation`, `toolDef`…) are read by the
// compensation and material-trace geometry, and shifting their timing would
// shift that geometry with them. `feed` is read by `time.js` alone.
const feedSnapshot = () => {
    const parseData = View.sinumerikView.parseData;
    return parseData.blockFeed != null
        ? {...parseData.feed, value: parseData.blockFeed}
        : {...parseData.feed};
}

//generate canvas element
// The move group this block runs under: the G word written in it, or the modal
// one if it names none.
//
// Needed because the modal assignment happens inside `generateCanvasPrimitives`,
// which `parseRows` calls after it has already walked the operators — so
// anything in that earlier walk which depends on the group (F, which is a feed
// on most blocks and the change of thread pitch on G34/G35) would otherwise be
// reading the PREVIOUS block's group.
export function blockMoveGroup(primitive) {
    const written = (primitive?.operators ?? []).find(op => op && op.type === 'moveGroup')
    return written ? written.value : View.sinumerikView.parseData.moveGroup
}

// Apply a parsed feed/spindle word. G95 without G96 in this block also leaves
// constant surface speed; inspect parsed operators, not text or the prior mode.
export function applyFeedSpindleMode(pd, mode, primitive) {
    if (mode === 'G96' || mode === 'G97') {
        pd.spindleSpeed.type = mode
    } else {
        pd.feed.type = mode
        if (mode === 'G95' && !primitive.operators.some(op =>
            op.type === 'generalGroup15' && op.value === 'G96')) {
            pd.spindleSpeed.type = 'G97'
        }
    }
}

// What a thread block's pitch vector, SF and F mean, and where the marks of its
// revolutions fall. G33, G34 and G35; see docs/thread-g33-plan.md and the
// formula in lib/threadMarks.js.
//
// Called once the operator loop of `generateCanvasPrimitives` has run, so that
// `parseData.moveGroup` is final. It has to be: the codes are modal, and a
// continuation block of a thread chain — the run-out of a thread is the usual
// one — carries no G word at all.
//
// Returns the description to hang on the element, or null with the reason
// already in `parseData.errors`. A refused block still draws its line; it just
// has no marks and breaks the chain.
function resolveThreadBlock({primitive, move, centers, sf, coordsInFrame, programName, row}) {
    const pd = View.sinumerikView.parseData
    const say = (text) => {
        pd.errors.push({text: `${text} prog ${programName} row ${row + 1}`, row})
        return null
    }
    const kind = pd.moveGroup
    const plane = pd.planeCircleAxes ?? []

    // A shape file describes material, not a cut: BLANK and CONTOUR are
    // outlines, and so is a bounding-contour block. Left unsaid, a thread block
    // in one of them would be pushed into `contourElements` as a plain line
    // (further down this file) and become a piece of the contour — while the
    // fill, which reads only G0/G1, would not show it. A contour that exists in
    // the elements and not in the fill is worse than a refusal.
    if (pd.inShapeParse) {
        return say(`${kind} has no place in a shape file — a blank or a contour is an outline, not a cut.`)
    }

    if (pd.toolRadiusCompensation === 'G41' || pd.toolRadiusCompensation === 'G42') {
        return say(`${kind} under ${pd.toolRadiusCompensation}: a thread is never cut with tool radius compensation.`)
    }

    // Axes, one pitch vector, SF — and F for G34/G35. Nothing else. A thread
    // block has no corner to round and no arc to close, so any of those words
    // in it is a typo that would otherwise be acted on silently.
    const banned = new Set()
    ;(primitive.operators ?? []).forEach(op => {
        if (!op) return
        if (op.type === 'coordinate' && ['RND', 'CHR', 'CHF', 'AP', 'RP'].includes(op.subtype)) banned.add(op.subtype)
        if (op.type === 'coordinate' && op.modificator && op.modificator.ang !== undefined) banned.add('ANG')
        if (op.type === 'Move modificator') banned.add('ANG')
        if (op.type === 'circle_AR') banned.add('AR')
        if (op.type === 'circle_CR') banned.add('CR')
        if (op.type === 'TURN') banned.add('TURN')
    })
    if (banned.size) return say(`${[...banned].join(', ')} cannot be used in a thread block.`)

    // `I=AC(...)` and `I=IC(...)` are the arc-centre forms. A pitch is written
    // plain, so the subtype being there at all is the mistake.
    const vectors = {}
    for (const name of Object.keys(centers)) {
        if (centers[name].subtype) {
            return say(`${name}=${centers[name].subtype}(...) is an arc-centre form and cannot be a thread pitch.`)
        }
        vectors[name] = centers[name].value
    }

    const travels = {}
    for (const ax of ['X', 'Y', 'Z']) {
        travels[ax] = (move[ax] !== undefined ? move[ax] : coordsInFrame[ax]) - coordsInFrame[ax]
    }

    const lead = resolveThreadPitch({vectors, travels, planeVectors: plane})
    if (lead.error === 'noPitch') return say(`${kind} needs a thread pitch: ${plane.join(' or ')} in this plane.`)
    if (lead.error === 'manyPitch') return say(`Only one pitch vector per thread block, found ${lead.names.join(' and ')}.`)
    if (lead.error === 'offPlane') return say(`${lead.name} is not a pitch vector of the active plane — use ${plane.join(' or ')}.`)
    if (lead.error === 'pitch') return say(`A thread pitch must be greater than zero.`)
    if (lead.error === 'noTravel') return say(`A thread block that does not move has no thread.`)
    if (lead.error === 'axisStill') return say(`The pitch is given as ${lead.name} but the block does not move ${lead.axis}.`)
    if (lead.error === 'shortAxis') {
        return say(`The pitch must be given for the axis that travels furthest: ${lead.name} travels ${lead.travel.toFixed(3)} mm, the block ${lead.longest.toFixed(3)} mm.`)
    }
    if (lead.error) return say(`Thread pitch error (${lead.error}).`)

    // F on a G34/G35 block is the change of pitch in mm/rev², not a feedrate —
    // see the matching branch in interpretator.js, which leaves the modal feed
    // alone for exactly these two codes.
    let pitchChange = 0
    if (kind === 'G34' || kind === 'G35') {
        const op = (primitive.operators ?? []).find(o => o && o.type === 'F_feed')
        if (!op) return say(`${kind} needs F, the change of pitch in mm/rev².`)
        const raw = parseFloat(calcValue(op.value, programName, row))
        if (!Number.isFinite(raw) || raw <= 0) {
            return say(`F${op.value} is not a usable change of pitch — it carries no sign, G34 raises the pitch and G35 lowers it.`)
        }
        pitchChange = (kind === 'G34' ? 1 : -1) * raw * pd.unitMult
    }

    // SF sets the phase of the chain; without it the block carries on from
    // wherever the previous one left off. It is the start angle of the thread,
    // so the counting origin moves back by SF/360 of a pitch and the first
    // crest of this start lands that much early — which is exactly how the
    // starts of a multi-start thread are offset from one another.
    let phaseIn = pd.threadPhase ?? 0
    if (sf !== undefined) {
        const angle = parseFloat(calcValue(sf, programName, row))
        if (!Number.isFinite(angle) || angle < 0 || angle > 360) {
            return say(`SF=${sf} is outside 0…360 degrees.`)
        }
        phaseIn = angle / 360
    }

    // Constant surface speed and a thread cannot both be true: the pitch is a
    // distance per revolution, and under G96 the revolutions change with the
    // diameter. Reported rather than acted on — the marks are still where the
    // pitch says they are, and the machine is where this has to be fixed.
    // Once per parse, not once per block: G96 is modal, so a thread cut under it
    // is every block of the thread — a program with two thousand of them turned
    // PARSE OK into two thousand identical complaints. Same reason the "tool is
    // not in the list" report is deduplicated.
    if (pd.spindleSpeed?.type === 'G96' && !pd.threadG96Reported) {
        pd.threadG96Reported = true
        pd.errors.push({
            text: `${kind} under G96: a thread needs constant spindle speed (G97). prog ${programName} row ${row + 1}`,
            row,
        })
    }

    const run = threadMarks({travel: lead.travel, pitch: lead.pitch, pitchChange, phaseIn})
    if (run.error === 'tooMany') {
        return say(`${run.count} thread turns in one block — more than the ${MAX_MARKS_PER_BLOCK} this draws. Check the pitch.`)
    }
    if (run.error === 'unreachable') {
        return say(`G35: the pitch reaches zero after ${run.reachable.toFixed(3)} mm, short of the ${lead.travel.toFixed(3)} mm this block travels.`)
    }
    if (run.error) return say(`Thread error (${run.error}).`)

    return {
        kind,
        name: lead.name,
        axis: lead.axis,
        pitch: lead.pitch,
        pitchChange,
        turns: run.turns,
        endPitch: run.endPitch,
        phaseIn,
        phaseOut: run.phaseOut,
        marks: run.marks,
    }
}

export function flushPendingMove(programName) {
    const pd = View.sinumerikView.parseData
    const pending = pd.prevMove?.[0]
    if (!pending) return
    if (/^G[23]$/.test(pending.type)) generateCirclePrimitives(programName)
    else pd.canvas.push(pending)
    pd.prevMove.shift()
}

// Commands are applied to the live channel, including in ordinary subroutines.
function applyRotaryCommand(view, operator, programName) {
    const pd = view.parseData
    const machine = machineFor(view)
    const enabled = rotaryEnabled(view)
    if (operator.type === 'transformation') {
        const next = operator.value === 'TRAFOOF' ? null : operator.value
        if (next === pd.transformation) return
        flushPendingMove(programName)
        const wasTransmit = pd.transformation === 'TRANSMIT'
        if (wasTransmit) updateTransmitAngle(pd, machine, {...pd.axesPos})
        pd.transformation = next
        if (next === 'TRANSMIT') updateTransmitAngle(pd, machine, {...pd.axesPos})
        setRotaryFrame(pd, enabled ? pd.rotaryAngles ?? {} : {})
        return
    }

    const main = spindleNumber(machine?.firstSpindle?.num)
    const master = pd.masterSpindleNum ?? main
    const targets = operator.spindles ?? [operator.command === 'SETMS' ? main : master]
    if (operator.command === 'SETMS') pd.masterSpindleNum = targets[0]
    if (machine?.machineType === 'Lathe' && main !== null &&
        operator.command !== 'SPCON' && targets.includes(main)) {
        flushPendingMove(programName)
        resetSpindleAngle(pd, spindleAxis(machine), enabled)
    }
}

export function generateCanvasPrimitives(primitives, programName, row) {
    const view = View.sinumerikView
    const pd = view.parseData
    const command = primitives.operators[0]
    if (command?.type === 'transformation' || command?.type === 'spindleCommand') {
        applyRotaryCommand(view, command, programName)
        return
    }
    const machine = machineFor(view)
    const enabled = rotaryEnabled(view)
    const initialAngles = pd.rotaryAngles ?? {}
    const rotaryMoves = primitives.operators.filter(op => op.type === 'coordinate' && rotaryAxis(op.name, machine))
    if (enabled && rotaryMoves.length) flushPendingMove(programName)
    const elementId = pd.elementIdCounter++;

    const vectorInFrame = getCoordinatesInFrame({
        X: View.sinumerikView.parseData.axesPos.X,
        Y: View.sinumerikView.parseData.axesPos.Y,
        Z: View.sinumerikView.parseData.axesPos.Z
    });
    const coordsInFrame = {X: vectorInFrame[0], Y: vectorInFrame[1], Z: vectorInFrame[2]};

    let plane_Axes = View.sinumerikView.parseData.planeFirstAxes

    //region pole
    const pole = {};
    //check G111-112 (Pole)
    primitives.operators.forEach(function (operator) {
        if (operator.type === 'Pole') {
            pole.type = operator.value;
            primitives.operators.forEach(function (operator) {
                if (operator.type === 'coordinate') {
                    pole[operator.name] = parseFloat(operator.value);
                }
            });
        }
    });
    if (pole.type) {
        if (pole.X && View.sinumerikView.parseData.diamon) {
            pole.X *= 2
        }
        if (pole.type == 'G110') {
            if (pole.X != undefined) {
                View.sinumerikView.parseData.pole.X = coordsInFrame.X + pole.X;
            }
            if (pole.Y != undefined) {
                View.sinumerikView.parseData.pole.X = coordsInFrame.Y + pole.Y;
            }
            if (pole.Z != undefined) {
                View.sinumerikView.parseData.pole.Z = coordsInFrame.Z + pole.Z;
            }
        }
        if (pole.type == 'G111') {
            if (pole.X != undefined) {
                View.sinumerikView.parseData.pole.X = pole.X;
            }
            if (pole.Y != undefined) {
                View.sinumerikView.parseData.pole.Y = pole.Y;
            }
            if (pole.Z != undefined) {
                View.sinumerikView.parseData.pole.Z = pole.Z;
            }
        }
        if (pole.type == 'G112') {
            if (pole.X != undefined) {
                View.sinumerikView.parseData.pole.X = View.sinumerikView.parseData.pole.X + pole.X;
            }
            if (pole.Y != undefined) {
                View.sinumerikView.parseData.pole.Y = View.sinumerikView.parseData.pole.Y + pole.Y;
            }
            if (pole.Z != undefined) {
                View.sinumerikView.parseData.pole.Z = View.sinumerikView.parseData.pole.Z + pole.Z;
            }
        }

        View.sinumerikView.parseData.pole.AP = myMath.atan2((coordsInFrame[plane_Axes[1]] - View.sinumerikView.parseData.pole[plane_Axes[1]]), (coordsInFrame[plane_Axes[0]] - View.sinumerikView.parseData.pole[plane_Axes[0]]));
        View.sinumerikView.parseData.pole.RP = Math.sqrt((coordsInFrame[plane_Axes[1]] - View.sinumerikView.parseData.pole[plane_Axes[1]]) ** 2 + (coordsInFrame[plane_Axes[0]] - View.sinumerikView.parseData.pole[plane_Axes[0]]) ** 2);
        return;
    }
    //endregion

    const move = {};
    // The pitch vectors and SF of a thread block, kept aside while the loop
    // runs: what they mean depends on the move group, and the move group is
    // only final once the loop is over.
    const threadCenters = {};
    let threadSF;
    primitives.operators.forEach(function (operator) {
        //if !moveGroup & operator type == 'coordinates' => generate error
        if (!View.sinumerikView.parseData.moveGroup && operator.type === 'coordinate') {
            View.sinumerikView.parseData.errors.push({
                text: `coordinate ${operator.name} without move (eg G1, G2).  prog ${programName} row ${row + 1}`,
                row: row
            });
        }
        if (operator.type === 'Plane') {
            if (operator.value !== pd.plane) flushPendingMove(programName)
            View.sinumerikView.parseData.plane = operator.value;
        }

        if (operator.type === 'moveGroup') {
            View.sinumerikView.parseData.moveGroup = operator.value;

            //Обработка зекральности
            if (View.sinumerikView.parseData.moveGroup.match(/G[23]$/) &&
                View.sinumerikView.parseData.frame.mirror[plane_Axes[0]] * View.sinumerikView.parseData.frame.mirror[plane_Axes[1]] === -1) {
                View.sinumerikView.parseData.moveGroup =
                    View.sinumerikView.parseData.moveGroup === 'G2' ? 'G3' : 'G2'
            }

        }

        if (operator.type === 'coordinate') {
            if (!operator.subtype || operator.subtype === 'AC') {
                move[operator.name] = parseFloat(operator.value);
            } else {
                if (operator.subtype === 'IC') {
                    if (View.sinumerikView.parseData.diamon && View.sinumerikView.parseData.diam90 && operator.name === 'X') {
                        operator.value *= 2;
                    }
                    const previous = isFrameAxis(operator.name) ? coordsInFrame[operator.name] : pd.auxPos?.[operator.name] ?? 0;
                    move[operator.name] = previous + parseFloat(operator.value);
                } else if (operator.subtype === 'AP' || operator.subtype === 'RP') {
                    move[operator.subtype] = parseFloat(operator.value);
                } else if (operator.subtype === 'RND') {
                    move[operator.subtype] = parseFloat(operator.value);
                } else if (operator.subtype === 'CHR') {
                    move[operator.subtype] = parseFloat(operator.value);
                } else if (operator.subtype === 'CHF') {
                    move[operator.subtype] = parseFloat(operator.value);
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Coordinate modifier ${operator.subtype} not supported.  prog ${programName} row ${row + 1}`,
                        row: row
                    });
                }
            }
            if (operator.modificator && operator.modificator.ang) {
                let axes = View.sinumerikView.parseData.planeFirstAxes;

                //Mirror (обработка зеркальности)
                operator.modificator.ang *= View.sinumerikView.parseData.frame.mirror[axes[1]]
                if (View.sinumerikView.parseData.frame.mirror[axes[0]] === -1) {
                    operator.modificator.ang = DEG_HALF - operator.modificator.ang
                }

                if (operator.name == axes[1]) {
                    const distance = move[axes[1]] - coordsInFrame[axes[1]];
                    while (operator.modificator.ang < 0) {
                        operator.modificator.ang += DEG_FULL;
                    }
                    while (operator.modificator.ang >= DEG_FULL) {
                        operator.modificator.ang -= DEG_FULL;
                    }
                    if ((operator.modificator.ang < DEG_HALF && distance > 0) || (operator.modificator.ang > DEG_HALF && distance < 0)) {
                        if (move[axes[0]] && move[axes[1]]) {
                            View.sinumerikView.parseData.errors.push({
                                text: `ANG & 2 axes in one command.  prog ${programName} row ${row + 1}`,
                                row: row
                            });
                        }

                        move[axes[0]] = coordsInFrame[axes[0]] + distance / Math.tan(((operator.modificator.ang % DEG_HALF) / DEG_HALF) * Math.PI);
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `ANG direction error.  prog ${programName} row ${row + 1}`,
                            row: row
                        });
                    }
                }
                if (operator.name == axes[0]) {
                    const distance = move[axes[0]] - coordsInFrame[axes[0]];
                    while (operator.modificator.ang < 0) {
                        operator.modificator.ang += DEG_FULL;
                    }
                    while (operator.modificator.ang >= DEG_FULL) {
                        operator.modificator.ang -= DEG_FULL;
                    }
                    if ((operator.modificator.ang > 90 && operator.modificator.ang < 270 && distance < 0) || ((operator.modificator.ang < 90 || operator.modificator.ang > 270) && distance > 0)) {
                        if (move[axes[0]] && move[axes[1]]) {
                            View.sinumerikView.parseData.errors.push({
                                text: `ANG & 2 axes in one command.  prog ${programName} row ${row + 1}`,
                                row: row
                            });
                        }
                        move[axes[1]] = coordsInFrame[axes[1]] + distance * Math.tan(((operator.modificator.ang % DEG_HALF) / DEG_HALF) * Math.PI);
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `ANG direction error.  prog ${programName} row ${row + 1}`,
                            row: row
                        });
                    }
                }

            }
        }

        if (operator.type == 'circleCenter') {
            // Taken raw, before the three things the arc-centre branch below
            // does to it: adding the current coordinate, mirroring, and halving
            // `I` under DIAMON. A thread pitch is none of those — it is a
            // length, and the only thing it shares with an arc centre is
            // `unitMult`, which the tokenizer has already applied.
            threadCenters[operator.name] = {
                value: parseFloat(operator.value),
                subtype: operator.subtype,
            };

            let axis;
            if (operator.name == 'I') {
                axis = 'X'
            }
            if (operator.name == 'J') {
                axis = 'Y'
            }
            if (operator.name == 'K') {
                axis = 'Z'
            }

            if (!operator.subtype || operator.subtype == 'IC') {
                move[operator.name] = coordsInFrame[axis] + parseFloat(operator.value) * View.sinumerikView.parseData.frame.mirror[axis];
            } else if (operator.subtype == 'AC') {
                move[operator.name] = parseFloat(operator.value) * View.sinumerikView.parseData.frame.mirror[axis]
            } else {
                View.sinumerikView.parseData.errors.push({
                    text: `Circle center syntax error.  prog ${programName} row ${row + 1}`,
                    row: row
                });
            }
        }
        if (operator.type == 'circle_AR') {
            move.circle_AR = operator.value;
        }
        if (operator.type == 'circle_CR') {
            move.circle_CR = operator.value;
        }
        if (operator.type == 'TURN') {
            move.Turn = operator.value;
        }
        if (operator.type === 'SF') {
            threadSF = operator.value;
        }
    })

    // Modal RNDM fallback: an explicit RND=/CHR=/CHF= on this move always wins
    // (for this move only — parseData.rndm itself is left untouched either way).
    // hasMove guards a bare "RNDM=5" line with no actual move from spuriously
    // gaining a move.RND and being treated as a zero-length canvasElement below.
    // A thread block is left out of it rather than refused: an explicit RND= in
    // the block is a mistake worth a row in `errors`, but RNDM was switched on
    // somewhere else entirely and must not make the thread shout.
    const hasMove = Object.keys(move).length > 0;
    if (hasMove && move.RND === undefined && move.CHR === undefined && move.CHF === undefined
        && View.sinumerikView.parseData.rndm && !isThreadType(View.sinumerikView.parseData.moveGroup)) {
        move.RND = View.sinumerikView.parseData.rndm;
    }

    if (move.AP != undefined || move.RP != undefined) {
        if (move.AP == undefined) {
            move.AP = View.sinumerikView.parseData.pole.AP;
        }
        if (move.RP == undefined) {
            move.RP = View.sinumerikView.parseData.pole.RP;
        }
        let axes = View.sinumerikView.parseData.planeFirstAxes;
        move[axes[0]] = move.RP * myMath.cos(move.AP) + View.sinumerikView.parseData.pole[axes[0]];
        move[axes[1]] = move.RP * myMath.sin(move.AP) + View.sinumerikView.parseData.pole[axes[1]];

    }

    // After `move` is complete (polar included) and with the move group final.
    let thread = null;
    if (isThreadType(View.sinumerikView.parseData.moveGroup) && Object.keys(move).length) {
        thread = resolveThreadBlock({
            primitive: primitives,
            move,
            centers: threadCenters,
            sf: threadSF,
            coordsInFrame,
            programName,
            row,
        });
        // The pitch is not an arc centre and must not reach the element under
        // those keys: `element-insert.js` and the fillet maths read `I`/`J`/`K`
        // as a centre wherever they find them.
        delete move.I;
        delete move.J;
        delete move.K;
    }

    const rotaryTargets = {...initialAngles}
    const changedAxes = rotaryMoves.filter(op => {
        const axis = rotaryAxis(op.name, machine)
        if (!enabled || !Number.isFinite(move[op.name]) ||
            (pd.transformation === 'TRANSMIT' && axis === 'C')) return false
        rotaryTargets[axis] = move[op.name]
        return move[op.name] !== (initialAngles[axis] ?? 0)
    })
    const largestRotation = Math.max(0, ...changedAxes.map(op => {
        const axis = rotaryAxis(op.name, machine)
        return Math.abs(rotaryTargets[axis] - (initialAngles[axis] ?? 0))
    }))
    const sampleRotation = (element, fraction, previousFraction) => {
        if (!changedAxes.length) return
        const from = interpolateAngles(initialAngles, rotaryTargets, previousFraction)
        const to = interpolateAngles(initialAngles, rotaryTargets, fraction)
        if (pd.transformation === 'TRANSMIT') from.C = to.C = 0
        element.rotaryMotion = {from, to}
        for (const {name} of changedAxes) {
            const axis = rotaryAxis(name, machine)
            element[name + '_start'] = from[axis]
            element[name] = pd.auxPos[name] = to[axis]
        }
        setRotaryFrame(pd, pd.transformation === 'TRANSMIT' ? {...to, C: pd.rotaryAngles?.C ?? 0} : to)
    }

    const indexOnly = changedAxes.length > 0 &&
        !Object.keys(move).some(key => ['X', 'Y', 'Z', 'I', 'J', 'K', 'AP', 'RP', 'circle_AR', 'circle_CR'].includes(key))
    if (Object.keys(move).length) {
        const canvasElement = {
            X_start: View.sinumerikView.parseData.axesPos.X,
            Y_start: View.sinumerikView.parseData.axesPos.Y,
            Z_start: View.sinumerikView.parseData.axesPos.Z,
            row: row,
            elementId,
            sourceFile: programName,
            feed: feedSnapshot()
        };
        if (indexOnly || isMoveGroupType(pd.moveGroup)) {
            canvasElement.type = indexOnly ? 'transform' : pd.moveGroup;

            if (move.X != undefined) {
                canvasElement.X = move.X;
            } else {
                canvasElement.X = coordsInFrame.X;
            }
            if (move.Y != undefined) {
                canvasElement.Y = move.Y;
            } else {
                canvasElement.Y = coordsInFrame.Y;
            }
            if (move.Z != undefined) {
                canvasElement.Z = move.Z;
            } else {
                canvasElement.Z = coordsInFrame.Z;
            }

            // The additional axes, AFTER X/Y/Z and never before: the
            // `Object.keys(el).filter(whitelist).map(...)` trick in
            // element-insert.js and further down this file reads coordinates
            // out of insertion order, and only the order among X/Y/Z is what
            // keeps it right.
            //
            // Modal, and absent until first named. No key at all means "never
            // programmed", which is not the same as zero and is what the panel
            // refuses to show; a block that does not name an axis carries the
            // value it already had, so the panel can read the current element
            // alone. The block that names it first is the one block with an end
            // and no start — there is nothing to have come from.
            //
            // The running value moves on here, at the element, rather than
            // where axesPos does further down. An element with no block of its
            // own — a chamfer, a fillet, a chord of an arc — is filled in at
            // push time from this same running value, so "where the axes stand
            // after the latest block read" is one rule for all of them.
            View.sinumerikView.parseData.auxAxes.forEach(axis => {
                const was = View.sinumerikView.parseData.auxPos[axis];
                const now = move[axis] ?? was;
                if (now === undefined) return;

                if (was !== undefined) canvasElement[`${axis}_start`] = was;
                canvasElement[axis] = now;
                View.sinumerikView.parseData.auxPos[axis] = now;
            });

            // Thread last. The marks are placed from the block's own start, and
            // a piece of the block (the slow-debug animation subdivides every
            // block) draws the ones that fall inside it — hence the pair, which
            // `utils.js::subdivideElement` interpolates.
            //
            // The pair is a FRACTION of the block, not a count of revolutions:
            // under G34/G35 the two are not proportional, and a piece can only
            // be interpolated linearly.
            if (thread) {
                canvasElement.thread = thread;
                canvasElement.thread_from = 0;
                canvasElement.thread_to = 1;
            }

            // The leftover revolution belongs to the chain, and the chain is
            // broken by anything that moves and is not a thread — including a
            // thread block that was refused, which has no leftover to give.
            View.sinumerikView.parseData.threadPhase = thread ? thread.phaseOut : 0;
        }

        if (!indexOnly && (pd.moveGroup === 'G2' || pd.moveGroup === 'G3')) {
            let circleAxes = View.sinumerikView.parseData.planeAxes;
            let circleCenterAxes = View.sinumerikView.parseData.planeCircleAxes;

            let circleError = 0;

            if (move.circle_AR && move.circle_CR) {
                View.sinumerikView.parseData.errors.push({
                    text: `Circle AR & CR together.  prog ${programName} row ${row + 1}`,
                    row: row
                });
                circleError = 1;
            }

            if (move.AP != View.sinumerikView.parseData.pole.AP && move.RP == View.sinumerikView.parseData.pole.RP) {
                move[circleCenterAxes[0]] = View.sinumerikView.parseData.pole[circleAxes[0]];
                move[circleCenterAxes[1]] = View.sinumerikView.parseData.pole[circleAxes[1]];
            }

            if (move.circle_AR != undefined) {
                if (move[circleAxes[0]] != undefined && move[circleAxes[1]] != undefined) {
                    const distance = Math.sqrt((canvasElement[circleAxes[0]] - coordsInFrame[circleAxes[0]]) ** 2 + (canvasElement[circleAxes[1]] - coordsInFrame[circleAxes[1]]) ** 2);
                    move.circle_CR = (distance / 2) / myMath.sin(move.circle_AR / 2);
                    if (move.circle_AR > DEG_HALF) {
                        move.circle_CR *= -1;
                    }
                } else if (move[circleCenterAxes[0]] != undefined && move[circleCenterAxes[1]] != undefined) {
                    const vectorStartAng = myMath.atan2(coordsInFrame[circleAxes[1]] - move[circleCenterAxes[1]], coordsInFrame[circleAxes[0]] - move[circleCenterAxes[0]]);
                    const circleRadius = Math.sqrt((coordsInFrame[circleAxes[0]] - move[circleCenterAxes[0]]) ** 2 + (coordsInFrame[circleAxes[1]] - move[circleCenterAxes[1]]) ** 2)
                    let G2_factor = 1;
                    if (View.sinumerikView.parseData.moveGroup == 'G2') {
                        G2_factor = -1;
                    }
                    const vectorEndAng = vectorStartAng + G2_factor * move.circle_AR;

                    canvasElement[circleAxes[0]] = myMath.cos(vectorEndAng) * circleRadius + move[circleCenterAxes[0]];
                    canvasElement[circleAxes[1]] = myMath.sin(vectorEndAng) * circleRadius + move[circleCenterAxes[1]];
                }

            }

            if (move.circle_CR != undefined) {
                const distance = Math.sqrt((canvasElement[circleAxes[0]] - coordsInFrame[circleAxes[0]]) ** 2 + (canvasElement[circleAxes[1]] - coordsInFrame[circleAxes[1]]) ** 2);
                if (Math.abs(Math.abs(distance - 2 * Math.abs(move.circle_CR)) < CR_EPSILON)) {
                    move.circle_CR += CR_EPSILON
                }

                if (distance > Math.abs(move.circle_CR) * 2) {

                    View.sinumerikView.parseData.errors.push({
                        text: `Circle CR too small.  prog ${programName} row ${row + 1}`,
                        row: row
                    });
                    circleError = 1;
                }
                if (!circleError) {
                    const G3_center = [];
                    const G2_center = [];

                    const d = distance;
                    const h = Math.sqrt(move.circle_CR ** 2 - (d / 2) ** 2);

                    G2_center[0] = coordsInFrame[circleAxes[0]] + (canvasElement[circleAxes[0]] - coordsInFrame[circleAxes[0]]) / 2 + h * (canvasElement[circleAxes[1]] - coordsInFrame[circleAxes[1]]) / d
                    G2_center[1] = coordsInFrame[circleAxes[1]] + (canvasElement[circleAxes[1]] - coordsInFrame[circleAxes[1]]) / 2 - h * (canvasElement[circleAxes[0]] - coordsInFrame[circleAxes[0]]) / d

                    G3_center[0] = coordsInFrame[circleAxes[0]] + (canvasElement[circleAxes[0]] - coordsInFrame[circleAxes[0]]) / 2 - h * (canvasElement[circleAxes[1]] - coordsInFrame[circleAxes[1]]) / d
                    G3_center[1] = coordsInFrame[circleAxes[1]] + (canvasElement[circleAxes[1]] - coordsInFrame[circleAxes[1]]) / 2 + h * (canvasElement[circleAxes[0]] - coordsInFrame[circleAxes[0]]) / d

                    if ((View.sinumerikView.parseData.moveGroup.match(/G3/) && move.circle_CR > 0) || (View.sinumerikView.parseData.moveGroup.match(/G2/) && move.circle_CR < 0)) {
                        move[circleCenterAxes[0]] = G3_center[0];
                        move[circleCenterAxes[1]] = G3_center[1];
                    } else {
                        move[circleCenterAxes[0]] = G2_center[0];
                        move[circleCenterAxes[1]] = G2_center[1];
                    }
                }
            }

            for (let i = 0; i < 2; i++) {
                if (move[circleCenterAxes[i]] == undefined) {
                    View.sinumerikView.parseData.errors.push({
                        text: `Circle center axis ${circleCenterAxes[i]} not found .  prog ${programName} row ${row + 1}`,
                        row: row
                    });
                    circleError = 1;
                }
            }

            const vectorStart = (coordsInFrame[circleAxes[0]] - move[circleCenterAxes[0]]) ** 2 + (coordsInFrame[circleAxes[1]] - move[circleCenterAxes[1]]) ** 2;
            const vectorEnd = (canvasElement[circleAxes[0]] - move[circleCenterAxes[0]]) ** 2 + (canvasElement[circleAxes[1]] - move[circleCenterAxes[1]]) ** 2;
            if (Math.abs(Math.sqrt(vectorEnd) - Math.sqrt(vectorStart)) > 3e-2) {
                View.sinumerikView.parseData.errors.push({
                    text: `Circle end point error.  prog ${programName} row ${row + 1}`,
                    row: row
                });
                circleError = 1;
            }

            if (!circleError) {

                let vectorStartAng = myMath.atan2(coordsInFrame[circleAxes[1]] - move[circleCenterAxes[1]], coordsInFrame[circleAxes[0]] - move[circleCenterAxes[0]]);
                const vectorEndAng = myMath.atan2(canvasElement[circleAxes[1]] - move[circleCenterAxes[1]], canvasElement[circleAxes[0]] - move[circleCenterAxes[0]]);

                if (View.sinumerikView.parseData.prevMove.length) {
                    if (View.sinumerikView.parseData.prevMove[0].type === 'G2' || View.sinumerikView.parseData.prevMove[0].type === 'G3') {
                        // RND on the corner where two arcs meet. Until this
                        // existed the value was simply dropped and the two arcs
                        // drawn into each other.
                        let filletDone = false;
                        if (View.sinumerikView.parseData.prevMove[0].RND != undefined) {
                            canvasElement[circleCenterAxes[0]] = move[circleCenterAxes[0]];
                            canvasElement[circleCenterAxes[1]] = move[circleCenterAxes[1]];

                            filletDone = insertRndArcArc(View.sinumerikView.parseData.prevMove[0], canvasElement, programName);

                            if (filletDone) {
                                // Where the arc now begins, measured about its
                                // centre. Both are in FRAME at this point, which
                                // is why this is taken BEFORE the conversion
                                // below and not after it.
                                vectorStartAng = myMath.atan2(
                                    canvasElement[`${circleAxes[1]}_start`] - move[circleCenterAxes[1]],
                                    canvasElement[`${circleAxes[0]}_start`] - move[circleCenterAxes[0]]
                                );

                                // The current arc starts where the fillet left
                                // off, which `insertRndArcArc` leaves in FRAME —
                                // converted here, as the line-to-arc branch
                                // below also does.
                                const startInBase = getCoordinatesInBase({
                                    X: canvasElement.X_start,
                                    Y: canvasElement.Y_start,
                                    Z: canvasElement.Z_start
                                });
                                canvasElement.X_start = startInBase[0];
                                canvasElement.Y_start = startInBase[1];
                                canvasElement.Z_start = startInBase[2];
                            }
                        }
                        // Anything the fillet would not take — a smooth joint,
                        // or geometry it cannot be built on — draws as it always
                        // has.
                        if (!filletDone) {
                            generateCirclePrimitives(programName);
                        }
                    }

                    if (View.sinumerikView.parseData.prevMove[0].type === 'G1'
                        || isThreadType(View.sinumerikView.parseData.prevMove[0].type)) {

                        canvasElement[circleCenterAxes[0]] = move[circleCenterAxes[0]];
                        canvasElement[circleCenterAxes[1]] = move[circleCenterAxes[1]];

                        const elements = insertRnd(View.sinumerikView.parseData.prevMove[0], canvasElement, programName, 0);

                        const startInBase = getCoordinatesInBase({
                            X: canvasElement.X_start,
                            Y: canvasElement.Y_start,
                            Z: canvasElement.Z_start
                        });
                        canvasElement.X_start = startInBase[0];
                        canvasElement.Y_start = startInBase[1];
                        canvasElement.Z_start = startInBase[2];

                        vectorStartAng = myMath.atan2(elements[1][`${circleAxes[1]}_start`] - elements[1][circleCenterAxes[1]], elements[1][`${circleAxes[0]}_start`] - elements[1][circleCenterAxes[0]]);
                    }
                    View.sinumerikView.parseData.prevMove.shift();
                }

                if (move.RND != undefined && !changedAxes.length) {

                    const startInFrame = getCoordinatesInFrame({
                        X: canvasElement.X_start,
                        Y: canvasElement.Y_start,
                        Z: canvasElement.Z_start
                    });
                    canvasElement.X_start = startInFrame[0];
                    canvasElement.Y_start = startInFrame[1];
                    canvasElement.Z_start = startInFrame[2];
                    canvasElement.RND = move.RND;
                    canvasElement[circleCenterAxes[0]] = move[circleCenterAxes[0]];
                    canvasElement[circleCenterAxes[1]] = move[circleCenterAxes[1]];
                    View.sinumerikView.parseData.prevMove.push(canvasElement);

                    const canvasElementInBase = getCoordinatesInBase({
                        X: canvasElement.X,
                        Y: canvasElement.Y,
                        Z: canvasElement.Z
                    });

                    const canvasCircleElement = {};
                    canvasCircleElement.X = canvasElementInBase[0];
                    canvasCircleElement.Y = canvasElementInBase[1];
                    canvasCircleElement.Z = canvasElementInBase[2];

                    View.sinumerikView.parseData.axesPos.X = canvasCircleElement.X;
                    View.sinumerikView.parseData.axesPos.Y = canvasCircleElement.Y;
                    View.sinumerikView.parseData.axesPos.Z = canvasCircleElement.Z;

                    return;
                }

                let arcAng = vectorEndAng - vectorStartAng;
                let arcFactor = 1;
                if (View.sinumerikView.parseData.moveGroup.match(/G2/)) {
                    arcFactor = -1;
                }
                arcAng *= arcFactor;
                if (arcAng <= 0) {
                    arcAng += DEG_FULL;
                }
                arcAng *= arcFactor;
                if (move.Turn != undefined) {
                    arcAng += move.Turn * arcFactor * DEG_FULL;
                }

                const circleRadius = Math.sqrt((vectorStart + vectorEnd) / 2);
                let pointsNum = Math.round((circleRadius * Math.PI) * (Math.abs(arcAng) / DEG_HALF));
                if (pointsNum < 30) {
                    pointsNum = 30;
                }
                if (pointsNum > 300) {
                    pointsNum = 300;
                }
                if (move.Turn != undefined && pointsNum == 300) {
                    pointsNum *= move.Turn;
                    if (pointsNum > 1500) {
                        pointsNum = 1500;
                    }
                }

                pointsNum = Math.max(pointsNum, Math.min(4096, Math.ceil(largestRotation / 2)))
                const centerCoords = {
                    [circleAxes[0]]: move[circleCenterAxes[0]],
                    [circleAxes[1]]: move[circleCenterAxes[1]],
                    [circleAxes[2]]: (coordsInFrame[circleAxes[2]] + canvasElement[circleAxes[2]]) / 2
                }

                const contour_element = {
                    type: 'arc',
                    start: [canvasElement.X_start, canvasElement.Y_start, canvasElement.Z_start],
                    end: getCoordinatesInBase(canvasElement),
                    center: getCoordinatesInBase(centerCoords),
                    ccw: arcFactor > 0,
                    radius: circleRadius,
                    source: 'G2/G3',
                    planeAxes: [circleAxes]
                }
                if (View.sinumerikView.parseData.currentBucket && !changedAxes.length) {
                    View.sinumerikView.parseData.contourElements[View.sinumerikView.parseData.currentBucket].push(contour_element)
                }

                let stockArc;
                for (let i = 0; i < pointsNum; i++) {

                    const canvasCircleElement = {
                        X_start: View.sinumerikView.parseData.axesPos.X,
                        Y_start: View.sinumerikView.parseData.axesPos.Y,
                        Z_start: View.sinumerikView.parseData.axesPos.Z,
                        row: row,
                        type: 'G1',
                        elementId,
                        sourceFile: programName
                    }
                    const thisPointAng = vectorStartAng + (arcAng / pointsNum) * (i + 1);
                    const thisPoint = {};
                    thisPoint[circleAxes[0]] = parseFloat(myMath.cos(thisPointAng) * circleRadius + move[circleCenterAxes[0]]);
                    thisPoint[circleAxes[1]] = parseFloat(myMath.sin(thisPointAng) * circleRadius + move[circleCenterAxes[1]]);
                    thisPoint[circleAxes[2]] = coordsInFrame[circleAxes[2]] + (canvasElement[circleAxes[2]] - coordsInFrame[circleAxes[2]]) * ((i + 1) / pointsNum);

                    sampleRotation(canvasCircleElement, (i + 1) / pointsNum, i / pointsNum)
                    const canvasElementInBase = getCoordinatesInBase(thisPoint);

                    canvasCircleElement.X = canvasElementInBase[0];
                    canvasCircleElement.Y = canvasElementInBase[1];
                    canvasCircleElement.Z = canvasElementInBase[2];

                    View.sinumerikView.parseData.axesPos.X = canvasCircleElement.X;
                    View.sinumerikView.parseData.axesPos.Y = canvasCircleElement.Y;
                    View.sinumerikView.parseData.axesPos.Z = canvasCircleElement.Z;

                    if (pd.inShapeParse && !changedAxes.length && Math.abs(arcAng) <= DEG_FULL) {
                        if (i === 0) stockArc = planarStockArc(contour_element.center, circleRadius,
                            canvasCircleElement, canvasCircleElement);
                        if (stockArc) canvasCircleElement[STOCK_ARC] = stockArc;
                    }
                    pd.canvas.push(canvasCircleElement);
                    if (changedAxes.length) recordRotaryLine(pd, canvasCircleElement)

                }

            }

        }

        if (indexOnly || isSegmentType(pd.moveGroup)) {
            if (changedAxes.length) {
                // A rotary-only block reorients the part without cutting. A
                // simultaneous linear/rotary block needs intermediate points.
                const onlyRotary = !['X', 'Y', 'Z'].some(axis =>
                    Math.abs(canvasElement[axis] - coordsInFrame[axis]) > 1e-9)
                const samples = Math.min(4096, Math.max(1, Math.ceil(largestRotation / 2)))
                for (let step = 1; step <= samples; step++) {
                    const fraction = step / samples
                    const element = {...canvasElement, type: onlyRotary ? 'transform' : canvasElement.type}
                    const point = Object.fromEntries(['X', 'Y', 'Z'].map(axis =>
                        [axis, coordsInFrame[axis] + (canvasElement[axis] - coordsInFrame[axis]) * fraction]))
                    sampleRotation(element, fraction, (step - 1) / samples)
                    const position = getCoordinatesInBase(point)
                    for (const [index, axis] of ['X', 'Y', 'Z'].entries()) {
                        element[axis + '_start'] = pd.axesPos[axis]
                        element[axis] = pd.axesPos[axis] = position[index]
                    }
                    pd.canvas.push(element)
                    if (!onlyRotary) recordRotaryLine(pd, element)
                }
                return
            }
            const canvasElementByFrame = getCoordinatesInBase(canvasElement);

            canvasElement.X = canvasElementByFrame[0];
            canvasElement.Y = canvasElementByFrame[1];
            canvasElement.Z = canvasElementByFrame[2];


            if (View.sinumerikView.parseData.prevMove.length && View.sinumerikView.parseData.prevMove[0].RND) {
                if (View.sinumerikView.parseData.prevMove[0].type.match(/G[1-3]/)) {
                    const elements = insertRnd(View.sinumerikView.parseData.prevMove[0], canvasElement, programName, 0);
                    View.sinumerikView.parseData.prevMove.shift();
                }
            }

            if (View.sinumerikView.parseData.prevMove.length && View.sinumerikView.parseData.prevMove[0].CHR) {
                if (View.sinumerikView.parseData.prevMove[0].type.match(/G[1-3]/)) {
                    const elements = insertChr(View.sinumerikView.parseData.prevMove[0], canvasElement, programName);
                    View.sinumerikView.parseData.prevMove.shift();
                }
            }

            if (View.sinumerikView.parseData.prevMove.length && View.sinumerikView.parseData.prevMove[0].CHF) {
                if (View.sinumerikView.parseData.prevMove[0].type.match(/G[1-3]/)) {
                    // CHF (chamfer diagonal length, vs CHR's per-edge trim
                    // distance) is converted to an equivalent CHR inside
                    // insertChr itself, right before the shared trim math.
                    const elements = insertChr(View.sinumerikView.parseData.prevMove[0], canvasElement, programName);
                    View.sinumerikView.parseData.prevMove.shift();
                }
            }

            View.sinumerikView.parseData.axesPos.X = canvasElement.X;
            View.sinumerikView.parseData.axesPos.Y = canvasElement.Y;
            View.sinumerikView.parseData.axesPos.Z = canvasElement.Z;

            if (move.RND != undefined) {
                canvasElement.RND = move.RND;
                View.sinumerikView.parseData.prevMove.push(canvasElement);
                return;
            } else {
                View.sinumerikView.parseData.prevMove = [];
            }
            if (move.CHR != undefined) {
                canvasElement.CHR = move.CHR;
                View.sinumerikView.parseData.prevMove.push(canvasElement);
                return;
            } else {
                View.sinumerikView.parseData.prevMove = [];
            }
            if (move.CHF != undefined) {
                canvasElement.CHF = move.CHF;
                View.sinumerikView.parseData.prevMove.push(canvasElement);
                return;
            } else {
                View.sinumerikView.parseData.prevMove = [];
            }
            View.sinumerikView.parseData.canvas.push(canvasElement);

            // A thread block is not a piece of a contour. Pushed as a plain
            // line it would become part of the shape contourEdit loads, while
            // the fill — which reads only G0/G1 — would not show it: a contour
            // present in the elements and absent from the fill. A thread in a
            // shape file is refused above; this is the same rule for the one
            // that reaches here from an ordinary subroutine.
            if (View.sinumerikView.parseData.currentBucket
                && !isThreadType(View.sinumerikView.parseData.moveGroup)) {
                View.sinumerikView.parseData.contourElements[View.sinumerikView.parseData.currentBucket].push({
                    type: 'line',
                    start: Object.keys(canvasElement).filter(k => ['X', 'Y', 'Z'].map(ax => ax + '_start').indexOf(k) > -1).map(k => canvasElement[k]),
                    end: Object.keys(canvasElement).filter(k => ['X', 'Y', 'Z'].indexOf(k) > -1).map(k => canvasElement[k])
                })
            }
        }

        if (move.AP != undefined) {
            View.sinumerikView.parseData.pole.AP = move.AP;
            View.sinumerikView.parseData.pole.RP = move.RP;
        }
    }
}

function recordRotaryLine(pd, element) {
    const bucket = pd.contourElements?.[pd.currentBucket]
    if (bucket && !isThreadType(element.type)) bucket.push({
        type: 'line',
        start: [element.X_start, element.Y_start, element.Z_start],
        end: [element.X, element.Y, element.Z],
    })
}

export function generateCirclePrimitives(programName) {
    let circleAxes = View.sinumerikView.parseData.planeAxes;
    let circleCenterAxes = View.sinumerikView.parseData.planeCircleAxes;

    const element_prev = View.sinumerikView.parseData.prevMove[0];
    const row = element_prev.row;

    const vectorStartAng_prev = myMath.atan2(element_prev[`${circleAxes[1]}_start`] - element_prev[circleCenterAxes[1]], element_prev[`${circleAxes[0]}_start`] - element_prev[circleCenterAxes[0]]);
    const vectorEndAng_prev = myMath.atan2(element_prev[circleAxes[1]] - element_prev[circleCenterAxes[1]], element_prev[circleAxes[0]] - element_prev[circleCenterAxes[0]]);

    let arcAng_prev = vectorEndAng_prev - vectorStartAng_prev;
    let arcFactor_prev = 1;
    if (element_prev.type.match(/G2/)) {
        arcFactor_prev = -1;
    }
    arcAng_prev *= arcFactor_prev;
    if (arcAng_prev <= 0) {
        arcAng_prev += DEG_FULL;
    }
    arcAng_prev *= arcFactor_prev;
    if (element_prev.Turn != undefined) {
        arcAng_prev += element_prev.Turn * arcFactor_prev * DEG_FULL;
    }

    const circleRadius_prev = Math.sqrt(((element_prev[`${circleAxes[0]}_start`] - element_prev[circleCenterAxes[0]]) ** 2 + (element_prev[`${circleAxes[1]}_start`] - element_prev[circleCenterAxes[1]]) ** 2));
    let pointsNum = Math.round((circleRadius_prev * Math.PI) * (Math.abs(arcAng_prev) / DEG_HALF));
    if (pointsNum < 30) {
        pointsNum = 30;
    }
    if (pointsNum > 300) {
        pointsNum = 300;
    }
    if (element_prev.Turn != undefined && pointsNum == 300) {
        pointsNum *= element_prev.Turn;
        if (pointsNum > 1500) {
            pointsNum = 1500;
        }
    }

    const coordsInBase_prev = getCoordinatesInBase({
        X: element_prev.X_start,
        Y: element_prev.Y_start,
        Z: element_prev.Z_start
    });
    View.sinumerikView.parseData.axesPos.X = coordsInBase_prev[0];
    View.sinumerikView.parseData.axesPos.Y = coordsInBase_prev[1];
    View.sinumerikView.parseData.axesPos.Z = coordsInBase_prev[2];

    for (let i = 0; i < pointsNum; i++) {

        const canvasCircleElement = {
            X_start: View.sinumerikView.parseData.axesPos.X,
            Y_start: View.sinumerikView.parseData.axesPos.Y,
            Z_start: View.sinumerikView.parseData.axesPos.Z,
            row: row,
            type: 'G1',
            elementId,
            sourceFile: programName,
            // The chords belong to the arc block, not to the block that
            // flushed it out of `prevMove` — carry its snapshot over.
            feed: element_prev.feed
        }
        const thisPointAng = vectorStartAng_prev + (arcAng_prev / pointsNum) * (i + 1);
        const thisPoint = {};
        const circleElementAxesInFrame_prev = {};
        for (let i = 0; i < 3; i++) {
            circleElementAxesInFrame_prev[circleAxes[i]] = element_prev[`${circleAxes[i]}_start`];
        }

        thisPoint[circleAxes[0]] = parseFloat(myMath.cos(thisPointAng) * circleRadius_prev + element_prev[circleCenterAxes[0]]);
        thisPoint[circleAxes[1]] = parseFloat(myMath.sin(thisPointAng) * circleRadius_prev + element_prev[circleCenterAxes[1]]);
        thisPoint[circleAxes[2]] = circleElementAxesInFrame_prev[circleAxes[2]] + (element_prev[circleAxes[2]] - circleElementAxesInFrame_prev[circleAxes[2]]) * ((i + 1) / pointsNum);

        const canvasElementInBase = getCoordinatesInBase(thisPoint);

        canvasCircleElement.X = canvasElementInBase[0];
        canvasCircleElement.Y = canvasElementInBase[1];
        canvasCircleElement.Z = canvasElementInBase[2];

        View.sinumerikView.parseData.axesPos.X = canvasCircleElement.X;
        View.sinumerikView.parseData.axesPos.Y = canvasCircleElement.Y;
        View.sinumerikView.parseData.axesPos.Z = canvasCircleElement.Z;

        View.sinumerikView.parseData.canvas.push(canvasCircleElement);
    }

}

function splitCallArguments(text) {
    const parts = []
    let depth = 0
    let start = 0
    let quoted = false
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '"') quoted = !quoted
        if (quoted) continue
        if (text[i] === '(') depth++
        if (text[i] === ')') depth--
        if (depth < 0) return null
        if (text[i] === ',' && depth === 0) {
            parts.push(text.slice(start, i))
            start = i + 1
        }
    }
    return depth === 0 && !quoted ? [...parts, text.slice(start)] : null
}

export async function executeSubroutine({subroutine, args}, programName, progRowNum, parseRowsFn, modalState) {
    const subroutineName = subroutine.name
    // Dedup: skip drawing path of a subroutine that the caller already
    // declared as its blank/contour shape. The caller can be either:
    //   - the main program (programmData[programName] from the editor file's
    //     auto-comment),
    //   - or another subroutine (subroutineMeta[programName] from the sub's
    //     own auto-comment, populated in stage 2 when the sub is first entered).
    const callerContourName = View.sinumerikView.parseData.subroutineMeta?.[programName]?.contour?.name
        ?? View.sinumerikView.programmData[programName]?.contour?.name;
    const callerBlankName = View.sinumerikView.parseData.subroutineMeta?.[programName]?.blank?.name
        ?? View.sinumerikView.programmData[programName]?.blank?.name;
    if (callerContourName === subroutineName &&
        !View.sinumerikView.singleLineDebugContourDiv.contourDuplicate.checked) {
        return false;
    }
    if (callerBlankName === subroutineName &&
        !View.sinumerikView.singleLineDebugBlankDiv.blankDuplicate.checked) {
        return false;
    }

    const programmText = await readProgramLines(subroutine.path);
    View.sinumerikView.parseData.calledSubroutines.add(subroutine.path)
    const programmName = normalizeFileName(subroutine.path.split(/[\\/]/).pop());
    // _r suffix protects variable scope from recursion/repeat —
    // but the contourElements bucket must NOT get _r, otherwise the
    // panel sees ghost entries. See CLAUDE.md.
    let recursProgName = "" + programmName;
    while (View.sinumerikView.parseData.variables[recursProgName]) {
        recursProgName = recursProgName + '_r';
    }
    const bucketKey = programmName;
    // Pre-seed subroutineMeta with the subroutine's own auto-comment
    // (blank/contour names) so the dedup logic at line 741 can look
    // it up via subroutineMeta[programName] for nested calls.
    View.sinumerikView.parseData.subroutineMeta = View.sinumerikView.parseData.subroutineMeta || {};
    if (!View.sinumerikView.parseData.subroutineMeta[recursProgName]) {
        View.sinumerikView.parseData.subroutineMeta[recursProgName] = parseAutoComment(programmText.join('\n'));
    }
    View.sinumerikView.parseData.contourElementsMeta = View.sinumerikView.parseData.contourElementsMeta || {};
    const prevBucket = View.sinumerikView.parseData.currentBucket;
    const prevMeta = prevBucket && View.sinumerikView.parseData.contourElementsMeta[prevBucket];
    // CONTOUR_MIRR.MPF pattern: a 3-line wrapper (MIRROR / CONTOUR / MIRROR)
    // around the real shape file. The wrapper has no geometry of its own
    // — nested CONTOUR call must push into the wrapper's bucket so the
    // panel entry that matches auto-comment (CONTOUR_MIRR) is populated
    // with the (already-transformed) geometry.
    const inShapeWrapper = prevMeta?.source === 'shape';
    const existingMeta = View.sinumerikView.parseData.contourElementsMeta[bucketKey];
    // Main body calling a shape that was already filled by firstCall —
    // don't duplicate the geometry.
    const skipBucketPush = !inShapeWrapper && existingMeta?.source === 'shape';
    if (!inShapeWrapper && !existingMeta) {
        View.sinumerikView.parseData.contourElementsMeta[bucketKey] = {
            basename: subroutineName,
            path: subroutine.path,
            source: 'call',
        };
    }

    // Bounding-contour: signal parseRows to snapshot variables and
    // axesPos after this sub's PROC params are bound but before its
    // body runs. See CLAUDE.md bounding-contour section.
    const bcReq = View.sinumerikView.boundingContourRequest;
    if (bcReq && !bcReq.error
        && bcReq.callerProgName === programName
        && bcReq.callRow === progRowNum
        && bcReq.subName === subroutineName) {
        bcReq.captureNext = true;
        bcReq.subPath = subroutine.path;
        bcReq.subProgName = recursProgName;
    }

    const canvasLengthBefore = View.sinumerikView.parseData.canvas.length;
    const nestedBucketKey = inShapeWrapper
        ? prevBucket
        : (skipBucketPush ? null : bucketKey);
    // The user stopped the parse (controlFlow.js::stopParsing). The
    // callee would break on its first row anyway; skipping the call
    // keeps the refusal from walking the whole call tree.
    if (!View.sinumerikView.parseData.abortParse) {
        await parseRowsFn(programmText, recursProgName, [...args], false, nestedBucketKey, modalState);
    }
    View.sinumerikView.parseData.currentBucket = prevBucket;
    // Stamp every element added by the callee with this call-site entry.
    // Prepend so that by the time we bubble up to main the array reads
    // outermost-first: [{file:main, row:M1}, {file:A, row:A1}, ...]
    // mainRow is kept for backward-compat with the Canvas 2D renderer.
    const callerPath = _resolveCallerPath(
        programName, View.sinumerikView.parseData
    );
    for (let i = canvasLengthBefore; i < View.sinumerikView.parseData.canvas.length; i++) {
        const el = View.sinumerikView.parseData.canvas[i]
        el.callStack = [{file: callerPath, row: progRowNum}, ...(el.callStack ?? [])]
        el.mainRow = progRowNum;
    }
    delete View.sinumerikView.parseData.variables[recursProgName]
    return false
}

function splitIndexedBlock(block) {
    const words = [];
    let depth = 0;
    let start = 0;
    let quoted = false;
    for (let i = 0; i < block.length; i++) {
        if (block[i] === '"') quoted = !quoted;
        if (quoted) continue;
        if (block[i] === '[') depth++;
        if (block[i] === ']') depth--;
        if (!depth && /\s/.test(block[i])) {
            if (i > start) words.push(block.slice(start, i));
            start = i + 1;
        }
    }
    if (start < block.length) words.push(block.slice(start));
    return words;
}

function resolveAxis(address, programName) {
    const pd = View.sinumerikView.parseData;
    const systemAxis = address.match(/^\$P_AXN([1-3])$/);
    if (systemAxis) return pd.planeAxes?.[Number(systemAxis[1]) - 1];

    const variable = pd.variables.firstChannelVariables?.[address] ?? pd.variables[programName]?.[address];
    return variable?.type === 'axis' ? variable.value : undefined;
}

// parseRowsFn is passed to break the circular dependency with interpretator.js
export async function generatePrimitives(rowText, programName, progRowNum, programText, parseRowsFn, modalState = {}) {
    const primitive = {};
    const spindleAxisName = spindleAxis(machineFor(View.sinumerikView));
    let invalidAddress;
    // Replace address words in the working block. Quoted text and comments
    // are consumed as whole matches so their contents are left intact.
    const programRow = rowText.trim().replace(/"[^"]*"|;.*$|(?<!\S)(AX|IP)\[([^\]]*)\]\s*=/g,
        (word, kind, expression) => {
            if (!kind) return word;
            const axis = resolveAxis(expression.trim(), programName);
            const address = kind === 'IP'
                ? {X: 'I', Y: 'J', Z: 'K'}[axis]
                : (/^[XYZABCUVW]$/.test(axis) || (axis && axis === spindleAxisName) ? axis : undefined);
            if (address) return address + '=';
            invalidAddress = word.trim();
            return word;
        });
    if (invalidAddress) {
        View.sinumerikView.parseData.errors.push({
            text: `Invalid axis address "${invalidAddress}". prog ${programName} row ${progRowNum + 1}`,
            row: progRowNum
        });
        return {operators: [{type: 'parseError'}]};
    }

    const splitRow = programRow.includes('[') ? splitIndexedBlock(programRow) : programRow.split(' ');
    let regEx;
    //delete empty parts
    for (let index = 0; index < splitRow.length; index++) {
        splitRow[index] = splitRow[index].trim();
        if (splitRow[index] == 0) {
            splitRow.splice(index, 1);
            index--;
        }
    }

    primitive.operators = [];

    const spindleCommand = programRow.match(/^(?:N\d+\s+)?(SETMS|SPCON|SPCOF)\b(.*)$/)
    if (spindleCommand) {
        const [, command, rest] = spindleCommand
        const args = rest.trim()
        let spindles
        if (args) {
            const match = args.match(/^\((.*)\)$/)
            spindles = (match && splitCallArguments(match[1]))?.map(value =>
                spindleNumber(value.trim() === '' ? null : mathParse(value.trim(), programName, progRowNum)))
            if (!spindles || spindles.includes(null) || (command === 'SETMS' && spindles.length !== 1)) {
                View.sinumerikView.parseData.errors.push({
                    text: `Invalid ${command} spindle argument. prog ${programName} row ${progRowNum + 1}`,
                    row: progRowNum,
                })
                primitive.operators.push({type: 'parseError'})
                return primitive
            }
        }
        primitive.operators.push({type: 'spindleCommand', command, spindles})
        return primitive
    }

    const callRow = programRow.replace(/^N\d+\s+/, '')
    const modal = callRow.match(/^MCALL(?:\s+(.*))?$/)
    if (modal && !modal[1]) {
        modalState.call = null
        return false
    }
    const direct = callRow.match(/^CALL\s+(.+)$/)
    const target = modal?.[1] ?? direct?.[1] ?? callRow
    const match = target.match(/^(\w+)\s*(?:\((.*)\))?$/)
    const subroutine = match && View.sinumerikView.parseData.subroutines.find(sub => sub.name === match[1])
    if (modal || direct || subroutine) {
        const expressions = match?.[2] ? splitCallArguments(match[2]) : []
        if (!subroutine || !expressions) {
            if (modal) modalState.call = null
            View.sinumerikView.parseData.errors.push({
                text: `Invalid subprogram call "${target}". prog ${programName} row ${progRowNum + 1}`,
                row: progRowNum
            })
            return false
        }
        const args = expressions.map(expression => {
            expression = expression.trim()
            if (!expression) return undefined
            if (/^"[^"]*"$/.test(expression)) return expression.slice(1, -1)
            const value = mathParse(expression, programName, progRowNum, true)
            return value == null ? expression : String(value)
        })
        const call = {subroutine, args}
        if (modal) {
            modalState.call = call
            return false
        }
        return executeSubroutine(call, programName, progRowNum, parseRowsFn, modalState)
    }

    //region Frame
    regEx = /(?<!\w)A?(TRANS|MIRROR|ROT|SCALE)(?!\w)/;
    if (programRow.match(regEx)) {
        let additive = 0;
        let value = [];
        let type = programRow.match(regEx)[0].match(/TRANS|MIRROR|ROT|SCALE/)[0];
        if (!programRow.match(/(?<!\w)(TRANS|MIRROR|ROT|SCALE)(?!\w)/)) {
            additive = 1;
        }
        const frameRow = splitRow.slice(1);
        frameRow.forEach(function (str) {
            const returnVal = checkCoordinates(str);
            // `isFrameAxis`, because checkCoordinates now also claims A B C U V
            // W: a frame is built on X/Y/Z alone, and `frame.mirror` holds
            // nothing else. Without the guard `TRANS U10` would reach
            // `generateFrame` and be read against a mirror that has no such
            // axis — translating the frame by NaN, which reads as a reset — in
            // place of the error the row has always earned.
            //
            // The active mirror is NOT applied to the value here. It belongs to
            // `generateFrame`, which is the only place that knows whether this
            // word replaces the frame or adds to it, and the rule differs by
            // word: a translation takes the mirror of its own axis, a rotation
            // the mirrors of the plane it turns in. Applying it here, per axis
            // and regardless of `additive`, is what made `MIRROR Z0` + `TRANS
            // Z60` come out as `TRANS Z-60`.
            if (returnVal && isFrameAxis(returnVal.name)) {
                if (type === 'TRANS' && isLinearAxis(returnVal.name)) {
                    returnVal.value *= View.sinumerikView.parseData.unitMult
                }
                value.push(returnVal)
            } else {
                View.sinumerikView.parseData.errors.push({
                    text: `Error in ${programRow.match(regEx)[0]}.  prog ${programName} row ${progRowNum + 1}`,
                    row: progRowNum
                });
                primitive.operators[0] = {};
                primitive.operators[0].type = 'parseError';
                return primitive;
            }
        })
        flushPendingMove(programName)
        generateFrame(additive, type, value, programName, progRowNum);
        primitive.operators[0] = {};
        primitive.operators[0].type = 'Frame';
        return primitive;
    }
    //endregion

    //region MSG
    if (programRow.substring(0, 3) == 'MSG') {
        primitive.operators[0] = {};
        primitive.operators[0].type = 'MSG';
        if (programRow.indexOf('(') && programRow.lastIndexOf(')')) {
            // MSG is shown to the user — unmask the masked spaces back to real ones.
            primitive.operators[0].value = unmaskStringSpaces(stringParse(programRow.substring(programRow.indexOf('(') + 1, programRow.lastIndexOf(')')), programName, progRowNum));
        }
        return primitive;
    }
    //endregion

    if (programRow.match(/STOPRE($|\s)/)) {
        primitive.operators[0] = {
            type: 'MSG',
            value: 'STOPRE'
        }
        return primitive
    }

    //region transformation
    if (programRow.match(/(?<!\w)TRANSMIT/)) {
        primitive.operators[0] = {
            type: 'transformation',
            value: 'TRANSMIT'
        }
        return primitive
    }

    if (programRow.match(/(?<!\w)TRACYL/)) {
        primitive.operators[0] = {
            type: 'transformation',
            value: 'TRACYL'
        }
        return primitive
    }

    if (programRow.match(/(?<!\w)TRAFOOF/)) {
        primitive.operators[0] = {
            type: 'transformation',
            value: 'TRAFOOF'
        }
        return primitive
    }
    //endregion

    //region G4
    regEx = /(?<!\w)G4(?!\w)/;
    if (regEx.exec(programRow)) {
        primitive.operators[0] = {};
        primitive.operators[0].type = 'Delay';
        return primitive;
    }
    //endregion

    //region OFFN
    regEx = /(?<!\w)(OFFN=\S+)/;
    if (regEx.exec(programRow)) {
        primitive.operators[0] = {};
        primitive.operators[0].type = 'OFFN';
        let mathVal = mathParse(regEx.exec(programRow)[0].slice(5), programName, progRowNum)
        primitive.operators[0].value = mathVal !== null ? mathVal : 0;
        if (mathVal === null) {
            View.sinumerikView.parseData.errors.push({
                text: `Right part of OFFN assignment error. prog ${programName} row ${progRowNum + 1}`,
                row: progRowNum
            })
        }

        return primitive;
    }
    //endregion

    for (let i = 0; i < splitRow.length; i++) {
        primitive.operators[i] = {};
        const element = splitRow[i].match(/^(\w+)\[([^=]*)\]=(.+)$/);
        if (element) {
            primitive.operators[i] = {type: 'arrayAssignment', name: element[1], index: element[2], expression: element[3]};
            continue;
        }


        //
        while (true) {
            //region only for 1st operator check rowNum
            if (!i && checkRowNum(splitRow[i])) {
                primitive.operators[i].type = 'rowNum';
                primitive.operators[i].value = splitRow[i];
                break;
            }
            //endregion

            //region G64
            if (/^G64[1-4]?$/.test(splitRow[i])) {
                primitive.operators[i] = {type: 'pos_type'}
                break
            }
            //endregion

            //region M-func
            regEx = /(?<!\w)M(?=\d+)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'M_func';
                primitive.operators[i].value = splitRow[i].substring(1);
                break;
            }
            //endregion

            //region SOFT
            regEx = /(?<!\w)SOFT(?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'SOFT';
                break;
            }
            //endregion

            //region LIMS
            regEx = /(?<!\w)LIMS(?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i] = {type: 'LIMS', value: splitRow[i].substring(4)};
                break
            }
            //endregion

            //region T-name
            regEx = /(?<!\w)T(?=[=\d])/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'T_name';
                if (progRowNum && programText[progRowNum - 1].match(/;T10\d/)) {
                    primitive.operators[i].value = programText[progRowNum - 1].match(/;T10\d/)[0].substring(2)
                    let rMatch = programText[progRowNum - 1].match(/R\d.?\d*/)
                    if (rMatch) {
                        primitive.operators[i].toolr = rMatch[0].substring(1)
                    }
                    break
                }

                regEx = /(?<!\w)T(?=[\d])/;
                if (regEx.exec(splitRow[i])) {
                    primitive.operators[i].value = splitRow[i].substring(1);
                } else {
                    primitive.operators[i].value = 100;
                }
                break;
            }
            //endregion

            //region D-Num
            regEx = /(?<!\w)D(?=[\=\d])/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'D_num';
                primitive.operators[i].value = splitRow[i].substring(1);
                break;
            }
            //endregion

            //region SF — thread start offset
            // Read before the spindle speed only because both start with S;
            // `S` is looked for with a `[=\d]` lookahead and would not claim
            // `SF=` anyway, but the two sitting apart would be one more thing
            // to rediscover.
            regEx = /(?<!\w)SF(?=[\=\d])/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'SF';
                primitive.operators[i].value = splitRow[i].substring(2);
                break;
            }
            //endregion

            //region spindle speed
            regEx = /(?<!\w)S(?=[\=\d])/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'S_speed';
                primitive.operators[i].value = splitRow[i].substring(1);
                break;
            }
            //endregion

            //region feed
            // One branch for every feed word, because the one that was missing
            // reached the end of this chain and reported "Not one parser
            // worked": F (modal), FB (block-local), FA (axial), FRC / FRCM
            // (chamfer and rounding). The alternation is longest-first — a bare
            // `F` would match the head of `FRC=` and its lookahead would then
            // kill the whole attempt.
            //
            // FA / FRC / FRCM are recorded and nothing else. FRC depends on a
            // machine setting (written either in the chamfer block or in the
            // next one), so it is deliberately left out of the time estimate;
            // the operator type exists so the value is parsed rather than
            // rejected.
            regEx = /(?<!\w)(FRCM|FRC|FB|FA|F)(?=[\=\d])/;
            const feedMatch = regEx.exec(splitRow[i]);
            if (feedMatch) {
                primitive.operators[i].type = `${feedMatch[1]}_feed`;
                // The leading `=` is left on the value on purpose: `calcValue`
                // strips it and runs the rest through `mathParse`, which is
                // what makes `FB=R1*(R2+3)` work. Same contract as before.
                primitive.operators[i].value = splitRow[i].substring(feedMatch.index + feedMatch[1].length);
                break;
            }
            //endregion

            //region SUPA
            // `G53` is read here with `SUPA` and treated the same: both say
            // "ignore the frames for this block", and neither is acted on —
            // claiming the word is what keeps the block from coming back as
            // `Not one parser worked` and stopping the trajectory. The two are
            // not identical on a control (G53 is block-wise, SUPA also
            // suppresses the handwheel offsets and more), so should either ever
            // be implemented, they part company here.
            if (splitRow[i] === 'SUPA' || splitRow[i] === 'G53') {
                primitive.operators[i].type = 'supa';
                break;
            }
            //endregion

            //region G93 - G97
            regEx = /(?<!\w)G9[3-7](?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'generalGroup15';
                primitive.operators[i].value = splitRow[i];
                break;
            }

            //endregion

            //region G40 - G42
            //tool radius compensation
            regEx = /(?<!\w)G4[0-2](?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'toolRadiusCompensation';
                primitive.operators[i].value = splitRow[i];

                if (primitive.operators[i].value.match(/G4[12]/) &&
                    View.sinumerikView.parseData.frame.mirror[View.sinumerikView.parseData.planeAxes[0]] * View.sinumerikView.parseData.frame.mirror[View.sinumerikView.parseData.planeAxes[1]] === -1) {
                    primitive.operators[i].value =
                        primitive.operators[i].value === 'G41' ? 'G42' : 'G41'
                }

                break;
            }
            //endregion

            //region G17 - G19
            regEx = /(?<!\w)G1[7-9](?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'Plane';
                primitive.operators[i].value = splitRow[i];
                break;
            }
            //endregion

            //region G70 - G71 / G700 - G710 units (inch / metric)
            regEx = /(?<!\w)G7[01]0?(?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'units';
                primitive.operators[i].value = splitRow[i];
                break;
            }
            //endregion

            //region G110 - G112  pole
            regEx = /(?<!\w)G11[0-2](?!\w)/;
            if (regEx.exec(splitRow[i])) {
                primitive.operators[i].type = 'Pole';
                primitive.operators[i].value = splitRow[i];
                break;
            }
            //endregion

            //region check Marker
            if (checkMark(splitRow[i])) {
                primitive.operators[i].type = 'Marker';
                primitive.operators[i].value = splitRow[i];
                break;
            }
            //endregion
            //region check move group operator
            if (checkMoveGroup(splitRow[i])) {
                primitive.operators[i].type = 'moveGroup';
                primitive.operators[i].value = splitRow[i];
                break;
            }
            //endregion
            //region check coordinates
            let returnVal = checkCoordinates(splitRow[i]);
            if (returnVal) {
                if (returnVal.type && returnVal.type.match('parseError')) {
                    primitive.operators[i].type = returnVal.type;
                    View.sinumerikView.parseData.errors.push({
                        text: `Coordinate parse error "${returnVal.type}".  prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    });
                    break;
                }
                if (i) {
                    primitive.operators.forEach(function (operator, index) {
                        if (operator.type == 'coordinate' && returnVal.name == operator.name) {
                            View.sinumerikView.parseData.errors.push({
                                text: `"${returnVal.name}" axis name is used more than once.  prog ${programName} row ${progRowNum + 1}`,
                                row: progRowNum
                            });
                        }
                    });
                }
                primitive.operators[i].type = `coordinate`;
                if (returnVal.type) {
                    primitive.operators[i].subtype = returnVal.type;
                }
                primitive.operators[i].name = returnVal.name;

                // The additional axes this parse has met, in the order they
                // first appeared. A list rather than a fixed six letters,
                // because the spindle axis is named by the machine and may be
                // anything — `C2`, `SP1` — and the panel must not have to guess
                // which names to look for.
                if (!isFrameAxis(returnVal.name) &&
                    !View.sinumerikView.parseData.auxAxes.includes(returnVal.name)) {
                    View.sinumerikView.parseData.auxAxes.push(returnVal.name);
                }

                const coordMult = isLinearAxis(returnVal.name) ? View.sinumerikView.parseData.unitMult : 1;
                if (View.sinumerikView.parseData.diamon && returnVal.name == 'X') {
                    primitive.operators[i].value = returnVal.value / 2 * coordMult;
                } else {
                    primitive.operators[i].value = returnVal.value * coordMult;
                }
                if (returnVal.modificator) {
                    primitive.operators[i].modificator = returnVal.modificator;
                }

                //check the same coordinate names
                break;
            }
            //endregion

            //region check circle_Center_axes
            returnVal = checkCircleCenterAxes(splitRow[i]);
            if (returnVal) {
                if (returnVal.type && returnVal.type.match('parseError')) {
                    primitive.operators[i].type = returnVal.type;
                    View.sinumerikView.parseData.errors.push({
                        text: `Circle center parse error "${returnVal.type}".  prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    });
                    break;
                }
                if (i) {
                    primitive.operators.forEach(function (operator, index) {
                        if (operator.type == 'circleCenter' && returnVal.name == operator.name) {
                            View.sinumerikView.parseData.errors.push({
                                text: `"${returnVal.name}" axis name is used more than once.  prog ${programName} row ${progRowNum + 1}`,
                                row: progRowNum
                            });
                        }
                    });
                }
                primitive.operators[i].type = `circleCenter`;
                if (returnVal.type) {
                    primitive.operators[i].subtype = returnVal.type;
                }
                primitive.operators[i].name = returnVal.name;

                if (returnVal.type && returnVal.type == 'AC' && returnVal.name == 'I' && View.sinumerikView.parseData.diamon) {
                    primitive.operators[i].value = (returnVal.value) / 2 * View.sinumerikView.parseData.unitMult;
                } else {
                    primitive.operators[i].value = (returnVal.value) * View.sinumerikView.parseData.unitMult;
                }
                //check the same coordinate names
                break;
            }
            //endregion

            //region TURN
            if (splitRow[i].match(/(?<!\w)TURN\=/)) {
                primitive.operators[i].type = 'TURN';
                const mathVal = mathParse(splitRow[i].slice(3), programName, progRowNum);
                if (mathVal != null) {
                    if (mathVal % 1 == 0) {
                        primitive.operators[i].value = mathVal;
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `Right part of TURN assignment not integer ${mathVal}. prog ${programName} row ${progRowNum + 1}`,
                            row: progRowNum
                        })
                    }
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of TURN assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }
            //endregion

            //region circle AR CR
            if (splitRow[i].match(/(?<!\w)AR\=/)) {
                primitive.operators[i].type = 'circle_AR';
                const mathVal = mathParse(splitRow[i].slice(3), programName, progRowNum);
                if (mathVal != null) {
                    primitive.operators[i].value = mathVal;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of AR assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }

            if (splitRow[i].match(/(?<!\w)CR\=/)) {
                primitive.operators[i].type = 'circle_CR';
                const mathVal = mathParse(splitRow[i].slice(3), programName, progRowNum);
                if (mathVal != null) {
                    primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of CR assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }
            //endregion

            //region polar AP RP
            if (splitRow[i].match(/(?<!\w)AP\=/)) {
                primitive.operators[i].type = 'coordinate';
                primitive.operators[i].subtype = 'AP';
                if (splitRow[i].match(/(?<!\w)IC\(/)) {
                    let mathVal = mathParse(splitRow[i].substring(splitRow[i].match(/(?<!\w)IC\(/).index + 3, splitRow[i].length - 1), programName, progRowNum);
                    if (mathVal != null) {
                        primitive.operators[i].value = mathVal + View.sinumerikView.parseData.pole.AP;
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `Right part of AP assignment error (${splitRow[i].substring(splitRow[i].match(/(?<!\w)IC\(/).index + 3, splitRow[i].length - 1)}). prog ${programName} row ${progRowNum + 1}`,
                            row: progRowNum
                        })
                    }
                } else {
                    const mathVal = mathParse(splitRow[i].slice(3), programName, progRowNum);
                    if (mathVal != null) {
                        primitive.operators[i].value = mathVal;
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `Right part of AP assignment error. prog ${programName} row ${progRowNum + 1}`,
                            row: progRowNum
                        })
                    }
                }
                break;
            }

            if (splitRow[i].match(/(?<!\w)RP\=/)) {
                primitive.operators[i].type = 'coordinate';
                primitive.operators[i].subtype = 'RP';
                if (splitRow[i].match(/(?<!\w)IC\(/)) {
                    let mathVal = mathParse(splitRow[i].substring(splitRow[i].match(/(?<!\w)IC\(/).index + 3, splitRow[i].length - 1), programName, progRowNum);
                    if (mathVal != null) {
                        primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult + View.sinumerikView.parseData.pole.RP;
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `Right part of PR assignment error (${splitRow[i].substring(splitRow[i].match(/(?<!\w)IC\(/).index + 3, splitRow[i].length - 1)}). prog ${programName} row ${progRowNum + 1}`,
                            row: progRowNum
                        })
                    }
                } else {
                    const mathVal = mathParse(splitRow[i].slice(3), programName, progRowNum);
                    if (mathVal != null) {
                        primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult;
                    } else {
                        View.sinumerikView.parseData.errors.push({
                            text: `Right part of RP assignment error. prog ${programName} row ${progRowNum + 1}`,
                            row: progRowNum
                        })
                    }
                }
                break;
            }
            //endregion

            // region ANG modificator
            // ANG's own number isn't read here — a separate pass further below
            // attaches the real value to the coordinate operator's .modificator.
            if (splitRow[i].match(/(?<!\w)ANG(?=[\=])/)) {
                primitive.operators[i].type = 'Move modificator';
                primitive.operators[i].value = splitRow[i].match(/(?<!\w)ANG(?=[\=])/)[0];
                break;
            }
            // endregion

            //region RNDM (modal rounding — applies to every following move
            // with a corner until RNDM=0; consumed as parseData.rndm, see
            // generateCanvasPrimitives' fallback next to explicit RND/CHR)
            if (splitRow[i].match(/(?<!\w)RNDM(?=[\=])/)) {
                primitive.operators[i].type = 'RNDM';
                const mathVal = mathParse(splitRow[i].slice(5), programName, progRowNum);
                if (mathVal != null) {
                    primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of RNDM assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }
            //endregion

            //region RND
            if (splitRow[i].match(/(?<!\w)RND\=/)) {
                primitive.operators[i].type = 'coordinate';
                primitive.operators[i].subtype = 'RND';
                const mathVal = mathParse(splitRow[i].slice(4), programName, progRowNum);
                if (mathVal != null) {
                    primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of RND assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }
            //endregion

            //region CHR
            if (splitRow[i].match(/(?<!\w)CHR\=/)) {
                primitive.operators[i].type = 'coordinate';
                primitive.operators[i].subtype = 'CHR';
                const mathVal = mathParse(splitRow[i].slice(4), programName, progRowNum);
                if (mathVal != null) {
                    primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of CHR assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }
            //endregion

            //region CHF (chamfer diagonal length — converted to an equivalent
            // CHR trim distance in element-insert.js::insertChr, since that
            // conversion needs the angle between both edges of the corner,
            // only known once the next move's coordinates are also available)
            if (splitRow[i].match(/(?<!\w)CHF\=/)) {
                primitive.operators[i].type = 'coordinate';
                primitive.operators[i].subtype = 'CHF';
                const mathVal = mathParse(splitRow[i].slice(4), programName, progRowNum);
                if (mathVal != null) {
                    primitive.operators[i].value = mathVal * View.sinumerikView.parseData.unitMult;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of CHF assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
                break;
            }
            //endregion

            returnVal = checkAssignment(splitRow[i], programName);
            if (returnVal) {
                if (returnVal.type) {
                    primitive.operators[i].type = returnVal.type;
                    View.sinumerikView.parseData.errors.push({
                        text: `${returnVal.type}.  prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    });
                    break;
                } else {
                    primitive.operators[i].type = 'assignment';
                    primitive.operators[i].name = returnVal.name;
                    primitive.operators[i].value = returnVal.value;
                }

                break;
            }

            //region DIAMON
            if (splitRow[i] == 'DIAMON') {
                primitive.operators[i].type = 'diamon';
                break;
            }
            if (splitRow[i] == 'DIAM90') {
                primitive.operators[i].type = 'diam90';
                break;
            }
            if (splitRow[i] == 'DIAMOF') {
                primitive.operators[i].type = 'diamof';
                break;
            }

            //endregion

            //If can not parse

            primitive.operators[i].type = 'parseError';
            View.sinumerikView.parseData.errors.push({
                text: `${splitRow[i]}. Not one parser worked. prog ${programName} row ${progRowNum + 1}`,
                row: progRowNum
            });
            break;
            //check math
        }
    }

    return primitive;

    function checkCircleCenterAxes(str) {
        const returnVal = {};
        const regEx = /^([IJK])(?=[\d\=\-\+])/;

        const regExExec = regEx.exec(str);
        if (regExExec) {
            returnVal.name = regExExec[0];
            if (str.substring(regExExec[0].length, regExExec[0].length + 1) != '=') {
                const regExLocal = /^[\-\+]?\d+[\.]?\d*/;
                const regExExecLocal = regExLocal.exec(str.substring(regExExec[0].length));
                if (regExExecLocal && regExExecLocal.input && regExExecLocal[0] == regExExecLocal.input) {
                    returnVal.value = regExExecLocal[0];
                } else {
                    returnVal.type = 'parseError_001';
                }
            } else {
                let mathVal;
                if (str.substring(regExExec[0].length + 1, regExExec[0].length + 3).match(/IC|AC/)) {
                    mathVal = mathParse(str.substring(str.indexOf('(') + 1, str.lastIndexOf(')')), programName, progRowNum);
                    returnVal.type = str.substring(regExExec[0].length + 1, regExExec[0].length + 3);
                } else {
                    mathVal = mathParse(str.substring(regExExec[0].length + 1), programName, progRowNum);
                }
                if (mathVal != null) {
                    returnVal.value = mathVal;
                } else {
                    returnVal.type = 'parseError_002';
                }
            }
            return returnVal;
        }
        return false;
    }

    function checkCoordinates(str) {
        const returnVal = {};
        // Match the address at the beginning of the word. An axis name can
        // also occur later in an expression, as in R1=$AA_IW[C4]+22.
        let regEx = /^([XYZABCUVW])(?=[\d\=\-\+])/;
        if (spindleAxisName && spindleAxisName !== 'C') {
            // The spindle axis is named by the machine and the name may carry a
            // digit — `C1`, `SP1`. Such a name is only an axis when an `=`
            // follows it, which is how the control reads it and the only way it
            // can be read: in `C100` the digit belongs to the number, so a
            // lookahead that accepts a digit claimed `C1` and left `00` as the
            // value, turning a move to C100 into a spindle at zero. A single
            // letter keeps the old lookahead — `B90` is unambiguous — and falls
            // through to the class below under the same name either way.
            regEx = new RegExp(
                `^((${spindleAxisName})(?=\\=)|([XYZABCUVW])(?=[\\d\\=\\-\\+]))`);
        }

        const regExExec = regEx.exec(str);
        if (regExExec) {
            returnVal.name = regExExec[0];
            if (str.substring(regExExec[0].length, regExExec[0].length + 1) != '=') {
                const regExLocal = /^[\-\+]?\d+[\.]?\d*/;
                const regExExecLocal = regExLocal.exec(str.substring(regExExec[0].length));
                if (regExExecLocal && regExExecLocal.input && regExExecLocal[0] == regExExecLocal.input) {
                    returnVal.value = regExExecLocal[0];
                } else {
                    returnVal.type = 'parseError_001';
                }
            } else {
                let mathVal;
                if (str.substring(regExExec[0].length + 1, regExExec[0].length + 3).match(/IC|AC/)) {
                    mathVal = mathParse(str.substring(str.indexOf('(') + 1, str.lastIndexOf(')')), programName, progRowNum);
                    returnVal.type = str.substring(regExExec[0].length + 1, regExExec[0].length + 3);
                } else if (str.substring(regExExec[0].length + 1, regExExec[0].length + 4).match(/DC|ACN|ACP/)) {
                    mathVal = mathParse(str.substring(str.indexOf('(') + 1, str.lastIndexOf(')')), programName, progRowNum);
                } else {
                    mathVal = mathParse(str.substring(regExExec[0].length + 1), programName, progRowNum);
                }
                if (mathVal != null) {
                    returnVal.value = mathVal;
                } else {
                    returnVal.type = 'parseError_002';
                }
            }
            if (programRow.match(/(?<!\w)ANG(?=[\=])/)) {
                if (!returnVal.modificator) {
                    returnVal.modificator = {};
                }
                const endAngIndex = programRow.indexOf(' ', programRow.indexOf('ANG') + 4);
                const mathVal = mathParse(programRow.substring(programRow.indexOf('ANG') + 4).split(' ')[0], programName, progRowNum);
                if (mathVal != null) {
                    returnVal.modificator.ang = mathVal;
                } else {
                    View.sinumerikView.parseData.errors.push({
                        text: `Right part of ANG assignment error. prog ${programName} row ${progRowNum + 1}`,
                        row: progRowNum
                    })
                }
            }

            return returnVal;
        }
        return false;
    }

    function checkMoveGroup(str) {
        // G34/G35 before the short form, or `G[0-3]` would claim the `G3` of
        // `G34` and the full-match test below would then throw the block away.
        let regEx = /G3[345]|G[0-3]/;
        let regExExec = regEx.exec(str);
        if (regExExec && regExExec[0] == regExExec.input) {
            return true;
        }
        regEx = /G[23]/;
        regExExec = regEx.exec(str);
        if (regExExec && regExExec[0] == regExExec.input) {
            return true;
        }

        return false;
    }

    function checkRowNum(str) {
        const regEx = /N\d+/;
        const regExExec = regEx.exec(str);
        if (regExExec && regExExec[0] == regExExec.input) {
            return true;
        }
        return false;
    }

    function checkMark(str) {
        const regEx = /[A-Z_][A-Z_]\S*\:/;
        const regExExec = regEx.exec(str);
        if (regExExec && regExExec[0] == regExExec.input) {
            return true;
        }
        return false;
    }

    function checkAssignment(str, programName) {
        const returnVal = {};
        if (Object.keys(View.sinumerikView.parseData.variables[`${programName}`]).length) {
            for (const variable in View.sinumerikView.parseData.variables[`${programName}`]) {
                let regEx = new RegExp(`(?<=\\W|^)${View.sinumerikView.parseData.variables[`${programName}`][variable].name}(?=[\\=])`);
                if (regEx.exec(str)) {
                    returnVal.name = View.sinumerikView.parseData.variables[`${programName}`][variable].name;
                    returnVal.nameLength = regEx.exec(str)[0].length;
                }
            }
        }

        const regEx = /(?<!\w)R\d+(?=[\=])/;

        const regExExec = regEx.exec(str);
        if (regExExec) {
            returnVal.name = regExExec[0];
            returnVal.nameLength = regExExec[0].length;
        }

        if (returnVal.name === undefined && Object.keys(View.sinumerikView.parseData.variables.firstChannelVariables).length) {
            const name = str.split('=')[0]
            if (View.sinumerikView.parseData.variables.firstChannelVariables[name] !== undefined) {
                returnVal.name = name
                returnVal.nameLength = name.length
            }
        }
        const definedVars = Object.assign({}, View.sinumerikView.parseData.variables.firstChannelVariables, View.sinumerikView.parseData.variables[programName])

        if (returnVal.name != undefined &&
            definedVars[returnVal.name] &&
            definedVars[returnVal.name].type.substring(0, 6) == 'string') {
            returnVal.value = stringParse(str.substring(returnVal.nameLength + 1), programName, progRowNum)
            return returnVal
        }

        if (Array.isArray(definedVars[returnVal.name]?.value)) {
            return {type: `Missing index for array ${returnVal.name}`};
        }
        if (definedVars[returnVal.name]?.type === 'axis') {
            const address = str.substring(returnVal.nameLength + 1);
            const axis = resolveAxis(address, programName);
            if (axis) {
                returnVal.value = axis;
            } else {
                returnVal.type = `Invalid AXIS assignment ${str}`;
            }
            return returnVal;
        }

        if (returnVal.name != undefined) {
            const splitStr = str.split('=');
            if (splitStr.length != 2) {
                returnVal.type = `Error in assignment ${str}`;
            }

            const isInt = definedVars[returnVal.name]?.type === 'int';
            const mathVal = mathParse(str.substring(returnVal.nameLength + 1), programName, progRowNum, isInt);
            if (isInt) {
                returnVal.value = intValue(mathVal);
                if (Number.isNaN(returnVal.value)) returnVal.type = `Invalid INT value in ${str}`;
            } else if (mathVal != null) {
                returnVal.value = mathVal;
            } else {
                returnVal.type = `Error in right part ${str}`;
            }
            return returnVal;
        }

        return false;
    }

}

// Resolve the real filesystem path for a given parseRows programName.
// Main program: programName === parseData.filename, return it directly.
// Subroutine: strip _r suffixes and look up in parseData.subroutines.
function _resolveCallerPath(programName, parseData) {
    if (programName === parseData.filename) return parseData.filename
    const baseName = programName.replace(/(_r)+$/, '')
    const sub = (parseData.subroutines ?? []).find(s =>
        normalizeFileName(s.path.split(/[\\/]/).pop()) === baseName
    )
    return sub?.path ?? programName
}
