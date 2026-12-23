/**
 * Envío de leads al CRM River (Custom Webhooks), un webhook por landing.
 *
 * RIVER_WEBHOOKS es un JSON { "<landing_id>": { "url", "secret" }, "general": {...} }.
 * `general` (opcional) recibe las landings sin webhook propio.
 *
 * River exige reenviar un JSON idéntico en los reintentos: el cuerpo sale solo
 * de la fila guardada y del contenido, sin fechas ni datos del momento.
 * Rechaza claves desconocidas (422): las UTM van en `message` hasta que River
 * las admita en producción.
 */
import { z } from 'astro/zod';
import { ciudadesFormulario } from '../../components/forms/formConfig';
import type { LeadRow, NotifyResult, TrustedLanding } from './types';

export const RIVER_GENERAL = 'general';
/** River puede tardar más de 8 s en confirmar un lead que sí ha recibido. */
const TIMEOUT_MS = 30_000;

const webhooksSchema = z.record(
  z.string().min(1),
  z.object({
    url: z.url({ protocol: /^https$/ }),
    secret: z.string().trim().min(1),
  }),
);
export type RiverWebhooks = z.output<typeof webhooksSchema>;
export type RiverWebhook = RiverWebhooks[string];

/** Lanza si el valor no es válido. El mensaje nunca incluye el contenido (secretos). */
export function parseRiverWebhooks(raw: string | undefined): RiverWebhooks | undefined {
  if (!raw?.trim()) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('RIVER_WEBHOOKS no es un JSON válido');
  }
  const parsed = webhooksSchema.safeParse(data);
  if (!parsed.success) {
    const claves = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(raíz)'))];
    throw new Error(`RIVER_WEBHOOKS no válido en: ${claves.join(', ')}`);
  }
  return parsed.data;
}

export function webhookFor(webhooks: RiverWebhooks, landingId: string): RiverWebhook | undefined {
  if (Object.hasOwn(webhooks, landingId)) return webhooks[landingId];
  return Object.hasOwn(webhooks, RIVER_GENERAL) ? webhooks[RIVER_GENERAL] : undefined;
}

const CIUDAD_LABEL = new Map(ciudadesFormulario.map((c) => [c.valor, c.label]));

export function buildRiverPayload(row: LeadRow, landing?: TrustedLanding): Record<string, string> {
  const tratamiento = landing?.tratamientoNombre ?? row.tratamiento;
  const nombreLanding = [tratamiento, landing?.localidadNombre].filter(Boolean).join(' · ');
  const campana = [row.utm_source, row.utm_medium, row.utm_campaign].filter(Boolean).join(' / ');

  const message = [`Ciudad: ${CIUDAD_LABEL.get(row.ciudad) ?? row.ciudad}`];
  if (row.interes) message.push(`Interés: ${landing?.interesOpciones[row.interes] ?? row.interes}`);
  message.push(`Landing: ${nombreLanding} (${row.landing_id})`);
  if (campana) message.push(`Campaña: ${campana}`);

  return {
    submission_id: row.submission_id,
    full_name: row.nombre,
    phone: row.telefono,
    ...(row.email ? { email: row.email } : {}),
    treatment_interest: tratamiento,
    message: message.join('\n'),
  };
}

/** Códigos documentados por River. Solo se registra el código, nunca la respuesta. */
const CODIGOS = ['merge_required', 'webhook_disabled', 'submission_id_conflict', 'invalid_submission'];

export async function sendToRiver(
  row: LeadRow,
  landing: TrustedLanding | undefined,
  webhook: RiverWebhook | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyResult> {
  if (!webhook) return { ok: false, error: 'River: landing sin webhook' };
  try {
    const res = await fetchImpl(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-River-Endpoint-Secret': webhook.secret,
      },
      body: JSON.stringify(buildRiverPayload(row, landing)),
      // No reenviar el secreto ni los datos a otro destino.
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const detail = await res.text().catch(() => '');
    const codigo = CODIGOS.find((c) => detail.includes(c));
    // El lead ha entrado; River solo pide revisar un posible contacto duplicado.
    if (res.status === 409 && codigo === 'merge_required') return { ok: true };
    return { ok: false, error: `River ${res.status}${codigo ? `: ${codigo}` : ''}` };
  } catch (err) {
    return { ok: false, error: `River sin respuesta: ${err instanceof Error ? err.name : 'error'}` };
  }
}
