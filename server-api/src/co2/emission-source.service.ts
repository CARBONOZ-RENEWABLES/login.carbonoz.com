import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ESourceAccess, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { Co2NotifyService } from './co2-notify.service';
import { countryCode } from './countries';
import { mappingProblems } from './discovery/mapping';
import { watchUrlProblem } from './discovery/fetcher';
import { CreateSourceDto, UpdateSourceDto } from './dto';
import {
  creatorMayApprove,
  isObjectId,
  REQUIRED_APPROVALS,
} from './emission-factor.service';

/** Tests only: lets the e2e suite use a local fixture server. Never set in production. */
export const allowLoopback = (config: ConfigService) =>
  config.get('EMISSION_DISCOVERY_ALLOW_LOOPBACK') === 'true';

/**
 * Approved discovery sources (design 7a, D12). A source is created disabled.
 * It can be enabled only after an admin recorded the licence and access-terms
 * review and two distinct admins approved it. Changing what is fetched or how
 * it is read (URLs, format, mapping, licence) disables it and clears the
 * review and approvals.
 */
const CHANGED =
  'The source settings changed after you opened them: reload and check them again';

@Injectable()
export class EmissionSourceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notify: Co2NotifyService,
    private readonly config: ConfigService,
  ) {}

  list() {
    return this.prisma.emissionSource.findMany({ orderBy: { name: 'asc' } });
  }

  async get(id: string) {
    if (!isObjectId(id)) throw new NotFoundException('Source not found');
    const s = await this.prisma.emissionSource.findUnique({ where: { id } });
    if (!s) throw new NotFoundException('Source not found');
    return s;
  }

  checks(id: string, take = 50) {
    return this.prisma.emissionSourceCheck.findMany({
      where: { sourceId: id },
      orderBy: { checkedAt: 'desc' },
      take: Math.min(Math.max(take, 1), 500),
    });
  }

  private validated(dto: CreateSourceDto) {
    const urls = [
      ...new Set(dto.watchUrls.map((u) => u.trim()).filter(Boolean)),
    ];
    if (!urls.length)
      throw new BadRequestException('At least one watch URL is required');
    for (const u of urls) {
      const p = watchUrlProblem(u, allowLoopback(this.config));
      if (p) throw new BadRequestException(`${u}: ${p}`);
    }
    const countries = (dto.countries ?? []).map((c) => countryCode(c));
    if (countries.some((c) => !c))
      throw new BadRequestException(
        'countries must be ISO 3166-1 alpha-2 codes',
      );
    if (dto.access === ESourceAccess.DATASET) {
      if (urls.length !== 1)
        throw new BadRequestException(
          'A DATASET source reads exactly one file URL',
        );
      const problems = mappingProblems(dto.format, dto.mapping);
      if (problems.length)
        throw new BadRequestException(`mapping: ${problems.join('; ')}`);
    }
    return {
      name: dto.name.trim(),
      publisher: dto.publisher.trim(),
      publisherKind: dto.publisherKind,
      access: dto.access,
      watchUrls: urls,
      format: dto.access === ESourceAccess.DATASET ? dto.format ?? null : null,
      // Kept (unused) when a source becomes WATCH_ONLY; `access` decides how it is read.
      mapping:
        dto.access === ESourceAccess.DATASET
          ? (dto.mapping as Prisma.InputJsonValue)
          : undefined,
      countries: [...new Set(countries as string[])],
      licence: dto.licence.trim(),
      checkEveryHours: dto.checkEveryHours ?? 24,
    };
  }

  async create(dto: CreateSourceDto, actorId: string) {
    const s = await this.prisma.emissionSource.create({
      data: {
        ...this.validated(dto),
        enabled: false,
        approvedBy: [],
        createdBy: actorId,
      },
    });
    await this.notify.audit('EmissionSource', s.id, 'create', actorId, {
      name: s.name,
    });
    return s;
  }

  async update(id: string, dto: UpdateSourceDto, actorId: string) {
    const s = await this.get(id);
    if (dto.revision !== undefined && dto.revision !== s.revision)
      throw new ConflictException(CHANGED);
    const merged: CreateSourceDto = {
      name: dto.name ?? s.name,
      publisher: dto.publisher ?? s.publisher,
      publisherKind: dto.publisherKind ?? s.publisherKind,
      access: dto.access ?? s.access,
      watchUrls: dto.watchUrls ?? s.watchUrls,
      format: dto.format ?? s.format ?? undefined,
      mapping:
        dto.mapping ??
        ((s.mapping ?? undefined) as Record<string, unknown> | undefined),
      countries: dto.countries ?? s.countries,
      licence: dto.licence ?? s.licence,
      checkEveryHours: dto.checkEveryHours ?? s.checkEveryHours,
    };
    const data = this.validated(merged);
    const material = (
      [
        'access',
        'watchUrls',
        'format',
        'mapping',
        'licence',
        'publisher',
        'publisherKind',
        'countries',
      ] as const
    ).some((k) => dto[k] !== undefined);
    // Conditional on the revision read above: a review, approval or enable
    // racing this change either lands before it (and is reset) or is refused.
    const { count } = await this.prisma.emissionSource.updateMany({
      where: { id, revision: s.revision },
      data: {
        ...data,
        ...(material && {
          revision: { increment: 1 },
          enabled: false,
          approvedBy: [],
          licenceReviewedBy: null,
          licenceReviewedAt: null,
          licenceNote: null,
          // Earlier fingerprints were read with the old URL/mapping: the next
          // check imports the file again even if it did not change.
          configChangedAt: new Date(),
        }),
      },
    });
    if (!count) throw new ConflictException(CHANGED);
    await this.notify.audit(
      'EmissionSource',
      id,
      material ? 'update-reset-approvals' : 'update',
      actorId,
      {
        fields: Object.keys(dto),
      },
    );
    return this.get(id);
  }

  async reviewLicence(
    id: string,
    actorId: string,
    note: string,
    revision: number,
  ) {
    const s = await this.get(id);
    if (s.revision !== revision) throw new ConflictException(CHANGED);
    const { count } = await this.prisma.emissionSource.updateMany({
      where: { id, revision },
      data: {
        licenceReviewedBy: actorId,
        licenceReviewedAt: new Date(),
        licenceNote: note.trim(),
      },
    });
    if (!count) throw new ConflictException(CHANGED);
    await this.notify.audit('EmissionSource', id, 'licence-review', actorId, {
      note,
      revision,
    });
    return this.get(id);
  }

  async approve(id: string, actorId: string, revision: number) {
    const s = await this.get(id);
    if (s.revision !== revision) throw new ConflictException(CHANGED);
    if (!s.licenceReviewedAt)
      throw new ConflictException(
        'Record the licence and access-terms review first',
      );
    if (s.createdBy === actorId && !creatorMayApprove(this.config))
      throw new ForbiddenException(
        'The admin who added a source cannot approve it',
      );
    if (s.approvedBy.includes(actorId))
      throw new ConflictException(
        'You already approved this source; a second admin must approve it',
      );
    // Only onto the revision the admin approved, and only once per admin.
    const { count } = await this.prisma.emissionSource.updateMany({
      where: { id, revision, NOT: { approvedBy: { has: actorId } } },
      data: { approvedBy: { push: actorId } },
    });
    if (!count) {
      const now = await this.get(id);
      throw new ConflictException(
        now.revision !== revision
          ? CHANGED
          : 'You already approved this source; a second admin must approve it',
      );
    }
    await this.notify.audit('EmissionSource', id, 'approve', actorId, {
      revision,
    });
    return this.get(id);
  }

  async setEnabled(
    id: string,
    enabled: boolean,
    actorId: string,
    revision?: number,
  ) {
    const s = await this.get(id);
    if (enabled) {
      if (revision === undefined || s.revision !== revision)
        throw new ConflictException(CHANGED);
      if (!s.licenceReviewedAt)
        throw new ConflictException(
          'The licence and access terms have not been reviewed',
        );
      if (new Set(s.approvedBy).size < REQUIRED_APPROVALS)
        throw new ConflictException(
          `${REQUIRED_APPROVALS} admins must approve the source first`,
        );
    }
    // Enabling applies only to the revision whose review and approvals were
    // checked above; a material change in between resets them and bumps it.
    const { count } = await this.prisma.emissionSource.updateMany({
      where: enabled ? { id, revision: s.revision } : { id },
      data: { enabled },
    });
    if (!count) throw new ConflictException(CHANGED);
    await this.notify.audit(
      'EmissionSource',
      id,
      enabled ? 'enable' : 'disable',
      actorId,
    );
    return this.get(id);
  }
}
