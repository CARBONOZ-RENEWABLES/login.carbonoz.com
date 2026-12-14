import { absent, allAbsent } from './absent';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Co2NotifyService } from './co2-notify.service';
import { CreateSalePeriodDto } from './dto';
import { isObjectId } from './emission-factor.service';

const validDay = (d: string) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
};

/**
 * Certificate sale periods (D5, design 6a). The platform cannot see sales in
 * the registry, so an admin records each period with registry or Redex
 * evidence and a second, different admin verifies it. Only verified, not
 * withdrawn periods hide the estimate.
 */
@Injectable()
export class CertificateSaleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notify: Co2NotifyService,
  ) {}

  list(siteId: string) {
    return this.prisma.certificateSalePeriod.findMany({
      where: { siteId },
      orderBy: { periodFrom: 'desc' },
    });
  }

  /** Verified, not withdrawn periods of a site (what hides estimates). */
  effective(siteId: string) {
    return this.prisma.certificateSalePeriod.findMany({
      where: { siteId, verifiedAt: { not: null }, ...absent('withdrawnAt') },
      select: { periodFrom: true, periodTo: true },
    });
  }

  async create(siteId: string, dto: CreateSalePeriodDto, actorId: string) {
    if (!isObjectId(siteId)) throw new NotFoundException('Site not found');
    if (!validDay(dto.periodFrom) || !validDay(dto.periodTo))
      throw new BadRequestException(
        'periodFrom and periodTo must be calendar days (YYYY-MM-DD)',
      );
    if (dto.periodFrom > dto.periodTo)
      throw new BadRequestException('periodFrom must not be after periodTo');
    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { id: true },
    });
    if (!site) throw new NotFoundException('Site not found');
    const p = await this.prisma.certificateSalePeriod.create({
      data: {
        siteId,
        periodFrom: dto.periodFrom,
        periodTo: dto.periodTo,
        registry: dto.registry.trim(),
        deviceRef: dto.deviceRef.trim(),
        evidenceRef: dto.evidenceRef.trim(),
        evidenceFile: dto.evidenceFile?.trim() || null,
        recordedBy: actorId,
      },
    });
    await this.notify.audit('CertificateSalePeriod', p.id, 'record', actorId, {
      siteId,
      periodFrom: p.periodFrom,
      periodTo: p.periodTo,
    });
    return p;
  }

  private async get(siteId: string, id: string) {
    if (!isObjectId(id)) throw new NotFoundException('Sale period not found');
    const p = await this.prisma.certificateSalePeriod.findUnique({
      where: { id },
    });
    if (!p || p.siteId !== siteId)
      throw new NotFoundException('Sale period not found');
    return p;
  }

  async verify(siteId: string, id: string, actorId: string) {
    const p = await this.get(siteId, id);
    if (p.withdrawnAt)
      throw new ConflictException('The sale period was withdrawn');
    if (p.verifiedAt)
      throw new ConflictException('The sale period is already verified');
    if (p.recordedBy === actorId)
      throw new ForbiddenException(
        'A second admin must verify the sale period',
      );
    const { count } = await this.prisma.certificateSalePeriod.updateMany({
      where: { id, ...allAbsent('verifiedAt', 'withdrawnAt') },
      data: { verifiedBy: actorId, verifiedAt: new Date() },
    });
    if (!count)
      throw new ConflictException('The sale period changed meanwhile');
    await this.notify.audit('CertificateSalePeriod', id, 'verify', actorId);
    return this.get(siteId, id);
  }

  /**
   * An unverified period has no effect and one admin may withdraw it. A
   * verified one hides estimates for sold generation: withdrawing it would
   * show them again (a possible double claim), so it needs two admins: the
   * first call requests, a different admin's call confirms.
   */
  async withdraw(siteId: string, id: string, actorId: string, reason: string) {
    const p = await this.get(siteId, id);
    if (p.withdrawnAt) return p;
    if (p.verifiedAt && !p.withdrawRequestedBy) {
      const { count } = await this.prisma.certificateSalePeriod.updateMany({
        where: { id, ...allAbsent('withdrawnAt', 'withdrawRequestedBy') },
        data: {
          withdrawRequestedBy: actorId,
          withdrawRequestedAt: new Date(),
          withdrawRequestedReason: reason,
        },
      });
      if (!count)
        throw new ConflictException('The sale period changed meanwhile');
      await this.notify.audit(
        'CertificateSalePeriod',
        id,
        'request-withdraw',
        actorId,
        { reason },
      );
      await this.notify.notify({
        kind: 'sale-withdraw-requested',
        title: `Withdrawal of a verified certificate sale requested (${p.periodFrom} – ${p.periodTo})`,
        body: `A second admin must confirm. Until then the CO₂ estimate stays hidden for these days.\nReason: ${reason}`,
        link: `/admin/co2?tab=sales&site=${siteId}`,
        dedupeKey: `sale-withdraw-requested:${id}:${Date.now()}`,
      });
      return this.get(siteId, id);
    }
    if (p.verifiedAt && p.withdrawRequestedBy === actorId)
      throw new ForbiddenException(
        'A second admin must confirm the withdrawal of a verified sale period',
      );
    const { count } = await this.prisma.certificateSalePeriod.updateMany({
      where: { id, ...absent('withdrawnAt') },
      data: { withdrawnBy: actorId, withdrawnAt: new Date() },
    });
    if (!count) return this.get(siteId, id);
    await this.notify.audit('CertificateSalePeriod', id, 'withdraw', actorId, {
      reason,
      requestedBy: p.withdrawRequestedBy ?? null,
    });
    // Withdrawing a verified sale shows estimates again for those days: every admin is told.
    if (p.verifiedAt)
      await this.notify.notify({
        kind: 'sale-withdrawn',
        title: `Certificate sale period withdrawn (${p.periodFrom} – ${p.periodTo})`,
        body: `A verified certificate sale period of a site was withdrawn. CO₂ estimates are shown again for these days.\nReason: ${reason}`,
        link: '/admin/co2?tab=sales',
        dedupeKey: `sale-withdrawn:${id}`,
      });
    return this.get(siteId, id);
  }
}
