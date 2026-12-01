// Turning the material grid back into a contour (lib/stockOutline.js).
//
// The module is pure, so these run on grids built by hand with no mocks.
//
// The guard that matters is not the element count — a fitter can always be
// talked into the number you expected — but the distance between what it
// returns and what the grid actually holds. Every case below checks that the
// contour follows the stored boundary within the tolerance, and the element
// counts are only there to say the fitting did its job rather than returning the
// staircase verbatim.

const {createGrid, setSpans} = require('../lib/materialTrace');
const {stockOutline, fitPrimitives} = require('../lib/stockOutline');

const TOL = 0.3;

// A grid whose columns are filled by a function of the axial position: `spans(z)`
// returns the radial intervals of material at that column's centre.
const gridFrom = (min, max, pitch, spans) => {
    const grid = createGrid({min, max, pitch});
    for (let i = 0; i < grid.columns; i++) {
        const z = min + (i + 0.5) * pitch;
        const intervals = spans(z);
        if (intervals.length) setSpans(grid, i, intervals);
    }
    return grid;
};

// Distance from a point to one emitted element.
const distanceTo = (element, p) => {
    if (element.type === 'arc') {
        const d = Math.hypot(p[0] - element.center[0], p[1] - element.center[1]);
        return Math.abs(d - element.radius);
    }
    const [a, b] = [element.start, element.end];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (len * len)));
    return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
};

// The promise of the module: no corner of the stored region is further from the
// contour than the tolerance allows.
const expectFollows = (piece, tolerance = TOL) => {
    piece.points.forEach(p => {
        const nearest = Math.min(...piece.elements.map(el => distanceTo(el, p)));
        expect(nearest).toBeLessThanOrEqual(tolerance + 1e-9);
    });
};

// A contour is closed when each element begins where the last one ended.
const expectClosed = (piece) => {
    piece.elements.forEach((el, i) => {
        const prev = piece.elements[(i - 1 + piece.elements.length) % piece.elements.length];
        expect(el.start[0]).toBeCloseTo(prev.end[0], 9);
        expect(el.start[1]).toBeCloseTo(prev.end[1], 9);
    });
};

describe('a plain bar', () => {
    const grid = gridFrom(0, 40, 0.2, () => [[0, 25]]);

    test('comes back as one piece, four straight sides', () => {
        const pieces = stockOutline(grid);

        expect(pieces).toHaveLength(1);
        expect(pieces[0].elements).toHaveLength(4);
        pieces[0].elements.forEach(el => expect(el.type).toBe('line'));
        expectClosed(pieces[0]);
    });

    test('with the right size, and the axis as one of its sides', () => {
        const [piece] = stockOutline(grid);

        expect(piece.bounds).toEqual({a0min: 0, a0max: 40, a1min: 0, a1max: 25});
        expect(piece.area).toBeCloseTo(40 * 25, 6);
    });
});

describe('a step', () => {
    // 25 up to Z 20, then 15 — the shape a single roughing pass leaves.
    const grid = gridFrom(0, 40, 0.2, (z) => [[0, z < 20 ? 25 : 15]]);

    test('six sides, none of them the staircase', () => {
        const [piece] = stockOutline(grid);

        expect(piece.elements).toHaveLength(6);
        piece.elements.forEach(el => expect(el.type).toBe('line'));
        expectFollows(piece);
        expectClosed(piece);
    });

    test('the step is where the grid put it, within a column', () => {
        const [piece] = stockOutline(grid);
        // The face of the step: the vertical element that is not one of the two
        // ends of the bar.
        const face = piece.elements.find(el =>
            Math.abs(el.start[0] - el.end[0]) < 1e-9 &&
            Math.abs(el.start[1] - el.end[1]) > 1 &&
            el.start[0] > 1 && el.start[0] < 39);

        expect(face.start[0]).toBeCloseTo(20, 1);
        expect(Math.abs(face.start[1] - face.end[1])).toBeCloseTo(10, 1);
    });
});

describe('a turned radius', () => {
    // A quarter round of radius 8 blending a 25 cylinder into a 17 one.
    const R = 8;
    const grid = gridFrom(0, 40, 0.2, (z) => {
        if (z < 10) return [[0, 25]];
        if (z > 18) return [[0, 17]];
        return [[0, 17 + Math.sqrt(Math.max(0, R * R - (z - 10) ** 2))]];
    });

    test('comes back as an arc of that radius, not as a fan of chords', () => {
        const [piece] = stockOutline(grid);
        const arcs = piece.elements.filter(el => el.type === 'arc');

        expect(arcs).toHaveLength(1);
        // Not the exact radius: a least-squares circle over a run that reaches a
        // little way into the straight parts either side drifts, and inside a
        // 0.3 mm tolerance it is entitled to. What it may not do is come back a
        // different kind of thing — a chord fan, or a radius off by half the
        // feature.
        expect(Math.abs(arcs[0].radius - R)).toBeLessThan(1);
        expect(arcs[0].center[0]).toBeCloseTo(10, 0);
        expect(arcs[0].center[1]).toBeCloseTo(17, 0);
    });

    test('and the whole contour still follows the stock', () => {
        const [piece] = stockOutline(grid);
        expectFollows(piece);
        expectClosed(piece);
        expect(piece.elements.length).toBeLessThan(10);
    });
});

describe('a bore', () => {
    // Material from radius 8 to 25 all the way along: the inner wall is as real
    // a part of the boundary as the outer one.
    const grid = gridFrom(0, 40, 0.2, () => [[8, 25]]);

    test('one loop, carrying both walls', () => {
        const pieces = stockOutline(grid);

        expect(pieces).toHaveLength(1);
        expect(pieces[0].bounds.a1min).toBeCloseTo(8, 9);
        expect(pieces[0].bounds.a1max).toBeCloseTo(25, 9);
        expect(pieces[0].area).toBeCloseTo(40 * 17, 6);
        expectClosed(pieces[0]);
    });
});

describe('stock that has been parted', () => {
    // A cut right through at Z 20: two pieces, and the larger one first.
    const grid = gridFrom(0, 40, 0.2, (z) => (z > 19.9 && z < 22 ? [] : [[0, 25]]));

    test('comes back as two pieces, largest first', () => {
        const pieces = stockOutline(grid);

        expect(pieces).toHaveLength(2);
        expect(pieces[0].area).toBeGreaterThan(pieces[1].area);
        // Whatever the column edges made of the cut, the two pieces account for
        // all of the metal that is left and none of the gap.
        const metal = pieces[0].area + pieces[1].area;
        expect(metal).toBeGreaterThan(37 * 25);
        expect(metal).toBeLessThan(38.1 * 25);
        pieces.forEach(piece => {
            expectFollows(piece);
            expectClosed(piece);
        });
    });

    test('and they do not overlap along the axis', () => {
        const [big, small] = stockOutline(grid);
        expect(big.bounds.a0min >= small.bounds.a0max || small.bounds.a0min >= big.bounds.a0max).toBe(true);
    });
});

describe('a groove', () => {
    // Narrow and not through: one piece, with a notch in its outline.
    const grid = gridFrom(0, 40, 0.2, (z) => (z > 18 && z < 22 ? [[0, 12]] : [[0, 25]]));

    test('stays one piece and keeps the notch', () => {
        const pieces = stockOutline(grid);

        expect(pieces).toHaveLength(1);
        expect(pieces[0].bounds.a1max).toBeCloseTo(25, 9);
        expectFollows(pieces[0]);
        expectClosed(pieces[0]);

        // Down to the groove floor and back up: two walls and a floor beyond the
        // four sides of the bar.
        expect(pieces[0].elements.length).toBeGreaterThanOrEqual(8);
    });
});

describe('the tolerance is a promise, not a hint', () => {
    // A taper, which a staircase can only approximate: every corner of it has to
    // stay inside the tolerance of the emitted line.
    const grid = gridFrom(0, 40, 0.2, (z) => [[0, 25 - z * 0.25]]);

    test('a taper is one line, not a fan of four hundred', () => {
        const [piece] = stockOutline(grid);

        // Four sides and nothing else: the bar's two ends, its underside, and
        // the taper — which the grid holds as four hundred steps.
        expect(piece.points.length).toBeGreaterThan(300);
        expect(piece.elements).toHaveLength(4);
        piece.elements.forEach(el => expect(el.type).toBe('line'));

        const taper = piece.elements.find(el =>
            el.start[1] > 10 && el.end[1] > 10 && Math.abs(el.end[0] - el.start[0]) > 30);
        expect(taper).toBeDefined();
        expectFollows(piece);
    });

    test('a tighter tolerance is also kept', () => {
        const [piece] = stockOutline(grid, {tolerance: 0.05});
        expectFollows(piece, 0.05);
    });

    test('a tolerance so tight it cannot smooth the steps returns the steps', () => {
        // Half a column is 0.1; below that the staircase is the only answer, and
        // the module gives it rather than quietly exceeding the tolerance.
        const [piece] = stockOutline(grid, {tolerance: 0.001});
        expectFollows(piece, 0.001);
        expect(piece.elements.length).toBeGreaterThan(50);
    });
});

describe('nothing to outline', () => {
    test('an empty grid has no pieces', () => {
        expect(stockOutline(createGrid({min: 0, max: 10, pitch: 0.2}))).toEqual([]);
    });

    test('a degenerate run of points yields no elements', () => {
        expect(fitPrimitives([], TOL)).toEqual([]);
        expect(fitPrimitives([[0, 0]], TOL)).toEqual([]);
    });
});

describe('reconstruction around a local cut', () => {
    const {seedFromPolygon, subtractSpan} = require('../lib/materialTrace');
    const {pointOnStockArc} = require('../lib/stockProfile');
    const line = (start, end) => ({type: 'line', start, end});
    const bore = {type: 'arc', start: [0, 5], end: [10, 5], center: [5, 17], radius: 13, ccw: true};
    const boreAngle = 2 * Math.asin(5 / 13);
    const borePoints = Array.from({length: 41}, (_, i) =>
        i === 0 ? bore.start : i === 40 ? bore.end : pointOnStockArc(bore, boreAngle * i / 40));
    const elements = [bore, line([10, 5], [10, 12]), line([10, 12], [0, 12]), line([0, 12], [0, 5])];
    const chords = borePoints.slice(1).map((end, i) => ({start: borePoints[i], end, primitive: bore}))
        .concat(elements.slice(1).map(primitive => ({...primitive, primitive})));
    const profile = {elements, chords};

    function seeded() {
        const grid = createGrid({min: -1.025, max: 11, pitch: 0.05});
        seedFromPolygon(grid, chords.map(chord => chord.start));
        return grid;
    }

    test('an external groove leaves the original bore arc intact at the same Z', () => {
        const seed = seeded();
        const grid = seeded();
        for (let i = 90; i < 140; i++) subtractSpan(grid, i, 9, 13);
        const [piece] = stockOutline(grid, {seed, profile, tolerance: 0.1});
        expect(piece.approximate).toBe(false);
        expect(piece.elements).toContainEqual(bore);
        expectClosed(piece);
        expectFollows(piece, 0.1);
    });

    test('a cut into the bore keeps the original radii on both surviving sides', () => {
        const seed = seeded();
        const grid = seeded();
        for (let i = 90; i < 140; i++) subtractSpan(grid, i, 0, 6);
        const [piece] = stockOutline(grid, {seed, profile, tolerance: 0.1});
        expect(piece.approximate).toBe(false);
        const arcs = piece.elements.filter(el => el.radius === bore.radius);
        expect(arcs).toHaveLength(2);
        arcs.forEach(arc => expect(arc.center).toEqual(bore.center));
        expectClosed(piece);
        expectFollows(piece, 0.1);
    });

    test('without removal an untouched profile is returned directly', () => {
        const grid = seeded();
        const [piece] = stockOutline(grid, {seed: grid, profile, unchanged: true});
        expect(piece.elements).toEqual(elements);
    });
});

test('a through cut preserves the original end faces of both pieces', () => {
    const {seedFromPolygon, subtractSpan} = require('../lib/materialTrace');
    const grid = createGrid({min: -0.018, max: 11, pitch: 0.05});
    const seed = createGrid({min: -0.018, max: 11, pitch: 0.05});
    const points = [[0, 4], [10, 4], [10, 12], [0, 12]];
    const elements = points.map((start, i) => ({type: 'line', start, end: points[(i + 1) % points.length]}));
    const profile = {elements, chords: elements.map(primitive => ({...primitive, primitive}))};
    seedFromPolygon(seed, points);
    seedFromPolygon(grid, points);
    for (let i = 85; i < 120; i++) subtractSpan(grid, i, 0, 13);
    const pieces = stockOutline(grid, {seed, profile, tolerance: 0.1});
    expect(pieces).toHaveLength(2);
    expect(pieces.every(piece => !piece.approximate)).toBe(true);
    const faces = pieces.flatMap(piece => piece.elements);
    expect(faces).toContainEqual(elements[1]);
    expect(faces).toContainEqual(elements[3]);
    pieces.forEach(expectClosed);
});

test.each([-220, -220.013])('an untouched R30 tangent to a radial face survives a distant cut (grid starts at %s)', min => {
    const {seedFromPolygon, subtractSpan, columnCenter} = require('../lib/materialTrace');
    const {pointOnStockArc} = require('../lib/stockProfile');
    const arc = {type: 'arc', start: [-100, 20], end: [-70, 50], center: [-70, 20], radius: 30, ccw: false};
    const line = (start, end) => ({type: 'line', start, end});
    const elements = [
        line([-100, 0], arc.start), arc, line(arc.end, [0, 50]), line([0, 50], [0, 100]),
        line([0, 100], [-200, 100]), line([-200, 100], [-200, 0]), line([-200, 0], [-100, 0]),
    ];
    const chords = elements.flatMap(primitive => {
        if (primitive.type === 'line') return [{...primitive, primitive}];
        const points = [arc.start, ...Array.from({length: 46}, (_, i) =>
            pointOnStockArc(arc, -Math.PI / 2 * (i + 1) / 47)), arc.end];
        return points.slice(1).map((end, i) => ({start: points[i], end, primitive}));
    });
    const seed = createGrid({min, max: 20, pitch: 0.05});
    const grid = createGrid({min, max: 20, pitch: 0.05});
    for (const target of [seed, grid]) seedFromPolygon(target, chords.map(chord => chord.start));
    for (let i = 0; i < grid.columns; i++) {
        const z = columnCenter(grid, i);
        if (z >= -95 && z < 1) subtractSpan(grid, i, 90, 110);
    }

    const [piece] = stockOutline(grid, {seed, profile: {elements, chords}, tolerance: 0.1});
    expect(piece.approximate).toBe(false);
    expect(piece.elements).toContainEqual(arc);
    expectClosed(piece);
});
