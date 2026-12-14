/**
 * DTOs for the NairaCloud integration in Deplogram.
 * Deplogram connects to NairaCloud's control plane API so users can
 * provision clusters and instances through Deplogram (Vercel-like experience).
 */

import { IsString, IsOptional, IsObject, IsUrl, IsArray } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ConnectNairaCloudDto {
  @ApiProperty({ example: 'https://api.nairacloud.xyz' })
  @IsUrl()
  apiUrl!: string;

  @ApiProperty({ example: 'nc_access=...; nc_refresh=...' })
  @IsString()
  sessionCookie!: string;

  @ApiPropertyOptional({ example: 'csrf-token-123' })
  @IsOptional()
  @IsString()
  csrfToken?: string;
}

export class NairaCloudClusterDto {
  @ApiProperty({ example: 'cluster_abc123' })
  @IsString()
  id!: string;

  @ApiProperty({ example: 'my-app-cluster' })
  @IsString()
  name!: string;

  @ApiProperty({ example: 'provisioning' })
  @IsString()
  status!: string;

  @ApiProperty({ example: '2026-12-01T00:00:00.000Z' })
  @IsString()
  createdAt!: string;
}

export class NairaCloudInstanceDto {
  @ApiProperty({ example: 'instance_def456' })
  @IsString()
  id!: string;

  @ApiProperty({ example: 'my-instance' })
  @IsString()
  name!: string;

  @ApiProperty({ example: 'RUNNING' })
  @IsString()
  state!: string;

  @ApiProperty({ example: 'ubuntu-24.04' })
  @IsString()
  image!: string;

  @ApiProperty({ example: '1.2.3.4' })
  @IsString()
  ip?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  env?: Record<string, string>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  managedServices?: string[];
}

export class CreateNairaCloudClusterDto {
  @ApiProperty({ example: 'chatwoot' })
  @IsString()
  appId!: string;

  @ApiProperty({ example: 'starter' })
  @IsString()
  planId!: string;

  @ApiPropertyOptional({ example: { DATABASE_URL: 'postgres://...' } })
  @IsOptional()
  @IsObject()
  env?: Record<string, string>;

  @ApiPropertyOptional({ example: ['postgres'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  managedServices?: string[];
}

export class CreateNairaCloudInstanceDto {
  @ApiProperty({ example: 'starter' })
  @IsString()
  planId!: string;

  @ApiProperty({ example: 'ubuntu-24.04' })
  @IsString()
  image!: string;

  @ApiPropertyOptional({ example: 'my-instance' })
  @IsOptional()
  @IsString()
  hostname?: string;

  @ApiPropertyOptional({ example: { DATABASE_URL: 'postgres://...' } })
  @IsOptional()
  @IsObject()
  env?: Record<string, string>;

  @ApiPropertyOptional({ example: ['postgres'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  managedServices?: string[];
}
