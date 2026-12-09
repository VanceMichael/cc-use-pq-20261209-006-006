import type { CaseFile } from '../bundle/case.js';
import { decodeNotice } from '../bundle/notice.js';
import { MatchError, name } from '../bundle/wire.js';
import type { League } from '../competition/register.js';
import type { MatchView } from '../competition/play.js';
import {
  admitNotices, effectiveRulings, officialBoard, standingsSnapshot,
  type AdmissionSummary, type NoticeRecord, type OfficialBoard, type OfficialRanking,
} from '../competition/rulings.js';

export interface OfficeState {
  league: League;
  matches: Map<string, MatchView>;
  caseFile: CaseFile;
  admission: AdmissionSummary;
}

/** Open a case file and confirm it still describes the same evidence archive. */
export function openOffice(league: League, matches: Map<string, MatchView>,
  archiveFingerprint: string, caseFile: CaseFile): OfficeState {
  if (caseFile.archiveFingerprint !== archiveFingerprint) {
    throw new MatchError('conflict','case file is bound to a different evidence archive');
  }
  const admission = admitNotices(league,matches,caseFile.notices);
  return { league,matches,caseFile,admission };
}

/**
 * Merge new notice packets into a case file. Every packet is validated before
 * the returned file is encoded, so a corrupt, unapproved-target or wrong-fixture
 * notice rejects the whole batch and the caller keeps the previous case file.
 */
export function mergeNotices(state: OfficeState, packets: Buffer[]): { file: CaseFile; summary: AdmissionSummary } {
  const merged = [...state.caseFile.notices,...packets];
  const summary = admitNotices(state.league,state.matches,merged);
  const unique = new Map<string, Buffer>();
  for (const bytes of merged) {
    unique.set(decodeNotice(bytes).fingerprint,bytes);
  }
  const ordered = [...unique.values()].sort((a,b)=>
    decodeNotice(a).match.localeCompare(decodeNotice(b).match) ||
    decodeNotice(a).issue - decodeNotice(b).issue ||
    decodeNotice(a).fingerprint.localeCompare(decodeNotice(b).fingerprint));
  const file: CaseFile = { ...state.caseFile,notices:ordered };
  return { file,summary };
}

export function publish(state: OfficeState, moment: number, labelValue: string): {
  file: CaseFile; publication: { moment:number; label:string; snapshot:string };
} {
  if (!Number.isSafeInteger(moment) || moment < 1 || moment > 0xffffffff) {
    throw new MatchError('invalid','publication moment must be an integer between 1 and 4294967295');
  }
  const label = name(labelValue,'publication label',128);
  for (const entry of state.caseFile.publications) {
    if (entry.label === label) {
      throw new MatchError('conflict',`publication label ${label} already exists`);
    }
    if (entry.moment >= moment) {
      throw new MatchError('conflict','publication moments must strictly increase');
    }
  }
  const snapshot = standingsSnapshot(state.league,state.matches,state.admission.notices,moment);
  const publication = { moment,label,snapshot:snapshot.toString('hex') };
  const file: CaseFile = {
    ...state.caseFile,
    publications:[...state.caseFile.publications,publication].sort((a,b)=>a.moment-b.moment),
  };
  return { file,publication };
}

export interface ReplayResult {
  requested: string | number;
  moment: number;
  group: string;
  rows: OfficialRanking[];
  matches: OfficialBoard['matches'];
  snapshot: string;
  publicationLabel: string | null;
  snapshotMatches: boolean;
}

function replayAt(state: OfficeState, group: string, moment: number,
  label: string | null, snapshotHex: string | null): ReplayResult {
  const board = officialBoard(state.league,state.matches,state.admission.notices,group,moment);
  const snapshot = standingsSnapshot(state.league,state.matches,state.admission.notices,moment).toString('hex');
  return { requested:label ?? moment,moment,group,rows:board.rows,matches:board.matches,
    snapshot,publicationLabel:label,snapshotMatches:snapshotHex === null ? true : snapshot === snapshotHex };
}

/** Reconstruct the table exactly as it stood at a moment or at a published point. */
export function replay(state: OfficeState, group: string, target: string | number): ReplayResult {
  if (typeof target === 'number') {
    if (!Number.isSafeInteger(target) || target < 1 || target > 0xffffffff) {
      throw new MatchError('invalid','replay moment must be an integer between 1 and 4294967295');
    }
    return replayAt(state,group,target,null,null);
  }
  const label = name(target,'publication label',128);
  const entry = state.caseFile.publications.find(item=>item.label===label);
  if (!entry) {
    throw new MatchError('not-found',`publication ${label} is not recorded in this case file`);
  }
  return replayAt(state,group,entry.moment,entry.label,entry.snapshot);
}

export interface PublicationView {
  moment: number;
  label: string;
  snapshot: string;
  groups: string[];
  verified: boolean;
}

export function listPublications(state: OfficeState): PublicationView[] {
  const groups = [...new Set(state.league.teams.map(team=>team.group))].sort();
  return state.caseFile.publications.map(entry=>{
    const recomputed = standingsSnapshot(state.league,state.matches,
      state.admission.notices,entry.moment).toString('hex');
    return { moment:entry.moment,label:entry.label,snapshot:entry.snapshot,groups,
      verified:entry.snapshot === recomputed };
  });
}

export interface NoticeView extends NoticeRecord {
  scope: 'result';
}

export function listNotices(state: OfficeState, fixture?: string): NoticeView[] {
  return state.admission.notices
    .filter(notice=>fixture === undefined || notice.match === fixture)
    .map(notice=>({...notice}));
}

export function currentBoard(state: OfficeState, group: string): OfficialBoard & {
  source: string; caseFingerprint: string;
  effectiveRulings: ReturnType<typeof effectiveRulings>;
  latestPublication: { moment:number; label:string } | null;
} {
  const board = officialBoard(state.league,state.matches,state.admission.notices,group);
  const latest = state.caseFile.publications.at(-1) ?? null;
  return { ...board,source:state.caseFile.archiveFingerprint,
    caseFingerprint:state.caseFile.fingerprint,
    effectiveRulings:effectiveRulings(state.admission.notices),
    latestPublication:latest ? { moment:latest.moment,label:latest.label } : null };
}
