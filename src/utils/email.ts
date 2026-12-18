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
}): Promise<void> {
  if (!params.to) return;
  if (!transporter) {
    console.log(`[Email Preview] To: ${params.to} | Subject: ${params.subject}`);
    return;
  }

  try {
    await transporter.sendMail({
      from: env.EMAIL_FROM,
      to: params.to,
      subject: params.subject,
      html: params.html,
    });
  } catch (err) {
    console.error('[Email Send Error]', err);
  }
}
