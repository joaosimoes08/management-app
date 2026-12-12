import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ITEM_OVERRIDE_FIELDS, METRIC_LIMITS, METRIC_SEVERITIES, RULE_OVERRIDE_FIELDS } from './metric-definitions';

/**
 * Request bodies of /v1/metrics. A template `definition` ({ items, rules }) is checked field by field by
 * validateDefinition (400 METRIC_TEMPLATE_INVALID with details.fields[] = { path, code, message }), not here.
 */
export class CreateMetricTemplateDto {
  @IsString() @MinLength(1) @MaxLength(METRIC_LIMITS.nameMax) name!: string;
  @IsOptional() @IsString() @MaxLength(METRIC_LIMITS.descriptionMax) description?: string | null;
  @IsObject() definition!: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(500) changeNote?: string | null;
}

export class UpdateMetricTemplateDto {
  /** The version the editor started from; a newer saved version answers 409 METRIC_TEMPLATE_VERSION_CONFLICT. */
  @IsInt() @Min(1) expectedVersion!: number;
  /** The revision the editor started from (changes on every save, including name/description-only saves); stale answers 409 METRIC_TEMPLATE_VERSION_CONFLICT. */
  @IsOptional() @IsInt() @Min(1) expectedRevision?: number;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(METRIC_LIMITS.nameMax) name?: string;
  @IsOptional() @IsString() @MaxLength(METRIC_LIMITS.descriptionMax) description?: string | null;
  @IsOptional() @IsObject() definition?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(500) changeNote?: string | null;
}

export class CloneMetricTemplateDto {
  @IsString() @MinLength(1) @MaxLength(METRIC_LIMITS.nameMax) name!: string;
}

export class MetricTemplateDevicesDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID('4', { each: true }) deviceIds!: string[];
}

export class PropagateMetricTemplateDto {
  /** Must equal the template's current version (the one the preview was made for). */
  @IsInt() @Min(1) expectedVersion!: number;
  /** Linked devices to update; omitted = every linked device the user may change. */
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('4', { each: true }) deviceIds?: string[];
}

export class UpdateMetricItemOverrideDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() intervalMinutes?: number;
  /** Fields to put back to the template value. */
  @IsOptional() @IsArray() @IsIn(ITEM_OVERRIDE_FIELDS, { each: true }) reset?: string[];
}

export class UpdateMetricRuleOverrideDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsNumber() threshold?: number;
  @IsOptional() @IsNumber() recoveryThreshold?: number;
  @IsOptional() @IsIn(METRIC_SEVERITIES) severity?: typeof METRIC_SEVERITIES[number];
  @IsOptional() @IsInt() @Min(0) @Max(METRIC_LIMITS.windowMinutesMax) windowMinutes?: number;
  @IsOptional() @IsInt() @Min(METRIC_LIMITS.noDataMinutesMin) @Max(METRIC_LIMITS.noDataMinutesMax) noDataMinutes?: number;
  @IsOptional() @IsArray() @IsIn(RULE_OVERRIDE_FIELDS, { each: true }) reset?: string[];
}

export class MetricHistoryQueryDto {
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
  @IsOptional() @IsString() @MaxLength(32) instance?: string;
  @IsOptional() @IsIn(['AUTO', 'RAW', 'HOURLY', 'DAILY']) resolution?: 'AUTO' | 'RAW' | 'HOURLY' | 'DAILY';
}
