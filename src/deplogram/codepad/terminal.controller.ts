import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';

import { TerminalService } from './terminal.service.js';
import {
  ApiTags,
  ApiOperation,
  ApiBody,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiCookieAuth,
} from '@nestjs/swagger';
import {
  StartTerminalDto,
  SendInputDto,
  TerminalLogsDto,
  TerminalLogLineDto,
} from './dto.js';
import { requireUser } from '../auth/require-auth.js';

/**
 * Terminal endpoints for CodePad interactive terminals.
 * Sessions are created per pad and stream shell I/O over HTTP polling.
 */
@ApiTags('codepad')
@ApiCookieAuth('deplogram_session')
@Controller('v1/pads')
export class TerminalController {
  constructor(private readonly terminal: TerminalService) {}

  @Post(':id/terminal')
  @HttpCode(201)
  @ApiOperation({ summary: 'Start an interactive terminal session for a pad' })
  @ApiParam({ name: 'id', type: String, example: 'pad_1' })
  @ApiResponse({ status: 201, description: 'The terminal session id', type: StartTerminalDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  @ApiResponse({ status: 404, description: 'Pad not found' })
  async startTerminal(@Req() req: Request, @Param('id') id: string): Promise<StartTerminalDto> {
    const userId = requireUser(req).id;
    const sessionId = await this.terminal.startTerminal(id, userId);
    return { id: sessionId };
  }

  @Post('terminal/:sessionId/input')
  @HttpCode(204)
  @ApiOperation({ summary: 'Send input to a terminal session' })
  @ApiParam({ name: 'sessionId', type: String, example: 'term_abc123' })
  @ApiBody({ type: SendInputDto })
  @ApiResponse({ status: 204, description: 'Input sent' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  @ApiResponse({ status: 404, description: 'Terminal session not found or ended' })
  async sendInput(@Req() req: Request, @Param('sessionId') sessionId: string, @Body() body: SendInputDto): Promise<void> {
    const userId = requireUser(req).id;
    await this.terminal.sendInput(sessionId, userId, body.input);
  }

  @Get(':padId/terminal/:sessionId/output')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get terminal output lines after the given cursor' })
  @ApiParam({ name: 'padId', type: String, example: 'pad_1' })
  @ApiParam({ name: 'sessionId', type: String, example: 'term_abc123' })
  @ApiQuery({ name: 'after', type: Number, required: false, example: 0 })
  @ApiResponse({ status: 200, description: 'Terminal log lines', type: TerminalLogsDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  @ApiResponse({ status: 404, description: 'Terminal session not found' })
  async getTerminalOutput(
    @Req() req: Request,
    @Param('padId') padId: string,
    @Param('sessionId') sessionId: string,
    @Query('after') after?: string,
  ): Promise<TerminalLogsDto> {
    const userId = requireUser(req).id;
    const result = this.terminal.getTerminalLogs(sessionId, userId, Number(after ?? 0));
    if (!result) throw new NotFoundException('That terminal session does not exist.');
    return result;
  }

  @Delete(':padId/terminal/:sessionId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Kill a terminal session' })
  @ApiParam({ name: 'padId', type: String, example: 'pad_1' })
  @ApiParam({ name: 'sessionId', type: String, example: 'term_abc123' })
  @ApiResponse({ status: 204, description: 'Session killed' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  @ApiResponse({ status: 404, description: 'Terminal session not found' })
  async killTerminalWithPad(
    @Req() req: Request,
    @Param('padId') padId: string,
    @Param('sessionId') sessionId: string,
  ): Promise<void> {
    const userId = requireUser(req).id;
    await this.terminal.killTerminal(sessionId, userId);
  }

  @Get('terminal/:sessionId/logs')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get terminal output lines after the given cursor' })
  @ApiParam({ name: 'sessionId', type: String, example: 'term_abc123' })
  @ApiQuery({ name: 'after', type: Number, required: false, example: 0 })
  @ApiResponse({ status: 200, description: 'Terminal log lines', type: TerminalLogsDto })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  @ApiResponse({ status: 404, description: 'Terminal session not found' })
  async getTerminalLogs(
    @Req() req: Request,
    @Param('sessionId') sessionId: string,
    @Query('after') after?: string,
  ): Promise<TerminalLogsDto> {
    const userId = requireUser(req).id;
    const result = this.terminal.getTerminalLogs(sessionId, userId, Number(after ?? 0));
    if (!result) throw new NotFoundException('That terminal session does not exist.');
    return result;
  }

  @Delete('terminal/:sessionId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Kill a terminal session' })
  @ApiParam({ name: 'sessionId', type: String, example: 'term_abc123' })
  @ApiResponse({ status: 204, description: 'Session killed' })
  @ApiResponse({ status: 401, description: 'No signed-in user' })
  @ApiResponse({ status: 404, description: 'Terminal session not found' })
  async killTerminal(@Req() req: Request, @Param('sessionId') sessionId: string): Promise<void> {
    const userId = requireUser(req).id;
    await this.terminal.killTerminal(sessionId, userId);
  }
}
