import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { nodewhisper } from 'nodejs-whisper';
import pino from 'pino';
import { downloadMediaMessage, type WAMessage, type WASocket } from '@whiskeysockets/baileys';
import { edgeTts } from './EdgeTts.js';
import type { BotCore } from './BotCore.js';
import type { Plugin } from '../types.js';

export interface FlowRule {
  trigger: string;
  response: string;
  exact?: boolean;
  enabled?: boolean;
}

/** Reemplaza {nombre} por el nombre de perfil de WhatsApp; si no hay nombre, lo quita sin dejar huecos. */
export function personalize(text: string, pushName?: string | null): string {
  const name = (pushName ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (name) return text.replace(/\{nombre\}/gi, () => name);
  return text
    .replace(/(^|\n)[ \t]*\{nombre\}[ \t]*[,:]?[ \t]*/gi, '$1')
    .replace(/[ \t]*,?[ \t]*\{nombre\}/gi, '');
}

// --- Respuestas "humanas": indicador de escritura, pausa proporcional y reacción ---
// Se apaga todo con la variable de entorno HUMANIZE_REPLIES=off (también false, 0 o no).
export const MIN_DELAY_MS = 1500;      // espera mínima antes de enviar
export const PER_CHAR_MS = 20;         // milisegundos extra por carácter de la respuesta
export const MAX_DELAY_MS = 8000;      // tope de la espera
export const REACT_PROBABILITY = 0.4;  // proporción de mensajes que reciben una reacción
export const REACT_MIN_DELAY_MS = 600; // pausa antes de reaccionar (mínimo)
export const REACT_MAX_DELAY_MS = 1500; // pausa antes de reaccionar (máximo)
export const REACT_EMOJIS = ['👍', '🙏', '👌'];

const humanizeEnabled = (): boolean =>
  !['off', 'false', '0', 'no'].includes((process.env.HUMANIZE_REPLIES ?? 'on').trim().toLowerCase());

/** Espera (ms) antes de enviar una respuesta de `length` caracteres. */
export function typingDelayMs(length: number): number {
  return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, length * PER_CHAR_MS));
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// --- Ritmo entre mensajes: pausas variables para que WhatsApp no lo tome por un bot ---
// Se apaga con RITMO_HUMANO=off. Cada pausa sale distinta a proposito.
export const RITMO_ANTES_MIN_MS = 1200;   // antes del primer mensaje de la respuesta
export const RITMO_ANTES_MAX_MS = 3200;
export const RITMO_ENTRE_MIN_MS = 800;    // entre dos mensajes de la misma respuesta
export const RITMO_ENTRE_MAX_MS = 2200;
export const RITMO_DOC_MIN_MS = 2000;     // antes del primer documento (el PDF tarda en subir)
export const RITMO_DOC_MAX_MS = 4000;
export const RITMO_PARTE_MIN_MS = 500;    // entre un documento y el siguiente
export const RITMO_PARTE_MAX_MS = 1400;

const ritmoEnabled = (): boolean =>
  !['off', 'false', '0', 'no'].includes((process.env.RITMO_HUMANO ?? 'on').trim().toLowerCase());

/** Pausa con variacion aleatoria, y deja la espera en el log para poder verificarla. */
async function pausaHumana(minMs: number, maxMs: number, motivo: string): Promise<void> {
  if (!ritmoEnabled()) return;
  const ms = Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
  if (ms <= 0) return;
  console.log('[ritmo] espera ' + ms + ' ms ' + motivo);
  await sleep(ms);
}

/** Marca el estado del chat (escribiendo / grabando / en pausa). Nunca rompe la respuesta. */
async function presencia(sock: WASocket, jid: string, tipo: 'composing' | 'recording' | 'paused'): Promise<void> {
  try { await sock.sendPresenceUpdate(tipo, jid); } catch { /* si WhatsApp falla, se sigue igual */ }
}

// --- Notas de voz: transcribir el audio del cliente y responder con nota de voz ---
// Transcripción: gratis con Groq (clave gratuita, sin tarjeta). Sin GROQ_API_KEY los audios se
// ignoran igual que antes. Se apaga con TRANSCRIBE_AUDIO=off.
// Respuesta en voz: apagada por defecto; se enciende con VOICE_REPLIES=on. Usa la voz clonada del
// PC del dueño si CLONE_TTS_URL está configurada y responde; si no, la voz neural gratuita de
// Microsoft Edge (sin clave). Si algo falla, se responde en texto.
export const VOICE_MAX_INPUT_SECONDS = 120; // audios del cliente más largos se ignoran (control de costo)
export const VOICE_MAX_REPLY_CHARS = 600;   // respuestas más largas salen en texto, no en voz
const DEFAULT_TTS_VOICE = 'es-CO-GonzaloNeural'; // voces es-VE: es-VE-SebastianNeural, es-VE-PaolaNeural
const API_TIMEOUT_MS = 30000;

const envFlag = (name: string, fallback: boolean): boolean => {
  const v = (process.env[name] ?? '').trim().toLowerCase();
  if (!v) return fallback;
  return !['off', 'false', '0', 'no'].includes(v);
};
const envValue = (name: string, fallback = ''): string => (process.env[name] ?? '').trim() || fallback;
const groqKey = (): string => envValue('GROQ_API_KEY');
const transcribeEnabled = (): boolean => envFlag('TRANSCRIBE_AUDIO', true); // local siempre disponible; GROQ es opcional
const voiceRepliesEnabled = (): boolean => envFlag('VOICE_REPLIES', false);

const silentLogger = pino({ level: 'silent' });

/** Descarga la nota de voz y la transcribe. Devuelve '' si no se pudo (nunca lanza). */
async function transcribeIncoming(sock: WASocket, msg: WAMessage): Promise<string> {
  try {
    const audio = msg.message?.audioMessage;
    if (!audio) return '';
    if ((audio.seconds ?? 0) > VOICE_MAX_INPUT_SECONDS) return '';
    const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
      logger: silentLogger,
      reuploadRequest: sock.updateMediaMessage
    });
    return await transcribeAudioBuffer(buffer as Buffer, audio.mimetype ?? 'audio/ogg');
  } catch (error) {
    console.error('[voz] Error descargando el audio', error instanceof Error ? error.message : error);
    return '';
  }
}

/** Transcribe con whisper.cpp local (sin cuenta ni clave). Devuelve '' si falla. */
async function transcribeLocal(buffer: Buffer): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'voz-'));
  const file = path.join(dir, 'audio.ogg');
  const modelo = envValue('WHISPER_MODEL', 'tiny');
  try {
    await writeFile(file, buffer);
    const salida = await nodewhisper(file, {
      modelName: modelo,
      autoDownloadModelName: modelo,
      removeWavFileAfterTranscription: true,
      withCuda: false,
      whisperOptions: {
        language: envValue('STT_LANGUAGE', 'es'),
        translateToEnglish: false,
        wordTimestamps: false,
        splitOnWord: false
      }
    });
    return String(salida)
      .replace(/\[\d\d:\d\d:\d\d\.\d+ --> \d\d:\d\d:\d\d\.\d+\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Transcribe un audio: whisper local por defecto, Groq si hay clave. Devuelve '' si falla. */
export async function transcribeAudioBuffer(buffer: Buffer, mimetype: string): Promise<string> {
  if (!groqKey()) {
    try {
      const local = await transcribeLocal(buffer);
      console.log(`[voz] Audio transcrito en local (${local.length} caracteres): "${recorte(local, 140)}"`);
      return local;
    } catch (error) {
      console.error('[voz] Error transcribiendo en local', error instanceof Error ? error.message : error);
      return '';
    }
  }
  try {
    const form = new FormData();
    form.append('model', envValue('STT_MODEL', 'whisper-large-v3-turbo'));
    form.append('language', envValue('STT_LANGUAGE', 'es'));
    form.append('response_format', 'json');
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mimetype }), 'audio.ogg');
    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey()}` },
      body: form,
      signal: AbortSignal.timeout(API_TIMEOUT_MS)
    });
    if (!res.ok) { console.error(`[voz] Transcripción falló: HTTP ${res.status}`); return ''; }
    const data = (await res.json()) as { text?: unknown };
    const out = typeof data.text === 'string' ? data.text.trim() : '';
    console.log(`[voz] Audio transcrito (${out.length} caracteres): "${recorte(out, 140)}"`);
    return out;
  } catch (error) {
    console.error('[voz] Error transcribiendo el audio', error instanceof Error ? error.message : error);
    return '';
  }
}

/** Prepara el texto para que suene natural al leerlo en voz alta. */
export function toSpokenText(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/^[ \t]*[•\-*][ \t]*/gm, '')
    .replace(/[ \t]*\n+[ \t]*/g, '. ')
    .replace(/([.:;?!¡¿])\s*\./g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Convierte cualquier audio a ogg opus mono 48 kHz (formato de nota de voz de WhatsApp). */
export function toOggOpus(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn',
      '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip',
      '-f', 'ogg', 'pipe:1'
    ]);
    const chunks: Buffer[] = [];
    let errText = '';
    const timer = setTimeout(() => { ff.kill('SIGKILL'); reject(new Error('ffmpeg: tiempo agotado')); }, 20000);
    ff.stdout.on('data', (c: Buffer) => chunks.push(c));
    ff.stderr.on('data', (c: Buffer) => { errText += c.toString(); });
    ff.on('error', (e) => { clearTimeout(timer); reject(e); });
    ff.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length > 0) resolve(out);
      else reject(new Error(`ffmpeg salió con código ${code}: ${errText.slice(0, 200)}`));
    });
    ff.stdin.on('error', () => { /* si ffmpeg falla, 'close' informa el error */ });
    ff.stdin.end(input);
  });
}

/**
 * Voz clonada: servicio que corre en el PC del dueño detrás de un túnel.
 * Si no está configurado, está apagado o no responde a tiempo, devuelve null y se usa la neural.
 */
async function synthesizeClonedVoice(text: string): Promise<Buffer | null> {
  const url = envValue('CLONE_TTS_URL');
  if (!url) return null;
  const timeoutMs = Number(envValue('CLONE_TTS_TIMEOUT_MS', '12000')) || 12000;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: envValue('CLONE_TTS_VOICE', 'dueno') }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) { console.error(`[voz] Voz clonada respondió HTTP ${res.status}; uso la neural`); return null; }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length === 0) return null;
    console.log('[voz] Audio generado con la voz clonada');
    return audio;
  } catch (error) {
    console.error('[voz] Voz clonada no disponible, uso la neural:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** Genera la voz (clonada si está disponible, si no la neural gratis) como ogg opus. */
export async function synthesizeVoice(text: string): Promise<Buffer | null> {
  const cloned = await synthesizeClonedVoice(text);
  if (cloned) {
    try { return await toOggOpus(cloned); } catch (error) {
      console.error('[voz] No pude convertir la voz clonada:', error instanceof Error ? error.message : error);
    }
  }
  try {
    const mp3 = await edgeTts(text, envValue('TTS_VOICE', DEFAULT_TTS_VOICE), { rate: envValue('TTS_RATE', '+0%') });
    return await toOggOpus(mp3);
  } catch (error) {
    console.error('[voz] Error generando la voz neural', error instanceof Error ? error.message : error);
    return null;
  }
}

/** Intenta responder con nota de voz. Devuelve true solo si se envió; si no, el llamador responde en texto. */
async function trySendVoice(sock: WASocket, jid: string, reply: string): Promise<boolean> {
  const spoken = toSpokenText(reply);
  if (!spoken || spoken.length > VOICE_MAX_REPLY_CHARS) return false;
  const started = Date.now();
  try { await sock.sendPresenceUpdate('recording', jid); } catch { /* ignorar */ }
  try {
    const ogg = await synthesizeVoice(spoken);
    if (!ogg) return false;
    if (humanizeEnabled()) {
      const wait = MIN_DELAY_MS - (Date.now() - started);
      if (wait > 0) await sleep(wait);
    }
    await sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true });
    return true;
  } catch (error) {
    console.error('[voz] Error enviando la nota de voz', error instanceof Error ? error.message : error);
    return false;
  } finally {
    try { await sock.sendPresenceUpdate('paused', jid); } catch { /* ignorar */ }
  }
}

// --- Neurona de intencion: entiende parafrasis, no palabras exactas. ---
// 1) normaliza (acentos, mayusculas, emojis, signos), 2) arregla tipeos frecuentes
// y tipeos por distancia de edicion, 3) puntua cada intencion con sinonimos y frases.

const ARREGLOS: Record<string, string> = {
  q: 'que', k: 'que', xq: 'porque', pq: 'porque', xfa: 'por favor', porfa: 'por favor',
  tmb: 'tambien', tb: 'tambien', info: 'informacion', dls: 'dolares', usd: 'dolares',
  cm: 'centimetros', cms: 'centimetros', mts: 'metros', mt: 'metros',
  bs: 'bolivares', vef: 'bolivares', lukas: 'plata',
  ola: 'hola', holla: 'hola', holaa: 'hola', holaaa: 'hola', hoola: 'hola', holis: 'hola',
  bnas: 'buenas', bnos: 'buenos', bdias: 'buenos dias',
  presio: 'precio', presios: 'precios', precioo: 'precio',
  kuanto: 'cuanto', cuannto: 'cuanto', cunto: 'cuanto',
  komo: 'como', kmo: 'como', cmo: 'como',
  peluch: 'peluche', pelush: 'peluche', peluxe: 'peluche', peluches: 'peluche', peluchito: 'peluche',
  cojines: 'cojin', cojins: 'cojin',
  intereza: 'interesa', interezaria: 'interesaria',
  cuestan: 'cuesta', valen: 'vale', salen: 'sale',
  ay: 'hay', ai: 'hay', hai: 'hay', aver: 'a ver',
  weno: 'bueno', bn: 'bien', sta: 'esta', stoy: 'estoy', tngo: 'tengo', tinen: 'tienen'
};

const VACIAS_NEURONA = new Set<string>(['de', 'del', 'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'o', 'a', 'al', 'en', 'con', 'por', 'para', 'que', 'mi', 'tu', 'su', 'me', 'te', 'se', 'lo', 'es', 'son', 'ser', 'mas', 'muy', 'les', 'nos', 'le', 'si', 'ya', 'como', 'cuando', 'donde']);

const INTOCABLES = new Set<string>(['cuando', 'donde', 'como', 'cuanto', 'quien', 'porque', 'hola', 'gracias', 'adios', 'todo', 'toda', 'todos', 'todas', 'roto', 'rota', 'nada', 'algo', 'otra', 'otro', 'tiene', 'tienen', 'quiero', 'queria', 'puedo', 'podria', 'sabes', 'saber', 'decir', 'dime', 'pero', 'este', 'esta', 'esto', 'estos', 'estas', 'mucho', 'muchas', 'poco', 'bien', 'solo', 'sola', 'sobre', 'entre', 'desde', 'hasta']);

const VOCABULARIO: string[] = [];

function normalizar(texto: string): string {
  let t = String(texto == null ? '' : texto)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  return t.split(' ').map(p => (ARREGLOS[p] || p)).join(' ').replace(/\s+/g, ' ').trim();
}

function distancia(a: string, b: string): number {
  const m = a.length; const n = b.length;
  let previa = new Array(n + 1); let actual = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) previa[j] = j;
  for (let i = 1; i <= m; i += 1) {
    actual[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const costo = a[i - 1] === b[j - 1] ? 0 : 1;
      actual[j] = Math.min(previa[j] + 1, actual[j - 1] + 1, previa[j - 1] + costo);
    }
    const tmp = previa; previa = actual; actual = tmp;
  }
  return previa[n];
}

function parecida(palabra: string): string | null {
  if (palabra.length < 5 || INTOCABLES.has(palabra)) return null;
  if (VOCABULARIO.indexOf(palabra) >= 0) return palabra;
  const tope = palabra.length >= 8 ? 2 : 1;
  for (const v of VOCABULARIO) {
    if (v === palabra) return v;
    if (v[0] !== palabra[0] || Math.abs(v.length - palabra.length) > tope) continue;
    if (distancia(palabra, v) <= tope) return v;
  }
  return null;
}

function corregirTipeos(texto: string): string {
  return texto.split(' ').map(p => parecida(p) || p).join(' ');
}

function trozosClave(clave: string): string[] {
  return clave.split(' ').filter(p => p && !VACIAS_NEURONA.has(p));
}

function palabraPresente(palabra: string, conjunto: Set<string>): boolean {
  if (conjunto.has(palabra)) return true;
  const p = parecida(palabra);
  return Boolean(p && conjunto.has(p));
}

// 1 = la frase aparece tal cual (palabra completa). 0.7 = estan todas sus palabras
// con contenido, en cualquier orden. 0 = no aparece.
function coincideClave(texto: string, conjunto: Set<string>, clave: string): number {
  if (!clave) return 0;
  const re = new RegExp('(^|[^a-z0-9])' + clave.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)');
  if (re.test(texto)) return 1;
  const trozos = trozosClave(clave);
  if (trozos.length < 2) return 0;
  for (const tr of trozos) if (!palabraPresente(tr, conjunto)) return 0;
  return 0.7;
}

const REGLAS: Array<{ id: string; peso: number; fuerte: string[]; normal: string[] }> = [
  { id: 'mayoreo', peso: 1.8, fuerte: ['al por mayor', 'por mayor', 'al mayor', 'mayoreo', 'mayorista', 'mayoristas', 'por docena', 'docena', 'docenas', 'por bulto', 'precio de mayoreo', 'precio al mayor'], normal: ['muchas unidades', 'cantidad grande', 'para revender', 'revender', 'comprar varios', 'unidades'] },
  { id: 'pedido_minimo', peso: 1.5, fuerte: ['pedido minimo', 'minimo de compra', 'compra minima', 'cuanto es el minimo', 'minimo', 'el minimo', 'puedo pedir uno solo', 'puedo llevar uno solo', 'hay un minimo'], normal: ['uno solo', 'solo uno'] },
  { id: 'sin_relleno', peso: 1.3, fuerte: ['sin relleno', 'sin rellenar', 'desarmado', 'desarmados', 'vacio', 'vacios', 'para llenarlo'], normal: ['relleno', 'pesa menos', 'mas economico'] },
  { id: 'cojines_corazon', peso: 1.6, fuerte: ['cojin de corazon', 'cojines de corazon', 'cojin corazon', 'corazon', 'corazones'], normal: ['cojin', 'cojines'] },
  { id: 'cervicales', peso: 2.0, fuerte: ['cervical', 'cervicales', 'cervicale'], normal: ['cuello', 'dolor de cuello'] },
  { id: 'latas', peso: 2.0, fuerte: ['lata', 'latas', 'latica', 'laticas'], normal: [] },
  { id: 'llaveros', peso: 2.0, fuerte: ['llavero', 'llaveros', 'llaverito', 'llaveritos'], normal: [] },
  { id: 'cuadrados', peso: 2.0, fuerte: ['cuadrado', 'cuadrados', 'cuadradito'], normal: [] },
  { id: 'gatos', peso: 2.0, fuerte: ['gato', 'gatos', 'gatito', 'gatita', 'milo', 'mimi'], normal: [] },
  { id: 'perros', peso: 2.0, fuerte: ['perro', 'perros', 'perrito', 'perrita', 'max', 'kira', 'orejon', 'orejones'], normal: [] },
  { id: 'osos', peso: 2.0, fuerte: ['oso', 'osos', 'osito', 'osita', 'sam', 'mia'], normal: [] },
  { id: 'conejos', peso: 2.0, fuerte: ['conejo', 'conejos', 'coneja', 'conejito', 'conejita', 'dodo', 'buny'], normal: [] },
  { id: 'dragones', peso: 2.0, fuerte: ['dragon', 'dragones', 'dragoncito', 'drako', 'drini'], normal: [] },
  { id: 'jirafas', peso: 2.0, fuerte: ['jirafa', 'jirafas', 'jirafita', 'gino', 'jira'], normal: [] },
  { id: 'ovejas', peso: 2.0, fuerte: ['oveja', 'ovejas', 'ovejita', 'kimi', 'nube'], normal: [] },
  { id: 'granja_monos', peso: 2.0, fuerte: ['vaca', 'vaquita', 'toro', 'torito', 'mono', 'monos', 'monito', 'monita', 'mura', 'roco', 'bubu', 'lala', 'granja'], normal: [] },
  { id: 'futbol', peso: 1.8, fuerte: ['futbol', 'barcelona', 'real madrid', 'equipo de futbol', 'equipos de futbol', 'seleccion', 'millonarios', 'junior'], normal: ['equipo', 'equipos'] },
  { id: 'modelos_peluches', peso: 1.6, fuerte: ['que modelos', 'cuales modelos', 'tipos de peluche', 'tipo de peluche', 'que peluches tienen', 'cuantos modelos', 'modelos tienen', 'modelos hay', 'lista de modelos', 'cuales son los modelos', 'que animales tienen'], normal: ['modelos', 'modelo', 'referencias', 'disenos', 'ver los modelos', 'donde veo los modelos'] },
  { id: 'precios_general', peso: 1.0, fuerte: ['cuanto vale', 'cuanto cuesta', 'cuanto sale', 'cuanto esta', 'cuanto es', 'como sale', 'como salen', 'a como sale', 'a como salen', 'a como', 'precio', 'precios', 'valor', 'tarifa', 'cotizacion'], normal: ['vale', 'cuesta', 'sale', 'cuanto', 'barato', 'economico', 'caro', 'plata', 'dinero', 'cobran', 'cobras', 'cuesta'] },
  { id: 'contra_entrega', peso: 2.2, fuerte: ['contra entrega', 'contraentrega', 'pago al recibir', 'pagar al recibir', 'pago cuando llegue', 'pago cuando lo reciba', 'pago al recibirlo', 'contra reembolso', 'pago al momento de recibir', 'pagar cuando llegue'], normal: [] },
  { id: 'pago_bolivares', peso: 1.4, fuerte: ['bolivares', 'bolivar', 'tasa del dia', 'tasa', 'pago en bolivares'], normal: [] },
  { id: 'pago_dolares', peso: 1.4, fuerte: ['dolares', 'dolar', 'zelle', 'binance', 'efectivo', 'paypal', 'en dolares', 'divisas'], normal: [] },
  { id: 'pagos', peso: 1.1, fuerte: ['formas de pago', 'forma de pago', 'como pago', 'como se paga', 'como puedo pagar', 'medios de pago', 'pago', 'pagos', 'pagar', 'transferencia', 'nequi', 'bancolombia', 'tarjeta', 'abono', 'anticipo'], normal: ['pesos', 'consignacion'] },
  { id: 'factura_iva', peso: 1.5, fuerte: ['factura', 'facturas', 'iva', 'factura electronica', 'rut', 'lleva iva', 'con iva', 'sin iva'], normal: [] },
  { id: 'envios', peso: 1.2, fuerte: ['envio', 'envios', 'hacen envios', 'costo del envio', 'cuanto el envio', 'mrw', 'servientrega', 'interrapidisimo', 'transportadora', 'mensajeria', 'domicilio', 'mandan a', 'llega a', 'llegan a', 'envian a', 'me lo envian', 'me lo mandan'], normal: ['envias', 'envian', 'enviar'] },
  { id: 'ubicacion', peso: 1.3, fuerte: ['ubicacion', 'ubicados', 'donde quedan', 'donde estan', 'donde es', 'direccion', 'donde los hacen', 'donde atienden', 'sucursal', 'local', 'tienda', 'tienen local'], normal: [] },
  { id: 'pedido', peso: 1.1, fuerte: ['como compro', 'como hago el pedido', 'como hago para comprar', 'quiero comprar', 'quiero pedir', 'quiero uno', 'lo quiero', 'me lo llevo', 'hacer un pedido', 'hacer el pedido', 'pedido', 'pedir', 'comprar', 'ordenar', 'apartar'], normal: ['compra', 'orden', 'reservar'] },
  { id: 'personalizado', peso: 1.4, fuerte: ['personalizado', 'personalizados', 'personalizar', 'con foto', 'con la foto', 'con foto del', 'con imagen', 'con logo', 'con nombre', 'logo', 'bordado', 'nombre', 'a la medida', 'bordado', 'con mi marca', 'con mi diseno'], normal: ['mi empresa', 'empresarial', 'souvenir', 'souvenires'] },
  { id: 'material', peso: 1.3, fuerte: ['material', 'materiales', 'de que estan hechos', 'de que son', 'fibra siliconada', 'tela', 'calidad', 'hipoalergenico'], normal: ['suave', 'suavecito'] },
  { id: 'lavado', peso: 1.4, fuerte: ['lavar', 'lavado', 'lavo', 'lavan', 'lavarlo', 'lavarla', 'lavarlos', 'se lava', 'lavadora', 'limpiar', 'limpieza', 'mancha', 'manchas'], normal: ['sucio'] },
  { id: 'garantia', peso: 1.4, fuerte: ['garantia', 'defecto', 'defectuoso', 'reclamo', 'devolucion', 'me lo cambian', 'lo cambio', 'llego roto', 'vino roto', 'mal estado'], normal: ['cambio', 'reponer'] },
  { id: 'fabrica', peso: 1.3, fuerte: ['fabrica', 'fabricantes', 'fabricante', 'fabrican', 'revendedor', 'revendedores', 'revenden', 'donde los fabrican', 'producen', 'produccion'], normal: [] },
  { id: 'redes', peso: 1.2, fuerte: ['instagram', 'facebook', 'tiktok', 'redes sociales', 'redes', 'pagina web', 'la pagina', 'pagina', 'whatsapp'], normal: [] },
  { id: 'catalogo_link', peso: 1.3, fuerte: ['catalogo', 'catalogos', 'me lo puedes enviar', 'me lo envias', 'me lo mandas', 'mandamelo', 'me mandas el catalogo', 'me pasas el catalogo', 'enviame el catalogo', 'lista de precios', 'pdf'], normal: [] },
  { id: 'descuento', peso: 1.5, fuerte: ['descuento', 'descuentos', 'rebaja', 'rebajas', 'promocion', 'promociones', 'oferta', 'ofertas', 'precio especial', 'me lo deja en', 'me hacen precio'], normal: ['mas barato'] },
  { id: 'stock', peso: 1.4, fuerte: ['stock', 'disponible', 'disponibles', 'disponibilidad', 'hay existencia', 'existencias', 'esta agotado', 'agotado', 'quedan unidades', 'quedan disponibles', 'lo tienen', 'la tienen', 'los tienen'], normal: [] },
  { id: 'demora', peso: 1.4, fuerte: ['cuanto se demora', 'cuanto demora', 'cuanto tarda', 'cuanto tiempo', 'tiempo de entrega', 'cuando llega', 'cuando me llega', 'cuando me llegaria', 'para cuando', 'demora', 'demoras', 'tarda', 'llega manana'], normal: ['rapido', 'tiempo', 'llegaria', 'llegar', 'llegan', 'entrega'] },
  { id: 'foto', peso: 1.4, fuerte: ['foto', 'fotos', 'imagen', 'imagenes', 'mandame una foto', 'me lo muestras', 'me lo muestra', 'me muestra', 'me muestras', 'muestrame', 'muestreme', 'ver el peluche', 'video del peluche'], normal: ['muestra', 'ensename', 'verlo', 'mostrar'] },
  { id: 'regalo', peso: 1.4, fuerte: ['es para un regalo', 'para un regalo', 'para regalar', 'regalo', 'regalito', 'cumpleanos', 'aniversario', 'dia de la madre', 'dia del padre', 'san valentin', 'navidad', 'para mi novia', 'para mi novio', 'regalarle', 'regalar', 'novia', 'novio', 'para mi esposa', 'para mi esposo', 'para mi hijo', 'para mi hija', 'sorpresa'], normal: ['detalle', 'obsequio'] },
  { id: 'interes', peso: 1.2, fuerte: ['me interesa', 'me interesaria', 'estoy interesado', 'estoy interesada', 'me gustaria', 'me llamo la atencion', 'vi este peluche', 'vi un peluche', 'vi este modelo', 'vi su pagina', 'vi el anuncio', 'me gusta ese', 'quiero preguntar', 'quiero saber mas', 'quiero averiguar', 'quisiera saber', 'interesado', 'interesada'], normal: ['preguntar', 'averiguar', 'interesa'] },
  { id: 'consulta_general', peso: 1.2, fuerte: ['tengo una pregunta', 'tengo una duda', 'una consulta', 'quiero consultar', 'necesito informacion', 'me puede ayudar', 'me pueden ayudar', 'me ayudan', 'me ayudas', 'me podria ayudar', 'mas informacion', 'necesito saber', 'queria preguntar', 'consultar', 'inquietud', 'tengo una inquietud'], normal: ['pregunta', 'consulta', 'duda', 'informacion', 'ayuda', 'asesoria'] },
  { id: 'quien_eres', peso: 1.5, fuerte: ['eres un bot', 'es un bot', 'eres una maquina', 'es automatico', 'esto es automatico', 'con quien hablo', 'eres real', 'eres una persona', 'eres una persona real', 'hablo con una persona'], normal: ['bot', 'automatico'] },
  { id: 'horario', peso: 1.3, fuerte: ['horario', 'a que hora atienden', 'estan abiertos', 'atienden hoy', 'abren', 'cierran', 'hora de atencion'], normal: ['domingo', 'sabado'] },
  { id: 'retiro', peso: 1.4, fuerte: ['puedo recoger', 'pasar a recoger', 'pasar a buscar', 'pasar a buscarlo', 'voy a buscarlo', 'ir a recoger', 'retirar', 'ir a la fabrica', 'visitar la fabrica', 'puedo ir', 'recoger en persona'], normal: ['recoger', 'retiro'] },
  { id: 'como_llegar', peso: 1.6, fuerte: ['como llego', 'como llegar', 'como hago para llegar', 'como voy', 'como hago para ir', 'ir a la fabrica', 'visitar la fabrica', 'vienen hasta mi negocio', 'envian un vendedor', 'mandan un vendedor', 'viene un vendedor', 'me lo llevan hasta', 'me lo llevan', 'hasta la puerta', 'a la puerta del negocio', 'puerta de tu negocio', 'domicilio gratis', 'no tengo como ir', 'me queda lejos', 'puedo visitarlos', 'ir hasta alla'], normal: ['llegar', 'llego', 'visitar'] },
  { id: 'gracias', peso: 0.8, fuerte: ['gracias', 'mil gracias', 'te agradezco', 'muy amable', 'agradecido', 'agradecida'], normal: [] },
  { id: 'despedida', peso: 1.0, fuerte: ['adios', 'chao', 'chau', 'hasta luego', 'hasta pronto', 'nos vemos', 'me voy', 'bye', 'hasta manana'], normal: [] },
  { id: 'humano', peso: 1.4, fuerte: ['hablar con una persona', 'hablar con alguien', 'con una persona', 'una persona real', 'alguien real', 'me atiende alguien', 'atiende alguien', 'alguien me atiende', 'hay alguien', 'atencion al cliente', 'servicio al cliente', 'asesor', 'asesora', 'humano', 'agente', 'vendedor', 'vendedora', 'persona'], normal: ['alguien'] },
  { id: 'saludo2', peso: 0.4, fuerte: ['hola', 'buenas', 'buenos dias', 'buenas tardes', 'buenas noches', 'saludos', 'hey', 'que tal', 'que mas', 'buen dia', 'epa'], normal: [] }
];

const TAMANOS: Array<{ id: string; claves: string[] }> = [
  { id: 'precio_40', claves: ['40', 'cuarenta', 'pequeno', 'pequena', 'chiquito', 'chiquita'] },
  { id: 'precio_60', claves: ['60', 'sesenta', 'mediano', 'mediana'] },
  { id: 'precio_100', claves: ['100', 'cien', 'ciento', 'un metro', 'metro', 'grande'] }
];
const CONTEXTO_PRECIO: string[] = ['cuanto', 'vale', 'cuesta', 'sale', 'precio', 'precios', 'esta', 'cobran', 'cobras', 'valor', 'cotizacion', 'pagar', 'quedaria', 'costo', 'tarifa'];
const PRODUCTOS: string[] = ['gato', 'gatos', 'perro', 'perros', 'oso', 'osos', 'conejo', 'conejos', 'dragon', 'dragones', 'jirafa', 'jirafas', 'oveja', 'ovejas', 'mono', 'monos', 'vaca', 'toro', 'cojin', 'cervical', 'lata', 'llavero', 'cuadrado'];

function tieneAlguna(texto: string, lista: string[]): boolean {
  for (const c of lista) {
    const re = new RegExp('(^|[^a-z0-9])' + c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)');
    if (re.test(texto)) return true;
  }
  return false;
}

function puntuar(texto: string, conjunto: Set<string>): Array<{ id: string; crudo: number; final: number; detalle: string }> {
  const filas: Array<{ id: string; crudo: number; final: number; detalle: string }> = [];
  for (const regla of REGLAS) {
    let crudo = 0; const detalle = [];
    for (const clave of regla.fuerte) {
      const c = normalizar(clave);
      const m = coincideClave(texto, conjunto, c);
      if (m > 0) { crudo += 3 * m + Math.min(trozosClave(c).length, 3) * 0.2; detalle.push('+' + c); }
    }
    for (const clave of regla.normal) {
      const c = normalizar(clave);
      const m = coincideClave(texto, conjunto, c);
      if (m > 0) { crudo += 1 * m; detalle.push('~' + c); }
    }
    if (crudo > 0) filas.push({ id: regla.id, crudo: Number(crudo.toFixed(2)), final: Number((crudo * regla.peso).toFixed(2)), detalle: detalle.join(' ') });
  }
  filas.sort((a, b) => b.final - a.final);
  return filas;
}

// Ciudad y estado de la empresa: se configuran con la variable UBICACION, no van escritas en el codigo.
const ZONA_CLAVES = (process.env.UBICACION ?? 'Rubio, estado Tachira')
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .split(/[^a-z]+/)
  .filter(function (p) { return p.length >= 4 && ['estado', 'municipio', 'ciudad', 'pais'].indexOf(p) < 0; });

// Intenciones genericas: cuando gana una de estas, manda la tabla de peticiones concretas.
const GENERICAS = ['saludo2', 'gracias', 'interes', 'consulta_general', 'regalo', 'despedida', 'humano', 'quien_eres',
  'precios_general', 'stock', 'pagos', 'pago_dolares', 'pago_bolivares', 'descuento', 'envios', 'demora', 'catalogo_link',
  'modelos_peluches', 'foto', 'material', 'lavado', 'garantia', 'fabrica', 'redes', 'personalizado', 'ubicacion', 'horario',
  'retiro', 'mayoreo', 'contra_entrega', 'factura_iva', 'pedido'];

// Peticiones concretas, en orden de prioridad. Si el cliente pide una de estas cosas,
// la respuesta lleva esa informacion; solo se pregunta de vuelta cuando no hay nada que contestar.
const PETICIONES_CONCRETAS: Array<[string, RegExp]> = [
  ['catalogo_link', /\b(catalog\w*|lista de precios|pasame el pdf|me pasas el pdf|mandame el pdf)\b/],
  ['pago_bolivares', /\b(bolivares|bolivar|tasa del dia|pago movil|en bs)\b/],
  ['contra_entrega', /\b(contra ?entrega|pago al recibir|pagar al recibir|pago cuando (llegue|lo reciba))\b/],
  ['ubicacion', /\b(ubicacion|ubicados|ubicado|donde (queda|quedan|estan|es|atienden|los hacen|los venden|los puedo ver|los veo|lo puedo ver)|son de (venezuela|colombia|tachira|rubio)|direccion|sucursal|local fisico|tienda fisica|tienen (local|tienda)|hay (local|tienda)|en que (ciudad|estado|parte))\b/],
  ['horario', /\b(hasta que hora|horario|horarios|a que hora (atienden|abren|cierran)|estan abiertos|(atienden|abren|trabajan|abierto|abiertos)( los| el| este| hoy)? (domingos?|sabados?|hoy)|domingos? (atienden|abren|trabajan))\b/],
  ['factura_iva', /\b(factura|factura fiscal|factura electronica|iva|rut|nit)\b/],
  ['pagos', /\b(formas? de pago|medios? de pago|como (pago|se paga|puedo pagar|hago para pagar)|transferencia|tarjeta de credito|aceptan (tarjeta|transferencia|pago movil))\b/],
  ['demora', /\b(en cuantos dias|cuantos dias (tarda|tardan|demora|demoran)|cuando (me )?llega|cuanto (tarda|se demora))\b/],
  ['envios', /\b(hacen envios|envian a|mandan a|llega a|llegan a|cuanto (es|vale|cuesta) el envio|mrw|zoom|servientrega|interrapidisimo|domicilio)\b/],
  ['mayoreo', /\b(al mayor|por mayor|mayorista|mayoreo|al detal|por detal|docena|docenas)\b/],
  ['stock', /\b(esta disponible|lo tienen|la tienen|los tienen|tienen disponible|hay disponibilidad|hay existencia|esta agotado|se agoto)\b/],
  ['descuento', /\b(descuento|descuentos|rebaja|rebajas|promocion|promociones|oferta|ofertas|precio especial|me hacen precio|me hace precio|por varios|por cantidad)\b/],
  ['precios_general', /\b(precio|precios|cuanto (vale|cuesta|salen?|esta|es)|a como (sale|salen|esta)|valor|tarifa|cotizacion|cuanto cobran)\b/]
];

// Modelos del catalogo (74 en total, sacados de los PDF). Clave corta y distintiva -> intencion del audio.
// El nombre del modelo ("el Milo", "el gato Milo", "el cojin de te amo") gana sobre catalogo,
// precios y producto generico: el cliente ya dijo cual quiere.
const MODELOS_RUTEO: Array<[string, string]> = [
  ['cervical bienvenido a la familia', 'modelo_cervical_bienvenido_a_la_familia'],
  ['cervicals futbols reals madrids', 'modelo_cervical_futbol_real_madrid'],
  ['cervicals felizs cumples anos', 'modelo_cervical_feliz_cumple_anos'],
  ['cervicals felizs dias mamas', 'modelo_cervical_feliz_dia_mama'],
  ['cervical futbol real madrid', 'modelo_cervical_futbol_real_madrid'],
  ['latas futbols reals madrids', 'modelo_lata_futbol_real_madrid'],
  ['cervical feliz cumple anos', 'modelo_cervical_feliz_cumple_anos'],
  ['bienvenido a la familia', 'modelo_corazon_bienvenido_a_la_familia'],
  ['cervical feliz dia mama', 'modelo_cervical_feliz_dia_mama'],
  ['lata futbol real madrid', 'modelo_lata_futbol_real_madrid'],
  ['cervicals futbols argentinas', 'modelo_cervical_futbol_argentina'],
  ['cervicals futbols barcelonas', 'modelo_cervical_futbol_barcelona'],
  ['cervicals futbols colombias', 'modelo_cervical_futbol_colombia'],
  ['cervicals futbols portugals', 'modelo_cervical_futbol_portugal'],
  ['cervicals futbols brasils', 'modelo_cervical_futbol_brasil'],
  ['cervical futbol argentina', 'modelo_cervical_futbol_argentina'],
  ['cervical futbol barcelona', 'modelo_cervical_futbol_barcelona'],
  ['cervicals eres especials', 'modelo_cervical_eres_especial'],
  ['cervical futbol colombia', 'modelo_cervical_futbol_colombia'],
  ['cervical futbol portugal', 'modelo_cervical_futbol_portugal'],
  ['latas futbols argentinas', 'modelo_lata_futbol_argentina'],
  ['latas futbols barcelonas', 'modelo_lata_futbol_barcelona'],
  ['latas futbols portugals', 'modelo_lata_futbol_portugal'],
  ['latas futbols colombias', 'modelo_lata_futbol_colombia'],
  ['cervical eres especial', 'modelo_cervical_eres_especial'],
  ['cervical futbol brasil', 'modelo_cervical_futbol_brasil'],
  ['cervical mi felicidad', 'modelo_cervical_mi_felicidad'],
  ['cervical lo lograstes', 'modelo_cervical_lo_lograstes'],
  ['cervicals felizs dias', 'modelo_cervical_feliz_dia'],
  ['latas futbols brasils', 'modelo_lata_futbol_brasil'],
  ['lata futbol argentina', 'modelo_lata_futbol_argentina'],
  ['lata futbol barcelona', 'modelo_lata_futbol_barcelona'],
  ['lata futbol portugal', 'modelo_lata_futbol_portugal'],
  ['lata futbol colombia', 'modelo_lata_futbol_colombia'],
  ['cervical te extrano', 'modelo_cervical_te_extrano'],
  ['cervical te quiero', 'modelo_cervical_te_quiero'],
  ['cervical feliz dia', 'modelo_cervical_feliz_dia'],
  ['cervical me gustas', 'modelo_cervical_me_gustas'],
  ['lata futbol brasil', 'modelo_lata_futbol_brasil'],
  ['felizs dias mamas', 'modelo_corazon_feliz_dia_mama'],
  ['lata los simpsons', 'modelo_lata_los_simpsons'],
  ['cervical eres tu', 'modelo_cervical_eres_tu'],
  ['cervical te amo', 'modelo_cervical_te_amo'],
  ['lata te extrano', 'modelo_lata_te_extrano'],
  ['feliz dia mama', 'modelo_corazon_feliz_dia_mama'],
  ['lata me gustas', 'modelo_lata_me_gustas'],
  ['lata te amo', 'modelo_lata_te_amo'],
  ['sam el oso', 'modelo_sam_el_oso'],
  ['mia la osa', 'modelo_mia_la_osa'],
  ['cervicals felicitaciones', 'modelo_cervical_felicitaciones'],
  ['cervical felicitaciones', 'modelo_cervical_felicitaciones'],
  ['latas felicitaciones', 'modelo_lata_felicitaciones'],
  ['lata felicitaciones', 'modelo_lata_felicitaciones'],
  ['felizs cumpleanos', 'modelo_corazon_feliz_cumpleanos'],
  ['llaveros surtidos', 'modelo_llavero_surtidos'],
  ['feliz cumpleanos', 'modelo_corazon_feliz_cumpleanos'],
  ['llavero surtidos', 'modelo_llavero_surtidos'],
  ['hoodies dragonas', 'modelo_hoodie_dragona'],
  ['orejons conejos', 'modelo_orejon_conejo'],
  ['orejons conejas', 'modelo_orejon_coneja'],
  ['drakos dragons', 'modelo_drako_dragon'],
  ['drinis dragons', 'modelo_drini_dragon'],
  ['orejons perros', 'modelo_orejon_perro'],
  ['orejons perras', 'modelo_orejon_perra'],
  ['eres especials', 'modelo_corazon_eres_especial'],
  ['cervicals tqms', 'modelo_cervical_tqm'],
  ['hoodie dragona', 'modelo_hoodie_dragona'],
  ['dodos conejos', 'modelo_dodo_conejo'],
  ['bunys conejas', 'modelo_buny_coneja'],
  ['ginos jirafas', 'modelo_gino_jirafa'],
  ['jiras jirafas', 'modelo_jira_jirafa'],
  ['orejon conejo', 'modelo_orejon_conejo'],
  ['orejon coneja', 'modelo_orejon_coneja'],
  ['kiras perras', 'modelo_kira_perra'],
  ['nubes ovejas', 'modelo_nube_oveja'],
  ['kimis ovejas', 'modelo_kimi_oveja'],
  ['drako dragon', 'modelo_drako_dragon'],
  ['drini dragon', 'modelo_drini_dragon'],
  ['orejon perro', 'modelo_orejon_perro'],
  ['orejon perra', 'modelo_orejon_perra'],
  ['lo lograstes', 'modelo_corazon_lo_lograstes'],
  ['cervical tqm', 'modelo_cervical_tqm'],
  ['milos gatos', 'modelo_milo_gato'],
  ['mimis gatas', 'modelo_mimi_gata'],
  ['bubus monos', 'modelo_bubu_mono'],
  ['lalas monas', 'modelo_lala_mona'],
  ['dodo conejo', 'modelo_dodo_conejo'],
  ['buny coneja', 'modelo_buny_coneja'],
  ['maxs perros', 'modelo_max_perro'],
  ['rocos toros', 'modelo_roco_toro'],
  ['muras vacas', 'modelo_mura_vaca'],
  ['gino jirafa', 'modelo_gino_jirafa'],
  ['jira jirafa', 'modelo_jira_jirafa'],
  ['felizs dias', 'modelo_corazon_feliz_dia'],
  ['cumple anos', 'modelo_cervical_feliz_cumple_anos'],
  ['kira perra', 'modelo_kira_perra'],
  ['nube oveja', 'modelo_nube_oveja'],
  ['kimi oveja', 'modelo_kimi_oveja'],
  ['te extrano', 'modelo_corazon_te_extrano'],
  ['latas tqms', 'modelo_lata_tqm'],
  ['milo gato', 'modelo_milo_gato'],
  ['mimi gata', 'modelo_mimi_gata'],
  ['bubu mono', 'modelo_bubu_mono'],
  ['lala mona', 'modelo_lala_mona'],
  ['max perro', 'modelo_max_perro'],
  ['roco toro', 'modelo_roco_toro'],
  ['mura vaca', 'modelo_mura_vaca'],
  ['te quiero', 'modelo_corazon_te_quiero'],
  ['feliz dia', 'modelo_corazon_feliz_dia'],
  ['me gustas', 'modelo_corazon_me_gustas'],
  ['lata tqm', 'modelo_lata_tqm'],
  ['eres tu', 'modelo_corazon_eres_tu'],
  ['te amo', 'modelo_corazon_te_amo'],
  ['felicidads', 'modelo_corazon_de_felicidad'],
  ['argentinas', 'modelo_cuadrado_argentina'],
  ['portugals', 'modelo_cuadrado_portugal'],
  ['colombias', 'modelo_cuadrado_colombia'],
  ['brasils', 'modelo_cuadrado_brasil'],
  ['drako', 'modelo_drako_dragon'],
  ['drini', 'modelo_drini_dragon'],
  ['milo', 'modelo_milo_gato'],
  ['mimi', 'modelo_mimi_gata'],
  ['bubu', 'modelo_bubu_mono'],
  ['lala', 'modelo_lala_mona'],
  ['dodo', 'modelo_dodo_conejo'],
  ['buny', 'modelo_buny_coneja'],
  ['kira', 'modelo_kira_perra'],
  ['roco', 'modelo_roco_toro'],
  ['mura', 'modelo_mura_vaca'],
  ['kimi', 'modelo_kimi_oveja'],
  ['gino', 'modelo_gino_jirafa'],
  ['jira', 'modelo_jira_jirafa'],
  ['tqms', 'modelo_corazon_tqm'],
  ['max', 'modelo_max_perro'],
  ['sam', 'modelo_sam_el_oso'],
  ['mia', 'modelo_mia_la_osa'],
  ['tqm', 'modelo_corazon_tqm'],
];

// Cuatro modelos se llaman como un pais ("Cojin Cuadrado Colombia", "Cervical Futbol Brasil").
// El pais solo cuenta si el mensaje dice de que familia es, para que "hacen envios a Colombia"
// siga siendo pregunta de envios y no un modelo.
const MODELOS_PAIS: Array<[string, string, string]> = [
  ['colombia', 'cuadrado', 'modelo_cuadrado_colombia'],
  ['colombia', 'cervical', 'modelo_cervical_futbol_colombia'],
  ['colombia', 'lata', 'modelo_lata_futbol_colombia'],
  ['argentina', 'cuadrado', 'modelo_cuadrado_argentina'],
  ['argentina', 'cervical', 'modelo_cervical_futbol_argentina'],
  ['argentina', 'lata', 'modelo_lata_futbol_argentina'],
  ['brasil', 'cuadrado', 'modelo_cuadrado_brasil'],
  ['brasil', 'cervical', 'modelo_cervical_futbol_brasil'],
  ['brasil', 'lata', 'modelo_lata_futbol_brasil'],
  ['portugal', 'cuadrado', 'modelo_cuadrado_portugal'],
  ['portugal', 'cervical', 'modelo_cervical_futbol_portugal'],
  ['portugal', 'lata', 'modelo_lata_futbol_portugal'],
];

function detectarModelo(texto: string): string | null {
  // Si piden el catalogo o la lista de precios, manda el catalogo completo con los dos PDF.
  if (/\b(catalog\w*|lista de precios|pdf)\b/.test(texto)) return null;
  for (const par of MODELOS_PAIS) {
    if (texto.indexOf(par[0]) >= 0 && texto.indexOf(par[1]) >= 0) return par[2];
  }
  for (const par of MODELOS_RUTEO) {
    const re = new RegExp('(^|[^a-z0-9])' + par[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)');
    if (re.test(texto)) return par[1];
  }
  return null;
}

/** Primeros N caracteres de un texto, en una sola linea, para el log. */
function recorte(texto: string, max: number): string {
  const limpio = texto.replace(/\s+/g, ' ').trim();
  return limpio.length > max ? limpio.slice(0, max) + '...' : limpio;
}

// Ultimo diagnostico del clasificador: que candidato quedo arriba y con cuanto puntaje.
// Sirve para dejar en el log por que un mensaje se quedo sin respuesta.
let ULTIMO_DIAGNOSTICO = { candidato: 'ninguno', crudo: 0, final: 0 };

function clasificarIntencion(entrada: string): string | null {
  const normal = normalizar(entrada);
  if (!normal) return null;
  const texto = corregirTipeos(normal);
  const conjunto = new Set(texto.split(' '));
  const filas = puntuar(texto, conjunto);
  const mejor = filas.length > 0 ? filas[0] : null;

  ULTIMO_DIAGNOSTICO = mejor
    ? { candidato: mejor.id, crudo: mejor.crudo, final: mejor.final }
    : { candidato: 'ninguno', crudo: 0, final: 0 };

  // Preguntar por el IVA tiene su propia respuesta: 16% en Venezuela y los precios del catalogo van sin IVA.
  // Va antes de precios y de factura, salvo que pidan factura fiscal (eso lo contesta factura_iva).
  if (/\b(iva|impuesto|impuestos)\b/.test(texto) && !/\b(factura|facturas|fiscal|rut|nit)\b/.test(texto)) return 'iva_16';

  // Nombrar un modelo del catalogo se contesta con ese modelo, antes de catalogo/precios/producto.
  const modelo = detectarModelo(texto);
  if (modelo) return modelo;

  // Si pregunta por descuento, gana el descuento aunque nombre una cantidad.
  const pideDescuento = /\b(descuento|descuentos|rebaja|rebajas|promocion|promociones|oferta|ofertas)\b/.test(texto);
  // Cantidad grande ("llevo 50 unidades", "20 piezas") es pregunta de mayoreo.
  if (!pideDescuento && /\b\d{2,}\b/.test(texto) && /\b(unidades|piezas)\b/.test(texto)) return 'mayoreo';
  // "10 peluches", "20 llaveros": cantidad grande es pregunta de mayoreo.
  if (!pideDescuento && /\b(1[0-9]|[2-9][0-9]|\d{3,}|veinte|treinta|cuarenta|cincuenta|cien)\s+(unidades?|piezas?|peluches?|llaveros?|cojines?|docenas?)\b/.test(texto)) return 'mayoreo';

  // Tamanos: "el de 40", "cuanto el de 60", "el grande", "el de un metro".
  const conProducto = tieneAlguna(texto, PRODUCTOS);
  let tamano = null;
  for (const t of TAMANOS) { if (tieneAlguna(texto, t.claves)) { tamano = t.id; break; } }
  if (tamano) {
    const conPrecio = tieneAlguna(texto, CONTEXTO_PRECIO);
    const flojo = !mejor || ['saludo2', 'gracias', 'interes', 'consulta_general', 'regalo', 'despedida', 'humano'].indexOf(mejor.id) >= 0;
    if (!conProducto && (conPrecio || flojo || mejor.final < 4)) return tamano;
  }

  // Lo que el cliente pide concreto se contesta con la informacion, no con una pregunta de vuelta.
  // "Quiero saber los catalogos de peluches que tienen disponibles" pide el catalogo, aunque
  // "disponibles" tambien suene a stock: por eso esta tabla va antes del puntaje general.
  // Pedir el catalogo se contesta con el catalogo, aunque nombren un producto: "el catalogo de osos".
  if (/\b(catalog\w*|lista de precios|me pasas el pdf|mandame el pdf|pasame el pdf)\b/.test(texto)) return 'catalogo_link';
  const generica = !mejor || mejor.crudo < 2 || GENERICAS.indexOf(mejor.id) >= 0;
  if (!conProducto && generica) {
    for (const par of PETICIONES_CONCRETAS) { if (par[1].test(texto)) return par[0]; }
    // Nombrar la ciudad o el estado de la empresa (Rubio, Tachira) es pregunta de ubicacion.
    if (tieneAlguna(texto, ZONA_CLAVES)) return 'ubicacion';
  }

  if (!mejor || mejor.crudo < 2) return null;
  const flojas = ['saludo2', 'gracias', 'interes', 'consulta_general', 'regalo', 'despedida'];
  if (flojas.indexOf(mejor.id) >= 0) {
    const fuerte = filas.find(f => f.id !== mejor.id && f.crudo >= 3 && (f.id === 'precios_general' || PRODUCTOS.some(p => p === f.id) || ['precios_general', 'modelos_peluches', 'catalogo_link'].indexOf(f.id) >= 0));
    if (fuerte) return fuerte.id;
  }
  return mejor.id;
}

// Red de seguridad: si una intencion no tiene ninguna variante en el disco, se usa el audio
// de la mas cercana. Con las 560 variantes publicadas esto ya no deberia usarse nunca.
const ALTERNATIVA: Record<string, string> = {
  interes: 'saludo2',
  consulta_general: 'saludo2',
  regalo: 'personalizado',
  stock: 'humano',
  demora: 'envios',
  contra_entrega: 'pagos',
  foto: 'catalogo_link',
  descuento: 'mayoreo',
  quien_eres: 'humano',
  horario: 'humano',
  retiro: 'ubicacion',
  despedida: 'gracias'
};

for (const regla of REGLAS) {
  for (const clave of regla.fuerte.concat(regla.normal)) {
    for (const p of normalizar(clave).split(' ')) if (p.length >= 5 && VOCABULARIO.indexOf(p) < 0) VOCABULARIO.push(p);
  }
}
const INTENCIONES = REGLAS.map(r => r.id).concat(TAMANOS.map(t => t.id)).filter((v, i, a) => a.indexOf(v) === i);

/** Junta dos notas de voz en un solo ogg, con una pausa natural entre ellas y sin costura audible.
 *  Se decodifican las dos, se mete un silencio corto en medio y se vuelve a codificar una sola vez. */
function juntarVoces(rutaA: string, rutaB: string, pausaMs = 220): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', rutaA, '-i', rutaB,
      '-f', 'lavfi', '-t', String(pausaMs / 1000), '-i', 'anullsrc=r=48000:cl=mono',
      '-filter_complex', '[0:a][2:a][1:a]concat=n=3:v=0:a=1[out]',
      '-map', '[out]', '-ac', '1', '-ar', '48000',
      '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', 'pipe:1'
    ]);
    const chunks: Buffer[] = [];
    let errText = '';
    const timer = setTimeout(() => { ff.kill('SIGKILL'); reject(new Error('ffmpeg: tiempo agotado')); }, 20000);
    ff.stdout.on('data', (c: Buffer) => chunks.push(c));
    ff.stderr.on('data', (c: Buffer) => { errText += c.toString(); });
    ff.on('error', (e) => { clearTimeout(timer); reject(e); });
    ff.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length > 0) resolve(out);
      else reject(new Error(`ffmpeg salió con código ${code}: ${errText.slice(0, 200)}`));
    });
    ff.stdin.on('error', () => { /* si ffmpeg falla, 'close' informa el error */ });
    ff.stdin.end();
  });
}

/** Abridores ("claro que sí", "con gusto", ...) que se pegan delante de cualquier respuesta. */
function abridoresHabilitados(): boolean {
  return (process.env.ABRIDORES ?? 'on').trim().toLowerCase() !== 'off';
}

/** Ultimo abridor usado en cada chat, para no repetirlo dos veces seguidas con la misma persona. */
const ultimoAbridor = new Map<string, string>();

/** Elige un abridor al azar, evitando el que se acaba de usar en ese chat. */
function elegirAbridor(jid: string): string | null {
  const lista = archivosIntencion.get('abridor') || [];
  if (lista.length === 0) return null;
  const anterior = ultimoAbridor.get(jid);
  const otras = lista.length > 1 ? lista.filter((r) => r !== anterior) : lista;
  const ruta = otras[Math.floor(Math.random() * otras.length)];
  ultimoAbridor.set(jid, ruta);
  return ruta;
}

// Cuantas veces se pregunta cada intencion: sirve para saber donde grabar respuestas completas.
const contadoresIntencion = new Map<string, number>();
let contadoresCargados = false;

function archivoContadores(): string {
  return path.join(process.env.DATA_DIR ?? './data', 'contadores.json');
}

async function cargarContadores(): Promise<void> {
  if (contadoresCargados) return;
  contadoresCargados = true;
  try {
    const texto = await readFile(archivoContadores(), 'utf8');
    const datos = JSON.parse(texto) as Record<string, unknown>;
    for (const [clave, valor] of Object.entries(datos)) contadoresIntencion.set(clave, Number(valor) || 0);
  } catch { /* todavia no hay contadores */ }
}

async function contarIntencion(id: string): Promise<void> {
  contadoresIntencion.set(id, (contadoresIntencion.get(id) ?? 0) + 1);
  try {
    await mkdir(path.dirname(archivoContadores()), { recursive: true });
    await writeFile(archivoContadores(), JSON.stringify(Object.fromEntries(contadoresIntencion), null, 2));
  } catch { /* si no se puede guardar, el conteo en memoria sigue */ }
}

/** Ranking de intenciones pedidas, de mas a menos. */
function rankingIntenciones(cuantas: number): string {
  const filas = [...contadoresIntencion.entries()].sort((a, b) => b[1] - a[1]).slice(0, cuantas);
  return filas.map(([id, n]) => id + ' ' + n).join(' | ');
}

function carpetaIntenciones(): string {
  return path.join(carpetaAssets(), 'intenciones');
}

/** Archivos de voz por intencion (puede haber varias variantes de la misma). */
const archivosIntencion = new Map<string, string[]>();

/** Ultima variante enviada por intencion, para no repetir la misma dos veces seguidas. */
const ultimaVariante = new Map<string, string>();

/** Manda la nota de voz de una intencion, eligiendo al azar entre sus variantes. */
async function enviarVozIntencion(sock: WASocket, jid: string, id: string): Promise<boolean> {
  if (!vocesHabilitadas()) return false;
  const lista = archivosIntencion.get(id) || [];
  if (lista.length === 0) {
    const alternativa = ALTERNATIVA[id];
    if (alternativa && alternativa !== id) return enviarVozIntencion(sock, jid, alternativa);
    return false;
  }
  let ruta = lista[Math.floor(Math.random() * lista.length)];
  // Si hay mas de una variante, no repite la misma que se mando la vez anterior.
  if (lista.length > 1 && ruta === ultimaVariante.get(id)) {
    const otras = lista.filter((r) => r !== ruta);
    if (otras.length > 0) ruta = otras[Math.floor(Math.random() * otras.length)];
  }
  ultimaVariante.set(id, ruta);
  // Abridor + respuesta en una sola nota de voz: suena como una persona que empieza a hablar.
  const abridor = abridoresHabilitados() ? elegirAbridor(jid) : null;
  if (abridor) {
    try {
      const junto = await juntarVoces(abridor, ruta);
      await sock.sendMessage(jid, { audio: junto, mimetype: 'audio/ogg; codecs=opus', ptt: true });
      console.log('[voz] intencion', id, 'abridor', path.basename(abridor), 'bytes', junto.length);
      return true;
    } catch (error) {
      console.error('[voz] No pude juntar el abridor con la respuesta', error instanceof Error ? error.message : error);
      // Si falla la union, se manda solo la respuesta: nunca dos audios ni un silencio raro.
    }
  }
  try {
    const datos = await readFile(ruta);
    await sock.sendMessage(jid, { audio: datos, mimetype: 'audio/ogg; codecs=opus', ptt: true });
    return true;
  } catch (error) {
    console.error('[voz] No pude enviar la intencion', id, error instanceof Error ? error.message : error);
    return false;
  }
}

/** Agrupa los .ogg del disco por intencion: "saludo2.ogg" y "saludo2__3.ogg" son variantes de saludo2. */
async function cargarArchivosIntencion(dir: string): Promise<number> {
  archivosIntencion.clear();
  let nombres: string[] = [];
  try { nombres = await readdir(dir); } catch { return 0; }
  for (const nombre of nombres) {
    if (!nombre.endsWith('.ogg')) continue;
    const base = nombre.slice(0, -4);
    const corte = base.indexOf('__');
    const id = corte >= 0 ? base.slice(0, corte) : base;
    const lista = archivosIntencion.get(id) || [];
    lista.push(path.join(dir, nombre));
    archivosIntencion.set(id, lista);
  }
  return archivosIntencion.size;
}

/** Version publicada de las intenciones; si cambia, el bot vuelve a bajarlas. */
const VERSION_INTENCIONES = (process.env.INTENCIONES_VERSION ?? 'v5').trim() || 'v5';

/** Cuantas notas de voz se esperan en el disco; si hay menos, se vuelve a bajar el paquete. */
const AUDIOS_ESPERADOS = Number(process.env.INTENCIONES_AUDIOS ?? '648') || 648;

/** De donde sale el paquete (tar.gz con los .ogg adentro). Se puede cambiar con una variable de entorno. */
/** El paquete vive como archivo del release "audios-560" del repo de archivos del negocio. */
const PAQUETE_POR_DEFECTO = 'https://github.com/rennyardiladev/fabrica-peluches-assets/releases/download/audios-648/1-voz648.tar.gz';

function paqueteIntenciones(): string {
  return (process.env.INTENCIONES_PAQUETE_URL ?? PAQUETE_POR_DEFECTO).trim();
}

async function versionPublicada(): Promise<string> {
  try {
    const respuesta = await fetch(ASSETS_BASE + '/intenciones.version.txt');
    if (!respuesta.ok) return VERSION_INTENCIONES;
    const texto = (await respuesta.text()).trim();
    return texto || VERSION_INTENCIONES;
  } catch { return VERSION_INTENCIONES; }
}

/** Baja el paquete de notas de voz: binario, base64 (.b64) o base64 partido (.partNN.b64). */
async function descargarPaquete(url: string): Promise<Buffer | null> {
  try {
    const respuesta = await fetch(url);
    if (respuesta.ok) {
      const datos = Buffer.from(await respuesta.arrayBuffer());
      if (datos.length > 1024) return datos;
    }
  } catch { /* se prueba base64 */ }
  try {
    const respuesta = await fetch(url + '.b64');
    if (respuesta.ok) {
      const datos = Buffer.from((await respuesta.text()).trim(), 'base64');
      if (datos.length > 1024) return datos;
    }
  } catch { /* se prueba partido */ }
  try {
    let acumulado = '';
    for (let i = 1; i <= 400; i += 1) {
      const respuesta = await fetch(url + '.part' + String(i).padStart(2, '0') + '.b64');
      if (!respuesta.ok) break;
      acumulado += (await respuesta.text()).replace(/\s+$/, '');
    }
    if (acumulado) {
      const datos = Buffer.from(acumulado, 'base64');
      if (datos.length > 1024) return datos;
    }
  } catch { /* no hay paquete */ }
  return null;
}

/** Descomprime el tar.gz en memoria y devuelve los .ogg por nombre. Sin dependencias ni binarios del sistema. */
function leerOggDelPaquete(comprimido: Buffer): Map<string, Buffer> {
  const salida = new Map<string, Buffer>();
  let datos: Buffer;
  try { datos = gunzipSync(comprimido); } catch { return salida; }
  let pos = 0;
  let nombreLargo = '';
  while (pos + 512 <= datos.length) {
    const cabecera = datos.subarray(pos, pos + 512);
    let vacia = true;
    for (let i = 0; i < 512; i += 1) { if (cabecera[i] !== 0) { vacia = false; break; } }
    if (vacia) break;
    const tamano = parseInt(cabecera.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8) || 0;
    const tipo = cabecera[156] === 0 ? '0' : String.fromCharCode(cabecera[156]);
    const inicio = pos + 512;
    const contenido = datos.subarray(inicio, inicio + tamano);
    if (tipo === 'x' || tipo === 'g' || tipo === 'L') {
      // Cabecera extendida (pax o GNU): el nombre real del archivo viene adentro.
      const texto = contenido.toString('utf8');
      const pax = texto.match(/(?:^|\n)\d+ path=([^\n]+)/);
      const gnu = texto.match(/^([^\0\n]+)/);
      nombreLargo = (pax ? pax[1] : gnu ? gnu[1] : '').trim();
    } else if (tipo === '0' || tipo === '7') {
      const crudo = nombreLargo || cabecera.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      nombreLargo = '';
      const nombre = crudo.split('/').pop() || '';
      if (nombre.endsWith('.ogg') && tamano > 0) salida.set(nombre, Buffer.from(contenido));
    } else {
      nombreLargo = '';
    }
    pos = inicio + Math.ceil(tamano / 512) * 512;
  }
  return salida;
}

/** Deja el paquete de notas de voz en el disco del bot: borra lo viejo y escribe los .ogg nuevos. */
async function instalarPaquete(dir: string): Promise<{ intenciones: number; audios: number; bytes: number } | null> {
  const comprimido = await descargarPaquete(paqueteIntenciones());
  if (!comprimido) return null;
  const archivos = leerOggDelPaquete(comprimido);
  if (archivos.size === 0) {
    console.error('[archivos] el paquete no trae notas de voz');
    return null;
  }
  // Se escribe en una carpeta aparte y se cambia al final: si algo falla a mitad de la
  // escritura, los audios que ya estaban en el disco siguen sirviendo.
  const temporal = dir + '-nuevo';
  await rm(temporal, { recursive: true, force: true });
  await mkdir(temporal, { recursive: true });
  let bytes = 0;
  for (const [nombre, contenido] of archivos) {
    await writeFile(path.join(temporal, nombre), contenido);
    bytes += contenido.length;
  }
  await rm(dir, { recursive: true, force: true });
  await rename(temporal, dir);
  const intenciones = await cargarArchivosIntencion(dir);
  return { intenciones, audios: archivos.size, bytes };
}

/** Cuenta los .ogg que hay cargados en memoria (568 con el paquete completo). */
function contarAudiosEnDisco(): number {
  let total = 0;
  for (const lista of archivosIntencion.values()) total += lista.length;
  return total;
}

/** Deja las notas de voz de cada intencion en el disco del bot (560 archivos, 51 intenciones). */
async function prepararIntenciones(): Promise<void> {
  const dir = carpetaIntenciones();
  const version = await versionPublicada();
  const marca = path.join(dir, 'version.txt');
  let enDisco = 0;
  let audiosEnDisco = 0;
  try { enDisco = await cargarArchivosIntencion(dir); audiosEnDisco = contarAudiosEnDisco(); } catch { enDisco = 0; }
  try {
    const guardada = (await readFile(marca, 'utf8')).trim();
    if (guardada && guardada === version && audiosEnDisco >= AUDIOS_ESPERADOS) {
      console.log('[archivos] intenciones ya en disco', version, 'intenciones', enDisco, 'audios', audiosEnDisco);
      return;
    }
  } catch { /* hay que instalarlas */ }

  // 1) El paquete tar.gz: una sola descarga con las 560 notas de voz.
  try {
    const puesto = await instalarPaquete(dir);
    if (puesto) {
      await writeFile(marca, version);
      console.log('[archivos] intenciones listas', puesto.intenciones, 'audios', puesto.audios, 'bytes', puesto.bytes, version);
      return;
    }
  } catch (error) {
    console.error('[archivos] paquete de intenciones fallo', error instanceof Error ? error.message : error);
  }

  // 2) El formato viejo: un JSON en base64 partido en trozos.
  let texto = '';
  for (let i = 1; i <= 400; i += 1) {
    try {
      const respuesta = await fetch(ASSETS_BASE + '/intenciones.part' + String(i).padStart(2, '0') + '.txt');
      if (!respuesta.ok) break;
      texto += (await respuesta.text()).replace(/\s+$/, '');
    } catch {
      break;
    }
  }
  if (!texto) {
    const cuantas = await cargarArchivosIntencion(dir);
    console.log('[archivos] FALTA intenciones (en disco', cuantas, 'intenciones)');
    return;
  }
  let mapa: Record<string, string>;
  try {
    mapa = JSON.parse(texto) as Record<string, string>;
  } catch (error) {
    console.error('[archivos] intenciones invalidas', error instanceof Error ? error.message : error);
    return;
  }
  await mkdir(dir, { recursive: true });
  let cuantas = 0;
  let bytes = 0;
  for (const [clave, b64] of Object.entries(mapa)) {
    const datos = Buffer.from(b64, 'base64');
    if (datos.length === 0) continue;
    const ruta = path.join(dir, clave + '.ogg');
    await writeFile(ruta, datos);
    bytes += datos.length;
    cuantas += 1;
  }
  const intenciones = await cargarArchivosIntencion(dir);
  await writeFile(marca, version);
  console.log('[archivos] intenciones listas', intenciones, 'audios', cuantas, 'bytes', bytes, version);
}


export class FlowManager implements Plugin {
  name = 'FlowManager';

  constructor(private readonly getRules: () => FlowRule[]) {}

  setup(bot: BotCore): void {
    void prepararArchivos();
    void prepararIntenciones();
    void cargarContadores();
    // Cada 10 minutos revisa si hay notas de voz nuevas publicadas: si cambia la version,
    // las baja y las usa sin reiniciar el bot.
    const vigilancia = setInterval(() => {
      void prepararIntenciones();
      console.log('[ranking]', rankingIntenciones(10) || 'sin datos todavia');
    }, 10 * 60 * 1000);
    if (typeof vigilancia.unref === 'function') vigilancia.unref();
    bot.onMessage(async (sock, msg, helpers) => {
      let text = helpers.getText().trim();
      let viaVoice = false;
      if (!text && msg.message?.audioMessage && transcribeEnabled()) {
        text = await transcribeIncoming(sock, msg);
        viaVoice = text.length > 0;
      }
      if (!text) return false;

      if (text.toLowerCase() === '!ayuda') {
        await sock.sendMessage(msg.key.remoteJid!, {
          text: '🤖 *Menú de ayuda*\n\n!ayuda - Ver comandos\nEscribe tu consulta para recibir atención.'
        });
        return true;
      }

      // Elige el flujo mas especifico que coincida, no el primero de la lista.
      // Un saludo solo gana cuando no coincide ningun otro tema, y si coinciden
      // dos temas distintos (precios y pagos) se contestan los dos en un mensaje.
      const entrada = normalizeText(text);
      // Primero la neurona de intencion: si la pregunta cae en una intencion, se responde con su nota de voz.
      const intencion = clasificarIntencion(text);
      void contarIntencion(intencion ?? 'sin_respuesta');
      console.log('[texto]', recorte(text, 140), '| intencion', intencion ?? 'ninguna',
        '| candidato', ULTIMO_DIAGNOSTICO.candidato, 'crudo', ULTIMO_DIAGNOSTICO.crudo, 'final', ULTIMO_DIAGNOSTICO.final);
      if (!intencion) {
        console.log('[sin_respuesta] ninguna intencion paso el piso 2 | candidato', ULTIMO_DIAGNOSTICO.candidato,
          'crudo', ULTIMO_DIAGNOSTICO.crudo, 'final', ULTIMO_DIAGNOSTICO.final, '| texto', recorte(text, 140));
      }
      if (intencion) {
        const jidVoz = msg.key.remoteJid!;
        await presencia(sock, jidVoz, 'recording');
        // Primero se lee el mensaje y se "graba" la respuesta: esa pausa inicial tambien es variable.
        await pausaHumana(RITMO_ANTES_MIN_MS, RITMO_ANTES_MAX_MS, 'antes de la nota de voz');
        const enviada = await enviarVozIntencion(sock, jidVoz, intencion);
        console.log('[respuesta] intencion', intencion, 'voz', enviada ? 'ok' : 'fallo',
          'texto', (intencion === 'catalogo_link' || (intencion === 'ubicacion' && !enviada)) ? 'si' : 'no',
          'documentos', intencion === 'catalogo_link' ? 2 : 0);
        await presencia(sock, jidVoz, 'paused');
        // Pedir el catalogo o la ubicacion se contesta con la informacion completa, aunque falle la nota de voz.
        if (intencion === 'catalogo_link') {
          await pausaHumana(RITMO_ENTRE_MIN_MS, RITMO_ENTRE_MAX_MS, 'entre la nota de voz y el enlace');
          await enviarTexto(sock, jidVoz, 'Catálogo completo con modelos, medidas y precios: https://fabricadepeluchesmundodisney.com/peluches');
          await maybeSendDocuments(sock, jidVoz, ['catalogo'], true);
          return true;
        }
        // Si la nota de voz de ubicacion no salio, la ciudad va en texto desde la variable UBICACION.
        if (intencion === 'ubicacion' && !enviada) {
          await pausaHumana(RITMO_ENTRE_MIN_MS, RITMO_ENTRE_MAX_MS, 'entre la nota de voz y el texto');
          await enviarTexto(sock, jidVoz, 'Estamos en ' + ubicacionTexto() + '. Hacemos envíos a todo el país.');
          return true;
        }
        if (enviada) return true;
      }
      const candidatos = this.getRules()
        .filter(rule => rule.enabled !== false)
        .map((rule, orden) => ({ rule, orden, puntaje: scoreRule(entrada, rule) }))
        .filter(x => x.puntaje > 0);
      if (candidatos.length === 0) {
        console.log('[sin_respuesta] ningun flujo coincidio | texto', recorte(text, 140));
        // Ningun flujo coincide: se responde igual, con un texto de cortesia (ya no hace falta el truco de letras sueltas).
        const fallback = envValue(
          'FALLBACK_RESPONSE',
          'Perdona, esa no te la sé responder con exactitud y prefiero no darte un dato equivocado. ¿Quieres que te pase con una persona del equipo?'
        );
        await pausaHumana(RITMO_ANTES_MIN_MS, RITMO_ANTES_MAX_MS, 'antes de responder el fallback');
        await enviarTexto(sock, msg.key.remoteJid!, personalize(fallback, msg.pushName));
        return true;
      }
      const temas = candidatos.filter(x => !esSaludo(x.rule.trigger));
      const base = temas.length > 0 ? temas : candidatos;
      // Solo los temas que empatan arriba: evita mezclar precios con pagos por una palabra suelta.
      const maximo = Math.max(...base.map(x => x.puntaje));
      const elegidos = base.filter(x => x.puntaje >= maximo * 0.7).sort((a, b) => a.orden - b.orden);
      const jid = msg.key.remoteJid!;
      const vistos = new Set<string>();
      const partes: string[] = [];
      for (const x of elegidos) {
        const respuesta = personalize(x.rule.response, msg.pushName);
        if (vistos.has(respuesta)) continue;
        vistos.add(respuesta);
        partes.push(respuesta);
      }
      const reply = partes.join('\n\n');
        // Voz sintetica apagada por defecto: la voz del bot son las notas pregrabadas (VOZ_SINTETICA=on la revive).
        if (viaVoice && envFlag('VOZ_SINTETICA', false) && await trySendVoice(sock, jid, reply)) return true;
        // Momentos de voz pregrabada: saludo, catalogo, humano; el resto lleva "espera" antes y "cierre" despues.
        const disparos = elegidos.map(x => String(x.rule.trigger).trim().toLowerCase());
        const soloSaludo = temas.length === 0;
        const esCatalogo = disparos.some(t => ['catalogo', 'catálogo', 'catalogos', 'catálogos'].includes(t));
        const esHumano = disparos.some(t => ['con una persona', 'hablar con alguien', 'asesor', 'humano'].includes(t));
        const human = humanizeEnabled();
        if (human) {
          // Reacción ocasional al mensaje recibido. Si algo falla, se ignora y se responde igual.
          try {
            if (!msg.key.fromMe && Math.random() < REACT_PROBABILITY) {
              await sleep(REACT_MIN_DELAY_MS + Math.random() * (REACT_MAX_DELAY_MS - REACT_MIN_DELAY_MS));
              const emoji = REACT_EMOJIS[Math.floor(Math.random() * REACT_EMOJIS.length)];
              await sock.sendMessage(jid, { react: { text: emoji, key: msg.key } });
            }
          } catch { /* la reacción nunca debe impedir la respuesta */ }
        }
        // Se ve "grabando audio" mientras se prepara la respuesta.
        await presencia(sock, jid, 'recording');
        // La espera crece con el largo de la respuesta, con un piso y un techo.
        if (human) await sleep(typingDelayMs(reply.length));
        else await pausaHumana(RITMO_ANTES_MIN_MS, RITMO_ANTES_MAX_MS, 'antes de responder');
        if (soloSaludo) {
          await enviarVoz(sock, jid, VOZ_SALUDO);
        } else if (esHumano) {
          await enviarVoz(sock, jid, VOZ_HUMANO);
        } else if (esCatalogo) {
          await enviarVoz(sock, jid, VOZ_CATALOGO);
        } else {
          await enviarVoz(sock, jid, VOZ_ESPERA);
        }
        await pausaHumana(RITMO_ENTRE_MIN_MS, RITMO_ENTRE_MAX_MS, 'entre la nota de voz y el texto');
        await enviarTexto(sock, jid, reply);
        await maybeSendDocuments(sock, jid, elegidos.map(x => x.rule.trigger));
        if (!soloSaludo && !esHumano) {
          await pausaHumana(RITMO_ENTRE_MIN_MS, RITMO_ENTRE_MAX_MS, 'antes de la nota de cierre');
          await enviarVoz(sock, jid, VOZ_CIERRE);
        }
      return true;
    });
  }
}

const SALUDOS = new Set(['hola', 'holaa', 'buenas', 'buenos', 'buen dia', 'saludos', 'hey', 'buenas tardes', 'buenas noches']);

function normalizeText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function esSaludo(trigger: string): boolean {
  return SALUDOS.has(normalizeText(trigger));
}

// Palabras vacias: no deciden por si solas si un flujo responde.
const VACIAS = new Set(['de', 'del', 'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'o', 'a', 'e', 'i', 'en', 'con', 'por', 'para', 'que', 'mi', 'tu', 'su', 'al']);

// Puntaje: cuenta solo si TODAS las palabras con contenido del disparador aparecen
// como palabra completa, o si el disparador entero (3+ letras) aparece tal cual.
// Asi "formas de pago" no responde a un mensaje que solo dice "de".
function scoreRule(entrada: string, rule: FlowRule): number {
  const trigger = normalizeText(rule.trigger);
  if (!trigger) return 0;
  if (rule.exact) return entrada === trigger ? 1000 + trigger.length : 0;
  const palabras = trigger.split(' ').filter(p => p && !VACIAS.has(p));
  const completo = trigger.length >= 3 && entrada.includes(trigger) ? trigger.length : 0;
  if (palabras.length === 0) return completo > 0 ? 20 + completo : 0;
  let presentes = 0;
  for (const palabra of palabras) {
    const escapada = palabra.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(^|[^a-z0-9])' + escapada + '([^a-z0-9]|$)').test(entrada)) presentes += 1;
  }
  if (presentes === palabras.length) return 20 + presentes * 10 + completo;
  return completo > 0 ? 10 + completo : 0;
}

// Texto de apoyo: un envio de texto no debe tumbar la respuesta si WhatsApp devuelve error.
async function enviarTexto(sock: WASocket, jid: string, texto: string): Promise<void> {
  await presencia(sock, jid, 'composing');
  try {
    await sock.sendMessage(jid, { text: texto });
  } catch (error) {
    console.error('[texto] no pude enviar el mensaje:', error instanceof Error ? error.message : error);
  } finally {
    await presencia(sock, jid, 'paused');
  }
}

// Ciudad y estado de la empresa: se cambia con la variable UBICACION, no se escribe en el codigo.
function ubicacionTexto(): string {
  return (process.env.UBICACION ?? 'Rubio, estado Táchira').trim();
}

// Envio de documentos con nombre y tipo. Apagado por defecto: solo funciona con
// CATALOGO_DOCS en on/true/1/si, para no cambiar el comportamiento de ningun flujo.
function documentosHabilitados(): boolean {
  const valor = (process.env.CATALOGO_DOCS ?? 'off').trim().toLowerCase();
  return ['on', 'true', '1', 'si', 'sí'].includes(valor);
}

async function maybeSendDocuments(sock: WASocket, jid: string, triggers: string[], forzar = false): Promise<void> {
  // forzar: el catalogo se manda siempre que lo pidan, sin depender de CATALOGO_DOCS.
  if (!forzar && !documentosHabilitados()) return;
  if (!triggers.some(t => ['catalogo', 'catálogo'].includes(t.toLowerCase()))) return;
  const documentos = [
    { ruta: process.env.CATALOGO_PELUCHES_PATH ?? path.join(carpetaAssets(), 'catalogos', 'catalogo-peluches.pdf'), nombre: 'Catalogo-Peluches-2026.pdf' },
    { ruta: process.env.CATALOGO_COJINES_PATH ?? path.join(carpetaAssets(), 'catalogos', 'catalogo-cojines.pdf'), nombre: 'Catalogo-Cojines-2026.pdf' }
  ];
  let primero = true;
  for (const documento of documentos) {
    try {
      // El PDF pesa y tarda: se deja un respiro mas largo antes del primero y uno corto entre los dos.
      await pausaHumana(
        primero ? RITMO_DOC_MIN_MS : RITMO_PARTE_MIN_MS,
        primero ? RITMO_DOC_MAX_MS : RITMO_PARTE_MAX_MS,
        'antes de enviar ' + documento.nombre
      );
      primero = false;
      await presencia(sock, jid, 'composing');
      const { readFile } = await import('node:fs/promises');
      const datos = await readFile(documento.ruta);
      await sock.sendMessage(jid, { document: datos, mimetype: 'application/pdf', fileName: documento.nombre });
      console.log('[docs] enviado', documento.nombre, datos.length, 'bytes');
    } catch (error) {
      console.error('[docs] No pude enviar', documento.ruta, error instanceof Error ? error.message : error);
    } finally {
      await presencia(sock, jid, 'paused');
    }
  }
}

// --- Notas de voz pregrabadas con la voz del dueno (assets/voces) ---
// Se mandan como nota de voz en los momentos fijos; el contenido variable va en texto.
// Se apagan con VOCES_PREGRAADAS=off.
const VOZ_SALUDO = 'saludo';
const VOZ_ESPERA = 'espera';
const VOZ_CATALOGO = 'catalogo';
const VOZ_CIERRE = 'cierre';
const VOZ_HUMANO = 'humano';

function vocesHabilitadas(): boolean {
  return envFlag('VOCES_PREGRAADAS', true);
}

function carpetaAssets(): string {
  return process.env.ASSETS_DIR ?? path.join(process.env.DATA_DIR ?? './data', 'assets');
}

function rutaVoz(nombre: string): string {
  return path.join(process.env.VOCES_DIR ?? path.join(carpetaAssets(), 'voces'), nombre + '.ogg');
}

async function enviarVoz(sock: WASocket, jid: string, nombre: string): Promise<boolean> {
  if (!vocesHabilitadas()) return false;
  try {
    const datos = await readFile(rutaVoz(nombre));
    await sock.sendMessage(jid, { audio: datos, mimetype: 'audio/ogg; codecs=opus', ptt: true });
    return true;
  } catch (error) {
    console.error('[voz] No pude enviar la nota pregrabada', nombre, error instanceof Error ? error.message : error);
    return false;
  }
}

// Los catalogos y las voces viven en un repositorio aparte (repo de archivos del negocio).
// Al arrancar se descargan una vez al disco del bot y de ahi se mandan, asi el envio no
// depende de que la descarga funcione en el momento en que el cliente escribe.
const ASSETS_BASE = (process.env.ASSETS_BASE_URL ?? 'https://raw.githubusercontent.com/rennyardiladev/fabrica-peluches-assets/main').replace(/\/+$/, '');

async function descargarSiFalta(ruta: string, url: string): Promise<boolean> {
  try {
    const info = await stat(ruta);
    if (info.size > 0) return true;
  } catch { /* no esta: se descarga */ }
  // El repo de archivos guarda todo en base64 (.b64); si no existe, se intenta el binario.
  try {
    const respuesta = await fetch(url + '.b64');
    if (respuesta.ok) {
      const texto = (await respuesta.text()).trim();
      const datos = Buffer.from(texto, 'base64');
      if (datos.length > 0) {
        await mkdir(path.dirname(ruta), { recursive: true });
        await writeFile(ruta, datos);
        return true;
      }
    }
  } catch { /* sin .b64: se intenta el binario */ }
  // Los PDF grandes van partidos: <nombre>.part01.b64, part02.b64, ...
  try {
    let acumulado = '';
    for (let i = 1; i <= 60; i += 1) {
      const respuesta = await fetch(url + '.part' + String(i).padStart(2, '0') + '.b64');
      if (!respuesta.ok) break;
      acumulado += (await respuesta.text()).replace(/\s+$/, '');
    }
    if (acumulado) {
      const datos = Buffer.from(acumulado, 'base64');
      if (datos.length > 0) {
        await mkdir(path.dirname(ruta), { recursive: true });
        await writeFile(ruta, datos);
        return true;
      }
    }
  } catch { /* sin partes: se intenta el binario */ }
  try {
    const respuesta = await fetch(url);
    if (!respuesta.ok) throw new Error('HTTP ' + respuesta.status);
    const datos = Buffer.from(await respuesta.arrayBuffer());
    await mkdir(path.dirname(ruta), { recursive: true });
    await writeFile(ruta, datos);
    return true;
  } catch (error) {
    console.error('[archivos] No pude descargar', url, error instanceof Error ? error.message : error);
    return false;
  }
}

/** Descarga catalogos y notas de voz si faltan y deja el resultado en el log. */
async function prepararArchivos(): Promise<void> {
  const tareas: Array<[string, string]> = [
    [process.env.CATALOGO_PELUCHES_PATH ?? path.join(carpetaAssets(), 'catalogos', 'catalogo-peluches.pdf'), ASSETS_BASE + '/catalogo-peluches.pdf'],
    [process.env.CATALOGO_COJINES_PATH ?? path.join(carpetaAssets(), 'catalogos', 'catalogo-cojines.pdf'), ASSETS_BASE + '/catalogo-cojines.pdf'],
    [rutaVoz(VOZ_SALUDO), ASSETS_BASE + '/saludo.ogg'],
    [rutaVoz(VOZ_ESPERA), ASSETS_BASE + '/espera.ogg'],
    [rutaVoz(VOZ_CATALOGO), ASSETS_BASE + '/catalogo.ogg'],
    [rutaVoz(VOZ_CIERRE), ASSETS_BASE + '/cierre.ogg'],
    [rutaVoz(VOZ_HUMANO), ASSETS_BASE + '/humano.ogg']
  ];
  for (const [ruta, url] of tareas) {
    const bien = await descargarSiFalta(ruta, url);
    if (!bien) { console.log('[archivos] FALTA', ruta); continue; }
    try {
      const info = await stat(ruta);
      console.log('[archivos] ok', ruta, info.size);
    } catch { /* ignorar */ }
  }
}
