jest.mock('../lib/sinumerik', () => ({__esModule: true, default: {sinumerikView: {}}}));
jest.mock('../lib/3d_view/view', () => ({select2DView: jest.fn()}));

const View = require('../lib/sinumerik').default;
const {runStockSourceParse} = require('../lib/interpretator');
const {clearAxesPos} = require('../lib/coordinates');

afterEach(() => { delete globalThis.atom; });

async function parse(main, files) {
    const filename = '/test/main.mpf';
    const machine = {machineType: 'Mill'};
    View.sinumerikView = {
        programmData: {[filename]: {machine}},
        singleLineDebugData: {machine},
        parseData: {filename, variables: {firstChannelVariables: {}}, jumps: {}, contourElements: {}},
    };
    clearAxesPos(filename);
    const subs = Object.keys(files).map(name => ({name, path: '/test/' + name + '.SPF'}));
    globalThis.atom = {workspace: {getTextEditors: () => subs.map(sub => ({
        getPath: () => sub.path, getText: () => files[sub.name].join('\n'),
    }))}};
    const result = await runStockSourceParse(filename, main, subs);
    expect(result.errors).toEqual([]);
    return result.canvas.filter(el => el.type === 'G1');
}

test('a modal cycle drills once per loop iteration, with the registered depth and original call stack', async () => {
    const cuts = await parse([
        'DEF REAL DEPTH=-7', 'G0 X0 Y0 Z0', 'N10 MCALL DRILL(DEPTH)', 'DEPTH=-22',
        'N30 PATTERN', 'G0 X40', 'N20 MCALL', 'G0 X50', 'M30',
    ], {
        PATTERN: ['POINTS', 'M17'],
        POINTS: ['R1=0', 'WHILE R1<3', 'R1=R1+1', 'G0 X=R1*10', 'ENDWHILE', 'M17'],
        DRILL: ['PROC DRILL(REAL DEPTH)', 'G1 Z=DEPTH', 'RETRACT', 'M17'],
        RETRACT: ['G0 Z0', 'M17'],
    });
    expect(cuts.map(el => [el.X, el.Z])).toEqual([[10,-7],[20,-7],[30,-7],[40,-7]]);
    for (const el of cuts.slice(0, 3)) {
        expect(el.callStack).toEqual([
            {file: '/test/main.mpf', row: 4},
            {file: '/test/PATTERN.SPF', row: 0},
            {file: '/test/POINTS.SPF', row: 3},
        ]);
    }
});

test('a nested program can replace and cancel the active cycle', async () => {
    const cuts = await parse(['G0 X0 Z0', 'MCALL FIRST', 'PATTERN', 'G0 X40', 'M30'], {
        FIRST: ['G1 Z-1', 'G0 Z0', 'M17'],
        SECOND: ['G1 Z-2', 'G0 Z0', 'M17'],
        PATTERN: ['G0 X10', 'MCALL SECOND', 'G0 X20', 'MCALL', 'G0 X30', 'M17'],
    });
    expect(cuts.map(el => [el.X, el.Z])).toEqual([[10,-1],[20,-2]]);
});

test('an arc in the positioning subprogram reaches its endpoint before drilling', async () => {
    const cuts = await parse(['G17 G0 X10 Y0 Z0', 'MCALL DRILL', 'PATTERN', 'MCALL', 'M30'], {
        PATTERN: ['G3 X0 Y10 I-10 J0', 'M17'],
        DRILL: ['G1 Z-4', 'G0 Z0', 'M17'],
    });
    const drilling = cuts.filter(el => el.sourceFile === 'DRILL_SPF');
    expect(drilling).toHaveLength(1);
    expect(drilling[0].X_start).toBeCloseTo(0);
    expect(drilling[0].Y_start).toBeCloseTo(10);
    expect(drilling[0].Z).toBe(-4);
});

test.each(['direct', 'modal'])('omitted PROC arguments preserve positions in a %s call', async mode => {
    const call = 'DRILL(,0,-7,"2,4")';
    const main = mode === 'modal' ? ['MCALL ' + call, 'G0 X10', 'MCALL'] : [call];
    const cuts = await parse(['G0 X0 Y0 Z0', ...main, 'M30'], {
        DRILL: ['PROC DRILL(REAL AA,INT BB,REAL CC,STRING[20] DD,INT EE)',
            'IF $P_SUBPAR[2]', 'G1 Z=CC+AA+BB+EE+$P_SUBPAR[1]+$P_SUBPAR[5]', 'ENDIF', 'M17'],
    });
    expect(cuts.map(el => el.Z)).toEqual([-7]);
});
