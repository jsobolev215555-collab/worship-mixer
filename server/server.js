#!/usr/bin/env node
'use strict';

/*
 * WorshipMixer bridge server.
 *
 *   Live (remote script, 127.0.0.1:9001)  <--TCP JSON-->  this server  <--HTTP/SSE-->  tablet
 *
 * No external dependencies: plain node:http, node:net and node:fs.
 */

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { Readable } = require('node:stream');

const PORT = Number(process.env.PORT || process.argv[2] || 8080);
const LIVE_HOST = process.env.LIVE_HOST || '127.0.0.1';
const LIVE_PORT = Number(process.env.LIVE_PORT || 9001);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.WM_DATA_DIR ? path.resolve(process.env.WM_DATA_DIR) : path.join(__dirname, 'data');
const ROOT_DIR = path.join(__dirname, '..');
const VENV_PY = path.join(ROOT_DIR, 'tools', '.venv', 'bin', 'python');
const SPLIT_SCRIPT = path.join(ROOT_DIR, 'tools', 'split_stems.py');
const STEMS_ROOT = path.join(os.homedir(), 'Music', 'WorshipMixer Stems');
const INBOX_DIR = path.join(os.homedir(), 'Music', 'WorshipMixer', 'Минусовки');
const STEM_LOG = path.join(DATA_DIR, 'stems.log');
const GUIDE_SCRIPT = path.join(ROOT_DIR, 'tools', 'guide_sections.py');
const CUT_SCRIPT = path.join(ROOT_DIR, 'tools', 'cut_sections.py');
const CUTS_ROOT = path.join(os.homedir(), 'Music', 'WorshipMixer', 'Нарезка');
const MIDI_BRIDGE = path.join(ROOT_DIR, 'tools', 'midi_bridge.py');
const MIDI_FILE = path.join(DATA_DIR, 'midi.json');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const CONSOLE_FILE = path.join(DATA_DIR, 'console.json');
const { X32Console } = require('./x32');

function loadConsoleConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(CONSOLE_FILE, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

const CONSOLE_NAMES_FILE = path.join(DATA_DIR, 'console-names.json');

function loadConsoleNames() {
  try { return JSON.parse(fs.readFileSync(CONSOLE_NAMES_FILE, 'utf8')); } catch { return null; }
}

let namesSaveTimer = null;
function saveConsoleNames(names) {
  clearTimeout(namesSaveTimer);
  namesSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(CONSOLE_NAMES_FILE, JSON.stringify(names, null, 2)); } catch { /* ignore */ }
  }, 800);
}

const mixConsole = new X32Console({
  onUpdate: (snapshot) => broadcast('console', snapshot),
  onNamesChanged: (names) => saveConsoleNames(names),
});
mixConsole.applyStoredNames(loadConsoleNames());
const DOC_CACHE_FILE = path.join(DATA_DIR, 'doc-cache.txt');
const DOC_EXCLUDED_FILE = path.join(DATA_DIR, 'doc-excluded.json');
const SONG_KEYS_FILE = path.join(DATA_DIR, 'song-keys.json');
const DEFAULT_DOC_URL = 'https://docs.google.com/document/d/1dENl_jcVFeKkv88r1JwgIrVqX1Pz6JZf/export?format=txt';
const MAX_UPLOAD = 400 * 1024 * 1024;
const SETLIST_FILE = path.join(DATA_DIR, 'setlist.json');
const STATE_INTERVAL = 200;
const METER_INTERVAL = 66;

const OFFLINE_STATE = {
  connected: false,
  song: { name: '', tempo: 0, playing: false, signature: '4/4', position: 0 },
  tracks: [],
  scenes: [],
  clips: [],
};

// ---------------------------------------------------------------------------
// TCP link to the Live remote script
// ---------------------------------------------------------------------------

class LiveLink {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.connected = false;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.onStatus = () => {};
    this.retry = 0;
  }

  start() {
    this._connect();
  }

  _connect() {
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    let closed = false;

    socket.on('connect', () => {
      if (closed) return;
      this.connected = true;
      this.retry = 0;
      this.buffer = '';
      this.onStatus(true);
    });

    socket.on('data', (chunk) => {
      this.buffer += chunk;
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        const entry = this.pending.get(message.id);
        if (entry) {
          this.pending.delete(message.id);
          clearTimeout(entry.timer);
          entry.resolve(message);
        }
      }
    });

    const drop = () => {
      if (closed) return;
      closed = true;
      if (this.socket === socket) this.socket = null;
      socket.destroy();
      if (this.connected) {
        this.connected = false;
        this.onStatus(false);
      }
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('live connection lost'));
      }
      this.pending.clear();
      this.retry = Math.min(this.retry + 1, 20);
      setTimeout(() => this._connect(), Math.min(500 * this.retry, 3000));
    };

    socket.on('error', drop);
    socket.on('close', drop);
  }

  request(payload, timeout = 2000) {
    if (!this.connected || !this.socket) {
      return Promise.reject(new Error('live not connected'));
    }
    const id = this.nextId++;
    const message = { ...payload, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.write(JSON.stringify(message) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// shared state
// ---------------------------------------------------------------------------

const link = new LiveLink(LIVE_HOST, LIVE_PORT);
const clients = new Set();
let currentState = OFFLINE_STATE;
let lastStateJson = '';
let meters = {};
let setlist = { songs: {} };
let stemJob = { status: 'idle', percent: 0, file: '', output: '', error: '', started: 0, finished: 0 };
let guideJob = { status: 'idle', file: '', sections: [], error: '', started: 0, finished: 0 };
let midiChild = null;
let midiReady = false;
let lastUploadFile = '';
let library = [];


const DOC_SECTION_RE = /^\s*[\d()\s]*(куплет|припев|пред\s*припев|предприпев|бридж|интро|вступ|аутро|проигрыш|соло|концовка|вставка|инструментал|кода|intro|verse|chorus|pre[- ]?chorus|bridge|outro|interlude|tag|refrain|breakdown|riff|solo)/i;
const DOC_CHORD_RE = /^[A-H][#b]?[a-zA-Z0-9]*(\/[A-H][#b]?)?$/;

function docScriptNorm(line) {
  const map = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х', Y: 'У' };
  return String(line || '').replace(/[A-Za-z]/g, (ch) => map[ch.toUpperCase()] || ch);
}

function docLooksLikeChords(line) {
  const tokens = String(line || '').replace(/[()\[\]]/g, ' ').replace(/[:,]/g, ' ').split(/\s+/).filter(Boolean);
  const hits = tokens.filter((token) => DOC_CHORD_RE.test(token.replace(/[)\]]+$/, '')));
  return hits.length >= 2;
}

function docIsSection(line) {
  const raw = String(line || '');
  if (DOC_SECTION_RE.test(raw)) return true;
  return DOC_SECTION_RE.test(docScriptNorm(raw));
}

function docIsChordLine(line) {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  return tokens.filter((token) => DOC_CHORD_RE.test(token)).length / tokens.length >= 0.7;
}

function parseDocSongs(raw) {
  const lines = raw.replace(/\r/g, '').replace(/^\uFEFF/, '').split('\n');
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.length > 80 || line.includes(':') || docIsSection(line)) continue;
    if (/^capo/i.test(line) || /если тональность/i.test(line)) continue;
    if (docIsChordLine(line)) continue;
    let blanks = 0;
    for (let j = i - 1; j >= 0 && !lines[j].trim(); j -= 1) blanks += 1;
    if (i !== 0 && blanks < 2) continue;
    let next = '';
    for (let k = i + 1; k < Math.min(i + 12, lines.length); k += 1) {
      if (lines[k].trim()) { next = lines[k].trim(); break; }
    }
    if (!docIsSection(next) && !docLooksLikeChords(next) && !/^\s*(capo|тональность|key|темп|tempo)/i.test(next)) continue;
    starts.push(i);
  }
  const songs = [];
  starts.forEach((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    const title = lines[start].trim();
    const text = lines.slice(start + 1, end).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > 40) songs.push({ title, text });
  });
  return songs;
}

function loadSongKeys() {
  try {
    const data = JSON.parse(fs.readFileSync(SONG_KEYS_FILE, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function docSlug(title) {
  const base = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  let hash = 0;
  for (let i = 0; i < title.length; i += 1) hash = (hash * 31 + title.charCodeAt(i)) % 100000;
  return 'doc-' + (base || 'song') + '-' + hash;
}

function loadDocExcluded() {
  try {
    const data = JSON.parse(fs.readFileSync(DOC_EXCLUDED_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveDocExcluded(list) {
  try {
    fs.writeFileSync(DOC_EXCLUDED_FILE, JSON.stringify(list, null, 2));
  } catch { /* ignore */ }
}

function docNorm(title) {
  return String(title || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function loadLibrary() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
    if (Array.isArray(parsed)) library = parsed;
  } catch {
    library = [];
  }
}

function saveLibrary() {
  try {
    fs.writeFileSync(LIBRARY_FILE, JSON.stringify(library, null, 2));
  } catch {
    /* ignore */
  }
}
let midiConfig = { strips: [] };

const DEFAULT_MIDI_STRIPS = Array.from({ length: 8 }, (_, index) => ({
  name: 'Слой ' + (index + 1),
  cc: 20 + index,
  channel: 1,
}));
let polling = false;
let meterPolling = false;
let metroSync = { running: false, startedAt: 0, bpm: 120, beats: 4, countIn: 0, seq: 0 };
const qrCache = new Map();
const SETTINGS_FILE = path.join(DATA_DIR, 'shared-settings.json');
let sharedSettings = {};
function loadSharedSettings() {
  try {
    sharedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {};
  } catch {
    sharedSettings = {};
  }
}
function saveSharedSettings() {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(sharedSettings, null, 2));
  } catch {
    /* ignore */
  }
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

function setState(next) {
  currentState = next;
  broadcast('state', next);
}

async function pollState() {
  if (polling) return;
  polling = true;
  try {
    if (!link.connected) {
      if (lastStateJson !== 'offline') {
        lastStateJson = 'offline';
        setState(OFFLINE_STATE);
      }
      return;
    }
    const response = await link.request({ cmd: 'state' }, 1500);
    if (!response.ok || !response.state) throw new Error(response.error || 'bad state');
    const json = JSON.stringify(response.state);
    if (json !== lastStateJson) {
      lastStateJson = json;
      setState(response.state);
    }
  } catch {
    if (lastStateJson !== 'offline') {
      lastStateJson = 'offline';
      setState(OFFLINE_STATE);
    }
  } finally {
    polling = false;
  }
}

async function pollMeters() {
  if (meterPolling || !link.connected) return;
  meterPolling = true;
  try {
    const response = await link.request({ cmd: 'meters' }, 800);
    if (response.ok && response.meters) meters = response.meters;
  } catch {
    /* ignore */
  } finally {
    meterPolling = false;
  }
}

// ---------------------------------------------------------------------------
// setlist metadata (key / note per song), persisted next to the server
// ---------------------------------------------------------------------------

function loadMidiConfig() {
  midiConfig = { strips: DEFAULT_MIDI_STRIPS.map((strip) => ({ ...strip })) };
  try {
    const parsed = JSON.parse(fs.readFileSync(MIDI_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.strips) && parsed.strips.length) {
      midiConfig = { strips: parsed.strips };
    }
  } catch {
    /* first run */
  }
}

function saveMidiConfig() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MIDI_FILE, JSON.stringify(midiConfig, null, 2));
  } catch {
    /* ignore */
  }
}

function startMidiBridge() {
  if (!fs.existsSync(MIDI_BRIDGE) || !fs.existsSync(VENV_PY)) return;
  midiChild = spawn(VENV_PY, [MIDI_BRIDGE], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  midiChild.stdout.on('data', (chunk) => {
    if (chunk.toString().includes('"ready"')) midiReady = true;
  });
  midiChild.stderr.on('data', () => {});
  midiChild.on('error', () => {
    midiReady = false;
  });
  midiChild.on('exit', () => {
    midiReady = false;
    midiChild = null;
    setTimeout(startMidiBridge, 5000);
  });
}

function sendMidi(message) {
  if (!midiChild || !midiReady) return false;
  try {
    midiChild.stdin.write(JSON.stringify(message) + '\n');
    return true;
  } catch {
    return false;
  }
}

function loadSetlist() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETLIST_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.songs && typeof parsed.songs === 'object') {
      setlist = parsed;
    }
  } catch {
    /* first run */
  }
}

function saveSetlist(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = SETLIST_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, SETLIST_FILE);
}

function sanitizeSetlist(body) {
  const songs = {};
  for (const [name, meta] of Object.entries(body.songs || {})) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const entry = meta && typeof meta === 'object' ? meta : {};
    songs[name.slice(0, 120)] = {
      key: String(entry.key || '').slice(0, 24),
      note: String(entry.note || '').slice(0, 500),
      lyrics: String(entry.lyrics || '').slice(0, 8000),
      mutes: Array.isArray(entry.mutes)
        ? entry.mutes.filter((id) => typeof id === 'string').slice(0, 128)
        : null,
    };
  }
  const order = Array.isArray(body.order)
    ? body.order.filter((name) => typeof name === 'string').slice(0, 300)
    : [];
  return { songs, order };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const target = path.resolve(PUBLIC_DIR, relative);
  if (!target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.readFile(target, (error, data) => {
    if (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ['.html', '.js', '.css', '.webmanifest'].includes(ext)
        ? 'no-cache'
        : 'public, max-age=300',
    });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/api/state') {
    sendJson(res, 200, currentState);
    return;
  }

  if (pathname === '/api/meters') {
    sendJson(res, 200, meters);
    return;
  }

  if (pathname === '/api/setlist') {
    if (req.method === 'GET') {
      sendJson(res, 200, setlist);
      return;
    }
    if (req.method === 'PUT') {
      let body;
      try {
        body = await readBody(req, 1024 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      if (!body || typeof body !== 'object' || typeof body.songs !== 'object') {
        sendJson(res, 400, { ok: false, error: 'bad setlist' });
        return;
      }
      setlist = sanitizeSetlist(body);
      try {
        saveSetlist(setlist);
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error.message || error) });
        return;
      }
      broadcast('setlist', setlist);
      sendJson(res, 200, setlist);
      return;
    }
  }

  if (pathname === '/api/fade' && req.method === 'POST') {
    const master = (currentState.tracks || []).find((track) => track.id === 'm');
    if (!link.connected || !master) {
      sendJson(res, 503, { ok: false, error: 'Live is not connected' });
      return;
    }
    if (fadeRestore === null) {
      fadeRestore = master.volume;
      startFade(0, 2500);
      sendJson(res, 200, { ok: true, fading: true });
    } else {
      const target = fadeRestore;
      fadeRestore = null;
      startFade(target, 1200);
      sendJson(res, 200, { ok: true, fading: false });
    }
    return;
  }

  if (pathname === '/api/open-folder' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false });
      return;
    }
    const folders = {
      pads: path.join(os.homedir(), 'Music', 'Ableton', 'User Library', 'Samples', 'Worship Pads'),
      stems: stemJob.output && stemJob.status === 'done' ? stemJob.output : STEMS_ROOT,
      cuts: CUTS_ROOT,
      tracks: INBOX_DIR,
    };
    const dir = folders[body.which];
    if (!dir) {
      sendJson(res, 400, { ok: false, error: 'unknown folder' });
      return;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ignore */
    }
    execFile('/usr/bin/open', [dir], () => {});
    sendJson(res, 200, { ok: true, path: dir });
    return;
  }

  if (pathname === '/api/guide' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false });
      return;
    }
    if (guideJob.status === 'running') {
      sendJson(res, 409, { ok: false, error: 'Распознавание уже идёт' });
      return;
    }
    const name = sanitizeFileName(body.file || stemJob.file || '');
    const filePath = path.join(INBOX_DIR, name);
    if (!name || !fs.existsSync(filePath)) {
      sendJson(res, 404, { ok: false, error: 'Файл не найден в «Минусовках»' });
      return;
    }
    if (!fs.existsSync(VENV_PY) || !fs.existsSync(GUIDE_SCRIPT)) {
      sendJson(res, 503, { ok: false, error: 'Распознавание не установлено' });
      return;
    }
    guideJob = { status: 'running', file: name, sections: [], error: '', started: Date.now(), finished: 0 };
    execFile(
      VENV_PY,
      [GUIDE_SCRIPT, filePath, '--model', 'base'],
      { timeout: 15 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        guideJob.finished = Date.now();
        if (error) {
          guideJob.status = 'error';
          guideJob.error = 'Не удалось распознать: ' + String(error.message || error);
          return;
        }
        try {
          const lines = String(stdout).trim().split('\n');
          const parsed = JSON.parse(lines[lines.length - 1]);
          if (parsed.error) {
            guideJob.status = 'error';
            guideJob.error = parsed.error;
            return;
          }
          guideJob.sections = parsed.sections || [];
          guideJob.status = 'done';
        } catch (parseError) {
          guideJob.status = 'error';
          guideJob.error = 'Не разобрал ответ распознавания';
        }
      },
    );
    sendJson(res, 200, { ok: true, file: name });
    return;
  }

  if (pathname === '/api/guide/status') {
    sendJson(res, 200, guideJob);
    return;
  }

  if (pathname === '/api/cut' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false });
      return;
    }
    const name = sanitizeFileName(body.file || stemJob.file || '');
    const filePath = path.join(INBOX_DIR, name);
    const sections = Array.isArray(body.sections) ? body.sections : [];
    if (!name || !fs.existsSync(filePath)) {
      sendJson(res, 404, { ok: false, error: 'Файл не найден' });
      return;
    }
    if (!sections.length) {
      sendJson(res, 400, { ok: false, error: 'Нет секций' });
      return;
    }
    const outDir = path.join(CUTS_ROOT, path.basename(name, path.extname(name)));
    execFile(
      VENV_PY,
      [CUT_SCRIPT, filePath, '--sections', JSON.stringify(sections), '--out', outDir],
      { timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        let result = { ok: false, error: String((error && error.message) || 'ошибка нарезки') };
        try {
          result = JSON.parse(String(stdout).trim().split('\n').pop());
        } catch {
          /* keep default */
        }
        sendJson(res, result.ok ? 200 : 500, result);
      },
    );
    return;
  }

  if (pathname === '/api/stems/status') {
    if (stemJob.status === 'running') {
      stemJob.percent = readStemProgress();
    }
    sendJson(res, 200, stemJob);
    return;
  }

  if (pathname === '/api/upload' && req.method === 'POST') {
    if (stemJob.status === 'running') {
      sendJson(res, 409, { ok: false, error: 'Разбор уже идёт, дождитесь окончания' });
      return;
    }
    if (!fs.existsSync(VENV_PY)) {
      sendJson(res, 503, { ok: false, error: 'Разборщик не установлен: запустите install-stems.command' });
      return;
    }
    const rawName = url.searchParams.get('name') || 'track.wav';
    const name = sanitizeFileName(rawName);
    fs.mkdirSync(INBOX_DIR, { recursive: true });
    const dest = path.join(INBOX_DIR, name);
    let size = 0;
    let aborted = false;
    const stream = fs.createWriteStream(dest);
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_UPLOAD && !aborted) {
        aborted = true;
        req.destroy();
        stream.destroy();
        fs.unlink(dest, () => {});
      }
    });
    req.on('aborted', () => {
      stream.destroy();
      fs.unlink(dest, () => {});
    });
    req.pipe(stream);
    stream.on('error', () => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Не удалось сохранить файл' });
    });
    stream.on('finish', () => {
      if (aborted) return;
      const shouldSplit = url.searchParams.get('split') !== '0';
      lastUploadFile = path.basename(dest);
      if (shouldSplit) startStemJob(dest);
      sendJson(res, 200, { ok: true, file: path.basename(dest), split: shouldSplit });
    });
    return;
  }

  if (pathname === '/api/upload-url' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'пустой запрос' });
      return;
    }
    const raw = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(raw)) {
      sendJson(res, 400, { ok: false, error: 'Нужна ссылка http(s):// на аудиофайл' });
      return;
    }
    try {
      const response = await fetch(raw, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' },
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        sendJson(res, 502, { ok: false, error: 'Ссылка ответила ' + response.status });
        return;
      }
      const contentType = response.headers.get('content-type') || '';
      if (/text\/html/i.test(contentType)) {
        sendJson(res, 400, { ok: false, error: 'По ссылке страница, а не аудио. Нужна прямая ссылка на mp3/wav' });
        return;
      }
      let name = '';
      const disposition = response.headers.get('content-disposition') || '';
      const fromHeader = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
      if (fromHeader) {
        try { name = decodeURIComponent(fromHeader[1]); } catch { name = fromHeader[1]; }
      }
      if (!name) {
        try { name = decodeURIComponent(new URL(raw).pathname.split('/').pop() || ''); } catch { /* ignore */ }
      }
      if (!name) {
        name = 'audio-' + Date.now() + (contentType.includes('mpeg') ? '.mp3' : contentType.includes('wav') ? '.wav' : '');
      }
      if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
        name += contentType.includes('mpeg') ? '.mp3' : contentType.includes('wav') ? '.wav' : '.audio';
      }
      name = sanitizeFileName(name);
      fs.mkdirSync(INBOX_DIR, { recursive: true });
      const dest = path.join(INBOX_DIR, name);
      const fileStream = fs.createWriteStream(dest);
      const nodeStream = Readable.fromWeb(response.body);
      let size = 0;
      let tooBig = false;
      nodeStream.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_UPLOAD && !tooBig) {
          tooBig = true;
          nodeStream.destroy();
          fileStream.destroy();
          fs.unlink(dest, () => {});
        }
      });
      nodeStream.pipe(fileStream);
      fileStream.on('error', () => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Не удалось сохранить файл' });
      });
      fileStream.on('finish', () => {
        if (tooBig) return;
        lastUploadFile = name;
        const shouldSplit = body.split !== false && url.searchParams.get('split') !== '0';
        if (shouldSplit) startStemJob(dest);
        sendJson(res, 200, { ok: true, file: name, split: shouldSplit });
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: 'Не скачалось: ' + String(error.message || error) });
    }
    return;
  }

  if (pathname === '/api/doc/import' && req.method === 'POST') {
    let body = {};
    try { body = await readBody(req); } catch { body = {}; }
    const url = String((body && body.url) || '').trim() || DEFAULT_DOC_URL;
    let raw = '';
    try {
      const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      raw = await response.text();
      fs.writeFileSync(DOC_CACHE_FILE, raw);
    } catch (error) {
      try {
        if (!raw) raw = fs.readFileSync(DOC_CACHE_FILE, 'utf8');
      } catch { /* нет кэша */ }
      if (!raw) {
        sendJson(res, 502, { ok: false, error: 'Не удалось скачать документ: ' + error.message });
        return;
      }
    }
    const excluded = new Set(loadDocExcluded());
    const songKeys = loadSongKeys();
    const songs = parseDocSongs(raw).filter((song) => !excluded.has(docNorm(song.title)));
    library = library.filter((item) => item.source !== 'doc');
    let added = 0;
    let updated = 0;
    songs.forEach((song) => {
      const key = docNorm(song.title);
      const existing = library.find((item) => docNorm(item.title) === key);
      const meta = songKeys[docNorm(song.title)] || null;
      const songKey = meta ? String(meta.key || '') : '';
      const songBpm = meta ? Number(meta.bpm) || 0 : 0;
      if (existing) {
        existing.text = song.text;
        existing.savedAt = Date.now();
        existing.source = 'doc';
        if (songKey) existing.key = songKey;
        if (songBpm) existing.bpm = songBpm;
        updated += 1;
      } else {
        library.push({
          id: docSlug(song.title),
          title: song.title,
          artist: '',
          text: song.text,
          url: '',
          audioFile: '',
          key: songKey,
          bpm: songBpm,
          source: 'doc',
          savedAt: Date.now(),
        });
        added += 1;
      }
    });
    saveLibrary();
    sendJson(res, 200, { ok: true, added, updated, total: songs.length, library: library.length });
    return;
  }

  if (pathname === '/api/console' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, console: mixConsole.snapshot() });
    return;
  }

  if (pathname === '/api/console/connect' && req.method === 'POST') {
    let body = {};
    try { body = await readBody(req); } catch { body = {}; }
    const host = String((body && body.host) || '').trim();
    const port = Number(body && body.port) || 10023;
    try { fs.writeFileSync(CONSOLE_FILE, JSON.stringify({ host, port }, null, 2)); } catch { /* ignore */ }
    mixConsole.connect(host, port);
    sendJson(res, 200, { ok: true, console: mixConsole.snapshot() });
    return;
  }

  if (pathname === '/api/console/name' && req.method === 'POST') {
    let body = {};
    try { body = await readBody(req); } catch { body = {}; }
    const kind = String((body && body.kind) || 'channel');
    const value = String((body && body.name) || '').trim();
    if (!value) { sendJson(res, 400, { ok: false, error: 'Нужно имя' }); return; }
    if (kind === 'scene') mixConsole.renameScene(Number(body.index), value);
    else mixConsole.renameChannel(String(body.index || '01'), value);
    sendJson(res, 200, { ok: true, console: mixConsole.snapshot() });
    return;
  }

  if (pathname === '/api/console/scene-names' && req.method === 'POST') {
    let body = {};
    try { body = await readBody(req); } catch { body = {}; }
    mixConsole.setSceneNames(body && body.names);
    sendJson(res, 200, { ok: true, console: mixConsole.snapshot() });
    return;
  }

  if (pathname === '/api/console/cmd' && req.method === 'POST') {
    let body = {};
    try { body = await readBody(req); } catch { body = {}; }
    const action = String((body && body.action) || '');
    const channel = String((body && body.channel) || '').padStart(2, '0');
    if (action === 'mute') mixConsole.setChannelOn(channel, Boolean(body.value));
    else if (action === 'fader') mixConsole.setChannelFader(channel, Number(body.value));
    else if (action === 'main_mute') mixConsole.setMainOn(Boolean(body.value));
    else if (action === 'main_fader') mixConsole.setMainFader(Number(body.value));
    else if (action === 'dca_mute') mixConsole.setDcaOn(channel, Boolean(body.value));
    else if (action === 'dca_fader') mixConsole.setDcaFader(channel, Number(body.value));
    else if (action === 'bus_mute') mixConsole.setBusOn(channel, Boolean(body.value));
    else if (action === 'bus_fader') mixConsole.setBusFader(channel, Number(body.value));
    else if (action === 'scene') mixConsole.recallScene(Number(body.value));
    else if (action === 'send') mixConsole.setSendLevel(channel, String(body.bus || '01').padStart(2, '0'), Number(body.value));
    else if (action === 'send_on') mixConsole.setSendOn(channel, String(body.bus || '01').padStart(2, '0'), Boolean(body.value));
    else if (action === 'param') mixConsole.setParam(channel, String(body.path || ''), body.value);
    else if (action === 'mute_group') mixConsole.setMuteGroup(Number(body.index), Boolean(body.value));
    else {
      sendJson(res, 400, { ok: false, error: 'unknown action' });
      return;
    }
    sendJson(res, 200, { ok: true, console: mixConsole.snapshot() });
    return;
  }

  if (pathname === '/api/library' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, songs: library });
    return;
  }

  if (pathname === '/api/library' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'пустой запрос' });
      return;
    }
    const id = String(body.id || '').trim();
    if (!id || !body.text) {
      sendJson(res, 400, { ok: false, error: 'Нужны id и текст песни' });
      return;
    }
    const entry = {
      id,
      title: String(body.title || 'Без названия'),
      artist: String(body.artist || ''),
      text: String(body.text),
      url: String(body.url || ''),
      audioFile: String(body.audioFile || ''),
      savedAt: Date.now(),
    };
    library = library.filter((song) => song.id !== id);
    library.unshift(entry);
    saveLibrary();
    sendJson(res, 200, { ok: true, songs: library });
    return;
  }

  if (pathname === '/api/library' && req.method === 'DELETE') {
    const id = String(url.searchParams.get('id') || '');
    const removing = library.find((song) => String(song.id) === id);
    if (removing && removing.source === 'doc') {
      const excluded = loadDocExcluded();
      const key = docNorm(removing.title);
      if (key && !excluded.includes(key)) {
        excluded.push(key);
        saveDocExcluded(excluded);
      }
    }
    if (!id) {
      sendJson(res, 400, { ok: false, error: 'Нужен id' });
      return;
    }
    library = library.filter((song) => song.id !== id);
    saveLibrary();
    sendJson(res, 200, { ok: true, songs: library });
    return;
  }

  if (pathname === '/api/song/audio' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'пустой запрос' });
      return;
    }
    const id = String(body.id || '').replace(/\D/g, '');
    if (!id) {
      sendJson(res, 400, { ok: false, error: 'Нужен id песни' });
      return;
    }
    try {
      const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
      const page = await fetch(`https://holychords.pro/${id}`, {
        headers: { 'User-Agent': ua, 'Accept-Language': 'ru-RU,ru;q=0.9', Referer: `https://holychords.pro/${id}` },
        signal: AbortSignal.timeout(20000),
      });
      const html = await page.text();
      const anchors = html.match(new RegExp('<a[^>]*data-download-id="' + id + '"[^>]*>', 'g')) || [];
      let href = '';
      let downloadName = '';
      for (const tag of anchors) {
        const match = tag.match(/href="([^"]+\.(?:mp3|m4a|wav|ogg))"/i);
        if (match) {
          href = match[1];
          const nameMatch = tag.match(/download="([^"]+)"/);
          if (nameMatch) downloadName = nameMatch[1];
          break;
        }
      }
      if (!href) {
        sendJson(res, 404, { ok: false, error: 'У этой песни на holychords нет аудио' });
        return;
      }
      const audioUrl = href.startsWith('http') ? href : 'https://holychords.pro' + href;
      const audio = await fetch(audioUrl, {
        headers: { 'User-Agent': ua, Referer: `https://holychords.pro/${id}` },
        signal: AbortSignal.timeout(60000),
      });
      if (!audio.ok) {
        if (audio.status === 429) {
          sendJson(res, 429, { ok: false, error: 'Holychords ограничил запросы (429). Подождите 10–15 минут.' });
          return;
        }
        sendJson(res, 502, { ok: false, error: 'Сайт не отдал mp3: ' + audio.status });
        return;
      }
      let name = sanitizeFileName(downloadName || id + '.mp3');
      if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += '.mp3';
      fs.mkdirSync(INBOX_DIR, { recursive: true });
      const dest = path.join(INBOX_DIR, name);
      const fileStream = fs.createWriteStream(dest);
      const nodeStream = Readable.fromWeb(audio.body);
      nodeStream.pipe(fileStream);
      fileStream.on('error', () => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Не удалось сохранить файл' });
      });
      fileStream.on('finish', () => {
        lastUploadFile = name;
        sendJson(res, 200, { ok: true, file: name });
      });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: 'Не скачалось: ' + String(error.message || error) });
    }
    return;
  }

  if (pathname === '/api/chords' && req.method === 'POST') {
    let body = {};
    try {
      body = await readBody(req);
    } catch {
      /* empty body is fine */
    }
    const name = sanitizeFileName(body.file || lastUploadFile || '');
    const filePath = path.join(INBOX_DIR, name);
    if (!name || !fs.existsSync(filePath)) {
      sendJson(res, 404, { ok: false, error: 'Файл не найден — загрузите его в Настройках → Минусовка → дорожки' });
      return;
    }
    const script = path.join(ROOT_DIR, 'tools', 'chords.py');
    execFile(VENV_PY, [script, filePath], { timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        sendJson(res, 500, { ok: false, error: 'Не удалось разобрать: ' + String(error.message || error) });
        return;
      }
      try {
        const lines = String(stdout).trim().split('\n');
        const result = JSON.parse(lines[lines.length - 1]);
        if (result.ok) result.file = name;
        sendJson(res, 200, result);
      } catch {
        sendJson(res, 500, { ok: false, error: 'Не разобрал ответ анализатора' });
      }
    });
    return;
  }

  if (pathname === '/api/song' && req.method === 'GET') {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'song.json'), 'utf8'));
      sendJson(res, 200, { ok: true, ...saved });
    } catch {
      sendJson(res, 200, { ok: false });
    }
    return;
  }

  if (pathname === '/api/song' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'пустой запрос' });
      return;
    }
    const match = String(body.url || '').match(/(\d{2,8})/);
    if (!match) {
      sendJson(res, 400, { ok: false, error: 'Нужна ссылка вида holychords.pro/37994' });
      return;
    }
    const id = match[1];
    try {
      const response = await fetch(`https://holychords.pro/p/${id}/data`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'ru-RU,ru;q=0.9',
          Referer: `https://holychords.pro/${id}`,
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        if (response.status === 429) {
          sendJson(res, 429, { ok: false, error: 'Holychords временно ограничил запросы (429). Подождите 10–15 минут и попробуйте снова — текст и аккорды подтянутся.' });
          return;
        }
        sendJson(res, 502, { ok: false, error: 'Сайт ответил ' + response.status });
        return;
      }
      const data = await response.json();
      let text = data.text || '';
      if (data.d && data.k) {
        try {
          text = decodeChords(data.d, data.k);
        } catch {
          /* keep plain text */
        }
      }
      let audio = '';
      try {
        const pageResponse = await fetch(`https://holychords.pro/${id}`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept-Language': 'ru-RU,ru;q=0.9',
            Referer: `https://holychords.pro/${id}`,
          },
          signal: AbortSignal.timeout(15000),
        });
        if (pageResponse.ok) {
          const html = await pageResponse.text();
          const anchors = html.match(new RegExp('<a[^>]*data-download-id="' + id + '"[^>]*>', 'g')) || [];
          for (const tag of anchors) {
            const href = tag.match(/href="([^"]+\.(?:mp3|m4a|wav|ogg))"/i);
            if (href) {
              audio = href[1].startsWith('http') ? href[1] : 'https://holychords.pro' + href[1];
              break;
            }
          }
        }
      } catch {
        /* у песни может не быть аудио */
      }
      const song = { id, title: data.name || '', artist: data.artist || '', text, audio };
      try {
        fs.writeFileSync(path.join(DATA_DIR, 'song.json'), JSON.stringify({ ...song, url: String(body.url || '') }));
      } catch {
        /* ignore */
      }
      sendJson(res, 200, { ok: true, ...song });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: 'Не удалось загрузить: ' + String(error.message || error) });
    }
    return;
  }

  if (pathname === '/api/midi') {
    if (req.method === 'GET') {
      sendJson(res, 200, { ready: midiReady, port: 'Worship Mixer', strips: midiConfig.strips });
      return;
    }
    if (req.method === 'PUT') {
      let body;
      try {
        body = await readBody(req);
      } catch {
        sendJson(res, 400, { ok: false });
        return;
      }
      const strips = Array.isArray(body.strips) ? body.strips.slice(0, 32) : [];
      midiConfig = {
        strips: strips.map((strip, index) => ({
          name: String(strip.name || 'Слой ' + (index + 1)).slice(0, 40),
          cc: Math.max(0, Math.min(127, Number(strip.cc) || 20 + index)),
          channel: Math.max(1, Math.min(16, Number(strip.channel) || 1)),
        })),
      };
      saveMidiConfig();
      sendJson(res, 200, { ok: true, strips: midiConfig.strips });
      return;
    }
  }

  if (pathname === '/api/midi/send' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false });
      return;
    }
    if (!midiReady) {
      sendJson(res, 503, { ok: false, error: 'MIDI-порт ещё не поднялся' });
      return;
    }
    const message = {
      type: String(body.type || 'cc'),
      channel: Number(body.channel) || 1,
      controller: Number(body.controller) || 0,
      value: Number(body.value) || 0,
      program: Number(body.program) || 0,
      note: Number(body.note) || 60,
    };
    sendJson(res, sendMidi(message) ? 200 : 503, { ok: sendMidi(message) });
    return;
  }

  if (pathname === '/api/settings') {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, settings: sharedSettings });
      return;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch {
        sendJson(res, 400, { ok: false });
        return;
      }
      const key = String(body.key || '');
      if (!key) {
        sendJson(res, 400, { ok: false, error: 'нужен key' });
        return;
      }
      sharedSettings[key] = String(body.value);
      saveSharedSettings();
      broadcast('settings', { key, value: sharedSettings[key] });
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  if (pathname === '/api/qr') {
    const text = url.searchParams.get('text') || '';
    if (!text || text.length > 300) {
      sendJson(res, 400, { ok: false, error: 'нужен text' });
      return;
    }
    if (!qrCache.has(text)) {
      await new Promise((resolve) => {
        execFile(VENV_PY, [path.join(ROOT_DIR, 'tools', 'qr_svg.py'), text], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
          if (!error && stdout) qrCache.set(text, stdout);
          resolve();
        });
      });
    }
    const svg = qrCache.get(text);
    if (!svg) {
      sendJson(res, 500, { ok: false, error: 'не получилось нарисовать QR' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'max-age=3600' });
    res.end(svg);
    return;
  }

  if (pathname === '/api/client-log' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      console.log('[client]', JSON.stringify(body));
    } catch {
      /* ignore */
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/time' && req.method === 'GET') {
    sendJson(res, 200, { now: Date.now() });
    return;
  }

  if (pathname === '/api/metro') {
    if (req.method === 'GET') {
      sendJson(res, 200, metroSync);
      return;
    }
    if (req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch {
        body = {};
      }
      const action = String(body.action || 'start');
      if (action === 'stop') {
        metroSync = { ...metroSync, running: false, seq: metroSync.seq + 1 };
      } else {
        metroSync = {
          running: true,
          startedAt: Date.now() + 700,
          bpm: Math.max(20, Math.min(300, Number(body.bpm) || 80)),
          beats: Math.max(1, Math.min(16, Number(body.beats) || 4)),
          countIn: Math.max(0, Math.min(8, Number(body.countIn) || 0)),
          seq: metroSync.seq + 1,
        };
      }
      broadcast('metro', metroSync);
      sendJson(res, 200, { ok: true, metro: metroSync });
      return;
    }
  }

  if (pathname === '/api/urls') {
    sendJson(res, 200, { urls: hostUrls() });
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      live: link.connected,
      clients: clients.size,
      uptime: Math.round(process.uptime()),
      version: 1,
    });
    return;
  }

  if (pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 2000\n\n`);
    res.write(`event: state\ndata: ${JSON.stringify(currentState)}\n\n`);
    res.write(`event: metro\ndata: ${JSON.stringify(metroSync)}\n\n`);
    clients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
    return;
  }

  if (pathname === '/api/cmd' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad json' });
      return;
    }
    if (!link.connected) {
      sendJson(res, 503, { ok: false, error: 'Ableton Live is not connected' });
      return;
    }
    try {
      const response = await link.request(body, 3000);
      sendJson(res, response.ok ? 200 : 400, response);
    } catch (error) {
      sendJson(res, 504, { ok: false, error: String(error.message || error) });
    }
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, error: 'unknown endpoint' });
    return;
  }

  serveStatic(req, res, pathname);
});

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

function lanAddresses() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) {
        result.push({ name, address: info.address });
      }
    }
  }
  return result;
}

let fadeTimer = null;
let fadeRestore = null;

function startFade(target, duration) {
  const master = (currentState.tracks || []).find((track) => track.id === 'm');
  const start = master ? master.volume : 0.8;
  const began = Date.now();
  clearInterval(fadeTimer);
  fadeTimer = setInterval(() => {
    const progress = Math.min(1, (Date.now() - began) / duration);
    const value = Math.max(0, Math.min(1, start + (target - start) * progress));
    link.request({ cmd: 'volume', track: 'm', value: Math.round(value * 1000) / 1000 }).catch(() => {});
    if (progress >= 1) {
      clearInterval(fadeTimer);
      fadeTimer = null;
    }
  }, 60);
}

function readStemProgress() {
  try {
    const stat = fs.statSync(STEM_LOG);
    const length = Math.min(stat.size, 8192);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(STEM_LOG, 'r');
    fs.readSync(fd, buffer, 0, length, stat.size - length);
    fs.closeSync(fd);
    const text = buffer.toString('utf8');
    const matches = text.match(/(\d{1,3})%/g);
    if (matches && matches.length) {
      const value = parseInt(matches[matches.length - 1], 10);
      if (Number.isFinite(value)) return Math.max(0, Math.min(99, value));
    }
  } catch {
    /* no log yet */
  }
  return 0;
}

function startStemJob(filePath) {
  const name = path.basename(filePath, path.extname(filePath));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    fs.writeFileSync(STEM_LOG, '');
  } catch {
    /* ignore */
  }
  const log = fs.createWriteStream(STEM_LOG, { flags: 'a' });
  stemJob = {
    status: 'running',
    percent: 0,
    file: path.basename(filePath),
    output: path.join(STEMS_ROOT, name),
    error: '',
    started: Date.now(),
    finished: 0,
  };
  const child = spawn(VENV_PY, [SPLIT_SCRIPT, filePath, '--out', STEMS_ROOT], {
    cwd: ROOT_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.on('error', (error) => {
    stemJob.status = 'error';
    stemJob.error = 'Не удалось запустить разборщик: ' + String(error.message || error);
    stemJob.finished = Date.now();
    log.end();
  });
  child.on('exit', (code) => {
    stemJob.finished = Date.now();
    if (code === 0) {
      stemJob.status = 'done';
      stemJob.percent = 100;
    } else {
      stemJob.status = 'error';
      stemJob.error = 'Разбор не удался (код ' + code + '). Подробности в data/stems.log';
    }
    log.end();
  });
}

function decodeChords(payload, key) {
  const source = Buffer.from(String(payload), 'base64');
  const secret = Buffer.from(String(key), 'utf8');
  const out = Buffer.alloc(source.length);
  for (let index = 0; index < source.length; index += 1) {
    out[index] = source[index] ^ secret[index % secret.length];
  }
  return out.toString('utf8');
}

function sanitizeFileName(raw) {
  const base = String(raw || 'track').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').trim();
  const cleaned = base.replace(/\s+/g, ' ').slice(0, 120);
  return cleaned || 'track';
}

function bonjourName() {
  const host = os.hostname();
  return host.endsWith('.local') ? host : host + '.local';
}

function hostUrls() {
  const urls = [
    { label: 'Этот Mac', url: `http://127.0.0.1:${PORT}` },
    { label: 'Имя в сети', url: `http://${bonjourName()}:${PORT}` },
  ];
  for (const item of lanAddresses()) {
    urls.push({ label: `IP · ${item.name}`, url: `http://${item.address}:${PORT}` });
  }
  if (process.env.PUBLIC_URL) {
    urls.push({ label: 'Публичный адрес', url: process.env.PUBLIC_URL });
  }
  return urls;
}

link.onStatus = (connected) => {
  if (!connected) {
    lastStateJson = 'offline';
    currentState = OFFLINE_STATE;
    broadcast('state', OFFLINE_STATE);
  } else {
    pollState();
  }
};

const savedConsole = loadConsoleConfig();
if (savedConsole && savedConsole.host) {
  mixConsole.connect(savedConsole.host, savedConsole.port || 10023);
}

server.listen(PORT, '0.0.0.0', () => {
  const addresses = lanAddresses();
  console.log('');
  console.log('  Worship Mixer');
  console.log('  ---------------------------------------------');
  console.log(`  Локально:   http://127.0.0.1:${PORT}`);
  console.log(`  Имя в сети: http://${bonjourName()}:${PORT}`);
  for (const item of addresses) {
    console.log(`  Планшет:    http://${item.address}:${PORT}   (${item.name})`);
  }
  console.log(`  Live bridge: ${LIVE_HOST}:${LIVE_PORT}`);
  console.log('  ---------------------------------------------');
  console.log('');
});

loadSetlist();
loadSharedSettings();
loadLibrary();
loadMidiConfig();
startMidiBridge();
link.start();
setInterval(pollState, STATE_INTERVAL);
setInterval(pollMeters, METER_INTERVAL);

process.on('SIGINT', () => {
  console.log('\nbye');
  process.exit(0);
});
