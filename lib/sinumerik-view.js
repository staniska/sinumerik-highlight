'use babel';
/** @jsx etch.dom */

import EventRouter from "./event-router";
import {loadDataFromComment} from './inner-comment';
import {checkMachine, loadMachineData, saveMachineData} from "./machine-manager";
import {resizeSLDComponents} from "./single-line-debug"
import View from './sinumerik';
import sinumerik from "./sinumerik";
import {drawChanges, runBoundingContourParse} from "./interpretator";
import {getSnippets} from "./snippets";
import {handleSelection} from "./selection";
import {generateContourEditContainers} from "./contourEdit/contourEdit";
import {updateContourEditData} from "./contourEdit/tools/fs";
import {generatePlanes, selectPlane, selectUnits} from "./contourEdit/contourEditRight";
import {updatePrecisionButtons} from "./contourEdit/tools/createContourTools";
import {draw, updateDiamonAx, resizeContourEditCanvas} from "./contourEdit/canvas";
import {normalizeFileName, readProgramLines, extractBoundingContourBlock} from "./utils";

const path = require('path')

// Bounding-contour preflight: count WHILE/FOR nesting depth at callRow.
// REPEAT is not handled statically (its block is between a label above
// and the REPEAT line below); the runtime visited-counter guard in
// parseRows catches that case via boundingContourRequest.error.
function _isInsideLoop(lines, callRow) {
    let depth = 0
    for (let i = 0; i < callRow && i < lines.length; i++) {
        const line = lines[i].split(';')[0].toUpperCase()
        const ends = line.match(/\bEND(WHILE|FOR)\b/g)
        const starts = line.match(/\b(WHILE|FOR)\b/g)
        if (ends) depth -= ends.length
        if (starts) depth += starts.length
    }
    return depth > 0
}

export default class SinumerikView {

    constructor(serializedState) {
        this.eventRouter = new EventRouter();
        this.cycleHighlightMarker = [];
        this.cycleHighlight = [];

        let sinumerikEventHandler = this.eventRouter.route.bind(this);
        const Editor = atom.workspace.getActiveTextEditor();

        if (Editor) {
            this.selectionContains = (row) => {
                if (!this.selection) {
                    return
                }
                if (!this.selection.intersectsRow(row)) {
                    return
                }
                if (this.selection.end.row === row) {
                    if (this.selection.end.column === 0) {
                        return
                    }
                }
                return true
            }

            Editor.onDidChangeSelectionRange((selection) => {
                handleSelection(selection.newBufferRange)
            })

            Editor.onDidChangeCursorPosition(function () {
                sinumerikEventHandler('{"emitter": "editor", "event": "changeCursorPosition"}');
            });

            atom.workspace.onDidChangeActiveTextEditor(function (editor) {
                if (!View.modalPanel.visible) return
                const Editor = atom.workspace.getActiveTextEditor();
                if (!Editor) return

                View.sinumerikView.suggestUnpinIfUnrelated(Editor)

                const timerDiv = document.querySelector('#machiningTime')
                if (timerDiv && !View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) {
                    timerDiv.value = '--:--:--'
                    document.querySelector('#rapidTimeDiv').textContent = ''
                }

                Editor.onDidChangeSelectionRange((selection) => {
                    handleSelection(selection.newBufferRange)
                })

                const filename = Editor.getPath();
                // The LAST dot, and a title without one is simply not a G-code
                // file. `split('.')[1]` threw on a title with no extension at
                // all — and an exception here stops the whole handler, so
                // nothing below ran: moving from a program to a plain file left
                // the panel still believing it was drawing the program, with a
                // slow-debug run armed on it. It also missed `op10.v2.mpf`.
                const extension = (Editor.getTitle() ?? '').split('.').pop().toUpperCase();
                if (extension.match(/MPF|SPF/)) {
                    try {
                        // Unconditionally, now that a re-read only takes over
                        // the fields whose declaration in the TEXT has changed
                        // (inner-comment.js::refreshDataFromComment). Guarded by
                        // "only if there is no record yet", a comment edited by
                        // hand reached nothing until Pulsar was restarted.
                        loadDataFromComment();
                        checkMachine();
                    } catch (e) {
                        // Reading a comment must not cost the panel the news
                        // that the editor moved: that news is what winds up a
                        // slow-debug run and re-points the drawing.
                        console.log('auto-comment on editor change', e);
                    }
                }
                if (View.sinumerikView.activeTab == 'singleLine' &&
                    !View.sinumerikView.sldPinnedFile) {
                    sinumerikEventHandler('{"emitter": "singleLine", "event": "changeEditor"}');
                }
                if (View.sinumerikView.activeTab === 'contourEdit') {
                    sinumerikEventHandler('{"emitter": "singleLine", "event": "changeEditor"}')
                    if (View.sinumerikView.contourEditData) {
                        updateContourEditData()
                        View.sinumerikView.contourEditData.plane = selectPlane()
                        View.sinumerikView.contourEditData.units = selectUnits()
                        updatePrecisionButtons()
                        updateDiamonAx()
                        draw()
                    }
                }

                editor.onDidChangeCursorPosition(function () {
                    sinumerikEventHandler('{"emitter": "editor", "event": "changeCursorPosition"}');
                });
            });
        }

        this.activeTab = 'singleLine';

        this.Panel = document.createElement('div');
        this.Panel.classList.add('sinumerikPanel');
        this.addTemplate(this.Panel);
        this.Panel.dataset.activeTab = 'singleLine';
    }

    displayForm(modal) {
        if (modal.isVisible())
            modal.hide();
        else {
            this.resetValues();
            this.createWindow();
            modal.show();
        }
        this.update({modal});
    }

    addTemplate(parent) {

        //Panel head
        this.headContainer = document.createElement('div');
        this.headContainer.classList.add('sinumerikPanelHeadContainer');
        this.head = document.createElement('div');
        this.head.classList.add('sinumerikPanelHead');
        this.headContainer.appendChild(this.head);
        parent.appendChild(this.headContainer);
        //Panel main and right div's
        this.centralContainer = document.createElement('div');
        this.centralContainer.classList.add('sinumerikPanelCentralContainer');
        //Panel main
        this.main = document.createElement('div');
        this.main.classList.add('sinumerikPanelMain');
        //panel right
        this.right = document.createElement('div');
        this.right.classList.add('sinumerikPanelRight');
        //Append
        this.centralContainer.appendChild(this.main);
        this.centralContainer.appendChild(this.right);
        parent.appendChild(this.centralContainer);
        //Foot
        this.footContainer = document.createElement('div');
        this.footContainer.classList.add('sinumerikPanelFootContainer');
        this.foot = document.createElement('div');
        this.foot.classList.add('sinumerikPanelFoot');
        this.footContainer.appendChild(this.foot);
        parent.appendChild(this.footContainer);

        this.resizeDiv = document.createElement('div')
        this.resizeDiv.className = 'resize'
        this.resizeDiv.addEventListener('mousedown', handleMouseDown)
        parent.appendChild(this.resizeDiv);

        this.singleLineDebug();
        this.contourEdit();
        this.machineManager();

        this.savePanelWidth = document.createElement('button')
        this.savePanelWidth.className = 'sinumerikButton icon-check sinumerikButton--savePanelWidth'
        this.savePanelWidth.title = 'Save panel width'
        this.savePanelWidth.addEventListener('click', () => {
            this.machineData.panelWidth = (this.Panel.offsetWidth)
            saveMachineData()
            this.resizePanel()
        })
        this.head.appendChild(this.savePanelWidth);
    }

    machineManager() {
        let sinumerikEventHandler = this.eventRouter.route.bind(this);
        //region TopPanelButton
        this.machineManagerButton = document.createElement('button');
        this.machineManagerButton.innerText = 'Machine\nManager';
        this.machineManagerButton.className = 'sinumerikPanelHeadButton';
        this.machineManagerButton.addEventListener('click', function () {
            sinumerikEventHandler('{"emitter": "machineManager", "event": "machineManagerButtonClick"}');
        });
        this.head.appendChild(this.machineManagerButton);
        //endregion

        //region Foot container for controls
        this.machineManagerFootContainer = document.createElement('div');
        this.machineManagerFootContainer.className = "sinumerikMachineManagerFoot";
        this.foot.appendChild(this.machineManagerFootContainer);
        //endregion

        //region Main container
        this.machineManagerMainWindow = document.createElement('div');
        this.machineManagerMainWindow.className = "sinumerikMachineManagerMain";
        this.main.appendChild(this.machineManagerMainWindow);
        //endregion

        //region Right container
        this.machineManagerRightContainer = document.createElement('div');
        this.machineManagerRightContainer.className = "sinumerikMachineManagerRightContainer";
        this.right.appendChild(this.machineManagerRightContainer);

        //region Head
        this.machineManagerRightHead = document.createElement('div');
        this.machineManagerRightHead.className = 'sinumerikMachineManagerHead';
        this.machineManagerRightHead.innerText = 'Machines';
        this.machineManagerRightContainer.appendChild(this.machineManagerRightHead);
        //endregion

        //region Machine search button
        this.machineManagerMachineSearchButton = document.createElement('button');
        this.machineManagerMachineSearchButton.className = 'sinumerikRightButtons icon-search';
        this.machineManagerMachineSearchButton.addEventListener('click', function () {
            sinumerikEventHandler('{"emitter": "machineManager", "event": "machineManagerMachineSearchButtonClick"}');
        });
        this.machineManagerMachineSearchButton.title = 'Search';
        this.machineManagerRightContainer.appendChild(this.machineManagerMachineSearchButton);
        //endregion

        //region Search input
        this.machineManagerMachineSearchInput = document.createElement('input');
        this.machineManagerMachineSearchInput.className = 'sinumerikMachineSearchInput native-key-bindings';
        this.machineManagerMachineSearchInput.type = 'text';
        this.machineManagerMachineSearchInput.addEventListener('keydown', function (e) {
            if (e.keyCode == 13) {
                sinumerikEventHandler('{"emitter": "machineManager", "event": "machineManagerMachineSearchButtonClick"}');
            }
        });
        this.machineManagerRightContainer.appendChild(this.machineManagerMachineSearchInput);

        //endregion

        //region New Machine button
        this.machineManagerNewMachineButton = document.createElement('button');
        this.machineManagerNewMachineButton.className = 'sinumerikRightButtons icon-plus';
        this.machineManagerNewMachineButton.addEventListener('click', function () {
            sinumerikEventHandler('{"emitter": "machineManager", "event": "machineManagerNewMachineButtonClick"}');
        });
        this.machineManagerNewMachineButton.title = 'Create a machine';
        this.machineManagerRightContainer.appendChild(this.machineManagerNewMachineButton);
        //endregion
        //endregion

        this.toolContainer = document.createElement('div');
        this.toolContainer.className = 'toolContainer';
        this.right.appendChild(this.toolContainer);
        this.toolContainer.head = document.createElement('div');
        this.toolContainer.head.className = 'sinumerikMachineManagerHead';
        this.toolContainer.head.innerText = 'Tools';
        this.toolContainer.appendChild(this.toolContainer.head);
        this.toolContainer.secondHead = document.createElement('div');
        this.toolContainer.secondHead.innerText = 'Tool numbers for parse $TC_DP2 variable (tool orientataion)'
        this.toolContainer.appendChild(this.toolContainer.secondHead);
        this.toolContainer.body = document.createElement('div');
        this.toolContainer.appendChild(this.toolContainer.body);

    }

    singleLineDebug() {
        let sinumerikEventHandler = this.eventRouter.route.bind(this);

        //Button for single line debug
        this.singleLineDebugButton = document.createElement('button');
        this.singleLineDebugButton.innerText = 'SL\ndebug';
        this.singleLineDebugButton.className = 'sinumerikPanelHeadButtonSelect';
        //first onclick create single line debug containers
        // let SLDebug = this.singleLineDebug.bind(this);
        this.singleLineDebugButton.addEventListener("click", function () {
            // SLDebug();
            sinumerikEventHandler('{"emitter": "singleLine", "event": "singleLineDebugButtonClick"}');
        });
        this.head.appendChild(this.singleLineDebugButton);

        //region Foot container for controls.
        this.singleLineDebugFootContainer = document.createElement('div');
        this.singleLineDebugFootContainer.className = 'sinumerikSLDFootContainer';
        this.foot.appendChild(this.singleLineDebugFootContainer);
        //endregion

        //region Main container
        this.singleLineDebugMainWindow = document.createElement('div');
        this.singleLineDebugMainWindow.className = "sinumerikSingleLineDebugMain";
        this.main.appendChild(this.singleLineDebugMainWindow);
        //endregion
    }

    contourEdit() {
        let sinumerikEventHandler = this.eventRouter.route.bind(this);

        //Button for contour Edit
        this.contourEditButton = document.createElement('button');
        this.contourEditButton.innerText = 'contour\nedit';
        this.contourEditButton.className = 'sinumerikPanelHeadButton';
        this.contourEditButton.addEventListener('click', function () {
            sinumerikEventHandler('{"emitter": "contourEdit", "event": "contourEditButtonClick"}');
        });
        this.head.appendChild(this.contourEditButton);

        generateContourEditContainers(this)
    }

    resizePanel(increment) {
        if (!this.machineData) {
            loadMachineData(() => {
                setTimeout(()=> {
                    if (!this.machineData) console.log('jopa')
                    this.resizePanel()
                }, 300)
            })
            return
        }

        const editorWidth = atom.workspace.panelContainers.top.element.offsetWidth;
        const editorHeight = atom.workspace.paneContainers.right.element.clientHeight;
        const widthFactor = 0.6;

        let panelWidth
        if (increment === undefined) {
            if (!this.machineData.panelWidth) {
                panelWidth = editorWidth * widthFactor
            } else {
                panelWidth = this.machineData.panelWidth
            }
        } else {
            panelWidth = this.Panel.offsetWidth + increment
            if (panelWidth < 100) return 1
            if (editorWidth < 100 && increment > 0) return 1
        }

        this.Panel.style.setProperty('--panel-width', `${panelWidth}px`)
        this.Panel.style.setProperty('--panel-height', `${editorHeight}px`)
        if (!atom.workspace.getActiveTextEditor()) {
            return 1
        }

        if (this.toolContainer.body.firstChild && this.Panel.dataset.activeTab === 'machineManager') {
            for (let i = 0; i < 9; i++) {
                const width = Math.round((panelWidth - Math.round((panelWidth) * 0.7) - 10) / 3);
                for (let i = 0; i < 9; i++) {
                    this.toolContainer.body.elements[i].style.width = `${width}px`;
                }
            }
        }

        if (this.singleLineDebugCanvas) {
            resizeSLDComponents(panelWidth);
        }

        if (this.contourEditMainWindow && this.contourEditMainWindow.canvas) {
            resizeContourEditCanvas();
        }

        if (this.machineData.panelWidth && this.machineData.panelWidth === panelWidth) {
            this.savePanelWidth.classList.remove('icon-unverified')
            this.savePanelWidth.classList.add('icon-verified')
        } else {
            this.savePanelWidth.classList.remove('icon-verified')
            this.savePanelWidth.classList.add('icon-unverified')
        }
    }

    //comment / uncomment lines
    comment() {
        const Editor = atom.workspace.getActiveTextEditor();
        const range = Editor.getSelectedBufferRange();
        let select = 0;
        if (range.start.row == range.end.row) {
            select = 1;
        }
        if (range.end.column > 0) {
            select = 1
        }

        let commentOnFirstRow = 0;
        let ident = 1;
        if (Editor.lineTextForBufferRow(range.start.row).trim()[0] == ';') {
            commentOnFirstRow = 1;
        }
        if (commentOnFirstRow == 1) {
            for (let i = range.start.row; i < range.end.row + select; i++) {
                let commentOnRow = 0;
                if (Editor.lineTextForBufferRow(i).trim()[0] == ';') {
                    commentOnRow = 1;
                }
                if (commentOnRow != commentOnFirstRow) {
                    ident = 0;
                    break;
                }
            }
        }
        if (commentOnFirstRow == 1 && ident == 1) {
            for (let i = range.start.row; i < range.end.row + select; i++) {
                Editor.setCursorBufferPosition([i, Editor.lineTextForBufferRow(range.start.row).indexOf(';')]);
                Editor.delete();
            }
        } else {
            for (let i = range.start.row; i < range.end.row + select; i++) {
                Editor.setCursorBufferPosition([i, Editor.lineTextForBufferRow(range.start.row).indexOf(';')]);
                Editor.insertText(';');
            }
        }
        Editor.setSelectedScreenRange(range);
    }

    redraw() {
        atom.workspace.panelContainers.right.panels.forEach(function (panel) {
            if (panel.item.className == 'sinumerikPanel') {
                if (panel.visible) {
                    const timerDiv = panel.item.querySelector('#machiningTime')
                    if (timerDiv && !View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) {
                        timerDiv.value = '--:--:--'
                        panel.item.querySelector('#rapidTimeDiv').textContent = ''
                    }
                    if (!View.sinumerikView.parseData || View.sinumerikView.Panel.dataset.activeTab !== 'singleLine') {
                        sinumerik.sinumerikView.eventRouter.route('{"emitter": "singleLine", "event": "singleLineDebugButtonClick"}');
                    } else {
                        sinumerik.sinumerikView.eventRouter.route('{"emitter": "singleLine", "event": "drawChanges"}');
                    }
                }
            }
        });
    }

    contourEditTab() {
        atom.workspace.panelContainers.right.panels.forEach(panel => {
            if (panel.item.className == 'sinumerikPanel') {
                if (panel.visible) {
                    sinumerik.sinumerikView.eventRouter.route('{"emitter": "contourEdit", "event": "contourEditButtonClick"}');
                }
            }
        })
    }

    getSnip() {
        getSnippets()
    }

    async createBoundingContour(hit) {
        const editor = atom.workspace.getActiveTextEditor()
        if (!editor) {
            atom.notifications.addWarning('No active editor.')
            return
        }
        const callerFile = editor.getPath()
        if (!callerFile) {
            atom.notifications.addWarning('Active editor has no file path.')
            return
        }
        if (View.sinumerikView.parseData?.filename !== callerFile) {
            atom.notifications.addWarning(
                'Bounding contour can only be created from the active main program.'
            )
            return
        }

        // Validate the subroutine has a bounding-contour block before we
        // trigger an expensive reparse.
        let subLines
        try {
            subLines = await readProgramLines(hit.sub.path)
        } catch (err) {
            atom.notifications.addError(`Failed to read ${hit.sub.path}: ${err.message}`)
            return
        }
        if (!extractBoundingContourBlock(subLines)) {
            atom.notifications.addWarning(
                `No ;BOUNDING_CONTOUR_BEGIN/END block in ${hit.sub.name}.`
            )
            return
        }

        if (_isInsideLoop(editor.getText().split('\n'), hit.row)) {
            atom.notifications.addWarning(
                `Call at row ${hit.row + 1} is inside a loop — bounding contour not supported.`
            )
            return
        }

        View.sinumerikView.boundingContourRequest = {
            callerProgName: callerFile,
            callerFile,
            callRow:        hit.row,
            subName:        hit.sub.name,
            visited:        0,
            snapshot:       null,
            error:          null,
            captureNext:    false,
        }

        try {
            await drawChanges(1)
        } catch (err) {
            atom.notifications.addError(`Parse failed: ${err.message}`)
            View.sinumerikView.boundingContourRequest = null
            return
        }

        const req = View.sinumerikView.boundingContourRequest
        if (!req) return
        if (req.error) {
            atom.notifications.addWarning(req.error)
            View.sinumerikView.boundingContourRequest = null
            return
        }
        if (!req.snapshot) {
            atom.notifications.addWarning(
                `Call at row ${hit.row + 1} was not reached during parse (skipped by control flow?).`
            )
            View.sinumerikView.boundingContourRequest = null
            return
        }

        let bucket
        try {
            bucket = await runBoundingContourParse(req)
        } catch (err) {
            atom.notifications.addError(`Bounding mini-parse failed: ${err.message}`)
            View.sinumerikView.boundingContourRequest = null
            return
        }
        const reqError = View.sinumerikView.boundingContourRequest?.error || req.error
        View.sinumerikView.boundingContourRequest = null

        if (reqError) {
            atom.notifications.addWarning(reqError)
            return
        }
        if (!bucket) {
            atom.notifications.addWarning(`Failed to generate bounding contour for ${hit.sub.name}.`)
            return
        }

        try {
            await updateContourEditData()
        } catch (err) {
            console.warn('Bounding contour: updateContourEditData failed', err)
        }

        atom.notifications.addSuccess(
            `Bounding contour for ${hit.sub.name} (row ${hit.row + 1}) generated.`
        )
    }

    // Returns an object that can be retrieved when package is activated
    serialize() {
    }

    // Tear down any state and detach
    destroy() {
        this.Panel.remove();
    }

    getElement() {
        return this.Panel;
    }

    suggestUnpinIfUnrelated(editor) {
        const pinned = this.sldPinnedFile
        if (!pinned) return

        const newPath = editor.getPath?.()
        if (!newPath || newPath === pinned) return

        const calledSubs = View.sinumerikView.parseData?.calledSubroutines
        const isSubroutine = calledSubs?.has(newPath)
        if (isSubroutine) return

        const pinnedName = path.basename(pinned)
        const newName    = path.basename(newPath)

        const notification = atom.notifications.addInfo(
            `SLD pinned to ${pinnedName}`,
            {
                description: `"${newName}" is not a subroutine of the pinned file. Unpin to follow this file?`,
                dismissable: true,
                buttons: [
                    {
                        text: 'Unpin',
                        onDidClick: () => {
                            this.toggleSldPin()
                            notification.dismiss()
                        }
                    },
                    {
                        text: 'Keep pin',
                        onDidClick: () => notification.dismiss()
                    }
                ]
            }
        )
    }

    toggleSldPin() {
        const Editor = atom.workspace.getActiveTextEditor()
        if (!Editor) return

        if (this.sldPinnedFile) {
            // Unpin — clear pin first, then fire changeEditor so SLD
            // immediately switches to the currently active editor.
            this.sldPinnedFile = null
            if (this.sldPinButton) {
                this.sldPinButton.classList.remove('sinumerikSLDPinActive')
                this.sldPinButton.title = 'Pin current file to SLD'
                this.sldPinButton.innerText = ''
            }
            if (this.activeTab === 'singleLine') {
                this.eventRouter.route('{"emitter": "singleLine", "event": "changeEditor"}')
            }
        } else {
            // Pin current file
            const filename = Editor.getPath()
            if (!filename?.toUpperCase().match(/MPF|SPF/)) return
            this.sldPinnedFile = filename
            if (this.sldPinButton) {
                this.sldPinButton.classList.add('sinumerikSLDPinActive')
                const base = filename.slice(filename.lastIndexOf('/') + 1)
                this.sldPinButton.title = `Pinned: ${base} — click to unpin`
                this.sldPinButton.innerText = base
            }
        }
    }
}

let lastMouseCoord

const handleMove = (e) => {
    const increment = lastMouseCoord - e.clientX
    if (Math.abs(increment) < 5) return
    if (!View.sinumerikView.resizePanel(increment)) {
        lastMouseCoord = e.clientX;
    }
}

const handleMouseDown = (e) => {
    lastMouseCoord = e.clientX;
    document.addEventListener('mouseup', handleMouseUp)
    document.addEventListener('mousemove', handleMove)
}

const handleMouseUp = () => {
    document.removeEventListener('mouseup', handleMouseUp)
    document.removeEventListener('mousemove', handleMove)

    if (View.sinumerikView.singleLineDebugCanvas) {
        drawChanges(1)
    }
}
