import { applyPricingSnapshot, BucketStore, createLocalApiApp, type SessionUsageRow, type TudConfig } from 'quotern-core';
import { isSessionAnalysisRequest, type AnalysisRequest, type AnalysisResult } from './session-analysis-protocol';

// The analysis process serves only the five read-only session routes. No full usage table is transferred.
class AnalysisBuckets extends BucketStore {
  private sessionRows: SessionUsageRow[] = [];
  private version = 0;
  install(rows: SessionUsageRow[]) {
    this.sessionRows = rows;
    this.version++;
  }
  override getSessionRows() { return this.sessionRows; }
  override getRevision() { return this.version; }
}

/** Lives only in the analysis process. The app and its range caches survive requests. */
export class SessionAnalysisService {
  private readonly buckets = new AnalysisBuckets();
  private app: ReturnType<typeof createLocalApiApp> | null = null;
  private dataDir = '';
  private config!: TudConfig;
  private quotaState: AnalysisRequest['snapshot']['quotaState'] = null;
  private revision = -1;
  private collectSince = '';
  private pricingFingerprint: string | null = null;

  async request(request: AnalysisRequest): Promise<AnalysisResult> {
    if (!isSessionAnalysisRequest(request.url, request.init?.method)) throw new Error('invalid session analysis request');
    const snapshot = request.snapshot;
    if (this.app && this.dataDir !== snapshot.dataDir) throw new Error('session analysis data directory changed');
    if (this.revision !== snapshot.bucketRevision || this.collectSince !== snapshot.collectSince) {
      if (!snapshot.rows) throw new Error('session analysis bucket snapshot missing');
      this.buckets.install(snapshot.rows);
      this.revision = snapshot.bucketRevision; this.collectSince = snapshot.collectSince;
    }
    if (this.pricingFingerprint !== snapshot.pricingFingerprint) {
      if (!snapshot.pricing) throw new Error('session analysis pricing snapshot missing');
      applyPricingSnapshot(snapshot.pricing); this.pricingFingerprint = snapshot.pricingFingerprint;
    }
    this.config = { ...snapshot.config, statsSince: snapshot.collectSince, localCollectSince: snapshot.collectSince };
    this.quotaState = snapshot.quotaState;
    if (!this.app) {
      this.dataDir = snapshot.dataDir;
      this.app = createLocalApiApp({ dataDir: this.dataDir, sessionActionsIpc: true, getConfig: () => this.config, bucketStore: this.buckets, getQuotaState: () => this.quotaState });
    }
    const response = await this.app.request(request.url, { method: 'GET', headers: request.init?.headers });
    const text = await response.text();
    let body: unknown = null;
    if (text) { try { body = JSON.parse(text); } catch { body = { success: false, message: text, data: null }; } }
    return { status: response.status, body };
  }
}
