// Backend for the /contact form on chronosintelligentalarm.com (served by
// GitHub Pages, which cannot run server code - see README.md). Deployed as a
// Netlify Function purely to hold this one endpoint; it does not front the
// live site. Sends via Resend: one notification to us, one confirmation to
// whoever filled the form. See docs/contact/index.html for the form itself.
//
// Required env vars (set in Netlify site settings, never committed):
//   RESEND_API_KEY
// Optional:
//   TURNSTILE_SECRET_KEY - turns on the Cloudflare Turnstile check. Set it only
//   after TURNSTILE_SITE_KEY is live in docs/contact/index.html (see README.md).

const { Resend } = require('resend');
const { getStore } = require('@netlify/blobs');

const ALLOWED_ORIGIN = 'https://chronosintelligentalarm.com';
const DEST_EMAIL = 'chronosintelligentalarm@gmail.com';
const FROM_ADDRESS = 'Chronos <contacto@chronosintelligentalarm.com>';

const RATE_LIMIT_MAX = 5; // submissions
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // per hour, per IP
const MIN_SUBMIT_MS = 2000; // time-trap: real humans take longer than this to fill the form
const MAX_MESSAGE_LEN = 5000;

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 4000;
// Same prefix for every reason, so a single Gmail filter catches them all.
const SPAM_PREFIX = '[Posible spam] ';

// MUST stay in sync with the <option value> list in docs/contact/index.html
// (and with the categories the app links to, e.g. StoreReviewService's
// buildFeedbackFormUrl). A value the form can send but this map lacks is
// rejected as `invalid_category`, and the page shows only its generic
// "Something went wrong" - which is how `feedback` stayed broken after the
// option was added to the form alone.
const CATEGORY_LABELS = {
  bug: { en: 'Bug report', es: 'Reportar un error' },
  feedback: { en: 'App feedback', es: 'Feedback de la app' },
  deletion: { en: 'Account deletion', es: 'Eliminación de cuenta' },
  other: { en: 'Other', es: 'Otro' },
};

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  const headers = corsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return json(405, headers, { ok: false, error: 'method_not_allowed' });
  }

  // Browsers always send Origin on a cross-origin POST, and the page is the only
  // client (the app just links to it), so anything else is a direct call.
  if (origin !== ALLOWED_ORIGIN) {
    return json(403, headers, { ok: false, error: 'forbidden_origin' });
  }

  let data;
  try {
    data = JSON.parse(event.body || '{}');
  } catch (err) {
    return json(400, headers, { ok: false, error: 'invalid_json' });
  }

  const { category, email, message, website, ts, lang, turnstileToken } = data;

  // Honeypot: a hidden field no real visitor fills in. Pretend success so
  // the bot doesn't learn to look for a different signal.
  if (website) {
    return json(200, headers, { ok: true });
  }

  // Time-trap: `ts` is the timestamp the form was rendered, sent back by the
  // page's JS. A submit faster than a human can type is almost certainly a bot.
  const elapsed = Date.now() - Number(ts || 0);
  if (!ts || Number.isNaN(elapsed) || elapsed < MIN_SUBMIT_MS) {
    return json(200, headers, { ok: true });
  }

  if (!CATEGORY_LABELS[category]) {
    return json(400, headers, { ok: false, error: 'invalid_category' });
  }
  if (!isValidEmail(email)) {
    return json(400, headers, { ok: false, error: 'invalid_email' });
  }
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_MESSAGE_LEN) {
    return json(400, headers, { ok: false, error: 'invalid_message' });
  }

  const uiLang = lang === 'es' ? 'es' : 'en';
  const ip = clientIp(event);

  const withinLimit = await checkRateLimit(ip);
  if (!withinLimit) {
    return json(429, headers, { ok: false, error: 'rate_limited' });
  }

  const human = await verifyTurnstile(turnstileToken, ip);
  if (human === 'rejected') {
    return json(403, headers, { ok: false, error: 'verification_failed' });
  }

  // Doubtful messages are still delivered, only labelled: a wrong guess must
  // never cost us a real one. They get no confirmation email, because the
  // address in them is often a third party's.
  const reasons = [];
  if (human === 'unverified') reasons.push('sin verificación anti-bots');
  if (looksLikeSpam(message.trim())) reasons.push('teléfono junto a una app de mensajería');
  const suspicious = reasons.length > 0;

  const resend = new Resend(process.env.RESEND_API_KEY);
  const categoryLabel = CATEGORY_LABELS[category][uiLang];
  const trimmedMessage = message.trim();

  try {
    // 1. Notify us. Reply-To is the visitor's address so replying in Gmail
    // goes straight to them.
    await sendEmail(resend, {
      from: FROM_ADDRESS,
      to: DEST_EMAIL,
      replyTo: email,
      subject: `${suspicious ? SPAM_PREFIX : ''}[Chronos contact] ${categoryLabel}`,
      text:
        `Category: ${categoryLabel}\nFrom: ${email}\n` +
        (suspicious ? `Posible spam: ${reasons.join('; ')}\n` : '') +
        `\n${trimmedMessage}`,
      html:
        `<p><strong>Category:</strong> ${escapeHtml(categoryLabel)}</p>` +
        `<p><strong>From:</strong> ${escapeHtml(email)}</p>` +
        (suspicious ? `<p><strong>Posible spam:</strong> ${escapeHtml(reasons.join('; '))}</p>` : '') +
        `<p>${escapeHtml(trimmedMessage).replace(/\n/g, '<br>')}</p>`,
    });
  } catch (err) {
    console.error('resend_error', err);
    return json(502, headers, { ok: false, error: 'send_failed' });
  }

  // 2. Confirm receipt to the visitor. Reply-To is our own inbox, since
  // contacto@ is send-only (no mailbox behind it). The message is NOT quoted
  // back: nobody has proved they own `email`, so quoting it would let a bot
  // send its own text to anyone, signed by our domain.
  let confirmation = false;
  if (!suspicious) {
    try {
      await sendEmail(resend, {
        from: FROM_ADDRESS,
        to: email,
        replyTo: DEST_EMAIL,
        subject:
          uiLang === 'es' ? 'Hemos recibido tu mensaje — Chronos' : "We've received your message — Chronos",
        text: confirmationText(uiLang, categoryLabel),
        html: confirmationHtml(uiLang, categoryLabel),
      });
      confirmation = true;
    } catch (err) {
      // We already have the message: an error here would only make them resend it.
      console.error('confirmation_error', err);
    }
  }

  return json(200, headers, { ok: true, confirmation });
};

// Resend's SDK does not throw when the API refuses an email: it returns
// `{ error }`. Ignoring it told visitors "received" about messages we never got.
async function sendEmail(resend, message) {
  const { error } = await resend.emails.send(message);
  if (error) throw new Error(`${error.name}: ${error.message}`);
}

// 'off'        - not configured: behave as if the check did not exist.
// 'human'      - Cloudflare vouches for the visitor.
// 'rejected'   - Cloudflare says the token is forged, expired or reused.
// 'unverified' - no answer: no token, or Cloudflare unreachable. NOT a rejection:
//                Spanish ISPs block Cloudflare IPs during LaLiga matches (see
//                README.md), so real visitors do arrive here without a token.
async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return 'off';
  if (typeof token !== 'string' || !token || token.length > 2048) return 'unverified';
  try {
    const body = { secret, response: token };
    if (ip !== 'unknown') body.remoteip = ip;
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    const result = await res.json();
    if (result.success) return 'human';
    const codes = result['error-codes'] || [];
    console.warn('turnstile_failed', codes.join(','));
    // Any other code (a wrong secret, an outage) is our problem, not theirs.
    return codes.some((c) => c === 'invalid-input-response' || c === 'timeout-or-duplicate')
      ? 'rejected'
      : 'unverified';
  } catch (err) {
    console.error('turnstile_error', err);
    return 'unverified';
  }
}

// The spam this form gets is "write to me on WhatsApp/MAX +7…": a phone number
// AND a messaging app. Neither alone counts - "the alarm doesn't ring while I'm
// on WhatsApp" is a perfectly good bug report.
function looksLikeSpam(message) {
  const phone = /(?:\+|\b00)\d(?:[\s().-]*\d){7,14}/.test(message);
  const messenger = /whats\s?app|telegram|viber|\bMAX\b|wa\.me|t\.me\//i.test(message);
  return phone && messenger;
}

async function checkRateLimit(ip) {
  try {
    const store = getStore('contact-rate-limit');
    const now = Date.now();
    const record = (await store.get(ip, { type: 'json' })) || { windowStart: now, count: 0 };
    if (now - record.windowStart > RATE_LIMIT_WINDOW_MS) {
      record.windowStart = now;
      record.count = 0;
    }
    record.count += 1;
    await store.setJSON(ip, record);
    return record.count <= RATE_LIMIT_MAX;
  } catch (err) {
    // Fail open: a Blobs outage shouldn't block real visitors from reaching us.
    console.error('rate_limit_error', err);
    return true;
  }
}

function clientIp(event) {
  const forwarded = event.headers['x-forwarded-for'] || '';
  return (
    event.headers['x-nf-client-connection-ip'] ||
    forwarded.split(',')[0].trim() ||
    'unknown'
  );
}

function corsHeaders(origin) {
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function json(statusCode, headers, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

function isValidEmail(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function confirmationText(lang, categoryLabel) {
  return lang === 'es'
    ? `Hemos recibido tu mensaje (${categoryLabel}) y te responderemos lo antes posible.`
    : `We've received your message (${categoryLabel}) and will get back to you as soon as possible.`;
}

function confirmationHtml(lang, categoryLabel) {
  return `<p>${escapeHtml(confirmationText(lang, categoryLabel))}</p>`;
}
