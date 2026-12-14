import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'fs';
import path from 'path';

/**
 * Recipe digest email (Vercel Cron, Mon + Thu).
 *
 * - Top section: recipes added since the last digest was sent.
 * - Bottom section: recipes added in the last 30 days that were already reported.
 * - Always sends (a "no new recipes lately" email doubles as a heartbeat).
 * - The DB queries double as a keep-alive so the free Supabase project never pauses.
 *
 * Env: CRON_SECRET, RESEND_API_KEY, DIGEST_TO_EMAIL, SUPABASE_SERVICE_ROLE_KEY
 */

export const dynamic = 'force-dynamic';

const STATE_ID = 'recipe_digest';
const DEFAULT_LOOKBACK_DAYS = 4; // first run only, before any state exists
const RECENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOGO_CID = 'mealbrain-logo';
// Bundled into this function via outputFileTracingIncludes in next.config.js
const LOGO_PATH = path.join(process.cwd(), 'public', 'apple-touch-icon.png');

type DigestRecipe = {
  id: string;
  title: string;
  rating: number | null;
  tags: string[] | null;
  image_url: string | null;
  source_url: string | null;
  created_at: string;
};

export async function GET(request: NextRequest) {
  const auth = request.headers.get('authorization');
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const toEmail = process.env.DIGEST_TO_EMAIL;
  const resendKey = process.env.RESEND_API_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!toEmail || !resendKey || !serviceKey) {
    return NextResponse.json(
      { error: 'Missing DIGEST_TO_EMAIL, RESEND_API_KEY or SUPABASE_SERVICE_ROLE_KEY' },
      { status: 500 }
    );
  }

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey);
  const now = new Date();

  try {
    // Scope to the recipient's household (avoids other households' seed recipes)
    const { data: user, error: userError } = await supabase
      .from('users')
      .select('household_id')
      .eq('email', toEmail)
      .single();
    if (userError || !user) throw new Error(`No user found for DIGEST_TO_EMAIL: ${userError?.message}`);

    const { data: state, error: stateError } = await supabase
      .from('digest_state')
      .select('last_sent_at')
      .eq('id', STATE_ID)
      .maybeSingle();
    if (stateError) throw new Error(`digest_state read failed: ${stateError.message}`);

    const since = state?.last_sent_at
      ? new Date(state.last_sent_at)
      : new Date(now.getTime() - DEFAULT_LOOKBACK_DAYS * DAY_MS);
    const recentStart = new Date(now.getTime() - RECENT_DAYS * DAY_MS);

    const { data: recipes, error: recipesError } = await supabase
      .from('recipes')
      .select('id, title, rating, tags, image_url, source_url, created_at')
      .eq('household_id', user.household_id)
      .gt('created_at', recentStart.toISOString())
      .lte('created_at', now.toISOString())
      .order('created_at', { ascending: false });
    if (recipesError) throw new Error(`recipes query failed: ${recipesError.message}`);

    const all = (recipes ?? []) as DigestRecipe[];
    const newRecipes = all.filter((r) => new Date(r.created_at) > since);
    const recentRecipes = all.filter((r) => new Date(r.created_at) <= since);

    // Use the stable production domain. request.url can be a per-deployment *.vercel.app
    // host behind Vercel Deployment Protection, which breaks links for anyone not logged in.
    const appUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : new URL(request.url).origin;
    const subject =
      newRecipes.length > 0
        ? `MealBrain: ${newRecipes.length} new recipe${newRecipes.length === 1 ? '' : 's'}`
        : 'MealBrain: no new recipes lately';

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'MealBrain <onboarding@resend.dev>',
        to: [toEmail],
        subject,
        html: renderEmail(newRecipes, recentRecipes, since, appUrl),
        // Inline (cid:) logo so it renders without fetching a remote URL
        attachments: [
          {
            filename: 'mealbrain.png',
            content: readFileSync(LOGO_PATH).toString('base64'),
            content_id: LOGO_CID,
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Resend failed (${res.status}): ${await res.text()}`);

    // Only advance the marker after a successful send, so failures roll into the next email
    const { error: upsertError } = await supabase
      .from('digest_state')
      .upsert({ id: STATE_ID, last_sent_at: now.toISOString() });
    if (upsertError) throw new Error(`digest_state write failed: ${upsertError.message}`);

    return NextResponse.json({ ok: true, new: newRecipes.length, recent: recentRecipes.length });
  } catch (err) {
    console.error('[recipe-digest]', err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Chicago' });
}

function recipeRow(r: DigestRecipe, appUrl: string, withImage: boolean): string {
  const link = `${appUrl}/recipes/${r.id}`;
  const stars = r.rating ? '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating) : '';
  const meta = [
    fmtDate(new Date(r.created_at)),
    stars,
    hostOf(r.source_url),
    (r.tags ?? []).slice(0, 4).join(', '),
  ]
    .filter(Boolean)
    .map((s) => esc(s as string))
    .join(' &middot; ');
  const img =
    withImage && r.image_url
      ? `<td width="64" style="padding-right:12px;vertical-align:top"><img src="${esc(r.image_url)}" width="64" height="64" alt="" style="border-radius:8px;object-fit:cover;display:block"></td>`
      : '';
  return `<tr><td style="padding:10px 0;border-bottom:1px solid #f1f1f1">
    <table cellpadding="0" cellspacing="0"><tr>${img}<td style="vertical-align:top">
      <a href="${esc(link)}" style="color:#111;font-weight:600;font-size:15px;text-decoration:none">${esc(r.title)}</a>
      <div style="color:#777;font-size:12px;margin-top:3px">${meta}</div>
    </td></tr></table>
  </td></tr>`;
}

function renderEmail(newRecipes: DigestRecipe[], recent: DigestRecipe[], since: Date, appUrl: string): string {
  const newSection =
    newRecipes.length > 0
      ? `<table width="100%" cellpadding="0" cellspacing="0">${newRecipes.map((r) => recipeRow(r, appUrl, true)).join('')}</table>`
      : `<p style="color:#777;font-size:14px;margin:8px 0">No new recipes lately.</p>`;

  const recentSection =
    recent.length > 0
      ? `<h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:#999;margin:28px 0 4px">Earlier in the last ${RECENT_DAYS} days</h2>
         <table width="100%" cellpadding="0" cellspacing="0">${recent.map((r) => recipeRow(r, appUrl, false)).join('')}</table>`
      : '';

  // Brand hero, matching the splash/login screens. background-color is the fallback
  // for clients that strip CSS gradients (e.g. Outlook desktop).
  const hero = `<div style="background-color:#FF4B9E;background-image:linear-gradient(135deg,#FF6B35 0%,#FF4B9E 50%,#9B59B6 100%);border-radius:12px 12px 0 0;padding:28px 20px;text-align:center;color:#fff">
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto 8px"><tr><td align="center" width="48" height="48" style="width:48px;height:48px">
        <img src="cid:${LOGO_CID}" width="48" height="48" alt="" style="display:block;width:48px;height:48px;max-width:48px;border-radius:12px;border:1px solid rgba(255,255,255,.4)">
      </td></tr></table>
      <div style="font-weight:700;font-size:24px;letter-spacing:-.01em;color:#fff">MealBrain</div>
      <div style="font-size:12px;font-style:italic;color:#fff;opacity:.9;margin-top:2px">An AI sous chef you control - helpful, never bossy</div>
    </div>`;

  return `<!doctype html><html><body style="margin:0;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    ${hero}
    <div style="background:#fff;border-radius:0 0 12px 12px;padding:20px">
      <h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:#FF4B9E;margin:0 0 4px">New since ${fmtDate(since)}</h2>
      ${newSection}
      ${recentSection}
      <p style="margin:28px 0 0"><a href="${esc(appUrl)}/recipes" style="color:#FF4B9E;font-size:14px;text-decoration:none;font-weight:600">Open MealBrain &rarr;</a></p>
    </div>
  </div></body></html>`;
}
