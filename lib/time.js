'use babel'

import View from './sinumerik'

const slowDebugTimes = new WeakMap()

export const createTimeDiv = () => {
    const timerDiv = document.createElement('div')
    timerDiv.className = 'sinumerikTimeDiv'
    const textField = document.createElement('input')
    textField.type = 'button'
    // textField.disabled = true
    textField.id = 'machiningTime'
    textField.className = 'sinumerikTimeInput'
    textField.value = '--:--:--'
    textField.title = 'Calculate machining time'
    const rapidTimeDiv = document.createElement('div')
    rapidTimeDiv.id = 'rapidTimeDiv'
    rapidTimeDiv.className = 'sinumerikRapidTimeDiv'
    textField.addEventListener('click', (e) => {
        if (!View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) updateMachineTime(e)
    })
    timerDiv.appendChild(textField)
    timerDiv.appendChild(rapidTimeDiv)
    return timerDiv
}

const updateMachineTime = (e) => {
    const textField = e.target
    const elements = View.sinumerikView.parseData.canvas.filter(el => el.X_start !== undefined)
    // Thread blocks count as machining: they are a cut at a feed of their own,
    // and leaving them out understated a multi-pass thread by all of it.
    // A block whose thread was refused by the parser has no `thread` and is
    // left out — its pitch is exactly what is not known.
    const machiningTime = elements.filter(el => el.type === 'G1' || el.thread).reduce((t, el) => t + getElMachineTime(el), 0)
    const rapidTime = elements.filter(el => el.type === 'G0').reduce((t, el) => t + getElMachineTime(el), 0)
    textField.value = formatTime(machiningTime)
    const rapidField = e.target.closest('div').querySelector('#rapidTimeDiv')
    rapidField.textContent = formatTime(rapidTime)
}

export function setSlowDebugTimeActive(active) {
    const timer = View.sinumerikView.singleLineDebugParseStringTimeDiv
    if (!timer) return
    const machiningField = timer.querySelector('#machiningTime')
    machiningField.value = active ? formatTime(0) : '--:--:--'
    machiningField.title = active ? 'Machining time to current position' : 'Calculate machining time'
    timer.querySelector('#rapidTimeDiv').textContent = active ? formatTime(0) : ''
}

export function updateSlowDebugTime() {
    const view = View.sinumerikView
    const timer = view.singleLineDebugParseStringTimeDiv
    if (!timer || !view.singleLineDebugInfoDiv?.slowDebugCheck?.checked) return
    const {canvas, elements, elementFrames, drawnElementsNums} = view.parseData
    if (!elementFrames) return

    let times = slowDebugTimes.get(elements)
    if (!times) {
        times = buildSlowDebugTimes(elements, canvas, elementFrames)
        slowDebugTimes.set(elements, times)
    }
    const index = Math.min(drawnElementsNums ?? 0, elements.length)
    timer.querySelector('#machiningTime').value = formatTime(times.machining[index])
    timer.querySelector('#rapidTimeDiv').textContent = formatTime(times.rapid[index])
}

function buildSlowDebugTimes(elements, canvas, frameOf) {
    const machining = new Float64Array(elements.length + 1)
    const rapid = new Float64Array(elements.length + 1)
    let threadFrame = -1
    let threadTime = 0

    elements.forEach((piece, index) => {
        machining[index + 1] = machining[index]
        rapid[index + 1] = rapid[index]
        if (piece.X_start === undefined) return

        if (piece.thread) {
            const frame = frameOf[index]
            if (threadFrame !== frame) {
                threadFrame = frame
                threadTime = getElMachineTime(canvas[frame])
            }
            // Spread the block's time across its length at the average feed.
            const fraction = (piece.thread_to ?? 1) - (piece.thread_from ?? 0)
            machining[index + 1] += threadTime * fraction
        } else if (piece.type === 'G1') {
            machining[index + 1] += getElMachineTime(piece)
        } else if (piece.type === 'G0') {
            rapid[index + 1] += getElMachineTime(piece)
        }
    })

    return {machining, rapid}
}

const formatTime = (time) => {
    const seconds = Math.floor(time * 60 + 1e-9)
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(part => String(part).padStart(2, '0')).join(':')
}

// Revolutions per minute this element runs at. Under G96 the speed follows the
// diameter, so it is read at the element's own radius.
const spindleRpm = (el) => {
    let rpm = el.spindleSpeed.type === 'G97'
        ? el.spindleSpeed.value
        : el.spindleSpeed.value / Math.abs(el.X + el.X_start) * 315
    if (Number.isNaN(rpm)) rpm = 1000
    if (rpm > el.spindleSpeed.limit) rpm = el.spindleSpeed.limit
    return rpm
}

const getElMachineTime = (el) => {
    if (el.type === 'G0') return getLength(el) / (5000 * (el.rapidSpeedMultiplier ?? 1))

    // A thread takes one revolution per turn, whatever the pitch: the feedrate
    // word has no part in it, and `thread.turns` already is the integral of the
    // pitch along the block — so G34/G35 need nothing more than G33 does.
    if (el.thread) {
        const rpm = spindleRpm(el)
        return rpm > 0 ? el.thread.turns / rpm : 0
    }

    if (el.feed.type === 'G94') return getLength(el) / el.feed.value
    if (el.spindleSpeed.type === 'G97' || Math.abs(el.X - el.X_start) < 1) {
        const spindleNums = spindleRpm(el)
        return getLength(el) / (spindleNums * el.feed.value)
    } else {
        const divider = Math.round(Math.abs(el.X - el.X_start) + 1)
        return (Array(divider).fill('')
            .map((el_part, idx) => {
                return {
                    ...el,
                    X_start: el.X_start + (el.X - el.X_start) / divider * idx,
                    X: el.X_start + (el.X - el.X_start) / divider * (idx + 1),
                    Y_start: el.Y_start + (el.Y - el.Y_start) / divider * idx,
                    Y: el.Y_start + (el.Y - el.Y_start) / divider * (idx + 1),
                    Z_start: el.Z_start + (el.Z - el.Z_start) / divider * idx,
                    Z: el.Z_start + (el.Z - el.Z_start) / divider * (idx + 1),
                }
            }))
            .reduce((time, el_part) => {
                    return time + getElMachineTime(el_part)
                }, 0
            )
    }
}

const getLength = (el) => {
    const axes_names = ['X', 'Y', 'Z']
    return Math.sqrt(axes_names.reduce((l, ax) => l + (el[ax] - el[`${ax}_start`]) ** 2, 0))
}

