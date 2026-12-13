import { createHash, randomBytes } from "node:crypto";
import type { DailyAnchor, PrismaClient } from "@prisma/client";

export type TsaTransport = (url: string, body: Buffer) => Promise<Buffer>;

export interface AnchorOptions {
  transport?: TsaTransport;
  tsaUrl?: string;
}

const sha256 = (b: Buffer | string): Buffer => createHash("sha256").update(b).digest();

/** Binary SHA-256 Merkle root over hex leaves (order-sensitive). Odd nodes are promoted, never duplicated. */
export function merkleRoot(leavesHex: string[]): string {
  if (leavesHex.length === 0) return sha256("").toString("hex");
  let level: Buffer[] = leavesHex.map((h) => Buffer.from(h, "hex"));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i] as Buffer;
      const r = level[i + 1];
      next.push(r ? sha256(Buffer.concat([l, r])) : l);
    }
    level = next;
  }
  return (level[0] as Buffer).toString("hex");
}

const derLen = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const derInt = (n: bigint): Buffer => {
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  if (parseInt(hex.slice(0, 2), 16) >= 0x80) hex = `00${hex}`;
  return tlv(0x02, Buffer.from(hex, "hex"));
};

const SHA256_ALG_ID = Buffer.from("300d06096086480165030402010500", "hex");

/** DER TimeStampReq (RFC 3161 §2.4.1): v1, SHA-256 imprint, nonce, certReq=TRUE. */
export function buildTimeStampReq(digest: Buffer, nonce: bigint): Buffer {
  return tlv(0x30, derInt(1n), tlv(0x30, SHA256_ALG_ID, tlv(0x04, digest)), derInt(nonce), tlv(0x01, Buffer.from([0xff])));
}

function readTlv(buf: Buffer, off: number): { tag: number; start: number; end: number } {
  const tag = buf[off];
  const first = buf[off + 1];
  if (tag === undefined || first === undefined) throw new Error("TSA response: truncated DER");
  let len = first;
  let start = off + 2;
  if (first & 0x80) {
    const n = first & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + (buf[start + i] ?? 0);
    start += n;
  }
  if (start + len > buf.length) throw new Error("TSA response: truncated DER");
  return { tag, start, end: start + len };
}

/** Throws unless PKIStatus is 0 (granted) or 1 (grantedWithMods). */
function assertGranted(resp: Buffer): void {
  const outer = readTlv(resp, 0);
  if (outer.tag !== 0x30) throw new Error("TSA response: not a DER SEQUENCE");
  const info = readTlv(resp, outer.start);
  if (info.tag !== 0x30) throw new Error("TSA response: missing PKIStatusInfo");
  const status = readTlv(resp, info.start);
  if (status.tag !== 0x02 || status.end - status.start !== 1) throw new Error("TSA response: bad PKIStatus");
  const code = resp[status.start];
  if (code !== 0 && code !== 1) throw new Error(`TSA rejected timestamp request (PKIStatus ${String(code)})`);
}

const defaultTransport: TsaTransport = async (url, body) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/timestamp-query" },
    body: new Uint8Array(body),
  });
  if (!res.ok) throw new Error(`TSA HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

const dayRange = (date: string): { gte: Date; lt: Date } => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid anchor date: ${date}`);
  const gte = new Date(`${date}T00:00:00.000Z`);
  return { gte, lt: new Date(gte.getTime() + 86_400_000) };
};

/**
 * Leaves of the UTC day, bounded by `maxSeq` so rows appended later (e.g. backdated imports) never
 * change an already-anchored day's root.
 */
async function dayHashes(shop: string, date: string, prisma: PrismaClient, maxSeq: number | null): Promise<string[]> {
  const rows = await prisma.priceEvent.findMany({
    where: { shop, observedAt: dayRange(date), ...(maxSeq !== null ? { seq: { lte: maxSeq } } : {}) },
    orderBy: { seq: "asc" },
    select: { rowHash: true },
  });
  return rows.map((r) => r.rowHash);
}

/** Anchors the Merkle root of the UTC day's PriceEvents via RFC 3161. Idempotent per (shop, date). */
export async function anchorDailyVault(
  shop: string,
  date: string,
  prisma: PrismaClient,
  options: AnchorOptions = {},
): Promise<DailyAnchor> {
  const existing = await prisma.dailyAnchor.findUnique({ where: { shop_anchorDate: { shop, anchorDate: date } } });
  if (existing) return existing;
  const tsaUrl = options.tsaUrl ?? process.env.RFC3161_TSA_URL;
  if (!tsaUrl) throw new Error("RFC3161_TSA_URL is not configured");
  const head = await prisma.priceEvent.findFirst({ where: { shop }, orderBy: { seq: "desc" }, select: { seq: true } });
  const maxSeq = head?.seq ?? 0;
  const hashes = await dayHashes(shop, date, prisma, maxSeq);
  const root = merkleRoot(hashes);
  const nonce = BigInt(`0x${randomBytes(8).toString("hex")}`);
  const req = buildTimeStampReq(Buffer.from(root, "hex"), nonce);
  const resp = await (options.transport ?? defaultTransport)(tsaUrl, req);
  assertGranted(resp);
  return prisma.dailyAnchor.create({
    data: {
      shop,
      anchorDate: date,
      merkleRoot: root,
      eventCount: hashes.length,
      maxSeq,
      tsaTokenBase64: resp.toString("base64"),
      tsaUrl,
    },
  });
}

export type AnchorVerification = { valid: true; eventCount: number } | { valid: false; reason: string };

/** Recomputes the day's Merkle root and compares to the stored anchor (catches edits, deletions, tail truncation). */
export async function verifyDailyAnchor(shop: string, date: string, prisma: PrismaClient): Promise<AnchorVerification> {
  const anchor = await prisma.dailyAnchor.findUnique({ where: { shop_anchorDate: { shop, anchorDate: date } } });
  if (!anchor) return { valid: false, reason: "no anchor for date" };
  const hashes = await dayHashes(shop, date, prisma, anchor.maxSeq);
  if (hashes.length !== anchor.eventCount) {
    return { valid: false, reason: `eventCount mismatch: anchored ${anchor.eventCount}, found ${hashes.length}` };
  }
  if (merkleRoot(hashes) !== anchor.merkleRoot) return { valid: false, reason: "merkle root mismatch" };
  return { valid: true, eventCount: hashes.length };
}
