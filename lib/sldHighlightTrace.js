'use babel';

const watches = new Map()

function snapshot(editor, readState) {
    const markers = editor.getLineDecorations({class: 'sld-active-line'}).map(decoration => {
        const marker = decoration.getMarker()
        return {id: marker.id, range: marker.getBufferRange().serialize()}
    })
    return {...readState(), cursor: editor.getCursorBufferPosition().serialize(), markers}
}

export function watchSldHighlightEdits(editor, readState) {
    if (watches.has(editor)) return

    let timer = null
    const edits = editor.getBuffer().onWillChange(() => {
        // Several changes can belong to the same synchronous editor command.
        if (timer !== null) return
        const before = snapshot(editor, readState)
        if (!before.markers.length) return
        timer = setTimeout(() => {
            timer = null
            const after = snapshot(editor, readState)
            const record = JSON.stringify({file: editor.getPath(), before, after})
            if (after.markers.length) console.warn('[SLD highlight]', record)
            else console.info('[SLD highlight]', record)
        }, 0)
    })
    const destroyed = editor.onDidDestroy(dispose)
    function dispose() {
        clearTimeout(timer)
        edits.dispose()
        destroyed.dispose()
        watches.delete(editor)
    }
    watches.set(editor, dispose)
}

export function disposeSldHighlightTrace() {
    for (const dispose of watches.values()) dispose()
}
