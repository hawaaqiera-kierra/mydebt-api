/**
 * Email delivery for verification and password-reset codes.
 *
 * EMAIL_MODE:
 * - "local"  -> no email; the API returns the code for a device notification.
 * - "email"  -> send through Brevo; never return the code to the client.
 *
 * Brevo is used over HTTPS because Render may block outbound SMTP ports.
 */
const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const BREVO_ACCOUNT_ENDPOINT = 'https://api.brevo.com/v3/account';

/** Trims whitespace and accidental surrounding quotes from dashboard values. */
function cleanEnv(value) {
  return String(value || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

const EMAIL_MODE = String(process.env.EMAIL_MODE || 'local').toLowerCase() === 'email'
  ? 'email'
  : 'local';
const EMAIL_NAME = cleanEnv(process.env.EMAIL_NAME) || 'MyDebt';
const EMAIL_FROM = cleanEnv(process.env.EMAIL_FROM);
const BREVO_API_KEY = cleanEnv(process.env.BREVO_API_KEY);
const EMAIL_CONFIGURED =
  EMAIL_MODE === 'local' ? true : Boolean(BREVO_API_KEY && EMAIL_FROM);

let credentialStatus = {
  checked: EMAIL_MODE !== 'email',
  ok: EMAIL_MODE !== 'email',
  status: EMAIL_MODE === 'email' ? 0 : 200,
};

/**
 * One startup check so Render logs clearly say whether the API key is valid.
 * It never logs the key itself.
 */
async function checkBrevoCredentials() {
  if (EMAIL_MODE !== 'email') return credentialStatus;
  if (!BREVO_API_KEY || !EMAIL_FROM) {
    credentialStatus = { checked: true, ok: false, status: 0 };
    console.error('Brevo credential check: BREVO_API_KEY or EMAIL_FROM is missing.');
    return credentialStatus;
  }

  try {
    const response = await fetch(BREVO_ACCOUNT_ENDPOINT, {
      headers: { accept: 'application/json', 'api-key': BREVO_API_KEY },
    });
    const detail = await response.text().catch(() => '');
    // A restricted key may be allowed to send transactional email but not read
    // /v3/account. In that case Brevo returns 403 even though sending works.
    const ok = response.ok || response.status === 403;
    credentialStatus = {
      checked: true,
      ok,
      status: response.status,
    };
    if (response.status === 403) {
      console.log(
        'Brevo credential check: key accepted, account endpoint is restricted (403).'
      );
    } else if (!response.ok) {
      console.error(
        `Brevo credential check failed (${response.status}): ${detail.slice(0, 300)}`
      );
    } else {
      console.log('Brevo credential check: API key accepted.');
    }
    return credentialStatus;
  } catch (error) {
    credentialStatus = { checked: true, ok: false, status: 0 };
    console.error('Brevo credential check failed:', error.message);
    return credentialStatus;
  }
}

function getBrevoCredentialStatus() {
  return credentialStatus;
}

function htmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function emailContent(kind, code, expiresMinutes) {
  const isReset = kind === 'reset';
  const label = isReset ? 'password reset' : 'verification';
  const subject = isReset ? 'MyDebt password reset code' : 'MyDebt verification code';
  const safeCode = htmlEscape(code);
  const textContent =
    `Your MyDebt ${label} code is ${code}.\n\n` +
    `It expires in ${expiresMinutes} minutes.\n` +
    `If you did not request this, you can ignore this email.`;
  const htmlContent = `
    <div style="font-family:Arial,sans-serif;background:#f7f1e3;padding:28px;color:#304e21">
      <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
        <h1 style="margin:0 0 12px;font-size:22px">MyDebt</h1>
        <p style="margin:0 0 18px;font-size:14px;color:#5b6a4d">
          Use this code to continue your ${label}.
        </p>
        <div style="font-size:34px;font-weight:700;letter-spacing:8px;text-align:center;padding:18px;background:#eef4d9;border-radius:12px">
          ${safeCode}
        </div>
        <p style="margin:18px 0 0;font-size:13px;color:#5b6a4d">
          This code expires in ${expiresMinutes} minutes.
        </p>
        <p style="margin:8px 0 0;font-size:12px;color:#8a9680">
          If you did not request this email, you can ignore it.
        </p>
      </div>
    </div>
  `;
  return { subject, textContent, htmlContent };
}

async function sendViaBrevo({ to, subject, htmlContent, textContent }) {
  if (EMAIL_MODE !== 'email') return { skipped: true };
  if (!BREVO_API_KEY || !EMAIL_FROM) {
    throw new Error('Email is not configured. Set BREVO_API_KEY and EMAIL_FROM.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(BREVO_ENDPOINT, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: { name: EMAIL_NAME, email: EMAIL_FROM },
        to: [{ email: to }],
        subject,
        htmlContent,
        textContent,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      let providerCode = '';
      let providerMessage = '';
      try {
        const parsed = JSON.parse(detail);
        providerCode = String(parsed.code || '');
        providerMessage = String(parsed.message || '');
      } catch {
        providerMessage = detail.slice(0, 300);
      }
      console.error(
        `Brevo email failed (${response.status}) ${providerCode}: ${providerMessage}`
      );
      const error = new Error(providerMessage || 'Could not send the email.');
      error.providerStatus = response.status;
      error.providerCode = providerCode;
      throw error;
    }
    return { skipped: false };
  } finally {
    clearTimeout(timer);
  }
}

async function sendVerificationCodeEmail(to, code, expiresMinutes = 10) {
  const content = emailContent('verification', code, expiresMinutes);
  return sendViaBrevo({ to, ...content });
}

async function sendPasswordResetEmail(to, code, expiresMinutes = 30) {
  const content = emailContent('reset', code, expiresMinutes);
  return sendViaBrevo({ to, ...content });
}

module.exports = {
  EMAIL_MODE,
  EMAIL_CONFIGURED,
  checkBrevoCredentials,
  getBrevoCredentialStatus,
  sendVerificationCodeEmail,
  sendPasswordResetEmail,
};
