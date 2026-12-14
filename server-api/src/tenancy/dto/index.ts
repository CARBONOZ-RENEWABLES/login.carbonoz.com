import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  EBatteryDirection,
  EBatterySource,
  ECustomerRole,
  ECustomerType,
  EInstallationKind,
  EMachineCredentialType,
} from '@prisma/client';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsMongoId,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { IsIanaTimeZone } from 'src/__shared__/utils/timezone';

export class CreateCustomerDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name: string;

  @ApiPropertyOptional({ enum: ECustomerType })
  @IsOptional()
  @IsEnum(ECustomerType)
  type?: ECustomerType;

  @ApiPropertyOptional({
    description: 'Existing Carbonoz user to add as OWNER',
  })
  @IsOptional()
  @IsMongoId()
  ownerUserId?: string;
}

export class AddCustomerMemberDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  userId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ enum: ECustomerRole })
  @IsOptional()
  @IsEnum(ECustomerRole)
  role?: ECustomerRole;
}

export class CreateSiteDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  country?: string;

  @ApiPropertyOptional({
    example: 'DE',
    description:
      'ISO 3166-1 alpha-2 code used for the CO₂ estimate (selects the country emission factor). Never derived from `country`.',
  })
  @IsOptional()
  @IsString()
  countryCode?: string;

  @ApiPropertyOptional({
    example: 'MY-PENINSULAR',
    description: 'Grid region, where the country policy needs one',
  })
  @IsOptional()
  @IsString()
  gridRegion?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @ApiProperty({
    example: 'Europe/Berlin',
    description:
      'IANA time zone of the installation: sets the calendar days, months and years of its energy history.',
  })
  @IsIanaTimeZone()
  timezone: string;
}

/** Time zone, location (weather and solar forecast) and battery source are editable after creation. */
export class UpdateSiteDto {
  @ApiPropertyOptional({ example: 'Africa/Kigali' })
  // Left out = unchanged; null or invalid = 400 (a site always has a zone).
  @ValidateIf((_, v) => v !== undefined)
  @IsIanaTimeZone()
  timezone?: string;

  @ApiPropertyOptional({ example: -20.16, description: 'null clears it' })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @ApiPropertyOptional({ example: 57.5, description: 'null clears it' })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @ApiPropertyOptional({
    enum: EBatterySource,
    nullable: true,
    description:
      'Which reading is the battery power (energy history, alerts, live values, charts). ' +
      'INVERTER or null = the default (inverter sum). BMS needs bmsPowerPositive.',
  })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsEnum(EBatterySource)
  batterySource?: EBatterySource | null;

  @ApiPropertyOptional({
    enum: EBatteryDirection,
    description:
      'With BMS: what a positive BMS power means at this site (measured, e.g. against the state of charge).',
  })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsEnum(EBatteryDirection)
  bmsPowerPositive?: EBatteryDirection | null;

  @ApiPropertyOptional({
    nullable: true,
    example: 'DE',
    description:
      'ISO 3166-1 alpha-2 code for the CO₂ estimate; null clears it (and the grid region)',
  })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsString()
  countryCode?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    example: 'MY-PENINSULAR',
    description: 'null clears it',
  })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsString()
  gridRegion?: string | null;
}

export class CreateInstallationDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name: string;

  @ApiPropertyOptional({ enum: EInstallationKind })
  @IsOptional()
  @IsEnum(EInstallationKind)
  kind?: EInstallationKind;

  @ApiPropertyOptional({ description: 'systemId the SolarBMS device reports' })
  @IsOptional()
  @IsString()
  externalSystemId?: string;
}

export class CreateMachineCredentialDto {
  @ApiProperty({ enum: EMachineCredentialType })
  @IsEnum(EMachineCredentialType)
  type: EMachineCredentialType;

  @ApiPropertyOptional({
    description: 'Keycloak client id (required for KEYCLOAK_CLIENT)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  clientId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  label?: string;
}

export class UpdateCustomerDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({ enum: ECustomerType })
  @IsOptional()
  @IsEnum(ECustomerType)
  type?: ECustomerType;
}

export class UpdateInstallationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({
    description: 'systemId the SolarBMS device reports; empty string clears it',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  externalSystemId?: string;

  @ApiPropertyOptional({
    description:
      'false blocks ingestion for every credential of this installation',
  })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
