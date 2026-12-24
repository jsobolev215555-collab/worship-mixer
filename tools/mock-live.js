#!/usr/bin/env node
'use strict';

/*
 * Fake Ableton Live remote script, for developing the UI without Live.
 * Speaks the same newline-delimited JSON protocol on 127.0.0.1:9001.
 *
 *   node tools/mock-live.js
 */

const net = require('node:net');

const PORT = Number(process.env.LIVE_PORT || 9001);

const TRACK_NAMES = [
  ['Kick', '#e11d48'],
  ['Snare', '#f97316'],
  ['Bass', '#8b5cf6'],
  ['E. Gtr', '#0ea5e9'],
  ['A. Gtr', '#22c55e'],
  ['Keys', '#eab308'],
  ['Pad', '#14b8a6'],
  ['Vox Lead', '#ec4899'],
  ['Vox BGV', '#a855f7'],
  ['Click', '#64748b'],
];

const SCENE_NAMES = [
  'Way Maker – Intro',
  'Way Maker – Verse',
  'Way Maker – Chorus',
  'Way Maker – Bridge',
  'Great Are You Lord – Intro',
  'Great Are You Lord – Verse',
  'Great Are You Lord – Chorus',
  'Build My Life – Intro',
  'Build My Life – Chorus',
];

const tracks = TRACK_NAMES.map(([name, color], index) => ({
  id: `t${index}`,
  index,
  kind: 'track',
  name,
  color,
  mute: false,
  solo: false,
  arm: false,
  volume: 0.78,
  pan: 0,
  sends: [0.2, 0.1],
  group: null,
  foldable: false,
}));

tracks.push({
  id: 'r0', index: 0, kind: 'return', name: 'Reverb', color: '#38bdf8',
  mute: false, solo: false, arm: false, volume: 0.7, pan: 0, sends: [], group: null, foldable: false,
});
tracks.push({
  id: 'r1', index: 1, kind: 'return', name: 'Delay', color: '#818cf8',
  mute: false, solo: false, arm: false, volume: 0.6, pan: 0, sends: [], group: null, foldable: false,
});
tracks.push({
  id: 'm', index: -1, kind: 'master', name: 'Master', color: '#f8fafc',
  mute: false, solo: false, arm: false, volume: 0.85, pan: 0, sends: [], group: null, foldable: false,
});

const scenes = SCENE_NAMES.map((name, index) => ({ index, name, empty: false }));

const clips = TRACK_NAMES.map((_, trackIndex) =>
  SCENE_NAMES.map((_, sceneIndex) => ({
    has: (trackIndex + sceneIndex) % 3 !== 0,
    playing: false,
    triggered: false,
    name: `${TRACK_NAMES[trackIndex][0]} ${sceneIndex + 1}`,
  })),
);

const song = { name: 'Sunday Set', tempo: 72, playing: false, signature: '4/4', position: 0, length: 144 };

const cues = SCENE_NAMES.map((name, index) => ({ index, name, time: index * 16 }));

let meters = {};

function tick() {
  const next = {};
  for (const track of tracks) {
    if (track.kind === 'master') continue;
    if (song.playing && !track.mute) {
      const base = 0.25 + Math.random() * 0.6;
      next[track.id] = [base, base * (0.8 + Math.random() * 0.2)];
    } else {
      next[track.id] = [0, 0];
    }
  }
  const masterLevel = song.playing
    ? Math.max(...Object.values(next).map((pair) => pair[0]), 0.1)
    : 0;
  next.m = [masterLevel, masterLevel];
  meters = next;
  if (song.playing) song.position = Math.round((song.position + 0.066) * 100) / 100;
}
setInterval(tick, 66);

function state(includeClips = true) {
  const payload = {
    connected: true,
    song: { ...song },
    tracks: tracks.map((track) => ({ ...track })),
    scenes: scenes.map((scene) => ({ ...scene })),
    cues: cues.map((cue) => ({ ...cue })),
  };
  if (includeClips) payload.clips = clips.map((row) => row.map((cell) => ({ ...cell })));
  return payload;
}

function findTrack(id) {
  return tracks.find((track) => track.id === id);
}

function handle(request) {
  const { id, cmd } = request;
  const ok = (extra = {}) => ({ id, ok: true, ...extra });

  switch (cmd) {
    case 'ping':
      return ok({ pong: true });
    case 'state':
      return ok({ state: state(request.clips !== false) });
    case 'meters':
      return ok({ meters });
    case 'play':
      song.playing = true;
      return ok();
    case 'stop':
      song.playing = false;
      return ok();
    case 'stop_all_clips':
      for (const row of clips) for (const cell of row) { cell.playing = false; cell.triggered = false; }
      return ok();
    case 'jump_to_cue': {
      const cue = cues[Number(request.index)];
      if (!cue) return { id, ok: false, error: 'no cue' };
      song.position = cue.time;
      if (request.play) song.playing = true;
      return ok();
    }
    case 'jump_to_time':
      song.position = Number(request.value);
      return ok();
    case 'tempo':
      song.tempo = Number(request.value);
      return ok();
    case 'fire_scene': {
      const index = Number(request.index);
      clips.forEach((row, trackIndex) => {
        row.forEach((cell, sceneIndex) => {
          if (!cell.has) return;
          cell.playing = sceneIndex === index;
          cell.triggered = false;
          if (cell.playing && tracks[trackIndex]) tracks[trackIndex].mute = false;
        });
      });
      song.playing = true;
      return ok();
    }
    case 'fire_clip': {
      const trackIndex = Number(request.track);
      const sceneIndex = Number(request.scene);
      const cell = clips[trackIndex] && clips[trackIndex][sceneIndex];
      if (cell) { cell.playing = true; cell.triggered = false; }
      return ok();
    }
    case 'stop_clip': {
      const trackIndex = Number(request.track);
      const sceneIndex = Number(request.scene);
      const cell = clips[trackIndex] && clips[trackIndex][sceneIndex];
      if (cell) { cell.playing = false; cell.triggered = false; }
      return ok();
    }
    default:
      break;
  }

  const track = findTrack(request.track);
  if (!track) return { id, ok: false, error: `unknown track ${request.track}` };

  switch (cmd) {
    case 'mute': track.mute = Boolean(request.value); return ok();
    case 'solo': track.solo = Boolean(request.value); return ok();
    case 'arm': track.arm = Boolean(request.value); return ok();
    case 'volume': track.volume = Number(request.value); return ok();
    case 'pan': track.pan = Number(request.value); return ok();
    case 'send':
      if (track.sends[Number(request.send)] !== undefined) {
        track.sends[Number(request.send)] = Number(request.value);
      }
      return ok();
    default:
      return { id, ok: false, error: `unknown command ${cmd}` };
  }
}

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  socket.setNoDelay(true);
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        continue;
      }
      let response;
      try {
        response = handle(request);
      } catch (error) {
        response = { id: request.id, ok: false, error: String(error) };
      }
      socket.write(JSON.stringify(response) + '\n');
    }
  });
  socket.on('error', () => {});
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock Live listening on 127.0.0.1:${PORT}`);
});
