import { timingSafeEqual } from 'node:crypto';
import { MatchError, Reader, Writer, digest, int, name, utf8 } from './wire.js';
import { MAX_NOTICE } from './notice.js';

export const MAX_CASE = 16 * 1024 * 1024;
export const MAX_CASE_NOTICES = 256;
export const MAX_CASE_PUBLICATIONS = 256;
export const MAX_LABEL = 128;

export interface CasePublication {
  moment: number;
  label: string;
  snapshot: string;
}

export interface CaseFile {
  archiveFingerprint: string;
  notices: Buffer[];
  publications: CasePublication[];
  fingerprint: string;
}

export function encodePublication(moment: number, label: string, snapshot: Buffer): Buffer {
  const body = new Writer();
  body.u32(int(moment,'publication moment',1,0xffffffff));
  const text = Buffer.from(name(label,'publication label',MAX_LABEL),'utf8');
  int(text.length,'publication label bytes',1,MAX_LABEL);
  body.u16(text.length);
  body.push(text);
  if (snapshot.length !== 32) {
    throw new MatchError('invalid','standings snapshot must be a 32 byte digest');
  }
  body.push(snapshot);
  const payload = body.build();
  const frame = new Writer();
  frame.push(Buffer.from('PSPB'));
  frame.u32(payload.length);
  frame.push(payload);
  const framed = frame.build();
  return Buffer.concat([framed,digest(framed)]);
}

export function decodePublication(bytes: Buffer): { moment:number; label:string; snapshot:Buffer } {
  const reader = new Reader(bytes);
  if (reader.take(4).toString('ascii') !== 'PSPB') {
    throw new MatchError('invalid','unknown publication frame magic',0);
  }
  const length = int(reader.u32(),'publication body length',1,MAX_CASE);
  if (length + 32 !== reader.left) {
    throw new MatchError('invalid','publication length differs from declared size');
  }
  const body = reader.sub(length);
  const checksum = digest(bytes.subarray(0,-32));
  if (!timingSafeEqual(checksum,reader.take(32))) {
    throw new MatchError('invalid','publication frame checksum mismatch');
  }
  reader.finish();
  const moment = int(body.u32(),'publication moment',1,0xffffffff);
  const labelLength = int(body.u16(),'publication label bytes',1,MAX_LABEL);
  const label = name(utf8(body.take(labelLength),'publication label'),'publication label',MAX_LABEL);
  const snapshot = body.take(32);
  body.finish();
  return { moment,label,snapshot };
}

export function encodeCase(file: Omit<CaseFile,'fingerprint'>): Buffer {
  int(file.notices.length,'case notice count',0,MAX_CASE_NOTICES);
  int(file.publications.length,'case publication count',0,MAX_CASE_PUBLICATIONS);
  const binding = Buffer.from(file.archiveFingerprint,'hex');
  if (binding.length !== 32 || /[^0-9a-f]/.test(file.archiveFingerprint)) {
    throw new MatchError('invalid','case must bind to a 32 byte archive fingerprint');
  }
  const header = new Writer();
  header.push(Buffer.from('PSCS'));
  header.u8(1);
  header.u8(0);
  header.u16(file.notices.length);
  header.u16(file.publications.length);
  header.push(binding);
  const body = new Writer();
  let total = 12 + 32;
  for (const notice of file.notices) {
    int(notice.length,'notice byte count',1,MAX_NOTICE);
    body.u32(notice.length);
    body.push(notice);
    total += 4 + notice.length;
  }
  for (const publication of file.publications) {
    const frame = encodePublication(publication.moment,publication.label,
      Buffer.from(publication.snapshot,'hex'));
    body.u32(frame.length);
    body.push(frame);
    total += 4 + frame.length;
  }
  if (total > MAX_CASE) {
    throw new MatchError('capacity','case file exceeds its byte allowance');
  }
  const prefix = Buffer.concat([header.build(),body.build()]);
  return Buffer.concat([prefix,digest(prefix)]);
}

export function decodeCase(bytes: Buffer): CaseFile {
  if (bytes.length > MAX_CASE) {
    throw new MatchError('capacity','case file exceeds maximum byte count');
  }
  const framed = new Reader(bytes);
  if (framed.take(4).toString('ascii') !== 'PSCS') {
    throw new MatchError('invalid','unknown case file magic',0);
  }
  if (framed.u8() !== 1 || framed.u8() !== 0) {
    throw new MatchError('invalid','unsupported case file version or flags',4);
  }
  const noticeCount = int(framed.u16(),'case notice count',0,MAX_CASE_NOTICES);
  const publicationCount = int(framed.u16(),'case publication count',0,MAX_CASE_PUBLICATIONS);
  const archiveFingerprint = framed.take(32).toString('hex');
  const body = framed.sub(framed.left - 32);
  const checksum = digest(bytes.subarray(0,-32));
  if (!timingSafeEqual(checksum,framed.take(32))) {
    throw new MatchError('invalid','case file checksum mismatch',bytes.length - 32);
  }
  framed.finish();
  const notices: Buffer[] = [];
  for (let index = 0; index < noticeCount; index += 1) {
    const size = int(body.u32(),'notice byte count',1,MAX_NOTICE);
    notices.push(body.take(size));
  }
  const publications: CasePublication[] = [];
  for (let index = 0; index < publicationCount; index += 1) {
    const frameSize = int(body.u32(),'publication frame byte count',1,MAX_CASE);
    const frame = decodePublication(body.take(frameSize));
    publications.push({ moment:frame.moment,label:frame.label,snapshot:frame.snapshot.toString('hex') });
  }
  body.finish();
  return { archiveFingerprint,notices,publications,fingerprint:checksum.toString('hex') };
}
