import nodemailer from 'nodemailer';
import { env } from '../config/env.js';

const isEmailConfigured = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);

const transporter = isEmailConfigured
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: {
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
      },
    })
  : null;

export async function sendEmailNotification(params: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (!params.to) return { ok: false, error: 'Missing recipient email.' };
  if (!transporter) {
    console.log(`[Email Preview] To: ${params.to} | Subject: ${params.subject}`);
    return { ok: false, error: 'SMTP is not configured on the server.' };
  }

  try {
    const info = await transporter.sendMail({
      from: env.EMAIL_FROM,
      to: params.to,
      subject: params.subject,
      html: params.html,
    });
    const accepted = Array.isArray(info.accepted) && info.accepted.length > 0;
    console.log('[Email Sent]', params.to, info.messageId, info.response);
    return accepted ? { ok: true } : { ok: false, error: 'Recipient rejected by mail server.' };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'SMTP send error';
    console.error('[Email Send Error]', message);
    return { ok: false, error: message };
  }
}
