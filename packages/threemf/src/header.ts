import { ZipReader } from "./zip.ts";

/** What identifies a sliced 3MF, read from its first few kilobytes. */
export interface ThreeMfHeader {
  /** Project title; printers report it as the job name when a file is started from their screen. */
  title: string | null;
  /** The plate that `layers` and `timeS` describe: the first one with G-code. */
  plateIndex: number | null;
  layers: number | null;
  /** Slicer's total estimated time, including preparation. */
  timeS: number | null;
}

/** The G-code comment header is well within this many characters. */
const GCODE_HEADER_CHARS = 20_000;

/**
 * Reads a 3MF's title and first G-code header from the start of the archive, so a file on a printer can
 * be identified without downloading it. Push chunks until `done`.
 */
export class ThreeMfHeaderReader {
  readonly header: ThreeMfHeader = { title: null, plateIndex: null, layers: null, timeS: null };
  done = false;
  private readonly zip: ZipReader;

  constructor() {
    this.zip = new ZipReader((name) => {
      const plate = /^Metadata\/plate_(\d+)\.gcode$/.exec(name);
      const isModel = name === "3D/3dmodel.model";
      if (!plate && !isModel) return null;
      const decoder = new TextDecoder();
      let text = "";
      let read = false;
      const take = (data: Uint8Array, final: boolean) => {
        if (this.done || read) return;
        text += decoder.decode(data, { stream: !final });
        if (isModel) {
          const title = /<metadata name="Title">([^<]*)<\/metadata>/.exec(text);
          if (title) this.header.title = unescapeXml(title[1] as string).trim() || null;
          read = title !== null || text.length > GCODE_HEADER_CHARS;
        } else if (final || text.length > GCODE_HEADER_CHARS || text.includes("; HEADER_BLOCK_END")) {
          this.header.plateIndex = Number(plate?.[1]);
          const layers = /^; total layer number: (\d+)/m.exec(text);
          this.header.layers = layers ? Number(layers[1]) : null;
          this.header.timeS = parseDuration(/total estimated time: ([^\r\n;]+)/.exec(text)?.[1]);
          this.done = true;
        }
      };
      return { data: (chunk) => take(chunk, false), end: () => take(new Uint8Array(0), true) };
    });
  }

  push(chunk: Uint8Array): void {
    if (this.done) return;
    try {
      this.zip.push(chunk);
    } catch {
      this.done = true; // not a readable archive
    }
  }
}

/** `1d 10h 35m 20s` → seconds. */
function parseDuration(text: string | undefined): number | null {
  const unit: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };
  const parts = [...(text ?? "").matchAll(/(\d+)([dhms])/g)];
  if (parts.length === 0) return null;
  return parts.reduce((sum, p) => sum + Number(p[1]) * (unit[p[2] as string] ?? 0), 0);
}

function unescapeXml(text: string): string {
  const named: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (_, hex, dec, name) =>
    name
      ? (named[name.toLowerCase()] as string)
      : String.fromCodePoint(Number.parseInt(hex ?? dec, hex ? 16 : 10)),
  );
}
