import { Global, Injectable, Logger, Module } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../../common/config';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}

@Injectable()
export class MailService {
  private readonly log = new Logger('Mail');
  private transport: Transporter | undefined;
  /** En tests se reemplaza por una lista en memoria. */
  outbox: Mail[] | null = null;

  async send(mail: Mail): Promise<void> {
    if (this.outbox) {
      this.outbox.push(mail);
      return;
    }
    this.transport ??= nodemailer.createTransport(config().SMTP_URL);
    await this.transport.sendMail({ from: config().MAIL_FROM, ...mail });
    this.log.log(`Email enviado: ${mail.subject}`); // sin destinatario ni contenido en los logs
  }

  /** Para avisos que no tienen que cortar la operación si el email falla. */
  sendInBackground(mail: Mail) {
    this.send(mail).catch((e: Error) => this.log.error(`No se pudo enviar el email "${mail.subject}": ${e.message}`));
  }
}

@Global()
@Module({ providers: [MailService], exports: [MailService] })
export class MailModule {}
