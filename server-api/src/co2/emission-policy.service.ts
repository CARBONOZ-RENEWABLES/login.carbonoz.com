import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EPolicyStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { Co2NotifyService } from './co2-notify.service';
import { countryCode, gridRegionOf } from './countries';
import { ProposePolicyDto } from './dto';
import {
  creatorMayApprove,
  isObjectId,
  REQUIRED_APPROVALS,
} from './emission-factor.service';

/**
 * Country policies (design 6, D11): a proposal (by an admin or by discovery)
 * is a DRAFT; two distinct admins approve it; it then becomes the country's
 * ACTIVE policy and the previous one is SUPERSEDED. No ACTIVE policy = the
 * country is unavailable.
 */
@Injectable()
export class EmissionPolicyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notify: Co2NotifyService,
    private readonly config: ConfigService,
  ) {}

  /** The country's ACTIVE policy (newest activation wins a brief overlap). */
  active(country: string) {
    return this.prisma.emissionCountryPolicy.findFirst({
      where: { countryCode: country, status: EPolicyStatus.ACTIVE },
      orderBy: { activatedAt: 'desc' },
    });
  }

  async list(country?: string) {
    const rows = await this.prisma.emissionCountryPolicy.findMany({
      where: country ? { countryCode: country.toUpperCase() } : {},
      orderBy: [{ countryCode: 'asc' }, { createdAt: 'desc' }],
      take: 1000,
    });
    const approvals = await this.prisma.emissionPolicyApproval.findMany({
      where: { policyId: { in: rows.map((r) => r.id) } },
      orderBy: { at: 'asc' },
    });
    return rows.map((r) => ({
      ...r,
      approvals: approvals.filter((a) => a.policyId === r.id),
    }));
  }

  private validated(dto: ProposePolicyDto) {
    const country = countryCode(dto.countryCode);
    if (!country)
      throw new BadRequestException(
        'countryCode is not an ISO 3166-1 alpha-2 code',
      );
    const regions = [
      ...new Set((dto.regions ?? []).map((r) => gridRegionOf(country, r))),
    ];
    if (regions.some((r) => !r))
      throw new BadRequestException(`regions must look like "${country}-NAME"`);
    if (dto.regionRequired && !regions.length)
      throw new BadRequestException('regionRequired needs the list of regions');
    return {
      countryCode: country,
      basis: dto.basis,
      regionRequired: !!dto.regionRequired,
      regions: regions as string[],
      maxCarryForwardYears: dto.maxCarryForwardYears ?? 2,
      allowEarlierYears: !!dto.allowEarlierYears,
      allowDerived: !!dto.allowDerived,
      allowedNonGovernmentalSources: [
        ...new Set(
          (dto.allowedNonGovernmentalSources ?? [])
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ],
      proposalNote: dto.proposalNote?.trim() || null,
    };
  }

  async propose(dto: ProposePolicyDto, actorId: string) {
    const data = this.validated(dto);
    // One open proposal per country: two drafts would split the approvals,
    // and the later activation would silently replace the earlier one.
    const open = await this.prisma.emissionCountryPolicy.findFirst({
      where: { countryCode: data.countryCode, status: EPolicyStatus.DRAFT },
      select: { id: true },
    });
    if (open)
      throw new ConflictException(
        `A proposal for ${data.countryCode} is already open: approve or reject it first`,
      );
    const p = await this.prisma.emissionCountryPolicy.create({
      data: {
        ...data,
        status: EPolicyStatus.DRAFT,
        proposedBy: actorId,
      },
    });
    await this.notify.audit('EmissionCountryPolicy', p.id, 'propose', actorId, {
      countryCode: p.countryCode,
      basis: p.basis,
    });
    return p;
  }

  private async get(id: string) {
    if (!isObjectId(id)) throw new NotFoundException('Policy not found');
    const p = await this.prisma.emissionCountryPolicy.findUnique({
      where: { id },
    });
    if (!p) throw new NotFoundException('Policy not found');
    return p;
  }

  async approve(id: string, actorId: string) {
    const p = await this.get(id);
    if (p.status !== EPolicyStatus.DRAFT)
      throw new ConflictException(`A ${p.status} policy cannot be approved`);
    if (p.proposedBy === actorId && !creatorMayApprove(this.config))
      throw new ForbiddenException(
        'The admin who proposed a policy cannot approve it',
      );
    try {
      await this.prisma.emissionPolicyApproval.create({
        data: { policyId: id, adminId: actorId },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002')
        throw new ConflictException(
          'You already approved this policy; a second admin must approve it',
        );
      throw e;
    }
    await this.notify.audit('EmissionCountryPolicy', id, 'approve', actorId);
    const count = await this.prisma.emissionPolicyApproval.count({
      where: { policyId: id },
    });
    if (count >= REQUIRED_APPROVALS) {
      const now = new Date();
      const { count: changed } =
        await this.prisma.emissionCountryPolicy.updateMany({
          where: { id, status: EPolicyStatus.DRAFT },
          data: { status: EPolicyStatus.ACTIVE, activatedAt: now },
        });
      if (changed) {
        await this.prisma.emissionCountryPolicy.updateMany({
          where: {
            countryCode: p.countryCode,
            status: EPolicyStatus.ACTIVE,
            id: { not: id },
          },
          data: { status: EPolicyStatus.SUPERSEDED, supersededAt: now },
        });
        await this.notify.audit(
          'EmissionCountryPolicy',
          id,
          'activated',
          actorId,
        );
      }
    }
    return this.get(id);
  }

  async reject(id: string, actorId: string, reason: string) {
    const p = await this.get(id);
    if (p.status !== EPolicyStatus.DRAFT)
      throw new ConflictException('Only drafts can be rejected');
    await this.prisma.emissionCountryPolicy.update({
      where: { id },
      data: {
        status: EPolicyStatus.REJECTED,
        rejectedBy: actorId,
        rejectedAt: new Date(),
      },
    });
    await this.notify.audit('EmissionCountryPolicy', id, 'reject', actorId, {
      reason,
    });
    return this.get(id);
  }
}
