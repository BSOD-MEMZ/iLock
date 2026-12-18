'use strict';
/*
 * Tiny dependency-free WebSocket server used by the agent's local smoke tests.
 * It only implements what the iLock server protocol needs: text frames, ping /
 * pong, close and fragmented messages. It is not a general-purpose server.
 */
const http = require('http');
const crypto = require('crypto');
const EventEmitter = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class MiniWsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClosed());
    socket.on('error', () => this._onClosed());
  }

  _onClosed() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(64 * 1024 * 1024)) {
          this.socket.destroy();
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (masked) {
        if (this.buffer.length < offset + 4) return;
      }
      if (this.buffer.length < offset + (masked ? 4 : 0) + len) return;
      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      let payload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);
      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      }
      this._handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      this._sendFrame(0x8, payload.subarray(0, 2));
      this.closed = true;
      this.emit('close');
      try { this.socket.end(); } catch (e) { /* ignore */ }
      return;
    }
    if (opcode === 0x9) { // ping
      this._sendFrame(0xA, payload);
      return;
    }
    if (opcode === 0xA) return; // pong
    if (opcode === 0x1 || opcode === 0x2) {
      this.fragments = [payload];
      this.fragmentOpcode = opcode;
    } else if (opcode === 0x0) {
      if (!this.fragmentOpcode) return;
      this.fragments.push(payload);
    } else {
      return;
    }
    if (!fin) return;
    const data = Buffer.concat(this.fragments);
    const messageOpcode = this.fragmentOpcode;
    this.fragments = [];
    this.fragmentOpcode = 0;
    if (messageOpcode === 0x1) this.emit('text', data.toString('utf8'));
    else this.emit('binary', data);
    this.emit('message', data);
  }

  _sendFrame(opcode, payload) {
    if (this.socket.destroyed) return;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
    const len = data.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, data]));
  }

  sendText(text) { this._sendFrame(0x1, Buffer.from(String(text), 'utf8')); }
  sendJson(obj) { this.sendText(JSON.stringify(obj)); }
  ping(data) { this._sendFrame(0x9, data || Buffer.alloc(0)); }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason), 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._sendFrame(0x8, payload);
    this.closed = true;
    try { this.socket.end(); } catch (e) { /* ignore */ }
  }
  terminate() {
    this.closed = true;
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
  }
}

class MiniWsServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.path = options.path || '/ws/client';
    this.connections = [];
    this.server = http.createServer((req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    this.server.on('upgrade', (req, socket) => this._onUpgrade(req, socket));
    this.server.on('error', (err) => this.emit('error', err));
  }

  _onUpgrade(req, socket) {
    const path = String(req.url || '').split('?')[0];
    const key = req.headers['sec-websocket-key'];
    if (path !== this.path || !key) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.setNoDelay(true);
    const conn = new MiniWsConnection(socket);
    this.connections.push(conn);
    conn.on('close', () => {
      // keep the connection object for inspection; listeners can check closed
    });
    this.emit('connection', conn, req);
  }

  listen(port = 0, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.removeListener('error', onError);
        const addr = this.server.address();
        resolve(addr.port);
      });
    });
  }

  close() {
    for (const c of this.connections) c.terminate();
    return new Promise((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch (e) {
        resolve();
      }
      // Do not let a stuck keep-alive connection keep the test process alive.
      setTimeout(resolve, 500).unref();
    });
  }
}

module.exports = { MiniWsServer };
