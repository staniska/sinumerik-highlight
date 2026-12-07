jest.mock('../lib/sinumerik', () => ({__esModule: true, default: {sinumerikView: {}}}))
jest.mock('../lib/ipsResolve', () => ({programsFor: jest.fn()}))
jest.mock('../lib/machine-manager', () => ({readCompletionMachineSettings: jest.fn()}))

const {createSubroutineProvider, procParameters} = require('../lib/subroutineCompletion')
const {programsFor} = require('../lib/ipsResolve')
const fs = require('fs')
const os = require('os')
const path = require('path')

test('reads PROC labels, preserving nested commas, modifiers and CRLF', () => {
    expect(procParameters(['; PROC wrong(INT X)', ' N10 Proc CYC(VAR REAL A[2,3], STRING[16] B) SAVE\r']))
        .toEqual(['VAR REAL A[2,3]', 'STRING[16] B'])
    expect(procParameters(['PROC CYC( ) SAVE'])).toEqual([])
})

describe('subroutine completions and signatures', () => {
    let dir, provider, editor, line, column
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sin-completion-'))
        const cycle = path.join(dir, 'CYCLE.SPF')
        fs.writeFileSync(cycle, 'PROC CYCLE(REAL DEPTH, INT FEED)\r\n')
        const plain = path.join(dir, 'OTHER_CYC.SPF')
        fs.writeFileSync(plain, 'M17')
        programsFor.mockResolvedValue([{name: 'OTHER_CYC', path: plain}, {name: 'CYCLE', path: cycle},
            {name: 'CYCLE', path: plain}])
        global.atom = {workspace: {getTextEditors: () => []}}
        editor = {getPath: () => path.join(dir, 'MAIN.MPF'), getText: () => line,
            getCursorBufferPosition: () => ({row: 0, column}), lineTextForBufferRow: () => line}
        provider = createSubroutineProvider({machineData: {defaultMachine: 'LATHE'}})
    })
    afterEach(() => {
        delete global.atom
        fs.rmSync(dir, {recursive: true, force: true})
    })
    async function suggest(text, cursor = text.length) {
        line = text
        return provider.getSuggestions({editor, bufferPosition: {row: 0, column: cursor}})
    }
    test('filters from three letters, prioritizes prefix and prefers local declarations', async () => {
        expect(await suggest('cy')).toEqual([])
        const results = await suggest('N10 cyc')
        expect(results.map(s => s.displayText)).toEqual(['CYCLE', 'OTHER_CYC'])
        expect(results[0]).toMatchObject({snippet: 'CYCLE($0)', replacementPrefix: 'cyc'})
        expect(results[1].text).toBe('OTHER_CYC')
        expect((await suggest('cyc(42)', 3))[0].text).toBe('CYCLE')
        expect(await suggest('; cyc')).toEqual([])
    })
    test('re-entering a call restores its argument after nested expressions and quoted commas', async () => {
        line = 'CALL CYCLE(FUNC(A[2,3], "x,;"), 12) ; CYCLE(1'
        column = line.length
        expect(await provider.signatureAt(editor)).toBeNull()
        column = line.indexOf(' ;')
        expect(await provider.signatureAt(editor)).toBeNull()
        column = line.indexOf('12')
        expect(await provider.signatureAt(editor)).toMatchObject({name: 'CYCLE', index: 1})
        column = line.indexOf('3]')
        expect(await provider.signatureAt(editor)).toMatchObject({name: 'CYCLE', index: 0})
    })
})
