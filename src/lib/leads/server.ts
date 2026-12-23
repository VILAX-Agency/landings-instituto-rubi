/**
 * Construye las dependencias reales del flujo de leads a partir de las
 * variables de servidor (astro:env). Solo lo importan las rutas de src/pages/api/.
 */
import {
  CRON_SECRET,
  LEADS_EMAIL_FROM,
  LEADS_EMAIL_TO,
  RESEND_API_KEY,
  RIVER_WEBHOOKS,
  SUPABASE_SECRET_KEY,
  SUPABASE_URL,
  TURNSTILE_SECRET_KEY,
} from 'astro:env/server';
import { waitUntil } from '@vercel/functions';
import { createSupabaseStore } from './db';
import { findTrustedLanding } from './landings';
import { notifyLead, type ResendConfig } from './notify';
import { parseRiverWebhooks, sendToRiver, webhookFor } from './river';
import { verifyTurnstile } from './turnstile';
import type { LeadDeps } from './handleLead';
import type { RetryDeps } from './retry';
import type { RiverSender } from './types';

export const leadsEnabled = import.meta.env.PUBLIC_LEADS_ENABLED === 'true';

const resendConfig: ResendConfig | undefined =
  RESEND_API_KEY && LEADS_EMAIL_FROM && LEADS_EMAIL_TO
    ? { apiKey: RESEND_API_KEY, from: LEADS_EMAIL_FROM, to: LEADS_EMAIL_TO }
    : undefined;

/** Una configuración errónea desactiva River (con aviso), nunca la captación de leads. */
function createRiverSender(): RiverSender | undefined {
  try {
    const webhooks = parseRiverWebhooks(RIVER_WEBHOOKS);
    return (
      webhooks && {
        handles: (landingId) => webhookFor(webhooks, landingId) !== undefined,
        send: (row, landing) => sendToRiver(row, landing, webhookFor(webhooks, row.landing_id)),
      }
    );
  } catch (err) {
    console.error(`[lead] River desactivado: ${err instanceof Error ? err.message : 'error'}`);
    return undefined;
  }
}

const river = createRiverSender();

/** Turnstile falla cerrado fuera de `astro dev`: sin clave secreta no se acepta ningún envío. */
async function checkTurnstile(token: string | undefined): Promise<boolean> {
  if (TURNSTILE_SECRET_KEY) return verifyTurnstile(token, TURNSTILE_SECRET_KEY);
  if (import.meta.env.DEV) {
    console.warn('[lead] TURNSTILE_SECRET_KEY no configurada: verificación omitida (solo astro dev).');
    return true;
  }
  console.error('[lead] TURNSTILE_SECRET_KEY no configurada: envío rechazado.');
  return false;
}

function baseDeps() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return undefined;
  if (!resendConfig) console.warn('[lead] Resend no configurado: los leads se guardan como "failed".');
  return {
    store: createSupabaseStore(SUPABASE_URL, SUPABASE_SECRET_KEY),
    notify: (n: Parameters<typeof notifyLead>[0]) => notifyLead(n, resendConfig),
    findLanding: findTrustedLanding,
    river,
  };
}

/** undefined = falta configuración de Supabase (el endpoint responde 503). */
export function getLeadDeps(): LeadDeps | undefined {
  const base = baseDeps();
  return base && { ...base, verifyTurnstile: checkTurnstile, background: (task) => waitUntil(task) };
}

export function getRetryDeps(): RetryDeps | undefined {
  return baseDeps();
}

/** Comparación en tiempo constante del token del cron. */
export function isAuthorizedCron(authorization: string | null): boolean {
  if (!CRON_SECRET || !authorization) return false;
  const expected = new TextEncoder().encode(`Bearer ${CRON_SECRET}`);
  const given = new TextEncoder().encode(authorization);
  if (expected.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ given[i];
  return diff === 0;
}
