jest.mock('../lib/sinumerik', () => ({__esModule: true, default: {sinumerikView: {}}}))

const View = require('../lib/sinumerik').default
const {createTimeDiv, setSlowDebugTimeActive, updateSlowDebugTime} = require('../lib/time')
const {buildAnimationPieces, subdivideElement} = require('../lib/utils')

function makeElement() {
    return {
        children: [],
        appendChild(child) { this.children.push(child) },
        querySelector(selector) { return this.children.find(child => `#${child.id}` === selector) },
        addEventListener(event, listener) { this[event] = listener },
    }
}

function move(type, start, end) {
    return {type, X_start: start, X: end, Y_start: 0, Y: 0, Z_start: 0, Z: 0,
        feed: {type: 'G94', value: 120}, spindleSpeed: {type: 'G97', value: 60}}
}

let view, slowDebug, machining, rapid

beforeEach(() => {
    globalThis.document = {createElement: makeElement}
    const timer = createTimeDiv()
    slowDebug = {checked: false}
    view = View.sinumerikView = {
        singleLineDebugInfoDiv: {slowDebugCheck: slowDebug},
        singleLineDebugParseStringTimeDiv: timer,
    }
    machining = timer.querySelector('#machiningTime')
    rapid = timer.querySelector('#rapidTimeDiv')
    machining.closest = () => timer
})

afterEach(() => { delete globalThis.document })

test('ordinary mode calculates the two full-program totals on click', () => {
    const canvas = [move('G1', 0, 20), move('G0', 20, 1020)]
    const readCanvas = jest.fn(() => canvas)
    view.parseData = {get canvas() { return readCanvas() }}

    updateSlowDebugTime()
    expect(readCanvas).not.toHaveBeenCalled()
    expect(machining.value).toBe('--:--:--')
    machining.click({target: machining})
    expect([machining.value, rapid.textContent]).toEqual(['00:00:10', '00:00:12'])
})

test('slow debug displays piece totals and apportions a thread by distance', () => {
    const feed = move('G1', 0, 20)
    const traverse = move('G0', 20, 1020)
    const pause = {type: 'pause', value: 'M0'}
    const thread = {...move('G34', 1020, 1060), thread: {turns: 8}}
    view.parseData = {
        canvas: [feed, traverse, pause, thread],
        elements: [move('G1', 0, 10), move('G1', 10, 20), traverse, pause,
            {...thread, X: 1030, thread_from: 0, thread_to: 0.25},
            {...thread, X_start: 1030, thread_from: 0.25, thread_to: 1}],
        elementFrames: [0, 0, 1, 2, 3, 3],
    }

    slowDebug.checked = true
    setSlowDebugTimeActive(true)
    expect([machining.value, rapid.textContent]).toEqual(['00:00:00', '00:00:00'])

    const expectPosition = (index, cutTime, rapidTime) => {
        view.parseData.drawnElementsNums = index
        updateSlowDebugTime()
        expect([machining.value, rapid.textContent]).toEqual([cutTime, rapidTime])
    }
    expectPosition(1, '00:00:05', '00:00:00')
    machining.click({target: machining})
    expect(machining.value).toBe('00:00:05')
    expectPosition(4, '00:00:10', '00:00:12')
    expectPosition(5, '00:00:12', '00:00:12')
    expectPosition(6, '00:00:18', '00:00:12')
    expectPosition(0, '00:00:00', '00:00:00')

    slowDebug.checked = false
    setSlowDebugTimeActive(false)
    expect([machining.value, rapid.textContent]).toEqual(['--:--:--', ''])
})

test('slow debug caps each initial rapid and counts it at ten times the speed', () => {
    const message = {type: 'msg', value: 'Start'}
    const approach = move('G0', 11000, 1000)
    const reposition = move('G0', 1000, 2000)
    const feed = move('G1', 2000, 0)
    const retract = move('G0', 0, 1000)
    const canvas = [approach, message, reposition, feed, retract]
    const {elements, frameOf, endFracOf} = buildAnimationPieces(canvas)
    expect(frameOf.slice(0, 11)).toEqual([0, 0, 0, 0, 0, 1, 2, 2, 2, 2, 2])
    expect(endFracOf[4]).toBe(1)
    expect(elements[10].X).toBe(2000)
    expect(elements.slice(frameOf.indexOf(4))).toEqual(subdivideElement(retract))

    view.parseData = {canvas, elements, elementFrames: frameOf, drawnElementsNums: 4}
    slowDebug.checked = true
    updateSlowDebugTime()
    expect(rapid.textContent).toBe('00:00:09')
    view.parseData.drawnElementsNums = 11
    updateSlowDebugTime()
    expect(rapid.textContent).toBe('00:00:13')
    view.parseData.drawnElementsNums = elements.length
    updateSlowDebugTime()
    expect(rapid.textContent).toBe('00:00:25')

    slowDebug.checked = false
    machining.click({target: machining})
    expect(rapid.textContent).toBe('00:02:24')
})
