import { Global, Module } from '@nestjs/common';
import { Co2Module } from 'src/co2/co2.module';
import { SiteAccessGuard } from './site-access.guard';
import { AdminTenancyController, SitesController } from './tenancy.controller';
import { TenancyService } from './tenancy.service';

@Global()
@Module({
  imports: [Co2Module],
  controllers: [SitesController, AdminTenancyController],
  providers: [TenancyService, SiteAccessGuard],
  exports: [TenancyService, SiteAccessGuard],
})
export class TenancyModule {}
