import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { InfrastructureModule } from '../infrastructure/infrastructure.module';
import { MetricsController } from './metrics.controller';
import { MetricTemplatesService } from './metric-templates.service';

/** Metrics templates MVP (templates, links, overrides, device metrics). Alert evaluation runs in OperationsReconcilerService. */
@Module({ imports: [AuditModule, InfrastructureModule], controllers: [MetricsController], providers: [MetricTemplatesService] })
export class MetricsModule {}
