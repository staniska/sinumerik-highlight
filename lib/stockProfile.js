'use babel'

// Arc provenance travels with the sampled edges, including through nested
// shape calls. The symbol keeps it out of coordinate enumeration and JSON.
export const STOCK_ARC = Symbol('stockArc')

export function stockArcSweep(arc) {
    const angle = point => Math.atan2(point[1] - arc.center[1], point[0] - arc.center[0])
    const turn = 2 * Math.PI
    const sign = arc.ccw ? 1 : -1
    const sweep = (sign * (angle(arc.end) - angle(arc.start)) + turn) % turn
    return sign * (sweep < 1e-12 && samePoint(arc.start, arc.end) ? turn : sweep)
}

export function pointOnStockArc(arc, angle) {
    const start = Math.atan2(arc.start[1] - arc.center[1], arc.start[0] - arc.center[0])
    return [arc.center[0] + arc.radius * Math.cos(start + angle),
        arc.center[1] + arc.radius * Math.sin(start + angle)]
}

const samePoint = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-7
const endOf = segment => [segment.Z, segment.X]
const startOf = segment => [segment.Z_start, segment.X_start]

export function planarStockArc(center, radius, start, next) {
    const projected = [center[2], center[0]]
    if (![...center, radius].every(Number.isFinite) || radius <= 0
        || Math.abs(start.Y_start - center[1]) > 1e-7
        || Math.abs(next.Y - center[1]) > 1e-7) return null

    const a = startOf(start).map((value, i) => value - projected[i])
    const b = endOf(next).map((value, i) => value - projected[i])
    const turn = a[0] * b[1] - a[1] * b[0]
    return turn === 0 ? null : {center: projected, radius, ccw: turn > 0}
}

// Use the same projected path as the material trace (first start, then ends).
// Keep the chord-to-primitive correspondence for the grid's scan crossings.
export function stockProfile(segments) {
    const moves = (segments ?? []).filter(el => el?.type === 'G0' || el?.type === 'G1')
    if (!moves.length) return null

    const elements = []
    const chords = []
    let start = startOf(moves[0])
    for (let i = 0; i < moves.length;) {
        const arc = moves[i][STOCK_ARC]
        let last = i
        if (arc) {
            while (moves[last + 1]?.[STOCK_ARC] === arc) last++
        }
        const end = endOf(moves[last])
        const run = moves.slice(i, last + 1)
        const onCircle = p => Math.abs(Math.hypot(p[0] - arc.center[0], p[1] - arc.center[1])
            - arc.radius) <= 1e-7
        if (arc && last > i && samePoint(start, startOf(moves[i]))
            && onCircle(start) && run.every(move => onCircle(endOf(move)))) {
            const primitive = {type: 'arc', start, end, ...arc}
            elements.push(primitive)
            for (const move of run) {
                const point = endOf(move)
                chords.push({start, end: point, primitive})
                start = point
            }
        } else {
            for (const move of run) {
                const point = endOf(move)
                if (!samePoint(start, point)) {
                    const primitive = {type: 'line', start, end: point}
                    elements.push(primitive)
                    chords.push({start, end: point, primitive})
                }
                start = point
            }
        }
        i = last + 1
    }
    const first = startOf(moves[0])
    if (!samePoint(start, first)) {
        const primitive = {type: 'line', start, end: first}
        elements.push(primitive)
        chords.push({start, end: first, primitive})
    }
    return chords.length >= 3 ? {elements, chords} : null
}
