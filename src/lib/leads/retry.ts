/**
 * Reintento de emails y envíos a River pendientes o fallidos (cron horario).
 *
 * claimRetryable() reclama las filas de forma atómica: solo quien recibe una
 * fila la envía. La clave de idempotencia de Resend cubre el hueco entre
 * "enviado" y "estado guardado". Entrega al menos una vez.
 */
import { buildNotification } from './handleLead';
import type { LeadNotification, LeadRow, LeadStore, NotifyResult, RiverSender, TrustedLanding } from './types';

export const MAX_ATTEMPTS = 5;

export interface RetryDeps {
  store: LeadStore;
  notify(n: LeadNotification): Promise<NotifyResult>;
  findLanding(landingId: string): Promise<TrustedLanding | undefined>;
  river?: RiverSender;
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface RetrySummary {
  claimed: number;
  sent: number;
  failed: number;
  exhausted: number;
}

interface Canal {
  nombre: string;
  rows: LeadRow[];
  attempts(row: LeadRow): number;
  send(row: LeadRow, landing?: TrustedLanding): Promise<NotifyResult>;
  finish(submissionId: string, result: NotifyResult): Promise<void>;
}

async function retryRows(deps: RetryDeps, canal: Canal): Promise<RetrySummary> {
  const log = deps.log ?? console;
  const summary: RetrySummary = { claimed: canal.rows.length, sent: 0, failed: 0, exhausted: 0 };

  for (const row of canal.rows) {
    let result: NotifyResult;
    try {
      const landing = await deps.findLanding(row.landing_id).catch(() => undefined);
      result = await canal.send(row, landing);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : 'error' };
    }

    if (result.ok) {
      summary.sent++;
    } else {
      summary.failed++;
      if (canal.attempts(row) >= MAX_ATTEMPTS) {
        summary.exhausted++;
        log.error(`[lead] ${canal.nombre}: agotado tras ${canal.attempts(row)} intentos (${row.submission_id}): revisar a mano`);
      }
    }

    try {
      await canal.finish(row.submission_id, result);
    } catch (err) {
      log.error(`[lead] ${canal.nombre}: no se pudo registrar el estado (${row.submission_id}): ${err instanceof Error ? err.message : 'error'}`);
    }
  }

  if (canal.rows.length) log.info(`[lead] ${canal.nombre}, reintentos: ${JSON.stringify(summary)}`);
  return summary;
}

export async function retryNotifications(deps: RetryDeps, maxRows = 20): Promise<RetrySummary> {
  return retryRows(deps, {
    nombre: 'notificación',
    rows: await deps.store.claimRetryable(maxRows),
    attempts: (row) => row.notification_attempts,
    send: (row, landing) => deps.notify(buildNotification(row, landing)),
    finish: (id, result) => deps.store.finishNotification(id, result),
  });
}

/** undefined = River no configurado. 8 filas × 30 s caben en maxDuration (astro.config.mjs). */
export async function retryRiver(deps: RetryDeps, maxRows = 8): Promise<RetrySummary | undefined> {
  const { river } = deps;
  if (!river) return undefined;
  return retryRows(deps, {
    nombre: 'River',
    rows: await deps.store.claimRetryableRiver(maxRows),
    attempts: (row) => row.river_attempts ?? 0,
    send: (row, landing) => river.send(row, landing),
    finish: (id, result) => deps.store.finishRiver(id, result),
  });
}
