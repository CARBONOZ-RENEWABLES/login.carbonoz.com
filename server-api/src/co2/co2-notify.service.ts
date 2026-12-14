import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ERole, Prisma } from '@prisma/client';
import { MailsService } from 'src/mails/mails.service';
import { PrismaService } from 'src/prisma/prisma.service';

export interface NotificationInput {
  kind: string;
  title: string;
  body: string;
  link?: string;
  /** Same key = same notification: created (and e-mailed) once. */
  dedupeKey: string;
}

/**
 * Audit trail and admin notifications for the CO₂ data (D13: in-app and
 * e-mail). In-app notifications are stored once per dedupe key; e-mail goes to
 * active ADMIN accounts unless EMISSION_EMAIL_NOTIFICATIONS=false. A failing
 * mail never fails the caller (MailsService logs the SMTP reason).
 */
@Injectable()
export class Co2NotifyService {
  private readonly logger = new Logger(Co2NotifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mails: MailsService,
    private readonly config: ConfigService,
  ) {}

  async audit(
    entity: string,
    entityId: string,
    action: string,
    actorId: string,
    detail?: Prisma.InputJsonValue,
  ) {
    await this.prisma.emissionAuditEntry.create({
      data: { entity, entityId, action, actorId, detail },
    });
  }

  private get emailEnabled() {
    return this.config.get('EMISSION_EMAIL_NOTIFICATIONS') !== 'false';
  }

  /** Creates the notification unless its key exists; true when new. */
  async notify(n: NotificationInput): Promise<boolean> {
    try {
      await this.prisma.adminNotification.create({
        data: { ...n, readBy: [] },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return false; // already notified
      throw e;
    }
    if (this.emailEnabled) await this.email(n);
    return true;
  }

  private async email(n: NotificationInput) {
    const admins = await this.prisma.user.findMany({
      where: { role: ERole.ADMIN, activeStatus: true, email: { not: null } },
      select: { email: true },
    });
    const to = admins.map((a) => a.email).filter((e): e is string => !!e);
    if (!to.length) return;
    const from =
      this.config.get('EMISSION_EMAIL_FROM') ??
      '"No Reply" <solar-autopilot@carbonoz.com>';
    const base = (this.config.get<string>('FRONTED_URL') ?? '').replace(
      /\/+$/,
      '',
    );
    const absolute = (link?: string | null) =>
      !link
        ? null
        : /^https?:\/\//.test(link) || !base
        ? link
        : `${base}${link}`;
    // One message per admin: recipients don't see each other's addresses.
    let sent = 0;
    for (const address of to) {
      const res = await this.mails
        .sendMail(
          address,
          `CarbonOz CO₂ data: ${n.title}`,
          from,
          { title: n.title, body: n.body, link: absolute(n.link) },
          'co2.notification.template.hbs',
        )
        .catch(() => null);
      if (res?.message === 'Email sent successfully') sent++;
    }
    if (sent)
      await this.prisma.adminNotification.update({
        where: { dedupeKey: n.dedupeKey },
        data: { emailedAt: new Date() },
      });
    if (sent < to.length)
      this.logger.warn(
        `Notification e-mail not sent to ${to.length - sent} admin(s): ${
          n.kind
        }`,
      );
  }

  list(adminId: string, unreadOnly = false, take = 100) {
    return this.prisma.adminNotification
      .findMany({
        where: unreadOnly ? { NOT: { readBy: { has: adminId } } } : {},
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(take, 1), 500),
      })
      .then((rows) =>
        rows.map(({ readBy, ...r }) => ({
          ...r,
          read: readBy.includes(adminId),
        })),
      );
  }

  async markRead(id: string, adminId: string) {
    const n = await this.prisma.adminNotification.findUnique({ where: { id } });
    if (!n || n.readBy.includes(adminId)) return;
    await this.prisma.adminNotification.update({
      where: { id },
      data: { readBy: { push: adminId } },
    });
  }
}
