import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  EEmissionBasis,
  EEmissionDenominator,
  EEmissionGas,
  EFactorDataStatus,
  EFactorOrigin,
  EPublisherKind,
  ESourceAccess,
} from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { FACTOR_UNITS } from './units';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class CreateEmissionFactorDto {
  @ApiProperty({ example: 'DE', description: 'ISO 3166-1 alpha-2' })
  @IsString()
  @Matches(/^[A-Za-z]{2}$/)
  countryCode: string;

  @ApiPropertyOptional({ example: 'MY-PENINSULAR', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(43)
  gridRegion?: string | null;

  @ApiProperty({ enum: EEmissionBasis })
  @IsEnum(EEmissionBasis)
  basis: EEmissionBasis;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  basisDetail?: string;

  @ApiProperty({ enum: EEmissionGas })
  @IsEnum(EEmissionGas)
  gas: EEmissionGas;

  @ApiProperty()
  @IsBoolean()
  includesUpstream: boolean;

  @ApiProperty({ enum: EEmissionDenominator })
  @IsEnum(EEmissionDenominator)
  denominator: EEmissionDenominator;

  @ApiProperty({ example: 2025 })
  @IsInt()
  @Min(1990)
  @Max(2100)
  year: number;

  @ApiPropertyOptional({ example: 3, description: '1–12 for monthly factors' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  month?: number | null;

  @ApiProperty({ example: 344, description: 'As published' })
  @IsNumber()
  @Min(0)
  value: number;

  @ApiProperty({ enum: Object.keys(FACTOR_UNITS) })
  @IsIn(Object.keys(FACTOR_UNITS))
  unit: string;

  @ApiProperty({ enum: EFactorDataStatus })
  @IsEnum(EFactorDataStatus)
  dataStatus: EFactorDataStatus;

  @ApiProperty({ enum: EFactorOrigin })
  @IsEnum(EFactorOrigin)
  origin: EFactorOrigin;

  @ApiPropertyOptional({
    description: 'Required for DERIVED: formula and input figures',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  derivation?: string;

  @ApiProperty({ example: 'Umweltbundesamt' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  publisher: string;

  @ApiProperty({ enum: EPublisherKind })
  @IsEnum(EPublisherKind)
  publisherKind: EPublisherKind;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  title: string;

  @ApiPropertyOptional({ example: 'Climate Change 16/2026' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  edition?: string;

  @ApiProperty()
  @IsString()
  @MaxLength(2000)
  sourceUrl: string;

  @ApiProperty({ example: 'Tabelle 1, p. 11' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  sourceLocator: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  publishedAt?: string;

  @ApiProperty()
  @IsDateString()
  retrievedAt: string;

  @ApiProperty({ example: 'not stated' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  licence: string;

  @ApiProperty({
    description: 'The licence/terms allow showing the value to customers',
  })
  @IsBoolean()
  displayPermitted: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  validUntil?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}

export class UpdateEmissionFactorDto extends PartialType(
  CreateEmissionFactorDto,
) {}

export class VerifyDto {
  @ApiProperty({ description: 'Revision of the draft the admin checked' })
  @IsInt()
  @Min(1)
  revision: number;

  @ApiProperty({ example: 'value, unit, year, basis and licence at Tabelle 1' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  checked: string;
}

export class ReasonDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  reason: string;
}

export class ProposePolicyDto {
  @ApiProperty({ example: 'MY' })
  @IsString()
  @Matches(/^[A-Za-z]{2}$/)
  countryCode: string;

  @ApiProperty({ enum: EEmissionBasis })
  @IsEnum(EEmissionBasis)
  basis: EEmissionBasis;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  regionRequired?: boolean;

  @ApiPropertyOptional({ example: ['MY-PENINSULAR', 'MY-SABAH', 'MY-SARAWAK'] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  regions?: string[];

  @ApiPropertyOptional({ default: 2, maximum: 2 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2, { message: 'maxCarryForwardYears must not be more than 2' })
  maxCarryForwardYears?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  allowEarlierYears?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  allowDerived?: boolean;

  @ApiPropertyOptional({ example: ['Ember'] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  allowedNonGovernmentalSources?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  proposalNote?: string;
}

export class CreateSalePeriodDto {
  @ApiProperty({ example: '2026-01-01' })
  @Matches(DAY)
  periodFrom: string;

  @ApiProperty({ example: '2026-06-30' })
  @Matches(DAY)
  periodTo: string;

  @ApiProperty({ example: 'I-REC via Redex' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  registry: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  deviceRef: string;

  @ApiProperty({
    description:
      'Registry statement / transaction id / Redex confirmation reference',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  evidenceRef: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  evidenceFile?: string;
}

export class CreateSourceDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  publisher: string;

  @ApiProperty({ enum: EPublisherKind })
  @IsEnum(EPublisherKind)
  publisherKind: EPublisherKind;

  @ApiProperty({ enum: ESourceAccess })
  @IsEnum(ESourceAccess)
  access: ESourceAccess;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  watchUrls: string[];

  @ApiPropertyOptional({ enum: ['csv', 'xlsx', 'json'] })
  @IsOptional()
  @IsIn(['csv', 'xlsx', 'json'])
  format?: string;

  @ApiPropertyOptional({
    description: 'DATASET column mapping (see co2/discovery/mapping.ts)',
  })
  @IsOptional()
  @IsObject()
  mapping?: Record<string, unknown>;

  @ApiPropertyOptional({
    type: [String],
    description: 'ISO-2 codes; empty = any',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(300)
  @IsString({ each: true })
  countries?: string[];

  @ApiProperty({ example: 'CC BY 4.0' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  licence: string;

  @ApiPropertyOptional({ default: 24 })
  @IsOptional()
  @IsInt()
  @Min(6)
  @Max(24 * 31)
  checkEveryHours?: number;
}

export class UpdateSourceDto extends PartialType(CreateSourceDto) {
  @ApiPropertyOptional({
    description: 'Revision the change is based on; refused if it changed',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  revision?: number;
}

/** The source revision the admin looked at (approve, enable). */
export class SourceRevisionDto {
  @ApiProperty({ description: 'Revision of the source the admin checked' })
  @IsInt()
  @Min(1)
  revision: number;
}

export class LicenceReviewDto extends SourceRevisionDto {
  @ApiProperty({
    description: 'What the terms allow (display, automated access)',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  note: string;
}

export class CloseTaskDto {
  @ApiProperty({ enum: ['DONE', 'DISMISSED'] })
  @IsIn(['DONE', 'DISMISSED'])
  status: 'DONE' | 'DISMISSED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export { DAY as DAY_PATTERN };
