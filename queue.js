import { analyzeVideoAndGenerateCopy } from './gemini.js';
import { publishReelDirect } from './instagram.js';
import { igClients } from './server.js';

class SimpleQueue {
  constructor() {
    this.jobs = [];
  }

  add(jobName, data, options = {}) {
    const jobId = Date.now() + Math.random().toString(36).substring(2, 7);
    const delay = options.delay || 0;

    const job = {
      id: jobId,
      name: jobName,
      data,
      delay,
      status: delay > 0 ? 'scheduled' : 'processing',
    };

    this.jobs.push(job);

    if (delay > 0) {
      console.log(`[Queue] Job ${jobId} programado en ${(delay / 1000).toFixed(1)} segundos.`);
      setTimeout(() => this.processJob(job), delay);
    } else {
      setImmediate(() => this.processJob(job));
    }

    return job;
  }

  async processJob(job) {
    const { localFilePath, filename, userPk } = job.data;
    const igClient = igClients.get(userPk);

    if (!igClient) {
      console.error(`[Job ${job.id}] Error: Sesión de Instagram no encontrada para el usuario.`);
      job.status = 'failed';
      return;
    }

    console.log(`\n--- [Iniciando Job ${job.id}] Video: ${filename} ---`);

    try {
      console.log(`[Job ${job.id}] Analizando video con Gemini...`);
      const caption = await analyzeVideoAndGenerateCopy(localFilePath);
      console.log(`[Job ${job.id}] Copy generado:\n${caption}\n`);

      console.log(`[Job ${job.id}] Subiendo directamente a Instagram...`);
      const result = await publishReelDirect(igClient, localFilePath, caption);
      console.log(`[Job ${job.id}] Reel publicado con éxito. ID:`, result.media.id);
      job.status = 'completed';
    } catch (error) {
      console.error(`[Job ${job.id}] Error en la publicación:`, error.message);
      job.status = 'failed';
    }
  }
}

export const reelQueue = new SimpleQueue();