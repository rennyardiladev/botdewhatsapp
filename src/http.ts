import express, {
  type Request,
  type Response,
  type NextFunction
} from 'express';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { TenantManager } from './core/TenantManager.js';
import type { Database } from './database/Database.js';
import { TenantQueue } from './core/TenantQueue.js';

import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { nodewhisper } from 'nodejs-whisper';

// Estado real del motor de voz local. No se inventa: se mide.
let ultimoErrorMotor: string | null = null;

/** Ruta del binario que compila nodejs-whisper la primera vez que transcribe. */
export function rutaWhisperCli(): string {
  return path.join(
    process.cwd(),
    'node_modules',
    'nodejs-whisper',
    'cpp',
    'whisper.cpp',
    'build',
    'bin',
    'whisper-cli'
  );
}

export function existeWhisperCli(): boolean {
  try {
    return existsSync(rutaWhisperCli());
  } catch {
    return false;
  }
}

/** WAV de silencio: sirve para forzar la compilacion sin depender de un audio real. */
function wavSilencio(segundos = 1): Buffer {
  const sr = 16000;
  const muestras = sr * segundos;
  const buf = Buffer.alloc(44 + muestras * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + muestras * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(muestras * 2, 40);
  return buf;
}

/**
 * Compila whisper.cpp al arrancar, en segundo plano, para que el primer audio
 * de un cliente no tenga que esperar la compilacion. Nunca lanza: si falla,
 * el bot sigue contestando en texto.
 */
export async function calientaWhisper(): Promise<void> {
  if (existeWhisperCli()) return;
  try {
    const modelo = process.env.WHISPER_MODEL ?? 'tiny';
    const dir = await mkdtemp(path.join(tmpdir(), 'voz-cal-'));
    const file = path.join(dir, 'silencio.wav');
    await writeFile(file, wavSilencio(1));
    await nodewhisper(file, {
      modelName: modelo,
      autoDownloadModelName: modelo,
      removeWavFileAfterTranscription: true,
      withCuda: false,
      whisperOptions: {
        language: 'es',
        translateToEnglish: false,
        wordTimestamps: false,
        splitOnWord: false
      }
    });
    ultimoErrorMotor = null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // El silencio no produce texto: eso no es un fallo del motor.
    ultimoErrorMotor = /produced no output/i.test(msg) ? null : msg;
  }
}

void calientaWhisper();

export function createHttpApp(options: {
  tenantManager: TenantManager;
  db: Database;
  apiToken: string;
  queue: TenantQueue;
}) {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  // Carpeta public relativa a este archivo compilado.
  // Compatible con proyectos TypeScript que compilan a dist.
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);

  // Si este archivo se compila a dist/http/app.js y public
  // está en la raíz del proyecto, ajusta esta ruta a tu estructura.
  app.use(express.static(path.resolve(process.cwd(), 'public')));

  // Estado de las respuestas en voz, para diagnosticar sin mirar los logs.
  const flag = (name: string, fallback: boolean): boolean => {
    const v = (process.env[name] ?? '').trim().toLowerCase();
    if (!v) return fallback;
    return !['off', 'false', '0', 'no'].includes(v);
  };
  const hasFfmpeg = (() => {
    let cached: boolean | null = null;
    return () => {
      if (cached === null) {
        try { cached = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0; }
        catch { cached = false; }
      }
      return cached;
    };
  })();

  // Comprobar que el servidor está vivo.
  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      uptimeSeconds: process.uptime(),
      voz: {
        respuestasEnVoz: flag('VOICE_REPLIES', false),
        transcripcion: flag('TRANSCRIBE_AUDIO', true),
        motorTranscripcion: (process.env.GROQ_API_KEY ?? '').trim() ? 'groq' : 'whisper-local',
        vozClonada: !!((process.env.CLONE_TTS_URL ?? '').trim()),
        ffmpeg: hasFfmpeg(),
        motorListo: existeWhisperCli(),
        ultimoErrorMotor
      }
    });
  });

  // Prueba de transcripción: recibe el audio crudo y devuelve el texto, el tiempo y la RAM.
  app.post('/api/tenants/:id/transcribe', async (req: Request, res: Response) => {
    const started = Date.now();
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const audio = Buffer.concat(chunks);
      if (audio.length === 0) {
        res.status(400).json({ ok: false, error: 'sin audio' });
        return;
      }
      const { transcribeAudioBuffer } = await import('./core/FlowManager.js');
      const text = await transcribeAudioBuffer(audio, req.header('content-type') || 'audio/ogg');
      res.json({
        ok: text.length > 0,
        text,
        ms: Date.now() - started,
        bytes: audio.length,
        rssMb: Math.round(process.memoryUsage().rss / 1048576)
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Autenticación para todas las rutas /api.
  app.use(
    '/api',
    (req: Request, res: Response, next: NextFunction) => {
      const auth = req.header('authorization') ?? '';
      const token = auth.startsWith('Bearer ')
        ? auth.slice(7)
        : '';

      if (
        !options.apiToken ||
        options.apiToken === 'replace-with-a-long-random-secret'
      ) {
        res.status(503).json({
          error: 'Configura API_TOKEN en .env antes de usar la API'
        });
        return;
      }

      const provided = Buffer.from(token);
      const expected = Buffer.from(options.apiToken);

      if (
        provided.length !== expected.length ||
        !provided.equals(expected)
      ) {
        res.status(401).json({ error: 'No autorizado' });
        return;
      }

      next();
    }
  );

  // Listar instancias.
  app.get('/api/tenants', (_req, res) => {
    res.json({
      tenants: options.tenantManager.listTenants()
    });
  });

  // Crear una instancia.
  app.post('/api/tenants', (req, res) => {
    const body = req.body as {
      id?: unknown;
      name?: unknown;
      config?: unknown;
    };

    if (
      typeof body.id !== 'string' ||
      typeof body.name !== 'string' ||
      !body.id.trim() ||
      !body.name.trim()
    ) {
      res.status(400).json({
        error: 'Se requieren id y name como texto no vacío'
      });
      return;
    }

    try {
      const config =
        body.config &&
        typeof body.config === 'object' &&
        !Array.isArray(body.config)
          ? body.config as never
          : {};

      const tenant = options.tenantManager.createTenant({
        id: body.id.trim(),
        name: body.name.trim(),
        config
      });

      res.status(201).json({ tenant });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error
          ? error.message
          : 'Error creando tenant'
      });
    }
  });

   // Consultar el estado de una instancia.
  app.get('/api/tenants/:id/status', (req, res) => {
    const status = options.tenantManager.getStatus(req.params.id);

    if (!status) {
      res.status(404).json({
        error: 'Tenant no encontrado'
      });
      return;
    }

    res.json(status);
  });

  // Listar flujos de una instancia.
  app.get('/api/tenants/:id/flows', (req, res) => {
    const flows = options.tenantManager.listFlows(req.params.id);
    if (!flows) {
      res.status(404).json({ error: 'Tenant no encontrado' });
      return;
    }
    res.json({ flows });
  });

  // Crear un flujo.
  app.post('/api/tenants/:id/flows', (req, res) => {
    const body = req.body as { trigger?: unknown; response?: unknown; exact?: unknown; enabled?: unknown };
    if (typeof body.trigger !== 'string' || !body.trigger.trim() ||
        typeof body.response !== 'string' || !body.response.trim()) {
      res.status(400).json({ error: 'trigger y response son obligatorios' });
      return;
    }
    try {
      const flow = options.tenantManager.createFlow(req.params.id, {
        trigger: body.trigger.trim(),
        response: body.response.trim(),
        exact: body.exact === true,
        enabled: body.enabled !== false
      });
      res.status(201).json({ flow });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Error creando flujo'
      });
    }
  });

  // Actualizar un flujo.
  app.patch('/api/tenants/:id/flows/:flowId', (req, res) => {
    const body = req.body as { trigger?: unknown; response?: unknown; exact?: unknown; enabled?: unknown };
    const flowId = Number(req.params.flowId);
    if (!Number.isInteger(flowId) || flowId <= 0) {
      res.status(400).json({ error: 'ID de flujo inválido' });
      return;
    }
    try {
      const ok = options.tenantManager.updateFlow(req.params.id, flowId, {
        trigger: typeof body.trigger === 'string' ? body.trigger.trim() : undefined,
        response: typeof body.response === 'string' ? body.response.trim() : undefined,
        exact: body.exact === true || body.exact === false ? body.exact : undefined,
        enabled: body.enabled === true || body.enabled === false ? body.enabled : undefined
      });
      if (!ok) {
        res.status(404).json({ error: 'Flujo no encontrado' });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Error actualizando flujo'
      });
    }
  });

  // Eliminar un flujo.
  app.delete('/api/tenants/:id/flows/:flowId', (req, res) => {
    const flowId = Number(req.params.flowId);
    if (!Number.isInteger(flowId) || flowId <= 0) {
      res.status(400).json({ error: 'ID de flujo inválido' });
      return;
    }
    try {
      const ok = options.tenantManager.deleteFlow(req.params.id, flowId);
      if (!ok) {
        res.status(404).json({ error: 'Flujo no encontrado' });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Error eliminando flujo'
      });
    }
  });

  // Iniciar una instancia.
  app.post('/api/tenants/:id/start', async (req, res, next) => {
    try {
      await options.tenantManager.startTenant(req.params.id);

      res.json({
        ok: true,
        status: options.tenantManager.getStatus(req.params.id)
      });
    } catch (error) {
      if (error instanceof Error) {
        res.status(400).json({ error: error.message });
      } else {
        next(error);
      }
    }
  });

  // Detener una instancia.
  app.post('/api/tenants/:id/stop', async (req, res, next) => {
    try {
      await options.tenantManager.stopTenant(req.params.id);

      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  // Eliminar una instancia.
  app.delete('/api/tenants/:id', async (req, res, next) => {
    try {
      const deleted = await options.tenantManager.deleteTenant(
        req.params.id
      );

      if (!deleted) {
        res.status(404).json({
          error: 'Tenant no encontrado'
        });
        return;
      }

      res.json({
        ok: true,
        note: 'Los archivos de sesión se conservan por seguridad.'
      });
    } catch (error) {
      next(error);
    }
  });

  // Consultar mensajes recientes.
  app.get('/api/tenants/:id/messages', (req, res, next) => {
    try {
      if (!options.tenantManager.getTenant(req.params.id)) {
        res.status(404).json({
          error: 'Tenant no encontrado'
        });
        return;
      }

      const requestedLimit = Number(req.query.limit ?? 50);

      if (
        !Number.isInteger(requestedLimit) ||
        requestedLimit < 1
      ) {
        res.status(400).json({
          error: 'limit debe ser un entero positivo'
        });
        return;
      }

      const limit = Math.min(requestedLimit, 200);

      res.json({
        messages: options.db.getRecentMessages(
          req.params.id,
          limit
        )
      });
    } catch (error) {
      next(error);
    }
  });

  // Métricas del servidor.
  app.get('/api/metrics', (_req, res) => {
    const memory = process.memoryUsage();
    const tenants = options.tenantManager.listTenants();

    res.json({
      uptimeSeconds: process.uptime(),
      tenantCount: tenants.length,
      connected: tenants.filter(
        (tenant) => tenant.status === 'open'
      ).length,
      memory: {
        rssMB: Math.round(memory.rss / 1024 / 1024),
        heapUsedMB: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(memory.heapTotal / 1024 / 1024)
      },
      queue: options.queue.metrics()
    });
  });

  // Manejador de errores.
  app.use((
    error: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    console.error('HTTP error:', error);

    if (res.headersSent) {
      return;
    }

    res.status(500).json({
      error: 'Error interno'
    });
  });

  return app;
}
