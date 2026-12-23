import { describe, expect, it, vi } from 'vitest';
import { createSupabaseStore } from '../src/lib/leads/db';
import { handleLead } from '../src/lib/leads/handleLead';
import { MAX_ATTEMPTS, retryRiver } from '../src/lib/leads/retry';
import { buildRiverPayload, parseRiverWebhooks, sendToRiver, webhookFor } from '../src/lib/leads/river';
import type { RiverSender } from '../src/lib/leads/types';
import { SID, fakeDeps, fakeStore, landing, row, silentLog, validInput } from './fixtures';

const hook = { url: 'https://river.example/api/v2/public/custom-webhooks/1', secret: 's3cr3t' };
const general = { url: 'https://river.example/api/v2/public/custom-webhooks/2', secret: 'otro' };
const fakeRiver = (send: RiverSender['send'] = async () => ({ ok: true })) => ({
  handles: vi.fn<RiverSender['handles']>(() => true),
  send: vi.fn<RiverSender['send']>(send),
});

describe('configuración', () => {
  it('vacía = desactivado', () => {
    expect(parseRiverWebhooks(undefined)).toBeUndefined();
    expect(parseRiverWebhooks('  ')).toBeUndefined();
  });

  it('elige el webhook de la landing, luego general, luego ninguno', () => {
    const hooks = parseRiverWebhooks(JSON.stringify({ 'aumento-pecho-aba': hook, general }))!;
    expect(webhookFor(hooks, 'aumento-pecho-aba')).toEqual(hook);
    expect(webhookFor(hooks, 'lifting')).toEqual(general);
    expect(webhookFor({ 'aumento-pecho-aba': hook }, 'lifting')).toBeUndefined();
    expect(webhookFor({ 'aumento-pecho-aba': hook }, 'constructor')).toBeUndefined();
  });

  it('los errores no muestran secretos', () => {
    for (const raw of ['{s3cr3t', JSON.stringify({ x: { url: 'http://inseguro', secret: 's3cr3t' } })]) {
      let msg = '';
      try {
        parseRiverWebhooks(raw);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain('RIVER_WEBHOOKS');
      expect(msg).not.toContain('s3cr3t');
    }
  });
});

describe('buildRiverPayload', () => {
  it('solo claves admitidas por River', () => {
    const p = buildRiverPayload(
      row({ email: 'a@b.es', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'invierno', gclid: 'x' }),
      landing,
    );
    expect(p).toEqual({
      submission_id: SID,
      full_name: 'Ana',
      phone: '+34600000000',
      email: 'a@b.es',
      treatment_interest: 'Aumento de pecho',
      message:
        'Ciudad: Mallorca\nInterés: Aumento de pecho\nLanding: Aumento de pecho (aumento-pecho-aba)\nCampaña: google / cpc / invierno',
    });
  });

  it('omite email, interés y campaña si faltan', () => {
    const p = buildRiverPayload(row({ interes: null }), landing);
    expect(p).not.toHaveProperty('email');
    expect(p.message).toBe('Ciudad: Mallorca\nLanding: Aumento de pecho (aumento-pecho-aba)');
  });
});

describe('sendToRiver', () => {
  const respond = (status: number, body = '') => vi.fn(async () => new Response(body, { status }));

  it('envía el secreto en la cabecera y no sigue redirecciones', async () => {
    const f = respond(200, '{}');
    expect(await sendToRiver(row(), landing, hook, f)).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(hook.url);
    expect((init.headers as Record<string, string>)['X-River-Endpoint-Secret']).toBe('s3cr3t');
    expect(init.redirect).toBe('manual');
  });

  it('409 merge_required cuenta como enviado; los demás 409 no', async () => {
    expect(await sendToRiver(row(), landing, hook, respond(409, '{"code":"merge_required"}'))).toEqual({ ok: true });
    expect(await sendToRiver(row(), landing, hook, respond(409, '{"code":"webhook_disabled"}'))).toEqual({
      ok: false,
      error: 'River 409: webhook_disabled',
    });
  });

  it('los errores no guardan el cuerpo de la respuesta', async () => {
    expect(await sendToRiver(row(), landing, hook, respond(422, 'invalid_submission Ana +34600000000'))).toEqual({
      ok: false,
      error: 'River 422: invalid_submission',
    });
  });

  it('red caída o sin webhook → fallo', async () => {
    const f = vi.fn(async () => Promise.reject(new TypeError('x')));
    expect(await sendToRiver(row(), landing, hook, f)).toEqual({ ok: false, error: 'River sin respuesta: TypeError' });
    expect((await sendToRiver(row(), landing, undefined, f)).ok).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('handleLead + River', () => {
  it('marca, envía y registra', async () => {
    const river = fakeRiver();
    const deps = fakeDeps({ river });
    expect((await handleLead(validInput(), deps)).status).toBe(200);
    expect(deps.store.startRiver).toHaveBeenCalledWith(SID);
    expect(river.send).toHaveBeenCalledTimes(1);
    expect(deps.store.finishRiver).toHaveBeenCalledWith(SID, { ok: true });
  });

  it('River caído y sin migración: lead y email intactos', async () => {
    const down = async () => Promise.reject(new Error('down'));
    const store = fakeStore({ startRiver: vi.fn(down), finishRiver: vi.fn(down) });
    const deps = fakeDeps({ store, river: fakeRiver(down) });
    expect(await handleLead(validInput(), deps)).toEqual({ status: 200, body: { ok: true } });
    expect(store.finishNotification).toHaveBeenCalledWith(SID, { ok: true });
  });

  it('en segundo plano: responde sin esperar a River, ya marcado como pendiente', async () => {
    let responder!: (r: { ok: true }) => void;
    const river = fakeRiver(() => new Promise((resolve) => (responder = resolve)));
    const tasks: Promise<void>[] = [];
    const deps = { ...fakeDeps({ river }), background: (t: Promise<void>) => void tasks.push(t) };

    expect((await handleLead(validInput(), deps)).status).toBe(200);
    expect(deps.store.startRiver).toHaveBeenCalledWith(SID);
    expect(deps.store.finishRiver).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);

    responder({ ok: true });
    await tasks[0];
    expect(deps.store.finishRiver).toHaveBeenCalledWith(SID, { ok: true });
  });

  it('la tarea en segundo plano nunca lanza', async () => {
    const down = async () => Promise.reject(new Error('down'));
    const tasks: Promise<void>[] = [];
    const deps = {
      ...fakeDeps({ store: fakeStore({ finishRiver: vi.fn(down) }), river: fakeRiver(down) }),
      background: (t: Promise<void>) => void tasks.push(t),
    };
    await handleLead(validInput(), deps);
    await expect(tasks[0]).resolves.toBeUndefined();
  });

  it('no envía sin webhook ni en envíos repetidos', async () => {
    const sinWebhook = { ...fakeRiver(), handles: () => false };
    const a = fakeDeps({ river: sinWebhook });
    await handleLead(validInput(), a);
    expect(a.store.startRiver).not.toHaveBeenCalled();
    expect(sinWebhook.send).not.toHaveBeenCalled();

    const river = fakeRiver();
    await handleLead(validInput(), fakeDeps({ river, store: fakeStore({ insertLead: vi.fn(async () => 'duplicate' as const) }) }));
    expect(river.send).not.toHaveBeenCalled();
  });

  it('el reintento envía un JSON idéntico al primero', async () => {
    const bodies: unknown[] = [];
    const river = fakeRiver(async (r, l) => {
      bodies.push(JSON.stringify(buildRiverPayload(r, l)));
      return { ok: true };
    });
    const deps = fakeDeps({ river });
    await handleLead(validInput(), deps);
    const saved = { ...deps.store.insertLead.mock.calls[0][0], created_at: '2026-11-13T10:00:01+00:00', river_attempts: 2 };
    await retryRiver({ ...deps, store: fakeStore({ claimRetryableRiver: vi.fn(async () => [saved]) }) });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
  });
});

describe('retryRiver', () => {
  const base = { notify: vi.fn(), findLanding: vi.fn(async () => landing), log: silentLog };

  it('sin River no reclama nada', async () => {
    const store = fakeStore();
    expect(await retryRiver({ ...base, store })).toBeUndefined();
    expect(store.claimRetryableRiver).not.toHaveBeenCalled();
  });

  it('registra el fallo y avisa al agotar intentos', async () => {
    const store = fakeStore({ claimRetryableRiver: vi.fn(async () => [row({ river_attempts: MAX_ATTEMPTS })]) });
    const summary = await retryRiver({ ...base, store, river: fakeRiver(async () => ({ ok: false, error: 'River 503' })) });
    expect(summary).toEqual({ claimed: 1, sent: 0, failed: 1, exhausted: 1 });
    expect(store.finishRiver).toHaveBeenCalledWith(SID, { ok: false, error: 'River 503' });
    expect(store.finishNotification).not.toHaveBeenCalled();
  });
});

describe('store River', () => {
  it('actualiza solo columnas river_*', async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    const store = createSupabaseStore('https://p.supabase.co', 'k', f);
    await store.startRiver(SID);
    await store.finishRiver(SID, { ok: true });
    const bodies = (f.mock.calls as unknown as [string, RequestInit][]).map(([, i]) => JSON.parse(i.body as string));
    expect(bodies[0]).toMatchObject({ river_status: 'pending', river_attempts: 1 });
    expect(bodies[1]).toMatchObject({ river_status: 'sent', river_claimed_at: null });
    for (const b of bodies) for (const k of Object.keys(b)) expect(k).toMatch(/^river_/);
  });
});
