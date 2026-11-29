import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly transporter;

  constructor() {
    const user = process.env.EMAIL_USER;
    const pass = process.env.EMAIL_PASS;
    this.transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST || 'smtp.example.com',
      port: parseInt(process.env.EMAIL_PORT || '587', 10),
      secure: process.env.EMAIL_SECURE === 'true',
      // Omit `auth` entirely for unauthenticated relays (Mailpit, local
      // postfix, …). Passing an empty auth object makes nodemailer attempt
      // AUTH PLAIN with no credentials and fail with "Missing credentials".
      ...(user || pass ? { auth: { user, pass } } : {}),
    });
    this.logger.log('Email service initialized');
  }

  async sendTransactionalEmail(
    to: string,
    subject: string,
    html: string,
  ): Promise<void> {
    const mailOptions = {
      from: process.env.EMAIL_FROM || 'no-reply@deplogram.app',
      to,
      subject,
      html,
    };

    try {
      await this.transporter.sendMail(mailOptions);
      this.logger.log(`Email sent to ${to}`);
    } catch (error) {
      this.logger.error(`Failed to send email to ${to}`, error as Error);
      throw new Error('Failed to send email');
    }
  }
}
