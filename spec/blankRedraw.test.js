jest.mock('../lib/sinumerik', () => ({__esModule: true, default: {sinumerikView: {}}}));
jest.mock('../lib/3d_view/view', () => ({select2DView: jest.fn()}));
jest.mock('../lib/utils', () => ({
    ...jest.requireActual('../lib/utils'),
    readShapeLines: jest.fn(async () => ['G0 X0 Z0', 'G1 X10 Z0', 'G1 X10 Z5', 'G1 X0 Z5']),
}));

const View = require('../lib/sinumerik').default;
const {drawChanges} = require('../lib/interpretator');
const {extractFlaggedShape, readShapeLines} = require('../lib/utils');

afterEach(() => { delete globalThis.atom; });

test('Redraw resolves the saved blank and drops its old geometry when the saved name is missing', async () => {
    const filename = '/test/main.mpf';
    const editor = {getPath: () => filename, getText: () => '', getCursorBufferPosition: () => ({row: 0})};
    globalThis.atom = {workspace: {getActiveTextEditor: () => editor}};
    const machine = {machineType: 'Lathe'};
    const program = {machine, blank: {name: 'STOCK'}};
    const pd = {filename, variables: {firstChannelVariables: {}},
        subroutines: [{name: 'STOCK', path: '/test/stock.spf'}]};
    View.sinumerikView = {
        eventRouter: {route: jest.fn()}, parseData: pd, programmData: {[filename]: program},
        singleLineDebugInfoDiv: {realTimeDebugCheck: {checked: false}},
        singleLineDebugBlankDiv: {input: {value: 'MISSING'}},
        singleLineDebugStringParseDetailsDiv: {errors: {}, appendChild: jest.fn()},
        singleLineDebugData: {machine},
    };

    await drawChanges(1);
    expect(readShapeLines).toHaveBeenCalledWith('/test/stock.spf');

    pd.blank = extractFlaggedShape(pd.canvas, 'blank');
    expect(pd.blank.length).toBeGreaterThan(0);

    program.blank = {name: 'MISSING'}; // The checkmark commits the field to program data.
    await drawChanges(1);
    expect(pd.blank).toEqual([]);
    expect(readShapeLines).toHaveBeenCalledTimes(1);
});
