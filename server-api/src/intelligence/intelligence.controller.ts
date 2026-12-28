import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ERole } from '@prisma/client';
import { GenericResponse } from 'src/__shared__/dto';
import { IAppConfig } from 'src/__shared__/interfaces';
import { queryString } from 'src/__shared__/utils/query';
import { AllowRoles } from 'src/auth/decorators';
import { JwtGuard } from 'src/auth/guard/jwt.guard';
import { RolesGuard } from 'src/auth/guard/roles.guard';
import { isObjectId } from 'src/tenancy/tenancy.service';
import { IntelligenceService } from './intelligence.service';

/**
 * Learning Charging Engine, M1: admin-only, read-only data foundation.
 * Behind INTELLIGENCE_FEATURE_VIEW_ENABLED (default off): while off, both
 * endpoints answer 404 as if they didn't exist.
 */
@Controller('admin/intelligence')
@ApiTags('admin')
@UseGuards(JwtGuard, RolesGuard)
@AllowRoles(ERole.ADMIN)
@ApiBearerAuth()
export class IntelligenceController {
  private readonly enabled: boolean;
  constructor(
    private readonly intelligence: IntelligenceService,
    config: ConfigService<IAppConfig>,
  ) {
    this.enabled = !!config.get('intelligence')?.featureViewEnabled;
  }

  private site(siteId: string) {
    if (!this.enabled) throw new NotFoundException();
    if (!isObjectId(siteId)) throw new NotFoundException('Site not found');
    return siteId;
  }

  @ApiOperation({
    summary:
      'Site-hour feature view (v1): energy, SoC, coverage and flags per local hour',
  })
  @Get('sites/:siteId/hours')
  async hours(
    @Param('siteId') siteId: string,
    @Query('from') from?: unknown,
    @Query('to') to?: unknown,
  ) {
    const id = this.site(siteId);
    const { series } = await this.intelligence.hours(id, {
      from: queryString(from, 'from', 10),
      to: queryString(to, 'to', 10),
    });
    return new GenericResponse('intelligence-site-hours', series);
  }

  @ApiOperation({
    summary:
      'Data-quality report (v1): coverage, gaps, signals, checks and missing dependencies',
  })
  @Get('sites/:siteId/quality')
  async quality(
    @Param('siteId') siteId: string,
    @Query('from') from?: unknown,
    @Query('to') to?: unknown,
  ) {
    const id = this.site(siteId);
    return new GenericResponse(
      'intelligence-quality',
      await this.intelligence.quality(id, {
        from: queryString(from, 'from', 10),
        to: queryString(to, 'to', 10),
      }),
    );
  }
}
