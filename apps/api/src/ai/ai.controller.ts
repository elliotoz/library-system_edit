import { Controller, Post, Patch, Get, Delete, Body, Req, Res, Param, Query, UseGuards, HttpCode, BadRequestException, ForbiddenException, HttpException } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AiService } from './ai.service';
import { AgentService, ChatChunk } from './agent.service';
import { OpenRouterProvider } from './providers/openrouter.provider';
import { TokenTrackerService, TokenUsageSummary } from './session/token-tracker.service';
import { UpdateAiInterestsDto } from './dto/update-interests.dto';
import { ScanCoverDto } from './dto/scan-cover.dto';
import { ChatDto } from './dto/chat.dto';
import { UpdateModelPreferenceDto } from './dto/update-model-preference.dto';
import { Role } from '@prisma/client';
import { PrismaService } from "../prisma/prisma.service";
import { Request, Response } from 'express';

@ApiTags('ai')
@Controller('ai')
export class AiController {
  constructor(
    private readonly aiService: AiService,
    private readonly agentService: AgentService,
    private readonly openRouter: OpenRouterProvider,
    private readonly tokenTrackerService: TokenTrackerService,
    private readonly prisma: PrismaService,
  ) {}

  private async reserveQuota(userId: string) {
    if (process.env.NODE_ENV === 'production' && process.env.AI_EXTERNAL_PROCESSING_APPROVED !== 'true') {
      throw new ForbiddenException('External AI processing has not been approved');
    }
    const limit = 30;
    const rows = await this.prisma.$queryRaw<Array<{ count: number }>>`INSERT INTO "ai_daily_quota" ("userId", "day", "count")
      VALUES (${userId}, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, 1)
      ON CONFLICT ("userId", "day") DO UPDATE SET "count" = "ai_daily_quota"."count" + 1
      WHERE "ai_daily_quota"."count" < ${limit} RETURNING "count"`;
    if (!rows.length) throw new HttpException('Daily AI request limit reached', 429);
  }

  // ── Agentic endpoints (Path A) ──────────────────────────────────

  @Get('status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get OpenRouter AI availability status' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getStatus() {
    return this.agentService.getStatus();
  }

  @Get('conversations')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List all conversations for the current user' })
  async getConversations(@CurrentUser('id') userId: string) {
    return this.agentService.getConversations(userId);
  }

  @Post('conversations')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a new conversation' })
  async createConversation(@CurrentUser('id') userId: string) {
    return this.agentService.createConversation(userId);
  }

  @Delete('conversations/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a conversation and its messages' })
  async deleteConversation(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    await this.agentService.deleteConversation(id, userId);
  }

  @Get('history')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get messages for a conversation' })
  async getHistory(
    @CurrentUser('id') userId: string,
    @Query('conversationId') conversationId?: string,
  ) {
    return this.agentService.getHistory(userId, conversationId);
  }

  @Get('metrics')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get token usage metrics for the current user' })
  async getMetrics(
    @CurrentUser('id') userId: string,
    @Query('conversationId') conversationId?: string,
  ): Promise<TokenUsageSummary> {
    if (conversationId) {
      const owned = await this.agentService.conversationBelongsToUser(conversationId, userId);
      if (!owned) {
        return { totalMessages: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheCreationTokens: 0, cacheHitRate: 0 };
      }
    }
    return this.tokenTrackerService.getSummary(userId, conversationId);
  }

  @Post('study')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a dedicated study session for a book' })
  async createStudySession(
    @CurrentUser('id') userId: string,
    @Body() body: { bookId: string; mode?: string; manualModes?: string[] },
  ) {
    return this.agentService.createStudySession(userId, body.bookId, body.manualModes ?? body.mode);
  }

  @Post('study-material')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a dedicated study session for an indexed material' })
  async createMaterialStudySession(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: Role,
    @Body() body: { materialId: string; mode?: string; manualModes?: string[] },
  ) {
    if (!body.materialId) {
      throw new BadRequestException('materialId is required');
    }
    return this.agentService.createMaterialStudySession(
      userId,
      userRole,
      body.materialId,
      body.manualModes ?? body.mode,
    );
  }

  @Patch('conversations/:id/mode')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(204)
  @ApiOperation({ summary: 'Update the manual response modes for a conversation' })
  async updateConversationMode(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: { mode?: string; manualModes?: string[] },
  ) {
    await this.agentService.updateConversationMode(id, userId, body.manualModes ?? body.mode);
  }

  @Get('models')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List available AI models for selection' })
  getModels() {
    return this.agentService.getAvailableModels();
  }

  @Patch('conversations/:id/model')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(204)
  @ApiOperation({ summary: 'Update the manual model preference for a conversation' })
  async updateConversationModel(
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: UpdateModelPreferenceDto,
  ) {
    await this.agentService.updateConversationModel(id, userId, dto.model);
  }

  @Post('chat')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { ttl: 60000, limit: 15 } })
  @ApiBearerAuth()
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a message to the agentic AI assistant (SSE streaming)' })
  async chat(
    @CurrentUser('id') userId: string,
    @Body() body: ChatDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.reserveQuota(userId);
    const cookieHeader = req.headers.cookie || '';

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    try {
      const stream = this.agentService.chatStream(
        userId,
        body.message,
        (body.history ?? []).filter(m => m && ['user','assistant'].includes(m.role) && typeof m.content === 'string').slice(-12).map(m => ({ ...m, content: m.content.slice(0, 4000) })),
        body.hasImage ?? false,
        body.imageBase64 ?? null,
        cookieHeader,
        body.conversationId,
        body.model,
        body.manualModes ?? body.mode,
      );

      for await (const chunk of stream) {
        if (chunk.type === 'mode_state') {
          res.write(`data: ${JSON.stringify({ modeState: chunk.modeState })}\n\n`);
        } else if (chunk.type === 'model_state') {
          res.write(`data: ${JSON.stringify({ modelState: chunk.modelState })}\n\n`);
        } else if (chunk.type === 'text') {
          res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ books: chunk.books })}\n\n`);
        }
      }
    } catch (err: unknown) {
      const msg = 'AI request failed. Please try again later.';
      res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
    }

    res.write('data: [DONE]\n\n');
    res.end();
  }

  // ── Existing Path B endpoints (unchanged) ───────────────────────

  @Patch('interests')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update current user interests' })
  @ApiResponse({ status: 200, description: 'Interests updated' })
  updateInterests(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateAiInterestsDto,
  ) {
    return this.aiService.updateInterests(userId, dto.interests);
  }

  @Get('context')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get AI context for current user' })
  @ApiResponse({ status: 200, description: 'Context returned' })
  getContext(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: Role,
  ) {
    return this.aiService.getContext(userId, userRole);
  }

  @Post('scan-cover')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Scan a book cover image and extract metadata' })
  @ApiResponse({ status: 200, description: 'Extracted book metadata' })
  @ApiResponse({ status: 403, description: 'Admin only' })
  async scanCover(@CurrentUser("id") userId: string, @Body() dto: ScanCoverDto) {
    await this.reserveQuota(userId);
    return this.openRouter.scanBookCover(dto.image);
  }
}




