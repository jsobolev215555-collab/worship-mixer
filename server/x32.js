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
    if (typeof arg === 'boolean') return 'i';
    if (Number.isInteger(arg)) return 'i';
    return 'f';
  }).join('');
  const chunks = [padString(address), padString(tags)];
  for (const arg of args) {
    if (typeof arg === 'string') {
      chunks.push(padString(arg));
    } else {
      const buf = Buffer.alloc(4);
      if (typeof arg === 'boolean' || Number.isInteger(arg)) buf.writeInt32BE(Number(arg) ? 1 : 0);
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
    this.ensureChannels();
  }

  ensureChannels() {
    for (let i = 1; i <= 32; i += 1) {
      const id = String(i).padStart(2, '0');
      if (!this.channels.has(id)) {
        this.channels.set(id, { index: i, id, name: `CH ${id}`, on: true, fader: 0.75, seen: false });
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
  }

  publish() {
    this.syncState();
    try { this.onUpdate(this.snapshot()); } catch { /* ignore */ }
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
    const channelMatch = address.match(/^\/ch\/(\d{2})\/(.+)$/);
    if (channelMatch) {
      const id = channelMatch[1];
      const param = channelMatch[2];
      const channel = this.channels.get(id);
      if (!channel) return;
      if (param === 'config/name') { channel.name = String(args[0] || '').trim() || channel.name; channel.seen = true; this.publish(); return; }
      if (param === 'mix/on') { channel.on = Number(args[0]) > 0; channel.seen = true; this.publish(); return; }
      if (param === 'mix/fader') { channel.fader = Number(args[0]); channel.seen = true; this.publish(); return; }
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
