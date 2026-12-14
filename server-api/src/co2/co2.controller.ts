import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  EEmissionTaskStatus,
  EFactorStatus,
  ERole,
  User,
} from '@prisma/client';
import { GenericResponse } from 'src/__shared__/dto';
import { AllowRoles, GetUser } from 'src/auth/decorators';
import { JwtGuard } from 'src/auth/guard/jwt.guard';
import { RolesGuard } from 'src/auth/guard/roles.guard';
import { PrismaService } from 'src/prisma/prisma.service';
import { CertificateSaleService } from './certificate-sale.service';
import { Co2CoverageService } from './co2-coverage.service';
import { Co2NotifyService } from './co2-notify.service';
import { ISO_COUNTRIES } from './countries';
import { DiscoveryService } from './discovery/discovery.service';
import {
  CloseTaskDto,
  CreateEmissionFactorDto,
  CreateSalePeriodDto,
  CreateSourceDto,
  LicenceReviewDto,
  SourceRevisionDto,
  ProposePolicyDto,
  ReasonDto,
  UpdateEmissionFactorDto,
  UpdateSourceDto,
  VerifyDto,
} from './dto';
import { EmissionFactorService, isObjectId } from './emission-factor.service';
import { EmissionPolicyService } from './emission-policy.service';
import { EmissionSourceService } from './emission-source.service';
import { FACTOR_UNITS } from './units';

const oneOf = <T extends string>(
  v: unknown,
  values: readonly T[],
): T | undefined =>
  typeof v === 'string' && (values as readonly string[]).includes(v)
    ? (v as T)
    : undefined;

/** Reference data for forms: ISO codes (names via Intl in the browser) and units. */
@Controller('co2')
@ApiTags('co2')
@UseGuards(JwtGuard, RolesGuard)
@AllowRoles(ERole.USER, ERole.ADMIN)
@ApiBearerAuth()
export class Co2ReferenceController {
  @Get('reference')
  reference() {
    return new GenericResponse('co2-reference', {
      countries: Object.keys(ISO_COUNTRIES),
      units: Object.keys(FACTOR_UNITS),
    });
  }
}

/** Admin side of the CO₂ estimate (design sections 6–9, 7a). */
@Controller('admin')
@ApiTags('admin-co2')
@UseGuards(JwtGuard, RolesGuard)
@AllowRoles(ERole.ADMIN)
@ApiBearerAuth()
export class AdminCo2Controller {
  constructor(
    private readonly factors: EmissionFactorService,
    private readonly policies: EmissionPolicyService,
    private readonly sources: EmissionSourceService,
    private readonly sales: CertificateSaleService,
    private readonly discovery: DiscoveryService,
    private readonly coverageService: Co2CoverageService,
    private readonly notify: Co2NotifyService,
    private readonly prisma: PrismaService,
  ) {}

  // ---- factors ----
  @Get('emission-factors')
  async listFactors(
    @Query('country') country?: string,
    @Query('status') status?: string,
  ) {
    return new GenericResponse(
      'emission-factors',
      await this.factors.list({
        countryCode: typeof country === 'string' ? country : undefined,
        status: oneOf(status, Object.values(EFactorStatus)),
      }),
    );
  }

  @ApiOperation({
    summary:
      'Enter a factor as DRAFT (never used until two other admins verify it)',
  })
  @Post('emission-factors')
  async createFactor(
    @Body() dto: CreateEmissionFactorDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.createDraft(dto, user.id),
    );
  }

  @Patch('emission-factors/:id')
  async updateFactor(
    @Param('id') id: string,
    @Body() dto: UpdateEmissionFactorDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.updateDraft(id, dto, user.id),
    );
  }

  @ApiOperation({
    summary:
      'Record your verification; the second distinct admin makes it VERIFIED',
  })
  @Post('emission-factors/:id/verify')
  async verifyFactor(
    @Param('id') id: string,
    @Body() dto: VerifyDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.verify(id, user.id, dto.checked, dto.revision),
    );
  }

  @Post('emission-factors/:id/reject')
  async rejectFactor(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.reject(id, user.id, dto.reason),
    );
  }

  @Post('emission-factors/:id/withdraw')
  async withdrawFactor(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.withdraw(id, user.id, dto.reason),
    );
  }

  @Post('emission-factors/:id/revoke-display')
  async revokeDisplay(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.revokeDisplay(id, user.id, dto.reason),
    );
  }

  @ApiOperation({
    summary:
      'Create a DRAFT correction; the old factor stays in use until it is verified',
  })
  @Post('emission-factors/:id/correct')
  async correctFactor(
    @Param('id') id: string,
    @Body() dto: UpdateEmissionFactorDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-factor',
      await this.factors.correct(id, dto, user.id),
    );
  }

  // ---- country policies ----
  @Get('emission-policies')
  async listPolicies(@Query('country') country?: string) {
    return new GenericResponse(
      'emission-policies',
      await this.policies.list(
        typeof country === 'string' ? country : undefined,
      ),
    );
  }

  @Post('emission-policies')
  async proposePolicy(@Body() dto: ProposePolicyDto, @GetUser() user: User) {
    return new GenericResponse(
      'emission-policy',
      await this.policies.propose(dto, user.id),
    );
  }

  @Post('emission-policies/:id/approve')
  async approvePolicy(@Param('id') id: string, @GetUser() user: User) {
    return new GenericResponse(
      'emission-policy',
      await this.policies.approve(id, user.id),
    );
  }

  @Post('emission-policies/:id/reject')
  async rejectPolicy(
    @Param('id') id: string,
    @Body() dto: ReasonDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-policy',
      await this.policies.reject(id, user.id, dto.reason),
    );
  }

  // ---- discovery sources ----
  @Get('emission-sources')
  async listSources() {
    return new GenericResponse('emission-sources', await this.sources.list());
  }

  @ApiOperation({ summary: 'Add a source (created disabled)' })
  @Post('emission-sources')
  async createSource(@Body() dto: CreateSourceDto, @GetUser() user: User) {
    return new GenericResponse(
      'emission-source',
      await this.sources.create(dto, user.id),
    );
  }

  @Patch('emission-sources/:id')
  async updateSource(
    @Param('id') id: string,
    @Body() dto: UpdateSourceDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-source',
      await this.sources.update(id, dto, user.id),
    );
  }

  @Get('emission-sources/:id/checks')
  async sourceChecks(@Param('id') id: string) {
    await this.sources.get(id);
    return new GenericResponse(
      'emission-source-checks',
      await this.sources.checks(id),
    );
  }

  @Post('emission-sources/:id/licence-review')
  async licenceReview(
    @Param('id') id: string,
    @Body() dto: LicenceReviewDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-source',
      await this.sources.reviewLicence(id, user.id, dto.note, dto.revision),
    );
  }

  @Post('emission-sources/:id/approve')
  async approveSource(
    @Param('id') id: string,
    @Body() dto: SourceRevisionDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-source',
      await this.sources.approve(id, user.id, dto.revision),
    );
  }

  @Post('emission-sources/:id/enable')
  async enableSource(
    @Param('id') id: string,
    @Body() dto: SourceRevisionDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'emission-source',
      await this.sources.setEnabled(id, true, user.id, dto.revision),
    );
  }

  @Post('emission-sources/:id/disable')
  async disableSource(@Param('id') id: string, @GetUser() user: User) {
    return new GenericResponse(
      'emission-source',
      await this.sources.setEnabled(id, false, user.id),
    );
  }

  @ApiOperation({
    summary: 'Check one enabled source now (same rules as the daily job)',
  })
  @Post('emission-sources/:id/check-now')
  async checkNow(@Param('id') id: string, @GetUser() user: User) {
    await this.sources.get(id);
    const result = await this.discovery.runOne(id);
    await this.notify.audit('EmissionSource', id, 'check-now', user.id, {
      outcome: result?.outcome ?? 'busy',
    });
    return new GenericResponse(
      'emission-source-check',
      result ?? {
        sourceId: id,
        outcome: 'busy',
        note: 'Another discovery run is in progress',
      },
    );
  }

  // ---- tasks, coverage, notifications, audit ----
  @Get('emission-tasks')
  async tasks(@Query('status') status?: string) {
    const s =
      oneOf(status, Object.values(EEmissionTaskStatus)) ??
      EEmissionTaskStatus.OPEN;
    return new GenericResponse(
      'emission-tasks',
      await this.prisma.emissionTask.findMany({
        where: { status: s },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }),
    );
  }

  @Post('emission-tasks/:id/close')
  async closeTask(
    @Param('id') id: string,
    @Body() dto: CloseTaskDto,
    @GetUser() user: User,
  ) {
    if (!isObjectId(id)) throw new NotFoundException('Task not found');
    const { count } = await this.prisma.emissionTask.updateMany({
      where: { id, status: EEmissionTaskStatus.OPEN },
      data: {
        status: dto.status,
        closedBy: user.id,
        closedAt: new Date(),
        closeNote: dto.note ?? null,
      },
    });
    if (!count) throw new NotFoundException('Open task not found');
    await this.notify.audit(
      'EmissionTask',
      id,
      `close-${dto.status.toLowerCase()}`,
      user.id,
      { note: dto.note ?? null },
    );
    return new GenericResponse(
      'emission-task',
      await this.prisma.emissionTask.findUnique({ where: { id } }),
    );
  }

  @Get('emission-coverage')
  async coverage() {
    return new GenericResponse(
      'emission-coverage',
      await this.coverageService.coverage(),
    );
  }

  @Get('notifications')
  async notifications(@GetUser() user: User, @Query('unread') unread?: string) {
    return new GenericResponse(
      'notifications',
      await this.notify.list(user.id, unread === 'true'),
    );
  }

  @Post('notifications/:id/read')
  async readNotification(@Param('id') id: string, @GetUser() user: User) {
    if (!isObjectId(id)) throw new NotFoundException('Notification not found');
    await this.notify.markRead(id, user.id);
    return new GenericResponse('notification', { id, read: true });
  }

  @Get('emission-audit')
  async audit(
    @Query('entity') entity?: string,
    @Query('entityId') entityId?: string,
  ) {
    return new GenericResponse(
      'emission-audit',
      await this.prisma.emissionAuditEntry.findMany({
        where: {
          ...(typeof entity === 'string' && { entity }),
          ...(typeof entityId === 'string' && { entityId }),
        },
        orderBy: { at: 'desc' },
        take: 500,
      }),
    );
  }

  // ---- certificate sale periods (D5) ----
  @Get('sites/:siteId/certificate-sales')
  async listSales(@Param('siteId') siteId: string) {
    if (!isObjectId(siteId)) throw new NotFoundException('Site not found');
    return new GenericResponse(
      'certificate-sales',
      await this.sales.list(siteId),
    );
  }

  @Post('sites/:siteId/certificate-sales')
  async createSale(
    @Param('siteId') siteId: string,
    @Body() dto: CreateSalePeriodDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'certificate-sale',
      await this.sales.create(siteId, dto, user.id),
    );
  }

  @Post('sites/:siteId/certificate-sales/:saleId/verify')
  async verifySale(
    @Param('siteId') siteId: string,
    @Param('saleId') saleId: string,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'certificate-sale',
      await this.sales.verify(siteId, saleId, user.id),
    );
  }

  @Post('sites/:siteId/certificate-sales/:saleId/withdraw')
  async withdrawSale(
    @Param('siteId') siteId: string,
    @Param('saleId') saleId: string,
    @Body() dto: ReasonDto,
    @GetUser() user: User,
  ) {
    return new GenericResponse(
      'certificate-sale',
      await this.sales.withdraw(siteId, saleId, user.id, dto.reason),
    );
  }
}
