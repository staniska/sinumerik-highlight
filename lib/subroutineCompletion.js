'use babel'

import path from 'path'
import {CompositeDisposable} from 'atom'
import {programsFor} from './ipsResolve'
import {readCompletionMachineSettings} from './machine-manager'
import {parseAutoComment} from './inner-comment'
import {suggestionsFor} from './nameSuggest'
import {readProgramLines} from './utils'

// Keep commas in expressions, array dimensions and quoted strings out of the
// enclosing argument count. At the caret, the stack is the set of open calls.
function scanArguments(line, end, declarationStart = null) {
    const stack = []
    let quoted = false
    for (let i = 0; i < end; i++) {
        const ch = line[i]
        if (ch === '"') quoted = !quoted
        if (quoted) continue
        if (ch === ';') return null
        if (ch === '(' || ch === '[') {
            const name = ch === '(' && line.slice(0, i).match(/([\w.-]+)\s*$/)
            stack.push({name: name ? name[1].toUpperCase() : '', commas: []})
        } else if (ch === ')' || ch === ']') {
            const closed = stack.pop()
            if (declarationStart !== null && closed && !stack.length && ch === ')') {
                const ends = [...closed.commas, i]
                const args = ends.map((end, j) => {
                    const start = j ? closed.commas[j - 1] + 1 : declarationStart + 1
                    return line.slice(start, end).trim()
                })
                return {args: args.filter(Boolean)}
            }
        } else if (ch === ',' && stack.length) {
            const frame = stack[stack.length - 1]
            frame.commas.push(i)
        }
    }
    return {stack, quoted}
}

export function procParameters(lines) {
    for (const line of lines) {
        const proc = line.match(/^\s*(?:N\d+\s*)?PROC\s+[\w.-]+\s*/i)
        if (!proc) continue
        const start = proc[0].length
        if (line[start] !== '(') return []
        return scanArguments(line, line.length, start)?.args ?? []
    }
    return []
}

const cacheLifetime = 4000

export function createSubroutineProvider(view) {
    const catalogs = new WeakMap()
    let savedSettings
    async function catalog(editor) {
        const file = editor.getPath()
        if (!file) return new Map()
        if (!view.machineData && !savedSettings) savedSettings = readCompletionMachineSettings()
        const settings = view.machineData ?? await savedSettings
        const assigned = view.programmData?.[file]?.machine?.machineName
        const previous = catalogs.get(editor)
        const fresh = previous?.file === file && Date.now() < previous.expires
        const declared = assigned || (fresh ? previous.declared : parseAutoComment(editor.getText()).machine?.machineName)
        const machine = declared || settings.defaultMachine
        const key = JSON.stringify(settings.subroutines?.[machine] || [])
        if (fresh && previous.key === key && previous.machine === machine) return previous.entries

        const entries = programsFor(file, machine, settings).then(files => {
            const unique = new Map()
            for (const entry of files) {
                if (!unique.has(entry.name)) unique.set(entry.name, entry)
            }
            return unique
        })
        catalogs.set(editor, {file, key, machine, declared, entries, expires: Date.now() + cacheLifetime})
        return entries
    }

    function parameters(entry) {
        const file = path.normalize(entry.path)
        const open = atom.workspace.getTextEditors().find(e => e.getPath() && path.normalize(e.getPath()) === file)
        if (open) {
            const declaration = open.getBuffer().findSync(/^[ \t]*(?:N\d+[ \t]*)?PROC[ \t]+\w+[^\r\n]*/im)
            return declaration ? procParameters([open.getTextInBufferRange(declaration)]) : []
        }
        if (!entry.parameters) entry.parameters = readProgramLines(file).then(procParameters, () => [])
        return entry.parameters
    }

    return {
        selector: '.source.sinumerik',
        disableForSelector: '.comment, .string',
        excludeLowerPriority: false,
        async getSuggestions({editor, bufferPosition}) {
            const line = editor.lineTextForBufferRow(bufferPosition.row)
            const before = line.slice(0, bufferPosition.column)
            const prefix = before.match(/[\w.-]+$/)?.[0]
            if (!prefix || prefix.length < 3) return []
            const context = scanArguments(before, before.length)
            if (!context || context.quoted) return []
            const entries = await catalog(editor)
            const names = suggestionsFor(Array.from(entries.keys()), prefix)
            const hasParens = /^\s*\(/.test(line.slice(bufferPosition.column))
            return Promise.all(names.map(async name => {
                const args = await parameters(entries.get(name))
                const insertion = args.length && !hasParens ? {snippet: name + '($0)'} : {text: name}
                return {...insertion, displayText: name, replacementPrefix: prefix, type: 'function'}
            }))
        },
        async signatureAt(editor) {
            const {row, column} = editor.getCursorBufferPosition()
            const line = editor.lineTextForBufferRow(row)
            if (/^\s*(?:N\d+\s*)?PROC\b/i.test(line)) return null
            const calls = scanArguments(line, column)?.stack.filter(frame => frame.name)
            if (!calls?.length) return null
            const entries = await catalog(editor)
            for (const call of calls.reverse()) {
                const entry = entries.get(call.name)
                if (!entry) continue
                const args = await parameters(entry)
                if (args.length) return {name: call.name, index: call.commas.length, args}
            }
            return null
        }
    }
}

export function observeSignatureHelp(provider) {
    let current
    const subscription = atom.workspace.observeActiveTextEditor(editor => {
        current?.dispose()
        current = editor ? attachSignatureHelp(editor, provider) : null
    })
    return {dispose() { subscription.dispose(); current?.dispose() }}
}

function attachSignatureHelp(editor, provider) {
    const view = atom.views.getView(editor)
    const tip = document.createElement('div')
    tip.className = 'sinumerik-call-signature'
    let version = 0, frame = 0
    function position() {
        if (!tip.isConnected) return
        const area = view.querySelector('.scroll-view')?.getBoundingClientRect()
        const lines = view.querySelector('.lines')?.getBoundingClientRect()
        if (!area || !lines) { tip.hidden = true; return }
        const caret = view.pixelPositionForBufferPosition(editor.getCursorBufferPosition())
        const x = lines.left + caret.left, y = lines.top + caret.top
        const left = Math.max(0, area.left), right = Math.min(window.innerWidth, area.right)
        const top = Math.max(0, area.top), bottom = Math.min(window.innerHeight, area.bottom)
        const below = y + editor.getLineHeightInPixels()
        tip.hidden = x < left || x > right || below <= top || y >= bottom || right - left < 20
        if (tip.hidden) return
        const aboveSpace = y - top - 4, belowSpace = bottom - below - 4
        const space = Math.max(aboveSpace, belowSpace)
        if (space < 20) { tip.hidden = true; return }
        tip.style.maxWidth = (right - left) + 'px'
        tip.style.maxHeight = space + 'px'
        const box = tip.getBoundingClientRect()
        tip.style.left = Math.min(x, right - box.width) + 'px'
        tip.style.top = (aboveSpace >= box.height ? y - box.height - 4 : below + 4) + 'px'
    }
    function schedulePosition() {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(position)
    }
    async function update() {
        const request = ++version
        if (!view.hasFocus() || editor.getGrammar().scopeName !== 'source.sinumerik') {
            tip.remove()
            return
        }
        const signature = await provider.signatureAt(editor)
        if (request !== version) return
        if (!signature) { tip.remove(); return }
        tip.textContent = signature.name + '('
        signature.args.forEach((arg, i) => {
            if (i) tip.append(', ')
            const label = document.createElement(i === signature.index ? 'strong' : 'span')
            label.textContent = arg
            tip.append(label)
        })
        tip.append(')')
        document.body.appendChild(tip)
        position()
        schedulePosition()
    }
    const listeners = new CompositeDisposable(
        editor.onDidChangeCursorPosition(update), editor.onDidChange(update),
        editor.onDidChangeGrammar(update), view.onDidChangeScrollTop(schedulePosition),
        view.onDidChangeScrollLeft(schedulePosition)
    )
    const resize = new ResizeObserver(schedulePosition)
    resize.observe(view)
    window.addEventListener('resize', schedulePosition)
    view.addEventListener('focusin', update)
    const hide = () => { version++; tip.remove() }
    view.addEventListener('focusout', hide)
    update()
    return {dispose() {
        hide()
        listeners.dispose()
        resize.disconnect()
        cancelAnimationFrame(frame)
        window.removeEventListener('resize', schedulePosition)
        view.removeEventListener('focusin', update)
        view.removeEventListener('focusout', hide)
    }}
}
