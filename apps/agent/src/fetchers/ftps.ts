import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { plateIndexFromPath, type ThreeMfHeader, ThreeMfHeaderReader } from "@fleet/threemf";
import { Client, type FileInfo } from "basic-ftp";
import type { PrinterConfig } from "../config.ts";
import { errorMessage, type Logger } from "../log.ts";
import type { AnalysisRequest } from "../store.ts";
import { type FetchedFile, type JobFileFetcher, md5File, sameJobName } from "./types.ts";

export interface Candidate {
  dir: string;
  info: FileInfo;
  modifiedAt: number | null;
}

export interface IdentifiedCandidate extends Candidate {
  header: ThreeMfHeader;
}

/** How far around the job start a cloud job's file must have been written to be the one just sent. */
const SENT_WINDOW_MS = 30 * 60 * 1000;
/** How far the printer's expected print time may be from the slicer's estimate. */
const TIME_TOLERANCE = 0.1;
/** Stop looking for a 3MF's header after this much of the file; it's normally in the first 200 kB. */
const MAX_HEADER_BYTES = 8 * 1024 * 1024;

/** Remembers 3MF headers, so each file on a printer is only looked into once. */
export interface HeaderCache {
  getFileHeader(serial: string, path: string, size: number): ThreeMfHeader | null;
  saveFileHeader(serial: string, path: string, size: number, header: ThreeMfHeader): void;
}

/**
 * Downloads the job's `.gcode.3mf` from the printer's storage over implicit FTPS (port 990).
 * Works while the printer stays on Bambu Cloud, provided an SD card/USB stick is inserted and
 * "store sent files on external storage" is enabled on newer firmware.
 */
export class FtpsFetcher implements JobFileFetcher {
  private readonly printers: Map<string, PrinterConfig>;
  private readonly searchDirs: string[];
  private readonly tmpDir: string;
  private readonly log: Logger;
  private readonly headers: HeaderCache | null;

  constructor(
    printers: PrinterConfig[],
    searchDirs: string[],
    dataDir: string,
    log: Logger,
    headers: HeaderCache | null = null,
  ) {
    this.printers = new Map(printers.map((p) => [p.serial, p]));
    this.searchDirs = searchDirs;
    this.tmpDir = join(dataDir, "tmp");
    this.log = log;
    this.headers = headers;
  }

  async fetch(request: AnalysisRequest, active: boolean): Promise<FetchedFile | "wait" | null> {
    const printer = this.printers.get(request.serial);
    if (!printer) return null;
    // Files started from the printer's screen can only be told apart by what the print reports.
    if (!request.cloud && !request.facts && active) return "wait";
    const client = await connect(printer);
    try {
      const candidates = await listCandidates(client, this.searchDirs);
      let chosen = request.cloud ? justSent(candidates, request) : null;
      if (!chosen) {
        if (!request.facts && active) return "wait";
        const possible = request.cloud ? candidates.filter((c) => nameMatches(c, request)) : candidates;
        const identified: IdentifiedCandidate[] = [];
        for (const c of possible) identified.push({ ...c, header: await this.header(printer, c) });
        chosen = chooseFile(identified, request);
      }
      if (!chosen) {
        this.log.info("ftps: no matching 3mf", {
          serial: request.serial,
          job: request.name,
          facts: request.facts,
          seen: candidates.length,
        });
        return null;
      }
      mkdirSync(this.tmpDir, { recursive: true });
      const local = join(this.tmpDir, `${request.jobId}.3mf`);
      await client.downloadTo(local, remotePath(chosen));
      return {
        path: local,
        fileName: chosen.info.name,
        md5: await md5File(local),
        cleanup: () => rm(local, { force: true }),
      };
    } finally {
      client.close();
    }
  }

  /** The file's title, layers and time, from the cache or the start of the file. */
  private async header(printer: PrinterConfig, c: Candidate): Promise<ThreeMfHeader> {
    const path = remotePath(c);
    const cached = this.headers?.getFileHeader(printer.serial, path, c.info.size);
    if (cached) return cached;
    const header = await readHeader(printer, path);
    this.headers?.saveFileHeader(printer.serial, path, c.info.size, header);
    return header;
  }

  /** Connection check and file listing per directory, for `agent probe`. */
  async probe(
    serial: string,
  ): Promise<Array<{ dir: string; files: string[] } | { dir: string; error: string }>> {
    const printer = this.printers.get(serial);
    if (!printer) throw new Error(`unknown printer ${serial}`);
    const client = await connect(printer);
    try {
      const out: Array<{ dir: string; files: string[] } | { dir: string; error: string }> = [];
      for (const dir of this.searchDirs) {
        try {
          const list = await client.list(dir);
          out.push({ dir, files: list.filter((f) => f.isFile).map((f) => f.name) });
        } catch (err) {
          out.push({ dir, error: errorMessage(err) });
        }
      }
      return out;
    } finally {
      client.close();
    }
  }
}

export async function connect(printer: PrinterConfig, port = 990): Promise<Client> {
  const client = new Client(30_000);
  await client.access({
    host: printer.host,
    port,
    user: "bblp",
    password: printer.accessCode,
    secure: "implicit",
    secureOptions: {
      // The printer's certificate is issued by Bambu's private CA.
      rejectUnauthorized: false,
      // The printer's vsftpd requires data connections to resume the control connection's TLS session.
      // basic-ftp opens them with these options; without a host, Node sends SNI "localhost", which
      // doesn't match the control session (no SNI for an IP), so OpenSSL refuses to resume (522).
      host: printer.host,
    },
  });
  return client;
}

function remotePath(c: Candidate): string {
  return `${c.dir.replace(/\/$/, "")}/${c.info.name}`;
}

/** Read the start of a 3MF. FTP can't stop a transfer early, so this uses (and drops) its own connection. */
export async function readHeader(printer: PrinterConfig, path: string, port = 990): Promise<ThreeMfHeader> {
  const reader = new ThreeMfHeaderReader();
  const client = await connect(printer, port);
  let bytes = 0;
  let stopped = false;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!stopped) {
        bytes += chunk.length;
        reader.push(chunk);
        if (reader.done || bytes > MAX_HEADER_BYTES) {
          stopped = true;
          client.close();
        }
      }
      callback();
    },
  });
  try {
    await client.downloadTo(sink, path);
  } catch (err) {
    if (!stopped) throw err;
  } finally {
    client.close();
  }
  return reader.header;
}

async function listCandidates(client: Client, dirs: string[]): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const dir of dirs) {
    let list: FileInfo[];
    try {
      list = await client.list(dir);
    } catch {
      continue; // directory doesn't exist on this model
    }
    for (const info of list) {
      if (!info.isFile || info.size === 0 || !/\.3mf$/i.test(info.name)) continue;
      const modifiedAt = info.modifiedAt?.getTime() ?? parseListTime(info.rawModifiedAt, Date.now());
      out.push({ dir, info, modifiedAt });
    }
  }
  return out;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A Unix `LIST` date ("Nov 09 14:26" for recent files, "Mar 25 2026" for older ones) as UTC milliseconds.
 * basic-ftp only fills `modifiedAt` from MLSD, which the printer's vsftpd lacks; its LIST times are UTC.
 */
export function parseListTime(raw: string, now: number): number | null {
  const m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{1,2}):(\d{2})|(\d{4}))$/.exec(raw.trim());
  const month = m ? MONTHS.indexOf((m[1] as string).toLowerCase()) : -1;
  if (!m || month < 0) return null;
  const day = Number(m[2]);
  if (m[5]) return Date.UTC(Number(m[5]), month, day);
  const year = new Date(now).getUTCFullYear();
  const time = Date.UTC(year, month, day, Number(m[3]), Number(m[4]));
  // Year-less dates are within the last six months, so one in the future belongs to last year.
  return time > now + 24 * 3600 * 1000 ? Date.UTC(year - 1, month, day, Number(m[3]), Number(m[4])) : time;
}

function nameMatches(c: Candidate, request: AnalysisRequest): boolean {
  const gcodeBase = request.gcodeFile?.split("/").pop() ?? "";
  return sameJobName(c.info.name, request.name) || (gcodeBase.endsWith(".3mf") && c.info.name === gcodeBase);
}

const newestFirst = (a: Candidate, b: Candidate) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0);

/** The file a cloud job was just sent as: its name, written around the job start. */
export function justSent(candidates: Candidate[], request: AnalysisRequest): Candidate | null {
  const recent = (c: Candidate) =>
    c.modifiedAt !== null && Math.abs(c.modifiedAt - request.startedAt) <= SENT_WINDOW_MS;
  return candidates.filter((c) => nameMatches(c, request) && recent(c)).sort(newestFirst)[0] ?? null;
}

/**
 * Find the file a job was started from. The job is named after the file or, for files started from the
 * printer's screen, after the project title inside it, which variants of a project share ("2600111" for both
 * the 4- and 6-piece plate). The print's layer count and expected time tell those apart. Returns null rather
 * than guess: a wrong file would credit the job with the wrong parts.
 */
export function chooseFile(
  candidates: IdentifiedCandidate[],
  request: AnalysisRequest,
): IdentifiedCandidate | null {
  const { facts } = request;
  const plate = plateIndexFromPath(request.gcodeFile);
  const possible = candidates
    .filter((c) => nameMatches(c, request) || (c.header.title && sameJobName(c.header.title, request.name)))
    .map((c) => {
      // The header describes one plate; it says nothing about the others in the file.
      const known = plate === null || c.header.plateIndex === plate;
      const layers = known ? c.header.layers : null;
      const timeS = known ? c.header.timeS : null;
      const timeOff = facts?.totalMin && timeS ? Math.abs((facts.totalMin * 60) / timeS - 1) : null;
      return { c, layers, timeOff };
    })
    .filter((p) => !facts || p.layers === null || p.layers === facts.layers)
    .filter((p) => p.timeOff === null || p.timeOff <= TIME_TOLERANCE)
    .sort((a, b) => (a.timeOff ?? 1) - (b.timeOff ?? 1) || newestFirst(a.c, b.c));
  const best = possible[0];
  if (!best) return null;
  // Without a time to go by, only copies of one file are unambiguous.
  if (best.timeOff === null && possible.some((p) => p.c.info.size !== best.c.info.size)) return null;
  return best.c;
}
