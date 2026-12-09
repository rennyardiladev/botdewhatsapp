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

export class FlowManager implements Plugin {
  name = 'FlowManager';

  constructor(private readonly getRules: () => FlowRule[]) {}

  setup(bot: BotCore): void {
    bot.onMessage(async (sock, msg, helpers) => {
      const text = helpers.getText().trim();
      if (!text) return false;

      if (text.toLowerCase() === '!ayuda') {
        await sock.sendMessage(msg.key.remoteJid!, {
          text: '🤖 *Menú de ayuda*\n\n!ayuda - Ver comandos\nEscribe tu consulta para recibir atención.'
        });
        return true;
      }

      for (const rule of this.getRules()) {
        if (rule.enabled === false) continue;
        const input = text.toLocaleLowerCase();
        const trigger = rule.trigger.toLocaleLowerCase();
        const matched = rule.exact ? input === trigger : input.includes(trigger);
        if (!matched) continue;
        const jid = msg.key.remoteJid!;
        const reply = personalize(rule.response, msg.pushName);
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
        return true;
      }
      return false;
    });
  }
}
