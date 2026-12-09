import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { league, packet, second, third } from '../examples/sample.js';
import { decodeNotice, encodeNotice, compileNotice, type DecisionNotice } from '../src/bundle/notice.js';
import { decodeCase, encodeCase } from '../src/bundle/case.js';
import { MatchError } from '../src/bundle/wire.js';
import { audit } from '../src/desk/ledger.js';
import { admitNotices, effectiveRulings, officialBoard, officialStandings, standingsSnapshot } from '../src/competition/rulings.js';
import { openOffice, publish, replay } from '../src/desk/office.js';

function notice(overrides: Partial<DecisionNotice> = {}): DecisionNotice {
  const base: DecisionNotice = { match:'creek-bay',recorder:'field-one',serial:20,issue:1,issuedAt:100,
    status:'approved',scope:'result',reason:'ineligible registration',awarded:[0,3] };
  return { ...base,...overrides };
}

function reports() {
  const report = audit(league,[packet(),packet(second),packet(third)]);
  return new Map(report.matches.map(view=>[view.fixture,view]));
}

test('decision notice binary round trip preserves every field and the digest',()=>{
  const bytes = encodeNotice(notice());
  const decoded = decodeNotice(bytes);
  const { fingerprint,...rest } = decoded;
  assert.deepEqual(rest,notice());
  assert.equal(bytes.subarray(-32).toString('hex'),fingerprint);
  assert.deepEqual(encodeNotice(notice()),bytes);
  const noReasonNotice = notice();
  delete noReasonNotice.reason;
  const withoutReason = encodeNotice(noReasonNotice);
  assert.equal(decodeNotice(withoutReason).reason,undefined);
});

test('notice decoder rejects corruption, truncation and wrong framing',()=>{
  const bytes = encodeNotice(notice());
  for (let length = 0; length < bytes.length; length += 7) {
    assert.throws(()=>decodeNotice(bytes.subarray(0,length)),
      e=>e instanceof MatchError && e.reason==='invalid');
  }
  const damaged = Buffer.from(bytes);
  damaged[20] ^= 4;
  assert.throws(()=>decodeNotice(damaged),/checksum/);
  const badMagic = Buffer.from(bytes);
  badMagic[0] = 0;
  assert.throws(()=>decodeNotice(badMagic),/magic/);
});

test('editable notice validation enforces status, scope and two-team awarded result',()=>{
  assert.throws(()=>compileNotice({ ...notice(),status:'pending' }),/draft or approved/);
  assert.throws(()=>compileNotice({ ...notice(),scope:'discipline' }),/result scope/);
  assert.throws(()=>compileNotice({ ...notice(),awarded:[1] }),/name both teams/);
  assert.throws(()=>compileNotice({ ...notice(),issuedAt:0 }),/issue moment/);
  assert.throws(()=>compileNotice({ ...notice(),match:'bad ref' }),/lower-case/);
});

test('admission rejects wrong-fixture notices and notices for matches that never finished',()=>{
  const matches = reports();
  assert.throws(()=>admitNotices(league,matches,[encodeNotice(notice({ match:'no-such' }))]),
    /unscheduled fixture/);
  assert.throws(()=>admitNotices(league,matches,[encodeNotice(notice({ recorder:'field-two' }))]),
    /no authority/);
  const partial = audit(league,[packet(),packet(second)]);
  const open = new Map(partial.matches.map(view=>[view.fixture,view]));
  assert.throws(()=>admitNotices(league,open,[encodeNotice(notice({ match:'bay-pine' }))]),
    /never finished/);
});

test('draft notices never change the official points while approved rulings do',()=>{
  const matches = reports();
  const draft = admitNotices(league,matches,[encodeNotice(notice({ status:'draft',issue:1 }))]);
  assert.equal(draft.notices[0].effective,false);
  assert.deepEqual(effectiveRulings(draft.notices).size,0);
  const draftTable = officialStandings(league,matches,draft.notices);
  assert.deepEqual(draftTable.map(r=>[r.team,r.points]),
    [['creek',4],['pine',4],['bay',0]]);
  const approved = admitNotices(league,matches,[encodeNotice(notice())]);
  const table = officialStandings(league,matches,approved.notices);
  const creek = table.find(r=>r.team==='creek')!;
  const bay = table.find(r=>r.team==='bay')!;
  assert.equal(creek.points,1);
  assert.equal(creek.basis,'ruling');
  assert.equal(bay.points,3);
  assert.deepEqual(creek.sources,['creek-bay','pine-creek']);
});

test('arrival order cannot decide the ruling: highest approved issue wins even if received first',()=>{
  const matches = reports();
  const later = notice({ issue:3,issuedAt:300,serial:22,awarded:[0,3] });
  const earlierApproved = notice({ issue:2,issuedAt:200,serial:21,awarded:[3,0] });
  const admitted = admitNotices(league,matches,
    [encodeNotice(later),encodeNotice(earlierApproved),encodeNotice(notice({ status:'draft',issue:1,issuedAt:100 }))]);
  const ruling = effectiveRulings(admitted.notices).get('creek-bay')!;
  assert.equal(ruling.issue,3);
  assert.deepEqual(ruling.awarded,[0,3]);
  assert.deepEqual(admitted.notices.map(n=>[n.issue,n.outcome,n.effective]),
    [[1,'draft',false],[2,'superseded',false],[3,'active',true]]);
});

test('competing distinct notices with the same issue number, or equal moments, are conflicts',()=>{
  const matches = reports();
  const a = encodeNotice(notice({ serial:30,awarded:[0,3] }));
  const b = encodeNotice(notice({ serial:31,awarded:[1,1] }));
  assert.throws(()=>admitNotices(league,matches,[a,b]),/competing notices sharing issue 1/);
  const sameMoment = encodeNotice(notice({ issue:2,serial:32,issuedAt:100 }));
  assert.throws(()=>admitNotices(league,matches,[a,sameMoment]),/distinct issue moments/);
});

test('identical notice bytes are idempotent duplicates',()=>{
  const matches = reports();
  const bytes = encodeNotice(notice());
  const admitted = admitNotices(league,matches,[bytes,bytes,bytes]);
  assert.equal(admitted.admitted,1);
  assert.equal(admitted.duplicates,2);
});

test('a ruling always adjusts both teams and keeps played evidence visible',()=>{
  const matches = reports();
  const admitted = admitNotices(league,matches,[encodeNotice(notice())]);
  const board = officialBoard(league,matches,admitted.notices,'a');
  const row = board.matches.find(m=>m.fixture==='creek-bay')!;
  assert.deepEqual(row.playedScore,[2,1]);
  assert.deepEqual(row.officialScore,[0,3]);
  assert.equal(row.basis,'ruling');
  const totals = board.rows.map(r=>[r.team,r.played,r.for,r.against,r.points]);
  assert.deepEqual(totals,[
    ['pine',2,1,0,4],
    ['bay',2,3,1,3],
    ['creek',2,0,3,1],
  ]);
});

test('replay before the approval moment restores the earlier table and snapshot',()=>{
  const matches = reports();
  const leagueView = league;
  const report = audit(league,[packet(),packet(second),packet(third)]);
  const state = openOffice(leagueView,matches,report.fingerprint,
    decodeCase(encodeCase({ archiveFingerprint:report.fingerprint,notices:[],publications:[] })));
  const admitted = admitNotices(league,matches,[
    encodeNotice(notice({ status:'draft',issue:1,issuedAt:100 })),
    encodeNotice(notice({ issue:2,issuedAt:200 })),
  ]);
  const withNotices = { ...state,admission:admitted };
  const before = replay(withNotices,'a',150);
  assert.deepEqual(before.rows.map(r=>[r.team,r.points]),[['creek',4],['pine',4],['bay',0]]);
  assert.equal(before.snapshotMatches,true);
  const after = replay(withNotices,'a',200);
  assert.equal(after.rows.find(r=>r.team==='creek')!.points,1);
  const published = publish(withNotices,150,'downloaded-board');
  const replayed = replay({ ...withNotices,caseFile:published.file },'a','downloaded-board');
  assert.equal(replayed.snapshotMatches,true);
  assert.equal(replayed.moment,150);
  assert.equal(standingsSnapshot(league,matches,admitted.notices,150).toString('hex'),
    published.publication.snapshot);
});

async function workspace(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(),'pitch-office-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const paths = Object.fromEntries(
    ['schedule','first','second','third','archive','casefile','note','notice'].map(n=>[n,join(folder,n)]));
  await writeFile(paths.schedule,JSON.stringify(league));
  await writeFile(paths.first,packet());
  await writeFile(paths.second,packet(second));
  await writeFile(paths.third,packet(third));
  return { folder,...paths } as Record<string,string>;
}

function cli(args: string[], status = 0) {
  const run = spawnSync(process.execPath,['dist/src/main.js',...args],{encoding:'utf8',timeout:7000});
  if (run.error) {
    throw run.error;
  }
  assert.equal(run.status,status,run.stdout+'\n'+run.stderr);
  return JSON.parse(status>=1 ? run.stderr : run.stdout);
}

test('CLI: corrupt or wrong-fixture notices fail closed and leave the prior case file untouched',async t=>{
  const f = await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second,f.third]);
  const good = encodeNotice(notice());
  await writeFile(f.notice,good);
  const created = cli(['case',f.archive,f.casefile,f.notice]);
  assert.equal(created.admitted,1);
  const saved = await readFile(f.casefile);
  const truncated = join(f.folder,'truncated-notice');
  await writeFile(truncated,good.subarray(0,-5));
  const failed = cli(['case',f.archive,f.casefile,truncated],1);
  assert.equal(failed.reason,'invalid');
  assert.match(failed.error,/checksum|declared size|truncated/);
  assert.deepEqual(await readFile(f.casefile),saved);
  const wrongTarget = encodeNotice(notice({ match:'pine-creek' }));
  const wrongPath = join(f.folder,'wrong');
  await writeFile(wrongPath,wrongTarget);
  assert.match(cli(['case',f.archive,f.casefile,wrongPath],1).error,/unscheduled fixture|no authority/);
  assert.deepEqual(await readFile(f.casefile),saved);
});

test('CLI: official board, raw table and discipline each keep their own basis',async t=>{
  const f = await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second,f.third]);
  await writeFile(f.note,JSON.stringify(notice()));
  cli(['pack-notice',f.note,f.notice]);
  cli(['case',f.archive,f.casefile,f.notice]);
  const board = cli(['board',f.archive,f.casefile,'a']);
  assert.equal(board.rows.find((r:{team:string})=>r.team==='creek').basis,'ruling');
  assert.equal(board.rows.find((r:{team:string})=>r.team==='creek').points,1);
  assert.equal(board.rows.find((r:{team:string})=>r.team==='bay').points,3);
  const raw = cli(['group',f.archive,'a']);
  assert.deepEqual(raw.matches.find((m:{fixture:string})=>m.fixture==='creek-bay').score,[2,1]);
  assert.equal(raw.rows.find((r:{team:string})=>r.team==='creek').points,4);
  const disciplineRecord = cli(['discipline',f.archive,'a']);
  const bay = disciplineRecord.records.find((r:{player:string})=>r.player==='bay-2');
  assert.equal(bay.warnings.length,2);
  assert.equal(bay.dismissals.length,1);
});

test('CLI: reversed draft and approved notices resolve by issue and replay restores published tables',async t=>{
  const f = await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second,f.third]);
  const draftFile = join(f.folder,'draft');
  const approvedFile = join(f.folder,'approved');
  await writeFile(draftFile,JSON.stringify(notice({ status:'draft',issue:1,issuedAt:100,serial:40 })));
  await writeFile(approvedFile,JSON.stringify(notice({ issue:2,issuedAt:200,serial:41 })));
  cli(['pack-notice',approvedFile,approvedFile+'.bin']);
  cli(['pack-notice',draftFile,draftFile+'.bin']);
  cli(['case',f.archive,f.casefile,approvedFile+'.bin',draftFile+'.bin']);
  const listing = cli(['notices',f.archive,f.casefile]);
  assert.deepEqual(listing.notices.map((n:{status:string;effective:boolean})=>[n.status,n.effective]),
    [['draft',false],['approved',true]]);
  cli(['publish',f.archive,f.casefile,'150','first-download']);
  const laterDraft = join(f.folder,'draft2');
  await writeFile(laterDraft,JSON.stringify(notice({ status:'draft',issue:3,issuedAt:250,serial:42 })));
  cli(['pack-notice',laterDraft,laterDraft+'.bin']);
  cli(['case',f.archive,f.casefile,laterDraft+'.bin']);
  const old = cli(['replay',f.archive,f.casefile,'a','first-download']);
  assert.equal(old.snapshotMatches,true);
  assert.equal(old.rows.find((r:{team:string})=>r.team==='creek').points,4);
  assert.throws(()=>cli(['replay',f.archive,f.casefile,'a','missing-label']),/not recorded/);
  const publications = cli(['publications',f.archive,f.casefile]);
  assert.equal(publications.publications[0].verified,true);
  assert.equal(publications.publications[0].moment,150);
});

test('CLI: an empty case file can be created and later opened, and stored corruption is detected',async t=>{
  const f = await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second,f.third]);
  const created = cli(['case',f.archive,f.casefile]);
  assert.equal(created.admitted,0);
  assert.deepEqual(cli(['notices',f.archive,f.casefile]).notices,[]);
  const good = encodeNotice(notice());
  await writeFile(f.notice,good);
  cli(['case',f.archive,f.casefile,f.notice]);
  assert.equal(cli(['notices',f.archive,f.casefile]).notices.length,1);
  const stored = await readFile(f.casefile);
  const damaged = Buffer.from(stored);
  const noticeOffset = 12 + 4;
  damaged[noticeOffset+10] ^= 7;
  await writeFile(f.casefile,damaged);
  assert.equal(cli(['notices',f.archive,f.casefile],1).reason,'invalid');
});

test('CLI: case files are bound to their archive and publication moments are monotonic',async t=>{
  const f = await workspace(t);
  cli(['archive',f.schedule,f.archive,f.first,f.second,f.third]);
  await writeFile(f.note,JSON.stringify(notice()));
  cli(['pack-notice',f.note,f.notice]);
  cli(['case',f.archive,f.casefile,f.notice]);
  cli(['publish',f.archive,f.casefile,'300','one']);
  assert.match(cli(['publish',f.archive,f.casefile,'300','two'],1).error,/strictly increase/);
  assert.match(cli(['publish',f.archive,f.casefile,'400','one'],1).error,/already exists/);
  const other = await mkdtemp(join(tmpdir(),'pitch-other-'));
  t.after(()=>rm(other,{recursive:true,force:true}));
  const otherArchive = join(other,'archive');
  const shifted = structuredClone(league);
  shifted.title = '不同试赛';
  const schedulePath = join(other,'schedule');
  await writeFile(schedulePath,JSON.stringify(shifted));
  cli(['archive',schedulePath,otherArchive,f.first,f.second,f.third]);
  assert.equal(cli(['board',otherArchive,f.casefile,'a'],1).reason,'conflict');
});
