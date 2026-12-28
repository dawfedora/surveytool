"use strict";

// --- GLOBAL STATE ---
const APP_STATE = {
  BOOT: "BOOT",
  EMPTY: "EMPTY",
  ACTIVE: "ACTIVE",
  LIMITED: "LIMITED"
};
let appState = APP_STATE.BOOT;

const SURVEY_PHASE = {
  START: "start",
  FIELD: "field",
  END: "end"
};

const VIEW = {
  LOG: "log",
  NOTES: "notes"
};
let currentView = VIEW.LOG;

const ui = {
  header: {},
  message: {},
  log: {},
  notes: {}
};

const HAMBURGER = "\u2630";
const RIGHT_ARROW = "\u2192";
const UTURN = "\u21AA";

let  STORAGE_TAG = null;


let version = null;
let species = [];
let trailNetwork = {};
let participants = [];
let alsoSeen = [];
let survey = null;
let messageTimeoutId = null;
let pendingStores = [];
let activeChoiceOverlay = null;
let undoCache = null;
let undoTimer = null;
let entryMenuContext = null;
let entryEditorContext = null;
let searchTimer = null;
let refreshing = false;


const UPDATE_CHECK_TIMEOUT_MS = 5000;

const storeNotesLater = flushableDebounce(storeNotes, 1500, pendingStores);
const storeCurrentLogLater = flushableDebounce(storeCurrentLog, 1500, pendingStores);
const storeCompletedLogLater = flushableDebounce(storeCompletedLog, 1500, pendingStores);

document.addEventListener("DOMContentLoaded", init);

// --- APP STARTUP ---
async function init() {

  appState = APP_STATE.BOOT;

  initUI();

  // Validate DOM
  const missing = validateUI(ui);
  if (missing.length) {
    console.error("Missing DOM elements:\n" + missing.join("\n"));
    return;
  }

  // wire the buttons, especially refresh
  initHeader();
  initLogView();
  initNotesView();

  renderControls();
  ui.bootFallback.hidden = true;
  ui.header.panel.hidden = false;

  // Version
  try {
    version = await loadVersion()
    showVersion();
  } catch(e) {
    console.error("Version load failed", e);
    showMessage("Version and config data not available\n");
    setAppState(APP_STATE.LIMITED);
    return;
  }

  STORAGE_TAG = version.storageTag;

  // A deliberate cached reload skips the update check once in this tab.
  const skipUpdateCheckKey = `FoE:survey:${location.pathname}:skipUpdateCheckOnce`;
  const skipUpdateCheck = sessionStorage.getItem(skipUpdateCheckKey) === "true";
  sessionStorage.removeItem(skipUpdateCheckKey);

  if (!skipUpdateCheck) {
    let latest = null;
    try {
      latest = await checkForUpdate();
    } catch (error) {
      console.warn("Startup update check failed", error);
      showMessage("Could not fetch the latest version. Using the cached app.");
    }

    if (latest) {
      const doUpdate = await chooseAction(
        `Newer version ${latest.version} is available.\n\n` +
        "Upgrade now? Requires a reliable internet connection.", [
          { value: true, label: "Upgrade" },
          { value: false, label: "Use current" }
      ]);
      if (doUpdate)
        await refreshApp();
    }
  }

  if (version.branch !== "main") {
    document.title += ` [${version.branch.toUpperCase()}]`;
  }

  // Load datasets
  const ok = await loadLocalData();
  if (!ok) {
    setAppState(APP_STATE.LIMITED);
    return;
  }

  survey = loadSurvey();

  if (!survey) {
    setAppState(APP_STATE.EMPTY);
    return;
  }

  setAppState(APP_STATE.ACTIVE);
}

function showVersion() {
  let displayVersion = '';

  if (version.branch === "main")
    displayVersion = version.version.replace(/^main:/,"V");
  else
    displayVersion = version.version.replace(/:/,"");

  ui.header.version.textContent = displayVersion;
}

function setStatus(text) {
  ui.header.status.textContent = text;
}

async function checkForUpdate() {

  if (!navigator.onLine)
    throw new Error("No network connection");

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    UPDATE_CHECK_TIMEOUT_MS
  );

  try {
    const latest = await loadVersion(true, controller.signal);

    if (!version)
      return latest

    if (latest.version === version.version)
      return null;

    return latest;

  } finally {
    clearTimeout(timeout);
  }
}

function setAppState(state) {
  const previousState = appState;
  appState = state;

  if (previousState !== state)
    console.log(`App state changed: ${previousState} -> ${state}`);

  switch (state) {
    case APP_STATE.LIMITED:
      renderLimitedState();
      break;
    case APP_STATE.EMPTY:
      renderEmptyState();
      break;
    case APP_STATE.ACTIVE:
      renderActiveState();
      break;
  }
}

function renderEmptyState() {
  ui.log.view.hidden = true;
  ui.notes.view.hidden = true;

  clearSurveyUI();

  renderControls();

  setStatus("No Survey");
  setStateMessage("No current survey. Press New Survey to start one.");
}

function clearSurveyUI() {
  cancelPendingStores();

  clearUndo();

  ui.log.search.value = "";
  ui.log.results.innerHTML = "";
  ui.log.log.innerHTML = "";
  ui.log.trailSelect.innerHTML = "";

  ui.notes.date.value = "";
  ui.notes.participants.value = "";
  ui.notes.startTime.value = "";
  ui.notes.startWeather.value = "";
  ui.notes.endTime.value = "";
  ui.notes.endWeather.value = "";
  ui.notes.notes.value = "";

  hideParticipantResults();
}

function renderLimitedState() {

  ui.log.view.hidden = true;
  ui.notes.view.hidden = true;

  renderControls();

  setStateMessage("Survey tool is not complete. Connect to the net and press Refresh.");
  setStatus("Refresh required");

  return; // STOP HERE
}

function renderActiveState() {
  chooseInitialView();

  renderControls();
  renderView();

  clearStateMessage();
  setStatus("Active Survey");
}

function chooseInitialView() {
  switch (survey.phase) {
    case SURVEY_PHASE.START:
      currentView = VIEW.NOTES;
      break;

    case SURVEY_PHASE.FIELD:
      currentView = VIEW.LOG;
      break;

    case SURVEY_PHASE.END:
      currentView = VIEW.NOTES;
      break;

    default:
      throw new Error(
        `Cannot choose view for phase "${survey.phase}"`
      );
  }
}

function renderControls() {
  const active = appState === APP_STATE.ACTIVE;
  const notes = currentView === VIEW.NOTES
  const starting = active && survey.phase === SURVEY_PHASE.START;
  const choosingStartingTrail = starting && currentView === VIEW.LOG;
  const field = active && survey.phase === SURVEY_PHASE.FIELD;
  const ended = active && survey.phase === SURVEY_PHASE.END;
  const options = ui.header.viewOptions;


  // view selector
    
  ui.header.viewSelect.hidden = !active;
  options.notes.disabled = !active;
  options.log.disabled = !(field || choosingStartingTrail || ended);

  ui.header.startBtn.hidden = !starting || choosingStartingTrail;

  if (starting && !choosingStartingTrail) {
    updateStartReadiness();
  } else {
    ui.header.startBtn.disabled = true;
    ui.header.startBtn.title = "";
  }

  ui.header.nextBtn.hidden = !(choosingStartingTrail || field) || notes;;
  ui.header.nextBtn.disabled = !field;

  ui.header.endBtn.hidden = !(choosingStartingTrail || field) || notes;
  ui.header.endBtn.disabled = !field;

  ui.header.saveBtn.hidden = !ended;
  if (ended) {
    updateSaveReadiness();
  } else {
    ui.header.saveBtn.disabled = true;
    ui.header.saveBtn.title = "";
  }

  // new survey button
  ui.header.newBtn.hidden = !(appState === APP_STATE.EMPTY || active);

  // app refresh button
  ui.header.refreshBtn.hidden = false;
 
  // notes end fields
  ui.notes.endTime.disabled = !ended;
  ui.notes.endWeather.disabled = !ended;

  // log search and trail select fields
  ui.log.search.disabled = !field;
  ui.log.trailSelect.disabled = !(choosingStartingTrail || field);
}

function startInfoComplete() {
  const notes = survey?.notes;

  return Boolean(
    notes &&
    notes.date.trim() &&
    notes.participants.trim() &&
    notes.startTime.trim() &&
    notes.startWeather.trim()
  );
}

function endInfoComplete() {
  const notes = survey?.notes;

  return Boolean(
    notes &&
    notes.endTime.trim() &&
    notes.endWeather.trim()
  );
}

// --- UI Wiring ---
function initUI() {

  ui.bootFallback = document.getElementById("bootFallback");
  ui.refreshBlock = document.getElementById("refreshBlock");
  const viewSelect = document.getElementById("viewSelect");

  ui.header = {
    panel: document.getElementById("globalHeader"),
    version: document.getElementById('version'),
    status: document.getElementById('status'),
    viewSelect: viewSelect,
    viewOptions: {
      log: viewSelect.querySelector(`option[value="log"]`),
      notes: viewSelect.querySelector(`option[value="notes"]`),
    },
    startBtn: document.getElementById("startBtn"),
    nextBtn: document.getElementById("nextBtn"),
    endBtn: document.getElementById("endBtn"),
    saveBtn: document.getElementById('saveBtn'),
    newBtn: document.getElementById("newBtn"),
    refreshBtn: document.getElementById("refreshBtn"),
    importBtn: document.getElementById("importBtn"),
    importInput: document.getElementById("importInput")
  };

  ui.message = {
    panel: document.getElementById("messagePanel"),
    text: document.getElementById("messageText"),
    undoBtn: document.getElementById("undoBtn"),
    dismissBtn: document.getElementById("dismissMessageBtn"),
    statePanel: document.getElementById("stateMessagePanel")
  };

  ui.log = {
    view: document.getElementById('logView'),
    currentHeader: document.getElementById("currentLegHeader"),
    currentLabel: document.getElementById("currentLabel"),
    undoBtn: document.getElementById("legUndoBtn"),
    search: document.getElementById('search'),
    trailSelect: document.getElementById('logTrailSelect'),
    clearSearch: document.getElementById('clearSearch'),
    results: document.getElementById('results'),
    log: document.getElementById("log"),
    entryMenu: document.getElementById("logEntryMenu")
  };

  ui.log.entryEditor = {
    overlay: document.getElementById('entryEditorOverlay'),
    context: document.getElementById('entryEditorContext'),
    search: document.getElementById('entrySearch'),
    cancel: document.getElementById("cancelEntryEditor"),
    results: document.getElementById('entryResults'),
  };

  ui.log.currentHeader = document.createElement("div");
  ui.log.currentHeader.id = "currentLegHeader";

  ui.log.currentLabel = document.createElement("span");
  ui.log.undoBtn = document.createElement("button");
  ui.log.undoBtn.textContent = "Undo";
  ui.log.undoBtn.hidden = true;

  ui.log.currentHeader.append(ui.log.currentLabel, ui.log.undoBtn);

  ui.log.log.before(ui.log.currentHeader);

  ui.notes = {
    view: document.getElementById('notesView'),
    date: document.getElementById('date'),
    participants: document.getElementById('participants'),
    startTime: document.getElementById('startTime'),
    startWeather: document.getElementById('startWeather'),
    endTime: document.getElementById('endTime'),
    endWeather: document.getElementById('endWeather'),
    notes: document.getElementById('notes')
  };
}

function validateUI(obj, path = 'ui') {
  const missing = [];

  for (const [key, value] of Object.entries(obj)) {
    const currentPath = `${path}.${key}`;
    if (value && typeof value === 'object' &&
        !(value instanceof HTMLElement)) {
      missing.push(
        ...validateUI(value, currentPath)
      );
    } else if (!value) {
      missing.push(currentPath);
    }
  }
  return missing;
}

function initHeader() {

  // Hook up buttons
  ui.header.viewSelect.addEventListener('change', event => {
    flushPendingStores();

    currentView = event.target.value;
    renderControls();
    showView();
  });

  ui.header.startBtn.addEventListener('click', startSurvey);
  ui.header.nextBtn.addEventListener('click', populateTrailSelector);
  ui.header.endBtn.addEventListener('click', endSurvey);
  ui.header.saveBtn.addEventListener('click', saveSurvey);
  ui.header.newBtn.addEventListener('click', newSurvey);
  ui.header.refreshBtn.addEventListener('click', refreshOrReloadApp);
  ui.header.importBtn.addEventListener('click', () => {
    ui.header.importInput.click();
  });
  ui.header.importInput.addEventListener('change', importSurveyFile);
  ui.message.undoBtn.addEventListener("click", undoRouteTransition);
  ui.message.dismissBtn.addEventListener("click", () => {
    if (!ui.message.undoBtn.hidden)
      clearUndo();
    else
      clearMessage();
  });
}

function initLogView() {
  ui.log.search.addEventListener("beforeinput", validateSearchInput);
  ui.log.search.addEventListener("focus", scrollToCurrentLeg);
  ui.log.entryMenu.addEventListener("click", handleLogEntryMenuChoice);
  

  ui.log.search.addEventListener("input", handleMainSearchInput);

  ui.log.clearSearch.addEventListener("click", () => {
      ui.log.search.value = "";
      ui.log.search.dispatchEvent(new Event("input"));
      ui.log.search.focus();
    }
  );

  ui.log.entryEditor.search.addEventListener("beforeinput", validateSearchInput);
  ui.log.entryEditor.search.addEventListener("input",
    handleEntrySearchInput);
  ui.log.entryEditor.cancel.addEventListener("click",
    closeEntryEditor);

  window.addEventListener("resize", debounce(positionResults, 50));
  window.visualViewport?.addEventListener( "resize",
    debounce(positionResults, 50)
  );

  ui.log.log.addEventListener("scroll", positionLogEntryMenu);
  window.addEventListener("scroll", positionLogEntryMenu);
  window.addEventListener("resize", positionLogEntryMenu);
  window.visualViewport?.addEventListener("resize", positionLogEntryMenu);
  window.visualViewport?.addEventListener("scroll", positionLogEntryMenu);

  ui.log.trailSelect.addEventListener("change", handleTrailChange);

  ui.log.undoBtn.addEventListener("click", undoRouteTransition);
}

function initNotesView() {
  const n = ui.notes;

  n.date.addEventListener("input", makeInputHdlr(
    () => survey?.notes, "date", storeNotesLater));
  n.date.addEventListener("blur", finishFieldOnBlur(focusNextNotesField));
  n.date.addEventListener("keydown", finishFieldOnEnter);
  n.date.addEventListener("input", updateNoteReadiness);

  n.participants.addEventListener("input", makeInputHdlr(
    () => survey?.notes, "participants", storeNotesLater));
  n.participants.addEventListener("beforeinput", validateParticipantInput);
  n.participants.addEventListener("input", debounce(handleParticipantInput, 50));
  n.participants.addEventListener("input", updateNoteReadiness);

  n.startTime.addEventListener("input", makeInputHdlr(
    () => survey?.notes, "startTime", storeNotesLater));
  n.startTime.addEventListener("blur", finishFieldOnBlur(focusNextNotesField));
  n.startTime.addEventListener("keydown", finishFieldOnEnter);
  n.startTime.addEventListener("input", updateNoteReadiness);

  n.startWeather.addEventListener( "input", makeInputHdlr(
    () => survey?.notes, "startWeather", storeNotesLater));
  n.startWeather.addEventListener("blur", finishFieldOnBlur(focusNextNotesField));
  n.startWeather.addEventListener("keydown", finishFieldOnEnter);
  n.startWeather.addEventListener("input", updateNoteReadiness);

  n.endTime.addEventListener("input", makeInputHdlr(() => survey?.notes, "endTime", storeNotesLater));
  n.endTime.addEventListener("blur", finishFieldOnBlur(focusNextNotesField));
  n.endTime.addEventListener("keydown", finishFieldOnEnter);
  n.endTime.addEventListener("input", updateNoteReadiness);

  n.endWeather.addEventListener( "input", makeInputHdlr(() => survey?.notes, "endWeather", storeNotesLater));
  n.endWeather.addEventListener("blur", finishFieldOnBlur(focusNextNotesField));
  n.endWeather.addEventListener("keydown", finishFieldOnEnter);
  n.endWeather.addEventListener("input", updateNoteReadiness);

  n.notes.addEventListener("input", makeInputHdlr(() => survey?.notes, "notes", storeNotesLater));
  n.notes.addEventListener("input", makeInputHdlr(
    () => survey?.notes, "participants", storeNotesLater));
  n.notes.addEventListener("beforeinput", validateParticipantInput);
  n.notes.addEventListener("input", debounce(handleParticipantInput, 50));

  document.addEventListener("click", hideParticipantResults);
}

function updateNoteReadiness() {
  if (survey?.phase === SURVEY_PHASE.START)
    updateStartReadiness();
  else if (survey?.phase === SURVEY_PHASE.END)
    updateSaveReadiness();
}

function updateStartReadiness() {
  if (survey?.phase !== SURVEY_PHASE.START)
    return;

  const disabled = !startInfoComplete();

  ui.header.startBtn.disabled = disabled;
  ui.header.startBtn.title = disabled
    ? "Fill in the participants and starting weather to enable Start"
    : "";
}

function updateSaveReadiness() {
  if (survey?.phase !== SURVEY_PHASE.END)
    return;

  const disabled = !saveInfoComplete();

  ui.header.saveBtn.disabled = disabled;
  ui.header.saveBtn.title = disabled
    ? "Fill in the end weather to enable Save"
    : "";
  
}

function saveInfoComplete () {
   return startInfoComplete() && endInfoComplete();
}

function makeInputHdlr(getTarget, key, persist) {
  return (event) => {
    const target = getTarget();
    if (!target)
      return;

    target[key] = event.target.value;
    persist();
  };
}

// --- DATA LOADING and NORMALIZATION ---
async function loadVersion(useFresh = false, signal = undefined) {

  const request = useFresh
    ? makeRefreshRequest("./version.json")
    : new Request("./version.json");

  const response = await fetch(request, { signal });

  if (!response.ok)
    throw new Error("Failed to load version");

  const data = await response.json();

  if (!data.branch || !data.version || !data.storageTag)
    throw new Error("Invalid version.json");

  return data;
}

async function loadLocalData() {
  try {
    const dataFiles = [
      ['species', './data/plants.json'],
      ['trails', './data/trails.json'],
      ['participants', './data/participants.json'],
      ['alsoSeen', './data/also.json']
    ];

    const loaded = Object.fromEntries(
      await Promise.all(
        dataFiles.map(([name, path]) => loadJsonFile(name, path))
      )
    );

    species = processSpecies(
      requireArray(loaded.species, 'species', 'data/plants.json')
    );

    trailNetwork = processTrailNetwork(loaded.trails);

    participants = processParticipants(requireArray(loaded.participants,
     'participants', 'data/participants.json'));

    alsoSeen = processAlso(requireArray(loaded.alsoSeen, 'alsoSeen',
      'data/also.json'));

    console.log(
      `Loaded ${Object.keys(trailNetwork.trails).length} trails, ` +
      `${Object.keys(trailNetwork.posts).length} posts, ` +
      `${trailNetwork.directedSegments.length} directed segments, ` +
      `${species.length} species, ` +
      `${participants.length} participants` +
      `${alsoSeen.length} also observed keys`
    );

    return true;
  } catch (e) {
    console.error(`Failed to load local data: ${e.message}`);

    if (e instanceof DataValidationError) {
      for (const detail of e.details)
        console.error(detail);
    } else {
      console.error(e);
    }

    showMessage(`Failed to load local data:\n${e.message}`);
    return false;
  }
}

async function loadJsonFile(name, path) {
  let response;

  try {
    response = await fetch(path);
  } catch (e) {
    throw new Error(`${path}: fetch failed: ${e.message}`);
  }

  if (!response.ok)
    throw new Error(`${path}: HTTP ${response.status} ${response.statusText}`);

  try {
    return [name, await response.json()];
  } catch (e) {
    throw new Error(`${path}: invalid JSON: ${e.message}`);
  }
}

function processSpecies(species) {
  let dropped = 0;
  let missingCommon = 0;
  let missingScientific = 0;

  // Normalize once at load
  species = species.filter(s => {

    if (!s || typeof s !== 'object') {
      dropped++;
      console.warn('processSpecies: invalid record', s);
      return false;
    }

    let field = 'common name';
    let common = cleanData(s.commonName, field);
    if (common === null) {
      // already eliminated
    } else if (common.split(' ').some(t => t.length < 2)) {
        console.warn(`processSpecies: ${field} short token`, common);
        common = null;
    } else if (!/^[a-zA-Z '()\-/]+$/.test(common)) {
        console.warn(`processSpecies: invalid characters in ${field}`, common);
        common = null;
    }

    field = 'scientific name';
    let scientific = cleanData(s.scientificName, field);
    if (scientific === null) {
      // already eliminated
    } else if (scientific.split(' ').some(t => t !== "x" && t.length < 2)) {
      console.warn(`processSpecies: ${field} short token`, scientific);
      scientific = null;
    } else if (!/^[a-zA-Z \-.]+$/.test(scientific)) {
      console.warn(`processSpecies: invalid characters in ${field}`,
        scientific);
      scientific = null;
    }

    field = "status";
    let suffix = cleanData(s.status, field);
    if (suffix === null)
      suffix = "";
    if (suffix !== '' &&  suffix !== '*' && suffix !== '#' && suffix !== '[#]') {
      console.warn(`processSpecies: invalid value in ${field}`, suffix);
      suffix = "";
    }

    // Remove completely broken entries
    if (common === null && scientific === null) {
      dropped++;
      console.warn(`processSpecies: Dropped species record`, s);
      return false;
    }

    // Repair partial entries
    if (common === null) {
      missingCommon++;
      common = "[no common name]";
    }
    if (scientific === null) {
      missingScientific++;
      scientific = "[no scientific name]";
    }
    // Normalize back into object
    s.status = suffix;
    s.scientificName = scientific;
    s.scientificNorm = normalizeScientific(scientific);
    s.commonName = common;
    s.displayCommon = common + suffix;
    s.commonNorm = normalizeCommon(common);
    const commonWords = s.commonNorm.split(" ");
    s.commonJoined = commonWords.join("");

    return true;
  });

  if (dropped) console.warn(`Dropped ${dropped} invalid species`);

  if (missingCommon || missingScientific) {
    let msg = "Plant data warning: ";
    if (missingCommon)
      msg += `${missingCommon} missing common names`;
    if (missingCommon && missingScientific)
      msg += ", ";
    if (missingScientific)
      msg += `${missingScientific} missing scientific names`;

    console.warn(msg);

    showMessage(msg);
  }

  return species;
}

function processAlso(alsoIn) {
  let alsoOut = [];

  for (let a of alsoIn) {

    a = cleanData(a, "name");
    if (a === null)
      continue;
    if (!/^[A-Za-z .,'-]+$/.test(a)) {
      console.warn(`processAlso: Unexpected character`, a);
      // "continue;" here?
    }

    let also = {};

    also.name = a;
    also.norm = normalizeCommon(a);
    const words = also.norm.split(" ");
    also.joined = words.join("");

    alsoOut.push(also);
  }
  return alsoOut;
}

function processParticipants(pIn) {

  let pOut = [];

  for (let person of pIn) {
    person = cleanData(person, "name");
    if (person === null)
      continue;
    if (!/^[A-Za-z .,'&-]+$/.test(person))
      console.warn(`processParticipants: Unexpected character`, person);

    pOut.push(person);
  }
  return pOut;
}

function processTrailNetwork(data) {
  if (!isPlainObject(data)) {
    throw new DataValidationError(
      'Trail data is invalid', ['data/trails.json:expected a top-level object']
    );
  }
  const errors = [];

  if (!Array.isArray(data.trails) || data.trails.length === 0)
    errors.push('trails: expected a nonempty array');

  if (!Array.isArray(data.posts) || data.posts.length === 0)
    errors.push('posts: expected a nonempty array');

  if (!Array.isArray(data.segments) || data.segments.length === 0)
    errors.push('segments: expected a nonempty array');

  if ( !Array.isArray(data.startingPoints) || data.startingPoints.length === 0)
    errors.push('startingPoints: expected a nonempty array');

  if (errors.length)
    throw new DataValidationError('Trail data is incomplete', errors);

  const trails = validateTrails(data.trails, errors);

  const posts = validatePosts(data.posts, errors);

  const [directedSegments, segmentsById] = processSegments(
    data.segments,
    trails,
    posts,
    errors
  );

  const segmentsByPost = indexSegmentsByPost(directedSegments);

  addTowardLabels(directedSegments, segmentsByPost, posts, trails);

  validatePostCoverage(posts, segmentsByPost, errors);

  validateTrailCoverage(trails, directedSegments, errors);

  validateTrailTopology(trails, directedSegments, errors);

  const startingSegments = validateStartingPoints(
    data.startingPoints,
    trails,
    posts,
    segmentsByPost,
    errors
  );

  if (errors.length)
    throw new DataValidationError("Trail data is invalid", errors);

  return {
    trails,
    posts,
    startingSegments,
    directedSegments,
    segmentsById,
    segmentsByPost
  };
}

const TRAILID_PAT = /^[a-z]+$/;
const TRAILNAME_PAT = /^[A-Za-z]+(?:[ /][A-Za-z]+)*$/;
const TRAIL_KEYS = new Set(['id', 'name']);

function validateTrails(rawTrails, errors) {
  const trails = {};
  const ids = new Set();
  const names = new Set();

  rawTrails.forEach((rawTrail, index) => {
    const path = `trails[${index}]`;

    if (!isPlainObject(rawTrail)) {
      errors.push(`${path}: expected an object`);
      return;
    }
    let valid = true;

    const id = rawTrail.id;
    if (typeof id !== 'string') {
      errors.push(`${path}.id: expected a string`);
      valid = false;
    } else if (!TRAILID_PAT.test(id)) {
      errors.push(`${path}.id: expected all lowercase letters`);
      valid = false;
    } else if (ids.has(id)) {
      errors.push(`${path}.id: duplicate trail ID "${id}"`);
      valid = false;
    } else {
      // reserve the trailId
      ids.add(id);
    }

    const name = rawTrail.name;
    if (typeof name !== 'string') {
      errors.push(`${path}.name: expected a string`);
      valid = false;
    } else if (!TRAILNAME_PAT.test(rawTrail.name)) {
      errors.push(`${path}.name: illegal characters`);
      valid = false;
    } else if (names.has(name)) {
      errors.push(`${path}.name: duplicate trail name "${rawTrail.name}"`);
      valid = false;
    } else {
      // reserve the trailName
      names.add(name);
    }

    for (const key of Object.keys(rawTrail)) {
      if (!TRAIL_KEYS.has(key)) {
        errors.push(`${path}.${key}: unexpected field`);
        valid = false;
      }
    }

    if (valid)
      trails[id] = name;

  });

  return trails;
}

const POSTID_PAT = /^(?:P[1-9][0-9]?|[A-Z]{2,})$/;
const POSTNAME_PAT = /^[A-Za-zñ]+(?:[ /][A-Za-zñ]+)*$/;
const POST_KEYS = new Set(['id', 'name']);

function validatePosts(rawPosts, errors) {
  const posts = {};
  const ids = new Set();
  const names = new Set();

  rawPosts.forEach((rawPost, index) => {
    const path = `posts[${index}]`;

    if (!isPlainObject(rawPost)) {
      errors.push(`${path}: expected an object`);
      return;
    }

    let valid = true;

    const id = rawPost.id;
    if (typeof id !== 'string') {
      errors.push(`${path}.id: expected a string`);
      valid = false;
    } else if (!POSTID_PAT.test(id)) {
      errors.push(`${path}.id: illegal id`);
      valid = false;
    } else if (ids.has(id)) {
      errors.push(`${path}.id: duplicate post ID "${id}"`);
      valid = false;
    } else {
      ids.add(id);
    }
    const idValid = valid;

    let name = rawPost.name;
    if (name === undefined) {
      if (idValid) {
         // id was good
        name = id;
        if (names.has(name)) {
          errors.push(`${path}.name: duplicate post name "${name}"`);
          valid = false;
        } else {
          names.add(name);
        }
      }
    } else if (typeof name !== 'string') {
      errors.push(`${path}.name: expected a string`);
      valid = false;
    } else if (!POSTNAME_PAT.test(name)) {
      errors.push(`${path}.name: illegal characters`);
      valid = false;
    } else if (names.has(name)) {
      errors.push(`${path}.name: duplicate post name "${name}"`);
      valid = false;
    } else {
      names.add(name);
    }

    for (const key of Object.keys(rawPost)) {
      if (!POST_KEYS.has(key)) {
        errors.push(`${path}.${key}: unexpected field`);
        valid = false;
      }
    }

    if (valid)
      posts[id] = name;
  });

  return posts;
}

function processSegments(rawSegments, trails, posts, errors) {
  const directedSegments = [];
  const segmentsById = new Map();
  const connections = new Set();

  rawSegments.forEach((rawSegment, index) => {
    const segment = validateSegment(
      rawSegment,
      index,
      trails,
      posts,
      errors
    );

    if (!segment)
      return;

    const connectionKey = makeConnectionKey(segment);

    if (connections.has(connectionKey)) {
      errors.push(
        `segments[${index}]: duplicate segment`
      );
      return;
    }

    connections.add(connectionKey);

    const forwardSegment = {
      id: makeLegId(segment.trailId, segment.startPost, segment.endPost),
      trailId: segment.trailId,
      fromPost: segment.startPost,
      toPost: segment.endPost,
      length: segment.length
    };

    directedSegments.push(forwardSegment);
    segmentsById.set(forwardSegment.id, forwardSegment);

    if (segment.startPost !== segment.endPost) {
      const reverseSegment = {
        id: makeLegId(segment.trailId, segment.endPost, segment.startPost),
        trailId: segment.trailId,
        fromPost: segment.endPost,
        toPost: segment.startPost,
        length: segment.length
      };
      directedSegments.push(reverseSegment)
      segmentsById.set(reverseSegment.id, reverseSegment);
    }
  });

  return [directedSegments, segmentsById];
}

function makeLegId (trailId, startPost, endPost) {
  return `${trailId}.${startPost}.${endPost}`;
}

function validateSegment( rawSegment, index, trails, posts, errors) {
  const path = `segments[${index}]`;

  if (!isPlainObject(rawSegment)) {
      errors.push(`${path}: expected an object`);
      return null;
  }

  let valid = true;

  let startPostValid = false;

  const startPost = rawSegment.startPost;
  if (typeof startPost !== "string") {
    errors.push(`${path}.startPost: expected a string`);
    valid = false;
  } else if (!Object.hasOwn(posts, startPost)) {
    errors.push(`${path}.startPost: unknown post "${startPost}"`);
    valid = false;
  } else {
    startPostValid = true;
  }

  const trailId = rawSegment.trailId;
  if (typeof trailId !== "string") {
    errors.push(`${path}.trailId: expected a string`);
    valid = false;
  } else if (!Object.hasOwn(trails, trailId)) {
    errors.push(`${path}.trailId: unknown trail "${trailId}"`);
    valid = false;
  }

  let endPostValid = false;
  const endPost = rawSegment.endPost;
  if (typeof endPost !== "string") {
    errors.push(`${path}.endPost: expected a string`);
    valid = false;
  } else if (!Object.hasOwn(posts, endPost)) {
    errors.push(`${path}.endPost: unknown post "${endPost}"`);
    valid = false;
  } else {
    endPostValid = true;
  }

  let lengthValid = false;
  const length = rawSegment.length;
  if (typeof length !== "number" || !Number.isFinite(length)) {
    errors.push(`${path}.length: expected a finite number`);
    valid = false;
  } else if (length < 0) {
    errors.push(`${path}.length: must not be negative`);
    valid = false;
  } else {
    lengthValid = true;
  }

  if (startPostValid && endPostValid && lengthValid) {
    if (length === 0) {
      errors.push(`${path}: zero-length segment`);
      valid = false;
    }
  }

  for (const field of Object.keys(rawSegment)) {
    if (
      field !== 'startPost' &&
      field !== 'trailId' &&
      field !== 'endPost' &&
      field !== 'length'
    ) {
      errors.push(`${path}.${field}: unexpected field`);
      valid = false;
    }
  }
  if (!valid)
     return null;

  return {
    startPost,
    trailId,
    endPost,
    length
  };
}

function makeConnectionKey(segment) {
  const first =
    segment.startPost < segment.endPost
      ? segment.startPost
      : segment.endPost;

  const second =
    segment.startPost < segment.endPost
      ? segment.endPost
      : segment.startPost;

  return `${segment.trailId}:${first}:${second}`;
}

function indexSegmentsByPost(directedSegments) {
  const segmentsByPost = new Map();

  for (const segment of directedSegments) {
    let segments = segmentsByPost.get(segment.fromPost);

    if (!segments) {
      segments = [];
      segmentsByPost.set(segment.fromPost, segments);
    }

    segments.push(segment);
  }

  return segmentsByPost;
}

function addTowardLabels(directedSegments, segmentsByPost, posts, trails) {
  for (const segment of directedSegments) {
    const toPost = segment.toPost;
    if(toPost !== posts[toPost]) {
      segment.toward = posts[toPost];
    } else {
      const nextSegment = segmentsByPost.get(toPost).
        find(s => s.trailId !== segment.trailId);
      if (nextSegment) {
          segment.toward = trails[nextSegment.trailId];
      } else {
        segment.toward = toPost;
      }
    }
  }
}

function validatePostCoverage(posts, segmentsByPost, errors) {
  for (const postId of Object.keys(posts)) {
    if (!segmentsByPost.has(postId)) {
      errors.push(
        `posts: post "${postId}" is not used by any segment`
      );
    }
  }
}

function validateTrailCoverage(trails, directedSegments, errors) {
  const usedTrailIds =
    new Set(directedSegments.map(segment => segment.trailId));

  for (const trailId of Object.keys(trails)) {
    if (!usedTrailIds.has(trailId)) {
      errors.push(`trails: trail "${trailId}" is not used by any segment`);
    }
  }
}

function validateTrailTopology(trails, directedSegments, errors) {
  const segmentsByTrail = new Map();

  for (const segment of directedSegments) {
    // Keep only one direction of each physical segment.
    if (segment.fromPost > segment.toPost)
      continue;

    let segments = segmentsByTrail.get(segment.trailId);
    if (!segments) {
      segments = [];
      segmentsByTrail.set(segment.trailId, segments);
    }

    segments.push(segment);
  }

  for (const trailId of Object.keys(trails)) {
    const segments = segmentsByTrail.get(trailId) || [];

    // Trail coverage reports an unused trail separately.
    if (segments.length === 0)
      continue;

    // A trail which only consists of a self-loop is a valid area-style trail.
    if ( segments.length === 1 && segments[0].fromPost === segments[0].toPost)
      continue;

    if (segments.some(segment => segment.fromPost === segment.toPost)) {
      errors.push(
        `segments: trail "${trailId}" contains a self-loop and other segments`
      );
      continue;
    }

    const neighborsByPost = new Map();

    for (const segment of segments) {
      if (!neighborsByPost.has(segment.fromPost))
        neighborsByPost.set(segment.fromPost, []);
      if (!neighborsByPost.has(segment.toPost))
        neighborsByPost.set(segment.toPost, []);

      neighborsByPost.get(segment.fromPost).push(segment.toPost);
      neighborsByPost.get(segment.toPost).push(segment.fromPost);
    }

    let endpointCount = 0;

    for (const [postId, neighbors] of neighborsByPost) {
      if (neighbors.length === 1) {
        endpointCount++;
      } else if (neighbors.length !== 2) {
        errors.push(
          `segments: trail "${trailId}" has ${neighbors.length} segments ` +
          `at post "${postId}"`
        );
      }
    }

    if (endpointCount !== 2) {
      errors.push(
        `segments: trail "${trailId}" has ${endpointCount} endpoints; expected 2`
      );
    }

    const firstPost = neighborsByPost.keys().next().value;
    const visitedPosts = new Set([firstPost]);
    const pendingPosts = [firstPost];

    while (pendingPosts.length) {
      const postId = pendingPosts.pop();

      for (const neighbor of neighborsByPost.get(postId)) {
        if (!visitedPosts.has(neighbor)) {
          visitedPosts.add(neighbor);
          pendingPosts.push(neighbor);
        }
      }
    }

    if (visitedPosts.size !== neighborsByPost.size) {
      errors.push(
        `segments: trail "${trailId}" cannot be traversed continuously`
      );
    }
  }
}

function validateStartingPoints(rawStartingPoints, trails, posts,
  segmentsByPost, errors
) {
  const startingSegments = [];
  const startingPointKeys = new Set();

  rawStartingPoints.forEach((rawStart, index) => {
    const path = `startingPoints[${index}]`;

    if (!isPlainObject(rawStart)) {
      errors.push(`${path}: expected an object`);
      return;
    }

    let valid = true;

    const postId = rawStart.postId;
    if (typeof postId !== "string") {
      errors.push(`${path}.postId: expected a string`);
      valid = false;
    } else if (!Object.hasOwn(posts, postId)) {
      errors.push(`${path}.postId: unknown post "${postId}"`);
      valid = false;
    }

    const trailId = rawStart.trailId;
    if (typeof trailId !== "string") {
      errors.push(`${path}.trailId: expected a string`);
      valid = false;
    } else if (!Object.hasOwn(trails, trailId)) {
      errors.push(`${path}.trailId: unknown trail "${trailId}"`);
      valid = false;
    }

    for (const field of Object.keys(rawStart)) {
      if (field !== "postId" && field !== "trailId") {
        errors.push(`${path}.${field}: unexpected field`);
        valid = false;
      }
    }

    if (!valid)
      return;

    const key = `${postId}:${trailId}`;


    if (startingPointKeys.has(key)) {
      errors.push(`${path}: duplicate starting point "${key}"`);
      return;
    }

    startingPointKeys.add(key);

    const matchingSegments = (segmentsByPost.get(postId) || [])
      .filter(segment => segment.trailId === trailId);

    if (matchingSegments.length === 0) {
      errors.push(`${path}: "${trailId}" does not leave post "${postId}"`);
      return;
    }

    if (matchingSegments.length > 1) {
      errors.push(`${path}: trail "${trailId}" has multiple directions` +
        `from post "${postId}"`
      );
      return;
    }

    startingSegments.push(matchingSegments[0]);
  });

  return startingSegments;
}

function validateParticipantInput(event) {
  validateTextInput(event, /^[A-Za-z\s,.&\-/'’]+$/);
}

function validateTextInput(event, allowed) {
  // deletes/backspace
  if (event.inputType?.startsWith("delete"))
    return;

  // IME/autocomplete
  if (!event.data)
    return;

  // what input field?
  const input = event.target;

  // normalize punctuation
  const c = normalizeInputChar(event.data);

  // validate normalized char against allowed regex
  if (!allowed.test(c)) {
    event.preventDefault();
    flashInvalidTextInput(input);
  } else if (c !== event.data) {
    event.preventDefault();
    input.setRangeText(c, input.selectionStart, input.selectionEnd, "end");
    input.dispatchEvent(new Event("input", {bubbles: true}))
  }
}

function requireArray(obj, key, filename) {
  if (!obj) {
    throw new Error(`Missing data object: ${filename}`);
  }

  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new Error(`Missing key "${key}" in ${filename}`);
  }

  if (!Array.isArray(obj[key])) {
    throw new Error(`Expected array at "${key}" in ${filename}`);
  }

  return obj[key];
}

function cleanData(s,fieldName = "field") {
  if (typeof s !== "string") {
    console.warn(`cleanData: expected string for ${fieldName}`, s);
    return null;
  }

  if (/[\n\r\v\f\u00A0]/.test(s))
    console.warn(`cleanData: illegal whitespace in ${fieldName}`, s);

  const cleaned = s
    .replace(/[\s\u00A0]+/g, " ")
    .trim();
  if (cleaned !== s)
    console.warn(`cleanData: normalized whitespace in ${fieldName}`, s);
  return cleaned;
}

function normalizeCommon(str) {
  return (str)
    .toLowerCase()
    .replace(/(\w+)-(\w+)/g, "$1 $2")
    .replace(/(\w+)\/(\w+)/, "$1 $2")
    .replace(/(\w+)'s/, "$1s")
    .replace(/(\w+)s'/, "$1s");
}

function normalizeScientific(str) {
  return (str || null)
    .toLowerCase()
    .trim()
    .replace(/ssp\./, "ssp")
    .replace(/var\./, "var");
}

function normalizeQuery(str) {
  return (str || "")
    .toLowerCase()
    .trim()
    // remove punctuation that commonly breaks plant names
    .replace(/-/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/(\w+)'s/, '$1s')
    .replace(/(\w+)s'/, '$1s')
    // collapse all whitespace (including trailing spaces inside query)
    .replace(/\s+/g, ' ');
}

// --- INPUT VALIDATION and FOCUS
function validateSearchInput(event) {

  validateTextInput(event, /^[a-zA-Z\s,.\-/'’]+$/);
}

function normalizeInputChar(c) {
  switch (c) {
    case "‘":
    case "’":
      return "'";

    case "‐": // hyphen
    case "\u2011": // non-breaking hyphen
    case "–": // en dash
    case "—": // em dash
      return "-";

    default:
      return c;
  }
}

class DataValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "DataValidationError";
    this.details = details;
  }
}

function flashInvalidTextInput(input) {
  input.classList.add("inputRejected");
  setTimeout(() => {input.classList.remove("inputRejected");}, 120);
}

function focusField(field) {
  requestAnimationFrame(() => {
    field?.focus();
  });
}

function focusNextNotesField() {
  const fields = [
    ui.notes.date,
    ui.notes.participants,
    ui.notes.startTime,
    ui.notes.startWeather,
    ui.notes.endTime,
    ui.notes.endWeather,
    ui.notes.notes
  ];
  
  const next = fields.find(field =>
    !field.disabled &&
    !field.readOnly &&
    field.value.trim() === ""
  )

  next?.focus();
}

function refocusAfterSelection(input) {
  input.focus();
}

function finishFieldOnBlur(advance) {
  return () => {
    flushPendingStores();

    setTimeout(() => {
      if (document.activeElement === document.body)
        advance();
    }, 0);
  };
}

function finishFieldOnEnter(event) {
  if (event.key !== "Enter")
    return;

  event.preventDefault();
  flushPendingStores();
  event.target.blur();
}

// --- SURVEY PHASE ---
function setSurveyPhase(phase) {
  if (!survey)
    throw new Error("Cannot set surveyPhase without an active survey");

  survey.phase = phase;
  storePhase();

  renderControls();
}

function isValidSurveyPhase(phase) {
  return Object.values(SURVEY_PHASE).includes(phase);
}

// --- MODE, TRAIL, and VIEW RENDERING
function renderView() {
  renderLogView();
  renderNotesView();
  showView();
}

function showView() {
  ui.header.viewSelect.value = currentView;

  if (currentView === VIEW.LOG) {
    ui.log.view.hidden = false;
    ui.notes.view.hidden = true;
    showLogView();
  } else if (currentView === VIEW.NOTES) {
    ui.log.view.hidden = true;
    ui.notes.view.hidden = false;
    showNotesView();
  }
}

let segmentChoices = [];

function populateTrailSelector() {
  const currentLeg = survey.route.currentLeg;
  let prompt;

  clearTransients();

  if (currentLeg === null) {
    prompt = "Choose starting point";

    segmentChoices = trailNetwork.startingSegments.map(segment => ({
      kind: "start",
      atPost: segment.fromPost,
      nextSegment: segment
    }));
  } else {
    prompt = "Choose next leg";

    segmentChoices = buildNextSegmentChoices(
      survey.route.currentLeg,
      trailNetwork.segmentsByPost
    );
  }

  populateSegmentOptions(
    ui.log.trailSelect,
    prompt,
    segmentChoices
  );
}

function populateSegmentOptions(select, promptText, choices) {
  select.innerHTML = "";

  const prompt = document.createElement("option");
  prompt.value = "";
  prompt.textContent = promptText;
  prompt.disabled = true;
  prompt.selected = true;
  select.appendChild(prompt);

  const cancel = document.createElement("option");
  cancel.value = "cancel";
  cancel.textContent = "Cancel";
  select.appendChild(cancel);

  choices.forEach((choice, index) => {
    const option = document.createElement("option");

    option.value = String(index);
    option.textContent = formatSegmentChoice(choice);

    select.appendChild(option);
  });

  select.hidden = false;
  select.focus();

  if (typeof select.showPicker === "function") {
    try {
      select.showPicker();
    } catch {
      // The browser will leave it focused if it cannot open the picker.
    }
  }
}

function buildNextSegmentChoices(currentLeg, segmentsByPost) {
  const choices = [];
  const path = [];

  let incoming = currentLeg;

  while (incoming) {
    path.push(incoming);

    const postId = incoming.toPost;
    const outgoing = segmentsByPost.get(postId);

    if (!outgoing)
      throw new Error(`No segments leave post "${postId}"`);

    const reverse = outgoing.find(segment =>
      isReverseSegment(segment, incoming)) || null;

    const forward =
      outgoing.filter(segment => !isReverseSegment(segment, incoming));

    // Offer every other trail leaving this post.
    for (const segment of forward) {
      if (segment.trailId !== currentLeg.trailId) {
        choices.push({
          kind: "turn",
          atPost: postId,
          completedLeg: rollUpCompletedLeg(currentLeg, path),
          nextSegment: segment
        });
      }
    }

    // Then offer returning over the segment that reached this post.
    if (reverse && incoming.fromPost !== incoming.toPost) {
      choices.push({
        kind: "uturn",
        atPost: postId,
        completedLeg: rollUpCompletedLeg(currentLeg, path),
        nextSegment: reverse
      });
    }    

    // Topology validation guarantees zero or one continuation.
    incoming =
      forward.find(segment => segment.trailId === currentLeg.trailId) || null;
  }

  return choices;
}

function rollUpCompletedLeg(currentLeg, path) {
  const first = path[0];
  const last = path[path.length - 1];

  const leg = {
    startedAt: currentLeg.startedAt,
    id: makeLegId(first.trailId, first.fromPost, last.toPost),
    trailId: first.trailId,
    fromPost: first.fromPost,
    toPost: last.toPost,
    length: path.reduce((total, segment) => total + segment.length, 0)
  };
  return leg;
}

function isReverseSegment(candidate, segment) {
  return (
    candidate.trailId === segment.trailId &&
    candidate.fromPost === segment.toPost &&
    candidate.toPost === segment.fromPost
  );
}

function formatSegmentChoice(choice) {
  const segment = choice.nextSegment;
  const trailName = trailNetwork.trails[segment.trailId];
  const posts = trailNetwork.posts;
  const destination = segment.toward;

  if (choice.kind === "start") {
    if (segment.fromPost === segment.toPost)
      return `${trailNetwork.posts[segment.fromPost]}`;

    return `${trailName}: ${posts[choice.atPost]} ${RIGHT_ARROW} ${destination}`;
  }

  if (choice.kind === "uturn")
    return `${trailName}:${choice.atPost} ${UTURN} ${destination}`;

  return `${trailName}: ${choice.atPost} ${RIGHT_ARROW}  ${destination}`;
}

function renderLogView() {
  if (!survey) {
    ui.log.log.innerHTML = "";
    return;
  }

  renderLogSections();
}

function showLogView() {
  ui.log.results.innerHTML = "";
  requestAnimationFrame(positionResults);
  focusLogSearch();
}

function focusLogSearch() {
  requestAnimationFrame(() => {
    if (entryEditorContext)
      ui.log.entryEditor.search.focus();
    else
      ui.log.search.focus();
  });
}

function renderLogSections() {
  const container = ui.log.log;
  container.innerHTML = "";

  const currentLeg = survey.route.currentLeg;
  ui.log.currentHeader.hidden = !currentLeg;
  ui.log.currentLabel.textContent =
    currentLeg ? formatCurrentLegLabel(currentLeg) : "";

  if (currentLeg) {
    survey.currentLog.slice().reverse().forEach(entry => {
      container.appendChild(createLogRow(entry, null));
    });
  }

  survey.route.legs.slice().reverse().forEach(leg => {
    const log = survey.completedLogs[leg.id];

    if (log)
      container.appendChild(createLogSection(leg, log));
  });
}

function createLogSection(leg, log) {
  if (!leg)
    return null;

  const section = document.createElement("section");
  section.className = "logSection";

  const header = document.createElement("div");
  header.className = "logSectionHeader";
  header.textContent = `${formatLegLabel(leg)} · ${leg.length.toFixed(2)} mi`;

  section.appendChild(header);

  log.slice().reverse().forEach(entry => {
    section.appendChild(
      createLogRow(entry, leg.id)
    );
  });

  return section;
}

function formatCurrentLegLabel(leg) {
  const trailName = trailNetwork.trails[leg.trailId];

  if (leg.trailId === "garden")
    return trailName;

  // Look up the derived toward label in reference data after reload.
  const segment = trailNetwork.segmentsById.get(leg.id);

  return `${trailName}: ${trailNetwork.posts[leg.fromPost]} ${RIGHT_ARROW} ${segment.toward}`;
}

function formatLegLabel(leg) {
  const trailName = trailNetwork.trails[leg.trailId];

  if (leg.trailId === "garden")
    return trailName;

  return `${trailName}: ${leg.fromPost} - ${leg.toPost}`;
}

function scrollToCurrentLeg() {
  ui.log.log.scrollTop = 0;
}

function renderNotesView() {
  if (!survey)
    return;

  const n = ui.notes;
  const data = survey.notes || {};

  n.date.value = data.date || '';
  n.startTime.value = data.startTime || '';
  n.startWeather.value = data.startWeather || '';
  n.participants.value = data.participants || '';
  n.endTime.value = data.endTime || '';
  n.endWeather.value = data.endWeather || '';
  n.notes.value = data.notes || '';
  showNotesView();
}

function showNotesView() {
  focusNextNotesField();
}

function handleTrailChange(event) {
  const select = event.currentTarget;
  const choice = select.value;

  if (choice === "")
    return;

  if (choice === "cancel") {
    select.hidden = true;
    segmentChoices = [];
    ui.log.search.focus();
    return;
  }

  const selection = segmentChoices[Number(choice)];

  if (!selection)
    throw new Error(`Invalid segment choice "${select.value}"`);

  select.hidden = true;

  transitionLeg(selection);

  setupUndo();

  renderLogView();
  showLogView();
  renderControls();
}

function transitionLeg(choice) {
  const route = survey.route;

  flushPendingStores();

  undoCache = {
    phase: survey.phase,
    currentLeg: route.currentLeg,
  };

  if (survey.phase === SURVEY_PHASE.START) {
    route.currentLeg = {
      startedAt: formatTimestamp(),
      ...choice.nextSegment
    };

    setSurveyPhase(SURVEY_PHASE.FIELD);
    storeRoute();
    storeCurrentLog();
    return;
  }

  const completedLeg = choice.completedLeg;
  const legId = makeUniqueLegId(completedLeg.id);
  completedLeg.id = legId;
  undoCache.completedLegId = legId;

  route.legs.push(completedLeg);

  survey.completedLogs[legId] = survey.currentLog;

  storeCompletedLog(legId);

  route.currentLeg = {
    startedAt: formatTimestamp(),
    ...choice.nextSegment
  };

  survey.currentLog = [];

  storeRoute();
  storeCurrentLog();
}

function undoRouteTransition() {
  if (!undoCache)
    throw new Error("There is no route transition to undo");

  const u = undoCache;
  const r = survey.route;
  const legId = u.completedLegId;
  const phase = u.phase;
  const phaseBeforeUndo = survey.phase;

  flushPendingStores();

  if (legId) {
    const completedLeg = r.legs.at(-1);
    if (!completedLeg || completedLeg.id !== legId)
      throw new Error("Route does not match the undo record");

    if (!Object.hasOwn(survey.completedLogs, legId))
      throw new Error(`missing completed log "${legId}"`);
    survey.currentLog = survey.completedLogs[legId];
  }

  // Save the restored sightings while the completed copy still exists.
  // If a later write fails, neither copy has been deleted.
  storeCurrentLog();

  clearUndo();
  r.currentLeg = u.currentLeg;
  if (legId)
    r.legs.pop();

  storeRoute();
  setSurveyPhase(phase);

  if (phaseBeforeUndo === SURVEY_PHASE.END) {
    survey.notes.endTime = "";
    storeNotes();
  }

  // Only discard the completed copy after the restored state is stored.
  if (legId)
    clearCompletedLog(legId);

  currentView = VIEW.LOG;
  renderControls();
  renderView();
  populateTrailSelector();
}

function clearUndo() {
  const endUndoVisible = !ui.message.undoBtn.hidden;

  clearTimeout(undoTimer);
  undoTimer = null;
  undoCache = null;

  ui.log.undoBtn.hidden = true;
  ui.message.undoBtn.hidden = true;

  if (endUndoVisible) {
    clearMessage();
  }
}

function setupUndo(showInMessage = false) {
  clearTimeout(undoTimer);
  ui.log.undoBtn.hidden = false;

  if (showInMessage) {
    showMessage("Survey ended", 0);
    ui.message.undoBtn.hidden = false;
  } else {
    ui.message.undoBtn.hidden = true;
  }

  undoTimer = setTimeout(() => clearUndo(), 15000);
}

function makeUniqueLegId(baseId) {
  if (!Object.hasOwn(survey.completedLogs, baseId))
    return baseId;

  let occurrence = 2;
  let legId = `${baseId}.${occurrence}`;

  while (Object.hasOwn(survey.completedLogs, legId)) {
    occurrence++;
    legId = `${baseId}.${occurrence}`;
  }

  return legId;
}

// --- MESSAGES and DIALOGS
function showMessage(text, duration = 30000) {
  if (messageTimeoutId) {
    clearTimeout(messageTimeoutId);
    messageTimeoutId = null;
  }

  ui.message.undoBtn.hidden = true;
  ui.message.text.textContent = text;
  ui.message.panel.hidden = false;

  if (duration > 0)
    messageTimeoutId = setTimeout(() => { clearMessage(); },duration);
}

function clearMessage() {
  if (messageTimeoutId) {
    clearTimeout(messageTimeoutId);
    messageTimeoutId = null;
  }
  ui.message.panel.hidden = true;
  ui.message.text.textContent = "";
  ui.message.undoBtn.hidden = true;
}

function setStateMessage(text) {
  ui.message.statePanel.textContent = text;
  ui.message.statePanel.hidden = false;
}

function clearStateMessage() {
  ui.message.statePanel.hidden = true;
  ui.message.statePanel.textContent = "";
}

function chooseAction(question, actions) {
  if (activeChoiceOverlay)
    return Promise.resolve(null);

  return new Promise(resolve => {
    const overlay = document.createElement('div');
    activeChoiceOverlay = overlay;

    function finish(value) {
      overlay.remove();
      activeChoiceOverlay = null;
      resolve(value);
    }

    overlay.className = 'choiceOverlay';
    overlay.appendChild(makeChoicePanel(question, actions, finish));
    document.body.appendChild(overlay);
    overlay.querySelector('button')?.focus();
  });
}

function makeChoicePanel(question, actions, finish) {
  const panel = document.createElement('div');
  panel.className = 'choicePanel';

  const text = document.createElement('div');
  text.className = 'choiceQuestion';
  text.textContent = question;

  const buttons = document.createElement('div');
  buttons.className = 'choiceButtons';

  for (const action of actions) {
    const button = document.createElement('button');
    button.textContent = action.label;

    button.addEventListener('click', () => {
      finish(action.value);
    });
    buttons.appendChild(button);
  }
  panel.appendChild(text);
  panel.appendChild(buttons);
  return panel;
}

// --- REFRESH and SERVICE WORKER ACTIVATION
async function refreshOrReloadApp() {
  if (refreshing)
    return;

  let latest = null;
  let checkFailed = false;
  try {
    latest = await checkForUpdate();
  } catch (error) {
    checkFailed = true;
    console.warn("Update check failed", error);
  }

  if (latest) {
    const doUpdate = await chooseAction(
      `Newer version ${latest.version} is available.\n\n` +
      "Upgrade now? Requires a reliable internet connection.", [
        { value: true, label: "Upgrade" },
        { value: false, label: "Use current" }
    ]);
    if (doUpdate) {
      await refreshApp();
      return;
    }
  }

  const question = checkFailed
    ? "Could not fetch the latest version. Reload the cached app?"
    : "Reload the current cached app?";
  const reload = await chooseAction(question, [
    { value: true, label: "Reload" },
    { value: false, label: "Cancel" }
  ]);
  if (!reload)
    return;

  reloadCachedApp();
}

function reloadCachedApp() {
  flushPendingStores();
  const skipUpdateCheckKey = `FoE:survey:${location.pathname}:skipUpdateCheckOnce`;
  sessionStorage.setItem(skipUpdateCheckKey, "true");
  location.reload();
}

async function refreshApp() {
  if (refreshing)
    return;

  refreshing = true;
  let reloading = false;
  let stagingName = null;
  let cacheName = null;
  let discardNewCache = false;
  const panels = [ui.header.panel, ui.log.view, ui.notes.view,
    ui.message.panel, ui.message.statePanel];
  const previousInert = panels.map(panel => panel.inert);

  try {
    clearTransients();
    flushPendingStores();
    panels.forEach(panel => { panel.inert = true; });
    ui.refreshBlock.hidden = false;
    document.activeElement?.blur();
    showMessage("Refreshing...");

    // Phase 1: obtain configuration without changing the current cache.
    let freshVersion;
    let staging;
    let appShell;
    try {
      if (!navigator.onLine)
        throw new Error("Offline");
      freshVersion = await loadVersion(true);
      if (version && freshVersion.version === version.version) {
        reloadCachedApp();
        reloading = true;
        return;
      }

      stagingName = `FoE:survey:${freshVersion.branch}:staging:${Date.now()}`;
      staging = await caches.open(stagingName);
      const response = await fetch(makeRefreshRequest("./shell-config.js"));
      if (!response.ok)
        throw new Error("Failed to fetch shell-config.js");
      const shellText = await response.clone().text();
      const config = (new Function(shellText +
        '\nreturn { CACHE_NAME, APP_SHELL };'))();
      cacheName = config.CACHE_NAME;
      appShell = config.APP_SHELL;
      if (cacheName !== `FoE:survey:${freshVersion.version}` ||
          cacheName === getCurrentCacheName() ||
          !Array.isArray(appShell) || appShell.length === 0)
        throw new Error("Invalid or inconsistent shell configuration");
      await staging.put(new Request("./shell-config.js"), response);
    } catch (error) {
      console.error("Refresh configuration failed", error);
      showMessage("Could not prepare the upgrade. Keeping the current app.");
      return;
    }

    // Phase 2: download and verify a complete staging cache.
    try {
      for (const file of appShell) {
        const request = new Request(file);
        if (await staging.match(request))
          continue;
        const response = await fetch(makeRefreshRequest(file));
        if (!response.ok)
          throw new Error(`Failed to refresh ${file}`);
        await staging.put(request, response);
      }
      await verifyCacheContains(staging, appShell);
      const response = await staging.match("./version.json");
      if (!response || (await response.json()).version !== freshVersion.version)
        throw new Error("Staging version mismatch");
    } catch (error) {
      console.error("Refresh download failed", error);
      showMessage("Upgrade download failed. Keeping the current app.");
      return;
    }

    // Phase 3: populate the new version's cache; never replace the active one.
    try {
      discardNewCache = !await caches.has(cacheName);
      await copyStagingToCache(staging, cacheName, appShell);
    } catch (error) {
      console.error("Refresh cache copy failed", error);
      showMessage("Could not store the upgrade. Keeping the current app.");
      return;
    }

    // Phase 4: activation can complete even if our wait times out.
    // Retain both version caches once we start working with the new worker.
    discardNewCache = false;
    try {
      if (!await activateMatchingWaitingWorker(cacheName))
        throw new Error("No matching service worker is available");
    } catch (error) {
      console.error("Refresh worker activation failed", error);
      try {
        const controller = navigator.serviceWorker?.controller;
        const info = controller && await getServiceWorkerCacheInfo(controller, 3000);
        if (!info || info.cacheName !== cacheName) {
          showMessage("Upgrade activation could not be confirmed. " +
            "Cached versions have been retained. Please try again.");
          return;
        }
      } catch (checkError) {
        console.error("Could not determine the controlling worker", checkError);
        showMessage("Could not confirm which app version is active. " +
          "Cached versions have been retained. Please try again.");
        return;
      }
    }

    // Phase 5: confirmed control. Cleanup is best effort, not part of activation.
    try {
      await deleteOldAppCaches(cacheName);
    } catch (error) {
      console.warn("Upgrade succeeded, but old-cache cleanup failed", error);
    }
    showMessage("Refresh complete", 5000);
    location.reload();
    reloading = true;
  } catch (error) {
    console.error("Refresh failed", error);
    showMessage("Refresh failed: " + error.message);
  } finally {
    for (const name of [stagingName, discardNewCache ? cacheName : null]) {
      if (!name)
        continue;
      try {
        await caches.delete(name);
      } catch (error) {
        console.warn("Could not delete temporary refresh cache", name, error);
      }
    }
    refreshing = false;
    if (!reloading) {
      panels.forEach((panel, index) => { panel.inert = previousInert[index]; });
      ui.refreshBlock.hidden = true;
    }
  }
}

async function deleteOldAppCaches(cacheName) {
  const match = cacheName.match(/^FoE:survey:([^:]+):/);
  if (!match)
    throw new Error("Cannot identify cache family: " + cacheName);
  const prefix = `FoE:survey:${match[1]}:`;
  for (const name of await caches.keys()) {
    if (name !== cacheName && name.startsWith(prefix))
      await caches.delete(name);
  }
}

function makeRefreshRequest(url) {
  return new Request(url, {
    cache: "reload",
    headers: {
      "X-Survey-Refresh": "true"
    }
  });
}

async function waitForWorkerInstallation(worker, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if ( worker.state === "installed" || worker.state === "activated")
      return worker;

    if (worker.state === "redundant")
      throw new Error( "New service worker installation failed");

    const remaining = deadline - Date.now();

    if (remaining <= 0)
      throw new Error("Timed out waiting for new service worker to install");

    const stateChange = await waitForEvent(worker, "statechange", remaining);

    if (!stateChange)
      throw new Error( "Timed out waiting for new service worker to install");
  }
}

async function activateMatchingWaitingWorker(expectedCacheName) {
  if (!('serviceWorker' in navigator))
    return false;

  // An earlier attempt may have activated the worker but missed confirmation.
  const controller = navigator.serviceWorker.controller;
  if (controller) {
    const info = await getServiceWorkerCacheInfo(controller, 3000);
    if (info.cacheName === expectedCacheName)
      return true;
  }

  let reg = await navigator.serviceWorker.getRegistration();
  if (!reg)
    return false;

  reg = await reg.update();

  let worker = reg.installing || reg.waiting;

  if (!worker)
    return false;

  worker = await waitForWorkerInstallation(worker, 15000);

  const info = await getServiceWorkerCacheInfo(worker, 3000);

  if (info.cacheName !== expectedCacheName)
    throw new Error(
      `Waiting service worker cache mismatch: expected ${expectedCacheName}, ` +
      `got ${info.cacheName || 'unknown'}`
    );

  if (navigator.serviceWorker.controller !== worker) {
    const controllerChange =
      waitForEvent(navigator.serviceWorker, "controllerchange", 5000);

    if (worker.state !== "activated")
      worker.postMessage({ type: 'SKIP_WAITING' });

    await controllerChange;
    if (navigator.serviceWorker.controller !== worker)
      throw new Error(
       "Timed out waiting for new service worker to take control"
      );
  }

  const activeController = navigator.serviceWorker.controller;
  if (!activeController)
    return false;
  const activeInfo = await getServiceWorkerCacheInfo(activeController, 3000);
  if (activeInfo.cacheName !== expectedCacheName)
    throw new Error("Unexpected service worker took control");
  return true;
}

function getServiceWorkerCacheInfo(worker, timeoutMs) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();

    const timeout = setTimeout(() => {
      channel.port1.close();
      reject(new Error('Timed out waiting for service worker cache info'));
    }, timeoutMs);

    channel.port1.onmessage = event => {
      clearTimeout(timeout);
      channel.port1.close();

      const msg = event.data;
      if (!msg || msg.type !== 'CACHE_INFO') {
        reject(new Error('Unexpected service worker cache info response'));
        return;
      }

      resolve(msg);
    };

    worker.postMessage({ type: 'GET_CACHE_INFO' }, [channel.port2]);
  });
}

function waitForEvent(target, eventName, timeoutMs) {
  let resolveResult;
  let timeout;
  let finished = false;

  function finishWait(event) {
    if (finished)
      return;

    finished = true;

    clearTimeout(timeout);
    target.removeEventListener(eventName, finishWait);

    resolveResult(event || null);
  }

  const result = new Promise(resolve => {
    resolveResult = resolve;
  });

  target.addEventListener(eventName, finishWait);

  timeout = setTimeout(
    finishWait,
    timeoutMs
  );

  return result;
}

function getCurrentCacheName() {
  if (typeof CACHE_NAME === "string")
    return CACHE_NAME;
  return null;
}

async function copyStagingToCache(staging, cacheName, appShell) {
  const target = await caches.open(cacheName);

  for (const file of appShell) {
    const req = new Request(file);
    const res = await staging.match(req);
    if (!res)
      throw new Error(`Staging missing ${file}`);

    await target.put(req, res.clone());
  }

  await verifyCacheContains(target, appShell);
}

async function verifyCacheContains(cache, appShell) {
  for (const file of appShell) {
    const req = new Request(file);
    const res = await cache.match(req);
    if (!res)
      throw new Error(`Cache missing ${file}`);
  }
}

// --- SURVEY LIFECYCLE and PERSISTENCE ---
function createSurvey() {
  const now = new Date();
  const date = formatDate(now);
  let startTime = formatTime(now);

  // Sandy prefers the nominal start time as the default.
  // If necessary it can be hand edited
  startTime = "8:00 am";

  return {
    phase: SURVEY_PHASE.START,
    notes: {
      date: date,
      participants: "",
      startTime: startTime,
      startWeather: "",
      endTime: "",
      endWeather: "",
      notes: ""
    },
    route: {
      currentLeg: null,
      legs: []
    },
    currentLog: [],
    completedLogs: {}
  };
}

function newSurvey() {
  if (survey) {
    // Existing Survey - ask first
    const ok = confirm("Delete current survey and start a new one?");
    if (!ok)
      return;
  }

  // remove old survey state

  cancelPendingStores();

  clearTransients();

  // clearStoredSurvey also removes surveyExists
  clearStoredSurvey();

  clearSurveyUI();


  // Create new survey and store it

  survey = createSurvey();

  currentView = VIEW.NOTES;

  storeSurvey();
  writeStoredSection(storageKey("surveyExists"), "true");

  // now we're in active state
  setAppState(APP_STATE.ACTIVE);
}

function startSurvey() {
  
  // verify starting fields: date, time, weather, participants
  if (!startInfoComplete()) {
    showMessage("Fill in the starting information first");
    focusNextNotesField();
    return;
  }

  flushPendingStores();

  currentView = VIEW.LOG;

  renderControls();
  renderView();
  
  populateTrailSelector();

  // focus selector
  ui.log.trailSelect.focus();
}

async function endSurvey() {
  if (!survey)
    throw new Error("endSurvey called with no active survey!");

  if (survey.phase !== SURVEY_PHASE.FIELD ||
    survey.route.currentLeg === null) {
    throw new Error("Cannot end a survey without a current leg");
  }

  clearTransients();

  flushPendingStores();

  const currentLeg = survey.route.currentLeg;
  const startPost = getSurveyStartPost();

  const directPath = findDirectPathHome(
    currentLeg, startPost, trailNetwork.segmentsByPost
  );

  if (directPath) {
    const completedLeg = rollUpCompletedLeg(currentLeg, directPath);
    const trailName =
      trailNetwork.trails[completedLeg.trailId] || completedLeg.trailId;

    const rejected = (!confirm(`Did you finish on ${trailName} ` +
      `${completedLeg.fromPost} - ${completedLeg.toPost}?`));

    if (rejected) {
      await offerEndFallback(rejected);
    } else {
      finishSurveyWithLeg(completedLeg);
    }
 
    return;
  }

  await offerEndFallback();
}

function getSurveyStartPost() {
  const legs = survey.route.legs;

  if (legs.length)
    return legs[0].fromPost;

  return survey.route.currentLeg.fromPost;
}

function findDirectPathHome(currentLeg, startPost, segmentsByPost) {
  let incoming = currentLeg;
  const path = [];

  while (incoming) {
    path.push(incoming);

    if (incoming.toPost === startPost)
      return path;

    const outgoing = segmentsByPost.get(incoming.toPost) || [];

    incoming = outgoing.find(segment =>
      !isReverseSegment(segment, incoming) &&
      segment.trailId === currentLeg.trailId) || null;
  }

  return null;
}

async function offerEndFallback(rejected = false) {
  const currentLeg = survey.route.currentLeg;
  let different = "";

  if (rejected)
    different = "different ";

  const choice = await chooseAction(
    `I couldn't trace a ${different}path back from ${currentLeg.fromPost} to the start. ` +
    "You can use 'Next' to record more of the route", [
      { value: "continue", label: "Keep going" },
      { value: "endHere", label: `End at ${currentLeg.toPost}` }
    ]
  );

  if (choice === "endHere") {
    const currentLeg = survey.route.currentLeg;

    const completedLeg = rollUpCompletedLeg(currentLeg, [currentLeg]);

    finishSurveyWithLeg(completedLeg);
  }
}

function finishSurveyWithLeg(completedLeg) {
  const route = survey.route;

  completedLeg.id = makeUniqueLegId(completedLeg.id);

  undoCache = {
    phase: survey.phase,
    currentLeg: route.currentLeg,
    completedLegId: completedLeg.id
  }
  setupUndo(true);

  route.legs.push(completedLeg);

  survey.completedLogs[completedLeg.id] = survey.currentLog;

  storeCompletedLog(completedLeg.id);

  route.currentLeg = null;
  survey.currentLog = [];

  storeRoute();
  storeCurrentLog();

  survey.notes.endTime = formatTime(new Date());
  storeNotes();

  setSurveyPhase(SURVEY_PHASE.END);

  currentView = VIEW.NOTES;
  renderView();
  focusField(ui.notes.endWeather);
}

function storeSurvey() {
  if (!survey)
    return;

  storePhase();
  storeNotes();
  storeRoute();
  storeCurrentLog();

  for (const leg of survey.route.legs)
    storeCompletedLog(leg.id);
}

function loadSurvey() {

  try {
    const surveyExists = localStorage.getItem(storageKey("surveyExists"));
    if (!surveyExists)
      return null;

    const survey = {};

    // These should all have been created and stored in newSurvey()
    survey.phase = loadPhase();
    survey.notes = loadNotes();
    survey.route = loadRoute(survey.phase);
    survey.currentLog = loadCurrentLog();
    survey.completedLogs = loadCompletedLogs(survey.route);

    return survey;

  } catch(e) {
    showMessage("Survey data appears corrupted. Please refresh " +
      "and then start a new survey..");
    console.error('Bad survey data', e);
    return null;
  }
}

function clearStoredSurvey() {
  clearAppStorage();
}

function clearAppStorage() {
  const prefix = `${STORAGE_TAG}:`;

  const keys = [];

  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);

    if (key?.startsWith(prefix))
      keys.push(key);
  }

  for (const key of keys)
    localStorage.removeItem(key);
}

function loadSection(key) {
  const raw = localStorage.getItem(key);
  // never stored
  if (raw === null)
    return null;

  try {
    const data = JSON.parse(raw);

    // explicit null
    if (data === null)
      throw new Error(`Null data in ${key}`);

    return data;

  } catch (e) {
    console.error(`Invalid ${key}`, e);
    throw new Error(`Corrupt survey data: ${key}`);
  }
}

function loadPhase() {
  const phase = loadSection(storageKey("phase"));

  if (!isValidSurveyPhase(phase))
    throw new Error("Bad survey phase");

  return phase;
}

function storePhase() {
  const value = JSON.stringify(survey.phase);
  writeStoredSection(storageKey('phase'), value);
}

function loadNotes() {
  const notes = loadSection(storageKey("notes"));

  return normalizeNotes(notes);
}

function loadRoute(phase) {
  const route = loadSection(storageKey("route"));

  return normalizeRoute(route, phase);
}

function loadCurrentLog() {
  const currentLog = loadSection(storageKey("logs.current"));

  return normalizeCurrentLog(currentLog);
}

function loadCompletedLogs(route) {

  // how much do we have to validate route before using it?  It should be pretty validated.  Maybe just make sure it exists so we don't blow up?

  const completedLogs = {};

  for (const leg of route.legs) {

    if (!Object.hasOwn(completedLogs, leg.id))
      completedLogs[leg.id] = loadCompletedLog(leg.id);
  }

  return completedLogs;
}

function loadCompletedLog(legId) {
  const log = loadSection(storageKey(`logs.${legId}`));

  return normalizeLogEntries(log, `logs.${legId}`);
}

function storeNotes() {
  const value = JSON.stringify(survey.notes);
  writeStoredSection(storageKey('notes'), value);
}

function storeRoute() {
  const value = JSON.stringify(survey.route);
  writeStoredSection(storageKey('route'), value);
}

function storageKey(key) {
  return `${STORAGE_TAG}:${key}`;
}

function writeStoredSection(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    console.error("Storage write failed", key, error);
    throw error;
  }
}

function storeCurrentLog() {
  const value = JSON.stringify(survey.currentLog);
  writeStoredSection(storageKey('logs.current'), value);
}

function storeCompletedLog(legId) {
  const value = JSON.stringify(survey.completedLogs[legId]);
  writeStoredSection(storageKey(`logs.${legId}`), value);
}

function clearCompletedLog(legId) {
  delete survey.completedLogs[legId];
  localStorage.removeItem(storageKey(`logs.${legId}`));
}

function debounce(fn, delay = 2500) {
  let timer = null;

  return function (...args) {
    clearTimeout(timer);

    timer = setTimeout(() => {
      fn.apply(this, args);
    }, delay);
  };
}

function flushableDebounce(fn, delay = 1500, registry = null) {
  let timer = null;
  let lastThis = null;
  let lastArgs = null;

  function run() {
    timer = null;
    fn.apply(lastThis, lastArgs);
    lastThis = null;
    lastArgs = null;
  }

  function debounced(...args) {
    lastThis = this;
    lastArgs = args;

    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }

  debounced.flush = () => {
    if (!timer) return;

    clearTimeout(timer);
    run();
  };

  debounced.cancel = () => {
    clearTimeout(timer);
    timer = null;
    lastThis = null;
    lastArgs = null;
  };

  registry?.push(debounced);

  return debounced;
}

function cancelPendingStores() {
  pendingStores.forEach(fn => fn.cancel());
}

function flushPendingStores() {
  pendingStores.forEach(fn => fn.flush());
}

// --- SEARCH and AUTOCOMPLETE ---
function search(q) {
  q = normalizeQuery(q);

  if (q.length < 2)
    return [];

  const qWord = " " + q;
  const qJoined = q.replace(/\s+/g, "");

  const starts = [];
  const wordStarts = [];
  const joined = [];
  const contains = [];

  for (const item of species) {
    const common = item.commonNorm;
    const scientific = item.scientificNorm;
    const commonJoined = item.commonJoined;

    if (common.startsWith(q) || scientific.startsWith(q)) {
      starts.push(item);
    } else if (common.includes(qWord) || scientific.includes(qWord)) {
      wordStarts.push(item);
    } else if (commonJoined.includes(qJoined)) {
      joined.push(item);
    } else if (common.includes(q) || scientific.includes(q)) {
      contains.push(item);
    }
  }

  return [
    ...starts,
    ...wordStarts,
    ...joined,
    ...contains
  ].slice(0, 30);
}

function clearSpeciesResults(container) {
  container.replaceChildren();
  container.hidden = true;
}

function appendSpeciesResults(container, list, handleSelection) {
  container.replaceChildren();
  container.hidden = false;
  container.scrollTop = 0;

  if (list.length === 0) {
    const div = document.createElement("div");
    div.className = "item";
    div.textContent = "No matches";
    container.appendChild(div);
    return;
  }

  for (const item of list) {
    const div = document.createElement("div");
    div.className = "resultItem";

    appendPlantLabel(
      div,
      item.commonName,
      item.scientificName
    );

    div.addEventListener("click", () => {
      handleSelection(item);
    });

    container.appendChild(div);
  }
}

function positionResults() {

  if (!ui.log.search || !ui.log.results)
    return;

  const searchRect = ui.log.search.getBoundingClientRect();

  const panelRect = ui.log.view.getBoundingClientRect();

  // distance from top of logView
  const top = searchRect.bottom - panelRect.top;

  ui.log.results.style.top = `${top}px`;

  // make it cover everything below search
  ui.log.results.style.height = `${panelRect.bottom - searchRect.bottom}px`;
}

function alsoSearch(q) {
  q = normalizeQuery(q);

  if (q.length < 2)
    return [];

  const qWord = " " + q;
  const qJoined = q.replace(/\s+/g, "");

  const starts = [];
  const wordStarts = [];
  const joined = [];
  const contains = [];

  for (const item of alsoSeen) {
    const name = item.norm;
    const joined = item.joined;

    if (name.startsWith(q)) {
      starts.push(item);
    } else if (name.includes(qWord)) {
      wordStarts.push(item);
    } else if (joined.includes(qJoined)) {
      joined.push(item);
    } else if (name.includes(q)) {
      contains.push(item);
    }
  }

  return [
    ...starts,
    ...wordStarts,
    ...joined,
    ...contains
  ].slice(0, 30);
}

function clearAlsoResults(container) {
  container.replaceChildren();
  container.hidden = true;
}

function handleParticipantInput(e) {
  const input = e.target;
  // only autocomplete at end
  if (
    input.selectionStart !== input.value.length ||
    input.selectionEnd !== input.value.length
   ) {
    hideParticipantResults();
    return;
   }
  const current =
    input.value
      .split(/\s*,\s*/)
      .at(-1)
      .trim();

  const matches = matchParticipants(current);

  renderParticipantResults(matches);
}

function matchParticipants(input) {

  const current =
    input
      .trim()
      .toLowerCase();

  if (current.length < 1)
    return [];

  return participants
    .filter(person =>
      person
        .toLowerCase()
        .startsWith(current)
    )
    .slice(0, 6);
}

function renderParticipantResults(list) {

  const box = ui.notes.participants.parentElement.querySelector("#participantResults");

  box.innerHTML = "";

  if (!list.length) {
    box.style.display = "none";
    return;
  }

  box.style.display = "block";

  for (const name of list) {

    const div = document.createElement("div");

    div.textContent = name;
    div.className = "resultItem";

    div.onclick = () => {
      insertParticipant(name);
    };

    box.appendChild(div);
  }
}

function insertParticipant(name) {

  const input = ui.notes.participants;

  const pieces =
    input.value
      .split(",")
      .map(s => s.trim());

  // replace current token
  pieces[pieces.length - 1] = name;

  input.value = pieces.join(", ") + ", ";

  survey.notes.participants = input.value;
  storeNotesLater.cancel();
  storeNotes();

  input.focus();

  // move caret to end (important on mobile)
  input.setSelectionRange(input.value.length, input.value.length);

  hideParticipantResults();
}

function hideParticipantResults(e) {
  const box = document.getElementById("participantResults");
  const input = ui.notes.participants;
  if (!box)
    return;

  if (e && (box.contains(e.target) || input.contains(e.target))) return;
  box.innerHTML = "";
  box.style.display = "none";
}

// --- LOG ENTRIES ---
function handleMainSearchInput(event) {
  handleSearchInput(
    event.currentTarget,
    ui.log.results,
    handleMainSearchSelection
  );
}

function handleEntrySearchInput(event) {
  handleSearchInput(
    event.currentTarget,
    ui.log.entryEditor.results,
    handleEntrySearchSelection
  );
}

function handleSearchInput(input, resultsContainer, selectResult) {
  clearTimeout(searchTimer);

  searchTimer = setTimeout(() => {
    searchTimer = null;

    const query = input.value.trim();

    if (query.length < 2) {
      clearSpeciesResults(resultsContainer);
      return;
    }

    const matches = search(query);

    appendSpeciesResults(
      resultsContainer,
      matches,
      selectResult
    );
  }, 100);
}

function handleMainSearchSelection(item) {
  if (!addSighting(item))
    return;

  ui.log.search.value = "";
  clearSpeciesResults(ui.log.results);
  refocusAfterSelection(ui.log.search);
}

function handleEntrySearchSelection(item) {
  const context = entryEditorContext;
  if (!context)
    throw new Error("Entry search selection has no context");

  let succeeded;

  if (context.action === "edit") {
    succeeded = editSighting(context, item);
  } else if (context.action === "insert") {
    succeeded = insertSightingBefore(context, item);
  } else {
    throw new Error(`Unknown entry editor action "${context.action}"`);
  }

  // Leave the editor open if the user rejected a duplicate.
  if (succeeded)
    closeEntryEditor();
}

function addSighting(item) {
  if (!survey) {
    alert("No active survey");
    return false;
  }

  const entries = survey.currentLog;

  if (!confirmDuplicateSighting(entries, item))
    return false;

  const entry = createSightingEntry(item);
  entries.push(entry);

  clearUndo();
  storeCurrentLog();

  const row = createLogRow(entry, null);
  ui.log.log.prepend(row);
  highlightLogRow(row);

  return true;
}

function insertSightingBefore(context, item) {
  const entries = getLogEntries(context.legId);
  const index = entries.indexOf(context.entry);

  if (index < 0)
    throw new Error("Could not find insertion point");

  const entry = createSightingEntry(item);

  if (!confirmDuplicateSighting(entries, item))
    return false;

  entries.splice(index, 0, entry);

  const newRow = createLogRow(entry, context.legId);
  context.row.after(newRow);

  clearUndo();
  storeLogEntries(context.legId);
  showLogView();

  return true;
}

function editSighting(context, item) {
  const entries = getLogEntries(context.legId);
  const entry = context.entry;

  if (!entries.includes(entry))
    throw new Error("Could not find entry to edit");

  if (!confirmDuplicateSighting(entries, item, entry))
    return false;

  setEntrySpecies(entry, item);

  context.row.replaceWith(createLogRow(entry, context.legId));

  clearUndo();
  storeLogEntries(context.legId);
  showLogView();

  return true;
}

function setEntrySpecies(entry, item) {
  entry.commonName = item.displayCommon;
  entry.scientificName = item.scientificName;

  return entry;
}

function createSightingEntry(item) {
  const entry = {
    note: "",
    time: formatTimestamp()
  };

  return setEntrySpecies(entry, item);
}

function getLogEntries(legId) {
  if (legId === null)
    return survey.currentLog;

  const entries = survey.completedLogs[legId];

  if (!entries)
    throw new Error(`Missing completed log "${legId}"`);

  return entries;
}

function storeLogEntries(legId) {
  if (legId === null)
    storeCurrentLog();
  else
    storeCompletedLog(legId);
}

function confirmDuplicateSighting(entries, item, excludedEntry = null) {
  const duplicate = entries.some(entry =>
    entry !== excludedEntry &&
    entry.commonName === item.displayCommon
  );

  if (!duplicate)
    return true;

  return confirm(
    `"${item.displayCommon}" is already recorded on this leg. Add it anyway?`
  );
}

function highlightLogRow(row) {
  row.style.background = '#e6ffe6';
  setTimeout(() => row.style.background = '', 400);
}

function createLogRow(entry, legId) {
  const div = document.createElement('div');
  div.className = 'item';

  const row = document.createElement('div');
  row.className = 'logRow';

  // Left side (names)
  const label = document.createElement('div');
  label.style.flex = '1';

  appendPlantLabel(label, entry.commonName, entry.scientificName);

  // Right side (note)
  const note = document.createElement('textarea');
  note.className = 'logNote'
  note.value = entry.note || '';
  note.placeholder = 'note';
  note.rows = 1;
  note.autocapitalize = "none";

  // initial size AFTER attachment/layout
  requestAnimationFrame(() => resizeNote(note));

  // auto-grow + store
  note.addEventListener('input', () => {
    resizeNote(note, true);
    entry.note = note.value;
    if (legId === null)
      storeCurrentLogLater();
    else
      storeCompletedLogLater(legId);
  });

  note.addEventListener('focus', () => {
    resizeNote(note, true);
  });

  note.addEventListener('blur', () => {
    resizeNote(note, false);
    if (legId === null)
      storeCurrentLogLater.flush();
    else
      storeCompletedLogLater.flush();
  });

  row.appendChild(label);
  row.appendChild(note);

  const editBtn = document.createElement("button");
  editBtn.textContent = HAMBURGER;
  editBtn.className = "editBtn";
  editBtn.type = "button";
  editBtn.setAttribute("aria-label", `Edit ${entry.commonName}`);
  editBtn.setAttribute("aria-haspopup", "menu");

  editBtn.addEventListener("click", () => {
    openLogEntryMenu(editBtn, div, entry, legId);
  });

  row.appendChild(editBtn);
  div.appendChild(row);
  return div;
}

function appendPlantLabel(parent, commonName, scientificName) {
  const common = document.createElement('span');
  common.className = 'common';
  common.textContent = commonName;

  const scientific = document.createElement('span');
  scientific.className = 'scientific';
  scientific.textContent = scientificName;

  parent.appendChild(common);
  parent.appendChild(scientific);
}


function openLogEntryMenu(button, row, entry, legId) {
  const sameButton = entryMenuContext?.button === button;

  clearTransients();

  flushPendingStores();

  if (sameButton)
    return;

  entryMenuContext = {button, row, entry, legId};

  const menu = ui.log.entryMenu;
  menu.hidden = false;
  button.setAttribute("aria-expanded", "true");
  positionLogEntryMenu();
  if (entryMenuContext) {
    menu.querySelector("button")?.focus({ preventScroll: true });
    // Focusing the menu can collapse a note and dismiss the keyboard.
    positionLogEntryMenu();
  }
}

function positionLogEntryMenu() {
  const context = entryMenuContext;
  if (!context)
    return;

  if (!context.row.isConnected || ui.log.view.hidden) {
    closeLogEntryMenu(false);
    return;
  }

  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
  const logRect = ui.log.log.getBoundingClientRect();
  const visibleTop = Math.max(viewportTop, logRect.top);
  const visibleBottom = Math.min(viewportBottom, logRect.bottom);
  const rowRect = context.row.getBoundingClientRect();

  if (rowRect.bottom <= visibleTop || rowRect.top >= visibleBottom) {
    // Returning focus here could scroll an offscreen entry back into view.
    closeLogEntryMenu(false);
    return;
  }

  const menu = ui.log.entryMenu;
  const height = menu.getBoundingClientRect().height;
  const centeredTop = (rowRect.top + rowRect.bottom - height) / 2;
  const top = Math.max(visibleTop + 4,
    Math.min(centeredTop, visibleBottom - height - 4));
  const buttonRect = context.button.getBoundingClientRect();

  menu.style.top = `${top}px`;
  menu.style.right = `${Math.max(4, window.innerWidth - buttonRect.right)}px`;
}

function closeLogEntryMenu(restoreFocus = true) {
  const target = entryMenuContext;

  ui.log.entryMenu.hidden = true;
  entryMenuContext = null;

  if (target) {
    target.button.setAttribute("aria-expanded", "false");
    if (restoreFocus)
      target.button.focus();
  }
}

function handleLogEntryMenuChoice(event) {
  const action = event.target.dataset.action;
  const context = entryMenuContext;

  if (!context || !action)
    return;

  closeLogEntryMenu();

  switch (action) {
    case "delete":
      deleteLogEntry(context);
      break;

    case "edit":
      openEntryEditor("edit", context);
      break;

    case "insert":
      openEntryEditor("insert", context);
      break;

    case "cancel":
      break;
  }
}

function deleteLogEntry(context) {
  let entries;
  const entry = context.entry;
  
  if (!confirm( `Delete "${entry.commonName}"?`))
    return false;

  const legId = context.legId;

  if (legId === null) {
    entries = survey.currentLog;
  } else {
    entries = survey.completedLogs[legId];
    if (!entries)
      throw new Error(`Missing completed log "${legId}"`);
  }

  const index = entries.indexOf(context.entry);

  if (index < 0)
    throw new Error("Could not find log entry to delete");

  entries.splice(index, 1);

  if (legId === null)
    storeCurrentLog();
  else
    storeCompletedLog(legId);

  context.row.remove();

  return true;
}

function openEntryEditor(action, menuContext) {
  let row = menuContext.row;
  let legId = menuContext.legId;
  let entry = menuContext.entry;
  clearTransients();

  entryEditorContext = { action, row, legId, entry };

  const actionLabel =
    action === "edit" ? "Edit" : "Insert below";

  ui.log.entryEditor.context.textContent =
    `${actionLabel}: ${entry.commonName}`;

  ui.log.entryEditor.search.value = "";
  clearSpeciesResults(ui.log.entryEditor.results);

  ui.log.entryEditor.overlay.hidden = false;
  ui.log.entryEditor.search.focus();
}

function closeEntryEditor() {
  clearTimeout(searchTimer);
  searchTimer = null;

  ui.log.entryEditor.search.value = "";
  clearSpeciesResults(ui.log.entryEditor.results);
  ui.log.entryEditor.overlay.hidden = true;

  entryEditorContext = null;
}

function clearTransients() {
  closeLogEntryMenu();
  closeEntryEditor();
  clearSpeciesResults(ui.log.results);
  hideParticipantResults();
}

function resizeNote(note, expanded = false) {

  // width
  const minCh = note.placeholder.length + 1;
  if (expanded) {
    note.style.width = '24ch';
    note.style.whiteSpace = 'pre-wrap';
  } else {
    note.style.whiteSpace = 'pre';
    const len = note.value.trim().length;
    note.style.width = `${Math.min(Math.max(len + 2, minCh), 20)}ch`;
  }
  // height
  note.style.height = 'auto';
  note.style.height = note.scrollHeight + 'px';
}

// --- DOWNLOAD / EXPORT ---
async function saveSurvey() {
  if (!survey)
    return;

  try {
    flushPendingStores();

    const choice = await chooseAction("Save survey", [
      { label: "JSON", value: "json" },
      { label: "TSV", value: "tsv" },
      { label: "Cancel", value: null }
    ]);

    if (choice === null)
      return;

    const basename = `edgewood-survey-${surveyDateForFilename(survey)}`;

    if (choice === "json") {
      const jsonData = JSON.stringify(survey, null, 2);
      saveTextFile(`${basename}.json`, jsonData, 'application/json');
    } else if (choice === "tsv") {
      saveTextFile(`${basename}.tsv`, buildSurveyTsv(survey), 'text/tab-separated-values');
    }
  } catch (e) {
    console.error("Save failed", e);
    alert("Save failed:\n" + e.message);
  }
}
  
function surveyDateForFilename(data) {
  const date = (data?.notes?.date || '').trim();

  const match = date.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (match) {
    const [, month, day, year] = match;
    return [
      year,
      month.padStart(2, '0'),
      day.padStart(2, '0')
    ].join('-');
  }

  return date
    .replace(/[^0-9A-Za-z]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'undated';
}

function saveTextFile(filename, data, type) {
  const blob = new Blob([data], { type });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;

  document.body.appendChild(a);
  a.click();
  a.remove();

  // Delay revoke slightly to ensure save started in all browsers
  setTimeout(() => URL.revokeObjectURL(url), 100);
}

function buildSurveyTsv(survey) {
  const rows = [
    ...blankRows(2),
    ...buildSurveyHeaderRows(survey),
    ...blankRows(2),
    ...buildSurveyLogRows(survey)
  ];

  return rows
    .map(row => row.map(formatTsvCell).join('\t'))
    .join('\n') + '\n';
}

function buildSurveyHeaderRows(survey) {
  const notes = survey.notes || {};
  const participantLines = splitParticipants(notes.participants || '');
  const rows = [];

  rows.push([
    `Date: ${notes.date || ''}`,
    `Participants: ${participantLines[0]}`
  ]);

  const distance = Number(rollUpLengths(survey.route).toFixed(2));

  rows.push([
    `Hike: ${distance} mi`,
    participantLines[1]
  ]);

  rows.push([
    `Weather: ${formatSurveyWeather(notes)}`
  ]);

  const observedNotes = (notes.notes || "")
    .split(/\r?\n/)
    .map(item => item.trim())
    .filter(Boolean)
    .join(", ");

  const alsoLines = splitAlsoObs(observedNotes);

  if (alsoLines) {
    rows.push([
      `Also observed: ${alsoLines[0]}`
    ]);
    rows.push([
      alsoLines[1]
    ]);
  }
  return rows;
}

function blankRows(count) {
  return Array.from({ length: count }, () => ["", "", "", "", ""]);
}

function splitAlsoObs(observedNotes) {
  const FIRST_ALSO_LINE_LIMIT = 110;
  const SECOND_ALSO_LINE_LIMIT = 125;
  const shortLine = observedNotes
    .trim()
    .replace(/(?:,\s*)+$/, '');

  if (shortLine.length <= FIRST_ALSO_LINE_LIMIT)
    return [shortLine, ''];

  const alsoNotes = observedNotes
    .split(',')
    .map(name => name.trim())
    .filter(Boolean);

  let bestSplit = 1;
  let bestOverflow = Infinity;
  let bestBalance = Infinity;

  for (let i = 1; i < alsoNotes.length; i++) {
    const first = alsoNotes.slice(0, i).join(', ');
    const second = alsoNotes.slice(i).join(', ');
    const overflow = Math.max(
      first.length - FIRST_ALSO_LINE_LIMIT,
      second.length - SECOND_ALSO_LINE_LIMIT,
      0
    );
    const balance = Math.abs(first.length - second.length);

    if (overflow < bestOverflow ||
        (overflow === bestOverflow && balance < bestBalance)) {
      bestSplit = i;
      bestOverflow = overflow;
      bestBalance = balance;
    }
  }

  return [
    alsoNotes.slice(0, bestSplit).join(', ') + ',',
    alsoNotes.slice(bestSplit).join(', ')
  ];
}

function splitParticipants(participantsText) {
  const FIRST_PARTICIPANT_LINE_LIMIT = 61;
  const SECOND_PARTICIPANT_LINE_LIMIT = 75;
  const shortLine = participantsText
    .trim()
    .replace(/(?:,\s*)+$/, '');

  if (shortLine.length <= FIRST_PARTICIPANT_LINE_LIMIT)
    return [shortLine, ''];

  const participants = participantsText
    .split(',')
    .map(name => name.trim())
    .filter(Boolean);

  let bestSplit = 1;
  let bestOverflow = Infinity;
  let bestBalance = Infinity;

  for (let i = 1; i < participants.length; i++) {
    const first = participants.slice(0, i).join(', ');
    const second = participants.slice(i).join(', ');
    const overflow = Math.max(
      first.length - FIRST_PARTICIPANT_LINE_LIMIT,
      second.length - SECOND_PARTICIPANT_LINE_LIMIT,
      0
    );
    const balance = Math.abs(first.length - second.length);

    if (overflow < bestOverflow ||
        (overflow === bestOverflow && balance < bestBalance)) {
      bestSplit = i;
      bestOverflow = overflow;
      bestBalance = balance;
    }
  }

  return [
    participants.slice(0, bestSplit).join(', ') + ',',
    participants.slice(bestSplit).join(', ')
  ];
}

function rollUpLengths(route) {
   let length = 0;

   for (const leg of route.legs) {
     length += leg.length;
   }
   return length;
}

function formatSurveyWeather(notes) {
  const startWeather = [notes.startTime, notes.startWeather]
    .map(value => (value || '').trim())
    .filter(Boolean)
    .join(', ');

  const endWeather = [notes.endTime, notes.endWeather]
    .map(value => (value || '').trim())
    .filter(Boolean)
    .join(', ');

  return [startWeather, endWeather]
    .filter(Boolean)
    .join(' - ');
}

function buildSurveyLogRows(data) {
  const columns = data.route.legs
    .map(leg => {
      const log = data.completedLogs[leg.id];

      if (!log)
        throw new Error(`Missing completed log "${leg.id}"`);

      return {
        heading: formatLegLabel(leg),
        entries: log
      };
    });
    
  if (columns.length === 0)
    return [];

  const maxRows = 
    Math.max(1, columns.reduce(
    (maximum, column) => Math.max(maximum, column.entries.length), 0));

  const rows = [ columns.map(column => column.heading) ];

  for (let index = 0; index < maxRows; index++) {
    rows.push( columns.map(column => {
      if (column.entries.length === 0)
        return index === 0 ? "-0-" : "";

      return column.entries[index]?.commonName || "";
    }));
  }

  return rows;
}

function formatTsvCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\t/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// --- IMPORT SURVEY !! DEBUG TOOL !! ---
async function importSurveyFile(event) {
  const input = event.target;
  const file = input.files?.[0];

  try {
    if (!file)
      return;

    if (survey) {
      const ok = confirm("Replace current survey with imported JSON?");
      if (!ok)
        return;
    }
    

    const text = await file.text();
    console.log("Import file:", {
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      start: text.slice(0, 200)
    });

    const imported = normalizeImportedSurvey(JSON.parse(text));

    console.log("Imported survey:", imported);

    cancelPendingStores();

    // clearStoredSurvey also clears surveyExists
    clearStoredSurvey();

    survey = imported;

    storeSurvey();
    writeStoredSection(storageKey("surveyExists"), "true");

    // Reinitialize all runtime and transient state, preserving the survey info
    location.reload();

  } catch(e) {
    console.error("Import failed", e);
    alert("Import failed:\n" + e.message);
    showMessage("Import failed");
  } finally {
    input.value = "";
  }
}

function normalizeImportedSurvey(data) {
  const imported = requirePlainObject(data, "survey");
  const phase = normalizePhase(imported.phase);
  const route = normalizeRoute(imported.route, phase);


  return {
    phase,
    notes: normalizeNotes(imported.notes),
    route,
    currentLog: normalizeCurrentLog(imported.currentLog),
    completedLogs: normalizeCompletedLogs(imported.completedLogs, route)
  };
}

function normalizePhase(phase) {
  if (!isValidSurveyPhase(phase))
    throw new Error(`Invalid survey.phase: ${JSON.stringify(phase)}`);

  return phase;
}

function normalizeNotes(data) {
  const notes = requirePlainObject(data, "notes");

  return {
    date: requireStringField(notes, "date", "notes"),
    participants: requireStringField(notes, "participants", "notes"),
    startTime: requireStringField(notes, "startTime", "notes"),
    startWeather: requireStringField(notes, "startWeather", "notes"),
    endTime: requireStringField(notes, "endTime", "notes"),
    endWeather: requireStringField(notes, "endWeather", "notes"),
    notes: requireStringField(notes, "notes", "notes")
  };
}

function normalizeRoute(route, phase) {
  const r = requirePlainObject(route, "route");

  let currentLeg = null;

  if (r.currentLeg !== null)
    currentLeg = normalizeLeg(r.currentLeg, "route.currentLeg");

  if (phase === SURVEY_PHASE.FIELD && currentLeg === null)
    throw new Error("FIELD survey has no current leg");

  if (phase !== SURVEY_PHASE.FIELD && currentLeg !== null)
    throw new Error(`${phase.toUpperCase()} survey has a current leg`);

  return {
    currentLeg,
    legs: normalizeLegs(r.legs)
  };
}

function normalizeLeg(leg, path) {
  const l = requirePlainObject(leg, path);
// maybe check posts and trailnames and id?  Check the timestamp?
// maybe check for positive?

  return {
    startedAt: requireStringField(l, "startedAt", path),
    id: requireStringField(l, "id", path),
    trailId: requireStringField(l, "trailId", path),
    fromPost: requireStringField(l, "fromPost", path),
    toPost: requireStringField(l, "toPost", path),
    length: requireFiniteNumber(l.length, `${path}.length`),
  };
}

function normalizeLegs(legs) {
  if (!Array.isArray(legs))
    throw new Error("Invalid legs");

  return legs.map((leg, index) => normalizeLeg(leg, `legs.${index}`));
}

function normalizeCurrentLog(currentLog) {
  return normalizeLogEntries(currentLog, "currentLog");
}

function normalizeCompletedLogs(completedLogs, route) {
  const logs = requirePlainObject(completedLogs, "completedLogs");
  const routeIds = new Set();
  const normalized = {};

  for (const leg of route.legs) {
    if (routeIds.has(leg.id))
      throw new Error(`Duplicate route leg ID "${leg.id}"`);

    routeIds.add(leg.id);
  }

  for (const legId of Object.keys(logs)) {
    if (!routeIds.has(legId))
      throw new Error(`completedLogs contains unknown leg "${legId}"`);

    normalized[legId] = normalizeLogEntries(
      logs[legId],
      `completedLogs.${legId}`
    );
  }

  for (const legId of routeIds) {
    if (!Object.hasOwn(normalized, legId))
      throw new Error(`Missing completed log for leg "${legId}"`);
  }

  return normalized;
}

function normalizeLogEntries(entries, path) {
  if (!Array.isArray(entries))
    throw new Error(`Invalid ${path}`);

  return entries.map((entry, index) =>
    normalizeLogEntry(entry, `${path}.${index}`)
  );
}

function normalizeLogEntry(entry, path) {
  const item = requirePlainObject(entry, path);

  return {
    commonName: requireStringField(item, "commonName", path),
    scientificName: requireStringField(item, "scientificName", path),
    note: typeof item.note === "string" ? item.note : "",
    time: requireStringField(item, "time", path)
  };
}

function requireFiniteNumber(value, name) {
  if (!Number.isFinite(value))
    throw new Error(`Invalid ${name}`);

  return value;
}

function isPlainObject(value) {
  return (value !== null && typeof value === 'object' && !Array.isArray(value));
}

function requirePlainObject(value, name) {
  if (!isPlainObject(value))
    throw new Error(`Invalid ${name}`);

  return value;
}

function requireStringField(obj, key, path) {
  if (typeof obj[key] !== "string")
    throw new Error(`Invalid ${path}.${key}`);

  return obj[key];
}

// --- Time and Date ---
  // Timestamp: YYYY-MM-DD HH:MM:SS
function formatTimestamp(date = new Date()) {

  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');

  return (`${yyyy}-${mm}-${dd} ` + `${hh}:${min}:${ss}`);
}

  // Date:      M/D/YYYY
function formatDate(date) {
  return date.toLocaleDateString(
    "en-US", { month: "numeric", day: "numeric", year: "numeric" }
  );
}

  // Time:      H:MM am/pm
function formatTime(date) {
  return date.toLocaleTimeString(
    "en-US", { hour: "numeric", minute: "2-digit" }
  ).toLowerCase();
}
