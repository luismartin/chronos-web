// Behaviour test for netlify/functions/contact.js: runs the real handler with
// Resend, Netlify Blobs and Cloudflare replaced by stand-ins, so nothing is
// sent and no install is needed.
const Module = require('module');
const path = require('path');

let sent = [];
let refuse = () => false; // which emails Resend refuses
const realLoad = Module._load;
Module._load = function (id, ...rest) {
  if (id === 'resend') {
    return { Resend: class { constructor() { this.emails = { send: async (m) => {
      if (refuse(m)) return { data: null, error: { name: 'x', message: 'refused' } };
      sent.push(m);
      return { data: { id: '1' }, error: null };
    } }; } } };
  }
  if (id === '@netlify/blobs') return { getStore: () => ({ get: async () => null, setJSON: async () => {} }) };
  return realLoad.call(this, id, ...rest);
};
console.warn = console.error = () => {};
const { handler } = require(path.join(__dirname, '../netlify/functions/contact.js'));

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`);
  if (!ok) failures.push(what);
};

const SPAM = "If you can't reach me by phone, message me on MAX or WhatsApp +79990000000";
async function post(fields = {}, { origin = 'https://chronosintelligentalarm.com', secret, cloudflare } = {}) {
  sent = [];
  if (secret) process.env.TURNSTILE_SECRET_KEY = 'x'; else delete process.env.TURNSTILE_SECRET_KEY;
  global.fetch = async () => {
    if (!cloudflare) throw new Error('unreachable');
    return { json: async () => cloudflare };
  };
  const res = await handler({
    httpMethod: 'POST',
    headers: origin ? { origin } : {},
    body: JSON.stringify({
      category: 'bug', email: 'ana@example.com', message: 'La alarma no suena', website: '',
      ts: Date.now() - 60000, lang: 'es', ...fields,
    }),
  });
  return { status: res.statusCode, ...JSON.parse(res.body) };
}
const labelled = () => sent.length === 1 && sent[0].subject.startsWith('[Posible spam] ');
const normal = () => sent.length === 2 && sent[0].subject.startsWith('[Chronos contact]');

(async () => {
  let r = await post();
  check(r.ok && r.confirmation && normal(), 'a real message is delivered and confirmed');
  check(!JSON.stringify(sent[1]).includes('no suena'), 'the confirmation does not quote the message');

  r = await post({ message: SPAM });
  check(r.ok && r.confirmation === false && labelled(), 'the reported spam arrives labelled, with no confirmation');

  for (const message of [
    'No suena la alarma cuando estoy en WhatsApp',
    'Please call me back at +34 600 000 000',
    'Volume at max, alarm set 07:00, Android 15, Samsung SM-S918B, app 1.17.1+77',
    'WhatsApp me tapa la alarma. App 1.17.1+77, 2026-12-22 07:30:00, Pixel 8',
  ]) {
    await post({ message });
    check(normal(), `not labelled: ${message}`);
  }

  for (const origin of [null, 'https://evil.example']) {
    r = await post({}, { origin });
    check(r.status === 403 && sent.length === 0, `refused when Origin is ${origin}`);
  }
  await post({ website: 'x' });
  check(sent.length === 0, 'the honeypot still works');

  refuse = () => true;
  r = await post();
  check(r.status === 502 && r.error === 'send_failed', 'Resend refusing our copy is reported as a failure');
  refuse = (m) => m.to === 'ana@example.com';
  r = await post();
  check(r.ok && r.confirmation === false && sent.length === 1,
    'Resend refusing only the confirmation still counts as received');
  refuse = () => false;

  const on = { secret: true };
  await post({ turnstileToken: 't' }, { ...on, cloudflare: { success: true } });
  check(normal(), 'captcha on: a valid token goes through as normal');
  r = await post({ turnstileToken: 't' }, { ...on, cloudflare: { success: false, 'error-codes': ['invalid-input-response'] } });
  check(r.error === 'verification_failed' && sent.length === 0, 'captcha on: a forged token is refused');
  await post({}, on);
  check(labelled(), 'captcha on: no token arrives labelled');
  await post({ turnstileToken: 't' }, on);
  check(labelled(), 'captcha on: Cloudflare unreachable, arrives labelled');
  await post({ turnstileToken: 't' }, { ...on, cloudflare: { success: false, 'error-codes': ['invalid-input-secret'] } });
  check(labelled(), 'captcha on: our own wrong secret loses nothing');

  console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll function checks passed.');
  process.exit(failures.length ? 1 : 0);
})();
