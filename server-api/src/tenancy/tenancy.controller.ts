import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  EBatterySource,
  EMachineCredentialType,
  ERole,
  Prisma,
  Site,
  User,
} from '@prisma/client';
import { GenericResponse } from 'src/__shared__/dto';
import { BATTERY_METRICS } from 'src/solar/read/battery-source';
import { AllowRoles, GetUser } from 'src/auth/decorators';
import { JwtGuard } from 'src/auth/guard/jwt.guard';
import { RolesGuard } from 'src/auth/guard/roles.guard';
import {
  MachineAuthService,
  sha256,
} from 'src/machine-auth/machine-auth.service';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  AddCustomerMemberDto,
  CreateCustomerDto,
  CreateInstallationDto,
  CreateMachineCredentialDto,
  CreateSiteDto,
  UpdateCustomerDto,
  UpdateInstallationDto,
  UpdateSiteDto,
} from './dto';
import { CurrentSite, SiteAccessGuard } from './site-access.guard';
import { isObjectId, TenancyService } from './tenancy.service';
import { findUserByEmail } from 'src/__shared__/utils/email';
import { prepareSsoUser, ssoEnabled } from 'src/auth/oidc/sso-users';
import {
  containsFilter,
  queryEnum,
  queryId,
  queryString,
} from 'src/__shared__/utils/query';
import { combinedStatus, installationStatus } from './installation-status';
import { countryCode as isoCountry, gridRegionOf } from 'src/co2/countries';
import { Co2NotifyService } from 'src/co2/co2-notify.service';

/** Fields of a machine credential that may leave the API (never secretHash). */
const CREDENTIAL_FIELDS = {
  id: true,
  installationId: true,
  type: true,
  clientId: true,
  active: true,
  label: true,
  createdAt: true,
  lastUsedAt: true,
  revokedAt: true,
} as const;

/** Member's account as the admin panel shows it; names live in UserInformation. */
const MEMBER_USER_FIELDS = {
  id: true,
  email: true,
  activeStatus: true,
  role: true,
  UserInformation: {
    select: { firstName: true, lastName: true },
    take: 1,
  },
} as const;

type MemberUser = {
  id: string;
  email: string | null;
  activeStatus: boolean;
  role: ERole;
  UserInformation: { firstName: string | null; lastName: string | null }[];
};

const memberView = <M extends { user: MemberUser }>({ user, ...m }: M) => {
  const { UserInformation, ...u } = user;
  return {
    ...m,
    user: {
      ...u,
      firstName: UserInformation[0]?.firstName ?? null,
      lastName: UserInformation[0]?.lastName ?? null,
    },
  };
};

const latest = (dates: (Date | null)[]) =>
  dates.reduce<Date | null>((a, d) => (d && (!a || d > a) ? d : a), null);

function credentialStatus(c: {
  active: boolean;
  revokedAt: Date | null;
}): 'active' | 'revoked' {
  return c.active && !c.revokedAt ? 'active' : 'revoked';
}

@Controller()
@ApiTags('sites')
@UseGuards(JwtGuard, RolesGuard)
@AllowRoles(ERole.USER, ERole.ADMIN)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized' })
export class SitesController {
  constructor(private readonly tenancy: TenancyService) {}

  @ApiOkResponse({ description: 'Customers the signed-in user belongs to' })
  @Get('customers/me')
  async myCustomers(@GetUser() user: User) {
    const rows = await this.tenancy.membershipsFor(user);
    return new GenericResponse(
      'customers',
      rows.map((m) => ({ ...m.customer, role: m.role })),
    );
  }

  @ApiOkResponse({ description: 'Sites the signed-in user may access' })
  @Get('sites')
  async sites(@GetUser() user: User) {
    return new GenericResponse('sites', await this.tenancy.sitesFor(user));
  }

  @UseGuards(SiteAccessGuard)
  @Get('sites/:siteId')
  async site(@CurrentSite() site: Site) {
    return new GenericResponse('site', site);
  }
}

/** Provisioning: customers, members, sites, installations and device credentials. */
@Controller('admin')
@ApiTags('admin')
@UseGuards(JwtGuard, RolesGuard)
@AllowRoles(ERole.ADMIN)
@ApiBearerAuth()
export class AdminTenancyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenancy: TenancyService,
    private readonly machines: MachineAuthService,
    private readonly co2Notify: Co2NotifyService,
  ) {}

  /**
   * CO₂ location of a site (design 6): an ISO alpha-2 code picked by an admin
   * (never derived from the free-text `country`) and an optional grid region
   * of that country. null clears; a cleared country clears the region too.
   */
  private co2Location(
    dto: { countryCode?: string | null; gridRegion?: string | null },
    current?: { countryCode: string | null; gridRegion: string | null },
  ): { countryCode?: string | null; gridRegion?: string | null } {
    if (dto.countryCode === undefined && dto.gridRegion === undefined)
      return {};
    let country = current?.countryCode ?? null;
    const out: { countryCode?: string | null; gridRegion?: string | null } = {};
    if (dto.countryCode !== undefined) {
      if (dto.countryCode === null || dto.countryCode.trim() === '') {
        return { countryCode: null, gridRegion: null };
      }
      country = isoCountry(dto.countryCode);
      if (!country)
        throw new BadRequestException(
          'countryCode is not an ISO 3166-1 alpha-2 code',
        );
      out.countryCode = country;
      // A new country invalidates a region of the old one.
      if (
        dto.gridRegion === undefined &&
        current?.gridRegion &&
        !current.gridRegion.startsWith(`${country}-`)
      )
        out.gridRegion = null;
    }
    if (dto.gridRegion !== undefined) {
      if (dto.gridRegion === null || dto.gridRegion.trim() === '')
        out.gridRegion = null;
      else {
        if (!country)
          throw new BadRequestException('Set countryCode before gridRegion');
        const region = gridRegionOf(country, dto.gridRegion);
        if (!region)
          throw new BadRequestException(
            `gridRegion must look like "${country}-NAME"`,
          );
        out.gridRegion = region;
      }
    }
    return out;
  }

  private id(v: string, what: string) {
    if (!isObjectId(v)) throw new NotFoundException(`${what} not found`);
    return v;
  }

  /**
   * A systemId routes SolarBMS data (machine credentials, the Raspberry
   * ingest bridge), so it must belong to exactly one installation. Trimmed;
   * empty = none. The partial unique index (scripts/installation-system-id-index.js)
   * is the database-level guard against a race between two requests.
   */
  private async freeSystemId(
    raw: string | undefined,
    exceptInstallationId?: string,
  ): Promise<string | null> {
    const systemId = raw?.trim() || null;
    if (!systemId) return null;
    const taken = await this.prisma.installation.findFirst({
      where: {
        externalSystemId: systemId,
        ...(exceptInstallationId && { id: { not: exceptInstallationId } }),
      },
      select: { id: true },
    });
    if (taken)
      throw new ConflictException(
        `systemId "${systemId}" is already used by another installation`,
      );
    return systemId;
  }

  @ApiOkResponse({
    description:
      'Customers with member/site/installation counts, last activity and status',
  })
  @Get('customers')
  async customers(@Query('q') q?: unknown) {
    const search = queryString(q, 'q');
    const data = await this.prisma.customer.findMany({
      where: search
        ? {
            OR: [
              { name: containsFilter(search) },
              ...(isObjectId(search) ? [{ id: search }] : []),
            ],
          }
        : undefined,
      orderBy: { createdAt: 'desc' },
      include: {
        members: {
          include: {
            user: { select: MEMBER_USER_FIELDS },
          },
        },
        sites: {
          select: {
            id: true,
            name: true,
            installations: { select: { active: true, lastSeenAt: true } },
          },
        },
      },
    });
    return new GenericResponse(
      'customers',
      data.map(({ sites, ...c }) => {
        const installs = sites.flatMap((x) => x.installations);
        return {
          ...c,
          members: c.members.map(memberView),
          sites: sites.map(({ id, name }) => ({ id, name })),
          memberCount: c.members.length,
          siteCount: sites.length,
          installationCount: installs.length,
          lastActivityAt: latest(installs.map((i) => i.lastSeenAt)),
          status: combinedStatus(installs),
        };
      }),
    );
  }

  @ApiOkResponse({ description: 'One customer with members and sites' })
  @Get('customers/:customerId')
  async customer(@Param('customerId') customerId: string) {
    this.id(customerId, 'Customer');
    const c = await this.prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        members: {
          orderBy: { createdAt: 'asc' },
          include: {
            user: { select: MEMBER_USER_FIELDS },
          },
        },
        sites: {
          orderBy: { createdAt: 'asc' },
          include: {
            installations: {
              select: {
                id: true,
                name: true,
                kind: true,
                active: true,
                lastSeenAt: true,
                externalSystemId: true,
              },
            },
          },
        },
      },
    });
    if (!c) throw new NotFoundException('Customer not found');
    return new GenericResponse('customer', {
      ...c,
      members: c.members.map(memberView),
      sites: c.sites.map((site) => ({
        ...site,
        status: combinedStatus(site.installations),
        lastSeenAt: latest(site.installations.map((i) => i.lastSeenAt)),
        installations: site.installations.map((i) => ({
          ...i,
          status: installationStatus(i),
        })),
      })),
    });
  }

  @Patch('customers/:customerId')
  async updateCustomer(
    @Param('customerId') customerId: string,
    @Body() dto: UpdateCustomerDto,
  ) {
    this.id(customerId, 'Customer');
    const { count } = await this.prisma.customer.updateMany({
      where: { id: customerId },
      data: { name: dto.name, type: dto.type },
    });
    if (!count) throw new NotFoundException('Customer not found');
    return new GenericResponse(
      'customer',
      await this.prisma.customer.findUnique({ where: { id: customerId } }),
    );
  }

  @ApiCreatedResponse({ description: 'Customer created' })
  @Post('customers')
  async createCustomer(@Body() dto: CreateCustomerDto) {
    if (dto.ownerUserId && (dto.type ?? 'INDIVIDUAL') === 'INDIVIDUAL') {
      const c = await this.tenancy.ensurePersonalCustomer(
        dto.ownerUserId,
        dto.name,
      );
      return new GenericResponse('customer', c);
    }
    if (dto.ownerUserId) {
      const u = await this.prisma.user.findUnique({
        where: { id: dto.ownerUserId },
      });
      if (!u) throw new NotFoundException('User not found');
    }
    const data = await this.prisma.customer.create({
      data: {
        name: dto.name,
        type: dto.type ?? 'INDIVIDUAL',
        ...(dto.ownerUserId && {
          members: { create: { userId: dto.ownerUserId, role: 'OWNER' } },
        }),
      },
    });
    return new GenericResponse('customer', data);
  }

  @Post('customers/:customerId/members')
  async addMember(
    @Param('customerId') customerId: string,
    @Body() dto: AddCustomerMemberDto,
  ) {
    this.id(customerId, 'Customer');
    // MongoDB has no foreign keys: check the customer exists before linking to it.
    if (!(await this.prisma.customer.findUnique({ where: { id: customerId } })))
      throw new NotFoundException('Customer not found');
    let user = dto.userId
      ? await this.prisma.user.findUnique({ where: { id: dto.userId } })
      : dto.email
      ? await findUserByEmail(this.prisma, dto.email)
      : null;
    // With SSO the person exists in Keycloak, maybe not here yet: prepare the
    // account so access is ready at their first sign-in.
    if (!user && dto.email && !dto.userId && ssoEnabled())
      user = (await prepareSsoUser(this.prisma, dto.email)).user;
    if (!user) throw new NotFoundException('User not found');
    const data = await this.prisma.customerMember.upsert({
      where: { customerId_userId: { customerId, userId: user.id } },
      create: { customerId, userId: user.id, role: dto.role ?? 'VIEWER' },
      update: { role: dto.role ?? undefined },
    });
    return new GenericResponse('member', data);
  }

  @HttpCode(200)
  @Delete('customers/:customerId/members/:userId')
  async removeMember(
    @Param('customerId') customerId: string,
    @Param('userId') userId: string,
  ) {
    this.id(customerId, 'Customer');
    this.id(userId, 'User');
    await this.prisma.customerMember.deleteMany({
      where: { customerId, userId },
    });
    return new GenericResponse('member removed', null);
  }

  @Post('customers/:customerId/sites')
  async createSite(
    @Param('customerId') customerId: string,
    @Body() dto: CreateSiteDto,
  ) {
    this.id(customerId, 'Customer');
    const c = await this.prisma.customer.findUnique({
      where: { id: customerId },
    });
    if (!c) throw new NotFoundException('Customer not found');
    const location = this.co2Location(dto);
    const { name, address, country, latitude, longitude, timezone } = dto;
    const rest = { name, address, country, latitude, longitude, timezone };
    return new GenericResponse(
      'site',
      await this.prisma.site.create({
        data: { ...rest, ...location, customerId },
      }),
    );
  }

  /**
   * Changes the site's time zone (the calendar of its energy history). Raw
   * readings are UTC instants and stay untouched. Cached energy days are
   * keyed by (site, timezone, day), so the next history request computes the
   * new zone's days from the readings; rows of the old zone stay correct for
   * it (backfill invalidation ignores the zone) and are reused if it returns.
   */
  @ApiOkResponse({
    description: 'Site time zone, location and/or battery source changed',
  })
  @Patch('sites/:siteId')
  async updateSite(
    @Param('siteId') siteId: string,
    @Body() dto: UpdateSiteDto,
    @GetUser() admin: User,
  ) {
    this.id(siteId, 'Site');
    const current =
      dto.countryCode !== undefined || dto.gridRegion !== undefined
        ? await this.prisma.site.findUnique({
            where: { id: siteId },
            select: { countryCode: true, gridRegion: true },
          })
        : null;
    if (
      (dto.countryCode !== undefined || dto.gridRegion !== undefined) &&
      !current
    )
      throw new NotFoundException('Site not found');
    const location = this.co2Location(dto, current ?? undefined);
    const data = {
      ...location,
      ...(dto.timezone !== undefined && { timezone: dto.timezone }),
      ...(dto.latitude !== undefined && { latitude: dto.latitude }),
      ...(dto.longitude !== undefined && { longitude: dto.longitude }),
      ...(await this.batterySourceChange(siteId, dto)),
    };
    if (!Object.keys(data).length)
      throw new BadRequestException('Nothing to change');
    // A location is a pair: both set, or both cleared.
    if ((dto.latitude === undefined) !== (dto.longitude === undefined))
      throw new BadRequestException('latitude and longitude go together');
    const { count } = await this.prisma.site.updateMany({
      where: { id: siteId },
      data,
    });
    if (!count) throw new NotFoundException('Site not found');
    if (Object.keys(location).length)
      await this.co2Notify.audit('Site', siteId, 'co2-location', admin.id, {
        from: current,
        to: location,
      });
    return new GenericResponse(
      'site',
      await this.prisma.site.findUnique({ where: { id: siteId } }),
    );
  }

  /**
   * Battery source change of a site (see solar/read/battery-source.ts):
   * - INVERTER or null: back to the default; both fields cleared.
   * - BMS: needs the sign (`bmsPowerPositive`), and the site's readings must
   *   actually carry a BMS power next to the inverter value; otherwise every
   *   battery figure would go missing.
   * Stored readings are never touched; cached energy days of the old source
   * are recomputed from them on the next request.
   */
  private async batterySourceChange(siteId: string, dto: UpdateSiteDto) {
    const { batterySource, bmsPowerPositive } = dto;
    if (batterySource === undefined) {
      if (bmsPowerPositive !== undefined)
        throw new BadRequestException(
          'bmsPowerPositive is set together with batterySource BMS',
        );
      return {};
    }
    if (batterySource === null || batterySource === EBatterySource.INVERTER) {
      if (bmsPowerPositive != null)
        throw new BadRequestException(
          'bmsPowerPositive only applies to batterySource BMS',
        );
      return { batterySource: null, bmsPowerPositive: null };
    }
    if (!bmsPowerPositive)
      throw new BadRequestException(
        'batterySource BMS needs bmsPowerPositive (CHARGING or DISCHARGING)',
      );
    const reported = await this.prisma.solarMetric.count({
      where: {
        siteId,
        deviceKind: 'SYSTEM',
        key: BATTERY_METRICS.SYSTEM.bms,
      },
    });
    if (!reported)
      throw new BadRequestException(
        `This site's readings carry no BMS battery power (${BATTERY_METRICS.SYSTEM.bms}); keep INVERTER`,
      );
    return { batterySource, bmsPowerPositive };
  }

  @ApiOkResponse({
    description: 'All sites with customer, installation count and status',
  })
  @Get('sites')
  async allSites(@Query('q') q?: unknown, @Query('customerId') cid?: unknown) {
    const search = queryString(q, 'q');
    const customerId = queryId(cid, 'customerId');
    const data = await this.prisma.site.findMany({
      where: {
        ...(customerId && { customerId }),
        ...(search && {
          OR: [
            { name: containsFilter(search) },
            { customer: { name: containsFilter(search) } },
            ...(isObjectId(search) ? [{ id: search }] : []),
          ],
        }),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        customer: { select: { id: true, name: true } },
        installations: {
          select: { id: true, name: true, active: true, lastSeenAt: true },
        },
      },
    });
    return new GenericResponse(
      'sites',
      data.map(({ installations, ...site }) => ({
        ...site,
        installationCount: installations.length,
        installations: installations.map((i) => ({
          ...i,
          status: installationStatus(i),
        })),
        lastSeenAt: latest(installations.map((i) => i.lastSeenAt)),
        status: combinedStatus(installations),
      })),
    );
  }

  @Get('sites/:siteId/installations')
  async installations(@Param('siteId') siteId: string) {
    this.id(siteId, 'Site');
    const data = await this.prisma.installation.findMany({
      where: { siteId },
      include: {
        // Never return secretHash.
        machineCredentials: { select: CREDENTIAL_FIELDS },
      },
    });
    return new GenericResponse('installations', data);
  }

  @Post('sites/:siteId/installations')
  async createInstallation(
    @Param('siteId') siteId: string,
    @Body() dto: CreateInstallationDto,
  ) {
    this.id(siteId, 'Site');
    const s = await this.prisma.site.findUnique({ where: { id: siteId } });
    if (!s) throw new NotFoundException('Site not found');
    const externalSystemId = await this.freeSystemId(dto.externalSystemId);
    const data = await this.prisma.installation
      .create({
        data: {
          siteId,
          name: dto.name,
          kind: dto.kind ?? 'SOLARBMS',
          externalSystemId,
        },
      })
      .catch(systemIdTaken);
    return new GenericResponse('installation', data);
  }

  @ApiOkResponse({
    description:
      'All installations with site, customer, credentials and device count',
  })
  @Get('installations')
  async allInstallations(
    @Query('q') q?: unknown,
    @Query('siteId') sid?: unknown,
    @Query('customerId') cid?: unknown,
  ) {
    const search = queryString(q, 'q');
    const siteId = queryId(sid, 'siteId');
    const customerId = queryId(cid, 'customerId');
    const data = await this.prisma.installation.findMany({
      where: {
        ...(siteId && { siteId }),
        ...(customerId && { site: { customerId } }),
        ...(search && {
          OR: [
            { name: containsFilter(search) },
            { externalSystemId: containsFilter(search) },
            { site: { name: containsFilter(search) } },
            ...(isObjectId(search) ? [{ id: search }] : []),
          ],
        }),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        site: {
          select: {
            id: true,
            name: true,
            customer: { select: { id: true, name: true } },
          },
        },
        machineCredentials: {
          select: CREDENTIAL_FIELDS,
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    const devices = data.length
      ? await this.prisma.solarDevice.groupBy({
          by: ['installationId'],
          where: { installationId: { in: data.map((i) => i.id) } },
          _count: { _all: true },
        })
      : [];
    const deviceCount = new Map(
      devices.map((d) => [d.installationId, d._count._all]),
    );
    return new GenericResponse(
      'installations',
      data.map((i) => ({
        ...i,
        status: installationStatus(i),
        deviceCount: deviceCount.get(i.id) ?? 0,
        activeCredentials: i.machineCredentials.filter(
          (c) => credentialStatus(c) === 'active',
        ).length,
        credentialLastUsedAt: latest(
          i.machineCredentials.map((c) => c.lastUsedAt),
        ),
      })),
    );
  }

  @Patch('installations/:installationId')
  async updateInstallation(
    @Param('installationId') installationId: string,
    @Body() dto: UpdateInstallationDto,
  ) {
    this.id(installationId, 'Installation');
    const externalSystemId =
      dto.externalSystemId !== undefined
        ? await this.freeSystemId(dto.externalSystemId, installationId)
        : undefined;
    const { count } = await this.prisma.installation
      .updateMany({
        where: { id: installationId },
        data: {
          name: dto.name,
          active: dto.active,
          ...(externalSystemId !== undefined && { externalSystemId }),
        },
      })
      .catch(systemIdTaken);
    if (!count) throw new NotFoundException('Installation not found');
    // Cached principals carry `active` and the bound systemId: drop them now.
    this.machines.forgetInstallation(installationId);
    return new GenericResponse(
      'installation',
      await this.prisma.installation.findUnique({
        where: { id: installationId },
      }),
    );
  }

  @ApiOkResponse({
    description: 'Machine credentials (metadata only, never secrets)',
  })
  @Get('credentials')
  async credentials(
    @Query('installationId') iid?: unknown,
    @Query('status') st?: unknown,
    @Query('q') q?: unknown,
  ) {
    const installationId = queryId(iid, 'installationId');
    const status = queryEnum(st, 'status', ['active', 'revoked'] as const);
    const search = queryString(q, 'q');
    const data = await this.prisma.machineCredential.findMany({
      where: {
        ...(installationId && { installationId }),
        ...(status === 'active' && { active: true, revokedAt: null }),
        ...(status === 'revoked' && {
          OR: [{ active: false }, { revokedAt: { not: null } }],
        }),
        ...(search && {
          AND: [
            {
              OR: [
                { clientId: containsFilter(search) },
                { label: containsFilter(search) },
                { installation: { name: containsFilter(search) } },
              ],
            },
          ],
        }),
      },
      orderBy: { createdAt: 'desc' },
      select: {
        ...CREDENTIAL_FIELDS,
        installation: {
          select: {
            id: true,
            name: true,
            active: true,
            externalSystemId: true,
            site: {
              select: {
                id: true,
                name: true,
                customer: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });
    return new GenericResponse(
      'credentials',
      data.map((c) => ({ ...c, status: credentialStatus(c) })),
    );
  }

  /**
   * One credential per device. For API_KEY the full key is in this response
   * only; Carbonoz keeps just a hash. For KEYCLOAK_CLIENT the secret lives in
   * Keycloak and only the client id is registered here.
   */
  @Post('installations/:installationId/credentials')
  async createCredential(
    @Param('installationId') installationId: string,
    @Body() dto: CreateMachineCredentialDto,
  ) {
    this.id(installationId, 'Installation');
    const inst = await this.prisma.installation.findUnique({
      where: { id: installationId },
    });
    if (!inst) throw new NotFoundException('Installation not found');

    if (dto.type === EMachineCredentialType.KEYCLOAK_CLIENT) {
      if (!dto.clientId)
        throw new BadRequestException(
          'clientId is required for KEYCLOAK_CLIENT',
        );
      const cred = await this.prisma.machineCredential.create({
        data: {
          installationId,
          type: dto.type,
          clientId: dto.clientId,
          label: dto.label,
        },
      });
      return new GenericResponse('credential', {
        id: cred.id,
        type: cred.type,
        clientId: cred.clientId,
      });
    }

    const key = MachineAuthService.newApiKey();
    const cred = await this.prisma.machineCredential.create({
      data: {
        installationId,
        type: EMachineCredentialType.API_KEY,
        clientId: key.clientId,
        secretHash: sha256(key.secret),
        label: dto.label,
      },
    });
    return new GenericResponse('credential (the apiKey is shown only once)', {
      id: cred.id,
      type: cred.type,
      clientId: cred.clientId,
      apiKey: key.apiKey,
    });
  }

  @HttpCode(200)
  @Delete('credentials/:credentialId')
  async revokeCredential(@Param('credentialId') credentialId: string) {
    this.id(credentialId, 'Credential');
    const { count } = await this.prisma.machineCredential.updateMany({
      where: { id: credentialId },
      data: { active: false, revokedAt: new Date() },
    });
    if (!count) throw new NotFoundException('Credential not found');
    this.machines.forget(credentialId);
    return new GenericResponse('credential revoked', null);
  }

  /**
   * API keys: issues a new key for the same installation and revokes the old
   * one in the same step; the new key is in this response only. Keycloak
   * client secrets are rotated in Keycloak, not here.
   */
  @Post('credentials/:credentialId/rotate')
  async rotateCredential(@Param('credentialId') credentialId: string) {
    this.id(credentialId, 'Credential');
    const old = await this.prisma.machineCredential.findUnique({
      where: { id: credentialId },
    });
    if (!old) throw new NotFoundException('Credential not found');
    if (old.type !== EMachineCredentialType.API_KEY)
      throw new BadRequestException(
        'Keycloak client credentials are rotated in Keycloak (regenerate the client secret)',
      );
    if (credentialStatus(old) !== 'active')
      throw new BadRequestException('Only an active credential can be rotated');
    const key = MachineAuthService.newApiKey();
    const rotate = () =>
      this.prisma.$transaction([
        this.prisma.machineCredential.create({
          data: {
            installationId: old.installationId,
            type: EMachineCredentialType.API_KEY,
            clientId: key.clientId,
            secretHash: sha256(key.secret),
            label: old.label,
          },
        }),
        this.prisma.machineCredential.update({
          where: { id: old.id },
          data: { active: false, revokedAt: new Date() },
        }),
      ]);
    // The machine guard updates lastUsedAt on this row while the Pi sends data;
    // MongoDB aborts a transaction that races it (P2034). An aborted
    // transaction wrote nothing, so it is simply retried.
    let cred: Awaited<ReturnType<typeof rotate>>[0];
    for (let attempt = 1; ; attempt++) {
      try {
        [cred] = await rotate();
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2034' || attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 20 * attempt));
      }
    }
    this.machines.forget(old.id);
    return new GenericResponse(
      'credential rotated (the apiKey is shown only once)',
      {
        id: cred.id,
        type: cred.type,
        clientId: cred.clientId,
        apiKey: key.apiKey,
        revokedCredentialId: old.id,
      },
    );
  }
}

/** The partial unique index rejected the systemId (two requests at once). */
function systemIdTaken(e: unknown): never {
  if (
    e instanceof Prisma.PrismaClientKnownRequestError &&
    (e.code === 'P2002' || /E11000|duplicate key/.test(e.message))
  )
    throw new ConflictException(
      'systemId is already used by another installation',
    );
  throw e;
}
