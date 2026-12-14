import { absent } from './absent';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EFactorOrigin,
  EFactorStatus,
  EmissionFactor,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { Co2NotifyService } from './co2-notify.service';
import { countryCode, gridRegionOf } from './countries';
import { watchUrlProblem } from './discovery/fetcher';
import { CreateEmissionFactorDto, UpdateEmissionFactorDto } from './dto';
import { toGramsPerKwh } from './units';

/** Verifications needed before a factor (or policy, source) is used (D6, D11, D12). */
export const REQUIRED_APPROVALS = 2;

export const isObjectId = (v: string) => /^[a-f0-9]{24}$/i.test(v);

/** Whoever created a record may be one of its two approvers only when explicitly allowed (open question for Felix). */
export const creatorMayApprove = (config: ConfigService) =>
  config.get('EMISSION_CREATOR_MAY_VERIFY') === 'true';

type FactorData = Omit<
  Prisma.EmissionFactorUncheckedCreateInput,
  'id' | 'status' | 'createdAt' | 'createdBy'
>;

/**
 * Emission factors (design sections 6–7): DRAFT → two distinct admins verify →
 * VERIFIED. Verified records are never edited; a correction is a new DRAFT
 * that supersedes the old record when it is verified. Every change is audited.
 */
@Injectable()
export class EmissionFactorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notify: Co2NotifyService,
    private readonly config: ConfigService,
  ) {}

  /** Validated, normalised factor data; throws 400 with the reason. */
  normalise(dto: CreateEmissionFactorDto): FactorData {
    const country = countryCode(dto.countryCode);
    if (!country)
      throw new BadRequestException(
        'countryCode is not an ISO 3166-1 alpha-2 code',
      );
    let region: string | null = null;
    if (dto.gridRegion != null && dto.gridRegion !== '') {
      region = gridRegionOf(country, dto.gridRegion);
      if (!region)
        throw new BadRequestException(
          `gridRegion must look like "${country}-NAME"`,
        );
    }
    if (dto.origin === EFactorOrigin.DERIVED && !dto.derivation?.trim())
      throw new BadRequestException(
        'A DERIVED factor needs its derivation (formula and inputs)',
      );
    // EMISSION_DISCOVERY_ALLOW_LOOPBACK: tests only (drafts imported from the local fixture server).
    const urlProblem = watchUrlProblem(
      dto.sourceUrl,
      this.config.get('EMISSION_DISCOVERY_ALLOW_LOOPBACK') === 'true',
    );
    if (urlProblem) throw new BadRequestException(`sourceUrl: ${urlProblem}`);
    let gPerKwh: number;
    try {
      gPerKwh = toGramsPerKwh(dto.value, dto.unit);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    return {
      countryCode: country,
      gridRegion: region,
      basis: dto.basis,
      basisDetail: dto.basisDetail?.trim() || null,
      gas: dto.gas,
      includesUpstream: dto.includesUpstream,
      denominator: dto.denominator,
      year: dto.year,
      month: dto.month ?? null,
      value: dto.value,
      unit: dto.unit,
      gPerKwh,
      dataStatus: dto.dataStatus,
      origin: dto.origin,
      derivation: dto.derivation?.trim() || null,
      publisher: dto.publisher.trim(),
      publisherKind: dto.publisherKind,
      title: dto.title.trim(),
      edition: dto.edition?.trim() || null,
      sourceUrl: dto.sourceUrl.trim(),
      sourceLocator: dto.sourceLocator.trim(),
      publishedAt: dto.publishedAt ? new Date(dto.publishedAt) : null,
      retrievedAt: new Date(dto.retrievedAt),
      licence: dto.licence.trim(),
      displayPermitted: dto.displayPermitted,
      validUntil: dto.validUntil ? new Date(dto.validUntil) : null,
      note: dto.note?.trim() || null,
    };
  }

  async get(id: string) {
    if (!isObjectId(id)) throw new NotFoundException('Factor not found');
    const f = await this.prisma.emissionFactor.findUnique({ where: { id } });
    if (!f) throw new NotFoundException('Factor not found');
    return f;
  }

  async list(q: { countryCode?: string; status?: EFactorStatus }) {
    const rows = await this.prisma.emissionFactor.findMany({
      where: {
        ...(q.countryCode && { countryCode: q.countryCode.toUpperCase() }),
        ...(q.status && { status: q.status }),
      },
      orderBy: [
        { countryCode: 'asc' },
        { year: 'desc' },
        { createdAt: 'desc' },
      ],
      take: 1000,
    });
    const verifications = await this.prisma.emissionFactorVerification.findMany(
      {
        where: { factorId: { in: rows.map((r) => r.id) } },
        orderBy: { at: 'asc' },
      },
    );
    return rows.map((r) => ({
      ...r,
      // Only verifications of the current revision count (and are shown).
      verifications: verifications.filter(
        (v) => v.factorId === r.id && v.revision === r.revision,
      ),
    }));
  }

  async createDraft(dto: CreateEmissionFactorDto, actorId: string) {
    const data = this.normalise(dto);
    const f = await this.prisma.emissionFactor.create({
      data: { ...data, status: EFactorStatus.DRAFT, createdBy: actorId },
    });
    await this.notify.audit('EmissionFactor', f.id, 'create-draft', actorId, {
      countryCode: f.countryCode,
      year: f.year,
      gPerKwh: f.gPerKwh,
    });
    return f;
  }

  /** Drafts only. Any change clears earlier verifications: they checked other values. */
  async updateDraft(id: string, dto: UpdateEmissionFactorDto, actorId: string) {
    const f = await this.get(id);
    if (f.status !== EFactorStatus.DRAFT)
      throw new ConflictException(
        'Only drafts can be edited; correct a verified factor instead',
      );
    const merged = { ...this.asDto(f), ...dto } as CreateEmissionFactorDto;
    const data = this.normalise(merged);
    // A new revision: verifications of earlier revisions no longer count,
    // even one that lands while this edit runs. The editor may not verify.
    const { count } = await this.prisma.emissionFactor.updateMany({
      where: { id, status: EFactorStatus.DRAFT, revision: f.revision },
      data: {
        ...data,
        revision: { increment: 1 },
        ...(!f.editors.includes(actorId) && { editors: { push: actorId } }),
      },
    });
    if (!count)
      throw new ConflictException(
        'The draft changed meanwhile or is no longer a draft; reload it',
      );
    await this.prisma.emissionFactorVerification.deleteMany({
      where: { factorId: id },
    });
    await this.notify.audit('EmissionFactor', id, 'edit-draft', actorId, {
      fields: Object.keys(dto),
    });
    return this.get(id);
  }

  private asDto(f: EmissionFactor): CreateEmissionFactorDto {
    return {
      countryCode: f.countryCode,
      gridRegion: f.gridRegion,
      basis: f.basis,
      basisDetail: f.basisDetail ?? undefined,
      gas: f.gas,
      includesUpstream: f.includesUpstream,
      denominator: f.denominator,
      year: f.year,
      month: f.month,
      value: f.value,
      unit: f.unit,
      dataStatus: f.dataStatus,
      origin: f.origin,
      derivation: f.derivation ?? undefined,
      publisher: f.publisher,
      publisherKind: f.publisherKind,
      title: f.title,
      edition: f.edition ?? undefined,
      sourceUrl: f.sourceUrl,
      sourceLocator: f.sourceLocator,
      publishedAt: f.publishedAt?.toISOString(),
      retrievedAt: f.retrievedAt.toISOString(),
      licence: f.licence,
      displayPermitted: f.displayPermitted,
      validUntil: f.validUntil?.toISOString() ?? null,
      note: f.note ?? undefined,
    };
  }

  /**
   * One admin's verification. The second distinct admin makes the factor
   * VERIFIED; a verified correction supersedes the factor it corrects.
   */
  async verify(id: string, actorId: string, checked: string, revision: number) {
    const f = await this.get(id);
    if (f.status !== EFactorStatus.DRAFT)
      throw new ConflictException(`A ${f.status} factor cannot be verified`);
    if (f.revision !== revision)
      throw new ConflictException(
        'The draft was edited after you opened it; review the new values and verify again',
      );
    if (
      (f.createdBy === actorId || f.editors.includes(actorId)) &&
      !creatorMayApprove(this.config)
    )
      throw new ForbiddenException(
        'The admin who entered or edited a factor cannot verify it',
      );
    if (f.correctsId) {
      const base = await this.prisma.emissionFactor.findUnique({
        where: { id: f.correctsId },
      });
      if (base?.supersededAt)
        throw new ConflictException(
          'The factor this draft corrects was already replaced by another correction',
        );
      if (base?.displayPermitted && !f.displayPermitted)
        throw new ConflictException(
          'This correction is not marked as displayable, but the factor it replaces is: verifying it would remove the estimates. Edit the draft’s display permission after the licence review, or withdraw the current factor deliberately.',
        );
    }
    try {
      await this.prisma.emissionFactorVerification.create({
        data: {
          factorId: id,
          adminId: actorId,
          checked: checked.trim(),
          revision: f.revision,
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002')
        throw new ConflictException(
          'You already verified this factor; a second admin must verify it',
        );
      throw e;
    }
    await this.notify.audit('EmissionFactor', id, 'verify', actorId, {
      checked,
      revision: f.revision,
    });
    const count = await this.prisma.emissionFactorVerification.count({
      where: { factorId: id, revision: f.revision },
    });
    if (count >= REQUIRED_APPROVALS) {
      const now = new Date();
      const { count: changed } = await this.prisma.emissionFactor.updateMany({
        where: { id, status: EFactorStatus.DRAFT, revision: f.revision },
        data: { status: EFactorStatus.VERIFIED, verifiedAt: now },
      });
      if (changed) {
        await this.notify.audit('EmissionFactor', id, 'verified', actorId);
        if (f.correctsId)
          await this.prisma.emissionFactor.updateMany({
            where: { id: f.correctsId, ...absent('supersededAt') },
            data: { supersededAt: now, supersededById: id },
          });
      }
    }
    return this.get(id);
  }

  async reject(id: string, actorId: string, reason: string) {
    const f = await this.get(id);
    if (f.status !== EFactorStatus.DRAFT)
      throw new ConflictException('Only drafts can be rejected');
    await this.prisma.emissionFactor.update({
      where: { id },
      data: {
        status: EFactorStatus.REJECTED,
        rejectedBy: actorId,
        rejectedAt: new Date(),
        statusReason: reason,
      },
    });
    await this.notify.audit('EmissionFactor', id, 'reject', actorId, {
      reason,
    });
    return this.get(id);
  }

  /** A verified factor found wrong or no longer valid. One admin may withdraw (it only removes data). */
  async withdraw(id: string, actorId: string, reason: string) {
    const f = await this.get(id);
    if (f.status !== EFactorStatus.VERIFIED)
      throw new ConflictException('Only verified factors can be withdrawn');
    await this.prisma.emissionFactor.update({
      where: { id },
      data: {
        status: EFactorStatus.WITHDRAWN,
        withdrawnBy: actorId,
        withdrawnAt: new Date(),
        statusReason: reason,
      },
    });
    await this.notify.audit('EmissionFactor', id, 'withdraw', actorId, {
      reason,
    });
    return this.get(id);
  }

  /** The licence no longer allows display: one admin may switch display off (allowing it again needs a correction). */
  async revokeDisplay(id: string, actorId: string, reason: string) {
    const f = await this.get(id);
    if (!f.displayPermitted) return f;
    await this.prisma.emissionFactor.update({
      where: { id },
      data: { displayPermitted: false, statusReason: reason },
    });
    // Pending corrections copied the permission: they must not bring display back.
    const pending = await this.prisma.emissionFactor.findMany({
      where: {
        correctsId: id,
        status: EFactorStatus.DRAFT,
        displayPermitted: true,
      },
      select: { id: true },
    });
    for (const d of pending) {
      await this.prisma.emissionFactor.update({
        where: { id: d.id },
        data: { displayPermitted: false, revision: { increment: 1 } },
      });
      await this.prisma.emissionFactorVerification.deleteMany({
        where: { factorId: d.id },
      });
    }
    await this.notify.audit('EmissionFactor', id, 'revoke-display', actorId, {
      reason,
      pendingCorrections: pending.map((d) => d.id),
    });
    return this.get(id);
  }

  /** New DRAFT correcting a verified factor; the old one stays in use until the draft is verified. */
  async correct(id: string, dto: UpdateEmissionFactorDto, actorId: string) {
    const base = await this.get(id);
    if (base.status !== EFactorStatus.VERIFIED || base.supersededAt)
      throw new ConflictException(
        'Only a current verified factor can be corrected',
      );
    const data = this.normalise({
      ...this.asDto(base),
      ...dto,
    } as CreateEmissionFactorDto);
    const f = await this.prisma.emissionFactor.create({
      data: {
        ...data,
        status: EFactorStatus.DRAFT,
        createdBy: actorId,
        correctsId: id,
      },
    });
    await this.notify.audit(
      'EmissionFactor',
      f.id,
      'create-correction',
      actorId,
      {
        corrects: id,
        fields: Object.keys(dto),
      },
    );
    return f;
  }
}
