import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

// --- Neurona de intencion: clasifica la pregunta y responde con la nota de voz de esa intencion ---
const REGLAS_INTENCION: Array<{ id: string; claves: string[] }> = [
  { id: 'mayoreo', claves: ['mayoreo', 'mayorista', 'al por mayor', 'por mayor'] },
  { id: 'pedido_minimo', claves: ['pedido minimo', 'minimo de compra', 'cuanto es el minimo'] },
  { id: 'precio_40', claves: ['de 40', '40 cm', '40 centimetros', 'cuarenta'] },
  { id: 'precio_60', claves: ['de 60', '60 cm', '60 centimetros', 'sesenta'] },
  { id: 'precio_100', claves: ['de 100', '100 cm', '100 centimetros', 'un metro', 'cien'] },
  { id: 'sin_relleno', claves: ['sin relleno', 'relleno', 'vacio'] },
  { id: 'cojines_corazon', claves: ['cojin de corazon', 'cojines de corazon', 'corazon', 'corazones'] },
  { id: 'cervicales', claves: ['cervical', 'cervicales'] },
  { id: 'latas', claves: ['lata', 'latas'] },
  { id: 'llaveros', claves: ['llavero', 'llaveros'] },
  { id: 'cuadrados', claves: ['cuadrado', 'cuadrados'] },
  { id: 'gatos', claves: ['gato', 'gatos', 'milo', 'mimi'] },
  { id: 'perros', claves: ['perro', 'perros', 'max', 'kira', 'orejon', 'orejones'] },
  { id: 'osos', claves: ['oso', 'osos', 'sam', 'mia'] },
  { id: 'conejos', claves: ['conejo', 'conejos', 'dodo', 'buny'] },
  { id: 'dragones', claves: ['dragon', 'dragones', 'drako', 'drini'] },
  { id: 'jirafas', claves: ['jirafa', 'jirafas', 'gino', 'jira'] },
  { id: 'ovejas', claves: ['oveja', 'ovejas', 'kimi', 'nube'] },
  { id: 'granja_monos', claves: ['vaca', 'toro', 'mono', 'monos', 'mura', 'roco', 'bubu', 'lala', 'granja'] },
  { id: 'futbol', claves: ['futbol', 'barcelona', 'real madrid', 'equipo de futbol'] },
  { id: 'modelos_peluches', claves: ['modelos', 'que modelos', 'cuales modelos', 'tipos de peluche', 'que peluches tienen'] },
  { id: 'precios_general', claves: ['precio', 'precios', 'cuanto vale', 'cuanto cuesta', 'cuanto sale', 'vale', 'cuesta', 'tarifa'] },
  { id: 'pago_bolivares', claves: ['bolivares', 'bolivar', 'bs'] },
  { id: 'pago_dolares', claves: ['dolares', 'dolar', 'zelle', 'binance', 'efectivo'] },
  { id: 'pagos', claves: ['pago', 'pagos', 'pagar', 'como pago', 'forma de pago', 'formas de pago'] },
  { id: 'factura_iva', claves: ['factura', 'iva'] },
  { id: 'envios', claves: ['envio', 'envios', 'envias', 'mrw', 'servientrega', 'interrapidisimo', 'domicilio', 'llega a', 'mandan a', 'costo del envio'] },
  { id: 'ubicacion', claves: ['ubicacion', 'ubicados', 'donde quedan', 'donde estan', 'direccion', 'donde los hacen'] },
  { id: 'pedido', claves: ['pedido', 'pedir', 'comprar', 'ordenar', 'como compro', 'quiero uno'] },
  { id: 'personalizado', claves: ['personalizado', 'personalizados', 'con logo', 'con nombre', 'a la medida'] },
  { id: 'material', claves: ['material', 'tela', 'fibra siliconada', 'de que estan hechos'] },
  { id: 'lavado', claves: ['lavar', 'lavado', 'lavo', 'lavan', 'se lava', 'lavadora', 'limpiar'] },
  { id: 'garantia', claves: ['garantia', 'defecto', 'reclamo', 'me lo cambian'] },
  { id: 'fabrica', claves: ['fabrica', 'fabricantes', 'revendedor', 'revendedores', 'donde los fabrican'] },
  { id: 'redes', claves: ['instagram', 'facebook', 'redes', 'pagina web', 'la pagina'] },
  { id: 'catalogo_link', claves: ['catalogo', 'catalogos'] },
  { id: 'gracias', claves: ['gracias', 'gracia'] },
  { id: 'humano', claves: ['persona', 'asesor', 'humano', 'hablar con alguien', 'agente', 'atencion al cliente'] },
  { id: 'saludo2', claves: ['hola', 'buenas', 'buenos dias', 'buenas tardes', 'buenas noches', 'saludos', 'hey', 'que tal'] }
];

/** Devuelve el id de la intencion que corresponde a la pregunta, o null si no cae en ninguna. */
export function clasificarIntencion(entrada: string): string | null {
  for (const regla of REGLAS_INTENCION) {
    for (const clave of regla.claves) {
      const c = normalizeText(clave);
      if (!c) continue;
      const escapada = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp('(^|[^a-z0-9])' + escapada + '([^a-z0-9]|$)').test(entrada)) return regla.id;
    }
  }
  return null;
}

function carpetaIntenciones(): string {
  return path.join(carpetaAssets(), 'intenciones');
}

/** Manda la nota de voz de una intencion. Devuelve false si no se pudo. */
async function enviarVozIntencion(sock: WASocket, jid: string, id: string): Promise<boolean> {
  if (!vocesHabilitadas()) return false;
  try {
    const datos = await readFile(path.join(carpetaIntenciones(), id + '.ogg'));
    await sock.sendMessage(jid, { audio: datos, mimetype: 'audio/ogg; codecs=opus', ptt: true });
    return true;
  } catch (error) {
    console.error('[voz] No pude enviar la intencion', id, error instanceof Error ? error.message : error);
    return false;
  }
}

/** Baja las 39 intenciones (base64 partido en trozos) y las deja como .ogg en el disco del bot. */
async function prepararIntenciones(): Promise<void> {
  const dir = carpetaIntenciones();
  try {
    const info = await stat(path.join(dir, 'listo.txt'));
    if (info.size > 0) {
      console.log('[archivos] intenciones ya en disco');
      return;
    }
  } catch { /* hay que bajarlas */ }
  let texto = '';
  for (let i = 1; i <= 30; i += 1) {
    try {
      const respuesta = await fetch(ASSETS_BASE + '/intenciones.part' + i + '.txt');
      if (!respuesta.ok) break;
      texto += (await respuesta.text()).replace(/\s+$/, '');
    } catch {
      break;
    }
  }
  if (!texto) {
    console.log('[archivos] FALTA intenciones');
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
  for (const [id, b64] of Object.entries(mapa)) {
    const datos = Buffer.from(b64, 'base64');
    if (datos.length === 0) continue;
    const ruta = path.join(dir, id + '.ogg');
    await writeFile(ruta, datos);
    console.log('[archivos] ok', ruta, datos.length);
    cuantas += 1;
  }
  await writeFile(path.join(dir, 'listo.txt'), String(cuantas));
  console.log('[archivos] intenciones listas', cuantas);
}

export class FlowManager implements Plugin {
  name = 'FlowManager';

  constructor(private readonly getRules: () => FlowRule[]) {}

  setup(bot: BotCore): void {
    void prepararArchivos();
    void prepararIntenciones();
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
      const intencion = clasificarIntencion(entrada);
      if (intencion) {
        const jidVoz = msg.key.remoteJid!;
        try { await sock.sendPresenceUpdate('recording', jidVoz); } catch { /* ignorar */ }
        if (humanizeEnabled()) await sleep(MIN_DELAY_MS);
        const enviada = await enviarVozIntencion(sock, jidVoz, intencion);
        try { await sock.sendPresenceUpdate('paused', jidVoz); } catch { /* ignorar */ }
        if (enviada) {
          if (intencion === 'catalogo_link') {
            await sock.sendMessage(jidVoz, {
              text: 'Catálogo completo con modelos, medidas y precios: https://fabricadepeluchesmundodisney.com/peluches'
            });
            await maybeSendDocuments(sock, jidVoz, ['catalogo']);
          }
          return true;
        }
      }
      const candidatos = this.getRules()
        .filter(rule => rule.enabled !== false)
        .map((rule, orden) => ({ rule, orden, puntaje: scoreRule(entrada, rule) }))
        .filter(x => x.puntaje > 0);
      if (candidatos.length === 0) {
        // Ningun flujo coincide: se responde igual, con un texto de cortesia (ya no hace falta el truco de letras sueltas).
        const fallback = envValue(
          'FALLBACK_RESPONSE',
          'Perdona, esa no te la sé responder con exactitud y prefiero no darte un dato equivocado. ¿Quieres que te pase con una persona del equipo?'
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
        try { await sock.sendPresenceUpdate('recording', jid); } catch { /* ignorar */ }
        if (human) await sleep(typingDelayMs(reply.length));
        if (soloSaludo) {
          await enviarVoz(sock, jid, VOZ_SALUDO);
        } else if (esHumano) {
          await enviarVoz(sock, jid, VOZ_HUMANO);
        } else if (esCatalogo) {
          await enviarVoz(sock, jid, VOZ_CATALOGO);
        } else {
          await enviarVoz(sock, jid, VOZ_ESPERA);
        }
        try {
          await sock.sendMessage(jid, { text: reply });
        } finally {
          try { await sock.sendPresenceUpdate('paused', jid); } catch { /* ignorar */ }
        }
        await maybeSendDocuments(sock, jid, elegidos.map(x => x.rule.trigger));
        if (!soloSaludo && !esHumano) await enviarVoz(sock, jid, VOZ_CIERRE);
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
    { ruta: process.env.CATALOGO_PELUCHES_PATH ?? path.join(carpetaAssets(), 'catalogos', 'catalogo-peluches.pdf'), nombre: 'Catalogo-Peluches-2026.pdf' },
    { ruta: process.env.CATALOGO_COJINES_PATH ?? path.join(carpetaAssets(), 'catalogos', 'catalogo-cojines.pdf'), nombre: 'Catalogo-Cojines-2026.pdf' }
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
