'use strict';

/* ------------------------------------------------------------------ helpers */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const DEFAULT_SETTINGS = { wakeLock: true, padSize: 'm', hidden: [], apiBase: '', timerStart: 0, lyricsSize: 26, readOnly: false, liveGuideClick: false, liveScenes: {} };

function loadSettings() {
  try {
    const raw = localStorage.getItem('worship-mixer.settings');
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('worship-mixer.settings', JSON.stringify(settings));
  } catch {
    /* ignore */
  }
  persistShared('worship-mixer.settings', JSON.stringify(settings));
}

const settings = loadSettings();

const SHARED_KEYS = [
  'worship.fontsize', 'worship.cols', 'worship.scroll', 'worship.metro',
  'worship.bpm', 'worship.timesig', 'worship.key', 'worship-mixer.settings',
];
let applyingRemote = false;

function persistShared(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
  if (applyingRemote || !SHARED_KEYS.includes(key)) return;
  api('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, value: String(value) }),
  }).catch(() => {});
}

async function pullSharedSettings() {
  try {
    const data = await api('/api/settings');
    if (!data || !data.ok) return;
    const remote = data.settings || {};
    for (const [key, value] of Object.entries(remote)) {
      if (!SHARED_KEYS.includes(key)) continue;
      try {
        localStorage.setItem(key, value);
      } catch {
        /* ignore */
      }
    }
    for (const key of SHARED_KEYS) {
      if (remote[key] !== undefined) continue;
      let local = null;
      try {
        local = localStorage.getItem(key);
      } catch {
        /* ignore */
      }
      if (local !== null) persistShared(key, local);
    }
  } catch {
    /* offline: остаёмся на локальных */
  }
}

function applySharedSetting(key, value) {
  applyingRemote = true;
  try {
    try { localStorage.setItem(key, value); } catch { /* ignore */ }
    if (key === 'worship.fontsize') {
      const n = Number(value);
      if (n) { lyricFont = n; applyLyricFont(); }
    } else if (key === 'worship.cols') {
      const n = Math.min(3, Math.max(1, Number(value) || 1));
      lyricsColumns = n;
      const sel = $('#colSelect');
      if (sel) sel.value = String(n);
      applyColumns();
    } else if (key === 'worship.scroll') {
      scrollEnabled = value !== '0';
      const box = $('#optScroll');
      if (box) box.checked = scrollEnabled;
    } else if (key === 'worship.metro') {
      metroOn = value !== '0';
      const btn = $('#btnMetro');
      if (btn) btn.classList.toggle('on', metroOn);
    } else if (key === 'worship.bpm') {
      const input = $('#bpmInput');
      if (input) input.value = value;
    } else if (key === 'worship.timesig') {
      const sel = $('#timeSig');
      if (sel) sel.value = value;
    } else if (key === 'worship.key') {
      const sel = $('#keySelect');
      if (sel) { sel.value = value; sel.dispatchEvent(new Event('change')); }
    } else if (key === 'worship-mixer.settings') {
      try {
        const parsed = JSON.parse(value);
        const keepService = Date.now() - serviceLocalAt < 1500 && Array.isArray(settings.service);
        const localService = keepService ? settings.service : null;
        Object.assign(settings, parsed);
        if (keepService && localService) {
          settings.service = localService;
          renderService();
        }
        applyLyricsSize();
      } catch { /* ignore */ }
    }
  } finally {
    applyingRemote = false;
  }
}

const urlView = new URLSearchParams(location.search).has('view');
let readOnly = urlView || Boolean(settings.readOnly);

let state = {
  connected: false,
  song: { name: '', tempo: 0, playing: false, signature: '4/4', position: 0 },
  tracks: [],
  scenes: [],
  clips: [],
};

let setlistMeta = { songs: {} };
let meters = {};
let currentView = 'pads';
let songs = [];
let songsSignature = '';
let selectedSong = null;
let manualSelection = false;
let playingScene = -1;
let currentKey = null;
let pendingKey = null;
let pendingUntil = 0;
let locked = false;
let orderMode = false;
let timerStart = Number(settings.timerStart) || 0;

let padsSignature = '';
let mixerSignature = '';
let clipsSignature = '';
let channelSignature = '';
let draggingFader = null;
let ctrlPage = 0;
let ctrlSignature = '';
let ctrlSource = 'ableton';
let midiStrips = [];
let midiValues = {};
let midiReady = false;
let masterDragging = false;

const padEls = new Map();
const stripEls = new Map();
const meterEls = new Map();
const clipEls = [];
const sectionEls = new Map();
const setlistRows = new Map();
const pendingTrack = new Map();
const ctrlStripEls = new Map();

// The server polls Live every 200 ms, so right after a tap the next state
// update can still carry the old value. Keep the tap visible until the real
// state catches up, otherwise buttons look like they "don't work".
function optimistic(trackId, patch) {
  const entry = pendingTrack.get(trackId) || { until: 0 };
  Object.assign(entry, patch);
  entry.until = performance.now() + 1500;
  pendingTrack.set(trackId, entry);
}

function effective(track, key) {
  const entry = pendingTrack.get(track.id);
  if (!entry || performance.now() > entry.until) return track[key];
  if (entry[key] === undefined) return track[key];
  if (entry[key] === track[key]) {
    delete entry[key];
    return track[key];
  }
  return entry[key];
}

/* ------------------------------------------------------------------ network */

function apiBase() {
  return (settings.apiBase || '').replace(/\/+$/, '');
}

async function api(path, options = {}) {
  const response = await fetch(apiBase() + path, { cache: 'no-store', ...options });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

async function send(command) {
  if (readOnly) {
    toast('Режим просмотра — управление отключено');
    throw new Error('readonly');
  }
  try {
    const result = await api('/api/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    if (!result.ok) throw new Error(result.error || 'ошибка');
    return result;
  } catch (error) {
    toast('Не получилось: ' + (error.message || error));
    throw error;
  }
}

function sendQuiet(command) {
  if (readOnly) return Promise.resolve();
  return api('/api/cmd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  }).catch(() => {});
}

let eventSource = null;
let pollTimer = null;

function connect() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  loadSetlist();
  try {
    eventSource = new EventSource(apiBase() + '/api/events');
  } catch {
    startPolling();
    return;
  }
  eventSource.addEventListener('state', (event) => {
    try {
      applyState(JSON.parse(event.data));
    } catch {
      /* ignore */
    }
  });
  eventSource.addEventListener('console', (event) => {
    try {
      consoleState = JSON.parse(event.data);
      renderConsole();
    } catch { /* ignore */ }
  });
  eventSource.addEventListener('settings', (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data && data.key) {
        applySharedSetting(data.key, data.value);
        if (data.key === 'worship-mixer.settings') renderService();
      }
    } catch {
      /* ignore */
    }
  });
  eventSource.addEventListener('metro', (event) => {
    try {
      applyMetroSync(JSON.parse(event.data));
    } catch {
      /* ignore */
    }
  });
  eventSource.addEventListener('setlist', (event) => {
    try {
      setlistMeta = JSON.parse(event.data);
      songsSignature = '';
    } catch {
      /* ignore */
    }
  });
  eventSource.onopen = () => stopPolling();
  eventSource.onerror = () => {
    setOffline();
    startPolling();
  };
}

function startPolling() {
  if (pollTimer) return;
  const tick = () => {
    api('/api/state').then(applyState).catch(setOffline);
  };
  tick();
  pollTimer = setInterval(tick, 500);
}

function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

function setOffline() {
  applyState({
    connected: false,
    song: { name: '', tempo: 0, playing: false, signature: '4/4', position: 0 },
    tracks: [],
    scenes: [],
    clips: [],
    cues: [],
  });
}

async function loadSetlist() {
  try {
    const data = await api('/api/setlist');
    if (data && data.songs && typeof data.songs === 'object') {
      setlistMeta = data;
      songsSignature = '';
    }
  } catch {
    /* server may be starting */
  }
}

/* ------------------------------------------------------------------ state */

function applyState(next) {
  if (!next || typeof next !== 'object') return;
  state = {
    connected: Boolean(next.connected),
    song: next.song || {},
    tracks: Array.isArray(next.tracks) ? next.tracks : [],
    scenes: Array.isArray(next.scenes) ? next.scenes : [],
    clips: Array.isArray(next.clips) ? next.clips : [],
    cues: Array.isArray(next.cues) ? next.cues : [],
  };

  updateLiveScenes();
  playingScene = computePlayingScene();
  currentKey = computeCurrentKey();
  if (pendingKey && currentKey === pendingKey) pendingKey = null;

  let structureChanged = false;
  const signature = songsKey();
  if (signature !== songsSignature) {
    songsSignature = signature;
    songs = buildSongs();
    structureChanged = true;
    if (!songs.some((song) => song.name === selectedSong)) {
      selectedSong = songs.length ? songs[0].name : null;
      manualSelection = false;
    }
  }

  if (!manualSelection && currentKey) {
    const song = songForSection(currentKey);
    if (song && song.name !== selectedSong) {
      selectedSong = song.name;
      structureChanged = true;
    }
  }

  if (structureChanged) {
    buildSetlistDom();
    buildSectionsDom();
  }

  updateHeader();
  updateStatus();
  renderPads();
  renderMixer();
  renderClips();
  renderController();
  renderChannelList();
  patchSongs();
  updateNext();
}

function trackSignature() {
  return state.tracks.map((track) => `${track.id}:${track.name}:${track.color}:${track.kind}:${track.group}`).join('|');
}

/* ------------------------------------------------------------------ setlist */

function setlistSource() {
  const pref = settings.setlistSource || 'auto';
  if (pref === 'scenes') return 'scenes';
  if (pref === 'cues') return 'cues';
  return state.cues && state.cues.length ? 'cues' : 'scenes';
}

function parseSceneName(raw) {
  const text = String(raw || '').trim();
  const cleaned = text.replace(/^\d+\s*[.)\-–—:]?\s+/, '').trim();
  const source = cleaned || text;
  const patterns = [/\s+[-–—]\s+/, /:\s+/, /\s+\/\s+/];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const song = source.slice(0, match.index).trim();
    const section = source.slice(match.index + match[0].length).trim();
    if (song && section) return { song, section };
  }
  return { song: source, section: '' };
}

function buildSongs() {
  const source = setlistSource();
  let entries;

  if (source === 'cues') {
    entries = (state.cues || []).map((cue, index) => ({
      index,
      time: cue.time,
      parsed: parseSceneName(cue.name || `Часть ${index + 1}`),
    }));
  } else {
    const filled = state.scenes.filter((scene) => settings.showEmptyScenes || scene.empty !== true);
    const scenes = filled.length ? filled : state.scenes;
    entries = scenes.map((scene) => ({
      index: scene.index,
      time: null,
      parsed: parseSceneName(scene.name || `Сцена ${scene.index + 1}`),
    }));
  }

  const hasSections = entries.some((entry) => entry.parsed.section);
  const singleSong = source === 'cues' && !hasSections && settings.cueGrouping !== 'songs';

  const result = [];
  let current = null;

  for (const entry of entries) {
    const songName = singleSong ? (state.song.name || 'Минусовка') : entry.parsed.song;
    if (!current || current.name !== songName) {
      current = { name: songName, sections: [] };
      result.push(current);
    }
    const label = singleSong
      ? entry.parsed.song
      : entry.parsed.section || (current.sections.length === 0 ? '' : `Часть ${current.sections.length + 1}`);
    current.sections.push({
      key: `${source === 'cues' ? 'cue' : 'scene'}:${entry.index}`,
      index: entry.index,
      time: entry.time,
      label,
    });
  }

  for (const song of result) {
    const meta = setlistMeta.songs[song.name] || {};
    song.key = meta.key || '';
    song.note = meta.note || '';
    song.lyrics = meta.lyrics || '';
    song.mutes = Array.isArray(meta.mutes) ? meta.mutes : null;
  }
  return applyOrder(result);
}

function applyOrder(list) {
  const order = Array.isArray(setlistMeta.order) ? setlistMeta.order : [];
  if (!order.length) return list;
  const index = new Map(order.map((name, position) => [name, position]));
  return list
    .map((song, position) => ({ song, position }))
    .sort((a, b) => {
      const ia = index.has(a.song.name) ? index.get(a.song.name) : Number.MAX_SAFE_INTEGER;
      const ib = index.has(b.song.name) ? index.get(b.song.name) : Number.MAX_SAFE_INTEGER;
      return ia === ib ? a.position - b.position : ia - ib;
    })
    .map((entry) => entry.song);
}

function songsKey() {
  const source = setlistSource();
  const parts = source === 'cues'
    ? (state.cues || []).map((cue) => `${cue.name}@${cue.time}`).join('|')
    : state.scenes.map((scene) => scene.name).join('|');
  return `${source}|${parts}::${JSON.stringify(setlistMeta)}`;
}

function songForSection(key) {
  if (!key) return null;
  return songs.find((song) => song.sections.some((section) => section.key === key)) || null;
}

function computePlayingScene() {
  if (!state.clips.length || !state.scenes.length) return -1;
  const counts = new Array(state.scenes.length).fill(0);
  for (const row of state.clips) {
    if (!Array.isArray(row)) continue;
    for (let index = 0; index < row.length; index += 1) {
      const cell = row[index];
      if (cell && cell.playing) counts[index] += 1;
    }
  }
  let best = -1;
  let bestCount = 0;
  for (let index = 0; index < counts.length; index += 1) {
    if (counts[index] > bestCount) {
      bestCount = counts[index];
      best = index;
    }
  }
  return best;
}

function computeCurrentKey() {
  if (setlistSource() === 'cues') {
    const cues = state.cues || [];
    if (!cues.length) return null;
    const position = Number(state.song.position) || 0;
    let key = null;
    for (let index = 0; index < cues.length; index += 1) {
      if (cues[index].time <= position + 0.0001) key = `cue:${index}`;
    }
    return key;
  }
  return playingScene >= 0 ? `scene:${playingScene}` : null;
}

function applySongMutes(song) {
  const muted = new Set(song.mutes || []);
  for (const track of state.tracks) {
    if (track.kind === 'master') continue;
    const value = muted.has(track.id);
    if (track.mute !== value) {
      track.mute = value;
      sendQuiet({ cmd: 'mute', track: track.id, value });
    }
  }
  renderPads();
  renderMixer();
}

function selectSong(name, manual = true) {
  if (!name) return;
  if (name === selectedSong) {
    if (manual) manualSelection = true;
    return;
  }
  selectedSong = name;
  manualSelection = manual;
  buildSectionsDom();
  patchSongs();
  updateNext();
}

function stepSong(delta) {
  const index = songs.findIndex((song) => song.name === selectedSong);
  const target = index + delta;
  if (target < 0 || target >= songs.length) return;
  selectSong(songs[target].name, true);
}

function fireSection(section) {
  const song = songForSection(section.key);
  const previous = songForSection(currentKey);
  if (song && song.mutes && (!previous || previous.name !== song.name)) {
    applySongMutes(song);
  }
  pendingKey = section.key;
  pendingUntil = performance.now() + 3000;
  manualSelection = false;
  if (song && song.name !== selectedSong) {
    selectedSong = song.name;
    buildSectionsDom();
  }
  startTimerIfNeeded();
  vibrate(10);
  patchSongs();
  if (section.key.startsWith('cue:')) {
    send({ cmd: 'jump_to_cue', index: section.index, play: !state.song.playing }).catch(() => {
      pendingKey = null;
    });
  } else {
    send({ cmd: 'fire_scene', index: section.index }).catch(() => {
      pendingKey = null;
    });
  }
}

/* ------------------------------------------------------------------ header */

function updateHeader() {
  const song = state.song || {};
  const nameEl = $('#songName');
  const title = song.name || (state.connected ? 'Без названия' : '—');
  if (nameEl.textContent !== title) nameEl.textContent = title;

  const tempo = $('#tempoInput');
  if (document.activeElement !== tempo) {
    const value = String(Math.round(song.tempo || 120));
    if (tempo.value !== value) tempo.value = value;
  }
  syncBpmFromLive();

  $('#btnPlay').classList.toggle('active', Boolean(song.playing));

  const master = state.tracks.find((track) => track.id === 'm');
  if (master) {
    const muteBtn = $('#masterMute');
    if (muteBtn) muteBtn.classList.toggle('on', (Number(master.volume) || 0) <= 0.001);
    const slider = $('#masterVol');
    if (!masterDragging) {
      const value = String(Math.round((master.volume ?? 0.8) * 100));
      if (slider.value !== value) slider.value = value;
    }
    const label = $('#masterVal');
    if (label) label.textContent = dbLabel(master.volume ?? 0.8);
  }
}

function updateStatus() {
  const status = $('#status');
  status.classList.toggle('online', Boolean(state.connected));
  status.classList.toggle('offline', !state.connected);
  status.title = state.connected ? 'Live подключён' : 'Live не подключён';
  updateClipsTab();
  $('#banner').classList.toggle('hidden', Boolean(state.connected) || !settings.connBanner);
  updateConnInfo();
}

/* ------------------------------------------------------------------ pads */

function visiblePadTracks() {
  return state.tracks.filter(
    (track) => track.kind !== 'master' && !settings.hidden.includes(track.id),
  );
}

function renderPads() {
  const signature = `${trackSignature()}|${settings.hidden.join(',')}|${settings.padSize}`;
  if (signature !== padsSignature) {
    buildPads();
    padsSignature = signature;
  }
  for (const track of state.tracks) {
    const el = padEls.get(track.id);
    if (!el) continue;
    el.style.setProperty('--c', track.color || '#64748b');
    const muted = Boolean(effective(track, 'mute'));
    const soloed = Boolean(effective(track, 'solo'));
    el.classList.toggle('muted', muted);
    el.classList.toggle('soloed', soloed);
    const nameEl = el.querySelector('.pad-name');
    if (nameEl.textContent !== track.name) nameEl.textContent = track.name;
    const stateEl = el.querySelector('.pad-state');
    const label = muted ? 'MUTE' : track.kind === 'return' ? 'RETURN' : 'ON';
    if (stateEl.textContent !== label) stateEl.textContent = label;
    const soloBtn = el.querySelector('[data-act="solo"]');
    if (soloBtn) soloBtn.classList.toggle('on', soloed);
    const armBtn = el.querySelector('[data-act="arm"]');
    if (armBtn) armBtn.classList.toggle('on', Boolean(effective(track, 'arm')));
  }
}

function buildPads() {
  const container = $('#pads');
  container.dataset.size = settings.padSize;
  container.innerHTML = '';
  padEls.clear();

  for (const track of visiblePadTracks()) {
    const el = document.createElement('div');
    el.className = 'pad';
    el.dataset.id = track.id;
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.innerHTML = `
      <div class="pad-head">
        <span class="pad-name"></span>
        <span class="pad-state">ON</span>
      </div>
      <div class="pad-foot">
        <span class="pad-kind"></span>
        <div class="pad-actions">
          <button class="mini solo" data-act="solo" aria-label="Solo">S</button>
          <button class="mini arm" data-act="arm" aria-label="Arm">●</button>
        </div>
      </div>`;
    el.querySelector('.pad-kind').textContent = track.kind === 'return' ? 'Return' : '';
    if (track.kind !== 'track') {
      el.querySelector('[data-act="arm"]').remove();
    }
    container.appendChild(el);
    padEls.set(track.id, el);
  }
}

function findTrack(id) {
  return state.tracks.find((track) => track.id === id);
}

function toggleMute(id) {
  const track = findTrack(id);
  if (!track) return;
  const value = !effective(track, 'mute');
  track.mute = value;
  optimistic(id, { mute: value });
  renderPads();
  renderMixer();
  vibrate(8);
  send({ cmd: 'mute', track: id, value }).catch(() => {
    track.mute = !value;
    optimistic(id, { mute: !value });
    renderPads();
    renderMixer();
  });
}

function toggleSolo(id) {
  const track = findTrack(id);
  if (!track) return;
  const value = !effective(track, 'solo');
  track.solo = value;
  optimistic(id, { solo: value });
  renderPads();
  renderMixer();
  vibrate(6);
  send({ cmd: 'solo', track: id, value }).catch(() => {
    track.solo = !value;
    optimistic(id, { solo: !value });
    renderPads();
    renderMixer();
  });
}

function toggleArm(id) {
  const track = findTrack(id);
  if (!track) return;
  const value = !effective(track, 'arm');
  track.arm = value;
  optimistic(id, { arm: value });
  renderPads();
  vibrate(6);
  send({ cmd: 'arm', track: id, value }).catch(() => {
    track.arm = !value;
    optimistic(id, { arm: !value });
    renderPads();
  });
}

/* ------------------------------------------------------------------ mixer */

function renderMixer() {
  const signature = trackSignature();
  if (signature !== mixerSignature) {
    buildMixer();
    mixerSignature = signature;
  }
  for (const track of state.tracks) {
    const parts = stripEls.get(track.id);
    if (!parts) continue;
    parts.el.classList.toggle('muted', Boolean(effective(track, 'mute')));
    parts.el.style.setProperty('--c', track.color || '#64748b');
    const nameEl = parts.el.querySelector('.strip-name');
    if (nameEl.textContent !== track.name) nameEl.textContent = track.name;
    const muteBtn = parts.el.querySelector('[data-act="mute"]');
    if (muteBtn) muteBtn.classList.toggle('on', Boolean(effective(track, 'mute')));
    const soloBtn = parts.el.querySelector('[data-act="solo"]');
    if (soloBtn) soloBtn.classList.toggle('on', Boolean(effective(track, 'solo')));
    if (draggingFader !== track.id) {
      const value = Math.max(0, Math.min(1, track.volume ?? 0.8));
      parts.fill.style.height = value * 100 + '%';
      parts.thumb.style.bottom = value * 100 + '%';
      parts.value.textContent = dbLabel(value);
    }
  }
}

function buildMixer() {
  const container = $('#strips');
  container.innerHTML = '';
  stripEls.clear();
  meterEls.clear();

  for (const track of state.tracks) {
    const el = document.createElement('div');
    el.className = 'strip' + (track.kind === 'master' ? ' master' : '');
    el.dataset.id = track.id;
    el.style.setProperty('--c', track.color || '#64748b');
    el.innerHTML = `
      <div class="strip-name"></div>
      <div class="strip-body">
        <div class="meter"><div class="meter-fill"></div></div>
        <div class="fader"><div class="fader-fill"></div><div class="fader-thumb"></div></div>
      </div>
      <div class="strip-val">0.0</div>
      <div class="strip-btns">
        ${track.kind === 'master' ? '<button class="mini fade" data-act="fade">FADE</button>' : '<button class="mini solo" data-act="solo">S</button>'}
        <button class="mini mute" data-act="mute">M</button>
      </div>`;
    el.querySelector('.strip-name').textContent = track.name;
    container.appendChild(el);

    const parts = {
      el,
      fill: el.querySelector('.fader-fill'),
      thumb: el.querySelector('.fader-thumb'),
      value: el.querySelector('.strip-val'),
      meter: el.querySelector('.meter-fill'),
    };
    stripEls.set(track.id, parts);
    meterEls.set(track.id, parts.meter);

    attachFader(el.querySelector('.fader'), track.id, parts);
  }
}

function attachFader(fader, trackId, parts) {
  let active = false;
  let lastSent = 0;
  let pendingValue = null;

  const paint = (value) => {
    const clamped = Math.max(0, Math.min(1, value));
    parts.fill.style.height = clamped * 100 + '%';
    parts.thumb.style.bottom = clamped * 100 + '%';
    parts.value.textContent = dbLabel(clamped);
  };

  const valueAt = (clientY) => {
    const rect = fader.getBoundingClientRect();
    return 1 - (clientY - rect.top) / rect.height;
  };

  const push = (value, force) => {
    pendingValue = value;
    const now = performance.now();
    if (!force && now - lastSent < 70) return;
    lastSent = now;
    pendingValue = null;
    sendQuiet({ cmd: 'volume', track: trackId, value: Math.round(value * 1000) / 1000 });
  };

  fader.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    active = true;
    draggingFader = trackId;
    fader.setPointerCapture(event.pointerId);
    const value = valueAt(event.clientY);
    paint(value);
    push(value, true);
  });

  fader.addEventListener('pointermove', (event) => {
    if (!active) return;
    const value = valueAt(event.clientY);
    paint(value);
    push(value, false);
  });

  const finish = (event) => {
    if (!active) return;
    active = false;
    draggingFader = null;
    if (pendingValue !== null) push(pendingValue, true);
    if (event && fader.hasPointerCapture && fader.hasPointerCapture(event.pointerId)) {
      fader.releasePointerCapture(event.pointerId);
    }
  };

  fader.addEventListener('pointerup', finish);
  fader.addEventListener('pointercancel', finish);

  attachDoubleTap(fader, () => {
    paint(0.85);
    sendQuiet({ cmd: 'volume', track: trackId, value: 0.85 });
    vibrate(8);
  });
}

async function fadeMaster() {
  try {
    const result = await api('/api/fade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    toast(result.fading ? 'Затухание…' : 'Звук возвращён');
  } catch {
    toast('Не удалось изменить громкость');
  }
  vibrate(8);
}

function attachDoubleTap(el, callback) {
  let lastTap = 0;
  let downX = 0;
  let downY = 0;
  let moved = false;
  el.addEventListener('pointerdown', (event) => {
    downX = event.clientX;
    downY = event.clientY;
    moved = false;
  });
  el.addEventListener('pointermove', (event) => {
    if (Math.abs(event.clientX - downX) > 8 || Math.abs(event.clientY - downY) > 8) moved = true;
  });
  el.addEventListener('pointerup', () => {
    if (moved) {
      lastTap = 0;
      return;
    }
    const now = performance.now();
    if (now - lastTap < 350) {
      lastTap = 0;
      callback();
    } else {
      lastTap = now;
    }
  });
}

function applyTabLabels() {
  const narrow = window.innerWidth < 520;
  $$('.tab').forEach((tab) => {
    if (!tab.dataset.full) tab.dataset.full = tab.textContent;
    tab.textContent = narrow ? (tab.dataset.short || tab.dataset.full) : tab.dataset.full;
  });
}

/* ------------------------------------------------------------------ controller */

function ctrlPageSize() {
  if (window.innerWidth < 430) return 3;
  return window.innerWidth < 700 ? 4 : 8;
}

function ctrlTracks() {
  return state.tracks.filter((track) => track.kind !== 'master');
}

function renderController() {
  if (ctrlSource === 'midi') {
    renderMidiController();
    return;
  }
  const tracks = ctrlTracks();
  const size = ctrlPageSize();
  const pages = Math.max(1, Math.ceil(tracks.length / size));
  if (ctrlPage > pages - 1) ctrlPage = pages - 1;
  if (ctrlPage < 0) ctrlPage = 0;

  const slice = tracks.slice(ctrlPage * size, ctrlPage * size + size);
  const signature = `${slice.map((track) => track.id + ':' + track.name).join('|')}|${size}`;
  if (signature !== ctrlSignature) {
    buildController(slice);
    ctrlSignature = signature;
  }

  const range = $('#ctrlRange');
  if (range) {
    range.textContent = tracks.length
      ? `${ctrlPage * size + 1}–${ctrlPage * size + slice.length} из ${tracks.length}`
      : 'нет каналов';
  }

  for (const track of slice) {
    const parts = ctrlStripEls.get(track.id);
    if (!parts) continue;
    parts.el.style.setProperty('--c', track.color || '#64748b');
    const volume = Math.max(0, Math.min(1, effective(track, 'volume') ?? 0.8));
    parts.fill.style.height = volume * 100 + '%';
    parts.thumb.style.bottom = volume * 100 + '%';
    const pan = Math.max(-1, Math.min(1, track.pan || 0));
    parts.dot.style.transform = `translate(-50%, -100%) rotate(${pan * 135}deg)`;
    parts.knobVal.textContent = panLabel(pan);
    parts.faderVal.textContent = dbLabel(volume);
    parts.solo.classList.toggle('on', Boolean(effective(track, 'solo')));
    parts.mute.classList.toggle('on', Boolean(effective(track, 'mute')));
    parts.arm.classList.toggle('on', Boolean(effective(track, 'arm')));
  }

  $('#ctrlPlay').classList.toggle('active', Boolean(state.song.playing));
  $('#ctrlRecord').classList.toggle('on', Boolean(state.song.record));
  $('#ctrlLoop').classList.toggle('on', Boolean(state.song.loop));
}

function renderMidiController() {
  const size = ctrlPageSize();
  const strips = midiStrips;
  const pages = Math.max(1, Math.ceil(strips.length / size));
  if (ctrlPage > pages - 1) ctrlPage = pages - 1;
  if (ctrlPage < 0) ctrlPage = 0;
  const slice = strips.slice(ctrlPage * size, ctrlPage * size + size);
  const signature = 'midi|' + slice.map((strip) => strip.cc + ':' + strip.name).join('|') + '|' + size;
  if (signature !== ctrlSignature) {
    buildMidiController(slice);
    ctrlSignature = signature;
  }
  const range = $('#ctrlRange');
  if (range) {
    range.textContent = strips.length
      ? `${ctrlPage * size + 1}–${ctrlPage * size + slice.length} из ${strips.length}`
      : midiReady ? 'нет слоёв' : 'MIDI-порт не поднялся';
  }
  for (const strip of slice) {
    const parts = ctrlStripEls.get(strip.cc);
    if (!parts) continue;
    const value = midiValues[strip.cc] || 0;
    parts.fill.style.height = (value / 127) * 100 + '%';
    parts.thumb.style.bottom = (value / 127) * 100 + '%';
    parts.faderVal.textContent = String(value);
    parts.toggle.classList.toggle('on', value >= 64);
    parts.toggle.textContent = value >= 64 ? 'вкл' : 'выкл';
  }
  $('.ctrl-transport').classList.add('hidden');
}

function buildMidiController(slice) {
  const container = $('#ctrlStrips');
  container.innerHTML = '';
  ctrlStripEls.clear();
  container.style.gridTemplateColumns = `repeat(${Math.max(1, slice.length)}, minmax(0, 1fr))`;

  for (const strip of slice) {
    const el = document.createElement('div');
    el.className = 'cstrip';
    el.dataset.cc = strip.cc;
    el.innerHTML = `
      <div class="cstrip-name"></div>
      <button class="cbtn midi-toggle">выкл</button>
      <div class="cfader"><div class="cfader-fill"></div><div class="cfader-thumb"></div></div>
      <div class="cval cval-vol">0</div>`;
    el.querySelector('.cstrip-name').textContent = strip.name;
    container.appendChild(el);

    const parts = {
      el,
      fill: el.querySelector('.cfader-fill'),
      thumb: el.querySelector('.cfader-thumb'),
      faderVal: el.querySelector('.cval-vol'),
      toggle: el.querySelector('.midi-toggle'),
    };
    ctrlStripEls.set(strip.cc, parts);

    parts.toggle.addEventListener('click', () => {
      const next = (midiValues[strip.cc] || 0) >= 64 ? 0 : 127;
      midiValues[strip.cc] = next;
      sendMidiCc(strip.channel, strip.cc, next);
      vibrate(8);
      renderMidiController();
    });

    attachMidiFader(el.querySelector('.cfader'), strip);
    attachDoubleTap(el.querySelector('.cfader'), () => {
      midiValues[strip.cc] = 0;
      sendMidiCc(strip.channel, strip.cc, 0);
      renderMidiController();
    });
  }
}

function attachMidiFader(fader, strip) {
  let active = false;
  let lastSent = 0;
  const paint = (value) => {
    const parts = ctrlStripEls.get(strip.cc);
    if (!parts) return;
    const clamped = Math.max(0, Math.min(127, Math.round(value)));
    parts.fill.style.height = (clamped / 127) * 100 + '%';
    parts.thumb.style.bottom = (clamped / 127) * 100 + '%';
    parts.faderVal.textContent = String(clamped);
    midiValues[strip.cc] = clamped;
  };
  const valueAt = (clientY) => {
    const rect = fader.getBoundingClientRect();
    return (1 - (clientY - rect.top) / rect.height) * 127;
  };
  fader.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    active = true;
    fader.setPointerCapture(event.pointerId);
    const value = valueAt(event.clientY);
    paint(value);
    lastSent = performance.now();
    sendMidiCc(strip.channel, strip.cc, Math.round(value));
  });
  fader.addEventListener('pointermove', (event) => {
    if (!active) return;
    const value = valueAt(event.clientY);
    paint(value);
    const now = performance.now();
    if (now - lastSent > 60) {
      lastSent = now;
      sendMidiCc(strip.channel, strip.cc, Math.round(value));
    }
  });
  const finish = (event) => {
    if (!active) return;
    active = false;
    sendMidiCc(strip.channel, strip.cc, Math.round(valueAt(event.clientY)));
    if (fader.hasPointerCapture(event.pointerId)) fader.releasePointerCapture(event.pointerId);
  };
  fader.addEventListener('pointerup', finish);
  fader.addEventListener('pointercancel', finish);
}

function sendMidiCc(channel, controller, value) {
  return api('/api/midi/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'cc', channel, controller, value }),
  }).catch(() => {});
}

function buildController(slice) {
  const container = $('#ctrlStrips');
  container.innerHTML = '';
  ctrlStripEls.clear();
  container.style.gridTemplateColumns = `repeat(${Math.max(1, slice.length)}, minmax(0, 1fr))`;
  $('.ctrl-transport').classList.remove('hidden');

  for (const track of slice) {
    const el = document.createElement('div');
    el.className = 'cstrip';
    el.dataset.id = track.id;
    el.style.setProperty('--c', track.color || '#64748b');
    el.innerHTML = `
      <div class="cstrip-name"></div>
      <div class="cknob"><div class="cknob-dot"></div></div>
      <div class="cval cval-pan">C</div>
      <div class="cfader"><div class="cfader-fill"></div><div class="cfader-thumb"></div></div>
      <div class="cval cval-vol">0.0</div>
      <div class="cbtns">
        <button class="cbtn s" data-act="solo">S</button>
        <button class="cbtn m" data-act="mute">M</button>
        <button class="cbtn r" data-act="arm">R</button>
      </div>`;
    el.querySelector('.cstrip-name').textContent = track.name;
    container.appendChild(el);

    const parts = {
      el,
      fill: el.querySelector('.cfader-fill'),
      thumb: el.querySelector('.cfader-thumb'),
      dot: el.querySelector('.cknob-dot'),
      knobVal: el.querySelector('.cval-pan'),
      faderVal: el.querySelector('.cval-vol'),
      solo: el.querySelector('.cbtn.s'),
      mute: el.querySelector('.cbtn.m'),
      arm: el.querySelector('.cbtn.r'),
    };
    ctrlStripEls.set(track.id, parts);
    attachCtrlFader(el.querySelector('.cfader'), track.id);
    attachKnob(el.querySelector('.cknob'), track.id);
    attachDoubleTap(el.querySelector('.cfader'), () => resetCtrlVolume(track.id));
    attachDoubleTap(el.querySelector('.cknob'), () => resetCtrlPan(track.id));
    if (track.kind !== 'track') parts.arm.style.visibility = 'hidden';
  }
}

// Live's fader law: position 0..1 -> dB, with unity (0 dB) near 0.85
function faderToDb(position) {
  const value = Math.max(0, Math.min(1, position));
  if (value <= 0.0001) return -Infinity;
  // unity sits at 0.85, the top of the fader is +6 dB
  if (value >= 0.85) return (6 * (value - 0.85)) / 0.15;
  return Math.max(40 * Math.log10(value / 0.85), -70);
}

function dbLabel(position) {
  const db = faderToDb(position);
  if (!Number.isFinite(db)) return '-inf';
  if (db <= -69.5) return '-inf';
  return (db > 0 ? '+' : '') + db.toFixed(1);
}

function panLabel(value) {
  if (Math.abs(value) < 0.02) return 'C';
  const amount = Math.round(Math.abs(value) * 100);
  return (value < 0 ? 'L' : 'R') + amount;
}

function resetCtrlVolume(trackId) {
  const parts = ctrlStripEls.get(trackId);
  if (parts) {
    parts.fill.style.height = '85%';
    parts.thumb.style.bottom = '85%';
    parts.faderVal.textContent = dbLabel(0.85);
  }
  sendQuiet({ cmd: 'volume', track: trackId, value: 0.85 });
  vibrate(8);
}

function resetCtrlPan(trackId) {
  const parts = ctrlStripEls.get(trackId);
  if (parts) {
    parts.dot.style.transform = 'translate(-50%, -100%) rotate(0deg)';
    parts.knobVal.textContent = 'C';
  }
  sendQuiet({ cmd: 'pan', track: trackId, value: 0 });
  vibrate(8);
}

function attachCtrlFader(fader, trackId) {
  let active = false;
  let lastSent = 0;

  const paint = (value) => {
    const parts = ctrlStripEls.get(trackId);
    if (!parts) return;
    const clamped = Math.max(0, Math.min(1, value));
    parts.fill.style.height = clamped * 100 + '%';
    parts.thumb.style.bottom = clamped * 100 + '%';
    parts.faderVal.textContent = dbLabel(clamped);
  };

  const valueAt = (clientY) => {
    const rect = fader.getBoundingClientRect();
    return Math.max(0, Math.min(1, 1 - (clientY - rect.top) / rect.height));
  };

  fader.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    active = true;
    fader.setPointerCapture(event.pointerId);
    const value = valueAt(event.clientY);
    paint(value);
    lastSent = performance.now();
    sendQuiet({ cmd: 'volume', track: trackId, value: Math.round(value * 1000) / 1000 });
  });

  fader.addEventListener('pointermove', (event) => {
    if (!active) return;
    const value = valueAt(event.clientY);
    paint(value);
    const now = performance.now();
    if (now - lastSent > 70) {
      lastSent = now;
      sendQuiet({ cmd: 'volume', track: trackId, value: Math.round(value * 1000) / 1000 });
    }
  });

  const finish = (event) => {
    if (!active) return;
    active = false;
    const value = valueAt(event.clientY);
    sendQuiet({ cmd: 'volume', track: trackId, value: Math.round(value * 1000) / 1000 });
    if (fader.hasPointerCapture(event.pointerId)) fader.releasePointerCapture(event.pointerId);
  };

  fader.addEventListener('pointerup', finish);
  fader.addEventListener('pointercancel', finish);
}

function attachKnob(knob, trackId) {
  let active = false;
  let startY = 0;
  let startValue = 0;
  let lastSent = 0;

  knob.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    active = true;
    startY = event.clientY;
    const track = findTrack(trackId);
    startValue = track ? track.pan || 0 : 0;
    knob.setPointerCapture(event.pointerId);
  });

  knob.addEventListener('pointermove', (event) => {
    if (!active) return;
    const value = Math.max(-1, Math.min(1, startValue + (startY - event.clientY) / 110));
    const parts = ctrlStripEls.get(trackId);
    if (parts) {
      parts.dot.style.transform = `translate(-50%, -100%) rotate(${value * 135}deg)`;
      parts.knobVal.textContent = panLabel(value);
    }
    const now = performance.now();
    if (now - lastSent > 70) {
      lastSent = now;
      sendQuiet({ cmd: 'pan', track: trackId, value: Math.round(value * 100) / 100 });
    }
  });

  const finish = () => { active = false; };
  knob.addEventListener('pointerup', finish);
  knob.addEventListener('pointercancel', finish);
}

/* ------------------------------------------------------------------ clips */

function renderClips() {
  const signature = `${trackSignature()}|${state.scenes.length}`;
  if (signature !== clipsSignature) {
    buildClips();
    clipsSignature = signature;
  }
  for (const entry of clipEls) {
    const cell = state.clips[entry.trackIndex] && state.clips[entry.trackIndex][entry.sceneIndex];
    if (!cell) continue;
    entry.el.classList.toggle('has', Boolean(cell.has));
    entry.el.classList.toggle('playing', Boolean(cell.playing));
    entry.el.classList.toggle('triggered', Boolean(cell.triggered));
    const label = cell.has ? cell.name || 'клип' : '';
    if (entry.el.textContent !== label) entry.el.textContent = label;
  }
}

function buildClips() {
  const grid = $('#clips');
  grid.innerHTML = '';
  clipEls.length = 0;

  const tracks = state.tracks.filter((track) => track.kind === 'track');
  const scenes = state.scenes;
  if (!tracks.length || !scenes.length) {
    grid.style.gridTemplateColumns = '1fr';
    grid.innerHTML = '<div class="hint" style="padding:24px">Нет клипов в этой сессии</div>';
    return;
  }

  grid.style.gridTemplateColumns = `150px repeat(${tracks.length}, minmax(88px, 1fr))`;

  const corner = document.createElement('div');
  corner.className = 'clip-col-head';
  grid.appendChild(corner);

  for (const track of tracks) {
    const head = document.createElement('div');
    head.className = 'clip-col-head';
    head.textContent = track.name;
    head.style.color = track.color;
    grid.appendChild(head);
  }

  for (const scene of scenes) {
    const sceneBtn = document.createElement('button');
    sceneBtn.className = 'scene-btn';
    sceneBtn.innerHTML = '<span class="play">▶</span><span></span>';
    sceneBtn.querySelector('span:last-child').textContent = scene.name || `Сцена ${scene.index + 1}`;
    sceneBtn.addEventListener('click', () => {
      vibrate(8);
      send({ cmd: 'fire_scene', index: scene.index }).catch(() => {});
    });
    grid.appendChild(sceneBtn);

    for (const track of tracks) {
      const cell = document.createElement('button');
      cell.className = 'clip';
      cell.style.setProperty('--c', track.color || '#64748b');
      cell.dataset.track = track.index;
      cell.dataset.scene = scene.index;
      cell.addEventListener('click', () => {
        const current = state.clips[track.index] && state.clips[track.index][scene.index];
        if (!current || !current.has) return;
        vibrate(8);
        if (current.playing) {
          send({ cmd: 'stop_clip', track: track.index, scene: scene.index }).catch(() => {});
        } else {
          send({ cmd: 'fire_clip', track: track.index, scene: scene.index }).catch(() => {});
        }
      });
      grid.appendChild(cell);
      clipEls.push({ el: cell, trackIndex: track.index, sceneIndex: scene.index });
    }
  }
}

/* ------------------------------------------------------------------ songs */

function buildSectionsDom() {
  const container = $('#sections');
  container.innerHTML = '';
  sectionEls.clear();

  const song = songs.find((item) => item.name === selectedSong);
  if (!song) return;

  song.sections.forEach((section, index) => {
    const button = document.createElement('button');
    button.className = 'section-btn';
    button.dataset.key = section.key;
    const label = section.label || (song.sections.length === 1 ? 'Играть' : `Часть ${index + 1}`);
    button.innerHTML = '<span class="section-label"></span><span class="marker">▶</span>';
    button.querySelector('.section-label').textContent = label;
    button.addEventListener('click', () => fireSection(section));
    container.appendChild(button);
    sectionEls.set(section.key, button);
  });
}

function buildSetlistDom() {
  const container = $('#setlist');
  container.innerHTML = '';
  container.classList.toggle('order-mode', orderMode);
  setlistRows.clear();

  const badge = $('#setlistSource');
  if (badge) badge.textContent = setlistSource() === 'cues' ? 'локаторы' : 'сцены';

  if (!songs.length) {
    const hint = setlistSource() === 'cues'
      ? 'В этой сессии нет локаторов. Поставьте локаторы в Arrangement view (правый клик по линейке → Add Locator) — они появятся здесь как песни.'
      : 'В этой сессии нет сцен. Добавьте сцены в Ableton — они появятся здесь как песни.';
    const box = document.createElement('div');
    box.className = 'empty-hint';
    box.textContent = hint;
    container.appendChild(box);
    return;
  }

  songs.forEach((song, index) => {
    const row = document.createElement('button');
    row.className = 'song-row';
    row.innerHTML = `
      <span class="song-num"></span>
      <span class="song-title"></span>
      <span class="song-meta"></span>
      <span class="song-dot hidden"></span>
      <span class="song-move">
        <button data-move="-1" aria-label="Выше">▲</button>
        <button data-move="1" aria-label="Ниже">▼</button>
      </span>`;
    row.querySelector('.song-num').textContent = String(index + 1).padStart(2, '0');
    row.querySelector('.song-title').textContent = song.name;
    const meta = [];
    if (song.key) meta.push(song.key);
    if (song.sections.length > 1) meta.push(song.sections.length + ' част.');
    row.querySelector('.song-meta').textContent = meta.join(' · ');
    row.addEventListener('click', (event) => {
      const move = event.target.closest('[data-move]');
      if (move) {
        event.stopPropagation();
        moveSong(index, Number(move.dataset.move));
        return;
      }
      if (orderMode) return;
      selectSong(song.name, true);
    });
    container.appendChild(row);
    setlistRows.set(index, row);
  });
}

function setOrderMode(value) {
  orderMode = value;
  $('#btnOrder').classList.toggle('active', value);
  buildSetlistDom();
  patchSongs();
}

function saveSetlistMeta() {
  api('/api/setlist', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(setlistMeta),
  }).catch(() => toast('Не удалось сохранить порядок'));
}

function moveSong(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= songs.length) return;
  const names = songs.map((song) => song.name);
  const swap = names[index];
  names[index] = names[target];
  names[target] = swap;
  setlistMeta = { ...setlistMeta, order: names };
  saveSetlistMeta();
  songs = buildSongs();
  songsSignature = songsKey();
  buildSetlistDom();
  buildSectionsDom();
  patchSongs();
  updateNext();
  vibrate(6);
}

function patchSongs() {
  const song = songs.find((item) => item.name === selectedSong);
  const isPlaying = Boolean(song && song.sections.some((section) => section.key === currentKey));

  $('#nowTitle').textContent = song ? song.name : 'Нет сцен';
  $('#nowLabel').textContent = isPlaying ? 'СЕЙЧАС ИГРАЕТ' : 'ВЫБРАНО';
  $('#nowLabel').classList.toggle('playing', isPlaying);

  const keyEl = $('#nowKey');
  keyEl.textContent = song && song.key ? song.key : '';
  keyEl.classList.toggle('hidden', !(song && song.key));

  const noteEl = $('#nowNote');
  noteEl.textContent = song && song.note ? song.note : '';
  noteEl.classList.toggle('hidden', !(song && song.note));

  $('#btnEditSong').disabled = !song;
  $('#btnLyrics').disabled = !song;

  const length = Number(state.song.length) || 0;
  const position = Number(state.song.position) || 0;
  const progress = length > 0 ? Math.max(0, Math.min(100, (position / length) * 100)) : 0;
  const bar = $('#nowProgress');
  if (bar) bar.style.width = progress + '%';

  const activeKey = pendingKey && performance.now() < pendingUntil ? pendingKey : currentKey;
  for (const [key, el] of sectionEls) {
    el.classList.toggle('playing', key === currentKey);
    el.classList.toggle('pending', key === activeKey && key !== currentKey);
  }

  for (const [index, el] of setlistRows) {
    const item = songs[index];
    if (!item) continue;
    const playing = item.sections.some((section) => section.key === currentKey);
    el.classList.toggle('selected', item.name === selectedSong);
    el.classList.toggle('playing', playing);
    el.querySelector('.song-dot').classList.toggle('hidden', !playing);
  }
}

function updateNext() {
  const index = songs.findIndex((song) => song.name === selectedSong);
  const next = index >= 0 ? songs[index + 1] : songs[0];
  $('#nextTitle').textContent = next ? next.name : '—';
  $('#btnPrevSong').disabled = index <= 0;
  $('#btnNextSong').disabled = index < 0 || index >= songs.length - 1;
}

/* ------------------------------------------------------------------ пульт X32 */

let consoleState = null;
let consoleTab = 'channels';
let consoleSendChannel = '01';
let consoleBank = 0;
let consoleMode = 'list';
const X32_COLORS = ['#8b9bb0', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#06b6d4', '#eab308', '#ec4899', '#64748b', '#84cc16', '#f97316', '#3b82f6', '#14b8a6', '#d946ef', '#f43f5e', '#0ea5e9'];

async function consoleCmd(payload) {
  try {
    await api('/api/console/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch { /* ignore */ }
}

const EQ_FREQS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const EQ_GRID_DB = [-12, -6, 0, 6, 12];
const EQ_FS = 48000;

function eqPeakDb(freq, f0, gain, q) {
  if (!gain) return 0;
  const A = Math.pow(10, gain / 40);
  const w0 = (2 * Math.PI * f0) / EQ_FS;
  const alpha = Math.sin(w0) / (2 * Math.max(0.1, q));
  const b0 = 1 + alpha * A;
  const b1 = -2 * Math.cos(w0);
  const b2 = 1 - alpha * A;
  const a0 = 1 + alpha / A;
  const a1 = -2 * Math.cos(w0);
  const a2 = 1 - alpha / A;
  const w = (2 * Math.PI * freq) / EQ_FS;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const numRe = b0 + b1 * cw + b2 * c2;
  const numIm = -(b1 * sw + b2 * s2);
  const denRe = a0 + a1 * cw + a2 * c2;
  const denIm = -(a1 * sw + a2 * s2);
  const num = Math.hypot(numRe, numIm);
  const den = Math.hypot(denRe, denIm) || 1;
  return 20 * Math.log10(num / den);
}

function eqHighPassDb(freq, cutoff) {
  if (!cutoff || cutoff <= 20) return 0;
  const w0 = (2 * Math.PI * cutoff) / EQ_FS;
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const cosw0 = Math.cos(w0);
  const b0 = (1 + cosw0) / 2;
  const b1 = -(1 + cosw0);
  const b2 = (1 + cosw0) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosw0;
  const a2 = 1 - alpha;
  const w = (2 * Math.PI * freq) / EQ_FS;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const num = Math.hypot(b0 + b1 * cw + b2 * c2, -(b1 * sw + b2 * s2));
  const den = Math.hypot(a0 + a1 * cw + a2 * c2, -(a1 * sw + a2 * s2)) || 1;
  return 20 * Math.log10(num / den);
}

function buildEqEditor(box, channelId, params) {
  const value = (path, fallback) => (params[path] !== undefined ? Number(params[path]) : fallback);
  const bands = [1, 2, 3, 4].map((band) => ({
    band,
    f: value(`eq/${band}/f`, [100, 400, 1600, 6000][band - 1]),
    g: value(`eq/${band}/g`, 0),
    q: value(`eq/${band}/q`, 1),
  }));
  let lowCut = value('preamp/hpf', 80);
  const lowCutOn = Number(value('preamp/hpon', 0)) > 0;

  const canvas = document.createElement('canvas');
  canvas.className = 'con-eq';
  box.appendChild(canvas);
  const readout = document.createElement('div');
  readout.className = 'con-eq-read';
  box.appendChild(readout);

  const width = 760;
  const height = 300;
  canvas.width = width;
  canvas.height = height;
  const padding = { left: 34, right: 10, top: 10, bottom: 20 };
  const plotW = width - padding.left - padding.right;
  const plotH = height - padding.top - padding.bottom;
  const dbMax = 18;

  const xOf = (freq) => padding.left + (plotW * Math.log(freq / 20)) / Math.log(20000 / 20);
  const freqOf = (x) => 20 * Math.pow(20000 / 20, (x - padding.left) / plotW);
  const yOf = (db) => padding.top + plotH / 2 - (db / dbMax) * (plotH / 2);
  const dbOf = (y) => ((padding.top + plotH / 2) - y) / (plotH / 2) * dbMax;

  const totalDb = (freq) => {
    let sum = lowCutOn ? eqHighPassDb(freq, lowCut) : 0;
    for (const band of bands) sum += eqPeakDb(freq, band.f, band.g, band.q);
    return sum;
  };

  const draw = () => {
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) {
      readout.textContent = bands
        .map((band) => `${band.band}: ${Math.round(band.f)} Гц ${band.g > 0 ? '+' : ''}${band.g.toFixed(1)} дБ Q ${band.q.toFixed(1)}`)
        .join('   ');
      return;
    }
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0d141d';
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    ctx.font = '11px -apple-system, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    for (const freq of EQ_FREQS) {
      const x = xOf(freq);
      ctx.beginPath();
      ctx.moveTo(x, padding.top);
      ctx.lineTo(x, padding.top + plotH);
      ctx.stroke();
      const label = freq >= 1000 ? freq / 1000 + 'k' : String(freq);
      ctx.fillText(label, x - 8, height - 6);
    }
    for (const db of EQ_GRID_DB) {
      const y = yOf(db);
      ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.moveTo(padding.left, y);
      ctx.lineTo(padding.left + plotW, y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.fillText(db + '', 8, y + 4);
    }

    ctx.beginPath();
    for (let px = 0; px <= plotW; px += 2) {
      const freq = freqOf(padding.left + px);
      const db = Math.max(-dbMax, Math.min(dbMax, totalDb(freq)));
      const x = padding.left + px;
      const y = yOf(db);
      if (px === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#ffd54a';
    ctx.lineWidth = 2;
    ctx.stroke();

    bands.forEach((band) => {
      const x = xOf(band.f);
      const y = yOf(Math.max(-dbMax, Math.min(dbMax, band.g)));
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(13,20,29,0.9)';
      ctx.fill();
      ctx.strokeStyle = '#ffd54a';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#ffd54a';
      ctx.font = 'bold 11px -apple-system, sans-serif';
      ctx.fillText(String(band.band), x - 3, y + 4);
    });

    readout.textContent = bands
      .map((band) => `${band.band}: ${Math.round(band.f)} Гц ${band.g > 0 ? '+' : ''}${band.g.toFixed(1)} дБ Q ${band.q.toFixed(1)}`)
      .join('   ');
  };

  let drag = null;
  const sendBand = (band) => {
    consoleCmd({ action: 'param', channel: channelId, path: `eq/${band.band}/f`, value: Math.round(band.f) });
    consoleCmd({ action: 'param', channel: channelId, path: `eq/${band.band}/g`, value: Math.round(band.g * 10) / 10 });
  };

  canvas.addEventListener('pointerdown', (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const y = ((event.clientY - rect.top) / rect.height) * height;
    let best = null;
    let bestDist = 40;
    for (const band of bands) {
      const dist = Math.hypot(xOf(band.f) - x, yOf(band.g) - y);
      if (dist < bestDist) { bestDist = dist; best = band; }
    }
    if (best) {
      drag = best;
      canvas.setPointerCapture(event.pointerId);
    }
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const y = ((event.clientY - rect.top) / rect.height) * height;
    drag.f = Math.max(20, Math.min(20000, Math.round(freqOf(x))));
    drag.g = Math.max(-15, Math.min(15, Math.round(dbOf(y) * 10) / 10));
    draw();
  });

  const finish = () => {
    if (!drag) return;
    sendBand(drag);
    drag = null;
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);

  canvas.addEventListener('dblclick', (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const y = ((event.clientY - rect.top) / rect.height) * height;
    for (const band of bands) {
      if (Math.hypot(xOf(band.f) - x, yOf(band.g) - y) < 30) {
        band.g = 0;
        draw();
        sendBand(band);
        return;
      }
    }
  });

  draw();
  return { draw, bands, lowCut: () => lowCut };
}

function conSheetControl(parent, title, channel, path, min, max, step, value, unit) {
  const row = document.createElement('div');
  row.className = 'con-ctl';
  const label = document.createElement('span');
  label.className = 'con-ctl-label';
  label.textContent = title;
  const valueLabel = document.createElement('span');
  valueLabel.className = 'con-ctl-value';
  const show = (val) => {
    const rounded = Math.round(Number(val) * 10) / 10;
    valueLabel.textContent = rounded + (unit || '');
  };
  show(value);
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = String(min);
  slider.max = String(max);
  slider.step = String(step);
  slider.value = String(value);
  let timer = 0;
  slider.addEventListener('input', () => {
    show(slider.value);
    clearTimeout(timer);
    timer = setTimeout(() => consoleCmd({ action: 'param', channel, path, value: Number(slider.value) }), 70);
  });
  row.append(label, slider, valueLabel);
  parent.appendChild(row);
}

function conSheetToggle(parent, title, channel, path, value) {
  const row = document.createElement('label');
  row.className = 'con-ctl con-ctl-bool';
  const label = document.createElement('span');
  label.className = 'con-ctl-label';
  label.textContent = title;
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = Number(value) > 0;
  box.addEventListener('change', () => {
    consoleCmd({ action: 'param', channel, path, value: box.checked ? 1 : 0 });
  });
  row.append(label, box);
  parent.appendChild(row);
}

function conSheetSection(parent, title, build) {
  const section = document.createElement('div');
  section.className = 'con-section';
  const head = document.createElement('h3');
  head.textContent = title;
  section.appendChild(head);
  build(section);
  parent.appendChild(section);
}

/* ---------------- полноэкранный эквалайзер ---------------- */

let eqSession = null;
let rtaState = { enabled: false, analyser: null, ctx: null, stream: null, raf: 0, data: null };

async function toggleRta() {
  if (rtaState.enabled) {
    stopRta();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.82;
    source.connect(analyser);
    rtaState = {
      enabled: true,
      analyser,
      ctx,
      stream,
      raf: 0,
      data: new Uint8Array(analyser.frequencyBinCount),
    };
    const loop = () => {
      if (!rtaState.enabled) return;
      eqDraw();
      rtaState.raf = requestAnimationFrame(loop);
    };
    loop();
    toast('RTA включён — микрофон');
  } catch (error) {
    toast('Микрофон недоступен: нужен HTTPS и разрешение');
  }
}

function stopRta() {
  rtaState.enabled = false;
  if (rtaState.raf) cancelAnimationFrame(rtaState.raf);
  if (rtaState.stream) rtaState.stream.getTracks().forEach((track) => track.stop());
  if (rtaState.ctx) { try { rtaState.ctx.close(); } catch { /* ignore */ } }
  rtaState = { enabled: false, analyser: null, ctx: null, stream: null, raf: 0, data: null };
  eqDraw();
}

function eqBandDefaults(band) {
  return [100, 400, 1600, 6000][band - 1] || 1000;
}

function openEqFull(id) {
  const channel = ((consoleState && consoleState.channels) || []).find((item) => item.id === id);
  if (!channel) return;
  const params = channel.params || {};
  const val = (path, fallback) => (params[path] !== undefined ? Number(params[path]) : fallback);
  eqSession = {
    id,
    name: channel.name || 'CH ' + id,
    bands: [1, 2, 3, 4].map((band) => ({
      band,
      f: val(`eq/${band}/f`, eqBandDefaults(band)),
      g: val(`eq/${band}/g`, 0),
      q: val(`eq/${band}/q`, 1),
    })),
    lowCut: val('preamp/hpf', 80),
    lowCutOn: Number(val('preamp/hpon', 0)) > 0,
    active: 1,
    drag: null,
    pinch: null,
  };
  const title = $('#eqTitle');
  if (title) title.textContent = 'EQ · ' + id + ' ' + eqSession.name;
  const screen = $('#eqScreen');
  if (!screen) return;
  screen.classList.remove('hidden');
  requestAnimationFrame(() => {
    eqAttachCanvas();
    eqLayout();
    eqBuildFoot();
    eqDraw();
  });
}

function closeEqFull() {
  const screen = $('#eqScreen');
  if (screen) screen.classList.add('hidden');
  if (rtaState.enabled) stopRta();
  eqSession = null;
}

function eqGeom() {
  const canvas = $('#eqCanvas');
  if (!canvas) return null;
  const width = canvas.clientWidth || 800;
  const height = canvas.clientHeight || 500;
  const padding = { left: 46, right: 16, top: 16, bottom: 28 };
  return {
    canvas,
    width,
    height,
    padding,
    plotW: Math.max(40, width - padding.left - padding.right),
    plotH: Math.max(40, height - padding.top - padding.bottom),
    dbMax: 18,
  };
}

function eqLayout() {
  const geo = eqGeom();
  if (!geo) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  geo.canvas.width = Math.round(geo.width * dpr);
  geo.canvas.height = Math.round(geo.height * dpr);
  const ctx = geo.canvas.getContext && geo.canvas.getContext('2d');
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function eqDraw() {
  if (!eqSession) return;
  const geo = eqGeom();
  if (!geo) return;
  const ctx = geo.canvas.getContext && geo.canvas.getContext('2d');
  if (!ctx) return;
  const { width, height, padding, plotW, plotH, dbMax } = geo;

  const xOf = (freq) => padding.left + (plotW * Math.log(Math.max(20, freq) / 20)) / Math.log(20000 / 20);
  const yOf = (db) => padding.top + plotH / 2 - (Math.max(-dbMax, Math.min(dbMax, db)) / dbMax) * (plotH / 2);

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#080c12';
  ctx.fillRect(0, 0, width, height);

  ctx.font = '12px -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  for (const freq of EQ_FREQS) {
    const x = xOf(freq);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(x, padding.top);
    ctx.lineTo(x, padding.top + plotH);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.textAlign = 'center';
    ctx.fillText(freq >= 1000 ? freq / 1000 + 'k' : String(freq), x, height - 12);
  }
  ctx.textAlign = 'left';
  for (const db of EQ_GRID_DB) {
    const y = yOf(db);
    ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,0.25)' : 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(padding.left + plotW, y);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.fillText((db > 0 ? '+' : '') + db, 8, y);
  }

  const totalDb = (freq) => {
    let sum = eqSession.lowCutOn ? eqHighPassDb(freq, eqSession.lowCut) : 0;
    for (const band of eqSession.bands) sum += eqPeakDb(freq, band.f, band.g, band.q);
    return sum;
  };

  if (rtaState.enabled && rtaState.analyser) {
    const analyser = rtaState.analyser;
    const data = rtaState.data;
    analyser.getByteFrequencyData(data);
    const binHz = (rtaState.ctx.sampleRate || 48000) / analyser.fftSize;
    ctx.beginPath();
    ctx.moveTo(padding.left, padding.top + plotH);
    for (let px = 0; px <= plotW; px += 1) {
      const freq = 20 * Math.pow(20000 / 20, px / plotW);
      const bin = Math.max(0, Math.min(data.length - 1, Math.round(freq / binHz)));
      const value = data[bin] / 255;
      const db = -60 + value * 66;
      ctx.lineTo(padding.left + px, yOf(db));
    }
    ctx.lineTo(padding.left + plotW, padding.top + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(34,197,94,0.22)';
    ctx.fill();
  }

  ctx.beginPath();
  for (let px = 0; px <= plotW; px += 1) {
    const freq = 20 * Math.pow(20000 / 20, px / plotW);
    const y = yOf(totalDb(freq));
    const x = padding.left + px;
    if (px === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = '#ffd54a';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  for (const band of eqSession.bands) {
    const x = xOf(band.f);
    const y = yOf(band.g);
    const active = band.band === eqSession.active;
    ctx.beginPath();
    ctx.arc(x, y, active ? 16 : 13, 0, Math.PI * 2);
    ctx.fillStyle = active ? 'rgba(255,213,74,0.22)' : 'rgba(8,12,18,0.85)';
    ctx.fill();
    ctx.strokeStyle = '#ffd54a';
    ctx.lineWidth = active ? 3 : 2;
    ctx.stroke();
    ctx.fillStyle = '#ffd54a';
    ctx.font = 'bold 13px -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(String(band.band), x, y + 1);
  }
}

function eqFootUpdate() {
  if (!eqSession) return;
  $$('.eq-band').forEach((button) => {
    button.classList.toggle('active', Number(button.dataset.band) === eqSession.active);
  });
  const qSlider = $('#eqQ');
  if (qSlider) {
    const band = eqSession.bands.find((item) => item.band === eqSession.active) || eqSession.bands[0];
    qSlider.value = String(band.q);
    const out = $('#eqQVal');
    if (out) out.textContent = Number(band.q).toFixed(1);
  }
}

function eqAttachCanvas() {
  const canvas = $('#eqCanvas');
  if (!canvas || canvas.dataset.bound) return;
  canvas.dataset.bound = '1';
  const pointers = new Map();

  const local = (event) => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  canvas.addEventListener('pointerdown', (event) => {
    if (!eqSession) return;
    try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    const point = local(event);
    pointers.set(event.pointerId, point);
    const geo = eqGeom();
    if (!geo) return;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const band = eqSession.bands.find((item) => item.band === eqSession.active) || eqSession.bands[0];
      eqSession.pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, q: band.q };
      eqSession.drag = null;
      return;
    }
    const xOf = (freq) => geo.padding.left + (geo.plotW * Math.log(Math.max(20, freq) / 20)) / Math.log(20000 / 20);
    const yOf = (db) => geo.padding.top + geo.plotH / 2 - (Math.max(-geo.dbMax, Math.min(geo.dbMax, db)) / geo.dbMax) * (geo.plotH / 2);
    let best = null;
    let bestDist = 40;
    for (const band of eqSession.bands) {
      const dist = Math.hypot(xOf(band.f) - point.x, yOf(band.g) - point.y);
      if (dist < bestDist) { bestDist = dist; best = band; }
    }
    if (best) {
      eqSession.active = best.band;
      eqSession.drag = best;
      eqFootUpdate();
      eqDraw();
    }
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!eqSession) return;
    const point = local(event);
    if (pointers.has(event.pointerId)) pointers.set(event.pointerId, point);
    if (eqSession.pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const band = eqSession.bands.find((item) => item.band === eqSession.active);
      if (band) {
        band.q = Math.max(0.3, Math.min(10, eqSession.pinch.q * (eqSession.pinch.dist / dist)));
        eqDraw();
        eqFootUpdate();
        eqUpdateChip();
      }
      return;
    }
    if (!eqSession.drag) return;
    const geo = eqGeom();
    if (!geo) return;
    eqSession.drag.f = Math.max(20, Math.min(20000, Math.round(20 * Math.pow(1000, (point.x - geo.padding.left) / geo.plotW))));
    eqSession.drag.g = Math.max(-15, Math.min(15, Math.round((((geo.padding.top + geo.plotH / 2) - point.y) / (geo.plotH / 2) * geo.dbMax) * 10) / 10));
    eqDraw();
    eqUpdateChip();
  });

  const release = (event) => {
    if (!eqSession) return;
    pointers.delete(event.pointerId);
    if (pointers.size < 2) eqSession.pinch = null;
    if (eqSession.drag) {
      const band = eqSession.drag;
      eqSession.drag = null;
      consoleCmd({ action: 'param', channel: eqSession.id, path: `eq/${band.band}/f`, value: Math.round(band.f) });
      consoleCmd({ action: 'param', channel: eqSession.id, path: `eq/${band.band}/g`, value: Math.round(band.g * 10) / 10 });
      eqFootUpdate();
    }
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
}

function eqBuildFoot() {
  if (!eqSession) return;
  const foot = $('#eqFoot');
  if (!foot) return;
  foot.innerHTML = '';

  const chips = document.createElement('div');
  chips.className = 'eq-bands';
  eqSession.bands.forEach((band) => {
    const button = document.createElement('button');
    button.className = 'eq-band';
    button.dataset.band = String(band.band);
    button.textContent = `${band.band} · ${Math.round(band.f)} Гц  ${band.g > 0 ? '+' : ''}${band.g.toFixed(1)} дБ`;
    button.addEventListener('click', () => {
      eqSession.active = band.band;
      eqBuildFoot();
      eqDraw();
    });
    chips.appendChild(button);
  });
  foot.appendChild(chips);

  const qRow = document.createElement('div');
  qRow.className = 'eq-foot-row';
  const qLabel = document.createElement('span');
  qLabel.textContent = 'Ширина (Q)';
  const qSlider = document.createElement('input');
  qSlider.type = 'range';
  qSlider.id = 'eqQ';
  qSlider.min = '0.3';
  qSlider.max = '10';
  qSlider.step = '0.1';
  const qValue = document.createElement('span');
  qValue.id = 'eqQVal';
  qValue.className = 'eq-foot-row-value';
  let timer = 0;
  qSlider.addEventListener('input', () => {
    const band = eqSession.bands.find((item) => item.band === eqSession.active);
    if (!band) return;
    band.q = Number(qSlider.value);
    qValue.textContent = band.q.toFixed(1);
    eqDraw();
    eqUpdateChip();
    clearTimeout(timer);
    timer = setTimeout(() => {
      consoleCmd({ action: 'param', channel: eqSession.id, path: `eq/${band.band}/q`, value: band.q });
    }, 70);
  });
  qRow.append(qLabel, qSlider, qValue);
  foot.appendChild(qRow);

  const cutRow = document.createElement('div');
  cutRow.className = 'eq-foot-row';
  const cutLabel = document.createElement('span');
  cutLabel.textContent = 'Low cut';
  const cutBox = document.createElement('input');
  cutBox.type = 'checkbox';
  cutBox.checked = eqSession.lowCutOn;
  cutBox.addEventListener('change', () => {
    eqSession.lowCutOn = cutBox.checked;
    eqDraw();
    consoleCmd({ action: 'param', channel: eqSession.id, path: 'preamp/hpon', value: cutBox.checked ? 1 : 0 });
  });
  const cutFreq = document.createElement('input');
  cutFreq.type = 'range';
  cutFreq.min = '20';
  cutFreq.max = '400';
  cutFreq.step = '1';
  cutFreq.value = String(eqSession.lowCut);
  cutFreq.addEventListener('input', () => {
    eqSession.lowCut = Number(cutFreq.value);
    eqDraw();
  });
  cutFreq.addEventListener('change', () => {
    consoleCmd({ action: 'param', channel: eqSession.id, path: 'preamp/hpf', value: Number(cutFreq.value) });
  });
  cutRow.append(cutLabel, cutBox, cutFreq);
  foot.appendChild(cutRow);

  eqFootUpdate();
}

function eqUpdateChip() {
  if (!eqSession) return;
  $$('.eq-band').forEach((button) => {
    const band = eqSession.bands.find((item) => String(item.band) === button.dataset.band);
    if (!band) return;
    button.textContent = `${band.band} · ${Math.round(band.f)} Гц  ${band.g > 0 ? '+' : ''}${band.g.toFixed(1)} дБ`;
    button.classList.toggle('active', band.band === eqSession.active);
  });
}

/* ---------------- полноэкранные гейт и компрессор ---------------- */

let dynSession = null;

function openDynFull(id, kind) {
  const channel = ((consoleState && consoleState.channels) || []).find((item) => item.id === id);
  if (!channel) return;
  const params = channel.params || {};
  const val = (path, fallback) => (params[path] !== undefined ? Number(params[path]) : fallback);
  const isGate = kind === 'gate';
  dynSession = {
    id,
    kind,
    name: channel.name || 'CH ' + id,
    on: Number(val(`${kind}/on`, 0)) > 0,
    thr: val(`${kind}/thr`, isGate ? -50 : -20),
    ratio: val('dyn/ratio', 3),
    range: val('gate/range', 20),
    attack: val(`${kind}/attack`, 20),
    release: val(`${kind}/release`, 200),
    drag: null,
  };
  const title = $('#dynTitle');
  if (title) title.textContent = (isGate ? 'Гейт · ' : 'Компрессор · ') + id + ' ' + dynSession.name;
  const toggle = $('#dynToggle');
  if (toggle) toggle.textContent = dynSession.on ? 'Вкл' : 'Выкл';
  const screen = $('#dynScreen');
  if (!screen) return;
  screen.classList.remove('hidden');
  requestAnimationFrame(() => {
    dynAttach();
    dynLayout();
    dynFoot();
    dynDraw();
  });
}

function closeDynFull() {
  const screen = $('#dynScreen');
  if (screen) screen.classList.add('hidden');
  dynSession = null;
}

function dynGeom() {
  const canvas = $('#dynCanvas');
  if (!canvas) return null;
  const width = canvas.clientWidth || 800;
  const height = canvas.clientHeight || 500;
  const padding = { left: 52, right: 18, top: 18, bottom: 30 };
  return {
    canvas,
    width,
    height,
    padding,
    plotW: Math.max(40, width - padding.left - padding.right),
    plotH: Math.max(40, height - padding.top - padding.bottom),
  };
}

function dynLayout() {
  const geo = dynGeom();
  if (!geo) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  geo.canvas.width = Math.round(geo.width * dpr);
  geo.canvas.height = Math.round(geo.height * dpr);
  const ctx = geo.canvas.getContext && geo.canvas.getContext('2d');
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function dynTransfer(inputDb) {
  if (!dynSession) return 0;
  if (dynSession.kind === 'gate') {
    if (inputDb < dynSession.thr) return Math.max(-60, dynSession.thr - dynSession.range + (inputDb - dynSession.thr) * 0.1);
    return inputDb;
  }
  if (inputDb <= dynSession.thr) return inputDb;
  return dynSession.thr + (inputDb - dynSession.thr) / Math.max(1, dynSession.ratio);
}

function dynDraw() {
  if (!dynSession) return;
  const geo = dynGeom();
  if (!geo) return;
  const ctx = geo.canvas.getContext && geo.canvas.getContext('2d');
  if (!ctx) return;
  const { width, height, padding, plotW, plotH } = geo;
  const maxDb = 0;
  const minDb = -60;
  const xOf = (db) => padding.left + ((db - minDb) / (maxDb - minDb)) * plotW;
  const yOf = (db) => padding.top + plotH - ((db - minDb) / (maxDb - minDb)) * plotH;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#080c12';
  ctx.fillRect(0, 0, width, height);

  ctx.font = '12px -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  for (let db = 0; db >= -60; db -= 10) {
    ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(padding.left, yOf(db));
    ctx.lineTo(padding.left + plotW, yOf(db));
    ctx.moveTo(xOf(db), padding.top);
    ctx.lineTo(xOf(db), padding.top + plotH);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.textAlign = 'right';
    ctx.fillText(db + '', padding.left - 8, yOf(db));
    ctx.textAlign = 'center';
    ctx.fillText(db + '', xOf(db), padding.top + plotH + 14);
  }

  ctx.beginPath();
  for (let px = 0; px <= plotW; px += 1) {
    const inputDb = minDb + (px / plotW) * (maxDb - minDb);
    const x = padding.left + px;
    const y = yOf(Math.max(minDb, Math.min(maxDb, dynTransfer(inputDb))));
    if (px === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = dynSession.on ? '#ffd54a' : 'rgba(255,213,74,0.35)';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  const ty = yOf(dynSession.thr);
  ctx.setLineDash([6, 6]);
  ctx.strokeStyle = 'rgba(255,255,255,0.5)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(padding.left, ty);
  ctx.lineTo(padding.left + plotW, ty);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(xOf(dynSession.thr), ty, 12, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,213,74,0.25)';
  ctx.fill();
  ctx.strokeStyle = '#ffd54a';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.textAlign = 'left';
  ctx.font = '12px -apple-system, sans-serif';
  ctx.fillText('вход, дБ', padding.left, height - 12);
}

function dynAttach() {
  const canvas = $('#dynCanvas');
  if (!canvas || canvas.dataset.bound) return;
  canvas.dataset.bound = '1';
  const move = (event) => {
    if (!dynSession || !dynSession.drag) return;
    const geo = dynGeom();
    if (!geo) return;
    const rect = canvas.getBoundingClientRect();
    const y = event.clientY - rect.top;
    const db = -60 + ((geo.padding.top + geo.plotH - y) / geo.plotH) * 60;
    dynSession.thr = Math.max(-60, Math.min(0, Math.round(db * 2) / 2));
    dynDraw();
  };
  const end = () => {
    if (!dynSession || !dynSession.drag) return;
    dynSession.drag = null;
    consoleCmd({ action: 'param', channel: dynSession.id, path: `${dynSession.kind}/thr`, value: dynSession.thr });
    dynFoot();
  };
  canvas.addEventListener('pointerdown', (event) => {
    if (!dynSession) return;
    dynSession.drag = true;
    try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    move(event);
  });
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}

function dynFoot() {
  if (!dynSession) return;
  const foot = $('#dynFoot');
  if (!foot) return;
  foot.innerHTML = '';
  const rows = [
    ['Порог, дБ', `${dynSession.kind}/thr`, -60, 0, 0.5, dynSession.thr],
    dynSession.kind === 'gate'
      ? ['Диапазон, дБ', 'gate/range', 3, 60, 1, dynSession.range]
      : ['Соотношение', 'dyn/ratio', 1, 20, 0.5, dynSession.ratio],
    ['Атака, мс', `${dynSession.kind}/attack`, 0, 120, 1, dynSession.attack],
    ['Восстановление, мс', `${dynSession.kind}/release`, 5, 1000, 5, dynSession.release],
  ];
  rows.forEach(([label, path, min, max, step, value]) => {
    const row = document.createElement('div');
    row.className = 'eq-foot-row';
    const name = document.createElement('span');
    name.textContent = label;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = String(min);
    slider.max = String(max);
    slider.step = String(step);
    slider.value = String(value);
    const out = document.createElement('span');
    out.className = 'con-ctl-value';
    out.textContent = String(Math.round(Number(value)));
    let timer = 0;
    slider.addEventListener('input', () => {
      out.textContent = String(Math.round(Number(slider.value)));
      if (path.endsWith('thr')) { dynSession.thr = Number(slider.value); dynDraw(); }
      if (path.endsWith('ratio')) dynSession.ratio = Number(slider.value);
      if (path.endsWith('range')) dynSession.range = Number(slider.value);
      if (path.endsWith('attack')) dynSession.attack = Number(slider.value);
      if (path.endsWith('release')) dynSession.release = Number(slider.value);
      clearTimeout(timer);
      timer = setTimeout(() => consoleCmd({ action: 'param', channel: dynSession.id, path, value: Number(slider.value) }), 70);
    });
    row.append(name, slider, out);
    foot.appendChild(row);
  });
}

function openChannelDetail(id) {
  const channel = ((consoleState && consoleState.channels) || []).find((item) => item.id === id);
  if (!channel) return;
  const params = channel.params || {};
  const val = (path, fallback) => (params[path] !== undefined ? Number(params[path]) : fallback);
  const body = $('#conSheetBody');
  if (!body) return;
  $('#conSheetTitle').textContent = id + ' · ' + (channel.name || 'CH ' + id);
  body.innerHTML = '';

  conSheetSection(body, 'Преамп', (box) => {
    conSheetControl(box, 'Гейн', id, 'preamp/gain', -12, 48, 0.5, val('preamp/gain', 0), ' дБ');
    conSheetToggle(box, 'Low cut', id, 'preamp/hpon', val('preamp/hpon', 0));
    conSheetControl(box, 'Low cut, Гц', id, 'preamp/hpf', 20, 400, 1, val('preamp/hpf', 80), ' Гц');
    conSheetToggle(box, 'Фантом (+48V)', id, 'preamp/phantom', val('preamp/phantom', 0));
  });

  conSheetSection(body, 'Гейт', (box) => {
    conSheetToggle(box, 'Включён', id, 'gate/on', val('gate/on', 0));
    const gateButton = document.createElement('button');
    gateButton.className = 'ghost wide';
    gateButton.textContent = 'Открыть гейт на весь экран';
    gateButton.addEventListener('click', () => openDynFull(id, 'gate'));
    box.appendChild(gateButton);
    conSheetControl(box, 'Порог', id, 'gate/thr', -80, 0, 0.5, val('gate/thr', -60), ' дБ');
    conSheetControl(box, 'Диапазон', id, 'gate/range', 3, 60, 1, val('gate/range', 20), ' дБ');
  });

  conSheetSection(body, 'Эквалайзер', (box) => {
    conSheetToggle(box, 'Включён', id, 'eq/on', val('eq/on', 0));
    const openButton = document.createElement('button');
    openButton.className = 'ghost wide';
    openButton.textContent = 'Открыть эквалайзер на весь экран';
    openButton.addEventListener('click', () => openEqFull(id));
    box.appendChild(openButton);
    if (false) {
    const editor = buildEqEditor(box, id, params);
    for (let band = 1; band <= 4; band += 1) {
      const row = document.createElement('div');
      row.className = 'con-ctl';
      const label = document.createElement('span');
      label.className = 'con-ctl-label';
      label.textContent = 'Q полосы ' + band;
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0.3';
      slider.max = '10';
      slider.step = '0.1';
      slider.value = String(val(`eq/${band}/q`, 1));
      const out = document.createElement('span');
      out.className = 'con-ctl-value';
      out.textContent = Number(slider.value).toFixed(1);
      let timer = 0;
      slider.addEventListener('input', () => {
        out.textContent = Number(slider.value).toFixed(1);
        editor.bands[band - 1].q = Number(slider.value);
        editor.draw();
        clearTimeout(timer);
        timer = setTimeout(() => consoleCmd({ action: 'param', channel: id, path: `eq/${band}/q`, value: Number(slider.value) }), 70);
      });
      row.append(label, slider, out);
      box.appendChild(row);
    }
    }
  });

  conSheetSection(body, 'Компрессор', (box) => {
    conSheetToggle(box, 'Включён', id, 'dyn/on', val('dyn/on', 0));
    const dynButton = document.createElement('button');
    dynButton.className = 'ghost wide';
    dynButton.textContent = 'Открыть компрессор на весь экран';
    dynButton.addEventListener('click', () => openDynFull(id, 'dyn'));
    box.appendChild(dynButton);
    conSheetControl(box, 'Порог', id, 'dyn/thr', -60, 0, 0.5, val('dyn/thr', -20), ' дБ');
    conSheetControl(box, 'Соотношение', id, 'dyn/ratio', 1, 20, 0.5, val('dyn/ratio', 3), ':1');
    conSheetControl(box, 'Атака', id, 'dyn/attack', 0, 120, 1, val('dyn/attack', 20), ' мс');
    conSheetControl(box, 'Восстановление', id, 'dyn/release', 5, 1000, 5, val('dyn/release', 200), ' мс');
  });

  $('#conSheet').classList.remove('hidden');
}

function consoleLayer() {
  return Array.isArray(settings.consoleLayer) ? settings.consoleLayer.slice() : [];
}

function toggleConsoleLayer(id) {
  const list = consoleLayer();
  const index = list.indexOf(String(id));
  if (index >= 0) list.splice(index, 1);
  else list.push(String(id));
  settings.consoleLayer = list;
  saveSettings();
  renderConsole();
}

function renderMuteGroups(data) {
  const box = $('#conMuteGroups');
  if (!box) return;
  const show = consoleTab === 'channels' || consoleTab === 'layer';
  box.classList.toggle('hidden', !show);
  if (!show) return;
  box.innerHTML = '';
  for (let index = 1; index <= 6; index += 1) {
    const button = document.createElement('button');
    const on = Boolean(data.muteGroups && data.muteGroups[index]);
    button.className = on ? 'on' : '';
    button.textContent = 'M' + index;
    button.addEventListener('click', () => {
      consoleCmd({ action: 'mute_group', index, value: !on });
      button.classList.toggle('on', !on);
    });
    box.appendChild(button);
  }
}

function renderConsoleStrips(list, data) {
  const wrap = document.createElement('div');
  wrap.className = 'con-strips';
  list.forEach((channel) => {
    const strip = document.createElement('div');
    strip.className = 'strip' + (channel.on ? '' : ' off');

    const color = document.createElement('div');
    color.className = 'strip-color';
    const colorIndex = channel.params && channel.params['config/color'];
    color.style.background = colorIndex !== undefined ? X32_COLORS[Number(colorIndex) % X32_COLORS.length] : 'transparent';

    const num = document.createElement('div');
    num.className = 'strip-num';
    num.textContent = channel.id;

    const name = document.createElement('div');
    name.className = 'strip-name';
    name.textContent = channel.name || 'CH ' + channel.id;
    name.addEventListener('click', () => openChannelDetail(channel.id));

    const meter = document.createElement('div');
    meter.className = 'strip-meter';
    const meterFill = document.createElement('i');
    const level = (data.levels && data.levels[channel.id]) || 0;
    meterFill.style.height = Math.round(level * 100) + '%';
    meter.appendChild(meterFill);

    const eqButton = document.createElement('button');
    eqButton.className = 'strip-eq';
    eqButton.textContent = 'EQ';
    eqButton.addEventListener('click', () => openEqFull(channel.id));

    const faderWrap = document.createElement('div');
    faderWrap.className = 'strip-fader-wrap';
    const fader = document.createElement('input');
    fader.type = 'range';
    fader.className = 'strip-fader';
    fader.min = '0'; fader.max = '1'; fader.step = '0.01';
    fader.value = String(channel.fader);
    let timer = 0;
    fader.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => consoleCmd({ action: 'fader', channel: channel.id, value: Number(fader.value) }), 60);
    });
    faderWrap.appendChild(fader);

    const mute = document.createElement('button');
    mute.className = 'strip-mute' + (channel.on ? '' : ' off');
    mute.textContent = channel.on ? 'MUTE' : 'ВКЛ';
    mute.addEventListener('click', () => {
      const value = !channel.on;
      consoleCmd({ action: 'mute', channel: channel.id, value });
      channel.on = value;
      mute.className = 'strip-mute' + (value ? '' : ' off');
      mute.textContent = value ? 'MUTE' : 'ВКЛ';
    });

    strip.append(color, num, name, eqButton, meter, faderWrap, mute);
    wrap.appendChild(strip);
  });
  return wrap;
}

function renderConsole() {
  const list = $('#conList');
  const status = $('#conStatus');
  if (!list) return;
  const data = consoleState;
  if (status) {
    if (!data || !data.host) status.textContent = 'не подключено';
    else if (data.connected) status.textContent = (data.name || 'пульт') + (data.model ? ' · ' + data.model : '') + ' — на связи';
    else status.textContent = 'нет ответа от ' + data.host;
  }
  const bankRow = $('#conBank');
  if (bankRow) bankRow.classList.toggle('hidden', consoleTab !== 'channels');
  if (!data || !Array.isArray(data.channels) || !data.channels.length) {
    list.innerHTML = '<div class="muted-text">Введите IP пульта и нажмите «Подключиться».</div>';
    return;
  }
  if (consoleTab === 'scenes') {
    list.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'con-scenes';
    (data.scenes || []).forEach((scene) => {
      const button = document.createElement('button');
      button.className = 'con-scene';
      button.textContent = scene.index + '. ' + scene.name;
      button.addEventListener('click', () => {
        consoleCmd({ action: 'scene', value: scene.index - 1 });
        toast('Сцена: ' + scene.name);
      });
      let hold = 0;
      button.addEventListener('pointerdown', () => {
        hold = setTimeout(async () => {
          const name = window.prompt('Название сцены ' + scene.index, scene.name);
          if (name === null) return;
          const names = {};
          (data.scenes || []).forEach((item) => { names[item.index] = item.index === scene.index ? name : item.name; });
          try {
            const result = await api('/api/console/scene-names', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ names }),
            });
            if (result && result.console) consoleState = result.console;
          } catch { /* ignore */ }
          renderConsole();
        }, 700);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => button.addEventListener(ev, () => clearTimeout(hold)));
      grid.appendChild(button);
    });
    list.appendChild(grid);
    return;
  }

  if (consoleTab === 'sends') {
    list.innerHTML = '';
    const picker = document.createElement('select');
    picker.className = 'con-host';
    (data.channels || []).slice(0, 32).forEach((channel) => {
      const option = document.createElement('option');
      option.value = channel.id;
      option.textContent = channel.id + ' · ' + (channel.name || 'CH ' + channel.id);
      if (channel.id === consoleSendChannel) option.selected = true;
      picker.appendChild(option);
    });
    picker.addEventListener('change', () => {
      consoleSendChannel = picker.value;
      renderConsole();
    });
    list.appendChild(picker);
    const sends = (data.sends && data.sends[consoleSendChannel]) || {};
    for (let bus = 1; bus <= 16; bus += 1) {
      const id = String(bus).padStart(2, '0');
      const row = document.createElement('div');
      row.className = 'con-row';
      const num = document.createElement('span');
      num.className = 'con-num';
      num.textContent = id;
      const name = document.createElement('span');
      name.className = 'con-name';
      name.textContent = ((data.buses || []).find((item) => item.id === id) || {}).name || 'BUS ' + id;
      const fader = document.createElement('input');
      fader.type = 'range';
      fader.className = 'con-slot';
      fader.min = '0'; fader.max = '1'; fader.step = '0.01';
      fader.value = String((sends[id] && sends[id].level !== undefined) ? sends[id].level : 0.75);
      let timer = 0;
      fader.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => consoleCmd({ action: 'send', channel: consoleSendChannel, bus: id, value: Number(fader.value) }), 60);
      });
      row.append(num, name, fader);
      list.appendChild(row);
    }
    return;
  }

  const source = consoleTab === 'dcas' ? (data.dcas || []) : consoleTab === 'buses' ? (data.buses || []) : data.channels;
  const prefix = consoleTab === 'dcas' ? 'dca_' : consoleTab === 'buses' ? 'bus_' : '';
  renderMuteGroups(data);
  if (consoleTab === 'layer' || (consoleTab === 'channels' && consoleMode === 'strips')) {
    list.innerHTML = '';
    if (consoleMode === 'strips' || consoleTab === 'layer') {
      const layerIds = consoleLayer();
      const chosen = consoleTab === 'layer'
        ? layerIds.map((id) => (data.channels || []).find((channel) => channel.id === String(id))).filter(Boolean)
        : (data.channels || []).filter((channel) => channel.index > consoleBank * 16 && channel.index <= (consoleBank + 1) * 16);
      if (!chosen.length) {
        list.innerHTML = '<div class="muted-text">Слой пуст — отметьте каналы звездой в разделе «Каналы».</div>';
        return;
      }
      list.appendChild(renderConsoleStrips(chosen, data));
      return;
    }
  }

  const visible = consoleTab === 'channels'
    ? source.filter((channel) => channel.index > consoleBank * 16 && channel.index <= (consoleBank + 1) * 16)
    : source.slice(0, consoleTab === 'dcas' ? 8 : 16);
  list.innerHTML = '';
  visible.forEach((channel) => {
    const row = document.createElement('div');
    row.className = 'con-row';
    const colorIndex = channel.params && channel.params['config/color'];
    if (consoleTab === 'channels' && colorIndex !== undefined) {
      row.style.borderLeft = '4px solid ' + X32_COLORS[Number(colorIndex) % X32_COLORS.length];
    }

    const num = document.createElement('span');
    num.className = 'con-num';
    num.textContent = channel.id;

    const name = document.createElement('span');
    name.className = 'con-name';
    name.textContent = channel.name || 'CH ' + channel.id;
    if (consoleTab === 'channels') {
      name.classList.add('con-name-link');
      name.addEventListener('click', () => openChannelDetail(channel.id));
    }

    if (consoleTab === 'channels') {
      const meter = document.createElement('span');
      meter.className = 'con-level';
      const fill = document.createElement('i');
      const level = (data.levels && data.levels[channel.id]) || 0;
      fill.style.width = Math.round(level * 100) + '%';
      meter.appendChild(fill);
      name.appendChild(meter);
    }

    const mute = document.createElement('button');
    mute.className = 'con-mute' + (channel.on ? '' : ' off');
    mute.textContent = 'M';
    mute.title = channel.on ? 'Выключить канал' : 'Включить канал';
    mute.addEventListener('click', () => {
      const value = !channel.on;
      channel.on = value;
      renderConsole();
      consoleCmd({ action: prefix + 'mute', channel: channel.id, value });
    });

    const fader = document.createElement('input');
    fader.type = 'range';
    fader.className = 'con-slot';
    fader.min = '0';
    fader.max = '1';
    fader.step = '0.01';
    fader.value = String(channel.fader);
    let timer = 0;
    fader.addEventListener('input', () => {
      channel.fader = Number(fader.value);
      clearTimeout(timer);
      timer = setTimeout(() => consoleCmd({ action: prefix + 'fader', channel: channel.id, value: Number(fader.value) }), 60);
    });

    if (consoleTab === 'channels') {
      const star = document.createElement('button');
      star.className = 'svc-btn';
      const inLayer = consoleLayer().includes(String(channel.id));
      star.textContent = inLayer ? '★' : '☆';
      star.title = 'В слой';
      star.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleConsoleLayer(channel.id);
      });
      row.append(num, name, star, mute, fader);
    } else {
      row.append(num, name, mute, fader);
    }
    list.appendChild(row);
  });
}

async function connectConsole() {
  const host = ($('#conHost') && $('#conHost').value || '').trim();
  if (!host) { toast('Укажите IP пульта'); return; }
  try {
    const result = await api('/api/console/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host }),
    });
    if (result && result.console) consoleState = result.console;
    renderConsole();
    toast('Подключаюсь к ' + host);
  } catch {
    toast('Не удалось подключиться');
  }
}

/* ------------------------------------------------------------------ meters */

async function pollMeters() {
  if (!state.connected || currentView !== 'pads') return;
  try {
    const response = await fetch(apiBase() + '/api/meters', { cache: 'no-store' });
    if (!response.ok) return;
    meters = await response.json();
  } catch {
    return;
  }
  for (const [id, pair] of Object.entries(meters)) {
    const el = meterEls.get(id);
    if (!el) continue;
    const level = Math.max(pair[0] || 0, pair[1] || 0);
    el.style.height = Math.min(100, level * 100) + '%';
  }
}

function updateClipsTab() {
  const clipButton = $$('.seg-row .seg').find((button) => button.dataset.goto === 'clips');
  if (clipButton) clipButton.classList.toggle('hidden', !state.connected);
  if (!state.connected && currentView === 'clips') setView('songs');
}

/* --- режим служения: через 6 секунд без нажатий прячем шапку и вкладки --- */
let svcModeTimer = 0;

function exitServiceMode() {
  document.body.classList.remove('svc-mode');
}

function idleDelay() {
  const value = Number(settings.svcIdle);
  if (Number.isFinite(value) && value > 0) return value * 1000;
  return 4000;
}

function scheduleServiceMode() {
  clearTimeout(svcModeTimer);
  exitServiceMode();
  if (currentView !== 'lyrics') return;
  if (Number(settings.svcIdle) === 0) return;
  // пока открыта любая панель настроек (в т.ч. «Служение») — не прячем шапку
  if (document.querySelector('.lyr-panel.open')) return;
  svcModeTimer = setTimeout(() => {
    if (currentView === 'lyrics') document.body.classList.add('svc-mode');
  }, idleDelay());
}

/* ------------------------------------------------------------------ views */

function setView(view) {
  currentView = view;
  const tabView = view === 'clips' ? 'songs' : view;
  $$('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.view === tabView));
  $$('.view').forEach((section) => section.classList.toggle('active', section.id === 'view-' + view));
  $$('.seg-row .seg').forEach((btn) => btn.classList.toggle('active', btn.dataset.goto === view));
  if (view === 'pads') pollMeters();
  if (view === 'songs') patchSongs();
  if (view === 'console') renderConsole();
  if (view === 'controller') renderController();
  if (view === 'lyrics') layoutLyrics();
  updateClipsTab();
  scheduleServiceMode();
}

/* ------------------------------------------------------------------ timer */

function formatDuration(total) {
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function updateTimer() {
  const text = $('#timerText');
  if (!text) return;
  const elapsed = timerStart ? Math.floor((Date.now() - timerStart) / 1000) : 0;
  text.textContent = formatDuration(elapsed);
  const chip = $('#timerChip');
  if (chip) chip.classList.toggle('running', Boolean(timerStart));
}

function startTimerIfNeeded() {
  if (timerStart) return;
  timerStart = Date.now();
  settings.timerStart = timerStart;
  saveSettings();
  updateTimer();
}

function resetTimer() {
  timerStart = Date.now();
  settings.timerStart = timerStart;
  saveSettings();
  updateTimer();
}

function stopTimer() {
  timerStart = 0;
  settings.timerStart = 0;
  saveSettings();
  updateTimer();
}

/* ------------------------------------------------------------------ lock */

function applyReadOnly() {
  document.body.classList.toggle('readonly', readOnly);
  $('#readonlyBadge').classList.toggle('hidden', !readOnly);
}

function setLocked(value) {
  locked = value;
  $('#lockOverlay').classList.toggle('hidden', !value);
  $('#btnLock').classList.toggle('active', value);
  const icon = $('#btnLock');
  icon.textContent = value ? '🔒' : '🔓';
  icon.setAttribute('aria-label', value ? 'Разблокировать' : 'Заблокировать');
  if (value) closeSheets();
}

/* ------------------------------------------------------------------ sheets */

function openSheet(id) {
  $$('.sheet').forEach((sheet) => sheet.classList.toggle('hidden', sheet.id !== id));
  $('#sheetBackdrop').classList.remove('hidden');
}

function closeSheets() {
  $$('.sheet').forEach((sheet) => sheet.classList.add('hidden'));
  $('#sheetBackdrop').classList.add('hidden');
}

function renderChannelList() {
  const signature = trackSignature() + '|' + settings.hidden.join(',');
  if (signature === channelSignature) return;
  channelSignature = signature;

  const list = $('#channelList');
  list.innerHTML = '';
  for (const track of state.tracks) {
    if (track.kind === 'master') continue;
    const row = document.createElement('label');
    row.className = 'row';
    row.innerHTML = '<span><span class="swatch"></span><span class="label"></span></span>';
    row.querySelector('.swatch').style.background = track.color;
    row.querySelector('.label').textContent = track.name + (track.kind === 'return' ? ' (return)' : '');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = !settings.hidden.includes(track.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        settings.hidden = settings.hidden.filter((id) => id !== track.id);
      } else if (!settings.hidden.includes(track.id)) {
        settings.hidden.push(track.id);
      }
      saveSettings();
      padsSignature = '';
      renderPads();
    });
    row.appendChild(checkbox);
    list.appendChild(row);
  }
  updateConnInfo();
}

async function renderUrls() {
  const box = $('#urlList');
  if (!box) return;
  try {
    const data = await api('/api/urls');
    box.innerHTML = '';
    for (const item of data.urls || []) {
      const row = document.createElement('div');
      row.className = 'url-row';
      if (item.url === location.origin) row.classList.add('current');
      const label = document.createElement('span');
      label.className = 'url-label';
      label.textContent = item.label;
      const value = document.createElement('span');
      value.className = 'url-value';
      value.textContent = item.url;
      row.append(label, value);
      box.appendChild(row);
    }
    const urls = data.urls || [];
    const lan = urls.find((item) => /en0/.test(item.label)) || urls.find((item) => /Имя в сети/.test(item.label));
    if (lan) {
      const wrap = document.createElement('div');
      wrap.className = 'qr-wrap';
      const image = document.createElement('img');
      image.className = 'qr-code';
      image.alt = 'QR-код ссылки';
      image.src = '/api/qr?text=' + encodeURIComponent(lan.url);
      const caption = document.createElement('div');
      caption.className = 'muted-text';
      caption.textContent = 'Для телефонов: ' + lan.url;
      wrap.append(image, caption);
      box.appendChild(wrap);
    }
  } catch {
    box.textContent = 'Не удалось получить адреса';
  }
}

function updateConnInfo() {
  const info = $('#connInfo');
  if (!info) return;
  info.innerHTML = state.connected
    ? `Сервер: ${apiBase() || location.origin}<br>Live: подключён · каналов: ${state.tracks.length}`
    : `Сервер: ${apiBase() || location.origin}<br>Live: нет связи`;
}

function openSettings() {
  openSheet('sheet');
  pollStemStatus();
  const wakeSupported = 'wakeLock' in navigator;
  $('#optWakeLock').checked = wakeSupported && settings.wakeLock;
  $('#optWakeLock').disabled = !wakeSupported;
  $('#wakeHint').classList.toggle('hidden', wakeSupported);
  $('#optPadSize').value = settings.padSize;
  $('#optApiBase').value = settings.apiBase;
  $('#optReadOnly').checked = readOnly;
  renderUrls();
  $('#optSetlistSource').value = settings.setlistSource || 'auto';
  const idleSelect = $('#optIdle');
  if (idleSelect) idleSelect.value = String(Number(settings.svcIdle) || 4);
  const connBannerBox = $('#optConnBanner');
  if (connBannerBox) connBannerBox.checked = Boolean(settings.connBanner);
  $('#optShowEmpty').checked = Boolean(settings.showEmptyScenes);
  $('#optCueGrouping').value = settings.cueGrouping || 'single';
  updateConnInfo();
}

function openLyrics() {
  const song = songs.find((item) => item.name === selectedSong);
  if (!song) return;
  $('#lyricsTitle').textContent = song.name;
  $('#lyricsKey').textContent = song.key || '';
  $('#lyricsKey').classList.toggle('hidden', !song.key);
  $('#lyricsText').textContent = song.lyrics || 'Текст не добавлен.\n\nОткройте ✎ и впишите текст или аккорды.';
  $('#lyricsOverlay').classList.remove('hidden');
  const body = $('.lyrics-body');
  if (body) body.scrollTop = 0;
}

function closeLyrics() {
  $('#lyricsOverlay').classList.add('hidden');
}

function applyLyricsSize() {
  document.documentElement.style.setProperty('--lyrics-size', settings.lyricsSize + 'px');
}

function changeLyricsSize(delta) {
  settings.lyricsSize = Math.max(16, Math.min(48, (settings.lyricsSize || 26) + delta));
  saveSettings();
  applyLyricsSize();
}

function buildMuteList(song) {
  const container = $('#songMutes');
  container.innerHTML = '';
  $('#songMutesApply').checked = Array.isArray(song.mutes);
  const selected = new Set(Array.isArray(song.mutes) ? song.mutes : []);
  for (const track of state.tracks) {
    if (track.kind === 'master') continue;
    const row = document.createElement('label');
    row.className = 'row';
    row.innerHTML = '<span><span class="swatch"></span><span class="label"></span></span>';
    row.querySelector('.swatch').style.background = track.color;
    row.querySelector('.label').textContent = track.name;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.id = track.id;
    checkbox.checked = selected.has(track.id);
    row.appendChild(checkbox);
    container.appendChild(row);
  }
}

function openSongSheet() {
  const song = songs.find((item) => item.name === selectedSong);
  if (!song) return;
  $('#songNameInput').value = song.name;
  $('#songKeyInput').value = song.key || '';
  $('#songNoteInput').value = song.note || '';
  $('#songLyricsInput').value = song.lyrics || '';
  buildMuteList(song);
  openSheet('songSheet');
}

async function saveSong() {
  const song = songs.find((item) => item.name === selectedSong);
  if (!song) return;
  const key = $('#songKeyInput').value.trim();
  const note = $('#songNoteInput').value.trim();
  const lyrics = $('#songLyricsInput').value;
  const mutes = $('#songMutesApply').checked
    ? Array.from($('#songMutes').querySelectorAll('input[data-id]:checked')).map((input) => input.dataset.id)
    : null;
  const next = {
    ...setlistMeta,
    songs: { ...setlistMeta.songs, [song.name]: { key, note, lyrics, mutes } },
  };
  try {
    const saved = await api('/api/setlist', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    setlistMeta = saved && saved.songs ? saved : next;
    songsSignature = '';
    songs = buildSongs();
    buildSectionsDom();
    patchSongs();
    updateNext();
    closeSheets();
    toast('Сохранено');
  } catch {
    toast('Не удалось сохранить');
  }
}

/* ------------------------------------------------------------------ misc */

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function vibrate(ms) {
  if (navigator.vibrate) {
    try {
      navigator.vibrate(ms);
    } catch {
      /* ignore */
    }
  }
}

let wakeLock = null;
async function requestWakeLock() {
  if (!settings.wakeLock || !('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ lyrics */

const LYRICS_KEY = 'worship.song';
const NOTE_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const NOTE_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_PITCH = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, H: 11 };
let songRawText = '';
let transposeShift = 0;
let lyricsScrolling = false;
let lyricsFrame = 0;
let tapTimes = [];
let metroCtx = null;
let metroOn = true;
let serverOffsetMs = 0;
let metroBeatMs = 500;
let metroPerBar = 4;
let metroCountInBars = 0;
let metroSongStartWall = 0;
let metroNextWall = 0;
let metroNextIndex = 0;
let metroSongStarted = false;
let metroShiftMs = 0;
let metroTimer = null;
let scrollPending = false;
let songLines = [];
let lastHighlightAt = 0;
let lyricBlocks = [];
let totalBars = 0;
let elapsedBars = 0;
let currentSongId = '';
let songLibrary = [];
let chordBars = [];
let audioSync = null;
let audioSyncOn = false;
let elapsedSeconds = 0;
let lyricFont = 17;
let lyricsColumns = 1;
let scrollEnabled = true;

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
}

function beatsPerBar() {
  const value = ($('#timeSig') && $('#timeSig').value) || '4/4';
  const parts = value.split('/').map(Number);
  if (!parts[0] || !parts[1]) return 4;
  return (parts[0] * 4) / parts[1];
}

function hasChordToken(text) {
  return /(^|\s)[A-H][#b]?[a-zA-Z0-9]*(\/[A-H][#b]?)?(\s|$)/.test(String(text || ''));
}

function chordLineHtml(text) {
  const tokenRe = /\S+/g;
  let html = '';
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text))) {
    const token = match[0];
    const start = match.index;
    html += escapeHtml(text.slice(lastIndex, start));
    if (/^[A-H][#b]?[a-zA-Z0-9]*(\/[A-H][#b]?)?$/.test(token)) {
      html += '<span class="chord-tok" data-start="' + start + '" data-end="' + (start + token.length) + '">' + escapeHtml(token) + '</span>';
    } else {
      html += escapeHtml(token);
    }
    lastIndex = start + token.length;
  }
  html += escapeHtml(text.slice(lastIndex));
  return html;
}

function isChordLine(line) {
  if (!line || /[а-яё]/i.test(line)) return false;
  const tokens = line.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const chordLike = tokens.filter((token) => /^[A-H][#b]?[a-zA-Z0-9]*([\/][A-H][#b]?)?$/.test(token));
  return chordLike.length / tokens.length >= 0.6;
}

function transposeNote(note, semitones, useFlats) {
  const pitch = NOTE_PITCH[note];
  if (pitch === undefined) return note;
  const shifted = ((pitch + semitones) % 12 + 12) % 12;
  if (shifted === 11 && sourceUsesH()) return 'H';
  if (shifted === 10 && useFlats && sourceUsesH()) return 'B';
  return useFlats ? NOTE_FLAT[shifted] : NOTE_SHARP[shifted];
}

function transposeChord(token, semitones, useFlats) {
  return token.replace(/[A-H][#b]?/g, (note) => transposeNote(note, semitones, useFlats));
}

const CHORD_TOKEN_RE = /^[A-H][#b]?[a-zA-Z0-9]*(\/[A-H][#b]?)?$/;

function firstChordIn(line) {
  const text = String(line);
  const body = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text;
  const tokens = body.replace(/[()\[\]]/g, ' ').split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (CHORD_TOKEN_RE.test(token)) {
      const match = token.match(/^([A-H][#b]?)/);
      if (match) return match[1];
    }
  }
  return '';
}

function songRoot(text) {
  const lines = String(text).split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const chord = firstChordIn(trimmed);
    if (chord) return chord;
  }
  return '';
}

function useFlats() {
  return /(^|[\s(])[A-H]b/.test(songRawText);
}

function sourceUsesH() {
  return /(^|[\s(\/])H(?:[#b])?(?=[m7sda]|[\s\/),]|$)/.test(songRawText);
}

function isMinorSong() {
  const match = songRawText.match(/(^|[\s(\/:])([A-H][#b]?)(m(?!aj|in))?(?=[\s\/),:;]|$)/);
  if (!match) return false;
  return Boolean(match[3]);
}

const FLAT_MAJOR = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb']);
const FLAT_MINOR = new Set(['D', 'G', 'C', 'F', 'Bb', 'Eb']);

function flatsForTarget() {
  const select = $('#keySelect');
  const target = select && select.value ? String(select.value) : '';
  if (!target) return useFlats();
  const minor = isMinorSong();
  const flats = minor ? FLAT_MINOR.has(target) : FLAT_MAJOR.has(target);
  return flats;
}

function restoreSongKey() {
  const select = $('#keySelect');
  const id = String(currentSongId || '');
  if (!select || !id) return;
  const saved = (settings.songKeys || {})[id];
  if (!saved || select.value === saved) return;
  select.value = saved;
  select.dispatchEvent(new Event('change'));
}

function applyTranspose() {
  // перерисовать текст с текущим сдвигом
  const savedTitle = $('#songTitle').textContent;
  const savedArtist = $('#songArtist').textContent;
  renderSong(songRawText, savedTitle, savedArtist, true);
}

function renderSong(text, title, artist, keepShift) {
  setTimeout(() => { updateLiveScenes(); syncBpmFromLive(); }, 0);
  if (!keepShift) songRawText = String(text);
  if (!keepShift) {
    const root = songRoot(songRawText);
    const select = $('#keySelect');
    if (select) select.value = root ? root.replace('b', 'b') : '';
    transposeShift = 0;
  }
  const box = $('#songText');
  box.innerHTML = '';
  const lines = String(songRawText).split(/\r?\n/);
  const flats = flatsForTarget();
  for (const raw of lines) {
    const line = document.createElement('div');
    line.className = 'lyr-line';
    const trimmed = raw.trim();
    if (!trimmed) {
      line.textContent = ' ';
    } else if (isChordLine(trimmed)) {
      line.classList.add('chord');
      line.innerHTML = chordLineHtml(transposeShift ? transposeChord(raw, transposeShift, flats) : raw);
    } else if (hasChordToken(trimmed.slice(trimmed.indexOf(':') + 1)) && trimmed.includes(':')) {
      line.classList.add('section');
      const cut = raw.indexOf(':') + 1;
      const label = raw.slice(0, cut);
      const restRaw = raw.slice(cut);
      const restText = transposeShift ? transposeChord(restRaw, transposeShift, flats) : restRaw;
      line.innerHTML = '<span class="section-label">' + escapeHtml(label) + '</span>' + chordLineHtml(restText);
    } else if (/:$/.test(trimmed) && trimmed.length < 40) {
      line.classList.add('section');
      line.textContent = trimmed;
    } else {
      line.textContent = raw;
    }
    box.appendChild(line);
  }
  songLines = Array.from(box.children);
  if (!keepShift) {
    const want = songLines.length >= 50 ? 2 : 1;
    if (lyricsColumns !== want) {
      lyricsColumns = want;
      const colSelect = $('#colSelect');
      if (colSelect) colSelect.value = String(want);
    }
  }
  applyColumns();
  restoreSongKey();
  if (title) $('#songTitle').textContent = title;
  $('#songArtist').textContent = artist || '';
  if (!keepShift) {
    $('#lyricsBody').scrollTop = 0;
    setLyricsScrolling(false);
  }
}

function lyricLineHeight() {
  const line = $('#songText .lyr-line');
  return line ? line.getBoundingClientRect().height : 32;
}

function buildLyricBlocks() {
  const height = lyricLineHeight();
  const n = songLines.length;
  lyricBlocks = [];
  let cumulative = 0;
  let topLine = 0;
  let i = 0;
  while (i < n) {
    const el = songLines[i];
    if (el.classList.contains('chord')) {
      const tokens = el.querySelectorAll('.chord-tok');
      const bars = Math.max(1, tokens.length);
      let endLine = i + 1;
      if (i + 1 < n) {
        const next = songLines[i + 1];
        const text = next.textContent.trim();
        if (!next.classList.contains('chord') && text && !next.classList.contains('section')) {
          endLine = i + 2;
        }
      }
      lyricBlocks.push({
        startBar: cumulative,
        endBar: cumulative + bars,
        startPixel: topLine * height,
        endPixel: endLine * height,
        chordLine: el,
      });
      cumulative += bars;
      topLine = endLine;
      i = endLine;
      continue;
    }
    const text = el.textContent.trim();
    if (text && !el.classList.contains('section')) {
      lyricBlocks.push({
        startBar: cumulative,
        endBar: cumulative + 1,
        startPixel: topLine * height,
        endPixel: (i + 1) * height,
        chordLine: null,
      });
      cumulative += 1;
      topLine = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  totalBars = cumulative;
  computeChordBars();
}

function computeChordBars() {
  chordBars = [];
  for (const block of lyricBlocks) {
    if (!block.chordLine) continue;
    const count = block.chordLine.querySelectorAll('.chord-tok').length;
    for (let i = 0; i < count; i += 1) chordBars.push(block.startBar + i);
  }
}

function chordPitch(name) {
  const map = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };
  const match = String(name).match(/^([A-H][#b]?)(.*)$/);
  if (!match) return null;
  return { pitch: map[match[1]], suffix: match[2] };
}

function shiftChordName(name, semitones) {
  const parsed = chordPitch(name);
  if (!parsed) return name;
  const index = ((parsed.pitch + semitones) % 12 + 12) % 12;
  return NOTE_SHARP[index] + parsed.suffix;
}

function dtwChords(text, audio) {
  const n = text.length;
  const m = audio.length;
  const INF = 1e9;
  const dp = Array.from({ length: n + 1 }, () => new Float32Array(m + 1).fill(INF));
  dp[0][0] = 0;
  const sameRoot = (a, b) => {
    const ra = String(a).replace(/^(.*?)(\/.*)?$/, '$1').match(/^[A-H][#b]?/);
    const rb = String(b).replace(/^(.*?)(\/.*)?$/, '$1').match(/^[A-H][#b]?/);
    return ra && rb && ra[0] === rb[0];
  };
  for (let i = 0; i <= n; i += 1) {
    for (let k = 0; k <= m; k += 1) {
      const value = dp[i][k];
      if (value >= INF) continue;
      if (i < n && value + 0.55 < dp[i + 1][k]) dp[i + 1][k] = value + 0.55;
      if (k < m && value + 0.35 < dp[i][k + 1]) dp[i][k + 1] = value + 0.35;
      if (i < n && k < m) {
        const cost = text[i] === audio[k] ? 0 : sameRoot(text[i], audio[k]) ? 0.2 : 0.9;
        if (value + cost < dp[i + 1][k + 1]) dp[i + 1][k + 1] = value + cost;
      }
    }
  }
  let i = n;
  let k = m;
  const pairs = [];
  while (i > 0 && k > 0) {
    const cost = text[i - 1] === audio[k - 1] ? 0 : sameRoot(text[i - 1], audio[k - 1]) ? 0.2 : 0.9;
    if (Math.abs(dp[i][k] - (dp[i - 1][k - 1] + cost)) < 1e-4) {
      pairs.push([i - 1, k - 1]);
      i -= 1;
      k -= 1;
    } else if (Math.abs(dp[i][k] - (dp[i][k - 1] + 0.35)) < 1e-4) {
      k -= 1;
    } else {
      i -= 1;
    }
  }
  pairs.reverse();
  return { cost: dp[n][m], pairs };
}

function alignTextToAudio(segments) {
  const textChords = [];
  for (const block of lyricBlocks) {
    if (!block.chordLine) continue;
    block.chordLine.querySelectorAll('.chord-tok').forEach((token) => textChords.push(token.textContent.trim()));
  }
  if (!textChords.length || !segments.length) return null;
  const audioChords = segments.map((segment) => segment.chord);
  let best = null;
  for (let shift = 0; shift < 12; shift += 1) {
    const shifted = textChords.map((chord) => shiftChordName(chord, shift));
    const result = dtwChords(shifted, audioChords);
    if (!best || result.cost < best.cost) best = { shift, ...result };
  }
  const times = new Array(textChords.length).fill(null);
  let matched = 0;
  for (const [i, k] of best.pairs) {
    if (times[i] === null) times[i] = segments[k].time;
    if (shiftChordName(textChords[i], best.shift) === audioChords[k]) matched += 1;
  }
  let last = -1;
  for (let i = 0; i < times.length; i += 1) {
    if (times[i] === null) continue;
    if (last >= 0) {
      for (let k = last + 1; k < i; k += 1) {
        times[k] = times[last] + (times[i] - times[last]) * ((k - last) / (i - last));
      }
    }
    last = i;
  }
  if (last < 0) return null;
  const avg = times.length > 1 ? (times[last] - times[0]) / Math.max(1, last) : 2;
  for (let k = last + 1; k < times.length; k += 1) times[k] = times[last] + (k - last) * avg;
  for (let k = 0; k < last; k += 1) {
    if (times[k] === null) times[k] = Math.max(0, times[last] - (last - k) * avg);
  }
  return { shift: best.shift, times: times.map((value) => Math.round(value * 100) / 100), matched, total: textChords.length };
}

function restoreAudioSync() {
  try {
    const savedSync = JSON.parse(localStorage.getItem('worship.audioSync') || 'null');
    if (savedSync && savedSync.times && String(savedSync.id) === String(currentSongId)) {
      audioSync = savedSync;
      $('#optAudioSync').checked = true;
      audioSyncOn = true;
      return;
    }
  } catch {
    /* ignore */
  }
  audioSync = null;
  audioSyncOn = false;
  const box = $('#optAudioSync');
  if (box) box.checked = false;
}

function barFromAudioTime(seconds) {
  if (!audioSync || !audioSync.times.length) return 0;
  const times = audioSync.times;
  let i = 0;
  while (i + 1 < times.length && times[i + 1] <= seconds) i += 1;
  const b0 = chordBars[i] === undefined ? 0 : chordBars[i];
  const b1 = chordBars[i + 1] === undefined ? totalBars : chordBars[i + 1];
  if (i + 1 >= times.length) return totalBars;
  const span = Math.max(0.01, times[i + 1] - times[i]);
  const frac = Math.max(0, Math.min(1, (seconds - times[i]) / span));
  return b0 + frac * (b1 - b0);
}

function timeFromBar(bar) {
  if (!audioSync || !audioSync.times.length) return 0;
  let i = 0;
  for (let k = 0; k < chordBars.length; k += 1) if (chordBars[k] <= bar) i = k;
  const b0 = chordBars[i] === undefined ? 0 : chordBars[i];
  const b1 = chordBars[i + 1] === undefined ? totalBars : chordBars[i + 1];
  const t0 = audioSync.times[i] === undefined ? 0 : audioSync.times[i];
  const t1 = audioSync.times[i + 1] === undefined ? t0 : audioSync.times[i + 1];
  if (b1 <= b0) return t0;
  return t0 + ((bar - b0) / (b1 - b0)) * (t1 - t0);
}

function blockAtBar(value) {
  for (const block of lyricBlocks) {
    if (value < block.endBar) return block;
  }
  return lyricBlocks[lyricBlocks.length - 1] || null;
}

function barToPixel(value) {
  const block = blockAtBar(value);
  if (!block) return 0;
  const span = Math.max(0.001, block.endBar - block.startBar);
  const frac = Math.max(0, Math.min(1.01, (value - block.startBar) / span));
  return block.startPixel + frac * (block.endPixel - block.startPixel);
}

function barFromPixel(pixel) {
  for (const block of lyricBlocks) {
    if (pixel < block.endPixel) {
      const spanPixels = Math.max(1, block.endPixel - block.startPixel);
      const frac = Math.max(0, (pixel - block.startPixel) / spanPixels);
      return block.startBar + frac * (block.endBar - block.startBar);
    }
  }
  return totalBars;
}

function playheadOffset() {
  const body = $('#lyricsBody');
  return body ? body.clientHeight * 0.3 : 0;
}

function applyLyricFont() {
  const text = $('#songText');
  if (!text) return;
  text.style.fontSize = lyricFont + 'px';
  layoutLyrics();
}

function changeFont(delta) {
  lyricFont = Math.max(9, Math.min(34, lyricFont + delta));
  persistShared('worship.fontsize', String(lyricFont));
  applyLyricFont();
}

function fitLyricWidth() {
  const body = $('#lyricsBody');
  if (!body) return;
  const gap = 26;
  const total = Math.max(120, body.clientWidth - 24);
  const width = lyricsColumns > 1
    ? Math.max(60, (total - gap * (lyricsColumns - 1)) / lyricsColumns)
    : total;
  let maxLen = 20;
  for (const line of songLines) maxLen = Math.max(maxLen, line.textContent.length);
  const size = Math.max(8, Math.min(30, Math.floor(width / (maxLen * 0.62))));
  lyricFont = size;
  persistShared('worship.fontsize', String(size));
  applyLyricFont();
  toast('По ширине: ' + size + ' px');
}

function applyColumns() {
  const text = $('#songText');
  if (!text || !songLines.length) return;
  text.innerHTML = '';
  text.classList.toggle('multicol', lyricsColumns > 1);
  if (lyricsColumns > 1) {
    const columns = [];
    for (let i = 0; i < lyricsColumns; i += 1) {
      const column = document.createElement('div');
      column.className = 'lyr-col';
      columns.push(column);
    }
    const per = Math.ceil(songLines.length / lyricsColumns);
    songLines.forEach((line, index) => {
      columns[Math.min(lyricsColumns - 1, Math.floor(index / per))].appendChild(line);
    });
    columns.forEach((column) => text.appendChild(column));
    if (lyricsScrolling || scrollPending) {
      scrollPending = false;
      setLyricsScrolling(false);
      stopMetronome();
    }
  } else {
    songLines.forEach((line) => text.appendChild(line));
  }
  layoutLyrics();
  updatePlayButton();
}

function textOffset() {
  const body = $('#lyricsBody');
  const text = $('#songText');
  if (!body || !text) return 0;
  const bodyRect = body.getBoundingClientRect();
  const textRect = text.getBoundingClientRect();
  return Math.max(0, textRect.top - bodyRect.top + body.scrollTop);
}

function layoutLyrics() {
  const body = $('#lyricsBody');
  const text = $('#songText');
  if (!body || !text) return;
  text.classList.remove('short');
  text.style.minHeight = '';
  text.style.paddingTop = '0px';
  const padBottom = Math.round(body.clientHeight * 0.7);
  text.style.paddingBottom = padBottom + 'px';
  buildLyricBlocks();
  const contentHeight = text.scrollHeight - padBottom;
  if (lyricsColumns === 1 && contentHeight > 0 && contentHeight < body.clientHeight * 0.85) {
    text.classList.add('short');
    text.style.paddingBottom = '16px';
    text.style.minHeight = Math.max(120, body.clientHeight - 24) + 'px';
  }
}

function clearChordHighlight() {
  $$('#songText .chord-tok.on').forEach((el) => el.classList.remove('on'));
  $$('#songText .lyr-line.now').forEach((el) => el.classList.remove('now'));
}

function updateChordHighlight(stamp) {
  if (!lyricsScrolling) return;
  if (stamp - lastHighlightAt < 60) return;
  lastHighlightAt = stamp;
  if (!songLines.length) return;
  const height = lyricLineHeight();
  if (!height) return;
  const block = blockAtBar(elapsedBars);
  if (!block) return;
  clearChordHighlight();
  const pixel = barToPixel(elapsedBars);
  const index = Math.max(0, Math.min(songLines.length - 1, Math.floor(pixel / height)));
  const line = songLines[index];
  if (line) line.classList.add('now');
  if (block.chordLine) {
    block.chordLine.classList.add('now');
    const tokens = block.chordLine.querySelectorAll('.chord-tok');
    if (tokens.length) {
      const span = Math.max(0.001, block.endBar - block.startBar);
      const frac = (elapsedBars - block.startBar) / span;
      const tokenIndex = Math.min(tokens.length - 1, Math.max(0, Math.floor(frac * tokens.length)));
      tokens[tokenIndex].classList.add('on');
    }
  }
}

function tickLyrics(ts) {
  if (!lyricsScrolling) return;
  const body = $('#lyricsBody');
  const dt = lyricsFrame ? Math.min(0.1, (ts - lyricsFrame) / 1000) : 0;
  lyricsFrame = ts;
  const bpm = Number($('#bpmInput').value) || 80;
  const barSeconds = (60 / bpm) * beatsPerBar();
  if (audioSyncOn && audioSync) {
    elapsedSeconds += dt;
    elapsedBars = barFromAudioTime(elapsedSeconds);
  } else {
    elapsedBars += dt / barSeconds;
  }
  const target = barToPixel(elapsedBars);
  body.scrollTop = Math.max(0, textOffset() + target - playheadOffset());
  updateChordHighlight(ts);
  if (elapsedBars >= totalBars) {
    setLyricsScrolling(false);
    return;
  }
  requestAnimationFrame(tickLyrics);
}

/* ---------- клик и гид из Live ---------- */
function liveSongTitle() {
  return (($('#songTitle') && $('#songTitle').textContent) || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

let liveScenesSig = '';

function updateLiveScenes(force) {
  const select = $('#liveScene');
  if (!select) return;
  const scenes = (state && state.scenes) || [];
  const title = liveSongTitle();
  const signature = scenes.map((scene) => scene.index + ':' + scene.name).join('|') + '#' + title;
  if (!force && signature === liveScenesSig) return;
  liveScenesSig = signature;
  select.innerHTML = '<option value="">— не выбрана —</option>';
  scenes.forEach((scene) => {
    const option = document.createElement('option');
    option.value = String(scene.index);
    option.textContent = scene.index + 1 + '. ' + (scene.name || 'Сцена');
    select.appendChild(option);
  });
  const map = settings.liveScenes || {};
  let pick = map[title];
  if (pick === undefined && title) {
    const found = scenes.find((scene) => {
      const name = (scene.name || '').toLowerCase().replace(/\s+/g, ' ').trim();
      return name && (name === title || name.includes(title) || title.includes(name));
    });
    if (found) pick = found.index;
  }
  select.value = pick === undefined ? '' : String(pick);
}

function normTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\d{2,3}\s*(bpm|бпм|темп)/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sceneForSong(title) {
  const scenes = (state && state.scenes) || [];
  const needle = normTitle(title);
  if (!needle) return null;
  return scenes.find((scene) => {
    const name = normTitle(scene.name);
    if (!name) return false;
    return name === needle || name.includes(needle) || needle.includes(name);
  }) || null;
}

function bpmFromSceneName(name) {
  const match = String(name || '').match(/(\d{2,3})\s*(?:bpm|бпм|темп)/i);
  if (!match) return 0;
  const value = Number(match[1]);
  return value >= 20 && value <= 300 ? value : 0;
}

let bpmTouchedAt = 0;

function songBpmOf(id) {
  const map = settings.songBpm || {};
  const value = Number(map[String(id || '')]);
  return Number.isFinite(value) && value >= 20 && value <= 300 ? value : 0;
}

function saveSongBpm() {
  const id = String(currentSongId || '');
  if (!id) return;
  const input = $('#bpmInput');
  if (!input) return;
  const value = Math.round(Number(input.value));
  if (!Number.isFinite(value) || value < 20 || value > 300) return;
  settings.songBpm = settings.songBpm || {};
  settings.songBpm[id] = value;
  saveSettings();
}

function applySongBpm() {
  const input = $('#bpmInput');
  if (!input) return;
  const saved = songBpmOf(currentSongId);
  if (saved) {
    input.value = String(saved);
    return;
  }
  if (state && state.connected) {
    const tempo = Math.round(Number(state.song && state.song.tempo) || 0);
    if (tempo >= 20 && tempo <= 300) input.value = String(tempo);
  }
}

function syncBpmFromLive() {
  if (!state || !state.connected) return;
  const input = $('#bpmInput');
  if (!input) return;
  if (Date.now() - bpmTouchedAt < 1200) return;
  if (songBpmOf(currentSongId)) return;
  const scene = sceneForSong(liveSongTitle());
  const sceneTempo = scene && Number(scene.tempo) >= 20 ? Math.round(Number(scene.tempo)) : 0;
  const tempo = sceneTempo || Math.round(Number(state.song && state.song.tempo) || 0);
  if (!tempo || tempo < 20 || tempo > 300) return;
  if (input.value === String(tempo)) return;
  input.value = String(tempo);
  persistShared('worship.bpm', String(tempo));
}

function fireGuideClips(start) {
  if (!settings.liveGuideClick) return;
  if (!state || !state.connected) return;
  let sceneIndex = Number($('#liveScene') && $('#liveScene').value);
  if (!Number.isFinite(sceneIndex)) {
    const found = sceneForSong(liveSongTitle());
    if (found) sceneIndex = found.index;
  }
  if (!Number.isFinite(sceneIndex)) return;
  const tracks = ((state.tracks || [])).filter((track) => track.kind === 'track');
  const click = tracks.find((track) => /click|клик/i.test(track.name || ''));
  const guide = tracks.find((track) => /guide|гид|гайд/i.test(track.name || ''));
  const list = [click, guide].filter(Boolean);
  if (!list.length) {
    if (start) toast('В Live нет дорожек «Click» и «Guide»');
    return;
  }
  list.forEach((track) => {
    send({ cmd: start ? 'fire_clip' : 'stop_clip', track: track.index, scene: sceneIndex }).catch(() => {});
  });
  if (start) toast('Клик и гид: ' + (list.map((t) => t.name).join(' + ')));
}

function updatePlayButton() {
  const button = $('#btnScroll');
  if (!button) return;
  const playing = lyricsScrolling || scrollPending || !!metroTimer;
  button.textContent = playing ? '⏸' : '▶';
}

function setLyricsScrolling(on) {
  lyricsScrolling = on;
  updatePlayButton();
  if (on) {
    lyricsFrame = 0;
    const bodyEl = $('#lyricsBody');
    if (bodyEl && lyricBlocks.length) {
      elapsedBars = barFromPixel(bodyEl.scrollTop + playheadOffset() - textOffset());
      elapsedSeconds = audioSyncOn && audioSync ? timeFromBar(elapsedBars) : 0;
    }
    requestAnimationFrame(tickLyrics);
  } else {
    stopMetronome();
    clearChordHighlight();
  }
}

function showCountOverlay(value) {
  const overlay = $('#countOverlay');
  if (!overlay) return;
  overlay.classList.remove('hidden');
  const num = $('#countNum');
  if (num.textContent !== String(value)) {
    num.textContent = String(value);
    num.classList.remove('pulse');
    void num.offsetWidth;
    num.classList.add('pulse');
  }
}

function hideCountOverlay() {
  const overlay = $('#countOverlay');
  if (overlay) overlay.classList.add('hidden');
}

function ensureMetroCtx() {
  if (!metroCtx) metroCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (metroCtx.state === 'suspended') metroCtx.resume();
  return metroCtx;
}

function playClick(time, accent) {
  const ctx = metroCtx;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = accent ? 'triangle' : 'sine';
  osc.frequency.value = accent ? 1560 : 760;
  const peak = accent ? 0.95 : 0.22;
  const length = accent ? 0.1 : 0.045;
  gain.gain.setValueAtTime(0.0001, time);
  gain.gain.exponentialRampToValueAtTime(peak, time + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, time + length);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(time);
  osc.stop(time + length + 0.02);

  if (!accent) return;
  // низкий «корпус» у сильной доли — чтобы она ощущалась низом, а не только писком
  const low = ctx.createOscillator();
  const lowGain = ctx.createGain();
  low.type = 'sine';
  low.frequency.value = 150;
  lowGain.gain.setValueAtTime(0.0001, time);
  lowGain.gain.exponentialRampToValueAtTime(0.35, time + 0.005);
  lowGain.gain.exponentialRampToValueAtTime(0.0001, time + 0.12);
  low.connect(lowGain);
  lowGain.connect(ctx.destination);
  low.start(time);
  low.stop(time + 0.14);
}

function stopMetronome() {
  if (metroTimer) {
    clearInterval(metroTimer);
    metroTimer = null;
  }
  scrollPending = false;
  const badge = $('#countBadge');
  if (badge) badge.classList.add('hidden');
  hideCountOverlay();
}

function wallNow() {
  return performance.timeOrigin + performance.now();
}

function ctxTimeForWall(wall) {
  const ctx = metroCtx;
  const ctxWall = wallNow() - ctx.currentTime * 1000;
  // ручная поправка (мс); автоматическую компенсацию задержки вывода убрали — она давала перекос
  return (wall + metroShiftMs - ctxWall) / 1000;
}

function updateCountBadge() {
  const badge = $('#countBadge');
  if (!badge) return;
  if (!scrollPending || !metroCtx) {
    badge.classList.add('hidden');
    return;
  }
  const beatsLeft = Math.max(0, Math.ceil((metroSongStartWall - wallNow()) / metroBeatMs));
  badge.textContent = 'Вступление: ' + beatsLeft;
  badge.classList.remove('hidden');
}

function metroTick() {
  if (!metroCtx) return;
  const now = wallNow();
  while (metroNextWall < now + 200) {
    const when = Math.max(ctxTimeForWall(metroNextWall), metroCtx.currentTime);
    playClick(when, metroNextIndex % metroPerBar === 0);
    metroNextIndex += 1;
    metroNextWall += metroBeatMs;
  }
  if (scrollPending) {
    const barsLeft = Math.ceil((metroSongStartWall - now) / (metroBeatMs * metroPerBar));
    if (barsLeft > 0) showCountOverlay(barsLeft);
    if (now >= metroSongStartWall - 20) {
      scrollPending = false;
      metroSongStarted = true;
      hideCountOverlay();
      if (scrollEnabled && lyricsColumns === 1) setLyricsScrolling(true);
      else updatePlayButton();
    }
  }
  updateCountBadge();
}

function startSyncedMetro(state) {
  stopMetronome();
  ensureMetroCtx();
  metroBeatMs = 60000 / (Number(state.bpm) || 80);
  metroPerBar = Math.max(1, Math.round(Number(state.beats) || 4));
  metroCountInBars = Math.max(0, Number(state.countIn) || 0);
  const firstClickWall = Number(state.startedAt) - serverOffsetMs;
  metroSongStartWall = firstClickWall + metroCountInBars * metroPerBar * metroBeatMs;
  const now = wallNow();
  const elapsed = now - firstClickWall;
  if (elapsed > 0) {
    const skip = Math.floor(elapsed / metroBeatMs);
    metroNextIndex = skip;
    metroNextWall = firstClickWall + skip * metroBeatMs;
  } else {
    metroNextIndex = 0;
    metroNextWall = firstClickWall;
  }
  metroSongStarted = now >= metroSongStartWall;
  scrollPending = !metroSongStarted;
  metroTimer = setInterval(metroTick, 25);
  if (scrollPending) showCountOverlay(metroCountInBars);
  updateCountBadge();
  updatePlayButton();
}

let lastMetroState = null;

function showAudioPrompt() {
  const prompt = $('#audioPrompt');
  if (prompt) prompt.classList.remove('hidden');
}

function hideAudioPrompt() {
  const prompt = $('#audioPrompt');
  if (prompt) prompt.classList.add('hidden');
}

function clientLog(event, data) {
  try {
    fetch('/api/client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, ...data }),
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}

function primeAudio(ctx) {
  // iOS/Safari: короткий беззвучный звук внутри жеста разблокирует AudioContext
  try {
    const buffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    /* ignore */
  }
}

function unlockAudio() {
  try {
    ensureMetroCtx();
  } catch {
    /* ignore */
  }
  if (!metroCtx) return;
  if (metroCtx.state === 'suspended') {
    try {
      primeAudio(metroCtx);
    } catch {
      /* ignore */
    }
    metroCtx.resume().then(() => {
      clientLog('unlock', { state: metroCtx.state });
      if (metroCtx.state !== 'running') {
        showAudioPrompt();
        return;
      }
      hideAudioPrompt();
      if (lastMetroState && lastMetroState.running) startSyncedMetro(lastMetroState);
    }).catch(() => {});
  } else if (lastMetroState && lastMetroState.running && !metroTimer) {
    hideAudioPrompt();
    startSyncedMetro(lastMetroState);
  }
}

let metroSeq = -1;

function applyMetroSync(state) {
  if (!state) return;
  if (state.seq !== undefined) {
    if (state.seq === metroSeq) return;
    metroSeq = state.seq;
  }
  lastMetroState = state;
  if (!state.running) {
    hideAudioPrompt();
    if (metroTimer) {
      stopMetronome();
      updatePlayButton();
    }
    return;
  }
  ensureMetroCtx();
  clientLog('metro-event', { running: state.running, holder: metroCtx.state, timer: !!metroTimer });
  if (metroCtx.state !== 'running') {
    // браузер не дал включить звук без касания — ждём тап
    showAudioPrompt();
    return;
  }
  hideAudioPrompt();
  startSyncedMetro(state);
}

async function syncClock() {
  let best = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const started = wallNow();
    try {
      const data = await api('/api/time');
      const rtt = wallNow() - started;
      const offset = data.now - (started + rtt / 2);
      if (!best || rtt < best.rtt) best = { rtt, offset };
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (best) serverOffsetMs = best.offset;
}

function audioLatencySec() {
  if (!metroCtx) return 0;
  const out = Number(metroCtx.outputLatency) || 0;
  const base = Number(metroCtx.baseLatency) || 0;
  return Math.max(0, Math.min(0.5, Math.max(out, base)));
}

async function loadSong() {
  const url = $('#songUrl').value.trim();
  if (!url) {
    toast('Вставьте ссылку на holychords.pro');
    return;
  }
  toast('Загружаю…');
  try {
    const data = await api('/api/song', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!data.ok) {
      toast('Не загрузилось: ' + (data.error || ''));
      return;
    }
    renderSong(data.text, data.title, data.artist);
    currentSongId = String(data.id || '');
    restoreAudioSync();
    localStorage.setItem(LYRICS_KEY, JSON.stringify({ text: data.text, title: data.title, artist: data.artist, url, id: currentSongId }));
    const hash = (url.split('#')[1] || '').trim();
    if (hash && NOTE_PITCH[hash] !== undefined) {
      $('#keySelect').value = NOTE_PITCH[hash] === undefined ? '' : hash;
      $('#keySelect').dispatchEvent(new Event('change'));
    }
    toast('Готово: ' + data.title);
  } catch {
    toast('Не загрузилось');
  }
}

async function refreshLibrary() {
  try {
    const data = await api('/api/library');
    songLibrary = data.songs || [];
  } catch {
    songLibrary = [];
  }
  renderLibrary();
  renderService();
  renderSvcAddList();
  updateServicePos();
}

function serviceIndex() {
  const ids = serviceIds();
  return ids.findIndex((id) => String(id) === String(currentSongId));
}

function updateServicePos() {
  const label = $('#svcPos');
  if (!label) return;
  const ids = serviceIds();
  const index = serviceIndex();
  label.textContent = ids.length && index >= 0 ? index + 1 + '/' + ids.length : '';
}

function initLyricsSwipe() {
  const area = $('#lyricsBody');
  if (!area) return;
  let start = null;

  const begin = (x, y) => { start = { x, y, time: Date.now() }; };
  const finish = (x, y, cancelled) => {
    if (!start) return;
    const dx = x - start.x;
    const dy = y - start.y;
    const elapsed = Date.now() - start.time;
    start = null;
    if (cancelled) return;
    if (elapsed > 1200) return;
    if (Math.abs(dx) < 50) return;
    if (Math.abs(dx) < Math.abs(dy) * 1.15) return;
    gotoService(dx < 0 ? 1 : -1);
  };

  // касания (планшет/телефон) — основной путь
  area.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) { start = null; return; }
    begin(event.touches[0].clientX, event.touches[0].clientY);
  }, { passive: true });
  area.addEventListener('touchend', (event) => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (!touch) { start = null; return; }
    finish(touch.clientX, touch.clientY, false);
  }, { passive: true });
  area.addEventListener('touchcancel', () => { start = null; }, { passive: true });

  // мышь и стилус
  area.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch') return;
    begin(event.clientX, event.clientY);
  }, { passive: true });
  area.addEventListener('pointerup', (event) => {
    if (event.pointerType === 'touch') return;
    finish(event.clientX, event.clientY, false);
  }, { passive: true });
  area.addEventListener('pointercancel', () => { start = null; }, { passive: true });
}

function gotoService(delta) {
  const ids = serviceIds();
  if (!ids.length) {
    toast('Список служения пуст');
    return;
  }
  let index = serviceIndex();
  if (index < 0) index = delta > 0 ? -1 : ids.length;
  const next = index + delta;
  if (next < 0) { toast('Это первая песня списка'); return; }
  if (next >= ids.length) { toast('Это последняя песня списка'); return; }
  const song = songLibrary.find((item) => String(item.id) === String(ids[next]));
  if (!song) { toast('Песни нет в библиотеке'); return; }
  openLibrarySong(song);
}

function serviceIds() {
  return Array.isArray(settings.service) ? settings.service.slice() : [];
}

let serviceLocalAt = 0;

function saveService(ids) {
  serviceLocalAt = Date.now();
  settings.service = ids;
  saveSettings();
  renderService();
  renderLibrary();
}

function addToService(id) {
  const ids = serviceIds();
  if (ids.includes(String(id))) return;
  ids.push(String(id));
  saveService(ids);
  toast('Добавлено в служение');
}

function moveService(index, delta) {
  const ids = serviceIds();
  const next = index + delta;
  if (next < 0 || next >= ids.length) return;
  const tmp = ids[index];
  ids[index] = ids[next];
  ids[next] = tmp;
  saveService(ids);
}

function renderSvcAddList() {
  const box = $('#svcAddList');
  if (!box) return;
  const query = (($('#svcSearch') && $('#svcSearch').value) || '').toLowerCase().trim();
  box.innerHTML = '';
  if (!query) {
    box.innerHTML = '<div class="muted-text">Начните вводить название — и нажмите «＋».</div>';
    return;
  }
  const found = songLibrary
    .filter((song) => (String(song.title || '') + ' ' + String(song.artist || '')).toLowerCase().includes(query))
    .slice(0, 20);
  if (!found.length) {
    box.innerHTML = '<div class="muted-text">Ничего не найдено</div>';
    return;
  }
  const ids = serviceIds();
  found.forEach((song) => {
    const row = document.createElement('div');
    row.className = 'svc-add-item';
    const name = document.createElement('span');
    name.className = 'svc-add-name';
    name.textContent = song.title || 'Без названия';
    const add = document.createElement('button');
    const already = ids.includes(String(song.id));
    add.className = 'svc-add-btn' + (already ? ' added' : '');
    add.textContent = already ? '✓' : '＋';
    add.addEventListener('click', () => {
      if (already) { toast('Уже в списке'); return; }
      addToService(song.id);
      renderSvcAddList();
    });
    row.append(name, add);
    box.appendChild(row);
  });
}

let serviceDragMoved = false;

function attachServiceDrag(row) {
  let startY = 0;
  let armed = false;
  let moved = false;
  let pressTimer = 0;

  const onMove = (event) => {
    if (!armed) return;
    const dy = event.clientY - startY;
    if (!moved && Math.abs(dy) < 6) return;
    moved = true;
    const list = $('#serviceList');
    if (!list) return;
    const items = [...list.querySelectorAll('.svc-item')];
    const index = items.indexOf(row);
    const height = row.offsetHeight || 48;
    const rect = row.getBoundingClientRect();
    const next = items[index + 1];
    const prev = items[index - 1];
    if (next && rect.bottom > next.getBoundingClientRect().bottom - height * 0.3) {
      list.insertBefore(next, row);
    } else if (prev && rect.top < prev.getBoundingClientRect().top + height * 0.3) {
      list.insertBefore(row, prev);
    }
  };

  const finish = () => {
    clearTimeout(pressTimer);
    row.classList.remove('dragging');
    row.classList.remove('drag-armed');
    if (moved) {
      serviceDragMoved = true;
      const order = [...$('#serviceList').querySelectorAll('.svc-item')].map((el) => el.dataset.id);
      saveService(order);
    }
    armed = false;
    moved = false;
    row.removeEventListener('pointermove', onMove);
    row.removeEventListener('pointerup', finish);
    row.removeEventListener('pointercancel', finish);
  };

  const arm = () => {
    armed = true;
    moved = false;
    row.classList.add('dragging');
    if (navigator.vibrate) navigator.vibrate(15);
  };

  row.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.svc-btn')) return;
    startY = event.clientY;
    try { row.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    row.classList.add('drag-armed');
    row.addEventListener('pointermove', onMove);
    row.addEventListener('pointerup', finish);
    row.addEventListener('pointercancel', finish);
    if (event.target.closest('.svc-grip')) {
      arm();
    } else {
      clearTimeout(pressTimer);
      pressTimer = setTimeout(arm, 350);
    }
  });
}

function renderService() {
  const box = $('#serviceList');
  if (!box) return;
  box.innerHTML = '';
  const ids = serviceIds();
  if (!ids.length) {
    box.innerHTML = '<div class="muted-text">Пока пусто — добавьте песни кнопкой «＋» в списке «Песня».</div>';
    return;
  }
  ids.forEach((id, index) => {
    const song = songLibrary.find((item) => String(item.id) === String(id));
    const row = document.createElement('div');
    row.className = 'svc-item';
    row.dataset.id = String(id);

    const grip = document.createElement('span');
    grip.className = 'svc-grip';
    grip.textContent = '⋮⋮';
    grip.title = 'Тянуть, чтобы переместить';

    const num = document.createElement('span');
    num.className = 'svc-num';
    num.textContent = String(index + 1);

    const name = document.createElement('button');
    name.className = 'svc-name';
    name.textContent = song ? (song.title || 'Без названия') : '(песни нет в библиотеке)';
    name.addEventListener('click', () => {
      if (serviceDragMoved) { serviceDragMoved = false; return; }
      if (!song) { toast('Песни нет в библиотеке'); return; }
      openLibrarySong(song);
      $$('.lyr-panel').forEach((item) => item.classList.remove('open'));
      $$('.lyr-tab').forEach((item) => item.classList.remove('active'));
    });

    const up = document.createElement('button');
    up.className = 'svc-btn';
    up.dataset.action = 'up';
    up.textContent = '↑';
    up.title = 'Выше';

    const down = document.createElement('button');
    down.className = 'svc-btn';
    down.dataset.action = 'down';
    down.textContent = '↓';
    down.title = 'Ниже';

    const del = document.createElement('button');
    del.className = 'svc-btn';
    del.dataset.action = 'del';
    del.textContent = '✕';
    del.title = 'Убрать из списка';

    row.append(grip, num, name, up, down, del);
    attachServiceDrag(row);
    box.appendChild(row);
  });
}

function renderLibrary() {
  const box = $('#songLibrary');
  if (!box) return;
  box.innerHTML = '';
  if (!songLibrary.length) {
    box.innerHTML = '<span class="muted-text">Пока пусто — загрузите песню и нажмите «Сохранить».</span>';
    return;
  }
  const query = ($('#librarySearch') && $('#librarySearch').value || '').toLowerCase().trim();
  const items = songLibrary
    .slice()
    .sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'ru'))
    .filter((song) => !query || (String(song.title || '') + ' ' + String(song.artist || '')).toLowerCase().includes(query));
  if (!items.length) {
    box.innerHTML = '<span class="muted-text">Ничего не найдено</span>';
    return;
  }
  for (const song of items) {
    const chip = document.createElement('span');
    chip.className = 'lib-chip';
    chip.dataset.id = song.id;
    const title = document.createElement('span');
    title.textContent = song.title + (song.artist ? ' — ' + song.artist : '');
    let pressTimer = 0;
    let longPressed = false;
    const startPress = () => {
      longPressed = false;
      pressTimer = setTimeout(async () => {
        longPressed = true;
        vibrate(40);
        const ok = window.confirm('Удалить песню «' + (song.title || 'Без названия') + '»?');
        if (!ok) return;
        await api('/api/library?id=' + encodeURIComponent(song.id), { method: 'DELETE' }).catch(() => {});
        refreshLibrary();
        toast('Удалено: ' + song.title);
      }, 700);
    };
    const stopPress = () => clearTimeout(pressTimer);
    chip.addEventListener('pointerdown', startPress);
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((name) => chip.addEventListener(name, stopPress));
    title.addEventListener('click', (event) => {
      if (longPressed) {
        longPressed = false;
        event.preventDefault();
        return;
      }
      openLibrarySong(song);
    });

    const addToList = document.createElement('button');
    addToList.className = 'lib-add';
    addToList.textContent = '＋';
    addToList.title = 'В список служения';
    if (serviceIds().includes(String(song.id))) chip.classList.add('added');
    addToList.addEventListener('click', (event) => {
      event.stopPropagation();
      addToService(song.id);
    });
    chip.appendChild(addToList);

    chip.append(title);
    box.appendChild(chip);
  }
}

function openLibrarySong(song) {
  const hint = $('#songKeyHint');
  if (hint) hint.textContent = song.key ? 'оригинал: ' + song.key : '';
  renderSong(song.text, song.title, song.artist);
  currentSongId = String(song.id || '');
  updateServicePos();
  applySongBpm();
  restoreSongKey();
  restoreAudioSync();
  lastUploadName = song.audioFile || lastUploadName;
  if (song.url) $('#songUrl').value = song.url;
  localStorage.setItem(LYRICS_KEY, JSON.stringify({ text: song.text, title: song.title, artist: song.artist, url: song.url || '', id: currentSongId }));
  toast('Загружено: ' + song.title);
}

async function saveCurrentSong() {
  if (!songRawText) {
    toast('Нет текста для сохранения');
    return;
  }
  const id = currentSongId || ('local-' + Date.now());
  try {
    const result = await api('/api/library', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        title: $('#songTitle').textContent,
        artist: $('#songArtist').textContent,
        text: songRawText,
        url: $('#songUrl').value.trim(),
        audioFile: lastUploadName,
      }),
    });
    if (result.ok) {
      songLibrary = result.songs || [];
      renderLibrary();
      toast('Сохранено в «Мои песни»');
    }
  } catch {
    toast('Не сохранилось');
  }
}

async function downloadSongAudio() {
  if (!currentSongId) {
    toast('Сначала загрузите песню по ссылке holychords');
    return;
  }
  const info = $('#audioChordsInfo');
  info.textContent = 'Скачиваю плюс с holychords…';
  try {
    const result = await api('/api/song/audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: currentSongId }),
    });
    if (!result.ok) {
      info.textContent = result.error || 'Не скачалось';
      return;
    }
    lastUploadName = result.file;
    info.textContent = 'Плюс скачан: ' + result.file + ' — теперь можно «Аккорды из аудио»';
  } catch {
    info.textContent = 'Не скачалось';
  }
}

async function analyzeAudioChords() {
  const info = $('#audioChordsInfo');
  const list = $('#audioChordsList');
  info.textContent = 'Слушаю аудио и ищу аккорды…';
  list.classList.add('hidden');
  try {
    const data = await api('/api/chords', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (!data.ok) {
      info.textContent = data.error || 'Не получилось';
      return;
    }
    const segments = data.segments || [];
    info.textContent = (data.bpm ? 'BPM ≈ ' + data.bpm + ' · ' : '') + segments.length + ' аккордов · ' + Math.round(data.duration || 0) + ' с';
    const sync = alignTextToAudio(segments);
    if (sync) {
      audioSync = sync;
      localStorage.setItem('worship.audioSync', JSON.stringify({ id: currentSongId, ...sync }));
      info.textContent += ' · совпало ' + sync.matched + ' из ' + sync.total;
      $('#optAudioSync').checked = true;
      audioSyncOn = true;
    }
    list.innerHTML = '';
    list.classList.remove('hidden');
    for (const segment of segments) {
      const chip = document.createElement('span');
      chip.className = 'chord-chip';
      chip.innerHTML = '<span class="chord-time">' + formatClock(segment.time) + '</span>' + segment.chord;
      list.appendChild(chip);
    }
  } catch {
    info.textContent = 'Ошибка запроса';
  }
}

function initLyrics() {
  $('#metroShift').addEventListener('input', () => {
    metroShiftMs = Number($('#metroShift').value) || 0;
    localStorage.setItem('worship.metrotiming', String(metroShiftMs));
  });
  const savedShift = Number(localStorage.getItem('worship.metrotiming'));
  if (savedShift) { metroShiftMs = savedShift; $('#metroShift').value = String(savedShift); }
  $('#btnFontMinus').addEventListener('click', () => changeFont(-1));
  $('#btnFontPlus').addEventListener('click', () => changeFont(1));
  $('#btnFit').addEventListener('click', fitLyricWidth);
  $('#colSelect').addEventListener('change', () => {
    lyricsColumns = Math.min(3, Math.max(1, Number($('#colSelect').value) || 1));
    persistShared('worship.cols', String(lyricsColumns));
    applyColumns();
  });
  $('#optScroll').addEventListener('change', () => {
    scrollEnabled = $('#optScroll').checked;
    persistShared('worship.scroll', scrollEnabled ? '1' : '0');
  });

  const savedFont = Number(localStorage.getItem('worship.fontsize'));
  if (savedFont) lyricFont = savedFont;
  const savedCols = Number(localStorage.getItem('worship.cols'));
  if (savedCols) { lyricsColumns = savedCols; $('#colSelect').value = String(savedCols); }
  if (localStorage.getItem('worship.scroll') === '0') { scrollEnabled = false; $('#optScroll').checked = false; }
  applyLyricFont();
  applyColumns();

  const bpmField = $('#bpmInput');
  if (bpmField) {
    bpmField.addEventListener('input', () => { bpmTouchedAt = Date.now(); });
    bpmField.addEventListener('blur', () => { bpmTouchedAt = 0; syncBpmFromLive(); });
  }

  const liveBox = $('#optLiveCG');
  if (liveBox) {
    liveBox.checked = Boolean(settings.liveGuideClick);
    liveBox.addEventListener('change', () => {
      settings.liveGuideClick = liveBox.checked;
      saveSettings();
      updateLiveScenes(true);
    });
  }
  const liveSelect = $('#liveScene');
  if (liveSelect) {
    liveSelect.addEventListener('change', () => {
      const title = liveSongTitle();
      if (!title) return;
      settings.liveScenes = settings.liveScenes || {};
      settings.liveScenes[title] = Number(liveSelect.value);
      saveSettings();
    });
  }

  $('#optAudioSync').addEventListener('change', () => {
    audioSyncOn = $('#optAudioSync').checked;
    if (audioSyncOn && !audioSync) {
      toast('Сначала нажмите «Аккорды из аудио»');
      $('#optAudioSync').checked = false;
      audioSyncOn = false;
    }
  });
  $$('.lyr-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const key = tab.dataset.panel;
      const panel = $('.lyr-panel[data-panel="' + key + '"]');
      const isOpen = panel && panel.classList.contains('open');
      $$('.lyr-panel').forEach((item) => item.classList.remove('open'));
      $$('.lyr-tab').forEach((item) => item.classList.remove('active'));
      if (panel && !isOpen) {
        panel.classList.add('open');
        tab.classList.add('active');
      }
    });
  });

  const connBannerBox = $('#optConnBanner');
  if (connBannerBox) {
    connBannerBox.addEventListener('change', () => {
      settings.connBanner = connBannerBox.checked;
      saveSettings();
      updateStatus();
    });
  }

  document.addEventListener('pointerdown', (event) => {
    // касание в списке служения не должно менять режим (иначе список «прыгает»)
    if (event.target && event.target.closest && event.target.closest('#serviceList')) return;
    scheduleServiceMode();
  }, { passive: true });
  document.addEventListener('keydown', scheduleServiceMode);
  scheduleServiceMode();

  initLyricsSwipe();
  const svcPrev = $('#btnSvcPrev');
  if (svcPrev) svcPrev.addEventListener('click', () => gotoService(-1));
  const svcNext = $('#btnSvcNext');
  if (svcNext) svcNext.addEventListener('click', () => gotoService(1));

  const mixerToggle = $('#btnToggleMixer');
  if (mixerToggle) {
    mixerToggle.addEventListener('click', () => {
      const dock = $('#mixDock');
      if (!dock) return;
      const collapsed = dock.classList.toggle('collapsed');
      mixerToggle.textContent = collapsed ? 'Микшер ▸' : 'Микшер ▾';
    });
  }

  const idleSelect = $('#optIdle');
  if (idleSelect) {
    idleSelect.addEventListener('change', () => {
      settings.svcIdle = Number(idleSelect.value);
      saveSettings();
      scheduleServiceMode();
    });
  }

  const svcSearch = $('#svcSearch');
  if (svcSearch) {
    let svcTimer = 0;
    svcSearch.addEventListener('input', () => {
      clearTimeout(svcTimer);
      svcTimer = setTimeout(renderSvcAddList, 120);
    });
    renderSvcAddList();
  }

  const serviceBox = $('#serviceList');
  if (serviceBox && !serviceBox.dataset.bound) {
    serviceBox.dataset.bound = '1';
    serviceBox.addEventListener('click', (event) => {
      const button = event.target.closest('.svc-btn');
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      const row = button.closest('.svc-item');
      const ids = serviceIds();
      const index = ids.findIndex((id) => String(id) === String(row && row.dataset.id));
      if (index < 0) return;
      const action = button.dataset.action;
      if (action === 'up') moveService(index, -1);
      else if (action === 'down') moveService(index, 1);
      else if (action === 'del') {
        ids.splice(index, 1);
        saveService(ids);
      }
    });
  }

  const reorderButton = $('#btnReorderService');
  if (reorderButton) {
    reorderButton.addEventListener('click', () => {
      const box = $('#serviceList');
      if (!box) return;
      const active = box.classList.toggle('reorder');
      reorderButton.classList.toggle('on', active);
      reorderButton.textContent = active ? 'Готово' : 'Переставить';
      toast(active ? 'Тяните строки, чтобы поменять порядок' : 'Порядок сохранён');
    });
  }

  const clearService = $('#btnClearService');
  if (clearService) {
    clearService.addEventListener('click', () => {
      if (!serviceIds().length) return;
      saveService([]);
      toast('Список служения очищен');
    });
  }

  const searchField = $('#librarySearch');
  if (searchField) {
    let searchTimer = 0;
    searchField.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderLibrary, 120);
    });
  }

  const docBtn = $('#btnDocImport');
  if (docBtn) {
    docBtn.addEventListener('click', async () => {
      const label = docBtn.textContent;
      docBtn.disabled = true;
      docBtn.textContent = '⏳ Загружаю…';
      try {
        const result = await api('/api/doc/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        toast('Из документа: +' + result.added + ' новых, ' + result.updated + ' обновлено');
        await refreshLibrary();
      } catch (error) {
        toast('Не удалось: ' + (error && error.message ? error.message : 'ошибка'));
      } finally {
        docBtn.disabled = false;
        docBtn.textContent = label;
      }
    });
  }

  $('#btnSaveToLibrary').addEventListener('click', saveCurrentSong);
  refreshLibrary();
  $('#btnSongAudio').addEventListener('click', downloadSongAudio);
  $('#btnAudioChords').addEventListener('click', analyzeAudioChords);
  const keySelect = $('#keySelect');
  NOTE_SHARP.forEach((note) => {
    const option = document.createElement('option');
    option.value = note;
    option.textContent = note;
    keySelect.appendChild(option);
  });
  keySelect.addEventListener('change', () => {
    const root = songRoot(songRawText);
    if (!root) return;
    const from = NOTE_PITCH[root];
    const to = NOTE_PITCH[keySelect.value];
    if (from === undefined || to === undefined) return;
    let shift = (to - from + 12) % 12;
    if (shift > 6) shift -= 12;
    transposeShift = shift;
    persistShared('worship.key', keySelect.value);
    if (currentSongId) {
      settings.songKeys = settings.songKeys || {};
      settings.songKeys[String(currentSongId)] = keySelect.value;
      saveSettings();
    }
    applyTranspose();
    toast('Тональность: ' + keySelect.value + (shift ? ' (' + (shift > 0 ? '+' : '') + shift + ')' : ''));
  });
  $('#btnLoadSong').addEventListener('click', loadSong);
  $('#songUrl').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') loadSong();
  });
  $$('#conBank .seg[data-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      consoleMode = button.dataset.mode || 'list';
      $$('#conBank .seg[data-mode]').forEach((item) => item.classList.toggle('active', item === button));
      renderConsole();
    });
  });

  $$('#conBank .seg[data-bank]').forEach((button) => {
    button.addEventListener('click', () => {
      consoleBank = Number(button.dataset.bank) || 0;
      $$('#conBank .seg').forEach((item) => item.classList.toggle('active', item === button));
      renderConsole();
    });
  });

  $$('.con-tabs .seg').forEach((button) => {
    button.addEventListener('click', () => {
      consoleTab = button.dataset.con || 'channels';
      $$('.con-tabs .seg').forEach((item) => item.classList.toggle('active', item === button));
      renderConsole();
    });
  });

  const dynClose = $('#dynClose');
  if (dynClose) dynClose.addEventListener('click', closeDynFull);
  const dynToggle = $('#dynToggle');
  if (dynToggle) {
    dynToggle.addEventListener('click', () => {
      if (!dynSession) return;
      dynSession.on = !dynSession.on;
      dynToggle.textContent = dynSession.on ? 'Вкл' : 'Выкл';
      dynDraw();
      consoleCmd({ action: 'param', channel: dynSession.id, path: `${dynSession.kind}/on`, value: dynSession.on ? 1 : 0 });
    });
  }
  window.addEventListener('resize', () => {
    if (dynSession) { dynLayout(); dynDraw(); }
  });

  const eqClose = $('#eqClose');
  if (eqClose) eqClose.addEventListener('click', closeEqFull);
  const eqRta = $('#eqRta');
  if (eqRta) {
    eqRta.addEventListener('click', () => {
      toggleRta();
      eqRta.classList.toggle('on', rtaState.enabled);
      setTimeout(() => eqRta.classList.toggle('on', rtaState.enabled), 600);
    });
  }

  const eqFlat = $('#eqFlat');
  if (eqFlat) {
    eqFlat.addEventListener('click', () => {
      if (!eqSession) return;
      eqSession.bands.forEach((band) => { band.g = 0; });
      eqSession.bands.forEach((band) => {
        consoleCmd({ action: 'param', channel: eqSession.id, path: `eq/${band.band}/g`, value: 0 });
      });
      eqDraw();
      eqUpdateChip();
    });
  }
  window.addEventListener('resize', () => {
    if (eqSession) { eqLayout(); eqDraw(); }
  });

  const closeConSheet = $('#btnCloseConSheet');
  if (closeConSheet) closeConSheet.addEventListener('click', () => $('#conSheet').classList.add('hidden'));

  const connectButton = $('#btnConConnect');
  if (connectButton) connectButton.addEventListener('click', connectConsole);
  const hostInput = $('#conHost');
  if (hostInput) {
    hostInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') connectConsole();
    });
  }
  api('/api/console').then((result) => {
    if (result && result.console) {
      consoleState = result.console;
      if (consoleState.host && hostInput) hostInput.value = consoleState.host;
      renderConsole();
    }
  }).catch(() => {});

  $('#btnScroll').addEventListener('click', async () => {
    if (metroOn) { ensureMetroCtx(); primeAudio(metroCtx); }
    if (lyricsScrolling || scrollPending || metroTimer) {
      scrollPending = false;
      setLyricsScrolling(false);
      stopMetronome();
      fireGuideClips(false);
      updatePlayButton();
      api('/api/metro', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' }),
      }).catch(() => {});
      return;
    }
    if (lyricsColumns > 1) {
      lyricsColumns = 1;
      const colSelect = $('#colSelect');
      if (colSelect) colSelect.value = '1';
      applyColumns();
      toast('Листание — в одну колонку');
    }
    syncBpmFromLive();
    fireGuideClips(true);
    if (metroOn) {
      const bars = Number($('#countInSelect').value) || 0;
      const payload = {
        action: 'start',
        bpm: Number($('#bpmInput').value) || 80,
        beats: beatsPerBar(),
        countIn: bars,
      };
      await syncClock();
      clientLog('start-click', { offset: serverOffsetMs, latency: audioLatencySec(), shift: metroShiftMs });
      api('/api/metro', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(() => {
        setTimeout(() => {
          if (!metroTimer) startSyncedMetro({ running: true, startedAt: Date.now() + 700, ...payload, countIn: bars });
        }, 1200);
      }).catch(() => {
        startSyncedMetro({ running: true, startedAt: Date.now() + 700, ...payload, countIn: bars });
      });
    } else if (scrollEnabled && lyricsColumns === 1) {
      setLyricsScrolling(true);
    } else {
      toast(lyricsColumns > 1 ? 'Листание доступно в одну колонку' : 'Листание выключено');
    }
  });

  $('#btnMetro').addEventListener('click', () => {
    metroOn = !metroOn;
    $('#btnMetro').classList.toggle('on', metroOn);
    persistShared('worship.metro', metroOn ? '1' : '0');
    if (!metroOn) stopMetronome();
    toast(metroOn ? 'Метроном включён' : 'Метроном выключен');
  });

  if (localStorage.getItem('worship.metro') === '0') {
    metroOn = false;
    $('#btnMetro').classList.remove('on');
  }
  $('#btnTap').addEventListener('click', () => {
    const now = performance.now();
    tapTimes = tapTimes.filter((t) => now - t < 3000);
    tapTimes.push(now);
    if (tapTimes.length >= 2) {
      const intervals = [];
      for (let i = 1; i < tapTimes.length; i += 1) intervals.push(tapTimes[i] - tapTimes[i - 1]);
      const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      const bpm = Math.round(60000 / avg);
      if (bpm >= 20 && bpm <= 300) {
        $('#bpmInput').value = String(bpm);
        persistShared('worship.bpm', String(bpm));
        saveSongBpm();
      }
    }
    vibrate(8);
  });
  $('#btnSlower').addEventListener('click', () => {
    const input = $('#bpmInput');
    input.value = String(Math.max(20, (Number(input.value) || 80) - 2));
    persistShared('worship.bpm', input.value);
    saveSongBpm();
  });
  $('#btnFaster').addEventListener('click', () => {
    const input = $('#bpmInput');
    input.value = String(Math.min(300, (Number(input.value) || 80) + 2));
    persistShared('worship.bpm', input.value);
    saveSongBpm();
  });
  $('#btnTop').addEventListener('click', () => {
    $('#lyricsBody').scrollTop = 0;
    lyricsFrame = 0;
  });
  $('#bpmInput').addEventListener('change', () => {
    persistShared('worship.bpm', $('#bpmInput').value);
    saveSongBpm();
  });
  $('#timeSig').addEventListener('change', () => {
    persistShared('worship.timesig', $('#timeSig').value);
  });
  const savedSig = localStorage.getItem('worship.timesig');
  if (savedSig) $('#timeSig').value = savedSig;

  const savedBpm = localStorage.getItem('worship.bpm');
  if (savedBpm) $('#bpmInput').value = savedBpm;
  window.addEventListener('resize', () => { if (currentView === 'lyrics') layoutLyrics(); });

  try {
    const saved = JSON.parse(localStorage.getItem(LYRICS_KEY) || 'null');
    if (saved && saved.text) {
      renderSong(saved.text, saved.title, saved.artist);
      if (saved.url) $('#songUrl').value = saved.url;
      currentSongId = String(saved.id || (saved.url || '').match(/(\d+)/)?.[1] || '');
      const savedKey = localStorage.getItem('worship.key');
      if (savedKey && $('#keySelect').value !== savedKey) {
        $('#keySelect').value = savedKey;
        $('#keySelect').dispatchEvent(new Event('change'));
      }
    } else {
      api('/api/song').then((data) => {
        if (data && data.ok && data.text) {
          renderSong(data.text, data.title, data.artist);
          if (data.url) $('#songUrl').value = data.url;
          currentSongId = String(data.id || '');
        }
      }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ stems */

let stemActive = false;
let lastUploadName = '';
let guideSections = [];

function setStemPanel(text, percent, done) {
  $('#stemPanel').classList.remove('hidden');
  $('#stemBar').style.width = Math.max(0, Math.min(100, percent)) + '%';
  $('#stemText').textContent = text;
  $('#btnOpenStems').classList.toggle('hidden', !done);
}

function uploadStem(file) {
  lastUploadName = file.name;
  const split = $('#optSplit') ? $('#optSplit').checked : true;
  setStemPanel('Загрузка: ' + file.name + '…', 0, false);
  const request = new XMLHttpRequest();
  request.open('POST', '/api/upload?name=' + encodeURIComponent(file.name) + (split ? '' : '&split=0'));
  request.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    const percent = Math.round((event.loaded / event.total) * 100);
    setStemPanel('Загрузка: ' + file.name + ' — ' + percent + '%', percent, false);
  };
  request.onload = () => {
    if (request.status === 200) {
      if (!split) {
        setStemPanel('Файл «' + file.name + '» загружен. Можно распознавать части.', 100, false);
        return;
      }
      stemActive = true;
      setStemPanel('Файл загружен, начинаю разбор…', 5, false);
      pollStemStatus();
    } else {
      let message = 'ошибка ' + request.status;
      try {
        message = JSON.parse(request.responseText).error || message;
      } catch {
        /* ignore */
      }
      setStemPanel('Не получилось: ' + message, 0, false);
    }
  };
  request.onerror = () => setStemPanel('Не получилось загрузить файл', 0, false);
  request.send(file);
}

async function pollStemStatus() {
  let job;
  try {
    job = await api('/api/stems/status');
  } catch {
    return;
  }
  if (!job || job.status === 'idle') return;
  stemActive = job.status === 'running';
  if (job.status === 'running') {
    setStemPanel('Разбираю «' + job.file + '» — ' + job.percent + '%', job.percent, false);
  } else if (job.status === 'done') {
    setStemPanel('Готово: ' + job.file + '. Дорожки лежат в папке с результатом.', 100, true);
  } else if (job.status === 'error') {
    setStemPanel('Ошибка: ' + job.error, 0, false);
  }
}

function formatClock(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function renderGuideList(sections) {
  guideSections = sections;
  const list = $('#guideList');
  list.innerHTML = '';
  if (!sections.length) {
    list.innerHTML = '<div class="muted-text">Части не найдены. Проверьте, что в гиде их проговаривают.</div>';
    $('#btnCut').classList.add('hidden');
    return;
  }
  sections.forEach((section) => {
    const row = document.createElement('div');
    row.className = 'guide-row';
    const time = document.createElement('span');
    time.className = 'guide-time';
    time.textContent = formatClock(section.time);
    const label = document.createElement('input');
    label.className = 'guide-label';
    label.value = section.label || '';
    label.addEventListener('input', () => { section.label = label.value; });
    row.append(time, label);
    list.appendChild(row);
  });
  $('#btnCut').classList.remove('hidden');
  $('#btnOpenCuts').classList.add('hidden');
}

async function pollGuide() {
  let job;
  try {
    job = await api('/api/guide/status');
  } catch {
    return;
  }
  if (job.status === 'running') {
    $('#guidePanel').classList.remove('hidden');
    $('#guideList').innerHTML = '<div class="muted-text">Слушаю гид и ищу названия частей… Это может занять минуту.</div>';
    setTimeout(pollGuide, 2000);
  } else if (job.status === 'done') {
    renderGuideList(job.sections || []);
  } else if (job.status === 'error') {
    $('#guidePanel').classList.remove('hidden');
    $('#guideList').innerHTML = '<div class="muted-text">Ошибка: ' + job.error + '</div>';
  }
}

async function loadMidi() {
  try {
    const data = await api('/api/midi');
    midiStrips = data.strips || [];
    midiReady = !!data.ready;
    renderMidiConfig();
    if (ctrlSource === 'midi') renderController();
  } catch {
    /* ignore */
  }
}

function renderMidiConfig() {
  const box = $('#midiConfig');
  if (!box) return;
  box.innerHTML = '';
  midiStrips.forEach((strip, index) => {
    const row = document.createElement('div');
    row.className = 'midi-row';
    row.innerHTML = `
      <input class="midi-name" value="${String(strip.name).replace(/"/g, '&quot;')}" maxlength="40">
      <label class="midi-cc">CC <input type="number" min="0" max="127" value="${strip.cc}"></label>`;
    row.dataset.index = String(index);
    box.appendChild(row);
  });
}

async function saveMidiConfig() {
  const rows = $$('#midiConfig .midi-row');
  const strips = rows.map((row, index) => ({
    name: row.querySelector('.midi-name').value || 'Слой ' + (index + 1),
    cc: Number(row.querySelector('.midi-cc input').value) || 20 + index,
    channel: 1,
  }));
  try {
    const result = await api('/api/midi', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strips }),
    });
    midiStrips = result.strips || strips;
    midiValues = {};
    ctrlSignature = '';
    toast('Сохранено');
    if (ctrlSource === 'midi') renderController();
  } catch {
    toast('Не сохранилось');
  }
}

async function uploadFromUrl() {
  const input = $('#audioUrl');
  const url = input.value.trim();
  if (!url) {
    toast('Вставьте ссылку на mp3 или wav');
    return;
  }
  const split = $('#optSplit') ? $('#optSplit').checked : false;
  setStemPanel('Скачиваю по ссылке…', 0, false);
  try {
    const result = await api('/api/upload-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, split }),
    });
    if (!result.ok) {
      setStemPanel(result.error || 'Не скачалось', 0, false);
      return;
    }
    lastUploadName = result.file;
    if (!split) {
      setStemPanel('Файл «' + result.file + '» загружен по ссылке.', 100, false);
      return;
    }
    stemActive = true;
    setStemPanel('Скачано, начинаю разбор…', 5, false);
    pollStemStatus();
  } catch {
    setStemPanel('Не скачалось', 0, false);
  }
}

function initStemUpload() {
  $('#btnUrlUpload').addEventListener('click', uploadFromUrl);
  $('#audioUrl').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') uploadFromUrl();
  });
  const zone = $('#uploadZone');
  const input = $('#stemFile');
  if (!zone || !input) return;
  $('#btnPickStem').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    if (input.files && input.files[0]) uploadStem(input.files[0]);
    input.value = '';
  });
  ['dragenter', 'dragover'].forEach((name) => {
    zone.addEventListener(name, (event) => {
      event.preventDefault();
      zone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((name) => {
    zone.addEventListener(name, (event) => {
      event.preventDefault();
      zone.classList.remove('dragover');
    });
  });
  zone.addEventListener('drop', (event) => {
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) uploadStem(file);
  });
  setInterval(() => {
    if (!stemActive && $('#sheet').classList.contains('hidden')) return;
    pollStemStatus();
  }, 1500);

  $('#btnGuide').addEventListener('click', async () => {
    if (!lastUploadName) {
      toast('Сначала загрузите гид или минусовку');
      return;
    }
    try {
      await api('/api/guide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: lastUploadName }),
      });
      $('#guidePanel').classList.remove('hidden');
      $('#guideList').innerHTML = '<div class="muted-text">Слушаю гид и ищу названия частей…</div>';
      pollGuide();
    } catch (error) {
      toast('Не получилось запустить распознавание');
    }
  });

  $('#btnCut').addEventListener('click', async () => {
    if (!lastUploadName || !guideSections.length) return;
    try {
      const result = await api('/api/cut', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: lastUploadName, sections: guideSections }),
      });
      if (result.ok) {
        toast('Готово: ' + result.files.length + ' частей');
        $('#btnOpenCuts').classList.remove('hidden');
      } else {
        toast('Ошибка нарезки: ' + (result.error || ''));
      }
    } catch {
      toast('Ошибка нарезки');
    }
  });
}

/* ------------------------------------------------------------------ wiring */

function wire() {
  $('#pads').addEventListener('click', (event) => {
    const pad = event.target.closest('.pad');
    if (!pad) return;
    const action = event.target.closest('[data-act]');
    if (action) {
      event.stopPropagation();
      if (action.dataset.act === 'solo') toggleSolo(pad.dataset.id);
      if (action.dataset.act === 'arm') toggleArm(pad.dataset.id);
      return;
    }
    toggleMute(pad.dataset.id);
  });

  $('#pads').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const pad = event.target.closest('.pad');
    if (!pad) return;
    event.preventDefault();
    toggleMute(pad.dataset.id);
  });

  $('#ctrlStrips').addEventListener('click', (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const strip = event.target.closest('.cstrip');
    if (!strip) return;
    if (button.dataset.act === 'mute') toggleMute(strip.dataset.id);
    if (button.dataset.act === 'solo') toggleSolo(strip.dataset.id);
    if (button.dataset.act === 'arm') toggleArm(strip.dataset.id);
  });

  $('#ctrlPlay').addEventListener('click', () => send({ cmd: 'play' }).catch(() => {}));
  $('#ctrlStop').addEventListener('click', () => send({ cmd: 'stop' }).catch(() => {}));
  $('#ctrlRewind').addEventListener('click', () => send({ cmd: 'jump_to_time', value: 0 }).catch(() => {}));
  $('#ctrlRecord').addEventListener('click', () => send({ cmd: 'record', value: !state.song.record }).catch(() => {}));
  $('#ctrlLoop').addEventListener('click', () => send({ cmd: 'loop', value: !state.song.loop }).catch(() => {}));
  $('#ctrlPrev').addEventListener('click', () => { ctrlPage = Math.max(0, ctrlPage - 1); ctrlSignature = ''; renderController(); });
  $('#ctrlNext').addEventListener('click', () => { ctrlPage += 1; ctrlSignature = ''; renderController(); });

  $('#strips').addEventListener('click', (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const strip = event.target.closest('.strip');
    if (!strip) return;
    if (button.dataset.act === 'mute') toggleMute(strip.dataset.id);
    if (button.dataset.act === 'solo') toggleSolo(strip.dataset.id);
    if (button.dataset.act === 'fade') fadeMaster();
  });

  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', () => setView(tab.dataset.view));
  });

  $('#btnPlay').addEventListener('click', () => send({ cmd: 'play' }).catch(() => {}));
  $('#btnStop').addEventListener('click', () => send({ cmd: 'stop' }).catch(() => {}));
  $('#btnStopAll').addEventListener('click', () => send({ cmd: 'stop_all_clips' }).catch(() => {}));
  $('#btnStopAllSongs').addEventListener('click', () => {
    send({ cmd: 'stop_all_clips' }).catch(() => {});
    pendingScene = -1;
    toast('Всё остановлено');
  });

  $('#btnPrevSong').addEventListener('click', () => stepSong(-1));
  $('#btnNextSong').addEventListener('click', () => stepSong(1));
  $('#btnEditSong').addEventListener('click', openSongSheet);
  $('#btnLyrics').addEventListener('click', openLyrics);
  $('#btnCloseLyrics').addEventListener('click', closeLyrics);
  $('#btnLyricsBigger').addEventListener('click', () => changeLyricsSize(3));
  $('#btnLyricsSmaller').addEventListener('click', () => changeLyricsSize(-3));
  $('#btnOrder').addEventListener('click', () => setOrderMode(!orderMode));
  $('#btnSaveSong').addEventListener('click', saveSong);
  $('#btnCloseSongSheet').addEventListener('click', closeSheets);

  const tempo = $('#tempoInput');
  tempo.addEventListener('change', () => {
    const value = Number(tempo.value);
    if (!Number.isFinite(value) || value < 20 || value > 300) {
      tempo.value = String(Math.round(state.song.tempo || 120));
      return;
    }
    send({ cmd: 'tempo', value }).catch(() => {});
  });

  const masterVol = $('#masterVol');
  let masterTimer = null;
  masterVol.addEventListener('pointerdown', () => { masterDragging = true; });
  window.addEventListener('pointerup', () => { masterDragging = false; });
  window.addEventListener('pointercancel', () => { masterDragging = false; });
  masterVol.addEventListener('input', () => {
    const value = Number(masterVol.value) / 100;
    const label = $('#masterVal');
    if (label) label.textContent = dbLabel(value);
    clearTimeout(masterTimer);
    masterTimer = setTimeout(() => {
      sendQuiet({ cmd: 'volume', track: 'm', value });
    }, 40);
  });

  $$('[data-open-folder]').forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        const result = await api('/api/open-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ which: button.dataset.openFolder }),
        });
        toast('Открываю: ' + result.path);
      } catch {
        toast('Не удалось открыть папку');
      }
    });
  });

  $$('.seg-row').forEach((row) => {
    row.addEventListener('click', (event) => {
      const button = event.target.closest('.seg');
      if (button && button.dataset.goto) setView(button.dataset.goto);
    });
  });
  initStemUpload();
  initLyrics();
  $('#btnSaveMidi').addEventListener('click', saveMidiConfig);
  $('#ctrlSource').addEventListener('click', (event) => {
    const button = event.target.closest('.seg');
    if (!button) return;
    ctrlSource = button.dataset.source === 'midi' ? 'midi' : 'ableton';
    $$('#ctrlSource .seg').forEach((el) => el.classList.toggle('active', el.dataset.source === ctrlSource));
    ctrlPage = 0;
    ctrlSignature = '';
    if (ctrlSource === 'midi') { loadMidi(); }
    renderController();
    if (ctrlSource === 'ableton') $('.ctrl-transport').classList.remove('hidden');
  });
  document.addEventListener('pointerdown', () => {
    if (!metroCtx || metroCtx.state !== 'running') unlockAudio();
  }, { passive: true });
  $('#audioPrompt').addEventListener('click', unlockAudio);
  loadMidi();
  syncClock();
  setInterval(syncClock, 20000);
  setInterval(async () => {
    try {
      const m = await api('/api/metro');
      if (m && m.seq !== metroSeq) applyMetroSync(m);
    } catch {
      /* ignore */
    }
  }, 2000);
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnCloseSettings').addEventListener('click', closeSheets);
  $('#sheetBackdrop').addEventListener('click', closeSheets);

  $('#btnLock').addEventListener('click', () => setLocked(true));

  const unlockBtn = $('#btnUnlock');
  const lockOverlay = $('#lockOverlay');
  let unlockTimer = null;

  const cancelUnlock = () => {
    clearTimeout(unlockTimer);
    unlockTimer = null;
    unlockBtn.classList.remove('holding');
    unlockBtn.style.setProperty('--progress', '0%');
  };

  const startUnlock = (event) => {
    if (!locked) return;
    if (event.cancelable) event.preventDefault();
    unlockBtn.classList.add('holding');
    unlockBtn.style.setProperty('--progress', '100%');
    clearTimeout(unlockTimer);
    unlockTimer = setTimeout(() => {
      unlockTimer = null;
      unlockBtn.classList.remove('holding');
      unlockBtn.style.setProperty('--progress', '0%');
      setLocked(false);
    }, 900);
  };

  lockOverlay.addEventListener('pointerdown', startUnlock);
  window.addEventListener('pointerup', cancelUnlock);
  window.addEventListener('pointercancel', cancelUnlock);

  const timerChip = $('#timerChip');
  if (timerChip) {
  let timerHold = null;
  let timerLong = false;
  timerChip.addEventListener('pointerdown', () => {
    timerLong = false;
    timerHold = setTimeout(() => {
      timerLong = true;
      stopTimer();
      toast('Таймер остановлен');
    }, 800);
  });
  const cancelTimerHold = () => {
    clearTimeout(timerHold);
    timerHold = null;
  };
  timerChip.addEventListener('pointerup', cancelTimerHold);
  timerChip.addEventListener('pointercancel', cancelTimerHold);
  timerChip.addEventListener('pointerleave', cancelTimerHold);
  timerChip.addEventListener('click', () => {
    if (timerLong) {
      timerLong = false;
      return;
    }
    resetTimer();
  });
  }

  $('#optWakeLock').addEventListener('change', (event) => {
    settings.wakeLock = event.target.checked;
    saveSettings();
    if (settings.wakeLock) requestWakeLock();
  });

  $('#optSetlistSource').addEventListener('change', (event) => {
    settings.setlistSource = event.target.value;
    saveSettings();
    songsSignature = '';
    applyState(state);
  });

  $('#optShowEmpty').addEventListener('change', (event) => {
    settings.showEmptyScenes = event.target.checked;
    saveSettings();
    songsSignature = '';
    applyState(state);
  });

  $('#optCueGrouping').addEventListener('change', (event) => {
    settings.cueGrouping = event.target.value;
    saveSettings();
    songsSignature = '';
    applyState(state);
  });

  $('#optReadOnly').addEventListener('change', (event) => {
    settings.readOnly = event.target.checked;
    saveSettings();
    readOnly = urlView || event.target.checked;
    applyReadOnly();
  });

  $('#optPadSize').addEventListener('change', (event) => {
    settings.padSize = event.target.value;
    saveSettings();
    padsSignature = '';
    renderPads();
  });

  $('#optApiBase').addEventListener('change', (event) => {
    settings.apiBase = event.target.value.trim();
    saveSettings();
    connect();
  });

  $('#btnReload').addEventListener('click', () => {
    connect();
    toast('Переподключение…');
  });

  $('#btnFullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      document.documentElement.requestFullscreen().catch(() => toast('Браузер не разрешил fullscreen'));
    }
  });

  window.addEventListener('resize', () => {
    applyTabLabels();
    ctrlSignature = '';
    renderController();
  });
  document.addEventListener('contextmenu', (event) => event.preventDefault());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
      if (eventSource && eventSource.readyState === EventSource.CLOSED) connect();
    }
  });
  document.addEventListener('pointerdown', requestWakeLock, { once: true });

  document.addEventListener('keydown', (event) => {
    if (event.target.matches('input, select, textarea')) return;
    if (event.code === 'Space') {
      event.preventDefault();
      send({ cmd: state.song.playing ? 'stop' : 'play' }).catch(() => {});
    }
  });
}

/* ------------------------------------------------------------------ boot */

(async () => {
  await pullSharedSettings();
  Object.assign(settings, loadSettings());
  if (!urlView) readOnly = Boolean(settings.readOnly);
  wire();
  $('#btnLock').textContent = '🔓';
applyTabLabels();
applyReadOnly();
applyLyricsSize();
setView('pads');
updateTimer();
connect();
setInterval(pollMeters, 70);
setInterval(updateTimer, 1000);
})();











