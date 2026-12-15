import { createReadStream, writeFileSync } from "node:fs";
import {
  type IngestEvent,
  type IngestStateResponse,
  MAX_EVENTS_PER_BATCH,
  type PrinterLiveState,
  toGcodeState,
} from "@fleet/shared";
import { analyzeThreeMf, plateIndexFromPath, selectPlate } from "@fleet/threemf";
import type { CloudSender } from "./cloud.ts";
import type { JobFileFetcher } from "./fetchers/types.ts";
import { JobTracker } from "./jobTracker.ts";
import { errorMessage, type Logger } from "./log.ts";
import { mergeReport, normalizeReport, type RawPrint, reportFields } from "./report.ts";
import type { PrinterSource } from "./sources/types.ts";
import type { AgentStore, AnalysisRequest } from "./store.ts";

export interface PrinterInfo {
  serial: string;
  name: string;
  model: string | null;
}

export interface AgentDeps {
  printers: PrinterInfo[];
  source: PrinterSource;
  /** Null disables per-part analysis (no FTPS). */
  fetcher: JobFileFetcher | null;
  store: AgentStore;
  sender: CloudSender;
  log: Logger;
  now?: () => number;
  newId: () => string;
  liveIntervalMs?: number;
  /** Delay before fetching a job's file, so the printer has finished writing it. */
  analysisDelayMs?: number;
  /** Run the periodic loops on timers. Tests drive the tick methods directly instead. */
  timers?: boolean;
  /**
   * JSON file updated as live state is delivered, so a supervisor (the Windows service script) can
   * tell a working agent from one that is alive but stuck.
   */
  statusFile?: string;
}

/** Contents of `statusFile`. */
export interface AgentStatus {
  pid: number;
  startedAt: number;
  /** Last time the dashboard accepted live state; null until the first push. */
  lastPushOkAt: number | null;
  lastPushError: { at: number; status: number; error: string } | null;
  printersKnown: number;
  printersConnected: number;
  writtenAt: number;
}

/** Retry schedule for a job file that isn't on the printer's storage yet. */
const ANALYSIS_BACKOFF_MS = [60_000, 3 * 60_000, 10 * 60_000, 30 * 60_000];
/** How often to check whether a starting print has reported its facts. */
const FACTS_RETRY_MS = 60_000;
/** A new job's reports can repeat the previous job's layers for a moment. */
const FACTS_SETTLE_MS = 30_000;
const HEARTBEAT_MS = 30_000;
/** Clock difference from the dashboard above which the agent warns. */
const CLOCK_SKEW_WARN_MS = 60_000;
/** Repeat a recurring warning at most this often. */
const WARN_EVERY_MS = 10 * 60_000;

/** Calibration and similar jobs run G-code from the printer's firmware, so there is no 3MF to fetch. */
function isBuiltInGcode(gcodeFile: string | null): boolean {
  return gcodeFile?.startsWith("/usr/") ?? false;
}

/** Wires a printer source to the job tracker, the analysis queue and the cloud uploader. */
export class Agent {
  private readonly deps: AgentDeps;
  private readonly now: () => number;
  private readonly raw = new Map<string, RawPrint>();
  private readonly live = new Map<string, PrinterLiveState>();
  private readonly connected = new Map<string, boolean>();
  private readonly trackers = new Map<string, JobTracker>();
  private readonly dirty = new Set<string>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly busy = new Set<string>();
  private readonly warnedAt = new Map<string, number>();
  /** Jobs whose facts are recorded, by printer. */
  private readonly factsFor = new Map<string, string>();
  private readonly status: AgentStatus;

  constructor(deps: AgentDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.status = {
      pid: process.pid,
      startedAt: this.now(),
      lastPushOkAt: null,
      lastPushError: null,
      printersKnown: 0,
      printersConnected: 0,
      writtenAt: 0,
    };
  }

  start(): void {
    const { printers, store, source, newId } = this.deps;
    this.writeStatus(true);
    for (const p of printers) {
      this.trackers.set(p.serial, new JobTracker(p.serial, store, newId));
      store.enqueue({
        type: "printer.hello",
        id: newId(),
        at: this.now(),
        serial: p.serial,
        name: p.name,
        model: p.model,
      });
    }
    source.start({
      onReport: (serial, payload, at) => this.handleReport(serial, payload, at),
      onConnection: (serial, connected, at) => this.handleConnection(serial, connected, at),
    });
    if (this.deps.timers !== false) {
      const every = (name: string, ms: number, fn: () => Promise<void>) => {
        this.timers.push(setInterval(() => void this.guard(name, fn), ms));
      };
      every("live", this.deps.liveIntervalMs ?? 3000, () => this.flushLive());
      every("outbox", 2000, () => this.flushOutbox());
      every("analysis", 5000, () => this.runAnalyses());
      every("heartbeat", HEARTBEAT_MS, async () => this.heartbeat());
    }
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    await this.deps.source.stop();
  }

  /** Run a loop body unless the previous run is still going. */
  private async guard(name: string, fn: () => Promise<void>): Promise<void> {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    try {
      await fn();
    } catch (err) {
      this.deps.log.error("loop failed", { loop: name, error: errorMessage(err) });
    } finally {
      this.busy.delete(name);
    }
  }

  handleReport(serial: string, payload: Record<string, unknown>, at: number): void {
    const tracker = this.trackers.get(serial);
    const print = payload.print;
    if (!tracker || !print || typeof print !== "object") return;
    const delta = print as RawPrint;
    // Command responses share the topic; only status pushes describe printer state.
    if (delta.command !== undefined && delta.command !== "push_status") return;

    const merged = mergeReport(this.raw.get(serial) ?? {}, delta);
    this.raw.set(serial, merged);
    this.connected.set(serial, true);
    const state = normalizeReport(serial, merged, true, at);
    this.live.set(serial, state);
    this.dirty.add(serial);

    for (const output of tracker.update(merged, state.ams, at)) {
      this.deps.store.enqueue(output.event);
      if (output.kind === "started") {
        this.deps.log.info("job started", { serial, job: output.event.name, jobId: output.job.jobId });
        if (this.deps.fetcher && !isBuiltInGcode(output.job.gcodeFile)) {
          const request: AnalysisRequest = {
            jobId: output.job.jobId,
            serial,
            name: output.event.name,
            gcodeFile: output.job.gcodeFile,
            startedAt: output.job.startedAt,
            cloud: output.job.subtaskId !== null,
          };
          // Agent clock, not the report time: replays run sessions faster than real time.
          this.deps.store.requestAnalysis(request, this.now() + (this.deps.analysisDelayMs ?? 20_000));
        }
      } else {
        this.deps.log.info("job ended", { serial, jobId: output.job.jobId, status: output.event.status });
      }
    }
    this.recordJobFacts(serial, merged, at);
  }

  /** Once the first layer is down, the report describes this print: keep what identifies its file. */
  private recordJobFacts(serial: string, print: RawPrint, at: number): void {
    const job = this.trackers.get(serial)?.current;
    if (!job || this.factsFor.get(serial) === job.jobId || at - job.startedAt < FACTS_SETTLE_MS) return;
    const { int, num } = reportFields;
    const layers = int(print.total_layer_num);
    if (toGcodeState(print.gcode_state) !== "RUNNING" || !layers || (int(print.layer_num) ?? 0) < 1) return;
    const remaining = num(print.mc_remaining_time);
    const percent = num(print.mc_percent) ?? 0;
    this.factsFor.set(serial, job.jobId);
    this.deps.store.addJobFacts(job.jobId, {
      layers,
      totalMin: remaining && percent <= 80 ? remaining / (1 - percent / 100) : null,
    });
  }

  handleConnection(serial: string, connected: boolean, at: number): void {
    if (this.connected.get(serial) === connected) return;
    this.connected.set(serial, connected);
    const state = this.live.get(serial) ?? normalizeReport(serial, this.raw.get(serial) ?? {}, connected, at);
    this.live.set(serial, { ...state, online: connected, updatedAt: at });
    this.dirty.add(serial);
  }

  /** Refresh `updatedAt` so the dashboard can tell a quiet printer from a dead agent. */
  heartbeat(): void {
    const at = this.now();
    for (const [serial, state] of this.live) {
      this.live.set(serial, { ...state, online: this.connected.get(serial) ?? false, updatedAt: at });
      this.dirty.add(serial);
    }
  }

  async flushLive(): Promise<void> {
    if (this.dirty.size === 0) return;
    const serials = [...this.dirty];
    this.dirty.clear();
    const states = serials.flatMap((s) => this.live.get(s) ?? []);
    const res = await this.deps.sender.sendStates(states);
    if (!res.ok) {
      for (const s of serials) this.dirty.add(s);
      this.deps.log.warn("live state push failed", { status: res.status, error: res.error });
      this.status.lastPushError = { at: this.now(), status: res.status, error: res.error };
      this.writeStatus(true);
      return;
    }
    this.status.lastPushOkAt = this.now();
    this.writeStatus();
    this.checkStateResponse(res.body as Partial<IngestStateResponse> | undefined);
  }

  /** Update `statusFile`: at most every 10 s unless forced. */
  private writeStatus(force = false): void {
    const file = this.deps.statusFile;
    const at = this.now();
    if (!file || (!force && at - this.status.writtenAt < 10_000)) return;
    this.status.writtenAt = at;
    this.status.printersKnown = this.live.size;
    this.status.printersConnected = [...this.connected.values()].filter(Boolean).length;
    try {
      writeFileSync(file, JSON.stringify(this.status));
    } catch (err) {
      this.deps.log.warn("couldn't write status file", { file, error: errorMessage(err) });
    }
  }

  /** Surface problems the dashboard reports back, which would otherwise show only as offline printers. */
  private checkStateResponse(body: Partial<IngestStateResponse> | undefined): void {
    if (Array.isArray(body?.rejected) && body.rejected.length > 0) {
      this.warnSometimes(`rejected:${body.rejected.join(",")}`, "live state rejected by the dashboard", {
        serials: body.rejected,
        hint: "These printers are registered to another agent. Stop or revoke the other agent, then restart this one.",
      });
    }
    if (typeof body?.serverNow === "number") {
      const skewMs = this.now() - body.serverNow;
      if (Math.abs(skewMs) > CLOCK_SKEW_WARN_MS) {
        this.warnSometimes("clock", "this machine's clock differs from the dashboard's", {
          skewSec: Math.round(skewMs / 1000),
          hint: "Turn on automatic time sync. The dashboard copes, but job times will be off.",
        });
      }
    }
  }

  private warnSometimes(key: string, msg: string, fields: Record<string, unknown>): void {
    const at = this.now();
    if (at - (this.warnedAt.get(key) ?? Number.NEGATIVE_INFINITY) < WARN_EVERY_MS) return;
    this.warnedAt.set(key, at);
    this.deps.log.warn(msg, fields);
  }

  async flushOutbox(): Promise<void> {
    const { store, sender, log } = this.deps;
    while (true) {
      const now = this.now();
      const rows = store.dueEvents(now, MAX_EVENTS_PER_BATCH);
      if (rows.length === 0) return;
      const res = await sender.sendEvents(rows.map((r) => r.event));
      if (res.ok) {
        store.ack(rows.map((r) => r.seq));
        continue;
      }
      if (res.status === 400 || res.status === 422) {
        // Isolate the rejected event(s) so one bad event can't block the queue.
        for (const row of rows) {
          const single = await sender.sendEvents([row.event]);
          if (single.ok) store.ack([row.seq]);
          else if (single.status === 400 || single.status === 422) {
            log.error("event rejected by cloud", {
              id: row.event.id,
              type: row.event.type,
              error: single.error,
            });
            store.deadLetter(row, single.error, now);
          } else store.retryLater([row.seq], now);
        }
        continue;
      }
      log.warn("event upload failed, will retry", {
        status: res.status,
        error: res.error,
        pending: rows.length,
      });
      store.retryLater(
        rows.map((r) => r.seq),
        now,
      );
      return;
    }
  }

  async runAnalyses(): Promise<void> {
    const { store, fetcher, log } = this.deps;
    if (!fetcher) return;
    for (const request of store.dueAnalyses(this.now(), 2)) {
      try {
        const active = this.trackers.get(request.serial)?.current?.jobId === request.jobId;
        const file = await fetcher.fetch(request, active);
        if (file === "wait") {
          store.deferAnalysis(request.jobId, this.now() + FACTS_RETRY_MS);
          continue;
        }
        if (!file) {
          this.postpone(request.jobId, request.attempts, "file not found");
          continue;
        }
        try {
          const plates = await analyzeThreeMf(createReadStream(file.path) as AsyncIterable<Uint8Array>, {
            fileName: file.fileName,
            fileMd5: file.md5,
          });
          const plate = selectPlate(plates, plateIndexFromPath(request.gcodeFile));
          const layers = plate?.layerCurve?.length;
          if (request.facts && layers && layers !== request.facts.layers) {
            this.postpone(
              request.jobId,
              request.attempts,
              `${file.fileName} has ${layers} layers, the print has ${request.facts.layers}`,
            );
            continue;
          }
          if (plate) {
            const event: IngestEvent = {
              type: "job.analysis",
              id: this.deps.newId(),
              at: this.now(),
              serial: request.serial,
              jobId: request.jobId,
              analysis: plate,
            };
            store.enqueue(event);
            log.info("job analyzed", {
              jobId: request.jobId,
              file: file.fileName,
              grams: plate.estWeightG,
              parts: plate.parts.length,
              attribution: plate.attribution,
            });
          } else {
            log.warn("3mf has no plates", { jobId: request.jobId, file: file.fileName });
          }
          store.finishAnalysis(request.jobId);
        } finally {
          await file.cleanup();
        }
      } catch (err) {
        this.postpone(request.jobId, request.attempts, errorMessage(err));
      }
    }
  }

  private postpone(jobId: string, attempts: number, reason: string): void {
    const delay = ANALYSIS_BACKOFF_MS[attempts];
    if (delay === undefined) {
      this.deps.log.warn("giving up on job file", { jobId, reason });
      this.deps.store.finishAnalysis(jobId);
      return;
    }
    this.deps.log.info("job file not available yet", { jobId, reason, retryInSec: delay / 1000 });
    this.deps.store.postponeAnalysis(jobId, this.now() + delay);
  }

  /** Current normalized state per printer (for probes and tests). */
  snapshot(): PrinterLiveState[] {
    return [...this.live.values()];
  }
}
