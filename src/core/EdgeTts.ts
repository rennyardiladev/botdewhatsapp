// Minimal RFC6455 WebSocket client over TLS, plus Microsoft Edge Read Aloud TTS.
// No dependencies: uses node:https for the upgrade and node:crypto for the handshake/token.
import https from 'node:https';
import crypto from 'node:crypto';
import type { Socket } from 'node:net';

const EDGE_HOST = 'api.msedgeservices.com';
const EDGE_PATH = '/tts/cognitiveservices/websocket/v1';
const EDGE_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = CHROMIUM_FULL_VERSION.split('.')[0];

/** Sec-MS-GEC: uppercase SHA-256 of (Windows file time in 100ns, rounded to 5 min) + client token. */
export function secMsGec(now = Date.now()): string {
  let ticks = Math.floor(now / 1000) + 11644473600; // 1601-01-01 epoch
  ticks -= ticks % 300;
  ticks *= 1e7;
  return crypto.createHash('sha256').update(`${ticks}${EDGE_TOKEN}`).digest('hex').toUpperCase();
}

type Frame = { opcode: number; payload: Buffer };

class MiniWebSocket {
  private socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private pending: Frame[] = [];
  private handler: ((opcode: number, payload: Buffer) => void) | null = null;
  onClose: (why: string) => void = () => {};

  setOnMessage(handler: (opcode: number, payload: Buffer) => void): void {
    this.handler = handler;
    for (const frame of this.pending.splice(0)) handler(frame.opcode, frame.payload);
  }

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    socket.on('close', () => {
      if (!this.closed) { this.closed = true; this.onClose('cerrado por el servidor'); }
    });
    socket.on('error', (error: Error) => {
      if (!this.closed) { this.closed = true; this.onClose(error.message); }
    });
  }

  static connect(url: string, headers: Record<string, string>, timeoutMs: number): Promise<MiniWebSocket> {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const key = crypto.randomBytes(16).toString('base64');
      const req = https.request({
        host: target.hostname,
        path: target.pathname + target.search,
        method: 'GET',
        headers: {
          ...headers,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13'
        }
      });
      const timer = setTimeout(() => { req.destroy(); reject(new Error('tiempo agotado al conectar')); }, timeoutMs);
      req.on('upgrade', (res, socket: Socket) => {
        clearTimeout(timer);
        const expected = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (res.headers['sec-websocket-accept'] !== expected) {
          socket.destroy();
          reject(new Error('handshake websocket inválido'));
          return;
        }
        resolve(new MiniWebSocket(socket));
      });
      req.on('response', (res) => {
        clearTimeout(timer);
        res.resume();
        reject(new Error(`el servidor respondió ${res.statusCode}`));
      });
      req.on('error', (error) => { clearTimeout(timer); reject(error); });
      req.end();
    });
  }

  private drain(): void {
    for (;;) {
      const frame = this.readFrame();
      if (!frame) return;
      if (frame.opcode === 0x9) { this.writeFrame(0xa, frame.payload); continue; } // ping -> pong
      if (frame.opcode === 0x8) { this.close(); return; }
      if (this.handler) this.handler(frame.opcode, frame.payload);
      else this.pending.push(frame);
    }
  }

  private readFrame(): Frame | null {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const opcode = buf[0]! & 0x0f;
    const masked = (buf[1]! & 0x80) !== 0;
    let length = buf[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return null;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return null;
      length = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    let maskKey: Buffer | null = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return null;
    let payload = Buffer.from(buf.subarray(offset, offset + length));
    if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ maskKey[i % 4]!;
    this.buffer = buf.subarray(offset + length);
    return { opcode, payload };
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    if (this.closed) return;
    const maskKey = crypto.randomBytes(4);
    const len = payload.length;
    let header: Buffer;
    if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] = masked[i]! ^ maskKey[i % 4]!;
    this.socket.write(Buffer.concat([header, maskKey, masked]));
  }

  sendText(text: string): void { this.writeFrame(0x1, Buffer.from(text, 'utf8')); }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.writeFrame(0x8, Buffer.alloc(0)); } catch { /* ignorar */ }
    this.socket.destroy();
  }
}

const escapeXml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const headersBlock = (headers: Record<string, string>): string =>
  Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n';

/** Cabeceras de un frame de texto: van al inicio, hasta la línea en blanco. */
function textHeaders(payload: Buffer): string {
  const sep = payload.indexOf('\r\n\r\n');
  return (sep < 0 ? payload : payload.subarray(0, sep)).toString('utf8');
}

/** Frame binario: 2 bytes con el largo de las cabeceras, las cabeceras, y luego el audio. */
function binaryFrame(payload: Buffer): { headers: string; body: Buffer } {
  if (payload.length < 2) return { headers: '', body: Buffer.alloc(0) };
  const headerLength = payload.readUInt16BE(0);
  const start = 2 + headerLength;
  if (payload.length < start) return { headers: '', body: Buffer.alloc(0) };
  return { headers: payload.subarray(2, start).toString('utf8'), body: payload.subarray(start) };
}

/**
 * Genera audio (mp3 24 kHz) con el servicio Read Aloud de Microsoft Edge.
 * Gratis y sin clave ni cuenta. Lanza un error si no se pudo generar audio.
 */
export async function edgeTts(text: string, voice: string, opts: { lang?: string; rate?: string; timeoutMs?: number } = {}): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const lang = opts.lang ?? (voice.split('-').slice(0, 2).join('-') || 'es-CO');
  const requestId = crypto.randomUUID().replace(/-/g, '');
  const connectionId = crypto.randomUUID().replace(/-/g, '');
  const params = new URLSearchParams({
    ConnectionId: connectionId,
    'Ocp-Apim-Subscription-Key': EDGE_TOKEN,
    'Sec-MS-GEC': secMsGec(),
    'Sec-MS-GEC-Version': `1-${CHROMIUM_FULL_VERSION}`
  });
  const ws = await MiniWebSocket.connect(`wss://${EDGE_HOST}${EDGE_PATH}?${params.toString()}`, {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' +
      ` (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36` +
      ` Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Cookie: `muid=${crypto.randomBytes(16).toString('hex').toUpperCase()};`
  }, timeoutMs);

  const audio: Buffer[] = [];
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (error: Error | null, resolve: (b: Buffer) => void, reject: (e: Error) => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    ws.close();
    if (error) reject(error);
    else resolve(Buffer.concat(audio));
  };

  const result = new Promise<Buffer>((resolve, reject) => {
    timer = setTimeout(() => finish(new Error('tiempo agotado esperando el audio'), resolve, reject), timeoutMs);
    ws.onClose = (why) => finish(new Error(`conexión cerrada: ${why}`), resolve, reject);
    ws.setOnMessage((opcode, payload) => {
      if (opcode !== 0x2) {
        if (textHeaders(payload).includes('Path:turn.end')) {
          if (audio.length === 0) finish(new Error('el servidor no devolvió audio'), resolve, reject);
          else finish(null, resolve, reject);
        }
        return;
      }
      const { headers, body } = binaryFrame(payload);
      if (headers.includes('Path:audio') && body.length > 0) audio.push(body);
    });
  });

  const date = new Date().toString();
  const config = JSON.stringify({
    context: {
      synthesis: {
        audio: {
          metadataoptions: { sentenceBoundaryEnabled: false, wordBoundaryEnabled: false },
          outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
        }
      }
    }
  });
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>` +
    `<voice name='${escapeXml(voice)}'>` +
    `<prosody rate='${opts.rate ?? '+0%'}' pitch='+0Hz'>${escapeXml(text)}</prosody>` +
    `</voice></speak>`;
  ws.sendText(headersBlock({ 'Content-Type': 'application/json; charset=utf-8', Path: 'speech.config', 'X-Timestamp': date }) + config);
  ws.sendText(headersBlock({ 'Content-Type': 'application/ssml+xml', Path: 'ssml', 'X-RequestId': requestId, 'X-Timestamp': date }) + ssml);
  return result;
}
