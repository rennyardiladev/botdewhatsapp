import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
      console.log(`[voz] Audio transcrito en local (${local.length} caracteres)`);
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
    console.log(`[voz] Audio transcrito (${out.length} caracteres)`);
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

export class FlowManager implements Plugin {
  name = 'FlowManager';

  constructor(private readonly getRules: () => FlowRule[]) {}

  setup(bot: BotCore): void {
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
      const candidatos = this.getRules()
        .filter(rule => rule.enabled !== false)
        .map((rule, orden) => ({ rule, orden, puntaje: scoreRule(entrada, rule) }))
        .filter(x => x.puntaje > 0);
      if (candidatos.length === 0) {
        // Ningun flujo coincide: se responde igual, con un texto de cortesia (ya no hace falta el truco de letras sueltas).
        const fallback = envValue(
          'FALLBACK_RESPONSE',
          'Gracias por escribir a Fábrica de Peluches Mundo Disney 🧸 Cuéntame qué producto te interesa y te paso precios y catálogo.'
        );
        await sock.sendMessage(msg.key.remoteJid!, { text: personalize(fallback, msg.pushName) });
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
        if (viaVoice && voiceRepliesEnabled() && await trySendVoice(sock, jid, reply)) return true;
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
          // Indicador "escribiendo..." y espera proporcional al largo del texto.
          try { await sock.sendPresenceUpdate('composing', jid); } catch { /* ignorar */ }
          await sleep(typingDelayMs(reply.length));
        }
        try {
          await sock.sendMessage(jid, { text: reply });
        } finally {
          if (human) { try { await sock.sendPresenceUpdate('paused', jid); } catch { /* ignorar */ } }
        }
      await maybeSendDocuments(sock, jid, elegidos.map(x => x.rule.trigger));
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

// Envio de documentos con nombre y tipo. Apagado por defecto: solo funciona con
// CATALOGO_DOCS en on/true/1/si, para no cambiar el comportamiento de ningun flujo.
function documentosHabilitados(): boolean {
  const valor = (process.env.CATALOGO_DOCS ?? 'off').trim().toLowerCase();
  return ['on', 'true', '1', 'si', 'sí'].includes(valor);
}

async function maybeSendDocuments(sock: WASocket, jid: string, triggers: string[]): Promise<void> {
  if (!documentosHabilitados()) return;
  if (!triggers.some(t => ['catalogo', 'catálogo'].includes(t.toLowerCase()))) return;
  const documentos = [
    { ruta: process.env.CATALOGO_PELUCHES_PATH ?? '/data/catalogos/catalogo-peluches.pdf', nombre: 'Catalogo-Peluches-2026.pdf' },
    { ruta: process.env.CATALOGO_COJINES_PATH ?? '/data/catalogos/catalogo-cojines.pdf', nombre: 'Catalogo-Cojines-2026.pdf' }
  ];
  for (const documento of documentos) {
    try {
      const { readFile } = await import('node:fs/promises');
      const datos = await readFile(documento.ruta);
      await sock.sendMessage(jid, { document: datos, mimetype: 'application/pdf', fileName: documento.nombre });
    } catch (error) {
      console.error('[docs] No pude enviar', documento.ruta, error instanceof Error ? error.message : error);
    }
  }
}
