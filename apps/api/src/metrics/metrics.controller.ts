import { Body, Controller, Delete, Get, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.service';
import { Roles } from '../auth/roles.decorator';
import { CloneMetricTemplateDto, CreateMetricTemplateDto, MetricHistoryQueryDto, MetricTemplateDevicesDto, PropagateMetricTemplateDto, UpdateMetricItemOverrideDto, UpdateMetricRuleOverrideDto, UpdateMetricTemplateDto } from './dto';
import { MetricTemplatesService } from './metric-templates.service';

type Req = { user: AuthenticatedUser };
const READ = ['ADMIN', 'NETWORK_OPERATOR', 'AUDITOR', 'READ_ONLY'] as const;

/**
 * Metrics templates MVP. Template authoring and propagation: ADMIN. Linking templates to devices and per-device
 * overrides: ADMIN and NETWORK_OPERATOR (device-scoped UPDATE). Everything else: every read role (device-scoped READ).
 */
@ApiTags('metrics') @ApiBearerAuth() @Controller({ path: 'metrics', version: '1' })
export class MetricsController {
  constructor(private readonly service: MetricTemplatesService) {}

  @Get('options') @Roles(...READ) @ApiOperation({ summary: 'Units, intervals, functions, operators, severities and limits for the template editor' })
  options() { return this.service.options(); }

  @Get('templates') @Roles(...READ) @ApiOperation({ summary: 'List templates with item/rule counts and linked/outdated device counts' })
  list(@Req() req: Req) { return this.service.list(req.user); }

  @Get('templates/:id') @Roles(...READ) @ApiOperation({ summary: 'Template with its current definition, version history and linked devices' })
  get(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req) { return this.service.get(req.user, id); }

  @Get('templates/:id/versions/:version') @Roles(...READ) @ApiOperation({ summary: 'One stored template version' })
  version(@Param('id', ParseUUIDPipe) id: string, @Param('version', ParseIntPipe) version: number) { return this.service.version(id, version); }

  @Post('templates') @Roles('ADMIN') @ApiOperation({ summary: 'Create a template (version 1)' })
  create(@Body() dto: CreateMetricTemplateDto, @Req() req: Req) { return this.service.create(req.user, dto); }

  @Put('templates/:id') @Roles('ADMIN') @ApiOperation({ summary: 'Save a template; a changed definition becomes a new version (409 on a stale expectedVersion or expectedRevision)' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateMetricTemplateDto, @Req() req: Req) { return this.service.update(req.user, id, dto); }

  @Post('templates/:id/clone') @Roles('ADMIN') @ApiOperation({ summary: 'Copy a template (built-ins included) into a new editable template' })
  clone(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CloneMetricTemplateDto, @Req() req: Req) { return this.service.clone(req.user, id, dto); }

  @Delete('templates/:id') @Roles('ADMIN') @ApiOperation({ summary: 'Delete an unlinked, non-built-in template' })
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req) { return this.service.remove(req.user, id); }

  @Get('templates/:id/propagation-preview') @Roles(...READ) @ApiOperation({ summary: 'Per-device diff of applying the current version, overrides preserved' })
  preview(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req) { return this.service.preview(req.user, id); }

  @Post('templates/:id/propagate') @Roles('ADMIN') @ApiOperation({ summary: 'Apply the current version to linked devices; per-device result' })
  propagate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PropagateMetricTemplateDto, @Req() req: Req) { return this.service.propagate(req.user, id, dto); }

  @Post('templates/:id/links') @Roles('ADMIN', 'NETWORK_OPERATOR') @ApiOperation({ summary: 'Link the template to devices (idempotent); per-device result' })
  link(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MetricTemplateDevicesDto, @Req() req: Req) { return this.service.link(req.user, id, dto.deviceIds); }

  @Delete('templates/:id/links/:deviceId') @Roles('ADMIN', 'NETWORK_OPERATOR') @ApiOperation({ summary: 'Unlink; the device keeps its history, items and rules are archived' })
  unlink(@Param('id', ParseUUIDPipe) id: string, @Param('deviceId', ParseUUIDPipe) deviceId: string, @Req() req: Req) { return this.service.unlink(req.user, id, deviceId); }

  @Get('devices/:deviceId') @Roles(...READ) @ApiOperation({ summary: 'Device Metrics tab: linked templates, items with latest values, rules with states' })
  device(@Param('deviceId', ParseUUIDPipe) deviceId: string, @Req() req: Req) { return this.service.device(req.user, deviceId); }

  @Get('devices/:deviceId/items/:itemId/history') @Roles(...READ) @ApiOperation({ summary: 'Item history: RAW (≤48 h), HOURLY (≤30 d) or DAILY trends, with gaps and rule thresholds' })
  history(@Param('deviceId', ParseUUIDPipe) deviceId: string, @Param('itemId', ParseUUIDPipe) itemId: string, @Query() query: MetricHistoryQueryDto, @Req() req: Req) { return this.service.history(req.user, deviceId, itemId, query); }

  @Patch('devices/:deviceId/items/:itemKey') @Roles('ADMIN', 'NETWORK_OPERATOR') @ApiOperation({ summary: 'Per-device item override (enabled, intervalMinutes); reset[] restores template values' })
  itemOverride(@Param('deviceId', ParseUUIDPipe) deviceId: string, @Param('itemKey') itemKey: string, @Body() dto: UpdateMetricItemOverrideDto, @Req() req: Req) { return this.service.updateOverride(req.user, deviceId, 'items', itemKey, dto); }

  @Patch('devices/:deviceId/rules/:ruleKey') @Roles('ADMIN', 'NETWORK_OPERATOR') @ApiOperation({ summary: 'Per-device rule override (enabled, threshold, recoveryThreshold, severity, windowMinutes, noDataMinutes)' })
  ruleOverride(@Param('deviceId', ParseUUIDPipe) deviceId: string, @Param('ruleKey') ruleKey: string, @Body() dto: UpdateMetricRuleOverrideDto, @Req() req: Req) { return this.service.updateOverride(req.user, deviceId, 'rules', ruleKey, dto); }
}
