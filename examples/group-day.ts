import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { league, packet, second, starting } from './sample.js';

const folder=await mkdtemp(join(tmpdir(),'pitch-day-'));
const paths=Object.fromEntries(['schedule','first','second','partial','broken','archive','report',
  'draftNote','approvedNote','case'].map(x=>[x,join(folder,x)]));
function run(args:string[],expected=0) {
  const result=spawnSync(process.execPath,['dist/src/main.js',...args],{encoding:'utf8',timeout:8000});
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status,expected,result.stdout+'\n'+result.stderr);
  return JSON.parse(result.status===1 ? result.stderr : result.stdout);
}

try {
  await writeFile(paths.schedule,JSON.stringify(league));
  await writeFile(paths.first,packet());
  await writeFile(paths.second,packet(second));
  await writeFile(paths.partial,packet(starting()));
  await writeFile(paths.broken,packet().subarray(0,-1));
  run(['archive',paths.schedule,paths.archive,paths.broken],1);
  run(['archive',paths.schedule,paths.archive,paths.first,paths.second]);
  run(['review',paths.archive,paths.report]);
  const saved=JSON.parse(await readFile(paths.report,'utf8'));
  const approved=run(['check',paths.archive,paths.report]);
  const replay=run(['score-at',paths.archive,'creek-bay','481']);
  assert.deepEqual(replay.score,[2,1]);
  assert.equal(approved.matches,true);
  assert.deepEqual(saved.standings.map((row:{team:string;points:number})=>[row.team,row.points]),
    [['creek',4],['pine',1],['bay',0]]);
  assert.equal(saved.coverage[0].allFinal,false);
  const proof=run(['bench',paths.archive,'creek']);
  assert.equal(proof.fixtures[0].exchanges[0].into,'creek-4');

  // Post-match eligibility case: the pitch log stays authoritative for what happened,
  // while only the approved office notice changes the official table.
  const draft={match:'creek-bay',recorder:'field-one',serial:90,issue:1,issuedAt:100,
    status:'draft',scope:'result',reason:'eligibility under review',awarded:[0,3]};
  const decision={match:'creek-bay',recorder:'field-one',serial:91,issue:2,issuedAt:200,
    status:'approved',scope:'result',reason:'ineligible registration confirmed',awarded:[0,3]};
  await writeFile(paths.draftNote,JSON.stringify(draft));
  await writeFile(paths.approvedNote,JSON.stringify(decision));
  run(['pack-notice',paths.draftNote,paths.draftNote+'.bin']);
  run(['pack-notice',paths.approvedNote,paths.approvedNote+'.bin']);
  run(['case',paths.archive,paths.case,paths.approvedNote+'.bin',paths.draftNote+'.bin']);
  const board=run(['board',paths.archive,paths.case,'a']);
  const creek=board.rows.find((row:{team:string})=>row.team==='creek');
  const bay=board.rows.find((row:{team:string})=>row.team==='bay');
  assert.equal(creek.basis,'ruling');
  assert.equal(creek.points,1);
  assert.equal(bay.points,3);
  const fixtureBoard=board.matches.find((row:{fixture:string})=>row.fixture==='creek-bay');
  assert.deepEqual(fixtureBoard.playedScore,[2,1]);
  assert.deepEqual(fixtureBoard.officialScore,[0,3]);
  run(['publish',paths.archive,paths.case,'150','downloaded-board']);
  const oldBoard=run(['replay',paths.archive,paths.case,'a','downloaded-board']);
  assert.equal(oldBoard.snapshotMatches,true);
  assert.equal(oldBoard.rows.find((row:{team:string})=>row.team==='creek').points,4);
  const discipline=run(['discipline',paths.archive,'a']);
  assert.equal(discipline.records[0].dismissals[0].cause,'second-yellow');
  console.log(JSON.stringify({ validation:approved.matches,score:replay.score,leader:saved.standings[0].team,
    stillScheduled:saved.coverage[0].pending,
    officialLeader:board.rows[0].team,replayedLeader:oldBoard.rows[0].team,
    disciplineKept:discipline.records[0].player }));
} finally {
  await rm(folder,{recursive:true,force:true});
}
