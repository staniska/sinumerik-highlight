jest.mock('../lib/sinumerik', () => ({
    __esModule: true,
    default: {
        sinumerikView: {
            parseData: {
                variables: {},
                variablesDirty: new Set(),
                errors: [],
            }
        }
    }
}));

const {parseDefPart, checkDef} = require('../lib/defParser');
const {maskStringSpaces, STRING_SPACE_SENTINEL} = require('../lib/utils');

// --- parseDefPart ---
// Pure function: parses a "TYPE name" string into {type, name} or false.

describe('parseDefPart', () => {
    test('REAL type', () => {
        expect(parseDefPart('REAL myVar')).toEqual({type: 'real', name: 'myVar'});
    });

    test('INT type', () => {
        expect(parseDefPart('INT counter')).toEqual({type: 'int', name: 'counter'});
    });

    test('BOOL type', () => {
        expect(parseDefPart('BOOL flag')).toEqual({type: 'bool', name: 'flag'});
    });

    test('CHAR type', () => {
        expect(parseDefPart('CHAR ch')).toEqual({type: 'char', name: 'ch'});
    });

    test('AXIS type', () => {
        expect(parseDefPart('AXIS ax')).toEqual({type: 'axis', name: 'ax'});
    });

    test('STRING[n] type', () => {
        expect(parseDefPart('STRING[32] label')).toEqual({type: 'string[32]', name: 'label'});
    });

    test('CHAN keyword is stripped before parsing', () => {
        expect(parseDefPart('CHAN REAL myVar')).toEqual({type: 'real', name: 'myVar'});
    });

    test('unknown type returns false', () => {
        expect(parseDefPart('FLOAT myVar')).toBe(false);
    });

    test('single token (no type) returns false', () => {
        expect(parseDefPart('myVar')).toBe(false);
    });

    test('name too short (< 2 alpha chars) returns false', () => {
        expect(parseDefPart('REAL x')).toBe(false);
    });
});

// --- checkDef ---
// Reads DEF/PROC lines and populates View.sinumerikView.parseData.variables.

describe('checkDef', () => {
    let View;

    beforeEach(() => {
        View = require('../lib/sinumerik').default;
        View.sinumerikView.parseData.variables = {prog: {}};
        View.sinumerikView.parseData.errors = [];
    });

    test('DEF REAL creates variable with float value', () => {
        checkDef('DEF REAL myVar=3.14', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.myVar).toEqual({
            name: 'myVar', type: 'real', value: 3.14
        });
    });

    test('DEF INT creates variable with int value', () => {
        checkDef('DEF INT counter=5', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.counter).toEqual({
            name: 'counter', type: 'int', value: 5
        });
    });

    test('DEF without value defaults to 0', () => {
        checkDef('DEF REAL myVar', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.myVar.value).toBe(0);
    });

    test('non-DEF/PROC line is ignored', () => {
        checkDef('G1 X10 Y20', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog).toEqual({});
        expect(View.sinumerikView.parseData.errors).toHaveLength(0);
    });

    test('DEF with inline comment strips comment', () => {
        checkDef('DEF REAL myVar=1.5 ; comment', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.myVar.value).toBe(1.5);
    });

    test('DEF STRING strips surrounding quotes', () => {
        checkDef('DEF STRING[8] pipka="Popa"', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.pipka).toEqual({
            name: 'pipka', type: 'string[8]', value: 'Popa'
        });
    });

    test('DEF STRING with spaces in the literal keeps the masked sentinel, not a real space', () => {
        // mirrors how the line actually arrives at checkDef: parseRows runs
        // maskStringSpaces over the whole program before checkDef ever sees it.
        const maskedLine = maskStringSpaces('DEF STRING[8] pipka="Po Pa"');
        checkDef(maskedLine, 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.pipka.value).toBe(`Po${STRING_SPACE_SENTINEL}Pa`);
    });

    test('DEF STRING without an initial value defaults to 0, not a crash', () => {
        checkDef('DEF STRING[8] pipka', 'prog', [], 0);
        expect(View.sinumerikView.parseData.variables.prog.pipka.value).toBe(0);
    });
    test('a scalar list shares its type and keeps each initializer', () => {
        const pd = View.sinumerikView.parseData;
        pd.variablesDirty.clear();
        checkDef('  DEF\tREAL  HH2, _FAK1 = 1, _AD24=-.25, SDIS \r', 'prog', [], 0);
        expect(pd.errors).toEqual([]);
        expect(Object.fromEntries(Object.entries(pd.variables.prog).map(([name, variable]) => [name, variable.value])))
            .toEqual({HH2: 0, _FAK1: 1, _AD24: -0.25, SDIS: 0});
        expect([...pd.variablesDirty]).toEqual(['HH2', '_FAK1', '_AD24', 'SDIS']);
    });

    test('initializers preserve separators and spaces inside strings', () => {
        const line = 'DEF STRING[32] TEXT="A, B=C; D", OTHER="N10 DEF" ; comment';
        checkDef(maskStringSpaces(line), 'prog', [], 0);
        const variables = View.sinumerikView.parseData.variables.prog;
        expect(variables.TEXT.value).toBe(`A,${STRING_SPACE_SENTINEL}B=C;${STRING_SPACE_SENTINEL}D`);
        expect(variables.OTHER.value).toBe(`N10${STRING_SPACE_SENTINEL}DEF`);
    });

    test.each(['DEF INT AA=1,,BB=2', 'DEF REAL AA=1,BB=1+2', 'DEF STRING[20] AA="unclosed'])(
        'rejects an invalid declaration without registering a partial list (%s)', line => {
            checkDef(line, 'prog', [], 4);
            const pd = View.sinumerikView.parseData;
            expect(pd.variables.prog).toEqual({});
            expect(pd.errors).toEqual([expect.objectContaining({row: 4})]);
        }
    );

});

test.each([
    [3.5, 4], [-2.5, -3], [-3.5, -4], [-3.6, -4], [-0.5, -1], [-0.49, 0],
    [2147483647.49, 2147483647], [-2147483648.49, -2147483648],
    [2147483647.5, NaN], [-2147483648.5, NaN], [Infinity, NaN], [NaN, NaN],
])('INT rounds %s to %s within the signed 32-bit range', (input, expected) => {
    expect(require('../lib/defParser').intValue(input)).toBe(expected);
});

test.each(['INT AA[0]', 'INT AA[32768]', 'REAL AA[-1]', 'INT AA[2.5]', 'INT AA[BB]',
    'INT AA[2,3]', 'INT AA[2][3]', 'REAL AA[2]=5', 'BOOL AA[3]', 'STRING[10] AA[2]'])(
    'rejects unsupported array declaration %s', declaration => {
        expect(require('../lib/defParser').parseDefList(declaration)).toBeNull();
    });
