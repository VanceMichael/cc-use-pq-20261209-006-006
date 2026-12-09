import { timingSafeEqual } from 'node:crypto';
import { MatchError, Reader, Writer, digest, int, key, name } from './wire.js';

export const MAX_NOTICE = 128 * 1024;
export const MAX_AWARDED = 64;
export const MAX_MOMENT = 0xffffffff;
export const MAX_REASON = 400;

export type NoticeStatus = 'draft' | 'approved';
export type NoticeScope = 'result';

export interface DecisionNotice {
  match: string;
  recorder: string;
  serial: number;
  issue: number;
  issuedAt: number;
  status: NoticeStatus;
  scope: NoticeScope;
  reason?: string;
  awarded: [number, number];
}

export type DecodedNotice = DecisionNotice & { fingerprint: string };

function statusByte(value: NoticeStatus): number {
  if (value !== 'draft' && value !== 'approved') {
    throw new MatchError('invalid','notice status must be draft or approved');
  }
  return value === 'draft' ? 0 : 1;
}

function scopeByte(value: NoticeScope): number {
  if (value !== 'result') {
    throw new MatchError('invalid','unsupported notice scope');
  }
  return 0;
}

export function encodeNotice(notice: DecisionNotice): Buffer {
  const body = new Writer();
  body.reference(notice.match,'fixture');
  body.reference(notice.recorder,'issuer');
  body.u32(int(notice.serial,'notice serial',1,0xffffffff));
  body.u32(int(notice.issue,'notice issue',1,MAX_MOMENT));
  body.u32(int(notice.issuedAt,'issue moment',1,MAX_MOMENT));
  body.u8(statusByte(notice.status));
  body.u8(scopeByte(notice.scope));
  body.u8(notice.reason === undefined ? 0 : 1);
  if (notice.reason !== undefined) {
    body.note(name(notice.reason,'decision reason',MAX_REASON),'decision reason');
  }
  if (!Array.isArray(notice.awarded) || notice.awarded.length !== 2) {
    throw new MatchError('invalid','awarded result must name both teams');
  }
  body.u16(int(notice.awarded[0],'awarded home score',0,MAX_AWARDED));
  body.u16(int(notice.awarded[1],'awarded away score',0,MAX_AWARDED));
  const payload = body.build();
  const envelope = new Writer();
  envelope.push(Buffer.from('PSDN'));
  envelope.u8(1);
  envelope.u8(0);
  envelope.u32(payload.length);
  envelope.push(payload);
  const framed = envelope.build();
  return Buffer.concat([framed,digest(framed)]);
}

export function decodeNotice(bytes: Buffer): DecodedNotice {
  if (bytes.length > MAX_NOTICE) {
    throw new MatchError('capacity','decision notice exceeds maximum byte count');
  }
  const envelope = new Reader(bytes);
  if (envelope.take(4).toString('ascii') !== 'PSDN') {
    throw new MatchError('invalid','unknown decision notice magic',0);
  }
  if (envelope.u8() !== 1 || envelope.u8() !== 0) {
    throw new MatchError('invalid','unsupported notice version or flags',4);
  }
  const length = int(envelope.u32(),'notice body length',1,MAX_NOTICE - 42);
  if (length + 32 !== envelope.left) {
    throw new MatchError('invalid','notice length differs from declared size',6);
  }
  const body = envelope.sub(length);
  const fingerprint = digest(bytes.subarray(0,-32));
  if (!timingSafeEqual(fingerprint,envelope.take(32))) {
    throw new MatchError('invalid','notice checksum mismatch',bytes.length - 32);
  }
  envelope.finish();
  const match = body.reference('fixture');
  const recorder = body.reference('issuer');
  const serial = int(body.u32(),'notice serial',1,0xffffffff);
  const issue = int(body.u32(),'notice issue',1,MAX_MOMENT);
  const issuedAt = int(body.u32(),'issue moment',1,MAX_MOMENT);
  const statusValue = body.u8();
  if (statusValue > 1) {
    throw new MatchError('invalid','unknown notice status',body.offset - 1);
  }
  const scopeValue = body.u8();
  if (scopeValue !== 0) {
    throw new MatchError('invalid','unknown notice scope',body.offset - 1);
  }
  const hasReason = body.u8();
  if (hasReason > 1) {
    throw new MatchError('invalid','unknown notice reason flag',body.offset - 1);
  }
  const reason = hasReason ? body.note('decision reason') : undefined;
  const awarded: [number,number] = [
    int(body.u16(),'awarded home score',0,MAX_AWARDED),
    int(body.u16(),'awarded away score',0,MAX_AWARDED),
  ];
  body.finish();
  const result: DecodedNotice = { match,recorder,serial,issue,issuedAt,
    status:statusValue === 1 ? 'approved' : 'draft',
    scope:'result',awarded,fingerprint:fingerprint.toString('hex') };
  if (reason !== undefined) {
    result.reason = reason;
  }
  return result;
}

export function compileNotice(value: unknown): Buffer {
  const data = value as Record<string,unknown>;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new MatchError('invalid','editable notice must be an object');
  }
  const awarded = data.awarded;
  if (!Array.isArray(awarded) || awarded.length !== 2) {
    throw new MatchError('invalid','awarded result must name both teams');
  }
  const status = data.status;
  if (status !== 'draft' && status !== 'approved') {
    throw new MatchError('invalid','notice status must be draft or approved');
  }
  const scope = data.scope;
  if (scope !== 'result') {
    throw new MatchError('invalid','post-match decisions only support the result scope');
  }
  const reason = data.reason === undefined ? undefined : name(data.reason,'decision reason',MAX_REASON);
  const notice: DecisionNotice = {
    match:key(data.match,'fixture reference'),
    recorder:key(data.recorder,'issuer reference'),
    serial:int(data.serial,'notice serial',1,0xffffffff),
    issue:int(data.issue,'notice issue',1,MAX_MOMENT),
    issuedAt:int(data.issuedAt,'issue moment',1,MAX_MOMENT),
    status,scope,
    awarded:[int(awarded[0],'awarded home score',0,MAX_AWARDED),
      int(awarded[1],'awarded away score',0,MAX_AWARDED)],
  };
  if (reason !== undefined) {
    notice.reason = reason;
  }
  return encodeNotice(notice);
}
