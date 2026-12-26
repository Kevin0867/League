import { inflateRawSync } from "zlib";

// A small reader for .xlsx uploads: the first sheet (or a named one) as rows of
// text, numbers and blanks. An .xlsx is a zip of XML files; this reads only what a
// plain exported table uses, and nothing in the file is ever run.

const MAX_UNZIPPED = 40 * 1024 * 1024;

function unzip(buf: Buffer): Map<string, () => string> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("not an xlsx file");
  const out = new Map<string, () => string>();
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("damaged xlsx file");
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    const local = buf.readUInt32LE(at + 42);
    out.set(name, () => {
      const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(from, from + size);
      return (method === 0 ? data : inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED })).toString("utf8");
    });
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return out;
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITY[e] ?? m);
const text = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join("");
const column = (ref: string) => [...ref.replace(/\d+/g, "")].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

export type Cell = string | number | null;

export function readXlsx(buf: Buffer, sheetName?: string): Cell[][] {
  const files = unzip(buf);
  const book = files.get("xl/workbook.xml")?.() ?? "";
  const rels = files.get("xl/_rels/workbook.xml.rels")?.() ?? "";
  const attr = (tag: string, name: string) => decode(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
  const sheets = [...book.matchAll(/<sheet\s[^>]*>/g)].map((m) => ({ name: attr(m[0], "name"), rel: attr(m[0], "r:id") }));
  const sheet = sheetName ? sheets.find((s) => s.name === sheetName) : sheets[0];
  const target = [...rels.matchAll(/<Relationship\s[^>]*>/g)].find((m) => attr(m[0], "Id") === sheet?.rel);
  const xml = target && files.get(`xl/${attr(target[0], "Target").replace(/^\/?(xl\/)?/, "")}`)?.();
  if (!xml) throw new Error("sheet not found");
  const shared = [...(files.get("xl/sharedStrings.xml")?.() ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => text(m[1]));

  const rows: Cell[][] = [];
  for (const r of xml.matchAll(/<row\s[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const row: Cell[] = [];
    for (const c of (r[1] ?? "").matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const at = column(/r="([A-Z]+\d+)"/.exec(c[1])?.[1] ?? "");
      const type = /\bt="(\w+)"/.exec(c[1])?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? "")?.[1];
      row[at < 0 ? row.length : at] =
        type === "inlineStr" ? text(c[2] ?? "") : v === undefined ? null : type === "s" ? shared[Number(v)] ?? "" : type === "str" || type === "e" || type === "b" ? decode(v) : Number(v);
    }
    rows.push(Array.from(row, (x) => x ?? null));
  }
  return rows;
}

/** An Excel date-and-time number as a Date, reading the clock time as Arizona's. */
export const arizonaDate = (serial: number) => new Date(Math.round((serial - 25569) * 86_400_000) + 7 * 3_600_000);
