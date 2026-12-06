'use babel';

import View from "./sinumerik";
import {normalizeFileName, buildAnimationPieces, traceFrameTarget, stickyMsgAt, wheelIsMouse,
    extractFlaggedShape} from "./utils";
import {changeActiveTab} from "./changeTabs";
import {generateComment, loadDataFromComment, refreshDataFromComment, declaredFields} from "./inner-comment";
import {blankMode, normalizeIpsReference, ipsIsTransformed,
    describeIpsTransform, ipsUnitMult, pieceSignature} from "./ipsReference";
import {drawChanges, progParser, isReparsing, parseBlocked} from "./interpretator";
import msg_div, {sticky_msg, sticky_hold, msgPauseHeld, clear_msgs} from "./msg_div";
import {confirmDialog} from "./dialog/confirm";
import {alertDialog} from "./dialog/alert";
import {select2DView, select3DView, draw3DScene} from "./3d_view/view.js";
import {init2DRenderer, draw2D, draw2DUpTo, destroy2DRenderer, resize2DRenderer, is2DRendererActive, getWebGLWrapper} from "./sld_view/renderer2d.js";
import {advanceMaterialTrace, resetMaterialTrace, describeMaterialTrace, materialTraceState, materialTraceOwed, setPartialFrame} from "./materialTraceRun";
import {createIpsButton, noteSlowDebugFinished, choosePieceDialog} from "./inProcessStock";
import {programNamesFor, ipsResolvedFor, onIpsComputeChange, ipsComputing} from "./ipsResolve";
import {attachNameSuggest} from "./nameSuggest";
import {updateSldStatusLine} from "./sldStatusLine";
import {watchSldHighlightEdits} from "./sldHighlightTrace";
import {createTimeDiv, setSlowDebugTimeActive, updateSlowDebugTime} from "./time";
import {create_element} from "./createElement";
import {progressBar} from "./progressBar";
import {registerToolListButton} from "./tools";
import {openSldDock, closeSldDock, sldDockReady, updateSldDockPanel} from "./sldDockPanel";

const CANVAS_RANGE_MIN = 0.05;
const CANVAS_RANGE_MAX = 20000;

// Slow-debug animation speed, picked by scrolling the button. Seven positions
// spaced by a constant RATIO (100^(1/6) ≈ 2.15) rather than a constant
// difference: at the fast end a fixed step of, say, 5× is the difference
// between imperceptible and imperceptible, while a fixed ratio keeps every two
// neighbouring positions as far apart as the first two. The middle position is
// 10×, which is what the five-item select this replaced opened on, and the ends
// cover the old 1×…20× range with room past it.
const SLOW_DEBUG_SPEEDS = [1, 2.154, 4.642, 10, 21.544, 46.416, 100];
const SLOW_DEBUG_DEFAULT_LEVEL = 3;

// Wheel events it takes to move one position, per kind of device. A mouse
// detent is one deliberate act and answers at once; a trackpad reports a stream
// of events for one swipe of a finger, and at one position per event the whole
// range went by in a flick.
const SLOW_DEBUG_WHEEL_NOTCHES = {mouse: 1, trackpad: 7};

// The factor a per-element timeout is scaled by — the reciprocal of the speed.
// Read fresh for every element the animation draws, so a scroll mid-run takes
// effect on the next one.
function slowDebugSpeedMult() {
    const level = View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.speedLevel
    return 1 / SLOW_DEBUG_SPEEDS[level ?? SLOW_DEBUG_DEFAULT_LEVEL]
}

// Held by the play/pause button. The three animation loops idle on it rather
// than cancelling their timer: a cancelled loop can only be resumed by
// re-entering changeCanvas(), and that would mean a hold the renderer forgets.
// Canvas 2D pan/zoom calls changeCanvas() on every mousemove tick, so a hold
// kept outside the loop would be dropped by a pan — here the restarted loop
// reads the flag and goes back to idling at the same element.
let _slowDebugPaused = false
const SLOW_DEBUG_HOLD_POLL = 100

// The one place the hold is written, so the button can never show the opposite
// of what the loops are doing. The button may not exist yet: the progress bar is
// built before it, and _cancelSlowDebugRun can fire from a subscription.
function _showSlowSpinner(show) {
    const spinner = View.sinumerikView.singleLineDebugSlowSpinner
    if (spinner) spinner.style.display = show ? 'block' : 'none'
}

// The same indicator over the middle of the canvas, for the wait nobody asked
// for: a program that borrows the previous one's leftover stock has that stock
// computed before it is drawn, which is a parse and a trace run of another file.
// Until it finishes the canvas holds the last whole picture, and nothing on
// screen said why it was not moving.
//
// `display`, not a class, so the fade-in delay restarts with every show — work
// that finishes inside the delay is never announced. The element may not exist
// yet: the subscription below is made at module load, and the panel is built
// later.
function _showIpsSpinner(show) {
    const spinner = View.sinumerikView.singleLineDebugIpsSpinner
    if (spinner) spinner.style.display = show ? 'block' : 'none'
}

// Registered once, at module load, the way the Tool list openers subscribe to
// the busy mark: nothing else then has to know when a resolve begins.
onIpsComputeChange(_showIpsSpinner)

export function setSlowDebugHold(paused) {
    _setSlowDebugPaused(paused)
}

function _setSlowDebugPaused(paused) {
    _slowDebugPaused = paused
    const button = View.sinumerikView.singleLineDebugPlayButton
    if (!button) return
    button.className = `sinumerikButton sinumerikSLDPlayButton icon-playback-${paused ? 'play' : 'pause'}`
    button.title = paused ? 'Resume' : 'Hold'
}


//Global timer
let ctx_timeout;
let _animDisposables = null
let _slowDebugEditor = null
let _slowDebugEditSubscription = null
let _slowDebugWorkspaceSubscription = null
let _decorationDisposables = null
let _skipSldScroll = false
//Массив для элементов заготовки
let blank = []
let contour = []

function _startAnimSubscriptions() {
    _stopAnimSubscriptions()
    // Slow debug already watches its source for as long as the mode is on.
    // A pause-only run needs the same cancellation while it animates.
    if (View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) return
    // The file being drawn, which is the pinned one when there is a pin — not
    // whatever is in front. A run belongs to the program it is a run of.
    const sourceEditor = _getSldEditor()
    if (!sourceEditor) return
    _animDisposables = [
        sourceEditor.onDidChange(() => _cancelSlowDebugRun()),
        atom.workspace.onDidChangeActiveTextEditor(() => {
            if (_sldFileChanged()) _cancelSlowDebugRun()
        })
    ]
}

function _watchSlowDebugEdits(editor) {
    if (editor === _slowDebugEditor) return
    _slowDebugEditSubscription?.dispose()
    _slowDebugEditor = editor
    _slowDebugEditSubscription = editor?.onDidChange(() => _cancelSlowDebugRun()) ?? null
}

// Has the file the panel draws just become a different one?
//
// Asked instead of "did the active editor change", so that a pin — whose whole
// purpose is to keep the panel on one program while the user reads another —
// does not end the run of the file it is pinned to. Called before
// `checkChanges`, while `singleLineDebugData.filename` still names the file on
// screen; `generateSLDData` moves it to the new one.
function _sldFileChanged() {
    const shown = View.sinumerikView.singleLineDebugData?.filename
    if (!shown) return false

    const now = _getSldEditor()?.getPath()
    // Nothing that is an editor is in front any more — the settings view, a
    // preview, an image. Without a pin the user has left the program, which is
    // what this used to answer unconditionally and must keep answering. With a
    // pin it means the pinned file is not open; closing it is somebody else's
    // business (`suggestUnpinIfUnrelated`), not a reason to end its run.
    if (!now) return !View.sinumerikView.sldPinnedFile

    return now !== shown
}

// An edit, or a switch to another file, ends the run AND turns the button off.
// Ending it alone was not enough: the re-parse that follows an edit starts a
// second slow run over a program the user has already moved on from, and on a
// file switch that run is of the file just left. The flag is set directly
// rather than through the click handler, because that handler undoes what
// `finishSlowDebugAnimation` has just put in place — the decoration on the last
// element and the element count that keeps the whole trajectory drawn. Only its
// one visible side effect, the progress bar, is repeated here.
function _cancelSlowDebugRun() {
    finishSlowDebugAnimation()

    const infoDiv = View.sinumerikView.singleLineDebugInfoDiv
    if (!infoDiv?.slowDebugCheck?.checked) return

    infoDiv.slowDebugCheck.checked = false
    _setSlowDebugPaused(false)
    const progressBar = View.sinumerikView.singleLineDebugFootProgressBar
    if (progressBar) progressBar.style.display = 'none'
}

function _stopAnimSubscriptions() {
    _animDisposables?.forEach(d => d.dispose())
    _animDisposables = null
}

function _stopDecorationCursorWatch() {
    _decorationDisposables?.forEach(d => d.dispose())
    _decorationDisposables = null
}

// A slow-debug run has reached its end, however it got there. One place, so
// that anything which wants to know — the decoration watch, the in-process
// stock — does not have to be added to each of the four loops that can finish.
// `reachedEnd` separates a run that played out from one that was cut short.
// Everything here happens either way; only the in-process stock does not.
function _slowDebugFinished(reachedEnd) {
    // A hold does not outlive the run it was put on: left set, it would make the
    // next run start standing still, with the button offering to resume
    // something that had never begun.
    _setSlowDebugPaused(false)
    // The hanging message lives as long as the run does. A rewind brings it
    // back, since it is read from the position.
    clear_msgs()
    _noteStickyMsgCleared()
    _startDecorationCursorWatch()

    // The stock is taken for free only from a run that actually ended on the
    // last block. A run cut short by an edit ends on the last block too — the
    // rest is drawn at once and the trace catches up — but the user went to the
    // editor to edit, and the wait for a stock they did not ask for lands
    // between the keystroke and the picture. The press of the IPS button is
    // still there for them.
    if (reachedEnd) noteSlowDebugFinished()
}

function _startDecorationCursorWatch() {
    _stopDecorationCursorWatch()
    const editors = [_sldMainDecoration?.editor, _sldSubDecoration?.editor].filter(Boolean)
    if (!editors.length) return
    _decorationDisposables = editors.map(editor =>
        editor.onDidChangeCursorPosition(() => _destroySldDecorations())
    )
}

export function finishSlowDebugAnimation() {
    const infoDiv = View.sinumerikView.singleLineDebugInfoDiv
    const slowOrPause = infoDiv?.slowDebugCheck?.checked || infoDiv?.pauseCheck?.level > 0
    if (!slowOrPause) return
    const elements = View.sinumerikView.parseData?.elements
    if (!elements?.length) return
    const drawn = View.sinumerikView.parseData.drawnElementsNums ?? 0
    if (drawn >= elements.length) return

    clearTimeout(ctx_timeout)
    _stopAnimSubscriptions()
    View.sinumerikView.parseData.drawnElementsNums = elements.length

    _skipSldScroll = true
    changeCanvas()
    _skipSldScroll = false

    // Set decoration on the last element without scrolling, then watch for
    // cursor movement so the highlight clears when the user starts editing.
    const lastEl = elements[elements.length - 1]
    _sldScrollToElement(lastEl, false)
    _slowDebugFinished(false)
}

//TODO помимо изменения имени файла. проверять еще и путь

export async function singleLineDebug(event) {
//    console.log('SLD ' + event);

    if (event === 'singleLineDebugButtonClick') {
        changeActiveTab('singleLine');
        View.sinumerikView.contourEditButton.className = 'sinumerikPanelHeadButton';
        View.sinumerikView.singleLineDebugButton.className = 'sinumerikPanelHeadButtonSelect';
        View.sinumerikView.machineManagerButton.className = 'sinumerikPanelHeadButton';
        if (!View.sinumerikView.singleLineDebugCanvas) {
            generateSLDComponents();
        }
    }
    if (event === 'changeEditor') {
        // Finish the old program before checkChanges parses the new one.
        // This also handles unpinning without a change of active editor.
        if (_sldFileChanged()) _cancelSlowDebugRun();
        else if (View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) {
            _watchSlowDebugEdits(_getSldEditor() ?? null);
        }
        await checkChanges(event);
    }

    if (event === 'drawChanges') {
        // A redraw is the moment to re-read the auto-comment: the machine may
        // have been edited there by hand, and until the view is told, the
        // simulation keeps running on the one it was opened with.
        if (!await syncMachineFromComment()) drawChanges(1);
    }

    if (View.sinumerikView.singleLineDebugData &&
        event === 'singleLineDebugButtonClick') {
        await checkChanges(event);
    }

    if (event === 'scaleMinusButtonClick' ||
        event === 'scalePlusButtonClick' ||
        event === 'resetPosition' ||
        event.match('move.*ButtonClick')) {
        canvasRange(event);
    }

    if (event.match(/[XYZ]+PlaneButtonClick/)) {
        await changePlane(event);
    }

    if (event === 'stringParseDetailsButtonClick') {
        const was3D    = View.sinumerikView.singleLineDebugViewDiv.plane2D3D.innerText === '2D';
        const wasWebGL = View.sinumerikView.singleLineDebugData.useWebGL;
        if (was3D) select2DView();
        const mainWindow = View.sinumerikView.singleLineDebugMainWindow;
        if (wasWebGL) {
            // WebGL wrapper is managed by renderer2d — destroy removes it from DOM.
            destroy2DRenderer();
        } else {
            mainWindow.removeChild(View.sinumerikView.singleLineDebugCanvas);
        }
        mainWindow.appendChild(View.sinumerikView.singleLineDebugStringParseDetailsDiv);
        View.sinumerikView.singleLineDebugParseStringDiv.removeChild(View.sinumerikView.singleLineDebugParseStringButton);
        View.sinumerikView.singleLineDebugParseStringDiv.appendChild(View.sinumerikView.closeDetailsButton);
        View.sinumerikView.closeDetailsButton.dataset.returnTo3d  = was3D    ? '1' : '';
        View.sinumerikView.closeDetailsButton.dataset.returnToWebGL = wasWebGL ? '1' : '';
    }
    if (event === 'stringParseDetailsCloseButtonClick') {
        const mainWindow  = View.sinumerikView.singleLineDebugMainWindow;
        const returnWebGL = View.sinumerikView.closeDetailsButton.dataset.returnToWebGL === '1';
        mainWindow.removeChild(View.sinumerikView.singleLineDebugStringParseDetailsDiv);
        if (returnWebGL) {
            // Re-initialise WebGL renderer into the same container and redraw.
            init2DRenderer(mainWindow);
            draw2D();
        } else {
            mainWindow.appendChild(View.sinumerikView.singleLineDebugCanvas);
        }
        View.sinumerikView.singleLineDebugParseStringDiv.appendChild(View.sinumerikView.singleLineDebugParseStringButton);
        View.sinumerikView.singleLineDebugParseStringDiv.removeChild(View.sinumerikView.closeDetailsButton);
        if (View.sinumerikView.closeDetailsButton.dataset.returnTo3d) {
            select3DView();
        }
    }

    if (event === 'changeCanvasPrimitives') {
        changeCanvas();
        if (View.sinumerikView.singleLineDebugViewDiv.plane2D3D.innerText === '2D') {
            const slowDebug  = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked
            const pauseLevel = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level
            if (slowDebug || pauseLevel > 0) {
                _3DSlowDebug()
            } else {
                select3DView()
            }
        }
    }

}

function _getSldEditor() {
    const pinned = View.sinumerikView.sldPinnedFile
    if (pinned) return atom.workspace.getTextEditors().find(e => e.getPath() === pinned)
    return atom.workspace.getActiveTextEditor()
}

// Re-read the auto-comment of the file being drawn and, if its machine moved,
// put the view on the new one.
//
// `generateSLDData` is what copies `programmData[...].machine` into
// `singleLineDebugData.machine`, which is where the drawing reads it: the
// plane and the diameter mode a parse starts from (`coordinates.js::
// clearAxesPos`), the orientation of the axes, the carriage. Without this the
// comment and the picture disagreed until Pulsar was restarted, since that is
// the only thing that empties `programmData`.
//
// Returns whether it re-parsed on its own, so the caller does not parse twice:
// a change between a lathe and a mill changes the view plane too, and
// `changePlane` goes through `progParser`.
async function syncMachineFromComment() {
    const Editor = _getSldEditor();
    if (!Editor) return false;
    const filename = Editor.getPath();
    if (!filename || !filename.split('.').pop().toUpperCase().match(/MPF|SPF/)) return false;

    // What the re-read itself moved, rather than what the view currently shows:
    // a program whose comment names no machine is drawn with the default one,
    // and comparing against the view would then find a difference on every
    // redraw — and `generateSLDData` resets the zoom.
    const machineOf = () => JSON.stringify(View.sinumerikView.programmData?.[filename]?.machine ?? null);
    const before = machineOf();
    refreshDataFromComment(Editor);
    // Compared whole rather than by name: a subType or a carriage changed on a
    // machine of the same name turns the picture round, and the material trace
    // with it.
    if (machineOf() === before) return false;

    generateSLDData();
    axesByPlane();

    const plane = View.sinumerikView.singleLineDebugData.machine?.machineType === 'Lathe' ? 'XZ' : 'XY';
    if (View.sinumerikView.singleLineDebugData.plane !== plane) {
        // Re-parses on its own (`progParser`) and re-ranges the canvas.
        await changePlane(`${plane}PlaneButtonClick`);
        return true;
    }
    return false;
}

async function checkChanges(event) {

    const Editor = _getSldEditor();
    if (!Editor) return;
    const filename = Editor.getPath();

    if (!View.sinumerikView.singleLineDebugData ||
        View.sinumerikView.singleLineDebugData.filename != filename ||
        !View.sinumerikView.singleLineDebugData.filename) {

        if (View.sinumerikView.singleLineDebugThree) select2DView()
        generateSLDData();
        event = '';
    }

    if (filename.split('_')[filename.split('_').length - 1].match(/MPF|SPF/) &&
        (event == 'changeEditor' ||
            event == 'singleLineDebugButtonClick')) {
        // The text first: coming back to a file whose comment was edited in the
        // meantime must show the machine it now declares.
        refreshDataFromComment(Editor);
        // Compared whole, not by name: a machine of the same name whose subType
        // or carriage changed turns the picture round.
        if (!View.sinumerikView.programmData[filename].machine ||
            !View.sinumerikView.singleLineDebugData.machine ||
            JSON.stringify(View.sinumerikView.programmData[filename].machine) !==
            JSON.stringify(View.sinumerikView.singleLineDebugData.machine)) {

            generateSLDData();

        }
    }

    if (View.sinumerikView.singleLineDebugErrorDiv.textContent == '') {
        if (View.sinumerikView.singleLineDebugData.machine.machineType == 'Lathe') {
            await changePlane('XZPlaneButtonClick');
        } else {
            await changePlane('XYPlaneButtonClick');
        }
    }
}

function generateSLDData() {
    const Editor = _getSldEditor();
    if (!Editor) return;
    const filename = Editor.getPath();
    View.sinumerikView.singleLineDebugData.machine = {};

    View.sinumerikView.singleLineDebugInfoDiv.machineNameDiv.innerText = 'Machine: ';

    if (JSON.stringify(View.sinumerikView.singleLineDebugData) < 3) {
        loadDataFromComment();
    }
    //Reset canvas Range;
    View.sinumerikView.singleLineDebugData.canvasRange = {};

    if (!Editor.getTitle().split('.').pop().toUpperCase().match(/MPF|SPF/)) {
        errorDiv('File extension must be MPF or SPF');
        return;
    }

    if (View.sinumerikView.programmData && View.sinumerikView.programmData[filename]) {
        //Заготовка / IPS
        // What the file declares, asked of the file: a name shown as the
        // field's value is a name the user would then save, so an undeclared
        // default must stay a placeholder.
        const declared = declaredFields(Editor.getText())
        const ipsRef = normalizeIpsReference(View.sinumerikView.programmData[filename].ips)
        if (ipsRef) {
            View.sinumerikView.singleLineDebugBlankDiv.input.value = ipsRef.name
        } else if (declared.has('blank') && View.sinumerikView.programmData[filename].blank) {
            View.sinumerikView.singleLineDebugBlankDiv.input.value = View.sinumerikView.programmData[filename].blank.name
        } else {
            // Undeclared: the default is shown as a placeholder instead. As the
            // field's value it would be a name the user never chose and would
            // then save with the check button.
            View.sinumerikView.singleLineDebugBlankDiv.input.value = ''
        }
        updateBlankModeUi()
        //Контур
        if (declared.has('contour') && View.sinumerikView.programmData[filename].contour) {
            View.sinumerikView.singleLineDebugContourDiv.input.value = View.sinumerikView.programmData[filename].contour.name
        } else {
            View.sinumerikView.singleLineDebugContourDiv.input.value = ''
        }

        if (View.sinumerikView.programmData[filename].machine) {
            View.sinumerikView.singleLineDebugData.machine = JSON.parse(JSON.stringify(View.sinumerikView.programmData[filename].machine));
        } else {
            const machinesArr = Object.keys(View.sinumerikView.machineData.machines)
            if (machinesArr.length && View.sinumerikView.machineData.defaultMachine &&
                View.sinumerikView.machineData.machines[View.sinumerikView.machineData.defaultMachine] !== undefined) {
                console.log(View.sinumerikView.machineData.defaultMachine)
                View.sinumerikView.programmData[filename].machine = View.sinumerikView.machineData.machines[View.sinumerikView.machineData.defaultMachine]
                View.sinumerikView.singleLineDebugData.machine = JSON.parse(JSON.stringify(View.sinumerikView.programmData[filename].machine));
            } else {
                alertDialog("Please, select machine for this file or default machine")
            }
        }

    } else {
        console.log('filename: ' + filename);
        errorDiv('There are not active machine');
        return;
    }

    if (View.sinumerikView.singleLineDebugActivateMachineDiv && View.sinumerikView.singleLineDebugActivateMachineDiv.parentElement) {
        View.sinumerikView.singleLineDebugFootContainer.removeChild(View.sinumerikView.singleLineDebugActivateMachineDiv);
    }
    View.sinumerikView.singleLineDebugData.filename = filename;

    errorDiv('');

    View.sinumerikView.singleLineDebugInfoDiv.machineNameDiv.innerText = 'Machine: ' + View.sinumerikView.singleLineDebugData.machine.machineName;
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggle.value = View.sinumerikView.singleLineDebugData.machine.units === 'inch' ? 'inch' : 'metric';
}

function errorDiv(text) {
    let sinumerikEventHandler = View.sinumerikView.eventRouter.route.bind(this);

    if (!View.sinumerikView.singleLineDebugErrorDiv) {
        View.sinumerikView.singleLineDebugErrorDiv = document.createElement('div');
        View.sinumerikView.singleLineDebugErrorDiv.className = 'sinumerikDiv sinumerikSLDErrorDiv';
    }
    if (text === '') {
        View.sinumerikView.singleLineDebugErrorDiv.innerText = text;
        if (View.sinumerikView.singleLineDebugErrorDiv.parentElement) {
            View.sinumerikView.singleLineControlsFootContainer.removeChild(View.sinumerikView.singleLineDebugErrorDiv);
        }
        View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugLeftFootDiv);
        View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugMiddleFootDiv);
        View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugRightFootDiv);
        View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugRightFootDiv2);
    } else {
        View.sinumerikView.singleLineDebugErrorDiv.innerText = text;
        if (text === 'There are not active machine') {
            View.sinumerikView.singleLineDebugErrorDiv.innerText = 'There are not active machine for this file. Please select and activate it in Machine Manager';
            const Editor = atom.workspace.getActiveTextEditor();
            const filename = Editor.getTitle();
            if (View.sinumerikView.main.offsetHeight) {
                if (confirmDialog(`There are not active machine for this file(${filename}). Woud you like to select it in Machine manager?`)) {
                    sinumerikEventHandler('{"emitter": "machineManager", "event": "machineManagerButtonClick"}');
                }
            }
        }
        View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugErrorDiv);

        if (View.sinumerikView.singleLineDebugLeftFootDiv.parentElement) {
            View.sinumerikView.singleLineDebugControlsContainer.removeChild(View.sinumerikView.singleLineDebugLeftFootDiv);
            View.sinumerikView.singleLineDebugControlsContainer.removeChild(View.sinumerikView.singleLineDebugMiddleFootDiv);
            View.sinumerikView.singleLineDebugControlsContainer.removeChild(View.sinumerikView.singleLineDebugRightFootDiv);
            View.sinumerikView.singleLineDebugControlsContainer.removeChild(View.sinumerikView.singleLineDebugRightFootDiv2);
        }
    }
}

async function changePlane(event) {
    View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton.className = 'sinumerikButton';
    View.sinumerikView.singleLineDebugViewDiv.XZPlaneButton.className = 'sinumerikButton';
    View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton.className = 'sinumerikButton';

    View.sinumerikView.singleLineDebugViewDiv[event.split('Click')[0]].className = 'sinumerikButtonSelected';
    View.sinumerikView.singleLineDebugData.CanvasAxes = {};

    if (event.match(/[XYZ]+PlaneButtonClick/)) {
        View.sinumerikView.singleLineDebugData.plane = event.substring(0, 2);
    }

    // if (progParser() !== 'machine not founded') {
    //TODO очищать канвас и блокировать на нем какие-либо события
    await progParser()
    axesByPlane();
    canvasRange();
    // }
}

function generateSLDComponents() {
    let sinumerikEventHandler = View.sinumerikView.eventRouter.route.bind(this);

    View.sinumerikView.singleLineDebugCanvas = document.createElement('canvas');
    View.sinumerikView.singleLineDebugCanvas.className = 'sinumerikCanvas';
    View.sinumerikView.singleLineDebugCanvas.tabIndex = 1;
    View.sinumerikView.singleLineDebugCanvas.title = 'Click on graphic field to activate keyboard events';
    View.sinumerikView.singleLineDebugCanvas.action = null
    View.sinumerikView.singleLineDebugCanvas.addEventListener('keydown', function (event) {
        if (View.sinumerikView.singleLineDebugMiddleFootDiv.parentElement) {

            if (event.code === 'Equal') {
                sinumerikEventHandler('{"emitter": "singleLine", "event": "scalePlusButtonClick"}');
            }
            if (event.code === 'Minus') {
                sinumerikEventHandler('{"emitter": "singleLine", "event": "scaleMinusButtonClick"}');
            }

            if (event.key === 'ArrowUp') {
                sinumerikEventHandler('{"emitter": "singleLine", "event": "moveUpButtonClick"}');
            }
            if (event.key === 'ArrowDown') {
                sinumerikEventHandler('{"emitter": "singleLine", "event": "moveDownButtonClick"}');
            }
            if (event.key === 'ArrowLeft') {
                sinumerikEventHandler('{"emitter": "singleLine", "event": "moveLeftButtonClick"}');
            }
            if (event.key === 'ArrowRight') {
                sinumerikEventHandler('{"emitter": "singleLine", "event": "moveRightButtonClick"}');
            }
        }
    });

    View.sinumerikView.singleLineDebugCanvas.addEventListener('wheel', event => {
        if (View.sinumerikView.singleLineDebugData.canvasWheelTimestamp > Date.now() - 20) return
        View.sinumerikView.singleLineDebugData.canvasWheelTimestamp = Date.now()
        const canvas = View.sinumerikView.singleLineDebugCanvas
        let delta = event.deltaY
        const centerPoint = View.sinumerikView.singleLineDebugData.canvasCentrPoint
        if (!centerPoint) return

        const oldScale = canvas.width / View.sinumerikView.singleLineDebugData.canvasRange

        const newRange = View.sinumerikView.singleLineDebugData.canvasRange + Math.abs(delta) / delta * Number((View.sinumerikView.singleLineDebugData.canvasRange / 20).toPrecision(1))
        if (newRange !== newRange || newRange < CANVAS_RANGE_MIN || newRange > CANVAS_RANGE_MAX) return;

        View.sinumerikView.singleLineDebugData.canvasRange = newRange

        const eventPoint = [
            centerPoint[0] - (canvas.offsetWidth / 2 - event.offsetX) / oldScale,
            centerPoint[1] - (canvas.offsetHeight / 2 - event.offsetY) / oldScale
        ]

        const scale = canvas.width / View.sinumerikView.singleLineDebugData.canvasRange
        centerPoint[0] -= (eventPoint[0] - centerPoint[0]) * ((oldScale - scale) / scale)
        centerPoint[1] -= (eventPoint[1] - centerPoint[1]) * ((oldScale - scale) / scale)

        transformByRange()
        changeCanvas()
    })

    View.sinumerikView.singleLineDebugCanvas.addEventListener('mousedown', (event) => {
        View.sinumerikView.singleLineDebugCanvas.style.cursor = 'grabbing'
        View.sinumerikView.singleLineDebugData.mouseDownPoint = [event.offsetX, event.offsetY]
        View.sinumerikView.singleLineDebugCanvas.action = 'drag'
        View.sinumerikView.singleLineDebugCanvas.addEventListener('mousemove', moveSLDcanvas)
    })
    document.addEventListener('mouseup', () => {
        View.sinumerikView.singleLineDebugCanvas.action = null
        View.sinumerikView.singleLineDebugCanvas.style.cursor = 'default'
        View.sinumerikView.singleLineDebugCanvas.removeEventListener('mousemove', moveSLDcanvas)
    })

    View.sinumerikView.singleLineDebugMainWindow.appendChild(View.sinumerikView.singleLineDebugCanvas);

    // Over the canvas, and a child of the window rather than of any renderer's
    // element: the three renderers add and remove their own children as they
    // are switched, and this has to outlive all of them. Its initial state is
    // asked for rather than assumed off — the first parse of a session resolves
    // a borrowed blank before the panel is built, so the wait can already be on.
    View.sinumerikView.singleLineDebugIpsSpinner = create_element(
        ['sinumerikSLDIpsSpinner'], View.sinumerikView.singleLineDebugMainWindow)
    View.sinumerikView.singleLineDebugIpsSpinner.style.display = ipsComputing() ? 'block' : 'none'

    View.sinumerikView.singleLineDebugData = {};
    View.sinumerikView.singleLineDebugData.canvasRange = {};
    View.sinumerikView.singleLineDebugData.canvasTransform = {};
    View.sinumerikView.singleLineDebugData.canvasWheelTimestamp = Date.now()

    View.sinumerikView.singleLineDebugData.canvasPositions = []
    View.sinumerikView.singleLineDebugData.progressBarDebug = false
    View.sinumerikView.singleLineDebugData.useWebGL =
        localStorage.getItem('sinumerik-sld-renderer') === 'webgl'

    //Three div's for data, controls & axes canvas;
    View.sinumerikView.singleLineDebugLeftFootDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugLeftFootDiv.className = 'sinumerikDiv sinumerikBorderDiv sinumerikSLDFootDiv';
    View.sinumerikView.singleLineDebugMiddleFootDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugMiddleFootDiv.className = 'sinumerikDiv sinumerikBorderDiv sinumerikSLDFootDiv sinumerikSLDGridControls';
    View.sinumerikView.singleLineDebugRightFootDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugRightFootDiv.className = 'sinumerikDiv sinumerikBorderDiv sinumerikSLDFootDiv';

    View.sinumerikView.singleLineDebugRightFootDiv2 = document.createElement('div');
    View.sinumerikView.singleLineDebugRightFootDiv2.className = 'sinumerikDiv sinumerikBorderDiv sinumerikSLDFootDiv';

    View.sinumerikView.singleLineDebugFootMain = create_element([],View.sinumerikView.singleLineDebugFootContainer)
    View.sinumerikView.singleLineDebugFootProgressBar = progressBar(View.sinumerikView.singleLineDebugFootMain)
    View.sinumerikView.singleLineDebugFootProgressBar.style.display = 'none'

    // Play/pause, to the left of the bar and inside its container, so it is shown
    // and hidden with the bar — which is to say, exactly while slow debug is on.
    View.sinumerikView.singleLineDebugPlayButton = create_element([], null, 'button')
    _setSlowDebugPaused(false)
    View.sinumerikView.singleLineDebugFootProgressBar
        .insertBefore(View.sinumerikView.singleLineDebugPlayButton,
                      View.sinumerikView.singleLineDebugFootProgressBar.firstChild)
    View.sinumerikView.singleLineDebugPlayButton.addEventListener('click', function () {
        const resuming = _slowDebugPaused

        if (resuming) {
            // Scrubbing the bar freezes the loops through progressBarDebug and
            // reports itself as a hold, so this is also the way out of scrub
            // mode — a click elsewhere no longer lifts it, see progressBar.js.
            View.sinumerikView.singleLineDebugData.progressBarDebug = false
            View.sinumerikView.singleLineDebugFootProgressBar
                .querySelector('progress').classList.remove('progressBar_Active')

            // A run already at its end replays from the start, rather than
            // leaving the button with nothing to do.
            const elements = View.sinumerikView.parseData?.elements
            if (elements?.length
                && (View.sinumerikView.parseData.drawnElementsNums ?? 0) >= elements.length) {
                View.sinumerikView.parseData.drawnElementsNums = null
            }
        }

        _setSlowDebugPaused(!resuming)
        if (resuming) changeCanvas()
    })

    View.sinumerikView.singleLineDebugControlsContainer = create_element(['sinumerikSingleLineDebugFoot'],View.sinumerikView.singleLineDebugFootMain)

    View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugLeftFootDiv);
    View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugMiddleFootDiv);
    View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugRightFootDiv);
    View.sinumerikView.singleLineDebugControlsContainer.appendChild(View.sinumerikView.singleLineDebugRightFootDiv2);

    View.sinumerikView.singleLineDebugParseStringDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugParseStringDiv.className = 'sinumerikSLDParseStringDiv';
    View.sinumerikView.singleLineDebugParseStringDiv.stringDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugParseStringDiv.stringDiv.className = 'sinumerikSLDStringDiv';
    View.sinumerikView.singleLineDebugParseStringDiv.appendChild(View.sinumerikView.singleLineDebugParseStringDiv.stringDiv);

    View.sinumerikView.singleLineDebugParseStringTimeDiv = createTimeDiv()
    View.sinumerikView.singleLineDebugParseStringDiv.appendChild(View.sinumerikView.singleLineDebugParseStringTimeDiv)

    View.sinumerikView.singleLineDebugParseStringButton = document.createElement('button');
    View.sinumerikView.singleLineDebugParseStringButton.className = 'sinumerikButton icon-info sinumerikSLDButtonRight';
    View.sinumerikView.singleLineDebugParseStringButton.innerText = 'Details';
    View.sinumerikView.singleLineDebugParseStringButton.addEventListener('click', function () {
        sinumerikEventHandler('{"emitter": "singleLine", "event": "stringParseDetailsButtonClick"}');
    });
    View.sinumerikView.singleLineDebugParseStringDiv.appendChild(View.sinumerikView.singleLineDebugParseStringButton);

    const rendererToggleWrap = document.createElement('div');
    rendererToggleWrap.className = 'sinumerikSLDRendererToggle';
    rendererToggleWrap.title = 'Switch between Canvas 2D and WebGL renderer';

    const canvasOpt = document.createElement('button');
    canvasOpt.className = 'sinumerikSLDRendererOption' +
        (View.sinumerikView.singleLineDebugData.useWebGL ? '' : ' sinumerikSLDRendererOption--active');
    canvasOpt.innerText = 'Canvas';
    canvasOpt.addEventListener('click', () => {
        if (View.sinumerikView.singleLineDebugData.useWebGL) switchRenderer();
    });

    const webglOpt = document.createElement('button');
    webglOpt.className = 'sinumerikSLDRendererOption' +
        (View.sinumerikView.singleLineDebugData.useWebGL ? ' sinumerikSLDRendererOption--active' : '');
    webglOpt.innerText = 'WebGL';
    webglOpt.addEventListener('click', () => {
        if (!View.sinumerikView.singleLineDebugData.useWebGL) switchRenderer();
    });

    rendererToggleWrap.appendChild(canvasOpt);
    rendererToggleWrap.appendChild(webglOpt);
    View.sinumerikView.rendererToggleButton = rendererToggleWrap;
    View.sinumerikView.singleLineDebugParseStringDiv.prepend(rendererToggleWrap);

    View.sinumerikView.closeDetailsButton = document.createElement('button');
    View.sinumerikView.closeDetailsButton.className = 'sinumerikButton icon-x sinumerikSLDButtonRight';
    View.sinumerikView.closeDetailsButton.innerText = 'close Details';
    View.sinumerikView.closeDetailsButton.addEventListener('click', function () {
        sinumerikEventHandler('{"emitter": "singleLine", "event": "stringParseDetailsCloseButtonClick"}');
    });

    View.sinumerikView.singleLineDebugResetCanvasPositionButton = create_element(
        ['sinumerikButton', 'icon-sync'],
        View.sinumerikView.singleLineDebugParseStringDiv,
        'button'
    )
    View.sinumerikView.singleLineDebugResetCanvasPositionButton.title = 'reset viewport position to default'
    View.sinumerikView.singleLineDebugResetCanvasPositionButton.addEventListener('click', () => sinumerikEventHandler('{"emitter": "singleLine", "event": "resetPosition"}'))

    View.sinumerikView.sldPinButton = create_element(
        ['sinumerikButton', 'icon-pin', 'sinumerikSLDPinButton'],
        View.sinumerikView.singleLineDebugParseStringDiv,
        'button'
    )
    View.sinumerikView.sldPinButton.title = 'Pin current file to SLD'
    View.sinumerikView.sldPinButton.addEventListener('click', () => View.sinumerikView.toggleSldPin())

    View.sinumerikView.singleLineDebugControlsContainer.insertBefore(
        View.sinumerikView.singleLineDebugParseStringDiv,
        View.sinumerikView.singleLineDebugControlsContainer.firstChild
    );

    View.sinumerikView.singleLineDebugStringParseDetailsDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugStringParseDetailsDiv.className = 'sinumerikSLDDetailsDiv';

    //region scale buttons
    // View.sinumerikView.singleLineDebugScaleButtonsDiv = document.createElement('div');
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.className = 'sinumerikDiv';
    //
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.plusButton = document.createElement('button');
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.plusButton.className = 'sinumerikButton icon-plus';
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.plusButton.addEventListener('click', function () {
    //     sinumerikEventHandler('{"emitter": "singleLine", "event": "scalePlusButtonClick"}');
    // });
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.appendChild(View.sinumerikView.singleLineDebugScaleButtonsDiv.plusButton);
    //
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.minusButton = document.createElement('button');
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.minusButton.className = 'sinumerikButton icon-dash';
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.minusButton.addEventListener('click', function () {
    //     sinumerikEventHandler('{"emitter": "singleLine", "event": "scaleMinusButtonClick"}');
    // });
    // View.sinumerikView.singleLineDebugScaleButtonsDiv.appendChild(View.sinumerikView.singleLineDebugScaleButtonsDiv.minusButton);
    // View.sinumerikView.singleLineDebugRightFootDiv.appendChild(View.sinumerikView.singleLineDebugScaleButtonsDiv);
    //endregion

    View.sinumerikView.singleLineDebugInfoDiv = document.createElement('div');
    const headerInfo = create_element(['sinumerikSLDHeaderInfo']);
    View.sinumerikView.head.insertBefore(headerInfo, View.sinumerikView.savePanelWidth);
    View.sinumerikView.singleLineDebugInfoDiv.machineNameDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.machineNameDiv.className = 'sinumerikDiv sinumerikSLDMachineName';
    headerInfo.appendChild(View.sinumerikView.singleLineDebugInfoDiv.machineNameDiv);
    View.sinumerikView.singleLineDebugMiddleFootDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv);

    //region real_time
    // Hidden (not removed) — kept in case it's needed again. Toggle
    // realTimeDebugCheckDiv.style.display back to '' to bring it back.
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDiv.className = 'sinumerikSLDCheckDiv';
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDiv.style.display = 'none';
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheck = document.createElement('input');
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheck.type = 'checkbox';
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheck.className = 'sinumerikSLDCheckbox';
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheck.addEventListener('change', function () {
        if (View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheck.checked && View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked) {
            View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked = false;
        }
    });
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheck);

    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDivText = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDivText.innerText = 'Real-time\nDebug';
    View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDivText)

    View.sinumerikView.singleLineDebugInfoDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.realTimeDebugCheckDiv);
    //endregion

    //region units toggle
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDiv.className = 'sinumerikSLDHeaderUnits';

    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDivText = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDivText.className = 'sinumerikSLDUnitsLabel';
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDivText.innerText = 'Units';
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDivText);

    View.sinumerikView.singleLineDebugInfoDiv.unitsToggle = document.createElement('select');
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggle.className = 'sinumerikSLDSelect';

    ['metric', 'inch'].forEach(unit => {
        const option = document.createElement('option');
        option.text = unit;
        option.value = unit;
        View.sinumerikView.singleLineDebugInfoDiv.unitsToggle.appendChild(option);
    });

    // Display-only: does NOT affect parsing/unitMult (that always follows the real
    // machine / G70-G71 in the program, see coordinates.js clearAxesPos). Only
    // converts the ruler numbers drawAxes() prints — mutates the SLD machine clone,
    // not the shared machine profile, and redraws from already-parsed geometry
    // (changeCanvas) rather than triggering a full reparse.
    View.sinumerikView.singleLineDebugInfoDiv.unitsToggle.addEventListener('change', function (e) {
        View.sinumerikView.singleLineDebugData.machine.units = e.target.value;
        changeCanvas();
    });

    View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.unitsToggle);
    headerInfo.appendChild(View.sinumerikView.singleLineDebugInfoDiv.unitsToggleDiv);
    //endregion

    //region slow_debug
    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheckDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheckDiv.className = 'sinumerikSLDSlowDiv';

    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck = document.createElement('button');
    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.className = 'sinumerikSLDSlowButton';
    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.innerText = 'Slow debug';
    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.speedLevel = SLOW_DEBUG_DEFAULT_LEVEL;

    // The press is answered by a spinner over the button, because the work it
    // starts — cutting the blocks into animation pieces, the first frame, the
    // grid the material trace is swept on — happens before the first element
    // appears, and on a long program that is a wait with nothing on screen.
    //
    // It spins rather than filling up: all of that work is synchronous, so no
    // JS could run to move a bar through it. A CSS rotation is composited and
    // keeps turning even while the main thread is busy, which is exactly the
    // stretch that needs covering.
    View.sinumerikView.singleLineDebugSlowSpinner = create_element(
        ['sinumerikSLDSlowSpinner'], View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheckDiv)
    View.sinumerikView.singleLineDebugSlowSpinner.style.display = 'none'

    // `checked` is read in some thirty places — here, in sld_view/renderer2d.js
    // and in 3d_view/view.js — and written in two: _cancelSlowDebugRun and the
    // real-time checkbox. Keeping the name as an accessor on the button means
    // every one of them goes on working unchanged, and a programmatic write can
    // no longer leave the button painted as the opposite of what it is. The
    // setter owns the mode's subscriptions and leaves animation teardown to
    // the callers, as described above _cancelSlowDebugRun.
    //
    // The dock panel belongs here for the same reason the repaint does: it
    // mirrors the flag and holds no state of the run, so every writer wants it,
    // including the two that skip the teardown. Tying it to the flag rather than
    // to the run also means it stays up after the last element is drawn — the
    // moment the values on it are most worth reading.
    let slowDebugOn = false;
    Object.defineProperty(View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck, 'checked', {
        get: () => slowDebugOn,
        set: (on) => {
            const was = slowDebugOn;
            slowDebugOn = !!on;
            changeSlowDebugBackground();
            if (slowDebugOn === was) return;
            setSlowDebugTimeActive(slowDebugOn);
            if (slowDebugOn) {
                _watchSlowDebugEdits(_getSldEditor() ?? null);
                _slowDebugWorkspaceSubscription = atom.workspace.onDidChangeActiveTextEditor(() => {
                    if (_sldFileChanged()) _cancelSlowDebugRun();
                    else _watchSlowDebugEdits(_getSldEditor() ?? null);
                });
                openSldDock();
            } else {
                _slowDebugWorkspaceSubscription?.dispose();
                _slowDebugWorkspaceSubscription = null;
                _watchSlowDebugEdits(null);
                closeSldDock();
            }
        }
    });

    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.addEventListener('click', async function () {
        const infoDiv = View.sinumerikView.singleLineDebugInfoDiv;
        const on = !infoDiv.slowDebugCheck.checked;

        // Refused before anything moves, the same way `ctrl-alt-R` is: turning
        // slow debug on re-parses, and a parse would clear `parseData.canvas`
        // under the tool file the Tools window is reading. Refusing while the
        // button still showed itself green would be worse than not answering.
        if (on && parseBlocked()) {
            atom.notifications.addInfo('Close the tool list to run slow debug.');
            return;
        }

        infoDiv.slowDebugCheck.checked = on;

        View.sinumerikView.singleLineDebugFootProgressBar.style.display = on ? 'flex': 'none'
        if (infoDiv.realTimeDebugCheck.checked && on) {
            infoDiv.realTimeDebugCheck.checked = false;
            clearTimeout(ctx_timeout);
        }
        _setSlowDebugPaused(false)
        if (!on) {
            clearTimeout(ctx_timeout)
            _stopAnimSubscriptions()
            _destroySldDecorations()
            View.sinumerikView.parseData.drawnElementsNums = null
            changeCanvas()
            return
        }

        // Turning it on re-parses and then runs, instead of leaving the user to
        // press ctrl-alt-R. The re-parse is the point: an edit does NOT
        // re-parse by itself — `drawChangesNow` only does that for an explicit
        // redraw or with Real-time Debug on — so the button used to animate,
        // faithfully, the program as it stood before the last edit.
        //
        // Any scrub mode is cleared first: a loop entered with progressBarDebug
        // still set returns without drawing anything. The drawn count needs no
        // clearing here, `parseDataClear` zeroes it.
        View.sinumerikView.singleLineDebugData.progressBarDebug = false
        View.sinumerikView.singleLineDebugFootProgressBar
            .querySelector('progress').classList.remove('progressBar_Active')

        // The dock panel goes up first, and is waited for: it is opened by the
        // `checked` setter above, but opening a dock is asynchronous, so left
        // unawaited it would appear only once the work below released the main
        // thread — after the wait it is there to cover, rather than during it.
        await sldDockReady()
        if (!infoDiv.slowDebugCheck.checked) return

        _showSlowSpinner(true)
        // Two frames, not one: a callback booked now runs before the frame it
        // belongs to is painted, so starting the work in the first would block
        // the very paint that puts the spinner on screen. The parse yields to
        // the event loop, but not before its first synchronous stretch.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))

        try {
            // Pressed again while the frames went by: the off branch has
            // already redrawn, and parsing now would start a run the button
            // says is off.
            if (!infoDiv.slowDebugCheck.checked) return
            // Nothing to start afterwards: the parse ends by dispatching
            // `changeCanvasPrimitives`, whose `changeCanvas()` sees slow debug
            // on and runs it.
            await drawChanges(1)
        } catch (e) {
            console.log('slow debug redraw', e)
        } finally {
            _showSlowSpinner(false)
        }
    });

    // Scroll picks the speed: up faster, down slower, and no wrap at the ends —
    // one notch past the last position would otherwise hand over the opposite
    // extreme. Scrolling while the button is off is allowed; the fill then shows
    // what the next run will use. `passive: false` is what makes preventDefault
    // stick, and without it the panel scrolls under the pointer instead.
    //
    // How many events make a position depends on the device — see
    // SLOW_DEBUG_WHEEL_NOTCHES. Turning back resets the count rather than
    // subtracting from it, so a reversal takes effect in as many events as the
    // first direction did instead of twice that. A change of device resets it
    // too: a count gathered at one threshold means nothing at the other.
    let wheelNotches = 0;
    let wheelFromMouse = null;
    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.addEventListener('wheel', function (e) {
        e.preventDefault();
        if (!e.deltaY) return;

        const fromMouse = wheelIsMouse(e);
        const direction = e.deltaY < 0 ? 1 : -1;
        if (fromMouse !== wheelFromMouse) wheelNotches = 0;
        wheelFromMouse = fromMouse;
        if (wheelNotches && Math.sign(wheelNotches) !== direction) wheelNotches = 0;
        wheelNotches += direction;
        if (Math.abs(wheelNotches) < SLOW_DEBUG_WHEEL_NOTCHES[fromMouse ? 'mouse' : 'trackpad']) return;
        wheelNotches = 0;

        const button = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck;
        const level = Math.max(0, Math.min(SLOW_DEBUG_SPEEDS.length - 1, button.speedLevel + direction));
        if (level === button.speedLevel) return;

        button.speedLevel = level;
        changeSlowDebugBackground();
    }, {passive: false});

    // Same shape as the pause indicator: the bar is filled up to the level and a
    // brighter 6% band marks the edge, so the last position ends exactly at
    // 100%. The colours are not decided here — the `--active` class re-declares
    // the three variables in LESS, green while running and grey while idle,
    // which keeps this one formula for both states.
    function changeSlowDebugBackground() {
        const button = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck;
        const jo = button.speedLevel * (94 / (SLOW_DEBUG_SPEEDS.length - 1));

        button.classList.toggle('sinumerikSLDSlowButton--active', button.checked);
        button.style.backgroundImage =
            `linear-gradient(to right, var(--slow-mid) ${jo}%, var(--slow-on) ${jo}%, var(--slow-off) ${6 + jo}%)`;
    }

    changeSlowDebugBackground();

    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheckDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck);
    View.sinumerikView.singleLineDebugInfoDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheckDiv);
    //endregion

    const gridDiv = create_element(['sinumerikSLDSlowDiv'], View.sinumerikView.singleLineDebugInfoDiv);
    const gridButton = create_element(['sinumerikSLDSlowButton', 'sinumerikSLDAdaptiveGridButton'], gridDiv, 'button', 'adaptiveGrid');
    View.sinumerikView.singleLineDebugInfoDiv.adaptiveGrid = gridButton;
    gridButton.type = 'button';
    gridButton.title = 'Adaptive material mesh: 0.02 mm near features, up to 0.5 mm on constant profiles. Off: 0.2 mm.';
    const gridData = View.sinumerikView.singleLineDebugData;
    gridData.adaptiveGrid = !!gridData.adaptiveGrid;
    const paintGridButton = () => {
        gridButton.classList.toggle('sinumerikSLDSlowButton--active', gridData.adaptiveGrid);
        gridButton.setAttribute('aria-pressed', String(gridData.adaptiveGrid));
    };
    paintGridButton();
    gridButton.addEventListener('click', () => {
        gridData.adaptiveGrid = !gridData.adaptiveGrid;
        paintGridButton();
        if (!View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked) return;
        // Either direction of the toggle starts a new drawing run. Discard the
        // old timers and material before starting at the first animation piece.
        clearTimeout(ctx_timeout);
        _stopAnimSubscriptions();
        stopTraceCatchUp();
        resetMaterialTrace();
        _destroySldDecorations();
        _setSlowDebugPaused(false);
        gridData.progressBarDebug = false;
        const pd = View.sinumerikView.parseData;
        if (pd) pd.drawnElementsNums = null;
        clear_msgs();
        _noteStickyMsgCleared();
        const progress = View.sinumerikView.singleLineDebugFootProgressBar.querySelector('progress');
        progress.value = 0;
        progress.classList.remove('progressBar_Active');
        // An in-flight parse will dispatch changeCanvas when its geometry is
        // complete; never start drawing the partially rebuilt canvas here.
        if (!isReparsing()) changeCanvas();
    });

    //region pause_selector
    View.sinumerikView.singleLineDebugInfoDiv.pauseDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugInfoDiv.pauseDiv.className = 'sinumerikSLDPauseDiv';
    View.sinumerikView.singleLineDebugInfoDiv.pauseCheck = document.createElement('button');
    View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.className = 'sinumerikSLDPauseButton';
    View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level = 0;
    View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.buttonText = [
        'Nothing',
        'M0 only',
        'M0 & M1',
        'All',
        'All+ProgEnd'
    ]
    View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.innerText = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.buttonText[View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level];
    changePauseBackground();
    View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.addEventListener('click', function () {
        changePauseLevel();
    });

    function changePauseLevel() {
        View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level++;
        if (View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level > 4) {
            View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level = 0;
        }
        View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.innerText = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.buttonText[View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level];
        changePauseBackground();
    }

    function changePauseBackground() {
        const jo = 5 + (View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level) * 27 - 5;
        View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.style.backgroundImage =
            `linear-gradient(to right, var(--pause-mid) ${jo}%, var(--pause-on) ${jo}%, var(--pause-off) ${6 + jo}%)`;
    }

    View.sinumerikView.singleLineDebugInfoDiv.pauseDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.pauseCheck);
    View.sinumerikView.singleLineDebugInfoDiv.appendChild(View.sinumerikView.singleLineDebugInfoDiv.pauseDiv);
    //endregion

    //region trans_buttons
    // View.sinumerikView.singleLineDebugTransButtonsDiv = document.createElement('div');
    // View.sinumerikView.singleLineDebugTransButtonsDiv.className = 'sinumerikDiv';
    //
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveLeftButton = document.createElement('button');
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveLeftButton.className = 'sinumerikButton icon-chevron-left';
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveLeftButton.addEventListener('click', function () {
    //     sinumerikEventHandler('{"emitter": "singleLine", "event": "moveLeftButtonClick"}');
    // });
    // View.sinumerikView.singleLineDebugTransButtonsDiv.appendChild(View.sinumerikView.singleLineDebugTransButtonsDiv.moveLeftButton);
    //
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveRightButton = document.createElement('button');
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveRightButton.className = 'sinumerikButton icon-chevron-right';
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveRightButton.addEventListener('click', function () {
    //     sinumerikEventHandler('{"emitter": "singleLine", "event": "moveRightButtonClick"}');
    // });
    // View.sinumerikView.singleLineDebugTransButtonsDiv.appendChild(View.sinumerikView.singleLineDebugTransButtonsDiv.moveRightButton);
    //
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveUpButton = document.createElement('button');
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveUpButton.className = 'sinumerikButton icon-chevron-up';
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveUpButton.addEventListener('click', function () {
    //     sinumerikEventHandler('{"emitter": "singleLine", "event": "moveUpButtonClick"}');
    // });
    // View.sinumerikView.singleLineDebugTransButtonsDiv.appendChild(View.sinumerikView.singleLineDebugTransButtonsDiv.moveUpButton);
    //
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveDownButton = document.createElement('button');
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveDownButton.className = 'sinumerikButton icon-chevron-down';
    // View.sinumerikView.singleLineDebugTransButtonsDiv.moveDownButton.addEventListener('click', function () {
    //     sinumerikEventHandler('{"emitter": "singleLine", "event": "moveDownButtonClick"}');
    // });
    // View.sinumerikView.singleLineDebugTransButtonsDiv.appendChild(View.sinumerikView.singleLineDebugTransButtonsDiv.moveDownButton);
    //
    // View.sinumerikView.singleLineDebugRightFootDiv.appendChild(View.sinumerikView.singleLineDebugTransButtonsDiv);
    //endregion

    View.sinumerikView.singleLineDebugViewDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugViewDiv.className = 'sinumerikDiv flexColumn';
    View.sinumerikView.singleLineDebugViewDiv.XZPlaneButton = document.createElement('button');
    View.sinumerikView.singleLineDebugViewDiv.XZPlaneButton.className = 'sinumerikButton';
    View.sinumerikView.singleLineDebugViewDiv.XZPlaneButton.innerText = 'XZ plane';
    View.sinumerikView.singleLineDebugViewDiv.XZPlaneButton.addEventListener('click', function () {
        sinumerikEventHandler('{"emitter": "singleLine", "event": "XZPlaneButtonClick"}');
    });
    View.sinumerikView.singleLineDebugViewDiv.appendChild(View.sinumerikView.singleLineDebugViewDiv.XZPlaneButton);

    View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton = document.createElement('button');
    View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton.className = 'sinumerikButton';
    View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton.innerText = 'XY plane';
    View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton.addEventListener('click', function () {
        sinumerikEventHandler('{"emitter": "singleLine", "event": "XYPlaneButtonClick"}');
    });
    View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton.disabled = false;
    View.sinumerikView.singleLineDebugViewDiv.appendChild(View.sinumerikView.singleLineDebugViewDiv.XYPlaneButton);

    View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton = document.createElement('button');
    View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton.className = 'sinumerikButton';
    View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton.innerText = 'YZ plane';
    View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton.addEventListener('click', function () {
        sinumerikEventHandler('{"emitter": "singleLine", "event": "YZPlaneButtonClick"}');
    });
    View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton.disabled = false;
    View.sinumerikView.singleLineDebugViewDiv.appendChild(View.sinumerikView.singleLineDebugViewDiv.YZPlaneButton);

    View.sinumerikView.singleLineDebugViewDiv.plane2D3D = document.createElement('button');
    View.sinumerikView.singleLineDebugViewDiv.plane2D3D.className = 'sinumerikButton';
    View.sinumerikView.singleLineDebugViewDiv.plane2D3D.innerText = '3D';
    View.sinumerikView.singleLineDebugViewDiv.plane2D3D.addEventListener('click', (e) => {
        if (e.target.innerText === '3D') {
            select3DView()
        } else {
            select2DView()
        }
    });
    View.sinumerikView.singleLineDebugViewDiv.plane2D3D.disabled = false;
    View.sinumerikView.singleLineDebugViewDiv.appendChild(View.sinumerikView.singleLineDebugViewDiv.plane2D3D);

    View.sinumerikView.singleLineDebugRightFootDiv.appendChild(View.sinumerikView.singleLineDebugViewDiv);

    View.sinumerikView.singleLineDebugHelpDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.className = 'sinumerikDiv sinumerikSLDHelpDiv';

    View.sinumerikView.singleLineDebugHelpDiv.G40div = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G40div.textDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G40div.textDiv.className = 'sinumerikSLDHelpText';
    View.sinumerikView.singleLineDebugHelpDiv.G40div.textDiv.innerText = 'G40  ';
    View.sinumerikView.singleLineDebugHelpDiv.G40div.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G40div.textDiv);
    View.sinumerikView.singleLineDebugHelpDiv.G40div.lineDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G40div.lineDiv.className = 'sinumerikSLDColorLine sinumerikSLDColorLine--g40';
    View.sinumerikView.singleLineDebugHelpDiv.G40div.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G40div.lineDiv);
    View.sinumerikView.singleLineDebugHelpDiv.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G40div);

    View.sinumerikView.singleLineDebugHelpDiv.G41div = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G41div.textDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G41div.textDiv.className = 'sinumerikSLDHelpText';
    View.sinumerikView.singleLineDebugHelpDiv.G41div.textDiv.innerText = 'G41';
    View.sinumerikView.singleLineDebugHelpDiv.G41div.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G41div.textDiv);
    View.sinumerikView.singleLineDebugHelpDiv.G41div.lineDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G41div.lineDiv.className = 'sinumerikSLDColorLine sinumerikSLDColorLine--g41';
    View.sinumerikView.singleLineDebugHelpDiv.G41div.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G41div.lineDiv);
    View.sinumerikView.singleLineDebugHelpDiv.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G41div);

    View.sinumerikView.singleLineDebugHelpDiv.G42div = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G42div.textDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G42div.textDiv.className = 'sinumerikSLDHelpText';
    View.sinumerikView.singleLineDebugHelpDiv.G42div.textDiv.innerText = 'G42';
    View.sinumerikView.singleLineDebugHelpDiv.G42div.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G42div.textDiv);
    View.sinumerikView.singleLineDebugHelpDiv.G42div.lineDiv = document.createElement('div');
    View.sinumerikView.singleLineDebugHelpDiv.G42div.lineDiv.className = 'sinumerikSLDColorLine sinumerikSLDColorLine--g42';
    View.sinumerikView.singleLineDebugHelpDiv.G42div.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G42div.lineDiv);
    View.sinumerikView.singleLineDebugHelpDiv.appendChild(View.sinumerikView.singleLineDebugHelpDiv.G42div);

    View.sinumerikView.singleLineDebugLeftFootDiv.appendChild(View.sinumerikView.singleLineDebugHelpDiv);

//region C_As_Rot
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot = document.createElement('div')
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.textDiv = document.createElement('div')
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.textDiv.className = 'sinumerikSLDInlineLabel';
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.textDiv.innerText = 'A/B/C rotations'

    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.appendChild(View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.textDiv)
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.input = document.createElement("input")
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.input.type = 'checkbox'
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.input.defaultChecked = true
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.input.className = 'sinumerikSLDSmallCheckbox';
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.input.addEventListener('change', () => View.redraw())
    View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.appendChild(View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot.input)
    View.sinumerikView.singleLineDebugRightFootDiv2.appendChild(View.sinumerikView.singleLineDebugHelpDiv.C_As_Rot)
//endregion

//region blank / IPS
    View.sinumerikView.singleLineDebugBlankDiv = document.createElement("div")
    View.sinumerikView.singleLineDebugBlankDiv.className = 'sinumerikSLDRowFlex';
    // The label IS the mode switch. `Blank` names a shape file; `IPS` names the
    // program whose leftover stock is this program's blank. One field, one
    // meaning at a time — the two are mutually exclusive in the data as well
    // (ipsReference.js::blankMode), which is what keeps every older program
    // working and the auto-comment short.
    View.sinumerikView.singleLineDebugBlankDiv.textDiv = document.createElement("button")
    View.sinumerikView.singleLineDebugBlankDiv.textDiv.className = 'sinumerikButton sinumerikSLDFieldLabel sinumerikSLDModeToggle';
    View.sinumerikView.singleLineDebugBlankDiv.textDiv.innerText = 'Blank:'
    View.sinumerikView.singleLineDebugBlankDiv.textDiv.addEventListener('click', toggleBlankMode)
    View.sinumerikView.singleLineDebugBlankDiv.appendChild(View.sinumerikView.singleLineDebugBlankDiv.textDiv)
    View.sinumerikView.singleLineDebugBlankDiv.input = document.createElement("input")
    View.sinumerikView.singleLineDebugBlankDiv.input.className = 'sinumerikInput sinumerikSLDFieldInput native-key-bindings'
    View.sinumerikView.singleLineDebugBlankDiv.input.type = 'text'
    View.sinumerikView.singleLineDebugBlankDiv.input.placeholder = 'BLANK'
    View.sinumerikView.singleLineDebugBlankDiv.appendChild(View.sinumerikView.singleLineDebugBlankDiv.input)
    // One field, two meanings: a shape file in `Blank` mode, the program whose
    // leftover stock this one starts from in `IPS` mode. Its own name belongs in
    // the first and not in the second.
    attachProgramNameList(View.sinumerikView.singleLineDebugBlankDiv.input,
        () => blankMode(activeProgrammData()) !== 'ips')
    View.sinumerikView.singleLineDebugBlankDiv.submitButton = document.createElement("button")
    View.sinumerikView.singleLineDebugBlankDiv.submitButton.className = 'sinumerikButton icon-check'
    View.sinumerikView.singleLineDebugBlankDiv.submitButton.addEventListener('click', save_blank)
    View.sinumerikView.singleLineDebugBlankDiv.appendChild(View.sinumerikView.singleLineDebugBlankDiv.submitButton)
    View.sinumerikView.singleLineDebugBlankDiv.blankDuplicate = create_element([], View.sinumerikView.singleLineDebugBlankDiv, 'input')
    const blankDuplicate = View.sinumerikView.singleLineDebugBlankDiv.blankDuplicate
    blankDuplicate.type = 'checkbox'
    blankDuplicate.className = 'sinumerikSLDCenteredCheckbox';
    blankDuplicate.title = 'Duplicate drawing the same blank from program'
    blankDuplicate.addEventListener('change', () => {View.redraw()})

    // Placement of the borrowed stock: a flip between operations is the normal
    // reason to split a turning job in two. Sits where the duplicate checkbox
    // sits, because in IPS mode nothing is CALLed and there is nothing to
    // deduplicate — the checkbox is hidden, never removed: programs in Blank
    // mode still use it, and `primitives.js` reads `.checked` directly.
    View.sinumerikView.singleLineDebugBlankDiv.transformButton =
        create_element(['sinumerikButton', 'icon-settings'],
            View.sinumerikView.singleLineDebugBlankDiv, 'button')
    View.sinumerikView.singleLineDebugBlankDiv.transformButton
        .addEventListener('click', openIpsTransform)

    View.sinumerikView.singleLineDebugRightFootDiv2.appendChild(View.sinumerikView.singleLineDebugBlankDiv)
    // The row starts in the mode the open file is in. Without this the
    // transform button would show until the first fill, which happens on the
    // next file change.
    updateBlankModeUi()

    function save_blank() {
        const Editor = atom.workspace.getActiveTextEditor();
        const filename = Editor.getPath();
        const data = View.sinumerikView.programmData?.[filename];
        if (!data) return;

        const name = View.sinumerikView.singleLineDebugBlankDiv.input.value;
        if (name.length <= 2) return;

        if (blankMode(data) === 'ips') {
            // Mutual exclusion is a property of the data, not of the button:
            // `blank` is already gone from memory, so there is no way for both
            // to reach the file.
            data.ips = {...data.ips, name: name.trim().toUpperCase()};
            generateComment(['ips']);
            updateBlankModeUi();
            // A different source has to be parsed and traced, and only an
            // explicit redraw is allowed to spend that — this press is one.
            View.redraw();
        } else {
            data.blank = {name};
            generateComment(['blank']);
        }
        blank = []
    }

//endregion

//region contour
    View.sinumerikView.singleLineDebugContourDiv = document.createElement("div")
    View.sinumerikView.singleLineDebugContourDiv.className = 'sinumerikSLDRowFlex';
    View.sinumerikView.singleLineDebugContourDiv.textDiv = document.createElement("div")
    View.sinumerikView.singleLineDebugContourDiv.textDiv.className = 'sinumerikSLDFieldLabel';
    View.sinumerikView.singleLineDebugContourDiv.textDiv.innerText = 'Contour:'
    View.sinumerikView.singleLineDebugContourDiv.appendChild(View.sinumerikView.singleLineDebugContourDiv.textDiv)
    View.sinumerikView.singleLineDebugContourDiv.input = document.createElement("input")
    View.sinumerikView.singleLineDebugContourDiv.input.className = 'sinumerikInput sinumerikSLDFieldInput native-key-bindings'
    View.sinumerikView.singleLineDebugContourDiv.input.type = 'text'
    View.sinumerikView.singleLineDebugContourDiv.input.placeholder = 'CONTOUR'
    View.sinumerikView.singleLineDebugContourDiv.appendChild(View.sinumerikView.singleLineDebugContourDiv.input)
    attachProgramNameList(View.sinumerikView.singleLineDebugContourDiv.input)
    View.sinumerikView.singleLineDebugContourDiv.submitButton = document.createElement("button")
    View.sinumerikView.singleLineDebugContourDiv.submitButton.className = 'sinumerikButton icon-check'
    View.sinumerikView.singleLineDebugContourDiv.submitButton.addEventListener('click', save_contour)
    View.sinumerikView.singleLineDebugContourDiv.appendChild(View.sinumerikView.singleLineDebugContourDiv.submitButton)
    View.sinumerikView.singleLineDebugContourDiv.contourDuplicate = create_element([], View.sinumerikView.singleLineDebugContourDiv, 'input')
    const contourDuplicate = View.sinumerikView.singleLineDebugContourDiv.contourDuplicate
    contourDuplicate.type = 'checkbox'
    contourDuplicate.className = 'sinumerikSLDCenteredCheckbox';
    contourDuplicate.title = 'Duplicate drawing the same contour from program'
    contourDuplicate.addEventListener('change', () => {View.redraw()})

    View.sinumerikView.singleLineDebugRightFootDiv2.appendChild(View.sinumerikView.singleLineDebugContourDiv)

    function save_contour() {
        const Editor = atom.workspace.getActiveTextEditor();
        const filename = Editor.getPath();

        if (View.sinumerikView.programmData && View.sinumerikView.programmData[filename]) {
            if (View.sinumerikView.singleLineDebugContourDiv.input.value.length > 2) {
                View.sinumerikView.programmData[filename].contour = {name: View.sinumerikView.singleLineDebugContourDiv.input.value}
                generateComment(['contour'])
                console.log('save_contour_file: ', View.sinumerikView.singleLineDebugContourDiv.input.value)
            }
        }
        contour = []
    }

//endregion
    View.sinumerikView.singleLineDebugEquipment = document.createElement('button')
    View.sinumerikView.singleLineDebugEquipment.className = 'sinumerikButton'
    View.sinumerikView.singleLineDebugEquipment.textContent = 'Equipment'
    View.sinumerikView.singleLineDebugEquipment.addEventListener('click', () => {
        View.toggleEquipment()
    })
    View.sinumerikView.singleLineDebugRightFootDiv2.appendChild(View.sinumerikView.singleLineDebugEquipment)

    // The same opener machineManager carries. Tools belong to a machine, but
    // they are USED from here: this is the tab where a `;TOOL:NAME` gets dropped
    // into the program, and sending the user round through machineManager to
    // reach the same list was a detour.
    View.sinumerikView.singleLineDebugToolList = document.createElement('button')
    View.sinumerikView.singleLineDebugToolList.className = 'sinumerikButton'
    View.sinumerikView.singleLineDebugToolList.textContent = 'Tool list'
    View.sinumerikView.singleLineDebugToolList.title = 'Tools of this program\'s machine'
    View.sinumerikView.singleLineDebugToolList.dataset.toolsTitle = View.sinumerikView.singleLineDebugToolList.title
    // Registered so it goes dead while a parse is in flight: the panel reads
    // tool files out of the same `parseData` the parse is writing.
    registerToolListButton(View.sinumerikView.singleLineDebugToolList)
    View.sinumerikView.singleLineDebugToolList.addEventListener('click', () => {
        View.toggleTools()
    })
    View.sinumerikView.singleLineDebugRightFootDiv2.appendChild(View.sinumerikView.singleLineDebugToolList)

    // In-process stock: what this program leaves of the blank.
    View.sinumerikView.singleLineDebugIps =
        createIpsButton(View.sinumerikView.singleLineDebugRightFootDiv2)

//region first resize
    const editorHeight = atom.workspace.paneContainers.right.element.clientHeight;
    const mainHeightFactor = 0.8;
    View.sinumerikView.singleLineDebugCanvas.width = View.sinumerikView.Panel.offsetWidth - 5;
    View.sinumerikView.singleLineDebugCanvas.height = Math.round((editorHeight - 40) * mainHeightFactor) - 5;
    View.sinumerikView.singleLineDebugStringParseDetailsDiv.style.width = View.sinumerikView.singleLineDebugCanvas.width;
    View.sinumerikView.singleLineDebugStringParseDetailsDiv.style.height = `${Math.round((editorHeight - 40) * mainHeightFactor) - 5}px`;
//endregion

}

// ─── the program names behind the three name fields ──────────────────────────

// Blank, IPS and Contour all take the name of a program in the folder, and all
// three are typed by hand. A typo in one of them is not an error anywhere — it
// is a blank that silently is not there, which then makes every number the
// material trace reports wrong. So the names are offered rather than
// remembered.
//
// The dropdown is ours rather than a native one: see the note at the top of
// `nameSuggest.js`.
//
// `selfIsUsable` is asked at the moment the list is built, not when the field is
// created, because for the Blank field the answer is the mode the switch is in
// right then. The program's own name is a usable blank or contour — the shape is
// read from disk and the trajectory from the buffer, so a file that names itself
// draws the edits in hand over the version last saved, which is a way to see
// what a change to a shape did. It is not a usable stock source: that is a
// chain borrowing from itself.
function attachProgramNameList(input, selfIsUsable = () => true) {
    attachNameSuggest(input, async () => {
        const Editor = atom.workspace.getActiveTextEditor()
        const filename = Editor?.getPath()
        if (!filename) return []
        // The program's own folder only — the machine's subroutine folders are
        // where the cycles live, and a list of cycles answers none of these
        // three questions. Anything kept elsewhere is still typed in by hand
        // and still resolves.
        return programNamesFor(filename, selfIsUsable())
    })
}

// ─── Blank ⇄ IPS ─────────────────────────────────────────────────────────────

// The order the popup lays the rows out in. Fixed, and the same order
// `ipsReference.js` canonicalises to.
const IPS_UI_AXES = ['X', 'Y', 'Z']

// What the inactive mode was holding, for the length of the session, so that
// flipping the switch twice does not lose a typed name. Not in `programmData`:
// only one of `blank`/`ips` may exist there at a time, and that object is what
// reaches the file.
const blankModeStash = {}

function activeProgrammData() {
    const Editor = atom.workspace.getActiveTextEditor();
    if (!Editor) return null;
    return View.sinumerikView.programmData?.[Editor.getPath()] ?? null;
}

// The switch changes memory only. Writing to the file is the check button's
// job — the same split machineManager already makes between Attach, which
// writes a comment, and setActive, which does not.
function toggleBlankMode() {
    const Editor = atom.workspace.getActiveTextEditor();
    if (!Editor) return;
    const filename = Editor.getPath();
    const data = View.sinumerikView.programmData?.[filename];
    if (!data) return;

    const stash = blankModeStash[filename] = blankModeStash[filename] ?? {};

    if (blankMode(data) === 'blank') {
        stash.blank = data.blank;
        delete data.blank;
        // An empty name is still IPS mode: the switch has to hold while the
        // name is being typed, and the parse says what is missing rather than
        // falling back to a blank the user did not ask for.
        data.ips = stash.ips ?? {name: ''};
    } else {
        stash.ips = data.ips;
        delete data.ips;
        data.blank = stash.blank ?? {name: 'BLANK'};
    }

    View.sinumerikView.singleLineDebugBlankDiv.input.value = blankMode(data) === 'ips'
        ? (normalizeIpsReference(data.ips)?.name ?? '')
        : (declaredFields(Editor.getText()).has('blank') ? data.blank.name : '');
    updateBlankModeUi();
}

// The row, drawn from the data. One place, called from the switch, from the
// save and from the panel's own fill on every file change.
function updateBlankModeUi() {
    const row = View.sinumerikView.singleLineDebugBlankDiv;
    if (!row || !row.transformButton) return;

    const data = activeProgrammData();
    const ips = blankMode(data) === 'ips';
    const ref = ips ? normalizeIpsReference(data.ips) : null;

    row.textDiv.innerText = ips ? 'IPS:' : 'Blank:';
    row.textDiv.classList.toggle('sinumerikSLDModeToggle--ips', ips);
    row.textDiv.title = ips
        ? 'The stock a previous program leaves. Click for a blank from a shape file'
        : 'A blank from a shape file. Click for IPS: the stock a previous program leaves';
    // A placeholder, not a value: a name printed as the field's value is a name
    // the user would then save without having chosen it.
    row.input.placeholder = ips ? 'previous program' : 'BLANK';
    row.blankDuplicate.style.display = ips ? 'none' : '';
    row.transformButton.style.display = ips ? '' : 'none';
    row.transformButton.classList.toggle('sinumerikButton--ready', ipsIsTransformed(ref));
    row.transformButton.title = `Placement of the stock: ${describeIpsTransform(ref)}`;
}

let ipsTransformPanel = null

// Offset and mirror for the borrowed stock: the part is usually turned round
// between two operations, and the stock of the first one has to be placed in
// the datum of the second.
function openIpsTransform() {
    const Editor = atom.workspace.getActiveTextEditor();
    if (!Editor) return;
    const filename = Editor.getPath();
    const data = View.sinumerikView.programmData?.[filename];
    if (!data || blankMode(data) !== 'ips') return;

    closeIpsTransform();

    const ref = normalizeIpsReference(data.ips) ?? {name: ''};

    const panel = create_element(['contourEdit_modalWindow', 'native-key-bindings'])
    create_element(['contourEdit_modalWindowHeader'], panel, 'div',
        `Where the stock from ${ref.name || '…'} sits in this program`)
    // Said on the panel, because none of it is guessable from the fields: the
    // offset is in the MACHINE's units (so a G70 in the code cannot change what
    // the number means), it moves the stock in THIS program's datum, and X acts
    // on the side exactly as it does on the machine — no diameters here.
    const units = ipsUnitMult(data.machine) === 1 ? 'mm' : 'inches'
    create_element(['sinumerikIpsTransformNote'], panel, 'div',
        `Offsets in ${units}, in this program's datum. X acts on the side, as on the machine.`)

    const inputs = {}
    const mirrors = {}
    IPS_UI_AXES.forEach(axis => {
        const row = create_element(['sinumerikSLDRowFlex', 'sinumerikIpsTransformRow'], panel)
        create_element(['sinumerikSLDFieldLabel'], row, 'div', axis)

        const input = create_element(
            ['sinumerikInput', 'sinumerikIpsTransformInput', 'native-key-bindings'], row, 'input')
        input.type = 'text'
        input.value = (ref.trans ?? {})[axis] ?? ''
        inputs[axis] = input

        const mirror = create_element(
            ['sinumerikButton', 'sinumerikIpsMirrorButton', 'icon', 'icon-mirror'], row, 'button')
        mirror.title = `Mirror along ${axis}`
        mirror.dataset.on = (ref.mirror ?? []).indexOf(axis) > -1 ? '1' : ''
        mirror.classList.toggle('sinumerikButton--ready', !!mirror.dataset.on)
        mirror.addEventListener('click', () => {
            mirror.dataset.on = mirror.dataset.on ? '' : '1'
            mirror.classList.toggle('sinumerikButton--ready', !!mirror.dataset.on)
        })
        mirrors[axis] = mirror
    })

    // Reading the fields back, for the Apply button and for the piece button —
    // which has to leave the reference consistent before it opens a dialog of
    // its own, or what was typed would be lost on the way.
    const applyFields = () => {
        const trans = {}
        const rejected = []
        IPS_UI_AXES.forEach(axis => {
            const raw = inputs[axis].value.trim().replace(',', '.')
            if (!raw.length) return
            if (!Number.isFinite(Number(raw))) return rejected.push(`${axis}: ${raw}`)
            trans[axis] = Number(raw)
        })
        // Told, not dropped: a number that silently vanishes reads as the
        // feature ignoring the offset.
        if (rejected.length) {
            alertDialog(`Not a number — ${rejected.join(', ')}`)
            return false
        }

        const mirror = IPS_UI_AXES.filter(axis => mirrors[axis].dataset.on)
        // `normalizeIpsReference` refuses a nameless reference, there being
        // nothing to resolve; the row must still hold IPS mode while the name
        // is being typed, so the name goes back on afterwards as it was.
        const parsed = normalizeIpsReference({name: ref.name || '?', trans, mirror, piece: ref.piece})
        data.ips = {...parsed, name: ref.name}
        return true
    }

    // A source that parts off leaves several pieces, and the one it recorded for
    // itself is not always the one this program is about: one operation may take
    // the flange and the next the slug. Shown only when there is something to
    // choose between.
    const stock = ipsResolvedFor(filename)
    if ((stock?.pieces?.length ?? 0) > 1) {
        const row = create_element(['sinumerikSLDRowFlex', 'sinumerikIpsTransformRow'], panel)
        create_element(['sinumerikSLDFieldLabel'], row, 'div', 'Piece')

        const pick = create_element(['sinumerikButton'], row, 'button',
            ref.piece ? 'change…' : `choose… (${stock.pieces.length})`)
        pick.title = ref.piece
            ? 'This program takes a piece of its own choosing'
            : `What ${ref.name} itself recorded, or the only one it leaves`
        pick.classList.toggle('sinumerikButton--ready', !!ref.piece)
        pick.addEventListener('click', () => {
            if (!applyFields()) return
            closeIpsTransform()
            choosePieceDialog(stock.pieces, {
                title: `Which piece of ${ref.name} is this program about?`,
                selected: stock.chosenPiece,
                onChosen: (piece) => {
                    data.ips = {...data.ips, piece: pieceSignature(piece)}
                    updateBlankModeUi()
                    View.redraw()
                },
            })
        })

        if (ref.piece) {
            // Reversible: back to whatever the source says about itself.
            const clear = create_element(['sinumerikButton'], row, 'button', 'source\u2019s')
            clear.title = `Use the piece ${ref.name} recorded for itself`
            clear.addEventListener('click', () => {
                if (!applyFields()) return
                const next = {...data.ips}
                delete next.piece
                data.ips = next
                closeIpsTransform()
                updateBlankModeUi()
                View.redraw()
            })
        }
    }

    const footer = create_element(['sinumerikSLDRowFlex'], panel)
    const applyButton = create_element(['contourEdit_modalWindow_Button'], footer, 'button', 'Apply')
    const closeButton = create_element(
        ['contourEdit_modalWindow_Button', 'contourEdit_modalWindow_Close'], footer, 'button', 'Cancel')


    applyButton.addEventListener('click', () => {
        if (!applyFields()) return
        closeIpsTransform()
        updateBlankModeUi()
        // Memory only, like the switch itself — the check button writes the
        // comment — but the stock has moved, so it has to be drawn. The redraw
        // is cheap: placing a borrowed stock happens on the way out of the
        // cache, so nothing is parsed or traced again.
        View.redraw()
    })
    closeButton.addEventListener('click', () => closeIpsTransform())
    panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeIpsTransform() })

    ipsTransformPanel = atom.workspace.addModalPanel({item: panel})
    ipsTransformPanel.show()
    inputs[IPS_UI_AXES[0]].focus()
}

function closeIpsTransform() {
    if (ipsTransformPanel) ipsTransformPanel.destroy()
    ipsTransformPanel = null
}

const moveSLDcanvas = (event) => {
    if (View.sinumerikView.singleLineDebugCanvas.action === 'drag') {
        const mouseDownPoint = View.sinumerikView.singleLineDebugData.mouseDownPoint
        const actPoint = [event.offsetX, event.offsetY]
        if (Math.max(...mouseDownPoint.map((ax, i) => Math.abs(ax - actPoint[i]))) < 10) return
        const centerPoint = View.sinumerikView.singleLineDebugData.canvasCentrPoint
        const scale = View.sinumerikView.singleLineDebugCanvas.width / View.sinumerikView.singleLineDebugData.canvasRange
        centerPoint[0] += (mouseDownPoint[0] - actPoint[0]) / scale
        centerPoint[1] += (mouseDownPoint[1] - actPoint[1]) / scale
        mouseDownPoint.forEach((p, i) => mouseDownPoint[i] = actPoint[i])
        transformByRange()
        changeCanvas()
    }
    if (View.sinumerikView.singleLineDebugCanvas.action === 'rotation') {
        console.log('rotation')
    }
}

export function resizeSLDComponents(panelWidth) {
    const editorHeight = atom.workspace.paneContainers.right.element.clientHeight;

    const mainHeightFactor = 0.8;
    const oldCanvasWidth = View.sinumerikView.singleLineDebugCanvas.width;
    View.sinumerikView.singleLineDebugCanvas.width = Math.round(panelWidth) - 5;
    View.sinumerikView.singleLineDebugCanvas.height = Math.round((editorHeight - 40) * mainHeightFactor) - 5;
    if (!!View.sinumerikView.singleLineDebugThree) {
        View.sinumerikView.singleLineDebugThree.setSize(Math.round(panelWidth) - 5, Math.round((editorHeight - 40) * mainHeightFactor - 5))
    }
    if (View.sinumerikView.singleLineDebugData.useWebGL) {
        resize2DRenderer(Math.round(panelWidth) - 5, Math.round((editorHeight - 40) * mainHeightFactor) - 5)
    }
    View.sinumerikView.singleLineDebugStringParseDetailsDiv.style.width = View.sinumerikView.singleLineDebugCanvas.width;
    View.sinumerikView.singleLineDebugStringParseDetailsDiv.style.height = `${Math.round((editorHeight - 40) * mainHeightFactor) - 5}px`;

    if (View.sinumerikView.singleLineDebugData.canvasTransform.scale && oldCanvasWidth > 0) {
        View.sinumerikView.singleLineDebugData.canvasRange *=
            View.sinumerikView.singleLineDebugCanvas.width / oldCanvasWidth;
        View.sinumerikView.singleLineDebugData.canvasHeightFactor =
            View.sinumerikView.singleLineDebugCanvas.height / View.sinumerikView.singleLineDebugCanvas.width;
        transformByRange();
        changeCanvas();
    }
}

function axesByPlane() {

    const Editor = _getSldEditor();
    if (!Editor) return;
    const filename = Editor.getPath();

    if (!View.sinumerikView.singleLineDebugData.CanvasAxes.axes) {
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes = [];
    }
    delete View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes;
    if (View.sinumerikView.singleLineDebugData.plane == 'XZ') {
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[0] = 'Z';
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[1] = 'X';
        if (View.sinumerikView.singleLineDebugData.machine.machineType == 'Lathe') {
            if (View.sinumerikView.singleLineDebugData.machine.subType == 'Horizontal') {
                if (View.sinumerikView.singleLineDebugData.machine.firstCarriage.position == 'Front') {
                    View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes = '1';
                }
            }
            if (View.sinumerikView.singleLineDebugData.machine.subType == 'Vertical') {
                View.sinumerikView.singleLineDebugData.CanvasAxes.axes[0] = 'X';
                View.sinumerikView.singleLineDebugData.CanvasAxes.axes[1] = 'Z';
                if (View.sinumerikView.singleLineDebugData.machine.firstCarriage.position == 'Rear') {
                    View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes = '0';
                }
            }
        }
    }
    if (View.sinumerikView.singleLineDebugData.plane == 'XY') {
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[0] = 'X';
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[1] = 'Y';
    }
    if (View.sinumerikView.singleLineDebugData.plane == 'YZ') {
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[1] = 'Z';
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[0] = 'Y';
        // View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes = '0';
    }
}

function switchRenderer() {
    const data = View.sinumerikView.singleLineDebugData;
    data.useWebGL = !data.useWebGL;
    localStorage.setItem('sinumerik-sld-renderer', data.useWebGL ? 'webgl' : 'canvas');

    const [canvasOpt, webglOpt] = View.sinumerikView.rendererToggleButton.children;
    canvasOpt.classList.toggle('sinumerikSLDRendererOption--active', !data.useWebGL);
    webglOpt.classList.toggle('sinumerikSLDRendererOption--active', data.useWebGL);

    const mainWindow = View.sinumerikView.singleLineDebugMainWindow;
    const canvas2D = View.sinumerikView.singleLineDebugCanvas;

    if (data.useWebGL) {
        // Ensure data.canvasRange/canvasCentrPoint are real numbers — they
        // start as {} from generateSLDComponents and only get populated
        // when Canvas 2D path runs canvasRange(). Without this the WebGL
        // camera frustum is NaN and nothing renders on first switch.
        if (typeof data.canvasRange !== 'number' || !data.canvasCentrPoint) {
            canvasRange();
        }
        if (mainWindow.contains(canvas2D)) {
            mainWindow.removeChild(canvas2D);
        }
        init2DRenderer(mainWindow);
        draw2D();
    } else {
        destroy2DRenderer();
        if (!mainWindow.contains(canvas2D)) {
            mainWindow.insertBefore(canvas2D, mainWindow.firstChild);
        }
        canvasRange();
    }
}

function canvasRange(event) {
    const Editor = _getSldEditor();
    if (!Editor) return;
    const filename = normalizeFileName(Editor.getPath());

    if (event == '' || event == undefined) {
        View.sinumerikView.singleLineDebugData.canvasCentrPoint = [0, 0];
        View.sinumerikView.singleLineDebugData.canvasRange = View.sinumerikView.singleLineDebugCanvas.width;
        const savedPosition = View.sinumerikView.singleLineDebugData.canvasPositions.find(el => el.filename === filename)
        if (savedPosition) {
            View.sinumerikView.singleLineDebugData.canvasCentrPoint = savedPosition.centerPoint
            View.sinumerikView.singleLineDebugData.canvasRange = savedPosition.range
        } else {
            View.sinumerikView.singleLineDebugData.canvasPositions.push(
                {
                    filename,
                    centerPoint: View.sinumerikView.singleLineDebugData.canvasCentrPoint,
                    range: View.sinumerikView.singleLineDebugData.canvasRange
                }
            )
        }
    }

    if (event === 'resetPosition') {
        View.sinumerikView.singleLineDebugData.canvasCentrPoint = [0, 0];
        View.sinumerikView.singleLineDebugData.canvasRange = View.sinumerikView.singleLineDebugCanvas.width;
    }

    View.sinumerikView.singleLineDebugData.canvasHeightFactor = View.sinumerikView.singleLineDebugCanvas.height / View.sinumerikView.singleLineDebugCanvas.width;

    const scaleMoveFactor = Number((View.sinumerikView.singleLineDebugData.canvasRange / 20).toPrecision(1));


    if (event === 'scaleMinusButtonClick') {
        View.sinumerikView.singleLineDebugData.canvasRange = Math.min(
            View.sinumerikView.singleLineDebugData.canvasRange + scaleMoveFactor,
            CANVAS_RANGE_MAX
        );
    }

    if (event === 'scalePlusButtonClick') {
        View.sinumerikView.singleLineDebugData.canvasRange = Math.max(
            View.sinumerikView.singleLineDebugData.canvasRange - scaleMoveFactor,
            CANVAS_RANGE_MIN
        );
    }

    if (event === ('moveLeftButtonClick')) {
        View.sinumerikView.singleLineDebugData.canvasCentrPoint[0] -= scaleMoveFactor;
    }

    if (event === ('moveRightButtonClick')) {
        View.sinumerikView.singleLineDebugData.canvasCentrPoint[0] += scaleMoveFactor;
    }

    if (event === ('moveDownButtonClick')) {
        View.sinumerikView.singleLineDebugData.canvasCentrPoint[1] += scaleMoveFactor;
    }

    if (event === ('moveUpButtonClick')) {
        View.sinumerikView.singleLineDebugData.canvasCentrPoint[1] -= scaleMoveFactor;
    }

    const position = View.sinumerikView.singleLineDebugData.canvasPositions.find(el => el.filename === filename)
    position.centerPoint = View.sinumerikView.singleLineDebugData.canvasCentrPoint
    position.range = View.sinumerikView.singleLineDebugData.canvasRange

    transformByRange();
    changeCanvas();
}

export function transformByRange() {
    View.sinumerikView.singleLineDebugData.canvasTransform.scale = (View.sinumerikView.singleLineDebugCanvas.width / View.sinumerikView.singleLineDebugData.canvasRange);
    View.sinumerikView.singleLineDebugData.canvasTransform.a = View.sinumerikView.singleLineDebugData.canvasTransform.scale;
    View.sinumerikView.singleLineDebugData.canvasTransform.b = 0;
    View.sinumerikView.singleLineDebugData.canvasTransform.c = 0;
    View.sinumerikView.singleLineDebugData.canvasTransform.d = View.sinumerikView.singleLineDebugData.canvasTransform.scale;
    View.sinumerikView.singleLineDebugData.canvasTransform.e = (View.sinumerikView.singleLineDebugData.canvasRange / 2 - View.sinumerikView.singleLineDebugData.canvasCentrPoint[0]) * View.sinumerikView.singleLineDebugData.canvasTransform.scale;
    View.sinumerikView.singleLineDebugData.canvasTransform.f = (View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor / 2 - View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]) * View.sinumerikView.singleLineDebugData.canvasTransform.scale;
}

let _sldMainDecoration = null
let _sldSubDecoration  = null

function highlightTraceState() {
    const view = View.sinumerikView
    return {
        slowDebug: view.singleLineDebugInfoDiv?.slowDebugCheck?.checked,
        cursorWatch: !!_decorationDisposables,
        mainMarker: _sldMainDecoration?.marker.id ?? null,
        subMarker: _sldSubDecoration?.marker.id ?? null,
        drawn: view.parseData?.drawnElementsNums,
        total: view.parseData?.elements?.length,
    }
}

function _destroySldDecorations() {
    _sldMainDecoration?.marker?.destroy(); _sldMainDecoration = null
    _sldSubDecoration?.marker?.destroy();  _sldSubDecoration  = null
    _stopDecorationCursorWatch()
}

// Highlight the active slow-debug line in the editor(s) using a marker
// decoration so the user's cursor is not disturbed.
function _sldScrollToElement(el, scroll = true) {
    // Ahead of both early returns below, and taking nothing from the argument:
    // this is the one function every place that moves the drawn count passes
    // through — each piece of a run, a drag of the progress bar, the end of a
    // run — and in all of them the count is already updated by the time it is
    // called. `_skipSldScroll` suppresses the editor decoration, not the
    // readout, and a message piece leaves the position where it was, which the
    // panel works out for itself.
    updateSldDockPanel()

    if (_skipSldScroll) return
    if (!el || el.type === 'msg' || el.type === 'pause') return
    _destroySldDecorations()

    const mainRow = el.mainRow ?? el.row
    const mainEditor = _getSldEditor()
    if (mainEditor) {
        const marker = mainEditor.markBufferRange([[mainRow, 0], [mainRow, Infinity]], {invalidate: 'never'})
        mainEditor.decorateMarker(marker, {type: 'line',        class: 'sld-active-line'})
        mainEditor.decorateMarker(marker, {type: 'line-number', class: 'sld-active-line'})
        _sldMainDecoration = {marker, editor: mainEditor}
        watchSldHighlightEdits(mainEditor, highlightTraceState)
        if (scroll) mainEditor.scrollToBufferPosition([mainRow, 0], {center: true})
    }

    if (el.mainRow !== undefined && el.sourceFile) {
        let subPath = el.sourceFile
        if (subPath[0] !== '/' && subPath[1] !== ':') {
            const baseName = subPath.replace(/(_r)+$/, '')
            const sub = (View.sinumerikView.parseData?.subroutines ?? [])
                .find(s => s.path.slice(s.path.lastIndexOf('/') + 1)
                    .replace('.', '_').toUpperCase() === baseName)
            if (sub) subPath = sub.path
        }
        const subEditor = atom.workspace.getTextEditors().find(e => e.getPath() === subPath)
        if (subEditor) {
            const marker = subEditor.markBufferRange([[el.row, 0], [el.row, Infinity]], {invalidate: 'never'})
            subEditor.decorateMarker(marker, {type: 'line',        class: 'sld-active-line'})
            subEditor.decorateMarker(marker, {type: 'line-number', class: 'sld-active-line'})
            _sldSubDecoration = {marker, editor: subEditor}
            watchSldHighlightEdits(subEditor, highlightTraceState)
            if (scroll) subEditor.scrollToBufferPosition([el.row, 0], {center: true})
        }
    }
}

// What a `msg` element does, for all three animation loops.
//
// In slow debug the message hangs: no button, no pause, and it stands until the
// program replaces it or takes it down with an empty `MSG()`. At pause level 3
// and up the run also stops on it and offers Continue, which lets the run go
// without erasing the message. Outside slow debug nothing changes — the message
// is modal and is clicked away, as it always was.
//
// Returns 1 if the run is to pause on this element, 0 otherwise, so the loops
// keep using it the way they used their old inline condition.
function _showMsgElement(el, slowDebug, level) {
    if (slowDebug) {
        sticky_msg(el.value)
        return (level >= 3 && sticky_hold()) ? 1 : 0
    }
    if (level >= 3) {
        msg_div(el)
        return 1
    }
    return 0
}

// Put the hanging message back where the position says it should be.
//
// Called from `changeCanvas`, which is the one road every reposition takes:
// scrubbing the progress bar, the arrow keys, resuming, a resize, switching
// renderer, a Redraw. That is what makes a rewind restore the message that was
// in force there — and what takes the row down when slow debug is switched off,
// since the message belongs to the run.
//
// The last answer is cached against the element array and the index: Canvas 2D
// pan and zoom call `changeCanvas` on every tick without moving the position,
// and the walk back is otherwise the length of the program when it holds no MSG
// at all.
let _stickyMsgCache = {elements: null, idx: -1}

function _syncStickyMsg() {
    const infoDiv = View.sinumerikView.singleLineDebugInfoDiv
    const slowDebug = !!infoDiv?.slowDebugCheck?.checked
    const level = infoDiv?.pauseCheck?.level ?? 0

    if (!slowDebug) {
        _stickyMsgCache = {elements: null, idx: -1}
        // The hanging row belongs to slow debug and to nothing else.
        sticky_msg('')

        // With the pause switch at 0 as well, none of the three loops shows
        // anything — their outer condition is `slow debug || level > 0` — so a
        // modal row standing here is a leftover from an earlier run: an M0
        // never clicked away, or a message from before the switch was turned
        // down. A redraw takes it down instead of leaving it over the graphics,
        // where it would also hold the next run that does start.
        //
        // The switch alone is not enough to decide this: M0 is modal in slow
        // debug at level 0 too, so the row is only touched when both are off.
        if (level === 0) msg_div({})
        return
    }

    if (msgPauseHeld()) {
        // While the run is held, what is on screen is the truth and the
        // position is not: the index still points AT the element that stopped
        // the run, and a message standing there has not been counted as drawn.
        // Re-deriving here would put the PREVIOUS message up and, because the
        // text changed, let the hold go with it.
        //
        // Scrubbing is the one reposition that outranks a pause — the user is
        // deliberately moving away from it, so the rows come down and the
        // position speaks again.
        if (!View.sinumerikView.singleLineDebugData?.progressBarDebug) return
        clear_msgs()
    }

    const elements = View.sinumerikView.parseData?.elements ?? []
    const idx = View.sinumerikView.parseData?.drawnElementsNums ?? 0
    if (_stickyMsgCache.elements === elements && _stickyMsgCache.idx === idx) return

    _stickyMsgCache = {elements, idx}
    sticky_msg(stickyMsgAt(elements, idx))
}

// Mark the position as already shown, without showing anything.
//
// Used by the end of a run, which takes the message down: the row is removed
// directly, and this keeps the next `_syncStickyMsg` from deriving the last
// message of the program from the position and putting it straight back.
function _noteStickyMsgCleared() {
    _stickyMsgCache = {
        elements: View.sinumerikView.parseData?.elements ?? [],
        idx: View.sinumerikView.parseData?.drawnElementsNums ?? 0,
    }
}

// Build the animation piece list, once per run, and remember which program
// block each piece came from.
//
// All three renderers show the same pieces; the material trace, which runs on
// whole blocks, reads the mapping (`parseData.elementFrames` /
// `.elementFracs`). Built only at the start of a run — resuming after a pause
// keeps the list it already has.
function _buildSlowDebugElements() {
    const pd = View.sinumerikView.parseData
    const rawCanvas = pd?.canvas ?? []

    if (View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked) {
        if (!pd.elementFrames) {
            const {elements, frameOf, endFracOf} = buildAnimationPieces(rawCanvas, pd.auxAxes ?? [])
            pd.elements = elements
            pd.elementFrames = frameOf
            pd.elementFracs = endFracOf
        }
    } else if (!pd.drawnElementsNums) {
        pd.elements = rawCanvas
        pd.elementFrames = null
        pd.elementFracs = null
    }

    return pd.elements ?? rawCanvas
}

function _webGLSlowDebug() {
    clearTimeout(ctx_timeout)

    const elements = _buildSlowDebugElements()
    const progress = View.sinumerikView.singleLineDebugFootProgressBar.querySelector('progress')
    progress.max   = elements.length
    progress.value = View.sinumerikView.parseData.drawnElementsNums ?? 0

    stepMaterialTrace(View.sinumerikView.parseData.drawnElementsNums ?? 0)
    draw2DUpTo(View.sinumerikView.parseData.drawnElementsNums ?? 0, elements)
    _sldScrollToElement(elements[(View.sinumerikView.parseData.drawnElementsNums ?? 1) - 1])

    if (View.sinumerikView.singleLineDebugData.progressBarDebug) return
    if (!elements.length) return

    _startAnimSubscriptions()

    let idx     = View.sinumerikView.parseData.drawnElementsNums ?? 0
    let pause   = 0
    let timeout = 5
    const timeout_K = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked ? 1 : 0

    ctx_timeout = setTimeout(function step() {
        if (idx >= elements.length) return

        // Held by the play/pause button: keep the timer alive and come back, so
        // resuming costs nothing and the element being held on stays drawn.
        if (_slowDebugPaused) {
            ctx_timeout = setTimeout(step, SLOW_DEBUG_HOLD_POLL)
            return
        }

        const el = elements[idx]

        if (pause !== 1) {
            if (View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked ||
                View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level > 0) {
                const level = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level
                const slowDebug = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked
                if (el.type === 'msg') { pause = _showMsgElement(el, slowDebug, level) }
                if (el.type === 'pause') {
                    if (el.value === 'M0' || (el.value === 'M1' && level > 1)) { msg_div(el); pause = 1 }
                    if (el.value === 'The end' &&
                        !View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked &&
                        level === 4) {
                        el.value = el.programName + '. The end.'
                        msg_div(el)
                        pause = 1
                    }
                }
            }

            if (!pause) {
                idx++
                View.sinumerikView.parseData.drawnElementsNums = idx
                // The bar reads the position, and is not counted up by the
                // tick: while the run is held on a message the tick repeats
                // every 200 ms without drawing anything, and the bar used to
                // creep along with a tool that was standing still.
                progress.value = idx
                updateSlowDebugTime()

                timeout = timeout_K * (el.type === 'G0' ? 5 : 100)
                if (timeout > 0 && el.type === 'G1') {
                    const len = Math.sqrt(['X', 'Y', 'Z'].reduce(
                        (sum, ax) => sum + ((el[ax] - el[`${ax}_start`]) ** 2), 0
                    ))
                    timeout = len < 0.3 ? 0
                        : timeout * slowDebugSpeedMult() * len
                }

                stepMaterialTrace(idx)
                draw2DUpTo(idx, elements)
                _sldScrollToElement(el)
            }
        } else {
            timeout = 200
            if (!msgPauseHeld()) {
                pause = 0
                idx++
                View.sinumerikView.parseData.drawnElementsNums = idx
                progress.value = idx
                updateSlowDebugTime()
                _sldScrollToElement(elements[idx - 1])
            }
        }

        if (idx < elements.length && !(idx === elements.length - 1 && pause)) {
            ctx_timeout = setTimeout(step, timeout)
        } else if (idx >= elements.length) {
            _stopAnimSubscriptions()
            _slowDebugFinished(true)
        }
    }, timeout)
}

function _3DSlowDebug() {
    clearTimeout(ctx_timeout)

    const elements = _buildSlowDebugElements()
    const progress = View.sinumerikView.singleLineDebugFootProgressBar.querySelector('progress')
    progress.max   = elements.length
    progress.value = View.sinumerikView.parseData.drawnElementsNums ?? 0

    draw3DScene(View.sinumerikView.parseData.drawnElementsNums ?? 0, elements)
    _sldScrollToElement(elements[(View.sinumerikView.parseData.drawnElementsNums ?? 1) - 1])

    if (View.sinumerikView.singleLineDebugData.progressBarDebug) return
    if (!elements.length) return

    _startAnimSubscriptions()

    let idx     = View.sinumerikView.parseData.drawnElementsNums ?? 0
    let pause   = 0
    let timeout = 5
    const timeout_K = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked ? 1 : 0

    ctx_timeout = setTimeout(function step() {
        if (idx >= elements.length) return

        // Held by the play/pause button: keep the timer alive and come back, so
        // resuming costs nothing and the element being held on stays drawn.
        if (_slowDebugPaused) {
            ctx_timeout = setTimeout(step, SLOW_DEBUG_HOLD_POLL)
            return
        }

        const el = elements[idx]

        if (pause !== 1) {
            if (View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked ||
                View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level > 0) {
                const level = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level
                const slowDebug = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked
                if (el.type === 'msg') { pause = _showMsgElement(el, slowDebug, level) }
                if (el.type === 'pause') {
                    if (el.value === 'M0' || (el.value === 'M1' && level > 1)) { msg_div(el); pause = 1 }
                    if (el.value === 'The end' &&
                        !View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked &&
                        level === 4) {
                        el.value = el.programName + '. The end.'
                        msg_div(el)
                        pause = 1
                    }
                }
            }

            if (!pause) {
                idx++
                View.sinumerikView.parseData.drawnElementsNums = idx
                // The bar reads the position, and is not counted up by the
                // tick: while the run is held on a message the tick repeats
                // every 200 ms without drawing anything, and the bar used to
                // creep along with a tool that was standing still.
                progress.value = idx
                updateSlowDebugTime()

                timeout = timeout_K * (el.type === 'G0' ? 5 : 100)
                if (timeout > 0 && el.type === 'G1') {
                    const len = Math.sqrt(['X', 'Y', 'Z'].reduce(
                        (sum, ax) => sum + ((el[ax] - el[`${ax}_start`]) ** 2), 0
                    ))
                    timeout = len < 0.3 ? 0
                        : timeout * slowDebugSpeedMult() * len
                }

                draw3DScene(idx, elements)
                _sldScrollToElement(el)
            }
        } else {
            timeout = 200
            if (!msgPauseHeld()) {
                pause = 0
                idx++
                View.sinumerikView.parseData.drawnElementsNums = idx
                progress.value = idx
                updateSlowDebugTime()
                _sldScrollToElement(elements[idx - 1])
            }
        }

        if (idx < elements.length && !(idx === elements.length - 1 && pause)) {
            ctx_timeout = setTimeout(step, timeout)
        } else if (idx >= elements.length) {
            _stopAnimSubscriptions()
            _slowDebugFinished(true)
        }
    }, timeout)
}

// Advance the material trace one frame, then mirror any damage into Details.
//
// Driven from here rather than from the renderer. The trace is a model: tying it
// to drawing meant it stopped while Details was open — opening Details destroys
// the WebGL renderer — and then had to be replayed from the blank when the panel
// closed, which on a long program is seconds of frozen UI.
//
// Called with the frame's element array while slow debug runs, and bare from
// `changeCanvas`, where its only job is to drop the grid once the box is
// unticked so the next run starts clean rather than resuming this one.
function stepMaterialTrace(pieceLimit) {
    // Escape hatch, settable from the console:
    //   atom.packages.getActivePackage('sinumerik-highlight')
    //       .mainModule.materialTraceOff = true
    //
    // It lives on the package module rather than on `singleLineDebugData`,
    // which only comes into being when the SLD panel is first built — so right
    // after a reload, when one most wants to switch something off, that object
    // does not exist yet.
    //
    // The trace is the one part of a frame whose cost scales with the tool
    // outline, so being able to take it out of the picture is what tells a slow
    // frame from a slow trace without guessing.
    if (View.materialTraceOff || !View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) {
        stopTraceCatchUp();
        setPartialFrame(null);
        resetMaterialTrace();
        updateMaterialTraceDetails();
        return;
    }

    const parseData = View.sinumerikView.parseData;
    const frames = parseData?.canvas;
    if (!frames?.length || !Number.isFinite(pieceLimit)) {
        updateMaterialTraceDetails();
        return;
    }

    // The trace runs on program blocks, the animation on pieces of them. A
    // block counts as applied only once its last piece has been drawn; the one
    // being drawn is shown by `setPartialFrame` instead, which paints without
    // writing anything down.
    //
    // Blocks, not pieces, because a piece of a block is not a smaller block:
    // under G41/G42 the reference point takes the correction up across the whole
    // block, so applying pieces ramped it from zero inside every piece — a
    // sawtooth up to the nose radius, and a false gouge wherever it met the
    // contour. It is also two to six times less work on a long move, and it
    // makes "in N block(s)" and the collision give-up count blocks again.
    const pieces = parseData.elements ?? frames;
    const frameOf = parseData.elementFrames?.length === pieces.length
        ? parseData.elementFrames
        : null;
    const {limit, partial} = traceFrameTarget(
        frameOf, parseData.elementFracs, Math.min(pieceLimit, pieces.length), frames.length);

    setPartialFrame(partial);
    traceTarget = {elements: frames, limit};
    runTraceChunk(false);
}

// How long one go at the trace may take. Short enough that the window stays
// answerable during a long jump, long enough that catching up does not take all
// day.
const MATERIAL_TRACE_FRAME_MS = 40;

// How often the picture is rebuilt while catching up. Redrawing after every
// chunk meant rebuilding the whole scene eighty times for one jump, which cost
// more than the tracing it was showing; a few times a second is enough to watch
// it fill in.
const MATERIAL_TRACE_REDRAW_MS = 250;

let traceTarget = null;
let traceTimer = null;
let traceRedrawnAt = 0;

function stopTraceCatchUp() {
    clearTimeout(traceTimer);
    traceTimer = null;
    traceTarget = null;
}

// Advance the trace as far as one frame's budget allows, then book another tick
// if it still owes blocks.
//
// `fromTimer` separates the two callers: a frame of the debug loop draws itself
// anyway, so it must not draw again here, while the catch-up ticks have nobody
// else to do it for them.
function runTraceChunk(fromTimer) {
    if (!traceTarget) return;
    const {elements, limit} = traceTarget;

    const before = materialTraceState()?.appliedUpTo ?? 0;
    advanceMaterialTrace(elements, limit, {msBudget: MATERIAL_TRACE_FRAME_MS, includeFinishedPart: true,
        adaptive: !!View.sinumerikView.singleLineDebugData?.adaptiveGrid});
    const after = materialTraceState()?.appliedUpTo ?? 0;
    updateMaterialTraceDetails();

    const owed = materialTraceOwed(Math.min(limit, elements.length));

    // No progress means something is refusing the work — stop rather than book
    // ticks forever.
    if (owed <= 0 || after === before) {
        traceTarget = null;
        if (fromTimer) redrawTraceOnly();
        return;
    }

    if (fromTimer && Date.now() - traceRedrawnAt > MATERIAL_TRACE_REDRAW_MS) {
        traceRedrawnAt = Date.now();
        redrawTraceOnly();
    }

    clearTimeout(traceTimer);
    traceTimer = setTimeout(() => {
        traceTimer = null;
        runTraceChunk(true);
    }, 0);
}

// Rebuild the picture without going through `changeCanvas`, which would step the
// trace again and re-extract the shapes for nothing.
function redrawTraceOnly() {
    if (!is2DRendererActive()) return;
    const parseData = View.sinumerikView.parseData;
    draw2DUpTo(parseData.drawnElementsNums ?? 0, parseData.elements ?? parseData.canvas ?? []);
}

// Collisions and gouges, into the Details panel.
//
// Details rather than the foot: the foot has a fixed share of the panel height
// and clips what does not fit, so anything added there has to displace something
// else. Details is its own scrollable panel and costs the layout nothing.
//
// Called from `changeCanvas` before the renderer fork, so it reflects whatever
// the last frame computed whichever renderer drew it. Silent when nothing was
// hit — only damage is worth a line.
function updateMaterialTraceDetails() {
    const details = View.sinumerikView.singleLineDebugStringParseDetailsDiv;
    if (!details) return;

    if (!details.traceDamage) {
        details.traceDamage = document.createElement('div');
        details.traceDamage.className = 'sinumerikSLDTraceDamage';
    }

    // Runs on every animation frame, so it does nothing when nothing changed.
    const text = describeMaterialTrace().join('\n');
    if (details.traceDamageText === text) return;
    details.traceDamageText = text;

    // The line under the canvas carries the headline, so damage is visible
    // without opening this panel at all.
    updateSldStatusLine();

    details.traceDamage.innerText = text;
    details.traceDamage.classList.toggle('sinumerikSLDTraceDamage--hidden', !text);

    // Re-appended each time: `parseDataErrorsDisplay` removes and re-adds the
    // error block on every parse, which would otherwise leave the two in
    // whichever order the last update happened to produce.
    details.appendChild(details.traceDamage);
}

function extractBlankAndContour() {
    const parseData = View.sinumerikView.parseData;
    if (!parseData?.canvas?.length) return;

    const extract = (kind) => {
        if (parseData.canvas[0]?.[kind] === undefined) return;
        // The extraction itself lives in utils: the IPS pre-pass does the same
        // thing to a program it is only measuring, and must not come through
        // here — the panel sync at the end of this function is not its business.
        const result = extractFlaggedShape(parseData.canvas, kind);
        parseData[kind] = result;
        if (kind === 'blank')   blank   = result;
        if (kind === 'contour') contour = result;
    };

    extract('blank');
    extract('contour');
    syncContourEditShapes();
}

// Mirror parseData.blank/contour into contourEditData so the contourEdit tab
// can render shapes regardless of which SLD renderer (Canvas 2D / WebGL / 3D)
// is active. Previously this lived inside displayCanvasElements (Canvas 2D
// only), so switching to contourEdit from WebGL showed an empty canvas.
function syncContourEditShapes() {
    if (!View.sinumerikView.contourEditData) return;
    const toShape = (el) => ({
        start: {X: el.X_start, Y: el.Y_start, Z: el.Z_start},
        end:   {X: el.X,       Y: el.Y,       Z: el.Z},
    });
    const parseData = View.sinumerikView.parseData;
    if (parseData?.blank?.length) {
        View.sinumerikView.contourEditData.blank = parseData.blank.map(toShape);
    }
    if (parseData?.contour?.length) {
        View.sinumerikView.contourEditData.contour = parseData.contour.map(toShape);
    }
}

export function changeCanvas() {
    // A re-parse triggered by drawChanges() clears parseData.canvas
    // synchronously and rebuilds it across an awaited, multi-tick parse.
    // Canvas 2D pan/zoom calls this directly from raw mousemove/wheel
    // handlers with no awareness of that — skip the redraw and keep showing
    // the last complete frame until changeCanvasPrimitives fires the real one.
    if (isReparsing()) return

    // Pull blank / contour out of parseData.canvas before either renderer
    // touches it. The original Canvas-2D-only extraction lived inside
    // displayCanvasElements and mutated parseData.canvas with .shift() —
    // when WebGL renders first, that path is skipped and blank/contour
    // segments are drawn as a regular trajectory.
    extractBlankAndContour();
    if (View.sinumerikView.parseData?.canvas && View.sinumerikView.singleLineDebugInfoDiv?.slowDebugCheck?.checked) {
        _buildSlowDebugElements();
        updateSlowDebugTime();
    }
    stepMaterialTrace();
    _syncStickyMsg();

    // The Details panel takes the main window's place, and both renderers were
    // torn down to make room for it. Without this guard the useWebGL lazy-init
    // below sees no active renderer and builds a fresh one straight over the
    // open panel — so Details appears not to open at all. Worse than the 3D case
    // it mirrors: every repeat leaks another WebGL context, and a browser only
    // grants a handful before the renderer stalls for good.
    //
    // The trace is still stepped above, so the panel keeps updating while it is
    // open.
    if (View.sinumerikView.singleLineDebugStringParseDetailsDiv?.parentElement) return;

    // If the 3D view is active, neither 2D path should draw. Crucially,
    // resizePanel() calls changeCanvas() after select3DView() destroyed the
    // WebGL renderer; without this guard the useWebGL lazy-init below would
    // recreate the WebGL renderer right on top of the 3D canvas.
    if (View.sinumerikView.singleLineDebugThree) {
        // Drive the 3D slow-debug loop from here so the progress bar's
        // changeCanvas() calls (scrubbing / resume / resize) work the same as
        // for the 2D renderers. _3DSlowDebug respects progressBarDebug and
        // drawnElementsNums, so it is safe to call from any of these contexts.
        const infoDiv = View.sinumerikView.singleLineDebugInfoDiv
        const slowOrPause = infoDiv?.slowDebugCheck?.checked || infoDiv?.pauseCheck?.level > 0
        if (slowOrPause || View.sinumerikView.singleLineDebugData?.progressBarDebug) {
            _3DSlowDebug()
        } else {
            draw3DScene(Infinity)
        }
        return
    }

    if (View.sinumerikView.singleLineDebugData?.useWebGL) {
        // First-time activation (useWebGL persisted in localStorage but the
        // renderer was never inited because generateSLDComponents always
        // creates the Canvas 2D element). Lazy-init here.
        if (!is2DRendererActive()) {
            const mainWindow = View.sinumerikView.singleLineDebugMainWindow;
            const canvas2D = View.sinumerikView.singleLineDebugCanvas;
            if (mainWindow.contains(canvas2D)) {
                mainWindow.removeChild(canvas2D);
            }
            init2DRenderer(mainWindow);
        }
        const slowDebug  = View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked;
        const pauseLevel = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level;
        if (slowDebug || pauseLevel > 0) {
            _webGLSlowDebug();
        } else {
            draw2D();
        }
        return;
    }

    const ctx = View.sinumerikView.singleLineDebugCanvas.getContext("2d");

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, View.sinumerikView.singleLineDebugCanvas.width, View.sinumerikView.singleLineDebugCanvas.height);


    ctx.setTransform(View.sinumerikView.singleLineDebugData.canvasTransform.a,
        View.sinumerikView.singleLineDebugData.canvasTransform.b,
        View.sinumerikView.singleLineDebugData.canvasTransform.c,
        View.sinumerikView.singleLineDebugData.canvasTransform.d,
        View.sinumerikView.singleLineDebugData.canvasTransform.e,
        View.sinumerikView.singleLineDebugData.canvasTransform.f);

    // ctx.fillStyle = 'MediumVioletRed';
    // ctx.fillRect(100,100,100,100);
    //
    // ctx.fillStyle = 'DarkTurquoise';
    // ctx.fillRect(100,0,100,100);
    //
    // ctx.fillStyle = 'YellowGreen';
    // ctx.fillRect(0,0,100,100);
    //
    // ctx.fillStyle = 'red';
    // ctx.beginPath();
    // ctx.arc(0, 0, 50, 0, 270, 0);
    // ctx.fill();

    displayCanvasElements(ctx);

    drawAxes(ctx);

}

function displayCanvasElements(ctx) {

    clearTimeout(ctx_timeout);

    //TODO сделать отрисовку вершины инструмента при включенном slow debug

    if (!View.sinumerikView.parseData.canvas.length &&
        !View.sinumerikView.parseData.blank?.length &&
        !View.sinumerikView.parseData.contour?.length) {
        return
    }

    // blank/contour are already extracted from parseData.canvas by
    // extractBlankAndContour() in changeCanvas(); sync the module-level
    // refs so save_blank()/save_contour() can still clear them later.
    blank   = View.sinumerikView.parseData.blank   ?? blank;
    contour = View.sinumerikView.parseData.contour ?? contour;

    const axes = View.sinumerikView.singleLineDebugData.CanvasAxes.axes;
    const factor = [1, -1];
    if (View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes) {
        factor[View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes] *= -1;
    }
    // View.sinumerikView.singleLineDebugData.CanvasAxes.axes[0] = 'Z';
    // View.sinumerikView.singleLineDebugData.CanvasAxes.axes[1] = 'Y';
    // View.sinumerikView.singleLineDebugData.CanvasAxes.reverseAxes = '0';

    if (blank.length) {
        ctx_draw_fill(blank, 'blank')
    }
    if (contour.length) {
        ctx_draw_fill(contour, 'contour')
    }

    if (!View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked && View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level === 0) {
        View.sinumerikView.parseData.canvas.forEach(function (element) {
            ctx_draw(element);
        });
    } else {
        const axes_names = ['X', 'Y', 'Z'];
        let array_of_little_elements = [];

        _buildSlowDebugElements()

        const progress = View.sinumerikView.singleLineDebugFootProgressBar.querySelector('progress')
        progress.max = View.sinumerikView.parseData.elements.length

        if (View.sinumerikView.parseData.drawnElementsNums) {
            progress.value = View.sinumerikView.parseData.drawnElementsNums
            View.sinumerikView.parseData.elements.slice
            (0, View.sinumerikView.parseData.drawnElementsNums)
                .forEach(el => ctx_draw(el, false))
        } else {
            progress.value = 0
        }

        array_of_little_elements = View.sinumerikView.parseData.elements.slice(View.sinumerikView.parseData.drawnElementsNums)

        let idx = 0;
        let timeout = 5;
        let pause = 0;
        let timeout_K = 1;
        if (!View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked) {
            timeout_K = 0;
        }

        _sldScrollToElement(View.sinumerikView.parseData.elements[(View.sinumerikView.parseData.drawnElementsNums ?? 1) - 1])

        if (!View.sinumerikView.singleLineDebugData.progressBarDebug) {
            _startAnimSubscriptions()
            ctx_timeout = setTimeout(function draw() {
                if (array_of_little_elements.length === 0) {
                    return
                }
                // See the WebGL loop: a hold idles here rather than cancelling
                // the timer.
                if (_slowDebugPaused) {
                    ctx_timeout = setTimeout(draw, SLOW_DEBUG_HOLD_POLL)
                    return
                }
                if (pause !== 1) {
                    const el = array_of_little_elements[idx]
                    pause = ctx_draw(el, true);

                    timeout = timeout_K * (el.type == 'G0' ? 5 : 100);

                    //region decrease timeouf for too small G1 elements

                    if (timeout > 0 && el.type == 'G1') {
                        let axes = ['X', 'Y', 'Z']
                        let length_of_little_element = Math.sqrt(axes.reduce(
                            (total, axis) => total + ((el[axis] - el[`${axis}_start`]) ** 2), 0
                        ))
                        if (length_of_little_element < 0.3) {
                            timeout = 0
                        } else {
                            timeout *= slowDebugSpeedMult() * length_of_little_element
                        }
                    }
                    //endregion

                    if (!pause) {
                        idx++;
                        // `?? 0` rather than `++`: on the first tick of a run the
                        // count can still be unset, and `undefined++` would make it
                        // NaN — which no `?? 0` downstream catches.
                        View.sinumerikView.parseData.drawnElementsNums =
                            (View.sinumerikView.parseData.drawnElementsNums ?? 0) + 1
                        // See the WebGL loop: the bar reads the position, so a
                        // pause polling every 200 ms cannot move it.
                        progress.value = View.sinumerikView.parseData.drawnElementsNums
                        updateSlowDebugTime()
                        _sldScrollToElement(el)
                    }
                } else {
                    timeout = 200;
                    if (!msgPauseHeld()) {
                        pause = 0;
                        idx++
                        // `?? 0` rather than `++`: on the first tick of a run the
                        // count can still be unset, and `undefined++` would make it
                        // NaN — which no `?? 0` downstream catches.
                        View.sinumerikView.parseData.drawnElementsNums =
                            (View.sinumerikView.parseData.drawnElementsNums ?? 0) + 1
                        progress.value = View.sinumerikView.parseData.drawnElementsNums
                        updateSlowDebugTime()
                        _sldScrollToElement(array_of_little_elements[idx - 1])
                    }
                }
                if (idx < array_of_little_elements.length && !(idx === array_of_little_elements.length - 1 && pause)) {
                    ctx_timeout = setTimeout(draw, timeout);
                } else if (idx >= array_of_little_elements.length) {
                    _stopAnimSubscriptions()
                    _slowDebugFinished(true)
                }
            }, timeout);
        }
    }

    function ctx_draw(element, msg) {
        if (element === undefined) {
            return
        }
        let pause = 0
        if ((View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked
                || View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level > 0)
            && msg) {
            const level = View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level

            if (element.type === 'msg') {
                pause = _showMsgElement(
                    element,
                    View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked,
                    level
                )
            }

            if (element.type === 'pause') {
                if (element.value === 'M0' ||
                    (element.value === 'M1' && level > 1)) {
                    msg_div(element)
                    pause = 1
                }
                if (element.value === 'The end'
                    && !View.sinumerikView.singleLineDebugInfoDiv.slowDebugCheck.checked
                    && View.sinumerikView.singleLineDebugInfoDiv.pauseCheck.level === 4
                ) {
                    element.value = element.programName + '. The end.'
                    msg_div(element)
                    pause = 1
                }
            }
        }

        const selectionFactor = View.sinumerikView.selection ?
            (View.sinumerikView.selectionContains(element.mainRow ?? element.row) ? 2 : 0.5) : 1

        ctx.beginPath();
        ctx.strokeStyle = canvasElementColor(element.type, element.toolRadiusCompensation);
        ctx.lineWidth = 2 * selectionFactor / View.sinumerikView.singleLineDebugData.canvasTransform.scale
        if (element.type === 'transform') ctx.lineWidth *= 0.7
        ctx.moveTo(factor[0] * element[`${axes[0]}_start`], factor[1] * element[`${axes[1]}_start`])
        // Every element that reaches here is a straight segment, thread blocks
        // included: the two branches this replaces drew the same line.
        //
        // Canvas 2D says nothing about a thread on purpose — it draws none of
        // the trace either (no material, no gouges, no holder strikes), so a
        // colour of its own here would be the only half of the story it could
        // tell. The thread marks and the blue trace are WebGL.
        ctx.lineTo(factor[0] * element[`${axes[0]}`], factor[1] * element[`${axes[1]}`]);
        ctx.stroke();
        return pause;
    }

    function ctx_draw_fill(array, type) {
        ctx.beginPath()
        const css = getComputedStyle(ctx.canvas)
        const blankColor   = css.getPropertyValue('--blank-color').trim()   || 'lightgray'
        const contourColor = css.getPropertyValue('--contour-color').trim() || 'darkgray'
        ctx.fillStyle = (type === 'blank' ? blankColor : contourColor)
        // ctx.lineWidth = 2 / View.sinumerikView.singleLineDebugData.canvasTransform.scale;
        let element = array[0]
        ctx.moveTo(factor[0] * element[`${axes[0]}_start`], factor[1] * element[`${axes[1]}_start`])
        array.forEach(element => {
            ctx.lineTo(factor[0] * element[`${axes[0]}`], factor[1] * element[`${axes[1]}`]);
        })
        ctx.fill();
        return 0;
    }

}

export function canvasElementColor(type, toolRadiusCompensation) {
    if (type === 'G0' || type === 'transform') {
        return 'red';
    } else {
        if (toolRadiusCompensation === 'G40') {
            return 'green'
        }
        if (toolRadiusCompensation === 'G41') {
            return 'greenyellow'
        }
        if (toolRadiusCompensation === 'G42') {
            return 'springgreen'
        }
        if (toolRadiusCompensation === 'AutoInsert') {
            return 'goldenrod'
        }
        if (toolRadiusCompensation === 'offn_loop') {
            return 'lightcyan'
        }
        return 'green';
    }
}

export function drawAxes(ctx) {
    const css = getComputedStyle(ctx.canvas);
    const axesColor     = css.getPropertyValue('--axes-color').trim()      || 'rgba(47, 79, 79, 0.5)';
    const axesTextColor = css.getPropertyValue('--axes-text-color').trim() || 'rgba(47, 79, 79, 0.8)';
    const arrowSide = View.sinumerikView.singleLineDebugData.canvasRange / 40;
    const reverseFactor = [1, -1];
    View.sinumerikView.singleLineDebugData.canvasHeightFactor = View.sinumerikView.singleLineDebugCanvas.height / View.sinumerikView.singleLineDebugCanvas.width;

    const t = View.sinumerikView.singleLineDebugData.canvasTransform;
    const fillText = (text, worldX, worldY) => {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = axesTextColor;
        ctx.font = '16px Verdana';
        ctx.fillText(text, worldX * t.scale + t.e, worldY * t.scale + t.f);
        ctx.restore();
    };

    // var axes = View.sinumerikView.singleLineDebugData.CanvasAxes.axes;
    const factor = [1, -1];

    const reverse = [1, 1];
    if (View.sinumerikView.singleLineDebugData.CanvasAxes.axes.indexOf('X') >= 0 &&
        View.sinumerikView.singleLineDebugData.machine.machineType == 'Lathe') {
        if (View.sinumerikView.singleLineDebugData.machine.subType == 'Horizontal' &&
            View.sinumerikView.singleLineDebugData.machine.firstCarriage.position == 'Front') {
            reverse[View.sinumerikView.singleLineDebugData.CanvasAxes.axes.indexOf('X')] = -1;
        }
        if (View.sinumerikView.singleLineDebugData.machine.subType == 'Vertical' &&
            View.sinumerikView.singleLineDebugData.machine.firstCarriage.position == 'Rear') {
            reverse[View.sinumerikView.singleLineDebugData.CanvasAxes.axes.indexOf('X')] = -1;
        }
    }
    if (View.sinumerikView.parseData.diamon) {
        reverse[View.sinumerikView.singleLineDebugData.CanvasAxes.axes.indexOf('X')] *= 2;
    }

    //Горизонтальная линейка
    ctx.strokeStyle = axesColor;
    ctx.fillStyle = axesColor;
    ctx.beginPath();
    ctx.moveTo(
        -0.49 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
        -0.49 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
    );
    ctx.lineTo(
        0.49 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
        -0.49 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
    );
    ctx.lineWidth = 1 / View.sinumerikView.singleLineDebugData.canvasTransform.scale;
    ctx.stroke();
    fillText(
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[0],
        0.47 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
        -0.48 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
    );

    // Ruler numbers are display-only (canvas.js contourEdit precedent): the tick
    // *spacing* below is picked in mm as before, then rescaled into display-unit
    // mm so "nice" round numbers (1", 0.5", ...) land on ticks in inch mode too —
    // world-space positioning (base_for_scale_pipki etc.) stays in mm throughout.
    const rulerUnitMult = View.sinumerikView.singleLineDebugData.machine.units === 'inch' ? 25.4 : 1;
    const displayRange = View.sinumerikView.singleLineDebugData.canvasRange / rulerUnitMult;
    let scale_length = 1000;
    while (displayRange / scale_length < 10) {
        scale_length /= 10;
    }
    if (displayRange / scale_length > 100) {
        scale_length *= 5;
    }
    if (displayRange / scale_length > 20) {
        scale_length *= 2;
    }
    scale_length *= rulerUnitMult;
    //
    let base_for_scale_pipki = 5 * scale_length * Math.round(View.sinumerikView.singleLineDebugData.canvasCentrPoint[0] / (5 * scale_length));

    //палочки на горизонтальной линейке
    let pipki_num = Math.round(View.sinumerikView.singleLineDebugData.canvasRange / scale_length);
    for (let i = 0; i < pipki_num; i++) {
        let five_factor;
        if (Math.round((base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length) / scale_length) % 5 === 0) {
            fillText(
                (Math.round((base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length) * reverse[0] / rulerUnitMult * 10000) / 10000).toString() + (rulerUnitMult === 25.4 ? '"' : ''),
                base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length,
                -0.465 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
            );
            five_factor = 0.47;
        } else {
            five_factor = 0.48;
        }

        // ctx.fillStyle = axesColor;
        ctx.beginPath();
        ctx.moveTo(
            base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length,
            -0.49 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
        );
        ctx.lineTo(
            base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length,
            -1 * five_factor * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
        );
        ctx.lineWidth = 1 / View.sinumerikView.singleLineDebugData.canvasTransform.scale;
        ctx.stroke();

    }

    //Вертикальная линейка
    // ctx.fillStyle = axesColor;
    ctx.beginPath();
    ctx.moveTo(
        -0.49 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
        -0.49 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
    );
    ctx.lineTo(
        -0.49 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
        0.49 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
    );
    ctx.lineWidth = 1 / View.sinumerikView.singleLineDebugData.canvasTransform.scale;
    ctx.stroke();
    fillText(
        View.sinumerikView.singleLineDebugData.CanvasAxes.axes[1],
        -0.47 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
        0.48 * factor[1] * View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor + View.sinumerikView.singleLineDebugData.canvasCentrPoint[1]
    );

    base_for_scale_pipki = 5 * scale_length * Math.round(View.sinumerikView.singleLineDebugData.canvasCentrPoint[1] / (5 * scale_length));

    //палочки на вертикальной линейке
    pipki_num = Math.round(View.sinumerikView.singleLineDebugData.canvasRange * View.sinumerikView.singleLineDebugData.canvasHeightFactor / scale_length);

    for (let i = 0; i < pipki_num; i++) {
        let five_factor = 0.48;
        if (Math.round((base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length) / scale_length) % 5 === 0) {
            fillText(
                (Math.round((base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length) * factor[1] * reverse[1] / rulerUnitMult * 10000) / 10000).toString() + (rulerUnitMult === 25.4 ? '"' : ''),
                -0.47 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
                base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length
            );
            five_factor = 0.47;
        } else {
            five_factor = 0.48;
        }

        ctx.fillStyle = axesColor;
        ctx.beginPath();
        ctx.moveTo(
            -0.49 * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
            base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length,
        );
        ctx.lineTo(
            -1 * five_factor * factor[0] * View.sinumerikView.singleLineDebugData.canvasRange + View.sinumerikView.singleLineDebugData.canvasCentrPoint[0],
            base_for_scale_pipki + (i - Math.round(pipki_num / 2)) * scale_length,
        );
        ctx.lineWidth = 1 / View.sinumerikView.singleLineDebugData.canvasTransform.scale;
        ctx.stroke();

    }

}

export { _sldScrollToElement as sldScrollToElement, _startDecorationCursorWatch as startDecorationCursorWatch }
