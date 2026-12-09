import { decodeNotice, type DecodedNotice } from '../bundle/notice.js';
import { digest, MatchError } from '../bundle/wire.js';
import type { MatchView } from './play.js';
import type { League } from './register.js';
import type { Ranking } from './standings.js';

export interface AdmissionSummary {
  admitted: number;
  duplicates: number;
  notices: NoticeRecord[];
}

export interface NoticeRecord extends DecodedNotice {
  outcome: 'active' | 'draft' | 'superseded';
  effective: boolean;
}

export interface EffectiveRuling {
  fixture: string;
  issuedAt: number;
  issue: number;
  noticeFingerprint: string;
  reason?: string;
  awarded: [number, number];
}

type RulingBasis = 'played' | 'ruling';

export interface OfficialRanking extends Ranking {
  basis: RulingBasis;
}

export interface BoardMatch {
  fixture: string;
  phase: MatchView['phase'];
  playedScore: [number, number] | null;
  officialScore: [number, number] | null;
  basis: RulingBasis | 'scheduled';
  rulingNotice: string | null;
  checksum: string | null;
}

function points(own: number, opposing: number): number {
  return own === opposing ? 1 : own > opposing ? 3 : 0;
}

/**
 * Validate every notice against the same schedule and admitted match evidence.
 * Fail-closed: one bad notice rejects the whole batch and leaves the prior case
 * file untouched (the caller never replaces an existing file on a thrown error).
 */
export function admitNotices(league: League, matches: Map<string,MatchView>,
  packets: Buffer[]): AdmissionSummary {
  const decoded: DecodedNotice[] = packets.map(decodeNotice);
  const fixtureIndex = new Map(league.fixtures.map(fixture=>[fixture.id,fixture]));
  for (const notice of decoded) {
    const fixture = fixtureIndex.get(notice.match);
    if (!fixture) {
      throw new MatchError('rules',`notice ${notice.recorder}/${notice.serial} targets unscheduled fixture ${notice.match}`);
    }
    if (fixture.recorder !== notice.recorder) {
      throw new MatchError('rules',`issuer ${notice.recorder} has no authority over ${notice.match}`);
    }
    const view = matches.get(notice.match);
    if (!view || view.phase !== 'finished') {
      throw new MatchError('rules',`notice ${notice.recorder}/${notice.serial} cannot rule on a match that never finished`);
    }
  }
  const seen = new Map<string, DecodedNotice>();
  for (const notice of decoded) {
    const prior = seen.get(notice.fingerprint);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(notice)) {
        throw new MatchError('conflict',`notice fingerprint ${notice.fingerprint} maps to different content`);
      }
      continue;
    }
    seen.set(notice.fingerprint,notice);
  }
  const issues = new Map<string, Map<number, Set<string>>>();
  const moments = new Map<string, number[]>();
  for (const notice of seen.values()) {
    let perFixture = issues.get(notice.match);
    if (!perFixture) {
      perFixture = new Map();
      issues.set(notice.match,perFixture);
    }
    let perIssue = perFixture.get(notice.issue);
    if (!perIssue) {
      perIssue = new Set();
      perFixture.set(notice.issue,perIssue);
    }
    perIssue.add(notice.fingerprint);
    const list = moments.get(notice.match) ?? [];
    list.push(notice.issuedAt);
    moments.set(notice.match,list);
  }
  for (const [fixture, perFixture] of issues) {
    for (const [issue, fingerprints] of perFixture) {
      if (fingerprints.size > 1) {
        throw new MatchError('conflict',`fixture ${fixture} has competing notices sharing issue ${issue}`);
      }
    }
  }
  for (const [fixture, values] of moments) {
    const ordered = [...values].sort((a,b)=>a-b);
    if (ordered.some((value,index)=>index > 0 && value === ordered[index-1])) {
      throw new MatchError('conflict',`fixture ${fixture} notices need distinct issue moments`);
    }
  }
  let duplicates = decoded.length - seen.size;
  const notices = [...seen.values()].map(notice=>{
    const perFixture = issues.get(notice.match)!;
    let highestApprovedIssue = 0;
    for (const [issue, fingerprints] of perFixture) {
      const [fingerprint] = [...fingerprints];
      const candidate = seen.get(fingerprint!)!;
      if (candidate.status === 'approved') {
        highestApprovedIssue = Math.max(highestApprovedIssue,issue);
      }
    }
    const approved = notice.status === 'approved';
    const outcome: NoticeRecord['outcome'] = !approved ? 'draft'
      : notice.issue === highestApprovedIssue ? 'active' : 'superseded';
    return { ...notice,outcome,effective:approved && notice.issue === highestApprovedIssue };
  });
  notices.sort((a,b)=>a.match.localeCompare(b.match) || a.issue - b.issue ||
    a.fingerprint.localeCompare(b.fingerprint));
  return { admitted:notices.length,duplicates,notices };
}

/**
 * Select the effective rulings. Only approved notices count. Drafts and notices
 * aimed at the wrong fixture never reach this map. When two approved versions
 * exist, the highest issue number wins regardless of arrival order.
 */
export function effectiveRulings(records: NoticeRecord[], uptoMoment?: number): Map<string, EffectiveRuling> {
  const latest = new Map<string, NoticeRecord>();
  for (const record of records) {
    if (record.status !== 'approved') {
      continue;
    }
    if (uptoMoment !== undefined && record.issuedAt > uptoMoment) {
      continue;
    }
    const current = latest.get(record.match);
    if (!current || record.issue > current.issue) {
      latest.set(record.match,record);
    }
  }
  return new Map([...latest].map(([fixture,record])=>{
    const ruling: EffectiveRuling = {
      fixture,issuedAt:record.issuedAt,issue:record.issue,noticeFingerprint:record.fingerprint,
      awarded:[...record.awarded] as [number,number],
    };
    if (record.reason !== undefined) {
      ruling.reason = record.reason;
    }
    return [fixture,ruling];
  }));
}

function emptyRanking(league: League): OfficialRanking[] {
  return league.teams.map(team=>({
    team:team.id,name:team.name,group:team.group,rank:0,played:0,won:0,drawn:0,lost:0,
    for:0,against:0,difference:0,points:0,sources:[],basis:'played' as RulingBasis,
  }));
}

function add(row: OfficialRanking, own: number, opposing: number, fixture: string, basis: RulingBasis): void {
  row.played += 1;
  row.won += Number(own > opposing);
  row.drawn += Number(own === opposing);
  row.lost += Number(own < opposing);
  row.for += own;
  row.against += opposing;
  row.difference = row.for - row.against;
  row.points += points(own,opposing);
  row.sources.push(fixture);
  if (basis === 'ruling') {
    row.basis = 'ruling';
  }
}

export function officialStandings(league: League, matches: Map<string,MatchView>,
  records: NoticeRecord[], uptoMoment?: number): OfficialRanking[] {
  const rulings = effectiveRulings(records,uptoMoment);
  const rows = new Map(emptyRanking(league).map(row=>[row.team,row]));
  for (const fixture of league.fixtures) {
    const view = matches.get(fixture.id);
    if (view?.phase !== 'finished') {
      continue;
    }
    const ruling = rulings.get(fixture.id);
    const home = rows.get(fixture.home)!;
    const away = rows.get(fixture.away)!;
    if (ruling) {
      add(home,ruling.awarded[0],ruling.awarded[1],fixture.id,'ruling');
      add(away,ruling.awarded[1],ruling.awarded[0],fixture.id,'ruling');
    } else {
      add(home,view.score[0],view.score[1],fixture.id,'played');
      add(away,view.score[1],view.score[0],fixture.id,'played');
    }
  }
  const rankings = [...rows.values()];
  rankings.sort((left,right)=>left.group.localeCompare(right.group) || right.points-left.points ||
    right.difference-left.difference || right.for-left.for || left.team.localeCompare(right.team));
  const positions = new Map<string,number>();
  for (const row of rankings) {
    row.rank = (positions.get(row.group) ?? 0) + 1;
    positions.set(row.group,row.rank);
  }
  return rankings;
}

export interface OfficialBoard {
  group: string;
  rows: OfficialRanking[];
  matches: BoardMatch[];
}

export function officialBoard(league: League, matches: Map<string,MatchView>,
  records: NoticeRecord[], group: string, uptoMoment?: number): OfficialBoard {
  if (!league.teams.some(team=>team.group === group)) {
    throw new MatchError('not-found',`group ${group} does not occur in the league`);
  }
  const rulings = effectiveRulings(records,uptoMoment);
  const rows = officialStandings(league,matches,records,uptoMoment).filter(row=>row.group===group);
  const ids = new Set(league.teams.filter(team=>team.group===group).map(team=>team.id));
  const boardMatches: BoardMatch[] = league.fixtures
    .filter(fixture=>ids.has(fixture.home) && ids.has(fixture.away))
    .map(fixture=>{
      const view = matches.get(fixture.id);
      const ruling = rulings.get(fixture.id);
      if (!view) {
        return { fixture:fixture.id,phase:'scheduled' as const,playedScore:null,
          officialScore:null,basis:'scheduled' as const,rulingNotice:null,checksum:null };
      }
      const played = view.phase === 'finished' ? ([...view.score] as [number,number]) : null;
      const official = ruling ? ([...ruling.awarded] as [number,number]) : played;
      return { fixture:fixture.id,phase:view.phase,playedScore:played,
        officialScore:official,basis:ruling ? 'ruling' as const :
          (played ? 'played' as const : 'scheduled' as const),
        rulingNotice:ruling?.noticeFingerprint ?? null,checksum:view.fingerprint };
    });
  return { group,rows,matches:boardMatches };
}

export function standingsSnapshot(league: League, matches: Map<string,MatchView>,
  records: NoticeRecord[], uptoMoment?: number): Buffer {
  const rows = officialStandings(league,matches,records,uptoMoment).map(row=>({
    group:row.group,team:row.team,rank:row.rank,played:row.played,won:row.won,drawn:row.drawn,
    lost:row.lost,for:row.for,against:row.against,difference:row.difference,points:row.points,
    basis:row.basis,sources:row.sources,
  }));
  const rulings = [...effectiveRulings(records,uptoMoment).values()]
    .sort((a,b)=>a.fixture.localeCompare(b.fixture))
    .map(ruling=>({fixture:ruling.fixture,issue:ruling.issue,issuedAt:ruling.issuedAt,
      notice:ruling.noticeFingerprint,awarded:ruling.awarded}));
  return digest(JSON.stringify({rows,rulings}));
}
