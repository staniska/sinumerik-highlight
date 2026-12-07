jest.mock('../lib/sinumerik', () => ({__esModule: true, default: {sinumerikView: {}}}));
jest.mock('../lib/3d_view/view', () => ({select2DView: jest.fn()}));

const View = require('../lib/sinumerik').default;
const {runStockSourceParse} = require('../lib/interpretator');
const {clearAxesPos} = require('../lib/coordinates');

afterEach(() => { delete globalThis.atom; });

async function parseProgram(main, files = {}, defDirectory) {
    const filename = '/test/main.mpf';
    const machine = {machineType: 'Mill', machineName: 'TEST_MILL'};
    View.sinumerikView = {
        programmData: {[filename]: {machine}},
        machineData: defDirectory ? {subroutines: {TEST_MILL: [defDirectory]}} : undefined,
        singleLineDebugData: {machine},
        parseData: {filename, variables: {firstChannelVariables: {}}, jumps: {}, contourElements: {}},
    };
    clearAxesPos(filename);
    const subs = Object.keys(files).map(name => ({name, path: '/test/' + name + '.SPF'}));
    globalThis.atom = {workspace: {getTextEditors: () => subs.map(sub => ({
        getPath: () => sub.path, getText: () => files[sub.name].join('\n'),
    }))}};
    return runStockSourceParse(filename, main, subs);
}

async function parse(main, files) {
    const result = await parseProgram(main, files);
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

test.each([
    ['G17', 'X', 'Y', 'Z'],
    ['G18', 'Z', 'X', 'Y'],
    ['G19', 'Y', 'Z', 'X'],
])('indirect moves in %s match explicit axis words', async (plane, first, second, depth) => {
    const start = ['G0 X0 Y0 Z0', plane];
    const explicit = await parse([...start, `G1 ${first}4 ${second}2 ${depth}=AC(-7)`,
        `G1 ${depth}=IC(2)`, 'M30']);
    const indirect = await parse([
        'DEF AXIS FIRST_AXIS, SECOND_AXIS, TOOL_AXIS, COPY_AXIS', ...start,
        'FIRST_AXIS=$P_AXN1 SECOND_AXIS=$P_AXN2 TOOL_AXIS=$P_AXN3',
        'COPY_AXIS=TOOL_AXIS',
        'G1 AX[FIRST_AXIS]=4 AX[SECOND_AXIS]=2 AX[COPY_AXIS]=AC(-7)',
        'G1 AX[ $P_AXN3 ]=IC(2)', 'M30',
    ]);
    const endpoints = cuts => cuts.map(({X, Y, Z}) => [X, Y, Z]);
    expect(endpoints(explicit)).toHaveLength(2);
    expect(endpoints(indirect)).toEqual(endpoints(explicit));
});

test('indirect arc centers in G18 reach the position before the modal drill', async () => {
    const main = ['G18 G0 X0 Y0 Z10', 'MCALL DRILL', 'PATTERN', 'MCALL', 'M30'];
    const drill = ['DEF AXIS DRILL_AXIS', 'DRILL_AXIS=$P_AXN3', 'G1 AX[DRILL_AXIS]=-4', 'G0 AX[DRILL_AXIS]=0', 'M17'];
    const explicit = await parse(main, {
        PATTERN: ['G3 Z0 X10 K=AC(0) I=AC(0)', 'M17'], DRILL: drill,
    });
    const indirect = await parse(main, {
        PATTERN: ['DEF AXIS ABSCISSA,ORDINATE', 'ABSCISSA=$P_AXN1 ORDINATE=$P_AXN2',
            'G3 AX[ABSCISSA]=0 AX[ORDINATE]=10 IP[ABSCISSA]=AC(0) IP[ORDINATE]=AC(0)', 'M17'],
        DRILL: drill,
    });
    expect(indirect.map(({X, Y, Z}) => [X, Y, Z])).toEqual(explicit.map(({X, Y, Z}) => [X, Y, Z]));
    expect(indirect.filter(el => el.sourceFile === 'DRILL_SPF')).toEqual([
        expect.objectContaining({X_start: 10, Y: -4, callStack: [
            {file: '/test/main.mpf', row: 2},
            {file: '/test/PATTERN.SPF', row: 2},
        ]}),
    ]);
});

test('indirect words reject unbound and string addresses while preserving quoted text', async () => {
    const result = await parseProgram([
        'DEF AXIS TOOL_AXIS', 'DEF STRING[8] TEXT_AXIS="X"', 'G0 X0 Y0 Z0',
        'G1 X10 AX[TEXT_AXIS]=5', 'TOOL_AXIS=TEXT_AXIS', 'G1 AX[TOOL_AXIS]=5',
        'MSG("Move AX[UNKNOWN_AXIS]=5")', 'G1 Z-1 ; AX[TOOL_AXIS]=5', 'M30',
    ]);
    expect(result.errors.map(error => error.row)).toEqual([3, 4, 5]);
    expect(result.canvas).toContainEqual(expect.objectContaining({type: 'msg', value: 'Move AX[UNKNOWN_AXIS]=5'}));
    expect(result.canvas.filter(el => el.type === 'G1')).toEqual([
        expect.objectContaining({X: 0, Y: 0, Z: -1, row: 7}),
    ]);
});

test('local and machine DEF lists feed the same motion parser', async () => {
    const fs = require('node:fs/promises');
    const os = require('node:os');
    const path = require('node:path');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sinumerik-def-'));
    try {
        await fs.writeFile(path.join(directory, 'GLOBAL.DEF'),
            'N10 DEF CHAN INT BASE_DEPTH=-7.5, RAPID_HEIGHT=9.6 ; machining values\r\n');
        const result = await parseProgram([
            '  DEF\tINT EXTRA_DEPTH=-2, UNUSED\r', 'G0 X0 Y0 Z=RAPID_HEIGHT',
            'BASE_DEPTH=-7.5', 'G1 Z=BASE_DEPTH+EXTRA_DEPTH+UNUSED', 'M30',
        ], {}, directory);
        expect(result.errors).toEqual([]);
        expect(result.canvas.filter(el => el.type === 'G1')).toEqual([
            expect.objectContaining({Z_start: 10, Z: -9}),
        ]);
    } finally {
        await fs.rm(directory, {recursive: true});
    }
});

test.each(['direct', 'modal'])('INT conversion in declarations, expressions and %s parameters', async mode => {
    const call = 'CUT(-3.5,3.4999999,3.5000001)';
    const invoke = mode === 'modal' ? ['MCALL ' + call, 'G0 X10', 'MCALL'] : [call];
    const cuts = await parse(['DEF INT INIT=3.75', 'DEF REAL EXACT=3.75', 'G0 X0 Y0 Z0',
        'G1 X=INIT Y=EXACT', ...invoke, 'M30'], {
        CUT: ['PROC CUT(INT NEG,INT BELOW,INT ABOVE)', 'DEF INT COUNT',
            'COUNT=NEG-0.500001', 'G1 X=COUNT Y=BELOW Z=ABOVE', 'M17'],
    });
    expect(cuts.map(({X, Y, Z}) => [X, Y, Z])).toEqual([[4, 3.75, 0], [-4, 3, 4]]);
});

test('out-of-range INT assignment reports the source row and preserves the previous value', async () => {
    const result = await parseProgram(['DEF INT VAL=3', 'G0 X0 Y0 Z0', 'VAL=2147483647.5',
        'VAL=-2147483648.50001', 'G1 Z=VAL', 'M30']);
    expect(result.errors.map(err => err.row)).toEqual([2, 3]);
    expect(result.canvas.find(el => el.type === 'G1').Z).toBe(3);
});

test('INT FOR counter rounds its starting value', async () => {
    const cuts = await parse(['DEF INT COUNT', 'G0 X0 Y0 Z0', 'FOR COUNT=1.5 TO 3',
        'G1 X=COUNT', 'ENDFOR', 'M30']);
    expect(cuts.map(el => el.X)).toEqual([2, 3]);
});

test('out-of-range INT declaration and PROC parameter are diagnosed', async () => {
    const result = await parseProgram(['DEF INT BAD=2147483648', 'G0 X0 Y0 Z0', 'CUT(-2147483649)', 'M30'], {
        CUT: ['PROC CUT(INT DEPTH)', 'G1 Z-5', 'M17'],
    });
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0].text).toContain('DEF parse error');
    expect(result.errors[1].text).toContain('Invalid argument for DEPTH');
    expect(result.canvas.filter(el => el.type === 'G1')).toHaveLength(0);
});

test('indexed arithmetic, nested subscripts, conditionals and messages use the current element', async () => {
    const result = await parseProgram(['DEF INT IDX=1, COUNTS[3]', 'DEF REAL DEPTH[3], STEP=2.75',
        'G0 X0 Y0 Z0', 'COUNTS[0]=-3.5 COUNTS[IDX]=1.6', 'DEPTH[IDX + 1]=STEP+COUNTS[0]',
        'IF COUNTS[IDX]==2', 'G1 X=COUNTS[0] Y=DEPTH[0] Z=DEPTH[COUNTS[1]]', 'ENDIF',
        'MSG("DEPTH[IDX]="<<DEPTH[MAXVAL(IDX,2)])', 'M30']);
    expect(result.errors).toEqual([]);
    expect(result.canvas.filter(el => el.type === 'G1')).toEqual([expect.objectContaining({X: -3, Y: 0, Z: -0.25})]);
    expect(result.canvas).toContainEqual(expect.objectContaining({type: 'msg', value: 'DEPTH[IDX]=-0.25'}));
});

test.each(['-1', '2', '0.99999999', '1,0', '', 'MISSING'])('invalid index [%s] reports both source rows and preserves values', async index => {
    const result = await parseProgram(['DEF REAL AA[2], BB=7', 'G0 X0 Y0 Z0', 'AA[0]=4',
        'AA[' + index + ']=9', 'BB=AA[' + index + ']', 'G1 X=AA[0] Y=AA[1] Z=BB', 'M30']);
    expect([...new Set(result.errors.map(e => e.row))]).toEqual([3, 4]);
    expect(result.canvas).toContainEqual(expect.objectContaining({type: 'G1', X: 4, Y: 0, Z: 7}));
});

test('invalid element and whole-array assignments preserve prior elements', async () => {
    const result = await parseProgram(['DEF INT VALS[1]', 'G0 X0 Y0 Z0', 'VALS[0]=4',
        'VALS[0]=2147483647.5', 'VALS[0]=MISSING', 'VALS=5', 'G1 Z=VALS[0]', 'M30']);
    expect(result.errors.map(e => e.row)).toEqual([3, 4, 5]);
    expect(result.canvas).toContainEqual(expect.objectContaining({type: 'G1', Z: 4}));
});

test('machine arrays persist across calls and a local array gets fresh storage on each call', async () => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'sinumerik-array-'));
    try {
        await fs.writeFile(path.join(directory, 'GLOBAL.DEF'), 'DEF CHAN REAL DEPTH[2],TOTAL[1]');
        const result = await parseProgram(['G0 X0 Y0 Z0', 'DEPTH[0]=9', 'CUT', 'CUT', 'G1 X=DEPTH[0]', 'M30'], {
            CUT: ['DEF INT DEPTH[2]', 'DEPTH[0]=DEPTH[0]+1', 'TOTAL[0]=TOTAL[0]+0.5',
                'G1 X=DEPTH[0] Y=TOTAL[0]', 'M17'],
        }, directory);
        expect(result.errors).toEqual([]);
        expect(result.canvas.filter(el => el.type === 'G1').map(({X, Y}) => [X, Y])).toEqual([[1, .5], [1, 1], [9, 1]]);
    } finally {
        await fs.rm(directory, {recursive: true});
    }
});

test('rewinding Slow Debug shows the array at the selected motion', async () => {
    const history = require('../lib/variableLog');
    const record = jest.spyOn(history, 'noteVariableChanges');
    try {
        const cuts = await parse(['DEF INT VALS[2]', 'G0 X0 Y0 Z0', 'VALS[0]=3', 'G1 X1', 'VALS[1]=7', 'G1 X2', 'M30']);
        const log = record.mock.calls[0][0];
        const entries = log[cuts[0].sourceFile].VALS;
        expect(entries.map(({at}) => history.formatVariableValue(history.variablesAt(log, cuts[0].sourceFile, at).VALS)))
            .toEqual(['[0, 0]', '[3, 0]', '[3, 7]']);
    } finally {
        record.mockRestore();
    }
});

test('array elements drive WHILE, FOR and a scalar PROC argument', async () => {
    const cuts = await parse(['DEF INT VALS[4], IDX', 'G0 X0 Y0 Z0', 'VALS[3]=2',
        'FOR IDX=0 TO VALS[3]', 'VALS[IDX]=IDX+1', 'ENDFOR', 'WHILE VALS[2]>1',
        'CUT(VALS[VALS[2]-1])', 'VALS[2]=VALS[2]-1', 'ENDWHILE', 'M30'], {
        CUT: ['PROC CUT(INT DEPTH)', 'G1 Z=DEPTH', 'M17'],
    });
    expect(cuts.map(el => el.Z)).toEqual([3, 2]);
});

test('invalid scalar subscripts and extra dimensions leave the scalar destination intact', async () => {
    const result = await parseProgram(['DEF INT AA[2], IDX=4', 'G0 X0 Y0 Z0',
        'IDX=IDX[0]', 'IDX=AA[0][1]', 'G1 Z=IDX', 'M30']);
    expect([...new Set(result.errors.map(e => e.row))]).toEqual([2, 3]);
    expect(result.canvas).toContainEqual(expect.objectContaining({type: 'G1', Z: 4}));
});
