import { canAccessMaterial } from "../materials/material-access.util";
import { assertPublicDocumentUrl, fetchPublicDocument } from "../common/safe-fetch";
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CatalogSearchService } from './catalog-search.service';
import { BorrowStatus, BookCopyStatus, FineStatus, IndexStatus, Role } from '@prisma/client';
import { buildSystemPrompt as buildSystemPromptFromModule, PromptContext, ResponseIntent } from './prompts/system-prompt-builder';
import { ToolHookService } from './tools/tool-hook.service';
import { ToolExecutionContext } from './tools/tool-hooks';
import { TokenTrackerService } from './session/token-tracker.service';
import { MaterialSearchService } from '../materials/material-search.service';
import { buildMaterialAccessWhere, MaterialAccessContext } from '../materials/material-access.util';
import { BookDocumentService, BookPdfContent } from '../books/book-document.service';
import {
  BookChunkContextResult,
  BookChunkSearchResult,
  BookContentSearchService,
  BookOutlineResult,
  BookStructureResult,
} from '../books/book-content-search.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { OPENROUTER_MODELS } from './providers/openrouter.provider';
import { AUTO_MODEL_ID, getModelEntry, getPublicModelList, isAllowlistedModel } from './model-registry';
import { AiModeState, buildAiModeState, buildModeInstructionBlock, getDefaultAutoModes, inferAutoModes, normalizeAiModes } from './ai-modes';
import { PythonExecutionService } from './python/python-execution.service';

export interface BookCitation {
  title: string;
  catalogLink: string;
  available: boolean;
  copies: string;
}

export type ModelSelectionSource = 'auto' | 'manual' | 'capability_fallback' | 'rate_limit_fallback';

export interface ConversationModelState {
  manualModel: string | null;
  lastResolvedModel: string | null;
  lastModelSelectionSource: ModelSelectionSource | null;
  activeModel: string | null;
  reason: string | null;
}

type ConversationMemoryMessage = { role: string; content: string };
type LiteralChartSpec = { type: 'bar' | 'pie'; title: string; labels: string[]; values: number[] };
type AdminSnapshot = Awaited<ReturnType<DashboardService['getAdminSnapshot']>>;

export type ChatChunk =
  | { type: 'mode_state'; modeState: AiModeState }
  | { type: 'model_state'; modelState: ConversationModelState }
  | { type: 'text'; text: string }
  | { type: 'books'; books: BookCitation[] };

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);
  private readonly openRouterBaseUrl = 'https://openrouter.ai/api/v1';
  private readonly chatMaxTokens = 2048;
  private readonly studyGuideMaxTokens = 1536;

  private static readonly MEMORY_RECALL_LIMITS = {
    recentContextMessages: 50,
    directRecallMaxMessages: 60,
    maxMessagesProcessedPerRecall: 300,
    chunkSizeMessages: 30,
    maxChunksPerRecall: 10,
    maxSummaryTokensPerChunk: 350,
    maxFinalSummaryTokens: 900,
  } as const;

  private static readonly FINAL_PROVIDER_FAILURE_MESSAGES: Record<number, string> = {
    402: 'OZ AI is out of credits for this session. Your conversation has been saved. Please try again later.',
    429: 'OZ AI is being rate limited. Please wait a moment and try your message again.',
    503: 'OZ AI is temporarily unavailable. Your conversation has been saved. Please try again shortly.',
  };

  private static readonly DEFAULT_PROVIDER_FAILURE_MESSAGE =
    'OZ AI encountered an unexpected provider error. Your conversation has been saved. Please try again.';

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogSearch: CatalogSearchService,
    private readonly toolHookService: ToolHookService,
    private readonly tokenTrackerService: TokenTrackerService,
    private readonly materialSearch: MaterialSearchService,
    private readonly bookDocumentService: BookDocumentService,
    private readonly bookContentSearch: BookContentSearchService,
    private readonly dashboardService: DashboardService,
    private readonly pythonExecution: PythonExecutionService,
  ) {}

  // ── Status ─────────────────────────────────────────────────────

  async getStatus(): Promise<{ available: boolean; model: string }> {
    return {
      available: !!process.env.OPENROUTER_API_KEY && (process.env.NODE_ENV !== "production" || process.env.AI_EXTERNAL_PROCESSING_APPROVED === "true"),
      model: OPENROUTER_MODELS.CHEAP,
    };
  }

  private get openRouterHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': process.env.FRONTEND_URL ?? 'http://localhost:3000',
      'X-Title': 'LibrarySystem',
    };
  }

  private getOpenRouterTimeoutMs(): number {
    const parsed = Number(process.env.OPENROUTER_TIMEOUT_MS ?? 30000);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30000;
  }

  private fetchOpenRouterChat(body: Record<string, unknown>): Promise<Response> {
    if (process.env.NODE_ENV === "production") {
      if (process.env.AI_EXTERNAL_PROCESSING_APPROVED !== "true") throw new Error("External AI processing disabled");
      if (process.env.AI_ALLOW_PAID_MODELS !== "true" && !String(body.model).endsWith(":free")) throw new Error("Paid AI models disabled");
      body.provider = { data_collection: 'deny', zdr: true };
      body.max_tokens = Math.min(Number(body.max_tokens) || 4096, 4096);
    }
    return fetch(`${this.openRouterBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.openRouterHeaders,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.getOpenRouterTimeoutMs()),
    });
  }

  private parseProviderErrorMessage(status: number, errText: string): string {
    try {
      const parsed = JSON.parse(errText) as { error?: { message?: string } };
      if (parsed.error?.message) {
        return parsed.error.message;
      }
    } catch {
      // fall through to generic handling
    }

    if (status === 402) {
      return 'OZ AI is temporarily unavailable because the OpenRouter account does not currently have enough credits or output-token budget for this request.';
    }

    return `AI provider error: ${status}`;
  }

  private getUserFacingProviderError(status: number, errText: string): string {
    if (status === 402) {
      return 'OZ AI is temporarily unavailable because the current OpenRouter credits or token budget are too low for this request. Try again later or reduce the requested output size.';
    }

    if (status === 429) {
      return 'OZ AI is being rate limited right now. Please wait a moment and try again.';
    }

    return this.parseProviderErrorMessage(status, errText);
  }

  /** Pick model tier based on message complexity, respecting an explicit override. */
  private pickModel(message: string, hasImage: boolean, override?: string): string {
    if (override) return override;
    if (hasImage) return OPENROUTER_MODELS.CHEAP;
    if (this.isDeepQuery(message)) return OPENROUTER_MODELS.SMART;
    if (this.isSimpleMessage(message)) return OPENROUTER_MODELS.FREE;
    return OPENROUTER_MODELS.CHEAP;
  }

  /** Deep analytical questions that benefit from a smarter model. */
  private isDeepQuery(message: string): boolean {
    const lower = message.toLowerCase();
    const signals = ['analyze', 'analyse', 'compare', 'trend', 'forecast', 'correlation',
      'insight', 'explain why', 'what if', 'summarize the', 'summary of',
      'recommend a learning', 'study plan', 'research', 'evaluate'];
    return signals.some((s) => lower.includes(s));
  }

  /** Simple greetings/chat — no tools needed. */
  private isSimpleMessage(message: string): boolean {
    const lower = message.trim().toLowerCase();
    const greetings = ['hello', 'hi', 'hey', 'good morning', 'good afternoon', 'good evening',
      'thanks', 'thank you', 'bye', 'goodbye', 'how are you', 'whats up', "what's up",
      'ok', 'okay', 'cool', 'nice', 'great', 'yes', 'no', 'sure', 'help'];
    if (greetings.some((g) => lower === g || lower === g + '!')) return true;
    if (lower.length < 15 && !lower.includes('book') && !lower.includes('borrow') &&
        !lower.includes('catalog') && !lower.includes('search') && !lower.includes('find') &&
        !lower.includes('reserve') && !lower.includes('reading') && !lower.includes('overdue') &&
        !lower.includes('stat') && !lower.includes('user')) return true;
    return false;
  }

  private isStudyFollowUpRequest(message: string): boolean {
    const lower = message.trim().toLowerCase();
    return (
      /^(list|show|name)\s+(them|all)$/i.test(lower) ||
      /^(list|show|name|give me)\s+(the\s+)?(chapters|sections|chapter titles|section titles)$/i.test(lower) ||
      /^(what|which)\s+are\s+they\??$/i.test(lower) ||
      /^titles\??$/i.test(lower)
    );
  }

  private detectScientificOutput(message: string): boolean {
    const lower = message.toLowerCase();
    return (
      this.isTechnicalOrScientificQuery(message) ||
      /\bplot\b|\bgraph\b|\bchart\b|visuali[sz]e/.test(lower) ||
      /flowchart|sequence diagram|er diagram|architecture diagram/.test(lower)
    );
  }

  private isTechnicalOrScientificQuery(message: string): boolean {
    const lower = message.toLowerCase();
    return (
      /typescript|javascript|python|sql|debug|compile|refactor|algorithm/.test(lower) ||
      /equation|matrix|derivative|integral|solve|proof|theorem/.test(lower) ||
      /gauss.?seidel|gaussian elimination|lu decomposition|cholesky|newton.?raphson/.test(lower) ||
      /interpolation|numerical integration|differential equation|linear algebra/.test(lower) ||
      /physics|chemistry|biology|lab|statistics|probability|regression/.test(lower) ||
      /circuit|force|beam|simulation|engineering|thermodynamics|kinematics/.test(lower) ||
      /\bplot\b|\bgraph\b|\bchart\b|visuali[sz]e|dataframe/.test(lower)
    );
  }

  private isAdminAnalyticsRequest(message: string): boolean {
    if (this.parseLiteralChartRequest(message)) return false;

    const lower = message.toLowerCase();
    const hasAdminDashboardIntent = /\badmin\b|\badministrative\b|\banalytics dashboard\b|\bdashboard\b/.test(lower);
    const hasRestrictedMetric =
      /\bborrowed books? by faculty\b|\bby faculty\b|\bfine payments?\b|\bfines? summary\b|\bmost borrowed\b|\bmost popular\b|\bborrowed (the )?most\b/.test(lower) ||
      /\breservations? per\b|\breservation trends?\b|\boverdue books? trend\b|\boverdue trends?\b/.test(lower);
    const hasOperationalMetric =
      /\bborrowed books?\b|\breservations?\b|\boverdue\b|\bfines?\b|\bfine payments?\b|\bfaculty\b|\bcategor(?:y|ies)\b/.test(lower);
    const hasAnalyticsIntent = /\banalytics?\b|\bcharts?\b|\bgraphs?\b|\btrends?\b|\breports?\b/.test(lower);
    const hasSystemWideLibraryStats =
      /\boverview\s+of\s+(?:current\s+)?library\s+(?:statistics|stats)\b/.test(lower) ||
      /\b(?:current\s+)?library\s+(?:statistics|stats|overview)\b/.test(lower) ||
      /\blibrary\s+holdings\s+(?:overview|statistics|stats)\b/.test(lower);

    return hasSystemWideLibraryStats || hasRestrictedMetric || (hasOperationalMetric && hasAdminDashboardIntent && hasAnalyticsIntent);
  }

  private isMostBorrowedCategoryRequest(message: string): boolean {
    const lower = message.toLowerCase();
    return /\b(most borrowed|most popular|borrowed (?:the )?most)\b/.test(lower) && /\bcategor(?:y|ies)\b/.test(lower);
  }

  private isMostBorrowedBookRequest(message: string): boolean {
    const lower = message.toLowerCase();
    const hasMostBorrowedIntent = /\b(most borrowed|most popular|borrowed (?:the )?most)\b/.test(lower);
    const hasBookIntent = /\bbooks?\b|\btitles?\b/.test(lower);
    return hasMostBorrowedIntent && hasBookIntent && !this.isMostBorrowedCategoryRequest(message);
  }

  private buildAdminAnalyticsDeniedResponse(role: Role): string {
    const roleLabel = role.toLowerCase();
    return [
      'That request requires administrator privileges.',
      '',
      `As a **${roleLabel}**, I cannot generate admin analytics dashboards, access admin-only operational data, or invent borrowed-book, reservation, overdue, or fine-payment chart data.`,
      '',
      'If you provide sample values directly, I can help turn those values into a chart.',
    ].join('\n');
  }

  private parseLiteralChartRequest(message: string): LiteralChartSpec | null {
    const type = /\bpie\s+chart\b/i.test(message)
      ? 'pie'
      : /\b(?:bar\s+chart|bar\s+graph)\b/i.test(message)
        ? 'bar'
        : null;
    if (!type) return null;

    const entries: Array<{ label: string; value: number }> = [];
    const pattern = /(?:^|\n)[ \t]*(?:[-*]\s*)?([A-Za-z][A-Za-z0-9 &'()\/-]{0,79})[ \t]*(?:=|:)[ \t]*(\d+(?:\.\d+)?)[ \t]*%?/g;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(message)) !== null) {
      const label = match[1].trim().replace(/[.,;:]$/, '');
      const value = Number(match[2]);
      if (label && Number.isFinite(value) && value >= 0) {
        entries.push({ label, value });
      }
    }

    if (entries.length < 2) return null;

    return {
      type,
      title: type === 'pie' ? 'Pie Chart' : 'Bar Chart',
      labels: entries.map((entry) => entry.label),
      values: entries.map((entry) => entry.value),
    };
  }

  private buildLiteralChartResponse(spec: LiteralChartSpec): string {
    return [
      `Here is the ${spec.type === 'pie' ? 'pie chart' : 'bar chart'} from the values you provided:`,
      '',
      this.graphBlock({
        schemaVersion: 1,
        type: spec.type,
        title: spec.title,
        labels: spec.labels,
        values: spec.values,
        ...(spec.type === 'bar' ? { xLabel: 'Category', yLabel: 'Value' } : {}),
      }),
    ].join('\n');
  }

  private graphBlock(spec: Record<string, unknown>): string {
    return ['```graph', JSON.stringify(spec, null, 2), '```'].join('\n');
  }

  private getWeekLabel(date: Date): string {
    const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const day = utc.getUTCDay() || 7;
    utc.setUTCDate(utc.getUTCDate() - day + 1);
    return utc.toISOString().slice(0, 10);
  }

  private getMonthLabel(date: Date): string {
    return date.toISOString().slice(0, 7);
  }

  private incrementCount(map: Map<string, number>, key: string, amount = 1): void {
    map.set(key, (map.get(key) ?? 0) + amount);
  }

  private entriesToLabelsAndValues(
    map: Map<string, number>,
    limit?: number,
    emptyLabel = 'No records',
    sortBy: 'label' | 'valueDesc' = 'label',
  ): { labels: string[]; values: number[]; isEmpty: boolean } {
    const entries = Array.from(map.entries()).sort(([aLabel, aValue], [bLabel, bValue]) => {
      if (sortBy === 'valueDesc') {
        return bValue - aValue || aLabel.localeCompare(bLabel);
      }
      return aLabel.localeCompare(bLabel);
    });
    const selected = typeof limit === 'number'
      ? sortBy === 'valueDesc' ? entries.slice(0, limit) : entries.slice(-limit)
      : entries;

    if (selected.length === 0) {
      return { labels: [emptyLabel], values: [0], isEmpty: true };
    }

    return {
      labels: selected.map(([label]) => label),
      values: selected.map(([, value]) => value),
      isEmpty: false,
    };
  }

  private emptyChartNote(metric: string, isEmpty: boolean): string {
    return isEmpty ? `No ${metric} records were found, so the chart shows a zero-record state.` : '';
  }

  private async buildAdminAnalyticsDashboardResponse(): Promise<string> {
    const now = new Date();
    const [borrows, reservations, overdueBorrows, finePayments] = await Promise.all([
      this.prisma.borrow.findMany({
        include: {
          user: {
            select: {
              faculty: { select: { name: true, code: true } },
            },
          },
        },
      }),
      this.prisma.reservation.findMany({
        select: { createdAt: true },
      }),
      this.prisma.borrow.findMany({
        where: {
          OR: [
            { status: BorrowStatus.OVERDUE },
            { status: BorrowStatus.ACTIVE, dueAt: { lt: now } },
          ],
        },
        select: { dueAt: true },
      }),
      this.prisma.finePayment.findMany({
        where: { status: FineStatus.PAID, paidAt: { not: null } },
        select: { amount: true, paidAt: true },
      }),
    ]);

    const borrowedByFaculty = new Map<string, number>();
    for (const borrow of borrows) {
      const faculty = borrow.user.faculty;
      this.incrementCount(borrowedByFaculty, faculty?.name ?? faculty?.code ?? 'Unassigned');
    }

    const reservationsByWeek = new Map<string, number>();
    for (const reservation of reservations) {
      this.incrementCount(reservationsByWeek, this.getWeekLabel(reservation.createdAt));
    }

    const overdueByWeek = new Map<string, number>();
    for (const borrow of overdueBorrows) {
      this.incrementCount(overdueByWeek, this.getWeekLabel(borrow.dueAt));
    }

    const finePaymentsByMonth = new Map<string, number>();
    for (const payment of finePayments) {
      if (payment.paidAt) {
        this.incrementCount(finePaymentsByMonth, this.getMonthLabel(payment.paidAt), Number(payment.amount));
      }
    }

    const borrowed = this.entriesToLabelsAndValues(borrowedByFaculty);
    const reservationsWeekly = this.entriesToLabelsAndValues(reservationsByWeek, 12);
    const overdueWeekly = this.entriesToLabelsAndValues(overdueByWeek, 12);
    const finesMonthly = this.entriesToLabelsAndValues(finePaymentsByMonth, 12);

    return [
      '## Admin Analytics Dashboard',
      '',
      'These charts use live library database records available to administrators. Empty charts mean there are no matching records for that metric.',
      '',
      '### Borrowed Books by Faculty',
      '',
      this.emptyChartNote('borrowed-book faculty', borrowed.isEmpty),
      '',
      this.graphBlock({
        schemaVersion: 1,
        type: 'bar',
        title: 'Borrowed Books by Faculty',
        labels: borrowed.labels,
        values: borrowed.values,
        xLabel: 'Faculty',
        yLabel: 'Borrow count',
      }),
      '',
      '### Reservations per Week',
      '',
      this.emptyChartNote('reservation', reservationsWeekly.isEmpty),
      '',
      this.graphBlock({
        schemaVersion: 1,
        type: 'bar',
        title: 'Reservations per Week',
        labels: reservationsWeekly.labels,
        values: reservationsWeekly.values,
        xLabel: 'Week starting',
        yLabel: 'Reservations',
      }),
      '',
      '### Overdue Books Trend',
      '',
      this.emptyChartNote('overdue borrow', overdueWeekly.isEmpty),
      '',
      this.graphBlock({
        schemaVersion: 1,
        type: 'bar',
        title: 'Overdue Books by Due Week',
        labels: overdueWeekly.labels,
        values: overdueWeekly.values,
        xLabel: 'Due week starting',
        yLabel: 'Overdue borrows',
      }),
      '',
      '### Fine Payments by Month',
      '',
      this.emptyChartNote('paid fine', finesMonthly.isEmpty),
      '',
      this.graphBlock({
        schemaVersion: 1,
        type: 'bar',
        title: 'Fine Payments by Month',
        labels: finesMonthly.labels,
        values: finesMonthly.values,
        xLabel: 'Month',
        yLabel: 'Amount paid',
      }),
    ].join('\n');
  }

  private async buildMostBorrowedCategoryDashboardResponse(limit = 12, chartType: 'bar' | 'pie' = 'bar'): Promise<string> {
    const borrows = await this.prisma.borrow.findMany({
      include: {
        bookCopy: {
          include: {
            book: { select: { category: true } },
          },
        },
      },
    });

    const categories = new Map<string, number>();
    for (const borrow of borrows) {
      this.incrementCount(categories, borrow.bookCopy.book.category ?? 'Uncategorized');
    }

    const chart = this.entriesToLabelsAndValues(categories, limit, 'No borrowed categories', 'valueDesc');

    const graphSpec: Record<string, unknown> = {
      schemaVersion: 1,
      type: chartType,
      title: 'Most Borrowed Book Categories',
      labels: chart.labels,
      values: chart.values,
    };
    if (chartType === 'bar') {
      graphSpec.xLabel = 'Category';
      graphSpec.yLabel = 'Borrow count';
    }

    return [
      '## Most Borrowed Book Categories',
      '',
      'This chart uses live borrow records grouped by each book category.',
      '',
      this.emptyChartNote('borrowed category', chart.isEmpty),
      '',
      this.graphBlock(graphSpec),
    ].join('\n');
  }

  private async buildMostBorrowedBooksDashboardResponse(limit = 12, chartType: 'bar' | 'pie' = 'bar'): Promise<string> {
    const borrows = await this.prisma.borrow.findMany({
      include: {
        bookCopy: {
          include: {
            book: { select: { title: true } },
          },
        },
      },
    });

    const books = new Map<string, number>();
    for (const borrow of borrows) {
      this.incrementCount(books, borrow.bookCopy.book.title);
    }

    const chart = this.entriesToLabelsAndValues(books, limit, 'No borrowed books', 'valueDesc');
    const maxBorrowCount = chart.isEmpty ? 0 : Math.max(...chart.values);
    const topTitles = chart.labels.filter((_, index) => chart.values[index] === maxBorrowCount && maxBorrowCount > 0);

    const graphSpec: Record<string, unknown> = {
      schemaVersion: 1,
      type: chartType,
      title: 'Most Borrowed Books',
      labels: chart.labels,
      values: chart.values,
    };
    if (chartType === 'bar') {
      graphSpec.xLabel = 'Book title';
      graphSpec.yLabel = 'Borrow count';
    }

    return [
      '## Most Borrowed Books',
      '',
      'This chart uses live borrow records grouped by exact book title.',
      '',
      chart.isEmpty
        ? this.emptyChartNote('borrowed book', true)
        : `Most borrowed title${topTitles.length === 1 ? '' : 's'}: ${topTitles.map((title) => `**${title}**`).join(', ')} (${maxBorrowCount} borrow${maxBorrowCount === 1 ? '' : 's'}).`,
      '',
      this.graphBlock(graphSpec),
    ].join('\n');
  }

  private async buildAdminDashboardSnapshotResponse(): Promise<string> {
    const snapshot = await this.dashboardService.getAdminSnapshot();
    const statusLines = this.formatIndexStatusLines(snapshot);
    const failedBooks = this.formatFailedBookPreviewLines(snapshot, 5);
    const metadataPreview = this.formatMetadataIssuesPreview(snapshot, 2);
    const facultyLines = this.formatCountList(
      snapshot.collectionInsights.booksByFaculty.slice(0, 5).map((item) => ({ label: item.facultyName, count: item.count })),
      'None available',
    );
    const categoryLines = this.formatCountList(
      snapshot.collectionInsights.booksByCategory.slice(0, 5).map((item) => ({ label: item.category, count: item.count })),
      'None available',
    );
    const borrowedLines = this.formatCountList(
      snapshot.collectionInsights.mostBorrowedBooks.slice(0, 5).map((item) => ({ label: item.title, count: item.borrowCount })),
      'None available',
    );
    const reservedLines = this.formatCountList(
      snapshot.collectionInsights.mostReservedBooks.slice(0, 5).map((item) => ({ label: item.title, count: item.reservationCount })),
      'None available',
    );
    const materialStatusLines = snapshot.materialsOverview.byIndexStatus.map((entry) => `${entry.status} (${entry.count})`);

    return [
      '## Admin Dashboard Snapshot',
      '',
      'This summary uses live database data only. It is capped and does not include AI message content or book chunk text.',
      '',
      '### Command Summary',
      `- Total books: ${snapshot.commandSummary.totalBooks}`,
      `- Indexed books: ${snapshot.commandSummary.indexedBooks} (${snapshot.commandSummary.indexedBooksPercent}%)`,
      `- Failed indexing books: ${snapshot.commandSummary.failedIndexingBooks}`,
      `- Pending reservations: ${snapshot.commandSummary.pendingReservations}`,
      `- Overdue borrows: ${snapshot.commandSummary.overdueBorrows}`,
      `- Pending materials: ${snapshot.commandSummary.pendingMaterials}`,
      `- Active users: ${snapshot.commandSummary.activeUsers}`,
      '',
      '### Indexing Health',
      `- Status distribution: ${statusLines.length > 0 ? statusLines.join(', ') : 'No indexing records'}`,
      `- Total chunks: ${snapshot.indexingHealth.totalChunks}`,
      `- Average chunks per indexed book: ${snapshot.indexingHealth.averageChunksPerIndexedBook}`,
      `- Zero-chunk indexed books: ${snapshot.indexingHealth.zeroChunkIndexedBooks}`,
      `- Last indexed at: ${snapshot.indexingHealth.lastIndexedAt ?? 'Not available'}`,
      `- Failed books preview: ${failedBooks.length > 0 ? failedBooks.join('; ') : 'None'}`,
      `- Failure reason note: the current schema does not store indexing failure reasons, so only status, chunk count, and page data are available.`,
      '',
      '### Operations Queue',
      `- Pending reservations: ${snapshot.operationsQueue.pendingReservations}`,
      `- Ready pickups: ${snapshot.operationsQueue.readyPickups}`,
      `- Active borrows: ${snapshot.operationsQueue.activeBorrows}`,
      `- Overdue borrows: ${snapshot.operationsQueue.overdueBorrows}`,
      `- Pending material approvals: ${snapshot.operationsQueue.pendingMaterialApprovals}`,
      `- Failed indexing review: ${snapshot.operationsQueue.failedIndexingReview}`,
      '',
      '### Collection Insights',
      `- Books by faculty: ${facultyLines}`,
      `- Books by category: ${categoryLines}`,
      `- Missing metadata: ISBN ${snapshot.collectionInsights.missingMetadata.missingIsbn}, description ${snapshot.collectionInsights.missingMetadata.missingDescription}, category ${snapshot.collectionInsights.missingMetadata.missingCategory}, subject tags ${snapshot.collectionInsights.missingMetadata.missingSubjectTags}, faculty ${snapshot.collectionInsights.missingMetadata.missingFaculty}, cover image ${snapshot.collectionInsights.missingMetadata.missingCoverImage}`,
      `- Metadata issue preview:\n${metadataPreview.length > 0 ? metadataPreview : '  No metadata issues in preview.'}`,
      `- Most borrowed books: ${borrowedLines}`,
      `- Most reserved books: ${reservedLines}`,
      '',
      '### Materials Overview',
      `- Total materials: ${snapshot.materialsOverview.total}`,
      `- Pending approval: ${snapshot.materialsOverview.pendingApproval}`,
      `- Approved: ${snapshot.materialsOverview.approved}`,
      `- Published: ${snapshot.materialsOverview.published}`,
      `- By index status: ${materialStatusLines.length > 0 ? materialStatusLines.join(', ') : 'No material index records'}`,
      `- Total material chunks: ${snapshot.materialsOverview.totalChunks}`,
      '',
      '### OZ AI Usage',
      `- Conversations: ${snapshot.aiUsage.conversations}`,
      `- Messages: ${snapshot.aiUsage.messages}`,
      `- Active users: ${snapshot.aiUsage.activeUsers}`,
      `- Assistant response rate: ${snapshot.aiUsage.assistantResponseRate}%`,
      `- Period: ${snapshot.aiUsage.period}`,
      '',
      'Use this snapshot for real operational summaries, indexing health checks, metadata cleanup, and prioritizing admin actions. If a requested metric is not present here, say the backend data is unavailable rather than guessing.',
    ].join('\n');
  }

  private async buildAdminIndexingReportResponse(): Promise<string> {
    const snapshot = await this.dashboardService.getAdminSnapshot();
    const statusLines = this.formatIndexStatusLines(snapshot);
    const failedBooks = this.formatFailedBookPreviewLines(snapshot, 5);

    return [
      '## Indexing Health Report',
      '',
      `- Total books: ${snapshot.commandSummary.totalBooks}`,
      `- Indexed books: ${snapshot.commandSummary.indexedBooks} (${snapshot.commandSummary.indexedBooksPercent}%)`,
      `- Failed indexing books: ${snapshot.commandSummary.failedIndexingBooks}`,
      `- Status distribution: ${statusLines.length > 0 ? statusLines.join(', ') : 'No indexing records'}`,
      `- Total chunks: ${snapshot.indexingHealth.totalChunks}`,
      `- Average chunks per indexed book: ${snapshot.indexingHealth.averageChunksPerIndexedBook}`,
      `- Zero-chunk indexed books: ${snapshot.indexingHealth.zeroChunkIndexedBooks}`,
      `- Last indexed at: ${snapshot.indexingHealth.lastIndexedAt ?? 'Not available'}`,
      `- Failed books preview: ${failedBooks.length > 0 ? failedBooks.join('; ') : 'None'}`,
      '- Failure reason note: the current schema does not store indexing failure reasons, so only status, chunk count, and page data are available.',
      '',
      'RAG readiness depends on indexed chunks and the presence of readable source URLs. If a requested metric is not present here, the backend data is unavailable rather than guessed.',
    ].join('\n');
  }

  private async buildCatalogMetadataHealthResponse(): Promise<string> {
    const snapshot = await this.dashboardService.getAdminSnapshot();
    const facultyLines = this.formatCountList(
      snapshot.collectionInsights.booksByFaculty.slice(0, 5).map((item) => ({ label: item.facultyName, count: item.count })),
      'None available',
    );
    const categoryLines = this.formatCountList(
      snapshot.collectionInsights.booksByCategory.slice(0, 5).map((item) => ({ label: item.category, count: item.count })),
      'None available',
    );
    const preview = snapshot.collectionInsights.metadataIssuesPreview ?? [];
    const previewLines = this.formatMetadataIssuesPreview(snapshot, 10);
    const hasIssues = [
      snapshot.collectionInsights.missingMetadata.missingIsbn,
      snapshot.collectionInsights.missingMetadata.missingDescription,
      snapshot.collectionInsights.missingMetadata.missingCategory,
      snapshot.collectionInsights.missingMetadata.missingSubjectTags,
      snapshot.collectionInsights.missingMetadata.missingFaculty,
      snapshot.collectionInsights.missingMetadata.missingCoverImage,
    ].some((count) => count > 0);

    const recommendedActions = [
      snapshot.collectionInsights.missingMetadata.missingCategory > 0 ? 'Prioritize assigning missing categories and subjects.' : null,
      snapshot.collectionInsights.missingMetadata.missingIsbn > 0 ? 'Fill missing ISBN values for catalog integrity.' : null,
      snapshot.collectionInsights.missingMetadata.missingDescription > 0 ? 'Add short descriptions to improve discovery.' : null,
      snapshot.collectionInsights.missingMetadata.missingFaculty > 0 ? 'Assign faculty to uncategorized books.' : null,
      snapshot.collectionInsights.missingMetadata.missingCoverImage > 0 ? 'Add cover images for visually incomplete catalog records.' : null,
      snapshot.collectionInsights.missingMetadata.missingSubjectTags > 0 ? 'Add subject tags to improve search and recommendations.' : null,
    ].filter((action): action is string => Boolean(action));

    return [
      '## Catalog Metadata Health',
      '',
      `- Missing ISBN: ${snapshot.collectionInsights.missingMetadata.missingIsbn}`,
      `- Missing description: ${snapshot.collectionInsights.missingMetadata.missingDescription}`,
      `- Missing category: ${snapshot.collectionInsights.missingMetadata.missingCategory}`,
      `- Missing subject tags: ${snapshot.collectionInsights.missingMetadata.missingSubjectTags}`,
      `- Missing faculty: ${snapshot.collectionInsights.missingMetadata.missingFaculty}`,
      `- Missing cover image: ${snapshot.collectionInsights.missingMetadata.missingCoverImage}`,
      `- Books by faculty: ${facultyLines}`,
      `- Books by category: ${categoryLines}`,
      '',
      hasIssues
        ? 'Here are the books I can identify from the dashboard data.'
        : 'All checked catalog metadata fields are complete.',
      ...(preview.length > 0
        ? [previewLines]
        : []),
      '',
      `Recommended actions: ${recommendedActions.length > 0 ? recommendedActions.join(' ') : 'Catalog metadata is complete for the tracked fields.'}`,
      'Do not invent missing book titles: this report only exposes aggregate counts and grouped catalog health data from the dashboard snapshot.',
    ].join('\n');
  }

  private async buildLibraryOperationsSummaryResponse(): Promise<string> {
    const snapshot = await this.dashboardService.getAdminSnapshot();

    const priorityOrder = [
      snapshot.operationsQueue.failedIndexingReview > 0 ? 'Review failed indexing items first.' : null,
      snapshot.operationsQueue.pendingMaterialApprovals > 0 ? 'Process pending material approvals next.' : null,
      snapshot.operationsQueue.overdueBorrows > 0 ? 'Handle overdue borrows and follow-up actions.' : null,
      snapshot.operationsQueue.pendingReservations > 0 ? 'Clear pending reservations.' : null,
      snapshot.operationsQueue.readyPickups > 0 ? 'Notify users about ready pickups.' : null,
    ].filter((item): item is string => Boolean(item));

    return [
      '## Library Operations Summary',
      '',
      `- Pending reservations: ${snapshot.operationsQueue.pendingReservations}`,
      `- Ready pickups: ${snapshot.operationsQueue.readyPickups}`,
      `- Active borrows: ${snapshot.operationsQueue.activeBorrows}`,
      `- Overdue borrows: ${snapshot.operationsQueue.overdueBorrows}`,
      `- Pending material approvals: ${snapshot.operationsQueue.pendingMaterialApprovals}`,
      `- Failed indexing review: ${snapshot.operationsQueue.failedIndexingReview}`,
      `- Pending materials: ${snapshot.commandSummary.pendingMaterials}`,
      '',
      `Recommended priority order: ${priorityOrder.length > 0 ? priorityOrder.join(' ') : 'No pending admin actions were found in the snapshot.'}`,
      'Use this summary for current admin actions and operational triage only. It does not include user names, AI message content, or book chunk text.',
    ].join('\n');
  }

  private formatCountList(items: Array<{ label: string; count: number }>, emptyLabel: string): string {
    if (!items.length) return emptyLabel;
    return items.map((item) => `${item.label} (${item.count})`).join(', ');
  }

  private formatIndexStatusLines(snapshot: AdminSnapshot): string[] {
    return snapshot.indexingHealth.byStatus.map((entry) => `${entry.status} (${entry.count}, ${entry.percentage}%)`);
  }

  private formatFailedBookPreviewLines(snapshot: AdminSnapshot, limit: number): string[] {
    return snapshot.indexingHealth.failedBooksPreview.slice(0, limit).map((book) =>
      `${book.title} [${book.pdfIndexStatus}; chunks=${book.chunks}; pages=${book.pdfPageCount ?? 'n/a'}]`,
    );
  }

  private formatMetadataIssuesPreview(snapshot: AdminSnapshot, limit: number): string {
    const entries = (snapshot.collectionInsights.metadataIssuesPreview ?? []).slice(0, limit);
    if (!entries.length) {
      return '';
    }

    return entries.map((book) => [
      `- ${book.title}`,
      `  Missing: ${book.missingFields.length > 0 ? book.missingFields.join(', ') : 'none'}`,
      `  Catalog: [Open catalog page](${book.catalogUrl})`,
      `  Edit: [Edit book](${book.adminEditUrl})`,
    ].join('\n')).join('\n\n');
  }

  private normalizeAdminToolName(name: string): string {
    const aliases: Record<string, string> = {
      get_admin_dashboard: 'get_admin_dashboard_snapshot',
      get_admin_dashboard_summary: 'get_admin_dashboard_snapshot',
      get_admin_snapshot: 'get_admin_dashboard_snapshot',
      get_dashboard_snapshot: 'get_admin_dashboard_snapshot',
      get_librarian_priority_summary: 'get_library_operations_summary',
      get_admin_priority_summary: 'get_library_operations_summary',
    };

    return aliases[name] ?? name;
  }

  private detectFullRecall(message: string): boolean {
    return (
      /what (have|did) we (discuss|talk|cover|do)/i.test(message) ||
      /recall (this|the|our|full|entire) (chat|session|conversation|history)/i.test(message) ||
      /summarize (the|this|our|full|entire) (session|chat|conversation|history)/i.test(message) ||
      /show (me |us )?(the |our )?(full |entire |all |complete )?(chat|session|conversation) history/i.test(message) ||
      /what did (we|i) (do|discuss|cover|say|ask) (so far|in this|today)/i.test(message) ||
      /show (earlier|previous|past) discussion/i.test(message)
    );
  }

  private formatMessagesForRecall(messages: { role: string; content: string }[]): string {
    return messages
      .map((m) => `${m.role === 'user' ? 'User' : 'OZ'}: ${m.content}`)
      .join('\n');
  }

  private async getRecentConversationMessages(
    userId: string,
    conversationId: string,
  ): Promise<ConversationMemoryMessage[]> {
    const rows = await this.prisma.aiMessage.findMany({
      where: { userId, conversationId },
      orderBy: { createdAt: 'desc' },
      take: AgentService.MEMORY_RECALL_LIMITS.recentContextMessages,
      select: { role: true, content: true },
    });

    return rows.reverse();
  }

  private async getRecallMessagesForConversation(
    userId: string,
    conversationId: string,
  ): Promise<{
    messages: ConversationMemoryMessage[];
    totalCount: number;
    truncated: boolean;
  }> {
    const totalCount = await this.prisma.aiMessage.count({
      where: { userId, conversationId },
    });

    const rows = await this.prisma.aiMessage.findMany({
      where: { userId, conversationId },
      orderBy: { createdAt: 'desc' },
      take: AgentService.MEMORY_RECALL_LIMITS.maxMessagesProcessedPerRecall,
      select: { role: true, content: true },
    });

    const messages = rows.reverse();

    return {
      messages,
      totalCount,
      truncated: totalCount > messages.length,
    };
  }

  private async completeRecallPrompt(args: {
    userId: string;
    conversationId?: string;
    model: string;
    messages: Array<{ role: string; content: string }>;
    maxTokens: number;
    fallbackText: string;
  }): Promise<string> {
    try {
      const res = await this.fetchOpenRouterChat({
          model: args.model,
          messages: args.messages,
          stream: false,
          max_tokens: args.maxTokens,
      });

      if (!res.ok) {
        const errText = await res.text();
        this.logger.warn(`Recall completion failed (${res.status}): ${errText}`);
        return AgentService.FINAL_PROVIDER_FAILURE_MESSAGES[res.status] ?? args.fallbackText;
      }

      const data = await res.json() as {
        choices: Array<{ message: { content: string | null } }>;
        usage?: { prompt_tokens: number; completion_tokens: number };
      };

      this.tokenTrackerService.record(args.userId, args.conversationId, {
        provider: 'openrouter',
        model: args.model,
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      });

      return data.choices[0]?.message?.content?.trim() || args.fallbackText;
    } catch (err) {
      this.logger.warn(`Recall completion error: ${String(err)}`);
      return args.fallbackText;
    }
  }

  private extractStudyMaterialId(history: ConversationMemoryMessage[]): string | null {
    for (const msg of history) {
      if (msg.role === 'assistant') {
        const match = /<!--\s*oz-material-id:\s*([a-zA-Z0-9_-]+)\s*-->/.exec(msg.content);
        if (match) return match[1];
      }
    }
    return null;
  }

  private async buildMaterialStudyBlock(
    materialId: string | null,
    accessContext: MaterialAccessContext,
  ): Promise<string> {
    if (!materialId) return '';

    const material = await this.prisma.material.findFirst({
      where: {
        id: materialId,
        isApproved: true,
        isPublished: true,
        indexStatus: IndexStatus.INDEXED,
        ...buildMaterialAccessWhere(accessContext),
      },
      select: {
        title: true,
        fileUrl: true,
      },
    });

    if (!material) return '';

    if (material.fileUrl) {
      return `\n\n## Active Material Study Session\n\nThis conversation is a dedicated study session for: **${material.title}**\nThe uploaded material read URL is: \`${material.fileUrl}\`\nFor any question about page count, chapters, sections, table of contents, structure, content, quotes, summaries, or what a chapter/page contains, call \`read_ebook\` with this URL directly. Use \`get_material_outline\` only if \`read_ebook\` cannot extract readable content or the user asks for a quick indexed outline. When listing chapters, preserve or add explicit labels like "Chapter 1:", "Chapter 2:", etc., and render them as a vertical Markdown list with one chapter per line. Do not refuse these questions before trying the tool.`;
    }

    return `\n\n## Active Material Study Session\n\nThis conversation is a dedicated study session for: **${material.title}**. The material ID is \`${materialId}\`. When the user asks about chapters, sections, table of contents, outline, structure, or any question about what the material covers, call \`get_material_outline\` with \`materialId: "${materialId}"\`. When listing chapters, preserve or add explicit labels like "Chapter 1:", "Chapter 2:", etc., and render them as a vertical Markdown list with one chapter per line. Do not refuse these questions — always call the tool first.`;
  }

  private detectResponseIntent(message: string): ResponseIntent {
    const lower = message.toLowerCase();
    if (/explain|summarize|describe|analyze|analyse|elaborate|break.?down|why is/.test(lower)) {
      return 'elaborate';
    }
    if (/write|generate|create|implement|format|give me a list|bullet|steps|table/.test(lower)) {
      return 'structured';
    }
    return 'concise';
  }

  // ── Conversations ──────────────────────────────────────────────

  private buildConversationModeState(conversation: {
    studyBookId?: string | null;
    manualModes?: string[];
    lastAutoModes?: string[];
  }): AiModeState {
    return buildAiModeState({
      manualModes: conversation.manualModes ?? [],
      lastAutoModes: conversation.lastAutoModes ?? [],
      isStudySession: !!conversation.studyBookId,
    });
  }

  private normalizeManualModel(model?: string | null): string | null {
    if (!model || model === AUTO_MODEL_ID) return null;
    return isAllowlistedModel(model) ? model : null;
  }

  private buildConversationModelState(conversation: {
    manualModel?: string | null;
    lastResolvedModel?: string | null;
    lastModelSelectionSource?: string | null;
  }): ConversationModelState {
    const manualModel = this.normalizeManualModel(conversation.manualModel);
    const lastResolvedModel = conversation.lastResolvedModel ?? null;
    const lastModelSelectionSource = (conversation.lastModelSelectionSource as ModelSelectionSource | null) ?? null;

    return {
      manualModel,
      lastResolvedModel,
      lastModelSelectionSource,
      activeModel: lastResolvedModel ?? manualModel,
      reason: null,
    };
  }

  private resolveModelSelection(
    message: string,
    hasImage: boolean,
    manualModel?: string | null,
    isStudySession?: boolean,
  ): ConversationModelState {
    const normalizedManualModel = this.normalizeManualModel(manualModel);
    const requiresTools = !hasImage && !this.isSimpleMessage(message);
    const requiresImage = hasImage;

    if (normalizedManualModel) {
      const entry = getModelEntry(normalizedManualModel);
      if (requiresImage && entry && !entry.capabilities.supportsImages) {
        this.logFallback(normalizedManualModel, OPENROUTER_MODELS.CHEAP, 'capability_fallback', 'image_required');
        return {
          manualModel: normalizedManualModel,
          lastResolvedModel: OPENROUTER_MODELS.CHEAP,
          lastModelSelectionSource: 'capability_fallback',
          activeModel: OPENROUTER_MODELS.CHEAP,
          reason: 'image_required',
        };
      }
      if (requiresTools && entry && !entry.capabilities.supportsTools) {
        this.logFallback(normalizedManualModel, OPENROUTER_MODELS.CHEAP, 'capability_fallback', 'tools_required');
        return {
          manualModel: normalizedManualModel,
          lastResolvedModel: OPENROUTER_MODELS.CHEAP,
          lastModelSelectionSource: 'capability_fallback',
          activeModel: OPENROUTER_MODELS.CHEAP,
          reason: 'tools_required',
        };
      }
      return {
        manualModel: normalizedManualModel,
        lastResolvedModel: normalizedManualModel,
        lastModelSelectionSource: 'manual',
        activeModel: normalizedManualModel,
        reason: 'manual_override',
      };
    }

    // Auto mode
    let resolvedModel: string = OPENROUTER_MODELS.CHEAP;
    let reason = 'default_tools';

    if (hasImage && this.isTechnicalOrScientificQuery(message)) {
      resolvedModel = OPENROUTER_MODELS.TECHNICAL;
      reason = 'technical_image';
    } else if (hasImage) {
      resolvedModel = OPENROUTER_MODELS.CHEAP;
      reason = 'image';
    } else if (this.isTechnicalOrScientificQuery(message)) {
      resolvedModel = OPENROUTER_MODELS.TECHNICAL;
      reason = 'technical_scientific_query';
    } else if (isStudySession || this.isDeepQuery(message)) {
      resolvedModel = OPENROUTER_MODELS.SMART;
      reason = isStudySession ? 'study_session' : 'deep_query';
    } else if (this.isSimpleMessage(message)) {
      resolvedModel = OPENROUTER_MODELS.FREE;
      reason = 'simple_query';
    }

    return {
      manualModel: null,
      lastResolvedModel: resolvedModel,
      lastModelSelectionSource: 'auto',
      activeModel: resolvedModel,
      reason,
    };
  }

  private logFallback(
    preferred: string,
    actual: string,
    source: Extract<ModelSelectionSource, 'capability_fallback' | 'rate_limit_fallback'>,
    reason: string,
  ): void {
    this.logger.warn(
      `[model-fallback] preferred=${preferred} actual=${actual} source=${source} reason=${reason}`,
    );
  }

  private serializeConversation(conversation: {
    id: string;
    title: string;
    createdAt: Date;
    updatedAt: Date;
    studyBookId?: string | null;
    manualModes?: string[];
    lastAutoModes?: string[];
    manualModel?: string | null;
    lastResolvedModel?: string | null;
    lastModelSelectionSource?: string | null;
  }) {
    return {
      id: conversation.id,
      title: conversation.title,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      studyBookId: conversation.studyBookId ?? null,
      ...this.buildConversationModeState(conversation),
      ...this.buildConversationModelState(conversation),
    };
  }

  async getConversations(userId: string) {
    const conversations = await this.prisma.aiConversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        title: true,
        createdAt: true,
        updatedAt: true,
        studyBookId: true,
        manualModes: true,
        lastAutoModes: true,
        manualModel: true,
        lastResolvedModel: true,
        lastModelSelectionSource: true,
      },
    });

    return conversations.map((conversation) => this.serializeConversation(conversation));
  }

  async createConversation(userId: string) {
    const conversation = await this.prisma.aiConversation.create({
      data: { userId, title: 'New Chat' },
      select: {
        id: true,
        title: true,
        createdAt: true,
        updatedAt: true,
        studyBookId: true,
        manualModes: true,
        lastAutoModes: true,
        manualModel: true,
        lastResolvedModel: true,
        lastModelSelectionSource: true,
      },
    });

    return this.serializeConversation(conversation);
  }

  async deleteConversation(id: string, userId: string) {
    await this.prisma.aiConversation.deleteMany({ where: { id, userId } });
  }

  async conversationBelongsToUser(conversationId: string, userId: string): Promise<boolean> {
    const conv = await this.prisma.aiConversation.findFirst({ where: { id: conversationId, userId } });
    return conv !== null;
  }

  // ── History ────────────────────────────────────────────────────

  async getHistory(userId: string, conversationId?: string) {
    return this.prisma.aiMessage.findMany({
      where: conversationId ? { userId, conversationId } : { userId, conversationId: null },
      orderBy: { createdAt: 'asc' },
      take: 50,
      select: { id: true, role: true, content: true, createdAt: true },
    });
  }

  async saveMessage(userId: string, role: string, content: string, conversationId?: string) {
    return this.prisma.aiMessage.create({
      data: { userId, role, content, ...(conversationId ? { conversationId } : {}) },
    });
  }

  // ── Study sessions ─────────────────────────────────────────────

  async createStudySession(
    userId: string,
    bookId: string,
    requestedManualModes?: string[] | string,
  ): Promise<{ conversationId: string; openingMessage: string }> {
    const book = await this.prisma.book.findUnique({
      where: { id: bookId },
      select: {
        title: true,
        authors: true,
        description: true,
        category: true,
        subjectTags: true,
        publicationYear: true,
        publisher: true,
        pageCount: true,
        isEbookAvailable: true,
        _count: { select: { chunks: true } },
      },
    });

    if (!book) {
      throw new NotFoundException(`Book ${bookId} not found`);
    }

    const conv = await this.prisma.aiConversation.create({
      data: {
        userId,
        title: `Study: ${book.title.slice(0, 50)}`,
        studyBookId: bookId,
        manualModes: normalizeAiModes(requestedManualModes),
        lastAutoModes: getDefaultAutoModes(true),
        manualModel: null,
        lastResolvedModel: OPENROUTER_MODELS.STUDY,
        lastModelSelectionSource: 'auto',
      },
    });

    const authorsStr = Array.isArray(book.authors) ? book.authors.join(', ') : (book.authors ?? '');
    const subjectTagsStr = Array.isArray(book.subjectTags) && book.subjectTags.length > 0
      ? book.subjectTags.join(', ')
      : 'none';
    const publisherSuffix = book.publisher ? `by ${book.publisher}` : '';
    const indexedChunkCount = book._count?.chunks ?? 0;
    const indexedContentNote = indexedChunkCount > 0
      ? `Indexed chunks available: ${indexedChunkCount}. Mention that OZ can use indexed book content in follow-up questions.`
      : 'Indexed chunks available: 0. Do not imply OZ has indexed page-level book content yet.';

    const studyPrompt = `You are a university library study assistant. A student has opened a dedicated study session for this book.

Title: ${book.title}
Authors: ${authorsStr}
Category: ${book.category ?? 'Not specified'}
Subject tags: ${subjectTagsStr}
Description: ${book.description ?? 'No description available'}
Published: ${book.publicationYear ?? 'Unknown'} ${publisherSuffix}
Pages: ${book.pageCount ?? 'Unknown'}
E-book available: ${book.isEbookAvailable ? 'Yes' : 'No'}
${indexedContentNote}

Write a structured study guide in markdown covering:
1. **Quick summary**
2. **Best for**
3. **Difficulty level**
4. **Prerequisites**
5. **Key concepts**
6. **Study roadmap**
7. **Practice tasks**
8. **Quiz questions**
9. **Common mistakes to avoid**
10. **Mastery checklist**
11. **What to ask OZ next**

Keep the guide practical and not too long. Base it on the book metadata above. Do not invent chapters, page-specific details, or quotes unless indexed or readable content is supplied by a tool.`;

    let studyGuide = '';
    try {
      const res = await this.fetchOpenRouterChat({
          model: OPENROUTER_MODELS.STUDY,
          messages: [{ role: 'user', content: studyPrompt }],
          max_tokens: this.studyGuideMaxTokens,
      });

      if (!res.ok) {
        const errText = await res.text();
        this.logger.warn(`Study guide generation failed (${res.status}): ${errText} — using rule-based fallback`);
      } else {
        const data = await res.json() as { choices: Array<{ message: { content: string | null } }> };
        studyGuide = data.choices[0]?.message?.content ?? '';
      }
    } catch (err) {
      this.logger.warn(`Study guide LLM error: ${String(err)} — using rule-based fallback`);
    }

    if (!studyGuide) {
      studyGuide = `## Study Guide: ${book.title}\n\n` +
        `**Authors:** ${authorsStr || 'Unknown'}\n` +
        (book.category ? `**Category:** ${book.category}\n` : '') +
        `**Indexed chunks available:** ${indexedChunkCount}\n` +
        (book.description ? `\n${book.description}\n` : '') +
        `\n### Quick summary\n\n` +
        `${book.description ?? 'Use the book metadata and follow-up questions to build a focused study path.'}\n\n` +
        `### Best for\n\n` +
        `Students studying ${book.category ?? 'this subject'} who want a guided reading path.\n\n` +
        `### Difficulty level\n\n` +
        `Use the first follow-up question to set this as beginner, intermediate, or advanced.\n\n` +
        `### Prerequisites\n\n` +
        `Review the basic vocabulary for this subject before reading deeply.\n\n` +
        `### Key concepts\n\n` +
        `Use the subject tags and follow-up questions to identify the most important concepts.\n\n` +
        `### Study roadmap\n\n` +
        `1. Skim the metadata and contents if available.\n` +
        `2. Read one section at a time and write short notes.\n` +
        `3. Ask OZ to explain hard passages or create practice questions.\n\n` +
        `### Practice tasks\n\n` +
        `Summarize the main idea in your own words, then list three terms you need to review.\n\n` +
        `### Quiz questions\n\n` +
        `1. What is the book mainly trying to help you understand?\n` +
        `2. Which prerequisite ideas do you need to review first?\n` +
        `3. How would you apply one concept from the book?\n\n` +
        `### Common mistakes to avoid\n\n` +
        `Do not memorize isolated facts without checking how they connect to the larger topic.\n\n` +
        `### Mastery checklist\n\n` +
        `- I can explain the topic in plain language.\n` +
        `- I can answer basic questions without notes.\n` +
        `- I know what to study next.\n\n` +
        `### What to ask OZ next\n\n` +
        (indexedChunkCount > 0
          ? `Ask OZ to explain a topic from the book using indexed book content, create quiz questions, or build a weekly study plan.`
          : `Ask OZ to make a study plan, explain the book metadata, or use readable e-book content if available.`);
    }

    await this.saveMessage(userId, 'assistant', studyGuide, conv.id);

    return { conversationId: conv.id, openingMessage: studyGuide };
  }

  async createMaterialStudySession(
    userId: string,
    userRole: Role,
    materialId: string,
    requestedManualModes?: string[] | string,
  ): Promise<{ conversationId: string; openingMessage: string }> {
    const accessContext = await this.materialSearch.getAccessContextForUser(userId, userRole);
    const material = await this.prisma.material.findFirst({
      where: {
        id: materialId,
        isApproved: true,
        isPublished: true,
        indexStatus: IndexStatus.INDEXED,
        ...buildMaterialAccessWhere(accessContext),
      },
      select: {
        id: true,
        title: true,
        type: true,
        description: true,
        authorName: true,
        keywords: true,
        facultyCode: true,
        courseCode: true,
        year: true,
      },
    });

    if (!material) {
      throw new NotFoundException(`Material ${materialId} not found`);
    }

    const outline = await this.materialSearch.getMaterialOutline(materialId, accessContext);
    if (!outline.length) {
      throw new NotFoundException(`Indexed content for material ${materialId} not found`);
    }

    const conv = await this.prisma.aiConversation.create({
      data: {
        userId,
        title: `Study: ${material.title.slice(0, 50)}`,
        manualModes: normalizeAiModes(requestedManualModes),
        lastAutoModes: getDefaultAutoModes(true),
        manualModel: null,
        lastResolvedModel: OPENROUTER_MODELS.STUDY,
        lastModelSelectionSource: 'auto',
      },
    });

    const keywordText = Array.isArray(material.keywords) && material.keywords.length > 0
      ? material.keywords.join(', ')
      : 'none';
    const outlineText = outline.map((chunk) =>
      `[Chunk ${chunk.chunkIndex}${chunk.pageNumber != null ? `, page ${chunk.pageNumber}` : ''}]\n${chunk.content}`,
    ).join('\n\n---\n\n');

    const studyPrompt = `You are a university library study assistant. A user has opened a dedicated study session for this indexed academic material.

Title: ${material.title}
Type: ${material.type}
Author: ${material.authorName}
Year: ${material.year ?? 'Unknown'}
Faculty: ${material.facultyCode ?? 'Not specified'}
Course: ${material.courseCode ?? 'Not specified'}
Keywords: ${keywordText}
Description: ${material.description ?? 'No description available'}

Opening indexed content:
${outlineText}

Write a structured study guide in markdown covering:
1. **Quick summary**
2. **Best for**
3. **Difficulty level**
4. **Prerequisites**
5. **Key concepts**
6. **Study roadmap**
7. **Practice tasks**
8. **Quiz questions**
9. **Common mistakes to avoid**
10. **Mastery checklist**
11. **What to ask OZ next**

Keep it practical and not too long. Base the guide only on the material metadata and outline chunks provided above. Do not claim to have read chunks that are not provided. If more detail is needed later, normal chat can use material tools.`;

    let studyGuide = '';
    try {
      const res = await this.fetchOpenRouterChat({
          model: OPENROUTER_MODELS.STUDY,
          messages: [{ role: 'user', content: studyPrompt }],
          max_tokens: this.studyGuideMaxTokens,
      });

      if (!res.ok) {
        const errText = await res.text();
        this.logger.warn(`Material study guide generation failed (${res.status}): ${errText} — using rule-based fallback`);
      } else {
        const data = await res.json() as { choices: Array<{ message: { content: string | null } }> };
        studyGuide = data.choices[0]?.message?.content ?? '';
      }
    } catch (err) {
      this.logger.warn(`Material study guide LLM error: ${String(err)} — using rule-based fallback`);
    }

    if (!studyGuide) {
      const preview = outline[0]?.content ?? material.description ?? '';
      studyGuide = `## Study Guide: ${material.title}\n\n` +
        `**Type:** ${material.type}\n` +
        `**Author:** ${material.authorName}\n` +
        (material.description ? `\n${material.description}\n` : '') +
        `\n### Quick summary\n\n` +
        `${preview}\n\n` +
        `### Best for\n\n` +
        `Students reviewing ${material.courseCode ?? material.facultyCode ?? 'this subject'} from an indexed academic material.\n\n` +
        `### Difficulty level\n\n` +
        `Use the opening content and follow-up questions to set this as beginner, intermediate, or advanced.\n\n` +
        `### Prerequisites\n\n` +
        `Review the core terms introduced in the opening chunks before moving deeper.\n\n` +
        `### Key concepts\n\n` +
        `Focus on recurring terms, definitions, examples, and section goals from the indexed outline.\n\n` +
        `### Study roadmap\n\n` +
        `1. Start by reading the opening section carefully and note the central topic.\n` +
        `2. Identify recurring terms, definitions, and examples.\n` +
        `3. Turn each major section into a short question and answer it in your own words.\n\n` +
        `### Practice tasks\n\n` +
        `Write a five-sentence summary, define three key terms, and create one example from the material.\n\n` +
        `### Quiz questions\n\n` +
        `1. What problem or topic is this material focused on?\n` +
        `2. Which concepts are most important for a course discussion or exam?\n` +
        `3. What examples or evidence does the author use?\n\n` +
        `### Common mistakes to avoid\n\n` +
        `Do not assume the guide covers sections that were not included in the indexed outline.\n\n` +
        `### Mastery checklist\n\n` +
        `- I can summarize the material's main topic.\n` +
        `- I can define the key terms in my own words.\n` +
        `- I can answer practice questions without relying on the text.\n\n` +
        `### What to ask OZ next\n\n` +
        `Ask me to explain a section, create quiz questions, build flashcards, or make a study plan for this material.`;
    }

    const studyGuideWithRef = `<!-- oz-material-id: ${materialId} -->\n${studyGuide}`;
    await this.saveMessage(userId, 'assistant', studyGuideWithRef, conv.id);

    return { conversationId: conv.id, openingMessage: studyGuideWithRef };
  }

  async updateConversationMode(id: string, userId: string, requestedManualModes?: string[] | string): Promise<void> {
    await this.prisma.aiConversation.updateMany({
      where: { id, userId },
      data: { manualModes: normalizeAiModes(requestedManualModes) },
    });
  }

  async updateConversationModel(id: string, userId: string, model: string): Promise<void> {
    const manualModel = model === AUTO_MODEL_ID ? null : model;
    const result = await this.prisma.aiConversation.updateMany({
      where: { id, userId },
      data: { manualModel },
    });
    if (result.count === 0) {
      throw new NotFoundException('Conversation not found');
    }
  }

  getAvailableModels() {
    return getPublicModelList();
  }
  // ── Tools ──────────────────────────────────────────────────────

  private getTools(userRole?: Role): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
    const tools: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> = [
      {
        type: 'function',
        function: {
          name: 'search_catalog',
          description: 'Search the library catalog by title, author, subject or keyword. Always call this before recommending a book.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Search term' },
              pageSize: { type: 'number', description: 'default 5, max 10' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_book_details',
          description: 'Get full details for a specific book including availability and e-book link.',
          parameters: {
            type: 'object',
            properties: { bookId: { type: 'string', description: 'Book ID from search results' } },
            required: ['bookId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'read_ebook',
          description: 'Read a managed e-book, uploaded book PDF, or uploaded study-material PDF from its URL. Use this for summaries, explanations, quotes, page count, chapter lists, table of contents, or document structure questions.',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'E-book, book PDF, or study-material PDF URL' },
              question: { type: 'string', description: 'What to find in the document' },
            },
            required: ['url', 'question'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'find_book_structure',
          description: 'Find chapter, contents, table-of-contents, or structure evidence from indexed catalog book chunks. Use this for chapter lists, chapter counts, table of contents, book structure, and chapter-by-chapter overview questions.',
          parameters: {
            type: 'object',
            properties: {
              bookId: { type: 'string', description: 'Catalog book ID' },
              limit: { type: 'number', description: 'Max evidence chunks to return (default 8, max 12)' },
            },
            required: ['bookId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_book_content',
          description: 'Search indexed chunks from catalog books. Use this after identifying a catalog book when the user asks to teach, explain, summarize, or answer using book content.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Search query for indexed book content' },
              bookId: { type: 'string', description: 'Optional catalog book ID to restrict search to one book' },
              limit: { type: 'number', description: 'Max results to return (default 5, max 10)' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_book_chunk_context',
          description: 'Get neighboring chunks around a specific book chunk for more complete context. Use when a book content search result needs surrounding explanation.',
          parameters: {
            type: 'object',
            properties: {
              bookId: { type: 'string', description: 'Catalog book ID' },
              chunkIndex: { type: 'number', description: 'Chunk index to expand around' },
              before: { type: 'number', description: 'Number of chunks before target (default 1, max 3)' },
              after: { type: 'number', description: 'Number of chunks after target (default 1, max 3)' },
            },
            required: ['bookId', 'chunkIndex'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_book_outline',
          description: 'Get the first indexed chunks and metadata for a catalog book to understand opening structure or available indexed content. This is not guaranteed to be a real table of contents.',
          parameters: {
            type: 'object',
            properties: {
              bookId: { type: 'string', description: 'Catalog book ID' },
              limit: { type: 'number', description: 'Max opening chunks to return (default 5, max 10)' },
            },
            required: ['bookId'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'fetch_webpage',
          description: 'Fetch any public URL to look up information.',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'URL to fetch' },
              purpose: { type: 'string', description: 'What to look for' },
            },
            required: ['url'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_my_borrows',
          description: "Get the current user's own active borrows and due dates.",
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_catalog_stats',
          description: 'Get total book count, copy counts, and e-book count from the library catalog.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_active_borrows',
          description: 'Get all currently active borrows across the library and the top 5 most-borrowed books.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_active_reservations',
          description: 'Get all active (pending or ready for pickup) reservations in the library.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_user_stats',
          description: 'Get total registered user counts broken down by role (STUDENT, FACULTY, ADMIN).',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_reading_lists',
          description: 'Get published reading lists from the library. Returns title, description, course code, semester, instructor name, and the books in each list. Use this when a user asks to see reading lists, browse course lists, or find what books instructors recommend.',
          parameters: {
            type: 'object',
            properties: {
              limit: { type: 'number', description: 'Max number of lists to return (default 10, max 20)' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_my_reading_lists',
          description: "Get the current instructor's own reading lists including drafts. Use when an instructor asks about their own lists, or wants to manage or review what they have created.",
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_study_material',
          description: 'Full-text search across all indexed study materials (research papers, lecture notes, theses, etc.) uploaded by instructors. Use when the user asks about a topic covered in course materials.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Search query — keywords, concepts, or phrases' },
              limit: { type: 'number', description: 'Max results to return (1–10, default 5)' },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_study_materials',
          description: 'List all study materials that have been indexed and are available for AI reading. Returns titles, types, authors, and chunk counts.',
          parameters: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_chunk_context',
          description: 'Retrieve surrounding context (neighbouring chunks) for a specific chunk to get more complete information on a topic.',
          parameters: {
            type: 'object',
            properties: {
              materialId: { type: 'string', description: 'The material ID' },
              chunkIndex: { type: 'number', description: 'The chunk index to expand context around' },
            },
            required: ['materialId', 'chunkIndex'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_material_outline',
          description: 'Get the opening outline (first few chunks) of a study material to understand its structure and main topics. Only use this for indexed study materials, never for library books.',
          parameters: {
            type: 'object',
            properties: {
              materialId: { type: 'string', description: 'The material ID' },
            },
            required: ['materialId'],
          },
        },
      },
      ...(this.pythonExecution.isAvailable() ? [{
        type: 'function' as const,
        function: {
          name: 'run_python',
          description: 'Run bounded Python for scientific calculations, symbolic math, numerical methods, matrices, statistics, dataframe work, and graph data. Never use this for live library catalog data.',
          parameters: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'Python code to execute' },
              purpose: { type: 'string', description: 'Why this calculation is needed' },
            },
            required: ['code', 'purpose'],
          },
        },
      }] : []),
    ];

    // Admin-only analytics tools — only passed to the model when the user is an ADMIN
    if (userRole === Role.ADMIN) {
      tools.push(
        {
          type: 'function',
          function: {
            name: 'get_most_borrowed_books',
            description:
              'Returns a chart showing which books have been borrowed the most times, ranked by borrow count. Use when the user asks about popular books, most borrowed titles, or borrowing statistics.',
            parameters: {
              type: 'object',
              properties: {
                limit: { type: 'number', description: 'Number of books to show, default 12' },
                chartType: { type: 'string', enum: ['bar', 'pie'], description: 'Chart type to render, default bar. Use pie when the user asks for a pie chart.' },
              },
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'get_most_borrowed_categories',
            description:
              'Returns a chart showing which book categories, genres, subject areas, topics, or disciplines are borrowed most, grouped by category. Use when the user asks about popular categories, genres, subject areas, borrowing trends by topic, which fields of study are most popular, or what subjects students read most.',
            parameters: {
              type: 'object',
              properties: {
                limit: { type: 'number', description: 'Number of categories to show, default 12' },
                chartType: { type: 'string', enum: ['bar', 'pie'], description: 'Chart type to render, default bar. Use pie when the user asks for a pie chart.' },
              },
            },
          },
        },
      {
        type: 'function',
        function: {
          name: 'get_admin_analytics',
          description:
            'Returns the full admin analytics dashboard: active borrows, overdue count, fine totals, pending reservations, and borrow trends. Use when the user asks for general library statistics or an overview.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_admin_dashboard_snapshot',
          description:
            'Get a real-time admin dashboard snapshot with library operations, indexing health, catalog metadata quality, materials overview, collection insights, and OZ AI usage. Use this only for Admin users when they ask for operational summaries, indexing health, catalog quality, or pending actions.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_book_indexing_report',
          description:
            'Get a focused admin report on book indexing health, failed indexing, zero-chunk books, total chunks, average chunks, and RAG readiness. Use this for indexing health questions and failed indexing triage.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_catalog_metadata_health',
          description:
            'Get a focused admin report on missing catalog metadata and catalog quality. Use this for questions about missing ISBNs, descriptions, categories, subject tags, faculty, cover images, and catalog cleanup priorities.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_library_operations_summary',
          description:
            'Get a focused admin summary of pending reservations, ready pickups, active borrows, overdue borrows, pending material approvals, and failed indexing review. Use this for operational triage and admin action prioritization.',
          parameters: { type: 'object', properties: {} },
        },
      },
    );
  }

    return userRole === Role.ADMIN ? tools : tools.filter(t => !["get_active_borrows", "get_active_reservations", "get_user_stats"].includes(t.function.name));
  }

  // ── Tool execution ─────────────────────────────────────────────

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    userId: string,
    userRole: Role,
    cookieHeader: string,
  ): Promise<{ result: string; citations: BookCitation[] }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Cookie: cookieHeader,
    };

    const hookContext: ToolExecutionContext = {
      toolName: name,
      arguments: args,
      userId,
      userRole,
      timestamp: new Date(),
    };

    const startTime = Date.now();
    try { await this.toolHookService.runPreHook(hookContext); } catch { /* hooks must not break execution */ }

    try {
      const toolResult = await this.executeToolInner(name, args, userId, userRole, cookieHeader, headers);
      try {
        await this.toolHookService.runPostHook(hookContext, {
          success: true,
          data: toolResult.result,
          executionTimeMs: Date.now() - startTime,
        });
      } catch { /* hooks must not break execution */ }
      return toolResult;
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      try { await this.toolHookService.runErrorHook(hookContext, error); } catch { /* hooks must not break execution */ }
      this.logger.warn(`Tool ${name} failed: ${error.message}`);
      return { result: `Tool error: ${error.message}`, citations: [] };
    }
  }

  /** Block localhost, RFC-1918, link-local, and the local API to prevent SSRF. */
  private assertSafeUrl(url: string): void {
    assertPublicDocumentUrl(url);
  }


  private isPdfLikeUrl(url: string): boolean {
    return url.split('?')[0].toLowerCase().endsWith('.pdf');
  }

  private tokenizeExcerptTerms(question: string): string[] {
    const stopWords = new Set([
      'about', 'book', 'does', 'from', 'have', 'into', 'that', 'this', 'what', 'when',
      'where', 'which', 'with', 'would', 'could', 'should', 'there', 'their', 'them',
      'your', 'please', 'explain', 'summarize', 'summary', 'topic', 'requested',
    ]);

    return Array.from(
      new Set((question.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((term) => !stopWords.has(term))),
    ).slice(0, 10);
  }

  private buildRelevantExcerpt(text: string, question: string, maxChars = 4000): string {
    const normalized = text.replace(/\f/g, '\n\n').replace(/\r/g, '').trim();
    if (!normalized) return '';
    if (normalized.length <= maxChars) return normalized;

    const blocks = normalized
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .filter((block) => block.length > 0);

    if (blocks.length === 0) {
      return normalized.slice(0, maxChars) + '\n\n[Excerpt from a longer document]';
    }

    const terms = this.tokenizeExcerptTerms(question);
    const scored = blocks.map((block, index) => {
      const lower = block.toLowerCase();
      const score = terms.reduce((sum, term) => sum + Math.max(lower.split(term).length - 1, 0), 0) + (index < 2 ? 0.25 : 0);
      return { block, index, score };
    });

    const ranked = scored.some((entry) => entry.score > 0)
      ? scored.filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || a.index - b.index)
      : scored.slice(0, 3);

    const chosen = ranked.slice(0, 3).sort((a, b) => a.index - b.index);
    let excerpt = '';

    for (const item of chosen) {
      const candidate = excerpt ? `${excerpt}\n\n${item.block}` : item.block;
      if (candidate.length > maxChars) {
        break;
      }
      excerpt = candidate;
    }

    if (!excerpt) {
      excerpt = normalized.slice(0, maxChars);
    }

    return excerpt.length < normalized.length
      ? `${excerpt}\n\n[Excerpt from a longer document]`
      : excerpt;
  }

  private isStructureQuestion(question: string): boolean {
    return /(table of contents|contents|chapter|chapters|part\b|parts\b|outline|structure|section|sections|list them|show them|name them)/i.test(question);
  }

  private buildStructureExcerpt(text: string, maxChars = 5000): string {
    const normalized = text.replace(/\r/g, '').replace(/\f/g, '\n');
    const tableOfContentsMatch = normalized.match(/(?:^|\n)(table of contents|brief contents|contents)(?:\n|\s)/i);

    if (tableOfContentsMatch?.index != null) {
      const start = tableOfContentsMatch.index;
      return normalized.slice(start, start + maxChars).trim();
    }

    const lines = normalized
      .split(/\n+/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    // Only match short heading-like lines (TOC entries), not body sentences that mention "chapter"
    const structureLines = lines.filter(
      (line) => line.length < 120 && (
        /^chapter\s+\d+/i.test(line) ||
        /^part\s+\d+/i.test(line) ||
        /^\d+\.\s+\S/.test(line) ||
        /^\d{1,3}\s+(?!\d+\b)(?:[A-Z][\w+#-]*|[A-Z]\s+-?\s+\d)/.test(line)
      ),
    );
    if (structureLines.length > 0) {
      return structureLines.slice(0, 80).join('\n');
    }

    return normalized.slice(0, maxChars).trim();
  }

  private formatChapterList(structureText: string): string | null {
    const lines = structureText
      .split(/\n+/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const chapters = lines
      .map((line) => {
        const match =
          /^chapter\s+(\d{1,3})\s*[:.\-]?\s+(.+)$/i.exec(line) ||
          /^(\d{1,3})\s+(.+)$/.exec(line);

        if (!match) return null;

        const chapterNumber = Number(match[1]);
        if (!Number.isInteger(chapterNumber) || chapterNumber < 1) return null;

        const title = match[2]
          .replace(/\s+\.{2,}\s*\d+(?:-\d+)?$/g, '')
          .replace(/\s+\d+(?:-\d+)?$/g, '')
          .trim();

        if (!title || /^chapter\b/i.test(title) || /^appendix(?:es)?$/i.test(title) || /^index$/i.test(title)) {
          return null;
        }

        return `Chapter ${chapterNumber}: ${title}`;
      })
      .filter((line): line is string => Boolean(line));

    const uniqueChapters = Array.from(new Map(chapters.map((line) => {
      const chapterNumber = /^Chapter\s+(\d+):/i.exec(line)?.[1] ?? line;
      return [chapterNumber, line] as const;
    })).values());

    return uniqueChapters.length > 0 ? uniqueChapters.join('\n') : null;
  }

  private formatReadableBookContent(content: BookPdfContent, question: string): string {
    const metadata = [
      content.title ? `Title: ${content.title}` : null,
      content.authors.length > 0 ? `Authors: ${content.authors.join(', ')}` : null,
      content.category ? `Category: ${content.category}` : null,
      content.publicationYear ? `Year: ${content.publicationYear}` : null,
      content.publisher ? `Publisher: ${content.publisher}` : null,
      content.pageCount ? `Pages: ${content.pageCount}` : null,
      content.description ? `Description: ${content.description}` : null,
    ].filter((line): line is string => Boolean(line));

    const structureQuestion = this.isStructureQuestion(question);
    const structureExcerpt = structureQuestion
      ? this.buildStructureExcerpt(content.text, 5000)
      : '';

    const excerpt = structureQuestion
      ? this.formatChapterList(structureExcerpt) ?? structureExcerpt
      : this.buildRelevantExcerpt(content.text, question, 4000);

    const heading = structureQuestion ? 'BOOK STRUCTURE' : 'E-BOOK CONTENT';
    const structureInstruction = structureQuestion
      ? 'Use the chapter list below directly. Keep it as a vertical Markdown list with one chapter per line. Do not rewrite it as a single paragraph.\n\n'
      : '';
    return `${heading} (for: ${question}):\n\n${structureInstruction}${metadata.join('\n')}${metadata.length > 0 ? '\n\n' : ''}${excerpt}`;
  }

  private formatBookContentSearchResults(
    query: string,
    results: BookChunkSearchResult[],
  ): string {
    if (!results.length) {
      return `No indexed catalog book chunks found for query: "${query}".`;
    }

    const formatted = results.map((chunk, index) => [
      `[${index + 1}] ${chunk.title}`,
      `Authors: ${chunk.authors.join(', ') || 'Unknown'}`,
      `Book ID: ${chunk.bookId}`,
      `Chunk: ${chunk.chunkIndex}${chunk.pageNumber != null ? ` | Page: ${chunk.pageNumber}` : ''} | Rank: ${chunk.rank.toFixed(3)}`,
      this.truncateToolContent(chunk.content),
    ].join('\n')).join('\n\n---\n\n');

    return `BOOK CONTENT SEARCH RESULTS (query: "${query}"):\n\n${formatted}`;
  }

  private formatBookChunkContext(context: BookChunkContextResult): string {
    if (!context.book || !context.chunks.length) {
      return 'No indexed context found for that catalog book chunk.';
    }

    const formatted = context.chunks.map((chunk) =>
      `[Chunk ${chunk.chunkIndex}${chunk.pageNumber != null ? `, page ${chunk.pageNumber}` : ''}]\n${this.truncateToolContent(chunk.content)}`,
    ).join('\n\n---\n\n');

    return [
      'BOOK CHUNK CONTEXT',
      `Book: ${context.book.title}`,
      `Authors: ${context.book.authors.join(', ') || 'Unknown'}`,
      `Book ID: ${context.book.id}`,
      `Target chunk: ${context.targetChunkIndex}`,
      '',
      formatted,
    ].join('\n');
  }

  private formatBookOutline(outline: BookOutlineResult): string {
    if (!outline.book) {
      return 'No indexed outline is available for that catalog book.';
    }

    if (!outline.chunks.length) {
      return [
        'BOOK INDEXED OUTLINE',
        `Book: ${outline.book.title}`,
        `Authors: ${outline.book.authors.join(', ') || 'Unknown'}`,
        `Book ID: ${outline.book.id}`,
        `PDF index status: ${outline.book.pdfIndexStatus}`,
        `PDF pages: ${outline.book.pdfPageCount ?? 'Unknown'}`,
        `Total chunks: ${outline.book.totalChunkCount}`,
        '',
        'The book exists, but no indexed opening chunks are available. If the PDF index status is PENDING or PROCESSING, indexing has not completed yet. If it is FAILED, the PDF could not be indexed.',
      ].join('\n');
    }

    const formatted = outline.chunks.map((chunk) =>
      `[Chunk ${chunk.chunkIndex}${chunk.pageNumber != null ? `, page ${chunk.pageNumber}` : ''}]\n${this.truncateToolContent(chunk.content)}`,
    ).join('\n\n---\n\n');

    return [
      'BOOK INDEXED OUTLINE',
      'This is an opening indexed-content overview, not a guaranteed table of contents.',
      `Book: ${outline.book.title}`,
      `Authors: ${outline.book.authors.join(', ') || 'Unknown'}`,
      `Book ID: ${outline.book.id}`,
      `PDF index status: ${outline.book.pdfIndexStatus}`,
      `PDF pages: ${outline.book.pdfPageCount ?? 'Unknown'}`,
      `Total chunks: ${outline.book.totalChunkCount}`,
      '',
      formatted,
    ].join('\n');
  }

  private formatBookStructure(structure: BookStructureResult): string {
    if (!structure.book) {
      return [
        'BOOK STRUCTURE EVIDENCE',
        `Confidence: ${structure.confidence}`,
        structure.message,
        'Do not claim a final chapter count unless confidence is complete.',
        '',
        'No indexed chapter, contents, or structure evidence was found for that catalog book.',
      ].join('\n');
    }

    if (!structure.evidence.length) {
      return [
        'BOOK STRUCTURE EVIDENCE',
        `Book: ${structure.book.title}`,
        `Authors: ${structure.book.authors.join(', ') || 'Unknown'}`,
        `Book ID: ${structure.book.id}`,
        `PDF index status: ${structure.book.pdfIndexStatus}`,
        `PDF pages: ${structure.book.pdfPageCount ?? 'Unknown'}`,
        `Total chunks: ${structure.book.totalChunks}`,
        `Confidence: ${structure.confidence}`,
        structure.message,
        'Do not claim a final chapter count unless confidence is complete.',
        '',
        'I found only partial or no chapter evidence from the indexed content. If the PDF index status is PENDING or PROCESSING, indexing has not completed yet. If it is FAILED, the PDF could not be indexed.',
      ].join('\n');
    }

    const formatted = structure.evidence.map((item) => [
      `[Chunk ${item.chunkIndex}${item.pageNumber != null ? `, page ${item.pageNumber}` : ''}]`,
      `Reason: ${item.reason}`,
      this.truncateToolContent(item.excerpt, 1600),
    ].join('\n')).join('\n\n---\n\n');

    return [
      'BOOK STRUCTURE EVIDENCE',
      `Book: ${structure.book.title}`,
      `Authors: ${structure.book.authors.join(', ') || 'Unknown'}`,
      `Book ID: ${structure.book.id}`,
      `PDF index status: ${structure.book.pdfIndexStatus}`,
      `PDF pages: ${structure.book.pdfPageCount ?? 'Unknown'}`,
      `Total chunks: ${structure.book.totalChunks}`,
      `Confidence: ${structure.confidence}`,
      structure.message,
      'Do not claim a final chapter count unless confidence is complete.',
      '',
      formatted,
    ].join('\n');
  }

  private truncateToolContent(content: string, maxChars = 900): string {
    const compact = content.replace(/\s+/g, ' ').trim();
    if (compact.length <= maxChars) return compact;
    return `${compact.slice(0, maxChars).trimEnd()}...`;
  }

  private async executeToolInner(
    name: string,
    args: Record<string, unknown>,
    userId: string,
    userRole: Role,
    cookieHeader: string,
    headers: Record<string, string>,
  ): Promise<{ result: string; citations: BookCitation[] }> {
    const API_BASE =
      process.env.INTERNAL_API_URL ||
      process.env.API_URL ||
      `http://localhost:${process.env.PORT || 3001}`;

    name = this.normalizeAdminToolName(name);

    switch (name) {
        case 'search_catalog': {
          const pageSize = Math.min((args.pageSize as number) || 5, 10);
          const searchResult = await this.catalogSearch.searchForAgent(args.query as string, pageSize);
          if (searchResult.total === 0) {
            return { result: 'No books found for that search.', citations: [] };
          }
          const citations: BookCitation[] = searchResult.results.map((b) => ({
            title: b.title,
            catalogLink: b.catalogLink,
            available: b.available,
            copies: b.copies,
          }));
          return {
            result: this.catalogSearch.formatSearchResults(searchResult),
            citations,
          };
        }

        case 'get_book_details': {
          const bookId = String(args.bookId ?? "");
          if (!/^[a-zA-Z0-9_-]{1,100}$/.test(bookId)) return { result: "Invalid book ID.", citations: [] };
          const res = await fetch(`${API_BASE}/books/${bookId}`, { headers, redirect: "error", signal: AbortSignal.timeout(10000) });
          if (!res.ok) return { result: 'Book not found.', citations: [] };
          const book = await res.json() as Record<string, unknown>;
          return {
            result: JSON.stringify({
              id: book.id, title: book.title, authors: book.authors,
              description: book.description, publisher: book.publisher,
              year: book.publicationYear, pages: book.pageCount,
              isbn: book.isbn, language: book.language,
              isEbook: book.isEbookAvailable, ebookUrl: book.ebookUrl ?? null,
              pdfUrl: book.pdfUrl ?? null,
              readUrl: (book.pdfUrl ?? book.ebookUrl) ?? null,
              availableCopies: book.availableCopies, totalCopies: book.totalCopies,
              isAvailable: book.isAvailable, subjects: book.subjectTags,
              catalogLink: `/dashboard/catalog/${book.id}`,
            }),
            citations: [],
          };
        }

        case 'read_ebook': {
          const url = args.url as string;
          const question = (args.question as string) || 'the requested topic';

          if (url.startsWith('/uploads/')) {
            const book = await this.prisma.book.findFirst({ where: { isActive: true, OR: [{ pdfUrl: url }, { ebookUrl: url }] }, select: { id: true } });
            if (!book) {
              const ctx = await this.materialSearch.getAccessContextForUser(userId, userRole);
              const material = await this.prisma.material.findFirst({ where: { fileUrl: url, isApproved: true, isPublished: true } });
              if (!material || !canAccessMaterial(material, ctx)) return { result: 'Document access denied.', citations: [] };
            }
          }
          if (url.startsWith('/uploads/') || this.isPdfLikeUrl(url)) {
            if (!url.startsWith('/uploads/')) {
              this.assertSafeUrl(url);
            }

            const pdfContent = await this.bookDocumentService.getPdfDocumentContent(url);
            if (pdfContent?.text) {
              return {
                result: this.formatReadableBookContent(pdfContent, question),
                citations: [],
              };
            }

            if (this.isPdfLikeUrl(url)) {
              return {
                result: 'I could not extract readable text from that PDF document.',
                citations: [],
              };
            }
          }

          if (!url.startsWith('http://') && !url.startsWith('https://')) {
            return {
              result: 'This document URL is not supported by read_ebook.',
              citations: [],
            };
          }

          this.assertSafeUrl(url);
          const html = (await fetchPublicDocument(url, 2 * 1024 * 1024)).toString('utf8');
          const text = html
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

          if (!text) {
            return {
              result: 'I could not extract readable text from that e-book URL.',
              citations: [],
            };
          }

          const excerpt = this.buildRelevantExcerpt(text, question, 4000);
          return { result: `E-BOOK CONTENT (for: ${question}):\n\n${excerpt}`, citations: [] };
        }

        case 'search_book_content': {
          const query = String(args.query ?? '');
          const results = await this.bookContentSearch.searchBookChunks({
            query,
            bookId: typeof args.bookId === 'string' ? args.bookId : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          });

          return {
            result: this.formatBookContentSearchResults(query, results),
            citations: [],
          };
        }

        case 'get_book_chunk_context': {
          const context = await this.bookContentSearch.getBookChunkContext({
            bookId: String(args.bookId ?? ''),
            chunkIndex: Number(args.chunkIndex),
            before: typeof args.before === 'number' ? args.before : undefined,
            after: typeof args.after === 'number' ? args.after : undefined,
          });

          return {
            result: this.formatBookChunkContext(context),
            citations: [],
          };
        }

        case 'get_book_outline': {
          const outline = await this.bookContentSearch.getBookOutline({
            bookId: String(args.bookId ?? ''),
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          });

          return {
            result: this.formatBookOutline(outline),
            citations: [],
          };
        }

        case 'find_book_structure': {
          const structure = await this.bookContentSearch.findBookStructure({
            bookId: String(args.bookId ?? ''),
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          });

          return {
            result: this.formatBookStructure(structure),
            citations: [],
          };
        }

        case 'fetch_webpage': {
          this.assertSafeUrl(args.url as string);
          const html = (await fetchPublicDocument(args.url as string, 2 * 1024 * 1024)).toString('utf8');
          const text = html
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .substring(0, 3000);
          return { result: `WEB PAGE (${args.url as string}):\n\n${text}`, citations: [] };
        }

        case 'get_my_borrows': {
          const borrows = await this.prisma.borrow.findMany({
            where: { userId, status: BorrowStatus.ACTIVE },
            include: { bookCopy: { include: { book: { select: { title: true } } } } },
          });
          if (!borrows.length) return { result: 'No active borrows.', citations: [] };
          const now = new Date();
          const mapped = borrows.map((b) => {
            const daysLeft = Math.ceil((new Date(b.dueAt).getTime() - now.getTime()) / 86400000);
            return { title: b.bookCopy.book.title, dueDate: b.dueAt, daysLeft, isOverdue: daysLeft < 0 };
          });
          return { result: JSON.stringify(mapped), citations: [] };
        }

        case 'get_catalog_stats': {
          const [totalBooks, totalCopies, availableCopies, borrowedCopies, ebookCount, activeborrows] =
            await Promise.all([
              this.prisma.book.count({ where: { isActive: true } }),
              this.prisma.bookCopy.count(),
              this.prisma.bookCopy.count({ where: { status: 'AVAILABLE' } }),
              this.prisma.bookCopy.count({ where: { status: 'BORROWED' } }),
              this.prisma.book.count({ where: { isEbookAvailable: true } }),
              this.prisma.borrow.count({ where: { status: 'ACTIVE' } }),
            ]);
          return {
            result: JSON.stringify({ totalBooks, totalCopies, availableCopies, borrowedCopies, ebookCount, activeBorrows: activeborrows }),
            citations: [],
          };
        }

        case 'get_active_borrows': {
          if (userRole !== 'ADMIN') {
            return { result: 'Access denied: this tool is only available to staff and administrators.', citations: [] };
          }
          const [activeBorrows, mostBorrowed] = await Promise.all([
            this.prisma.borrow.findMany({
              where: { status: 'ACTIVE' },
              include: {
                bookCopy: { include: { book: { select: { id: true, title: true } } } },
                user: { select: { name: true, role: true } },
              },
              orderBy: { dueAt: 'asc' },
              take: 20,
            }),
            this.prisma.$queryRaw<{ title: string; borrow_count: bigint }[]>`
              SELECT b.title, COUNT(br.id) AS borrow_count
              FROM borrows br
              JOIN book_copies bc ON bc.id = br."bookCopyId"
              JOIN books b ON b.id = bc."bookId"
              GROUP BY b.id, b.title
              ORDER BY borrow_count DESC
              LIMIT 5
            `,
          ]);
          const now = new Date();
          return {
            result: JSON.stringify({
              activeBorrowCount: activeBorrows.length,
              activeBorrows: activeBorrows.map((b) => ({
                book: b.bookCopy.book.title, borrower: b.user.name, role: b.user.role,
                dueAt: b.dueAt, daysLeft: Math.ceil((new Date(b.dueAt).getTime() - now.getTime()) / 86400000),
              })),
              mostBorrowedBooks: mostBorrowed.map((r) => ({ title: r.title, borrowCount: Number(r.borrow_count) })),
            }),
            citations: [],
          };
        }

        case 'get_active_reservations': {
          if (userRole !== 'ADMIN') {
            return { result: 'Access denied: this tool is only available to staff and administrators.', citations: [] };
          }
          const reservations = await this.prisma.reservation.findMany({
            where: { status: { in: ['PENDING', 'READY_FOR_PICKUP'] } },
            include: {
              bookCopy: { include: { book: { select: { title: true } } } },
              user: { select: { name: true } },
              branch: { select: { name: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 20,
          });
          if (!reservations.length) return { result: 'No active reservations.', citations: [] };
          return {
            result: JSON.stringify({
              count: reservations.length,
              reservations: reservations.map((r) => ({
                book: r.bookCopy.book.title, user: r.user.name, status: r.status,
                branch: r.branch.name, createdAt: r.createdAt, pickupDeadline: r.pickupDeadline,
              })),
            }),
            citations: [],
          };
        }

        case 'get_user_stats': {
          if (userRole !== 'ADMIN') {
            return { result: 'Access denied: this tool is only available to administrators.', citations: [] };
          }
          const [total, students, admins] = await Promise.all([
            this.prisma.user.count(),
            this.prisma.user.count({ where: { role: 'STUDENT' } }),
            this.prisma.user.count({ where: { role: 'ADMIN' } }),
          ]);
          return {
            result: JSON.stringify({ totalUsers: total, students, admins }),
            citations: [],
          };
        }

        case 'get_reading_lists': {
          const limit = Math.min((args.limit as number) || 10, 20);
          const lists = await this.prisma.readingList.findMany({
            where: {
              status: 'PUBLISHED',
              isActive: true,
              visibility: 'PUBLIC',
            },
            include: {
              owner: { select: { name: true, department: true } },
              items: {
                include: { book: { select: { title: true, authors: true } } },
                orderBy: { orderIndex: 'asc' },
              },
              _count: { select: { items: true } },
            },
            orderBy: { updatedAt: 'desc' },
            take: limit,
          });
          if (!lists.length) return { result: 'No published reading lists found.', citations: [] };
          const formatted = lists.map((l) => ({
            id: l.id,
            title: l.title,
            description: l.description ?? null,
            courseCode: l.courseCode ?? null,
            semester: l.semester ?? null,
            instructor: l.owner.name,
            department: l.owner.department ?? null,
            bookCount: l._count.items,
            books: l.items.map((i) => ({ title: i.book.title, authors: i.book.authors })),
            catalogLink: `/dashboard/reading-lists/${l.id}`,
          }));
          return { result: JSON.stringify(formatted), citations: [] };
        }

        case 'get_my_reading_lists': {
          if (userRole !== 'INSTRUCTOR' && userRole !== 'ADMIN') {
            return { result: 'This tool is only available to instructors and administrators.', citations: [] };
          }
          const myLists = await this.prisma.readingList.findMany({
            where: { ownerId: userId },
            include: {
              items: {
                include: { book: { select: { title: true, authors: true } } },
                orderBy: { orderIndex: 'asc' },
              },
              _count: { select: { items: true } },
            },
            orderBy: { updatedAt: 'desc' },
            take: 50,
          });
          if (!myLists.length) return { result: 'You have no reading lists yet.', citations: [] };
          const formatted = myLists.map((l) => ({
            id: l.id,
            title: l.title,
            status: l.status,
            visibility: l.visibility,
            courseCode: l.courseCode ?? null,
            semester: l.semester ?? null,
            bookCount: l._count.items,
            books: l.items.map((i) => ({ title: i.book.title, authors: i.book.authors })),
            catalogLink: `/dashboard/reading-lists/${l.id}`,
          }));
          return { result: JSON.stringify(formatted), citations: [] };
        }

        case 'search_study_material': {
          const limit = Math.min(Math.max((args.limit as number) || 5, 1), 10);
          const accessContext = await this.materialSearch.getAccessContextForUser(userId, userRole);
          const chunks = await this.materialSearch.searchChunks(args.query as string, accessContext, { limit });
          if (!chunks.length) return { result: 'No study materials found matching that query.', citations: [] };
          const merged = this.materialSearch.mergeAdjacentChunks(chunks);
          const formatted = merged.map((c, i) => [
            `[${i + 1}] "${c.material.title}" by ${c.material.authorName} (${c.material.type})${c.pageNumber != null ? ` — page ${c.pageNumber}` : ''}`,
            c.content,
          ].join('\n')).join('\n\n---\n\n');
          return { result: `STUDY MATERIAL SEARCH RESULTS (query: "${args.query as string}"):\n\n${formatted}`, citations: [] };
        }

        case 'list_study_materials': {
          const accessContext = await this.materialSearch.getAccessContextForUser(userId, userRole);
          const materials = await this.materialSearch.listIndexedMaterials(accessContext);
          if (!materials.length) return { result: 'No indexed study materials are available yet.', citations: [] };
          const formatted = materials.map((m) =>
            `• "${m.title}" by ${m.authorName} (${m.type}) — ${m.chunkCount} chunk${m.chunkCount !== 1 ? 's' : ''} — ID: ${m.id}`,
          ).join('\n');
          return { result: `INDEXED STUDY MATERIALS (${materials.length} total):\n\n${formatted}`, citations: [] };
        }

        case 'get_chunk_context': {
          const accessContext = await this.materialSearch.getAccessContextForUser(userId, userRole);
          const targetChunkId = await this.materialSearch.getAccessibleChunkId(
            args.materialId as string,
            args.chunkIndex as number,
            accessContext,
          );
          if (!targetChunkId) return { result: 'No context found for that chunk.', citations: [] };
          const neighbors = await this.materialSearch.getChunkNeighbors(targetChunkId, accessContext);
          if (!neighbors.length) return { result: 'No context found for that chunk.', citations: [] };
          const formatted = neighbors.map((c) =>
            `[Chunk ${c.chunkIndex}${c.pageNumber != null ? `, page ${c.pageNumber}` : ''}]\n${c.content}`,
          ).join('\n\n---\n\n');
          return { result: `CHUNK CONTEXT:\n\n${formatted}`, citations: [] };
        }

        case 'get_material_outline': {
          const accessContext = await this.materialSearch.getAccessContextForUser(userId, userRole);
          const outline = await this.materialSearch.getMaterialOutline(args.materialId as string, accessContext);
          if (!outline.length) return { result: 'No outline available for that material.', citations: [] };
          const formatted = outline.map((c) =>
            `[Chunk ${c.chunkIndex}${c.pageNumber != null ? `, page ${c.pageNumber}` : ''}]\n${c.content}`,
          ).join('\n\n---\n\n');
          return { result: `MATERIAL OUTLINE:\n\n${formatted}`, citations: [] };
        }

        case 'run_python': {
          const code = String(args.code ?? '');
          const execution = await this.pythonExecution.execute(code);
          const status = execution.ok ? 'succeeded' : 'failed';
          const parts = [
            `Python execution ${status}.`,
            execution.stdout ? `stdout:\n${execution.stdout}` : '',
            execution.stderr ? `stderr:\n${execution.stderr}` : '',
            execution.error ? `error: ${execution.error}` : '',
          ].filter(Boolean);
          return { result: parts.join('\n'), citations: [] };
        }

        case 'get_most_borrowed_books': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: admin only.', citations: [] };
          }
          const limit = (args.limit as number | undefined) ?? 12;
          const chartType = (args.chartType as 'bar' | 'pie' | undefined) ?? 'bar';
          return { result: await this.buildMostBorrowedBooksDashboardResponse(limit, chartType), citations: [] };
        }

        case 'get_most_borrowed_categories': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: admin only.', citations: [] };
          }
          const limit = (args.limit as number | undefined) ?? 12;
          const chartType = (args.chartType as 'bar' | 'pie' | undefined) ?? 'bar';
          return { result: await this.buildMostBorrowedCategoryDashboardResponse(limit, chartType), citations: [] };
        }

        case 'get_admin_analytics': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: admin only.', citations: [] };
          }
          return { result: await this.buildAdminAnalyticsDashboardResponse(), citations: [] };
        }

        case 'get_admin_dashboard_snapshot': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: this tool is only available to administrators.', citations: [] };
          }
          return { result: await this.buildAdminDashboardSnapshotResponse(), citations: [] };
        }

        case 'get_book_indexing_report': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: this tool is only available to administrators.', citations: [] };
          }
          return { result: await this.buildAdminIndexingReportResponse(), citations: [] };
        }

        case 'get_catalog_metadata_health': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: this tool is only available to administrators.', citations: [] };
          }
          return { result: await this.buildCatalogMetadataHealthResponse(), citations: [] };
        }

        case 'get_library_operations_summary': {
          if (userRole !== Role.ADMIN) {
            return { result: 'Access denied: this tool is only available to administrators.', citations: [] };
          }
          return { result: await this.buildLibraryOperationsSummaryResponse(), citations: [] };
        }

        default:
          return { result: 'Unknown tool.', citations: [] };
      }
  }

  // ── Agent streaming loop ───────────────────────────────────────

  async *chatStream(
    userId: string,
    message: string,
    history: { role: string; content: string }[],
    hasImage: boolean,
    imageBase64: string | null,
    cookieHeader: string,
    conversationId?: string,
    modelOverride?: string,
    manualModesInput?: string[] | string,
  ): AsyncGenerator<ChatChunk> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        faculty: true,
        borrows: {
          where: { status: BorrowStatus.ACTIVE },
          take: 5,
          orderBy: { createdAt: 'desc' },
          include: { bookCopy: { include: { book: { select: { title: true } } } } },
        },
      },
    });

    if (!user) {
      yield { type: 'text', text: 'User not found.' };
      return;
    }

    const policy = await this.prisma.borrowPolicy.findUnique({ where: { role: user.role } });

    const materialAccessContext = {
      userId: user.id,
      role: user.role,
      facultyCode: user.faculty?.code ?? null,
      courseCodes: user.courses ?? [],
    };

    const [catalogTotalBooks, catalogAvailableCopies, publishedReadingLists, indexedMaterialCount] = await Promise.all([
      this.prisma.book.count({ where: { isActive: true } }),
      this.prisma.bookCopy.count({ where: { status: BookCopyStatus.AVAILABLE } }),
      this.prisma.readingList.count({ where: { status: 'PUBLISHED', isActive: true } }),
      this.materialSearch.countAccessibleIndexedMaterials(materialAccessContext),
    ]);

    const promptContext: PromptContext = {
      userName: user.name,
      userRole: user.role,
      userFaculty: user.faculty?.name,
      userInterests: user.interests,
      activeBorrowsCount: user.borrows.length,
      currentlyBorrowed: user.borrows.map((b) => b.bookCopy.book.title),
      maxActiveBorrows: policy?.maxActiveBorrows ?? 5,
      maxBorrowDays: policy?.maxBorrowDays ?? 14,
      maxExtensions: policy?.maxExtensions ?? 2,
      catalogTotalBooks,
      catalogAvailableCopies,
      publishedReadingLists,
      indexedMaterials: indexedMaterialCount,
      currentDate: new Date().toLocaleDateString('en-GB', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
      }),
      responseIntent: this.detectResponseIntent(message),
      scientificOutput: this.detectScientificOutput(message),
      pythonExecutionAvailable: this.pythonExecution.isAvailable(),
    };

    const hasManualModeOverride = typeof manualModesInput === 'string' || Array.isArray(manualModesInput);
    const hasModelOverride = typeof modelOverride === 'string';
    const conversation = conversationId
      ? await this.prisma.aiConversation.findFirst({
          where: { id: conversationId, userId },
          select: {
            id: true,
            studyBookId: true,
            manualModes: true,
            lastAutoModes: true,
            manualModel: true,
            lastResolvedModel: true,
            lastModelSelectionSource: true,
          },
        })
      : null;

    if (conversationId && !conversation) {
      yield { type: 'text', text: 'Conversation not found.' };
      return;
    }

    let messageCount = 0;
    if (conversationId) {
      messageCount = await this.prisma.aiMessage.count({ where: { userId, conversationId } });
    }

    // DB is the source of truth for conversation context.
    // When a conversationId is present, fetch the last 50 messages from PostgreSQL.
    // The frontend-supplied history array is only used as a fallback for conversations without an ID.
    const dbHistory = conversationId
      ? await this.getRecentConversationMessages(userId, conversationId)
      : history;
    const studyMaterialId = this.extractStudyMaterialId(dbHistory);
    const isStudySession = !!conversation?.studyBookId || !!studyMaterialId;

    const storedModeState = this.buildConversationModeState(conversation ?? {});
    const storedModelState = this.buildConversationModelState(conversation ?? {});
    const manualModes = hasManualModeOverride
      ? normalizeAiModes(manualModesInput)
      : storedModeState.manualModes;
    const manualModel = hasModelOverride
      ? this.normalizeManualModel(modelOverride)
      : storedModelState.manualModel;
    const autoModes = inferAutoModes({
      message,
      history: dbHistory,
      isStudySession,
    });
    const modeState = buildAiModeState({
      manualModes,
      lastAutoModes: autoModes,
      isStudySession,
    });
    let modelState = this.resolveModelSelection(message, hasImage, manualModel, isStudySession);

    // Inject study-session context blocks so OZ can call the right tools without re-discovery
    let bookStudyBlock = '';
    if (conversation?.studyBookId) {
      const studyBook = await this.prisma.book.findUnique({
        where: { id: conversation.studyBookId },
        select: {
          id: true,
          title: true,
          pdfUrl: true,
          ebookUrl: true,
          pdfIndexStatus: true,
          _count: { select: { chunks: true } },
        },
      });
      if (studyBook) {
        const readUrl = studyBook.pdfUrl ?? studyBook.ebookUrl ?? null;
        const indexedChunkCount = studyBook._count?.chunks ?? 0;
        const indexedGuidance = indexedChunkCount > 0
          ? `Indexed chunks available: ${indexedChunkCount}. For questions about this book's content, teaching, summaries, quizzes, roadmap, chapters, table of contents, or structure, use indexed catalog book tools with bookId \`${studyBook.id}\` before any URL fallback. Use \`find_book_structure\` for chapter/table-of-contents questions, \`search_book_content\` for topic/content questions, and \`get_book_chunk_context\` when surrounding context is needed.`
          : `Indexed chunks available: 0. If the user asks about this book's content and a read URL is available, use \`read_ebook\` as the fallback. If no read URL is available, clearly say indexing has not completed or no readable source is available.`;
        const readUrlGuidance = readUrl
          ? `Fallback read URL: \`${readUrl}\`. Use it only when indexed chunks are unavailable or insufficient.`
          : 'Fallback read URL: not available.';
        bookStudyBlock = `\n\n## Active Book Study Session\n\nThis conversation is a dedicated study session for: **${studyBook.title}**\nActive catalog book ID: \`${studyBook.id}\`\nPDF index status: ${studyBook.pdfIndexStatus}\n${indexedGuidance}\n${readUrlGuidance}\nIf the user asks about a different book, search the catalog for that book first instead of assuming they still mean this active study book. When listing chapters, preserve or add explicit labels like "Chapter 1:", "Chapter 2:", etc., and render them as a vertical Markdown list with one chapter per line.`;
      }
    }

    const materialStudyBlock = await this.buildMaterialStudyBlock(studyMaterialId, materialAccessContext);
    const systemPrompt = `${buildModeInstructionBlock(modeState.activeModes)}${buildSystemPromptFromModule(promptContext)}${bookStudyBlock}${materialStudyBlock}`;

    if (conversationId) {
      const updateData: Record<string, unknown> = {
        updatedAt: new Date(),
        lastAutoModes: modeState.lastAutoModes,
        manualModel: modelState.manualModel,
        lastResolvedModel: modelState.lastResolvedModel,
        lastModelSelectionSource: modelState.lastModelSelectionSource,
      };

      if (messageCount === 0) {
        updateData.title = message.trim().substring(0, 60) || 'New Chat';
      }

      if (hasManualModeOverride) {
        updateData.manualModes = modeState.manualModes;
      }

      await this.prisma.aiConversation.update({ where: { id: conversationId }, data: updateData });
    }

    yield { type: 'mode_state', modeState };
    yield { type: 'model_state', modelState };

    const literalChart = this.parseLiteralChartRequest(message);
    if (literalChart) {
      const chartText = this.buildLiteralChartResponse(literalChart);
      yield { type: 'text', text: chartText };
      await this.saveMessage(userId, 'user', message, conversationId);
      await this.saveMessage(userId, 'assistant', chartText, conversationId);
      return;
    }

    if (user.role !== Role.ADMIN && this.isAdminAnalyticsRequest(message)) {
      const deniedText = this.buildAdminAnalyticsDeniedResponse(user.role);
      yield { type: 'text', text: deniedText };
      await this.saveMessage(userId, 'user', message, conversationId);
      await this.saveMessage(userId, 'assistant', deniedText, conversationId);
      return;
    }

    if (user.role === Role.ADMIN && this.isAdminAnalyticsRequest(message)) {
      let dashboardText: string;
      if (this.isMostBorrowedCategoryRequest(message)) {
        dashboardText = await this.buildMostBorrowedCategoryDashboardResponse();
      } else if (this.isMostBorrowedBookRequest(message)) {
        dashboardText = await this.buildMostBorrowedBooksDashboardResponse();
      } else {
        dashboardText = await this.buildAdminAnalyticsDashboardResponse();
      }
      yield { type: 'text', text: dashboardText };
      await this.saveMessage(userId, 'user', message, conversationId);
      await this.saveMessage(userId, 'assistant', dashboardText, conversationId);
      return;
    }

    // ── Full-recall path ───────────────────────────────────────────────────────
    // Handles: "what did we discuss?", "recall this session", "summarize the chat", etc.
    // Fetches all messages using { userId, conversationId } — never by userId alone.

    if (conversationId && this.detectFullRecall(message)) {
      const {
        directRecallMaxMessages,
        maxMessagesProcessedPerRecall,
        chunkSizeMessages,
        maxChunksPerRecall,
        maxSummaryTokensPerChunk,
        maxFinalSummaryTokens,
      } = AgentService.MEMORY_RECALL_LIMITS;

      const recallStart = Date.now();
      const {
        messages: processedMessages,
        totalCount,
        truncated,
      } = await this.getRecallMessagesForConversation(userId, conversationId);

      if (totalCount === 0) {
        const noHistoryText = 'There are no saved messages in this conversation yet.';
        yield { type: 'text', text: noHistoryText };
        await this.saveMessage(userId, 'user', message, conversationId);
        await this.saveMessage(userId, 'assistant', noHistoryText, conversationId);
        return;
      }

      if (truncated) {
        this.logger.warn(
          `[recall] userId=${userId} convId=${conversationId} totalMessages=${totalCount} truncatedTo=${maxMessagesProcessedPerRecall}`,
        );
      }

      const truncationNote = truncated
        ? `\n\n> Note: this conversation has ${totalCount} messages. Only the most recent ${maxMessagesProcessedPerRecall} were included in this summary.`
        : '';

      // ── Direct recall (≤60 messages) ────────────────────────────────────────
      if (processedMessages.length <= directRecallMaxMessages) {
        this.logger.log(
          `[recall] mode=direct userId=${userId} convId=${conversationId} messageCount=${processedMessages.length} totalCount=${totalCount}`,
        );

        const formatted = this.formatMessagesForRecall(processedMessages);
        const recallPrompt =
          `The user asked to recall this conversation. Full message history:\n\n${formatted}` +
          `${truncationNote}\n\nProvide a clear, concise summary of what was discussed.`;

        const recallText = await this.completeRecallPrompt({
          userId,
          conversationId,
          model: modelState.activeModel ?? OPENROUTER_MODELS.CHEAP,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: recallPrompt },
          ],
          maxTokens: maxFinalSummaryTokens,
          fallbackText: 'I was unable to retrieve the conversation history right now.',
        });

        this.logger.log(
          `[recall] mode=direct completed userId=${userId} convId=${conversationId} durationMs=${Date.now() - recallStart}`,
        );

        yield { type: 'text', text: recallText };
        await this.saveMessage(userId, 'user', message, conversationId);
        await this.saveMessage(userId, 'assistant', recallText, conversationId);
        return;
      }

      // ── Chunked recall (>60 messages) ───────────────────────────────────────
      // Each chunk is summarized with a separate API call.
      // Chunk summaries are then combined in a final API call.

      const allChunks: { role: string; content: string }[][] = [];
      for (let i = 0; i < processedMessages.length; i += chunkSizeMessages) {
        allChunks.push(processedMessages.slice(i, i + chunkSizeMessages));
      }

      const chunksToProcess = allChunks.length > maxChunksPerRecall
        ? allChunks.slice(-maxChunksPerRecall)
        : allChunks;

      this.logger.log(
        `[recall] mode=chunked userId=${userId} convId=${conversationId} totalCount=${totalCount} processedMessages=${processedMessages.length} chunks=${chunksToProcess.length} truncated=${truncated}`,
      );

      const chunkSummaries: string[] = [];

      for (let i = 0; i < chunksToProcess.length; i++) {
        const chunkStart = Date.now();
        const chunkText = this.formatMessagesForRecall(chunksToProcess[i]);
        const chunkPrompt =
          `Summarize this portion of a conversation (part ${i + 1} of ${chunksToProcess.length}). ` +
          `Be concise. Do not add information not present in the messages:\n\n${chunkText}`;

        const chunkSummary = await this.completeRecallPrompt({
          userId,
          conversationId,
          model: modelState.activeModel ?? OPENROUTER_MODELS.CHEAP,
          messages: [
            {
              role: 'system',
              content: 'You summarize sections of a conversation accurately and concisely. Never add information not present in the provided messages.',
            },
            { role: 'user', content: chunkPrompt },
          ],
          maxTokens: maxSummaryTokensPerChunk,
          fallbackText: `[Part ${i + 1}: summary unavailable]`,
        });

        chunkSummaries.push(`[Part ${i + 1}] ${chunkSummary}`);
        this.logger.log(
          `[recall] chunk ${i + 1}/${chunksToProcess.length} userId=${userId} convId=${conversationId} durationMs=${Date.now() - chunkStart}`,
        );
      }

      const finalPrompt =
        `The user asked to recall this conversation. It was divided into ${chunksToProcess.length} parts. ` +
        `Here are the summaries of each part:\n\n${chunkSummaries.join('\n\n')}` +
        `${truncationNote}\n\nProvide a coherent final summary of what was discussed across all parts.`;

      const finalText = await this.completeRecallPrompt({
        userId,
        conversationId,
        model: modelState.activeModel ?? OPENROUTER_MODELS.CHEAP,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: finalPrompt },
        ],
        maxTokens: maxFinalSummaryTokens,
        fallbackText: 'I was unable to combine the conversation summaries right now.',
      });

      this.logger.log(
        `[recall] mode=chunked completed userId=${userId} convId=${conversationId} chunks=${chunksToProcess.length} durationMs=${Date.now() - recallStart}`,
      );

      yield { type: 'text', text: finalText };
      await this.saveMessage(userId, 'user', message, conversationId);
      await this.saveMessage(userId, 'assistant', finalText, conversationId);
      return;
    }

    // ── Build messages — OpenRouter uses OpenAI-compatible message format ──────
    type ChatMessage = Record<string, unknown>;

    let userContent: unknown;
    if (hasImage && imageBase64) {
      userContent = [
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
        { type: 'text', text: message },
      ];
    } else {
      userContent = message;
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...dbHistory.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
    ];

    messages.push({ role: 'user', content: userContent });

    // Decide whether to use tools based on message complexity
    const simple = this.isSimpleMessage(message) && !(isStudySession && this.isStudyFollowUpRequest(message));
    const deep = this.isDeepQuery(message);
    const useTools = !hasImage && !simple;
    let model = modelState.activeModel ?? OPENROUTER_MODELS.CHEAP;

    const tierLabel = deep ? 'SMART' : simple ? 'FREE' : hasImage ? 'CHEAP(vision)' : 'CHEAP(tools)';
    this.logger.log(`🤖 AI Request — model: ${model} | tools: ${useTools} | tier: ${tierLabel}`);

    // Agent loop — max 5 rounds of tool calling
    const MAX_ROUNDS = 5;
    const allCitations: BookCitation[] = [];
    let round = 0;

    while (round < MAX_ROUNDS) {
      round++;

      const body: Record<string, unknown> = {
        model,
        messages,
        stream: false,
        max_tokens: this.chatMaxTokens,
      };

      // On the last round, remove tools to force the model to produce a text answer
      const isLastRound = round === MAX_ROUNDS;
      if (useTools && !isLastRound) {
        body.tools = this.getTools(user.role);
        body.tool_choice = 'auto';
      } else if (isLastRound && useTools) {
        this.logger.warn(`Round ${round}/${MAX_ROUNDS} — forcing text response (no tools)`);
      }

      const res = await this.fetchOpenRouterChat(body);

      if (!res.ok) {
        const errText = await res.text();
        // If free tier is rate-limited, auto-fallback to cheap tier
        if (res.status === 429 && model === OPENROUTER_MODELS.FREE) {
          this.logger.warn(`Free tier rate-limited, falling back to CHEAP tier`);
          this.logFallback(modelState.manualModel ?? model, OPENROUTER_MODELS.CHEAP, 'rate_limit_fallback', 'rate_limit');
          model = OPENROUTER_MODELS.CHEAP;
          modelState = {
            ...modelState,
            lastResolvedModel: model,
            lastModelSelectionSource: 'rate_limit_fallback',
            activeModel: model,
            reason: 'rate_limit',
          };
          if (conversationId) {
            await this.prisma.aiConversation.update({
              where: { id: conversationId },
              data: {
                lastResolvedModel: modelState.lastResolvedModel,
                lastModelSelectionSource: modelState.lastModelSelectionSource,
              },
            });
          }
          yield { type: 'model_state', modelState };
          body.model = model;
          round--; // don't count this as a tool-loop round
          continue;
        }
        this.logger.error(`OpenRouter API error ${res.status}: ${errText}`);
        const fallbackText =
          AgentService.FINAL_PROVIDER_FAILURE_MESSAGES[res.status] ??
          AgentService.DEFAULT_PROVIDER_FAILURE_MESSAGE;
        yield { type: 'text', text: fallbackText };
        await this.saveMessage(userId, 'user', message, conversationId);
        await this.saveMessage(userId, 'assistant', fallbackText, conversationId);
        return;
      }

      const data = await res.json() as {
        choices: Array<{ message: { content: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
        usage?: { prompt_tokens: number; completion_tokens: number };
      };

      const choice = data.choices[0];
      this.tokenTrackerService.record(userId, conversationId, {
        provider: 'openrouter',
        model,
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      });

      this.logger.log(`📊 Tokens — in: ${data.usage?.prompt_tokens ?? 0} | out: ${data.usage?.completion_tokens ?? 0} | model: ${model}`);

      const msg = choice?.message;

      if (msg?.tool_calls && msg.tool_calls.length > 0) {
        messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls });

        for (const toolCall of msg.tool_calls) {
          const args = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>;
          this.logger.log(`🔧 Tool call: ${toolCall.function.name}(${JSON.stringify(args)})`);
          const { result, citations } = await this.executeTool(
            toolCall.function.name, args, userId, user.role, cookieHeader,
          );
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          });
          allCitations.push(...citations);
        }
        continue;
      }

      let fullResponse = msg?.content ?? '';

      if (!fullResponse) {
        if (hasImage) {
          fullResponse = 'I received your image but could not analyse it.';
        } else if (allCitations.length > 0) {
          fullResponse = 'Here are the results I found:';
        } else {
          fullResponse = 'I\'m sorry, I wasn\'t able to generate a response. Could you rephrase your question?';
        }
      }

      yield { type: 'text', text: fullResponse };

      // Emit deduplicated book citations
      const uniqueCitations = Array.from(
        new Map(allCitations.map((c) => [c.catalogLink, c])).values(),
      );
      if (uniqueCitations.length > 0) {
        yield { type: 'books', books: uniqueCitations };
      }

      await this.saveMessage(userId, 'user', message, conversationId);
      await this.saveMessage(userId, 'assistant', fullResponse, conversationId);
      return;
    }

    const hasToolResults = messages.some((entry) => entry.role === 'tool');
    if (hasToolResults) {
      const synthesisRes = await this.fetchOpenRouterChat({
          model,
          messages: [
            ...messages,
            {
              role: 'user',
              content: 'Answer the user now using only the tool results already gathered. Do not call any tools. If the question is about a book structure, chapters, parts, or table of contents, answer directly from the book content you already read.',
            },
          ],
          stream: false,
          max_tokens: this.chatMaxTokens,
      });

      if (synthesisRes.ok) {
        const synthesisData = await synthesisRes.json() as {
          choices: Array<{ message: { content: string | null } }>;
          usage?: { prompt_tokens: number; completion_tokens: number };
        };

        this.tokenTrackerService.record(userId, conversationId, {
          provider: 'openrouter',
          model,
          inputTokens: synthesisData.usage?.prompt_tokens ?? 0,
          outputTokens: synthesisData.usage?.completion_tokens ?? 0,
        });

        const synthesisText = synthesisData.choices[0]?.message?.content?.trim() ?? '';
        if (synthesisText) {
          yield { type: 'text', text: synthesisText };

          const uniqueCitations = Array.from(
            new Map(allCitations.map((c) => [c.catalogLink, c])).values(),
          );
          if (uniqueCitations.length > 0) {
            yield { type: 'books', books: uniqueCitations };
          }

          await this.saveMessage(userId, 'user', message, conversationId);
          await this.saveMessage(userId, 'assistant', synthesisText, conversationId);
          return;
        }
      } else {
        const synthesisErr = await synthesisRes.text();
        this.logger.warn(`Final synthesis failed (${synthesisRes.status}): ${synthesisErr}`);
      }
    }

    const fallback = 'I was unable to complete the request after multiple attempts. Please try again.';
    yield { type: 'text', text: fallback };
    await this.saveMessage(userId, 'user', message, conversationId);
    await this.saveMessage(userId, 'assistant', fallback, conversationId);
  }
}
