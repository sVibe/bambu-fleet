import { Inflate } from "fflate";

export type ByteSource = Uint8Array | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>;

/** Receives an entry's decompressed bytes chunk by chunk. */
export interface EntrySink {
  data(chunk: Uint8Array): void;
  end(): void;
}

async function* chunks(source: ByteSource): AsyncIterable<Uint8Array> {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (typeof (source as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value) yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }
  yield* source as AsyncIterable<Uint8Array>;
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const DESCRIPTOR_SIG = 0x08074b50;
const EMPTY = new Uint8Array(0);
/** Bytes kept back while looking for the end of an entry whose size comes after its data. */
const TAIL = 24;

interface Entry {
  /** Hands compressed bytes to the decoder; null for entries nobody asked for. */
  decode: ((data: Uint8Array, final: boolean) => void) | null;
  /** Compressed bytes still to come, or -1 when the size is only in the trailing data descriptor. */
  remaining: number;
  /** Compressed bytes read so far. */
  read: number;
  /** A data descriptor follows the data. */
  descriptor: boolean;
  zip64: boolean;
}

function u32(buf: Uint8Array, i: number): number {
  return (
    ((buf[i] as number) | ((buf[i + 1] as number) << 8) | ((buf[i + 2] as number) << 16)) +
    (buf[i + 3] as number) * 0x1000000
  );
}

function u16(buf: Uint8Array, i: number): number {
  return (buf[i] as number) | ((buf[i + 1] as number) << 8);
}

/** A data descriptor size field: 4 bytes, or 8 in ZIP64 archives. */
function size(buf: Uint8Array, i: number, zip64: boolean): number {
  return zip64 ? u32(buf, i) + u32(buf, i + 4) * 0x100000000 : u32(buf, i);
}

/**
 * Streams a ZIP archive through its local headers and hands selected entries to sinks.
 *
 * An entry written with a trailing data descriptor has no size in its header. Rather than ending it at the
 * first byte pattern that looks like a signature (which compressed data can contain by chance), it ends only
 * where a descriptor's compressed size equals the bytes actually read.
 */
export class ZipReader {
  private buf: Uint8Array = EMPTY;
  private entry: Entry | null = null;
  /** Length of a descriptor still to skip after an entry of known size, or 0. */
  private skipDescriptor = 0;
  private finished = false;
  private readonly pick: (name: string) => EntrySink | null;

  constructor(pick: (name: string) => EntrySink | null) {
    this.pick = pick;
  }

  push(chunk: Uint8Array): void {
    if (this.finished) return;
    if (this.buf.length === 0) this.buf = chunk;
    else {
      const joined = new Uint8Array(this.buf.length + chunk.length);
      joined.set(this.buf);
      joined.set(chunk, this.buf.length);
      this.buf = joined;
    }
    while (!this.finished && this.step()) {}
  }

  /** Call once the source is exhausted. Throws if the archive stopped inside an entry. */
  end(): void {
    if (!this.finished && (this.entry || this.skipDescriptor))
      throw new Error("zip archive ends inside an entry");
    this.finished = true;
    this.buf = EMPTY;
  }

  /** Makes progress on the buffered bytes; false when more input is needed. */
  private step(): boolean {
    const buf = this.buf;
    if (this.skipDescriptor) {
      if (buf.length < 4) return false;
      const length = this.skipDescriptor + (u32(buf, 0) === DESCRIPTOR_SIG ? 4 : 0);
      if (buf.length < length) return false;
      this.buf = buf.subarray(length);
      this.skipDescriptor = 0;
      return true;
    }
    const entry = this.entry;
    if (!entry) return this.readHeader();

    if (entry.remaining >= 0) {
      const n = Math.min(entry.remaining, buf.length);
      entry.decode?.(buf.subarray(0, n), false);
      entry.remaining -= n;
      this.buf = buf.subarray(n);
      if (entry.remaining > 0) return false;
      this.finishEntry(entry);
      if (entry.descriptor) this.skipDescriptor = entry.zip64 ? 20 : 12;
      return true;
    }

    // Size unknown: find a descriptor whose compressed size matches what has been read.
    const sizeBytes = entry.zip64 ? 8 : 4;
    const plain = 4 + 2 * sizeBytes; // crc + sizes, without the optional signature
    let safe = Math.max(0, buf.length - TAIL);
    for (let p = buf.indexOf(0x50); p >= 0 && p + 4 <= buf.length; p = buf.indexOf(0x50, p + 1)) {
      if (buf[p + 1] !== 0x4b) continue;
      const sig = u32(buf, p);
      if (sig === DESCRIPTOR_SIG) {
        if (p + 4 + plain > buf.length) {
          safe = Math.min(safe, p);
          break;
        }
        if (size(buf, p + 8, entry.zip64) === entry.read + p) return this.endAt(entry, p, 4 + plain);
      } else if ((sig === LOCAL_SIG || sig === CENTRAL_SIG) && p >= plain) {
        const at = p - plain; // a descriptor written without its signature
        if (size(buf, at + 4, entry.zip64) === entry.read + at) return this.endAt(entry, at, plain);
      }
    }
    if (safe === 0) return false;
    entry.decode?.(buf.subarray(0, safe), false);
    entry.read += safe;
    this.buf = buf.subarray(safe);
    return false;
  }

  private endAt(entry: Entry, at: number, descriptorLength: number): boolean {
    entry.decode?.(this.buf.subarray(0, at), false);
    this.buf = this.buf.subarray(at + descriptorLength);
    this.finishEntry(entry);
    return true;
  }

  private finishEntry(entry: Entry): void {
    this.entry = null;
    entry.decode?.(EMPTY, true);
  }

  private readHeader(): boolean {
    const buf = this.buf;
    if (buf.length < 4) return false;
    if (u32(buf, 0) !== LOCAL_SIG) {
      // Central directory (or anything that is not an entry): no more entries to read.
      this.finished = true;
      this.buf = EMPTY;
      return false;
    }
    if (buf.length < 30) return false;
    const flags = u16(buf, 6);
    const method = u16(buf, 8);
    const nameLength = u16(buf, 26);
    const extraLength = u16(buf, 28);
    if (buf.length < 30 + nameLength + extraLength) return false;
    const name = new TextDecoder(flags & 0x800 ? "utf-8" : "latin1").decode(
      buf.subarray(30, 30 + nameLength),
    );
    let compressed = u32(buf, 18);
    const uncompressed = u32(buf, 22);
    let zip64 = false;
    const extra = buf.subarray(30 + nameLength, 30 + nameLength + extraLength);
    for (let i = 0; i + 4 <= extra.length; i += 4 + u16(extra, i + 2)) {
      if (u16(extra, i) !== 0x0001) continue;
      zip64 = true;
      let at = i + 4;
      if (uncompressed === 0xffffffff) at += 8;
      if (compressed === 0xffffffff && at + 8 <= extra.length) compressed = size(extra, at, true);
    }
    this.buf = buf.subarray(30 + nameLength + extraLength);
    if (flags & 1) throw new Error(`zip entry ${name} is encrypted`);

    const descriptor = (flags & 8) !== 0;
    const sink = this.pick(name);
    this.entry = {
      decode: sink ? decoder(name, method, sink) : null,
      remaining: descriptor && compressed === 0 ? -1 : compressed,
      read: 0,
      descriptor,
      zip64,
    };
    return true;
  }
}

function decoder(name: string, method: number, sink: EntrySink): (data: Uint8Array, final: boolean) => void {
  if (method === 0) {
    return (data, final) => {
      if (data.length) sink.data(data);
      if (final) sink.end();
    };
  }
  if (method === 8) {
    const inflate = new Inflate((data, final) => {
      if (data.length) sink.data(data);
      if (final) sink.end();
    });
    return (data, final) => inflate.push(data, final);
  }
  throw new Error(`zip entry ${name} uses unsupported compression method ${method}`);
}

/**
 * Stream a ZIP archive and hand selected entries to sinks without holding the archive in memory.
 * `pick` returns a sink for entries to read, or null to skip them.
 */
export async function walkZip(source: ByteSource, pick: (name: string) => EntrySink | null): Promise<void> {
  const reader = new ZipReader(pick);
  for await (const chunk of chunks(source)) reader.push(chunk);
  reader.end();
}

/** Sink that buffers a whole (small) entry. */
export function collect(onDone: (bytes: Uint8Array) => void): EntrySink {
  const parts: Uint8Array[] = [];
  return {
    data: (chunk) => parts.push(chunk.slice()),
    end: () => {
      const size = parts.reduce((n, p) => n + p.length, 0);
      const out = new Uint8Array(size);
      let offset = 0;
      for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
      }
      onDone(out);
    },
  };
}
