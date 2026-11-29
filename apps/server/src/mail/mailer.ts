import type { FastifyBaseLogger } from 'fastify';
import nodemailer from 'nodemailer';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/** Sends over SMTP (Mailpit in compose: no auth, no TLS). */
export class SmtpMailer implements Mailer {
  private readonly transport;

  constructor(
    host: string,
    port: number,
    private readonly from: string,
  ) {
    this.transport = nodemailer.createTransport({ host, port, secure: false, ignoreTLS: true });
  }

  async send(message: MailMessage): Promise<void> {
    await this.transport.sendMail({ from: this.from, ...message });
  }
}

/** No SMTP configured (plain local dev): the email goes to the server log instead. */
export class LogMailer implements Mailer {
  constructor(private readonly log: FastifyBaseLogger) {}

  send(message: MailMessage): Promise<void> {
    this.log.info(
      { to: message.to, subject: message.subject },
      `email (SMTP_HOST not set):\n${message.text}`,
    );
    return Promise.resolve();
  }
}

/** SMTP_HOST / SMTP_PORT / SMTP_FROM → SmtpMailer; without SMTP_HOST → LogMailer. */
export function mailerFromEnv(log: FastifyBaseLogger): Mailer {
  const host = process.env.SMTP_HOST;
  if (!host) return new LogMailer(log);
  return new SmtpMailer(
    host,
    Number(process.env.SMTP_PORT ?? 1025),
    process.env.SMTP_FROM ?? 'Chat <no-reply@chat.local>',
  );
}

/** Base URL for links in emails. Never taken from request headers (Host header injection). */
export function appUrl(): string {
  return (process.env.APP_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/+$/, '');
}
