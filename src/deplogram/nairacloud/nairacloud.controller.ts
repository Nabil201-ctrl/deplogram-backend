/**
 * NairaCloud controller — REST endpoints for connecting a NairaCloud account
 * and managing clusters/instances through Deplogram.
 */
import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  Req,
  Query,
  HttpCode,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiTags, ApiOperation, ApiCookieAuth, ApiResponse, ApiBody, ApiQuery } from '@nestjs/swagger';
import {
  ConnectNairaCloudDto,
  CreateNairaCloudClusterDto,
  CreateNairaCloudInstanceDto,
  NairaCloudClusterDto,
  NairaCloudInstanceDto,
} from './dto.js';
import { NairaCloudService } from './nairacloud.service.js';
import { requireUser } from '../auth/require-auth.js';
import { DatabaseService } from '../database/database.service.js';

@ApiTags('nairacloud')
@ApiCookieAuth('deplogram_session')
@Controller('v1/nairacloud')
export class NairaCloudController {
  constructor(
    private readonly nairacloud: NairaCloudService,
    private readonly db: DatabaseService,
  ) {}

  @Post('connect')
  @HttpCode(200)
  @ApiOperation({ summary: 'Connect a NairaCloud account (store session cookie)' })
  @ApiBody({ type: ConnectNairaCloudDto })
  @ApiResponse({ status: 200, description: 'NairaCloud account connected' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async connect(@Req() req: Request, @Body() dto: ConnectNairaCloudDto) {
    const userId = requireUser(req).id;
    await this.db.saveNairaCloudConnection({
      userId,
      ciphertext: dto.apiUrl,
      iv: dto.sessionCookie,
      authTag: dto.csrfToken ?? '',
      keyHint: 'nairacloud-session',
      updatedAt: new Date().toISOString(),
    });
    return { connected: true };
  }

  @Get('connect/status')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check if a NairaCloud account is connected' })
  @ApiResponse({ status: 200, description: 'Connection status' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async connectStatus(@Req() req: Request) {
    const userId = requireUser(req).id;
    const connection = await this.db.getNairaCloudConnection(userId);
    return { connected: !!connection };
  }

  @Delete('connect')
  @HttpCode(204)
  @ApiOperation({ summary: 'Disconnect the NairaCloud account' })
  @ApiResponse({ status: 204, description: 'Disconnected' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async disconnect(@Req() req: Request) {
    const userId = requireUser(req).id;
    await this.db.deleteNairaCloudConnection(userId);
  }

  // ── public catalog (no auth needed) ──────────────────────────────────────

  @Get('plans')
  @HttpCode(200)
  @ApiOperation({ summary: 'List public NairaCloud plans (tiers + caps)' })
  @ApiQuery({ name: 'apiUrl', type: String, required: true, example: 'https://api.nairacloud.xyz' })
  @ApiResponse({ status: 200, description: 'Public plan catalog' })
  async listPublicPlans(@Query('apiUrl') apiUrl: string) {
    return this.nairacloud.listPublicPlans(apiUrl);
  }

  @Get('apps')
  @HttpCode(200)
  @ApiOperation({ summary: 'List public NairaCloud marketplace apps' })
  @ApiQuery({ name: 'apiUrl', type: String, required: true, example: 'https://api.nairacloud.xyz' })
  @ApiResponse({ status: 200, description: 'Public app catalog' })
  async listPublicApps(@Query('apiUrl') apiUrl: string) {
    return this.nairacloud.listPublicApps(apiUrl);
  }

  // ── clusters ──────────────────────────────────────────────────────────────

  @Post('clusters')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a NairaCloud cluster' })
  @ApiBody({ type: CreateNairaCloudClusterDto })
  @ApiResponse({ status: 201, description: 'Cluster created', type: NairaCloudClusterDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async createCluster(@Req() req: Request, @Body() dto: CreateNairaCloudClusterDto) {
    const userId = requireUser(req).id;
    const result = await this.nairacloud.createCluster(userId, dto);
    return result;
  }

  @Get('clusters')
  @HttpCode(200)
  @ApiOperation({ summary: 'List NairaCloud clusters' })
  @ApiResponse({ status: 200, description: 'Clusters', type: [NairaCloudClusterDto] })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async listClusters(@Req() req: Request) {
    const userId = requireUser(req).id;
    return this.nairacloud.listClusters(userId);
  }

  @Get('clusters/:id')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get a NairaCloud cluster' })
  @ApiResponse({ status: 200, description: 'Cluster', type: NairaCloudClusterDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async getCluster(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.getCluster(userId, id);
  }

  @Delete('clusters/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a NairaCloud cluster' })
  @ApiResponse({ status: 204, description: 'Cluster deleted' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async deleteCluster(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    await this.nairacloud.deleteCluster(userId, id);
  }

  @Post('clusters/:id/start')
  @HttpCode(200)
  @ApiOperation({ summary: 'Start a NairaCloud cluster' })
  async startCluster(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.startCluster(userId, id);
  }

  @Post('clusters/:id/stop')
  @HttpCode(200)
  @ApiOperation({ summary: 'Stop a NairaCloud cluster' })
  async stopCluster(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.stopCluster(userId, id);
  }

  // ── instances ─────────────────────────────────────────────────────────────

  @Post('instances')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a NairaCloud instance' })
  @ApiBody({ type: CreateNairaCloudInstanceDto })
  @ApiResponse({ status: 201, description: 'Instance created', type: NairaCloudInstanceDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async createInstance(@Req() req: Request, @Body() dto: CreateNairaCloudInstanceDto) {
    const userId = requireUser(req).id;
    const result = await this.nairacloud.createInstance(userId, dto);
    return result;
  }

  @Get('instances')
  @HttpCode(200)
  @ApiOperation({ summary: 'List NairaCloud instances' })
  @ApiResponse({ status: 200, description: 'Instances', type: [NairaCloudInstanceDto] })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async listInstances(@Req() req: Request) {
    const userId = requireUser(req).id;
    return this.nairacloud.listInstances(userId);
  }

  @Get('instances/:id')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get a NairaCloud instance' })
  @ApiResponse({ status: 200, description: 'Instance', type: NairaCloudInstanceDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async getInstance(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.getInstance(userId, id);
  }

  @Delete('instances/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a NairaCloud instance' })
  @ApiResponse({ status: 204, description: 'Instance deleted' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  async deleteInstance(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    await this.nairacloud.deleteInstance(userId, id);
  }

  @Post('instances/:id/start')
  @HttpCode(200)
  async startInstance(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.startInstance(userId, id);
  }

  @Post('instances/:id/stop')
  @HttpCode(200)
  async stopInstance(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.stopInstance(userId, id);
  }

  @Post('instances/:id/restart')
  @HttpCode(200)
  async restartInstance(@Req() req: Request, @Param('id') id: string) {
    const userId = requireUser(req).id;
    return this.nairacloud.restartInstance(userId, id);
  }
}
