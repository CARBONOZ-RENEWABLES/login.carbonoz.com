import { Module } from '@nestjs/common';
import { CertificateSaleService } from './certificate-sale.service';
import { Co2CoverageService } from './co2-coverage.service';
import { Co2EstimateService } from './co2-estimate.service';
import { Co2NotifyService } from './co2-notify.service';
import { AdminCo2Controller, Co2ReferenceController } from './co2.controller';
import { DiscoveryService } from './discovery/discovery.service';
import { EmissionFactorService } from './emission-factor.service';
import { EmissionPolicyService } from './emission-policy.service';
import { EmissionSourceService } from './emission-source.service';

/** Estimated CO₂ avoided: factors, country policies, discovery, sale periods (design/CO2-TRACKING-DESIGN.md). */
@Module({
  controllers: [AdminCo2Controller, Co2ReferenceController],
  providers: [
    Co2NotifyService,
    Co2EstimateService,
    Co2CoverageService,
    EmissionFactorService,
    EmissionPolicyService,
    EmissionSourceService,
    CertificateSaleService,
    DiscoveryService,
  ],
  exports: [Co2EstimateService, Co2NotifyService],
})
export class Co2Module {}
