// v10: the player's own background pictures. The folder is the list: `<id>.<w>x<h>.<ext>`, no database, no clips folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BACKGROUND_RULES = {
  minWidth: 1280,
  minHeight: 720,
  maxBytes: 26_214_400,
  types: ['image/jpeg', 'image/png', 'image/webp'],
  maxItems: 12,
};

export interface BackgroundItem {
  id: string;
  width: number;
  height: number;
  bytes: number;
  createdAt: string;
}

export type BackgroundCode = 'too_small' | 'too_big' | 'wrong_type' | 'broken' | 'too_many';

export class BackgroundError extends Error {
  constructor(
    public readonly code: BackgroundCode,
    message: string,
  ) {
    super(message);
  }
}

/** No browser shows more; a small file can claim to be far larger and fill the memory when it is drawn. */
const MAX_SIDE = 16_384;
const FILE_RE = /^(bg_\d{13}_[0-9a-f]{8})\.(\d{1,5})x(\d{1,5})\.(jpg|png|webp)$/;
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
type Ext = keyof typeof MIME;

const broken = (): BackgroundError => new BackgroundError('broken', 'This picture is damaged or not complete. Save it again and try once more.');

function readPng(b: Buffer): { width: number; height: number } {
  let size: { width: number; height: number } | null = null;
  let data = false;
  // Every chunk up to the end mark has to be there, else the file was cut off.
  for (let at = 8; at + 12 <= b.length; ) {
    const length = b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    if (at + 12 + length > b.length) break;
    if (at === 8) {
      if (type !== 'IHDR' || length !== 13) break;
      size = { width: b.readUInt32BE(at + 8), height: b.readUInt32BE(at + 12) };
    } else if (type === 'IDAT') data = true;
    else if (type === 'IEND' && size && data) return size;
    at += 12 + length;
  }
  throw broken();
}

/** Turned by the camera: the picture is shown with its sides swapped. */
function isTurned(exif: Buffer): boolean {
  if (exif.length < 14 || exif.toString('latin1', 0, 6) !== 'Exif\0\0') return false;
  const tiff = exif.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number): number => (at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const dir = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let i = 0; i < u16(dir); i += 1) {
    const at = dir + 2 + i * 12;
    if (u16(at) === 0x0112) return u16(at + 8) >= 5 && u16(at + 8) <= 8;
  }
  return false;
}

function readJpeg(b: Buffer): { width: number; height: number } {
  let size: { width: number; height: number } | null = null;
  let turned = false;
  for (let at = 2; at + 4 <= b.length; ) {
    if (b[at] !== 0xff) throw broken();
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at += 1; // filling
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = b.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > b.length) throw broken();
    if (marker === 0xe1) turned ||= isTurned(b.subarray(at + 4, at + 2 + length));
    // SOF0-15, without DHT, JPG and DAC.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) throw broken();
      size = { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    }
    if (marker === 0xda) {
      // The picture data. It has to be closed by an end mark; cameras may write more behind it.
      if (!size || b.indexOf(Buffer.from([0xff, 0xd9]), at + 2 + length) < 0) throw broken();
      return turned ? { width: size.height, height: size.width } : size;
    }
    at += 2 + length;
  }
  throw broken();
}

function readWebp(b: Buffer): { width: number; height: number } {
  if (b.length < 30 || b.readUInt32LE(4) + 8 > b.length) throw broken();
  const u24 = (at: number): number => b.readUIntLE(at, 3);
  const type = b.toString('latin1', 12, 16);
  if (type === 'VP8X') return { width: u24(24) + 1, height: u24(27) + 1 };
  if (type === 'VP8L' && b[20] === 0x2f) {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (type === 'VP8 ' && u24(23) === 0x2a019d) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  throw broken();
}

/** Type and size from the bytes of the picture. Its name and the type the sender claims do not count. */
export function readPicture(b: Buffer): { ext: Ext; width: number; height: number } {
  let ext: Ext;
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ext = 'jpg';
  else if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ext = 'png';
  else if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') ext = 'webp';
  else if (b.length === 0) throw broken();
  else throw new BackgroundError('wrong_type', 'Only JPG, PNG and WebP pictures can be used.');
  const { width, height } = ext === 'png' ? readPng(b) : ext === 'jpg' ? readJpeg(b) : readWebp(b);
  if (width < 1 || height < 1) throw broken();
  return { ext, width, height };
}

export function tooBig(): BackgroundError {
  return new BackgroundError('too_big', 'This picture is too large. It can have up to 25 MB.');
}

export class BackgroundStore {
  constructor(private readonly dir: string) {}

  private entries(): Array<BackgroundItem & { file: string; type: string }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .flatMap((name) => {
        const m = FILE_RE.exec(name);
        if (!m) return [];
        try {
          const file = path.join(this.dir, name);
          return [
            {
              id: m[1]!,
              width: Number(m[2]),
              height: Number(m[3]),
              bytes: fs.statSync(file).size,
              createdAt: new Date(Number(m[1]!.slice(3, 16))).toISOString(),
              file,
              type: MIME[m[4] as Ext],
            },
          ];
        } catch {
          return []; // removed just now
        }
      })
      .sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  list(): BackgroundItem[] {
    return this.entries().map(({ file: _file, type: _type, ...item }) => item);
  }

  /** Found by comparing with the folder, so an id can never lead out of it. */
  find(id: string): { file: string; type: string } | null {
    return this.entries().find((e) => e.id === id) ?? null;
  }

  add(bytes: Buffer): BackgroundItem {
    if (bytes.length > BACKGROUND_RULES.maxBytes) throw tooBig();
    const { ext, width, height } = readPicture(bytes);
    const { minWidth, minHeight, maxItems } = BACKGROUND_RULES;
    if (width < minWidth || height < minHeight) {
      throw new BackgroundError(
        'too_small',
        `This picture is ${width} x ${height}. It needs at least ${minWidth} x ${minHeight}, else it looks blurry.`,
      );
    }
    if (width > MAX_SIDE || height > MAX_SIDE) {
      throw new BackgroundError('too_big', `This picture is ${width} x ${height}. Each side can have up to ${MAX_SIDE} pixels.`);
    }
    if (this.list().length >= maxItems) {
      throw new BackgroundError('too_many', `You already have ${maxItems} pictures. Remove one first.`);
    }
    const id = `bg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, `${id}.${width}x${height}.${ext}`);
    try {
      fs.writeFileSync(`${file}.part`, bytes);
      fs.renameSync(`${file}.part`, file);
    } catch (err) {
      fs.rmSync(`${file}.part`, { force: true });
      throw err;
    }
    return { id, width, height, bytes: bytes.length, createdAt: new Date(Number(id.slice(3, 16))).toISOString() };
  }

  remove(id: string): boolean {
    const found = this.find(id);
    if (!found) return false;
    fs.rmSync(found.file, { force: true });
    return true;
  }
}
