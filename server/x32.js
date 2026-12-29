'use strict';

const dgram = require('node:dgram');

/* ------------------------------------------------------------------ OSC */

function padString(value) {
  const raw = Buffer.from(String(value) + '\0', 'utf8');
  const extra = raw.length % 4 === 0 ? 0 : 4 - (raw.length % 4);
  return Buffer.concat([raw, Buffer.alloc(extra)]);
}

function encodeMessage(address, args = []) {
  const tags = ',' + args.map((arg) => {
    if (typeof arg === 'string') return 's';
    if (Buffer.isBuffer(arg)) return 'b';
    if (typeof arg === 'boolean') return 'i';
    if (Number.isInteger(arg)) return 'i';
    return 'f';
  }).join('');
  const chunks = [padString(address), padString(tags)];
  for (const arg of args) {
    if (typeof arg === 'string') {
      chunks.push(padString(arg));
    } else if (Buffer.isBuffer(arg)) {
      const head = Buffer.alloc(4);
      head.writeInt32BE(arg.length);
      const extra = arg.length % 4 === 0 ? 0 : 4 - (arg.length % 4);
      chunks.push(head, arg, Buffer.alloc(extra));
    } else {
      const buf = Buffer.alloc(4);
      if (typeof arg === 'boolean') buf.writeInt32BE(arg ? 1 : 0);
      else if (Number.isInteger(arg)) buf.writeInt32BE(arg);
      else buf.writeFloatBE(arg);
      chunks.push(buf);
    }
  }
  return Buffer.concat(chunks);
}

function parseMessage(buffer) {
  let offset = 0;
  const readString = () => {
    const end = buffer.indexOf(0, offset);
    if (end < 0) return null;
    const value = buffer.toString('utf8', offset, end);
    offset = end + 1;
    while (offset % 4 !== 0) offset += 1;
    return value;
  };
  const address = readString();
  if (!address) return null;
  const tags = readString() || ',';
  const args = [];
  for (let i = 1; i < tags.length; i += 1) {
    const tag = tags[i];
    if (tag === 'i') {
      if (offset + 4 > buffer.length) break;
      args.push(buffer.readInt32BE(offset));
      offset += 4;
    } else if (tag === 'f') {
      if (offset + 4 > buffer.length) break;
      args.push(buffer.readFloatBE(offset));
      offset += 4;
    } else if (tag === 'b') {
      if (offset + 4 > buffer.length) break;
      const size = buffer.readInt32BE(offset);
      offset += 4;
      if (size < 0 || offset + size > buffer.length) break;
      args.push(buffer.subarray(offset, offset + size));
      offset += size;
      while (offset % 4 !== 0) offset += 1;
    } else if (tag === 's') {
      args.push(readString() || '');
    } else if (tag === 'T') {
      args.push(true);
    } else if (tag === 'F') {
      args.push(false);
    } else {
      break;
    }
  }
  return { address, args };
}

/* ------------------------------------------------------------------ клиент пульта */

class X32Console {
  constructor(options = {}) {
    this.onUpdate = options.onUpdate || (() => {});
    this.onNamesChanged = options.onNamesChanged || null;
    this.host = '';
    this.port = 10023;
    this.socket = null;
    this.timer = null;
    this.pending = false;
    this.state = {
      connected: false,
      host: '',
      name: '',
      model: '',
      lastSeen: 0,
      error: '',
      channels: [],
    };
    this.channels = new Map();
    this.dcas = new Map();
    this.buses = new Map();
    this.levels = {};
    this.sends = {};
    this.sceneNames = {};
    this.muteGroups = { 1: false, 2: false, 3: false, 4: false, 5: false, 6: false };
    this.ensureChannels();
  }

  ensureChannels() {
    for (let i = 1; i <= 32; i += 1) {
      const id = String(i).padStart(2, '0');
      if (!this.channels.has(id)) {
        this.channels.set(id, { index: i, id, name: `CH ${id}`, on: true, fader: 0.75, seen: false, params: {} });
      }
    }
    this.main = this.main || { on: true, fader: 0.75 };
    for (let i = 1; i <= 8; i += 1) {
      const id = String(i).padStart(2, '0');
      if (!this.dcas.has(id)) this.dcas.set(id, { index: i, id, name: `DCA ${i}`, on: true, fader: 0.75, seen: false });
    }
    for (let i = 1; i <= 16; i += 1) {
      const id = String(i).padStart(2, '0');
      if (!this.buses.has(id)) this.buses.set(id, { index: i, id, name: `BUS ${i}`, on: true, fader: 0.75, seen: false });
    }
    this.syncState();
  }

  syncState() {
    const channels = [...this.channels.values()]
      .map((channel) => ({ ...channel }))
      .sort((a, b) => a.index - b.index);
    this.state.channels = channels;
    this.state.dcas = [...this.dcas.values()].map((item) => ({ ...item })).sort((a, b) => a.index - b.index);
    this.state.buses = [...this.buses.values()].map((item) => ({ ...item })).sort((a, b) => a.index - b.index);
    this.state.main = { ...this.main };
    this.state.levels = { ...this.levels };
    this.state.sends = this.sends;
    this.state.muteGroups = { ...this.muteGroups };
    this.state.scenes = Array.from({ length: 16 }, (_, index) => ({
      index: index + 1,
      name: this.sceneNames[index + 1] || 'Сцена ' + (index + 1),
    }));
  }

  publish() {
    this.syncState();
    try { this.onUpdate(this.snapshot()); } catch { /* ignore */ }
  }

  schedulePublish() {
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.publish();
    }, 120);
  }

  setMuteGroup(index, on) {
    const value = Math.max(1, Math.min(6, Number(index)));
    this.muteGroups[value] = Boolean(on);
    this.publish();
    this.send(`/config/mute/${value}`, [on ? 1 : 0]);
  }

  setParam(channel, paramPath, value) {
    const id = String(channel).padStart(2, '0');
    const body = this.channels.get(id);
    const clean = String(paramPath || '').replace(/^\/+/, '');
    if (!body || !clean) return;
    body.params = body.params || {};
    body.params[clean] = typeof value === 'string' ? value : Number(value);
    this.publish();
    this.send(`/ch/${id}/${clean}`, [typeof value === 'string' ? value : Number(value)]);
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  connect(host, port) {
    this.disconnect();
    this.host = String(host || '').trim();
    this.port = Number(port) || 10023;
    this.state.host = this.host;
    this.state.error = '';
    if (!this.host) {
      this.state.connected = false;
      this.publish();
      return;
    }
    const socket = dgram.createSocket('udp4');
    this.socket = socket;
    socket.on('message', (buffer) => this.handleMessage(buffer));
    socket.on('error', (error) => {
      this.state.error = String(error && error.message ? error.message : error);
      this.state.connected = false;
      this.publish();
    });
    socket.bind(0, () => {
      this.send('/xinfo');
      this.send('/xremote');
      this.send('/batchsubscribe', ['mtrs', '/meters/1', 0, 0, 0]);
      this.send('/batchsubscribe', ['mtrs', '/meters/2', 0, 0, 0]);
      this.timer = setInterval(() => {
        this.send('/xremote');
        this.state.connected = this.state.lastSeen > 0 && Date.now() - this.state.lastSeen < 15000;
        this.publish();
      }, 8000);
    });
  }

  disconnect() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
    this.state.connected = false;
    this.publish();
  }

  send(address, args = []) {
    if (!this.socket) return false;
    try {
      const packet = encodeMessage(address, args);
      this.socket.send(packet, 0, packet.length, this.port, this.host);
      return true;
    } catch (error) {
      this.state.error = String(error && error.message ? error.message : error);
      return false;
    }
  }

  handleMessage(buffer) {
    const message = parseMessage(buffer);
    if (!message) return;
    const { address, args } = message;
    this.state.lastSeen = Date.now();
    this.state.connected = true;
    if (address === '/xinfo') {
      this.state.name = String(args[1] || '').trim();
      this.state.model = String(args[2] || '').trim();
      this.publish();
      return;
    }
    if (address.startsWith('/meters/')) {
      const blob = args.find((arg) => Buffer.isBuffer(arg));
      if (blob) {
        const block = Number((address.match(/\/meters\/(\d+)/) || [])[1] || 1);
        this.handleMeters(blob, (block - 1) * 16);
      }
      return;
    }
    const channelMatch = address.match(/^\/ch\/(\d{2})\/(.+)$/);
    if (channelMatch) {
      const id = channelMatch[1];
      const param = channelMatch[2];
      const channel = this.channels.get(id);
      if (!channel) return;
      if (param === 'config/name') {
        channel.name = String(args[0] || '').trim() || channel.name;
        channel.seen = true;
        this.publish();
        if (this.onNamesChanged) this.onNamesChanged(this.collectedNames());
        return;
      }
      if (param === 'mix/on') { channel.on = Number(args[0]) > 0; channel.seen = true; this.publish(); return; }
      if (param === 'mix/fader') { channel.fader = Number(args[0]); channel.seen = true; this.publish(); return; }
      if (/^(preamp|gate|eq|dyn|lowcut|insert|config\/color|mix\/pan)/.test(param)) {
        channel.params = channel.params || {};
        channel.params[param] = typeof args[0] === 'string' ? args[0] : Number(args[0]);
        channel.seen = true;
        this.schedulePublish();
        return;
      }
      const sendMatch = param.match(/^mix\/(\d{2})\/(level|on)$/);
      if (sendMatch) {
        const bus = sendMatch[1];
        this.sends[id] = this.sends[id] || {};
        this.sends[id][bus] = this.sends[id][bus] || {};
        if (sendMatch[2] === 'level') this.sends[id][bus].level = Number(args[0]);
        else this.sends[id][bus].on = Number(args[0]) > 0;
        this.publish();
        return;
      }
      return;
    }
    const dcaMatch = address.match(/^\/dca\/(\d{2})\/(.+)$/);
    if (dcaMatch) {
      const item = this.dcas.get(dcaMatch[1]);
      if (!item) return;
      const param = dcaMatch[2];
      if (param === 'config/name') { item.name = String(args[0] || '').trim() || item.name; item.seen = true; this.publish(); return; }
      if (param === 'mix/on') { item.on = Number(args[0]) > 0; item.seen = true; this.publish(); return; }
      if (param === 'mix/fader') { item.fader = Number(args[0]); item.seen = true; this.publish(); return; }
      return;
    }
    const busMatch = address.match(/^\/bus\/(\d{2})\/(.+)$/);
    if (busMatch) {
      const item = this.buses.get(busMatch[1]);
      if (!item) return;
      const param = busMatch[2];
      if (param === 'config/name') { item.name = String(args[0] || '').trim() || item.name; item.seen = true; this.publish(); return; }
      if (param === 'mix/on') { item.on = Number(args[0]) > 0; item.seen = true; this.publish(); return; }
      if (param === 'mix/fader') { item.fader = Number(args[0]); item.seen = true; this.publish(); return; }
      return;
    }
    const muteGroupMatch = address.match(/^\/config\/mute\/(\d+)$/);
    if (muteGroupMatch) {
      const index = Number(muteGroupMatch[1]);
      if (index >= 1 && index <= 6) {
        this.muteGroups[index] = Number(args[0]) > 0;
        this.publish();
      }
      return;
    }
    if (address === '/main/st/mix/on') { this.main.on = Number(args[0]) > 0; this.publish(); return; }
    if (address === '/main/st/mix/fader') { this.main.fader = Number(args[0]); this.publish(); }
  }

  setChannelOn(id, on) {
    const channel = this.channels.get(id);
    if (channel) {
      channel.on = Boolean(on);
      this.publish();
    }
    this.send(`/ch/${id}/mix/on`, [on ? 1 : 0]);
  }

  setChannelFader(id, value) {
    const channel = this.channels.get(id);
    const clamped = Math.max(0, Math.min(1, Number(value)));
    if (channel) {
      channel.fader = clamped;
      this.publish();
    }
    this.send(`/ch/${id}/mix/fader`, [clamped]);
  }

  setDcaOn(id, on) {
    const item = this.dcas.get(String(id).padStart(2, '0'));
    if (item) { item.on = Boolean(on); this.publish(); }
    this.send(`/dca/${String(id).padStart(2, '0')}/mix/on`, [on ? 1 : 0]);
  }

  setDcaFader(id, value) {
    const item = this.dcas.get(String(id).padStart(2, '0'));
    const clamped = Math.max(0, Math.min(1, Number(value)));
    if (item) { item.fader = clamped; this.publish(); }
    this.send(`/dca/${String(id).padStart(2, '0')}/mix/fader`, [clamped]);
  }

  setBusOn(id, on) {
    const item = this.buses.get(String(id).padStart(2, '0'));
    if (item) { item.on = Boolean(on); this.publish(); }
    this.send(`/bus/${String(id).padStart(2, '0')}/mix/on`, [on ? 1 : 0]);
  }

  setBusFader(id, value) {
    const item = this.buses.get(String(id).padStart(2, '0'));
    const clamped = Math.max(0, Math.min(1, Number(value)));
    if (item) { item.fader = clamped; this.publish(); }
    this.send(`/bus/${String(id).padStart(2, '0')}/mix/fader`, [clamped]);
  }

  handleMeters(blob, offset = 0) {
    const decoded = [];
    const read = (little, offset) => (little ? blob.readInt16LE(offset) : blob.readInt16BE(offset));
    let little = true;
    for (const endian of [true, false]) {
      if (blob.length < 4) continue;
      const count = endian ? blob.readUInt32LE(0) : blob.readUInt32BE(0);
      if (count > 0 && count <= 64 && 4 + count * 2 <= blob.length) { little = endian; break; }
    }
    const count = little ? blob.readUInt32LE(0) : blob.readUInt32BE(0);
    const total = Math.min(count, 64, Math.floor((blob.length - 4) / 2));
    for (let i = 0; i < total; i += 1) {
      const raw = read(little, 4 + i * 2);
      let db = raw / 256;
      if (!Number.isFinite(db) || db < -80) db = -80;
      if (db > 6) db = 6;
      decoded.push(Math.max(0, Math.min(1, 10 ** (db / 20))));
    }
    decoded.forEach((value, index) => {
      const channelIndex = offset + index + 1;
      if (channelIndex > 32) return;
      const id = String(channelIndex).padStart(2, '0');
      this.levels[id] = Number(value.toFixed(3));
    });
    this.publish();
  }

  recallScene(index) {
    const value = Math.max(0, Math.min(99, Number(index)));
    this.send('/-action/goscene', [value]);
  }

  setSendLevel(channel, bus, value) {
    const ch = String(channel).padStart(2, '0');
    const bs = String(bus).padStart(2, '0');
    const clamped = Math.max(0, Math.min(1, Number(value)));
    this.sends[ch] = this.sends[ch] || {};
    this.sends[ch][bs] = this.sends[ch][bs] || {};
    this.sends[ch][bs].level = clamped;
    this.publish();
    this.send(`/ch/${ch}/mix/${bs}/level`, [clamped]);
  }

  setSendOn(channel, bus, on) {
    const ch = String(channel).padStart(2, '0');
    const bs = String(bus).padStart(2, '0');
    this.sends[ch] = this.sends[ch] || {};
    this.sends[ch][bs] = this.sends[ch][bs] || {};
    this.sends[ch][bs].on = Boolean(on);
    this.publish();
    this.send(`/ch/${ch}/mix/${bs}/on`, [on ? 1 : 0]);
  }

  applyStoredNames(names) {
    if (!names || typeof names !== 'object') return;
    if (names.scenes) this.sceneNames = names.scenes;
    if (names.channels) {
      for (const [id, name] of Object.entries(names.channels)) {
        const channel = this.channels.get(String(id).padStart(2, '0'));
        if (channel && name) channel.name = String(name);
      }
    }
    if (names.dcas) {
      for (const [id, name] of Object.entries(names.dcas)) {
        const item = this.dcas.get(String(id).padStart(2, '0'));
        if (item && name) item.name = String(name);
      }
    }
    if (names.buses) {
      for (const [id, name] of Object.entries(names.buses)) {
        const item = this.buses.get(String(id).padStart(2, '0'));
        if (item && name) item.name = String(name);
      }
    }
    this.syncState();
  }

  collectedNames() {
    const channels = {};
    for (const [id, channel] of this.channels) {
      if (channel.name && !/^CH \d+$/.test(channel.name)) channels[id] = channel.name;
    }
    const dcas = {};
    for (const [id, item] of this.dcas) {
      if (item.name && !/^DCA \d+$/.test(item.name)) dcas[id] = item.name;
    }
    const buses = {};
    for (const [id, item] of this.buses) {
      if (item.name && !/^BUS \d+$/.test(item.name)) buses[id] = item.name;
    }
    return { channels, scenes: this.sceneNames, dcas, buses };
  }

  renameChannel(id, name) {
    const channel = this.channels.get(String(id).padStart(2, '0'));
    if (!channel) return;
    const value = String(name).slice(0, 14);
    channel.name = value;
    this.publish();
    this.send(`/ch/${channel.id}/config/name`, [value]);
    if (this.onNamesChanged) this.onNamesChanged(this.collectedNames());
  }

  renameScene(index, name) {
    const value = String(name).slice(0, 20);
    this.sceneNames[Number(index)] = value;
    this.publish();
    this.send(`/scene/${String(Number(index)).padStart(2, '0')}/name`, [value]);
    if (this.onNamesChanged) this.onNamesChanged(this.collectedNames());
  }

  setSceneNames(names) {
    this.sceneNames = names && typeof names === 'object' ? names : {};
    this.publish();
  }

  setMainOn(on) {
    this.main.on = Boolean(on);
    this.publish();
    this.send('/main/st/mix/on', [on ? 1 : 0]);
  }

  setMainFader(value) {
    const clamped = Math.max(0, Math.min(1, Number(value)));
    this.main.fader = clamped;
    this.publish();
    this.send('/main/st/mix/fader', [clamped]);
  }

  get main() {
    return this._main || { on: true, fader: 0.75 };
  }

  set main(value) {
    this._main = value;
  }
}

module.exports = { X32Console, encodeMessage, parseMessage };
