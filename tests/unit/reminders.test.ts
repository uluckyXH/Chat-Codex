import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { nextTime, readRule, localTime } from "../../src/reminders/calendar.js";
import { ReminderStore, type Job } from "../../src/reminders/store.js";

const anchor = Date.parse("2026-12-14T14:20:00+08:00");
const zone = "Asia/Shanghai";
const task = (): Job => ({
  id:"job",revision:1,status:"active",instruction:"填工时",zone,updated:anchor,
  rule:{kind:"once",at:anchor},next:anchor,
  destination:{channelId:"wx",accountId:"bot",conversationId:"peer",routeKey:"wx:bot:direct:peer",kind:"direct",actor:"peer",pairing:"a",login:"b"},
});

test("timer math uses elapsed time and calendar days in the creator's time zone", () => {
  const when = (a: Record<string,unknown>) => localTime(nextTime(readRule(a,anchor,zone),zone,anchor)!,zone);
  assert.equal(when({kind:"after",seconds:180}),"2026-12-14T14:23:00");
  assert.equal(when({kind:"after",seconds:9000}),"2026-12-14T16:50:00");
  assert.equal(when({kind:"weekly",days:[2],time:"17:45"}),"2026-12-15T17:45:00");
  assert.equal(when({kind:"once",date:"2026-12-15",time:"08:50"}),"2026-12-15T08:50:00");
  assert.equal(when({kind:"daily",time:"12:15"}),"2026-12-15T12:15:00");
  assert.equal(when({kind:"yearly",month:2,day:29,time:"12:00",missing:"skip"}),"2028-02-29T12:00:00");
  const last = readRule({kind:"monthly",day:31,missing:"last",time:"09:00"},anchor,zone);
  assert.equal(localTime(nextTime(last,zone,Date.parse("2027-02-01T00:00Z"))!,zone),"2027-02-28T09:00:00");
  assert.throws(() => when({kind:"weekly",days:[0],time:"10:00"}));
  assert.throws(() => when({kind:"once",date:"2027-02-29",time:"10:00"}));
  assert.throws(() => when({kind:"interval",seconds:10}));
  assert.throws(() => when({kind:"monthly",day:31,time:"09:00"}));
});

test("DST gap advances to first valid minute and a fold does not fire twice", () => {
  const ny = "America/New_York";
  assert.equal(new Date(nextTime({kind:"calendar",time:"02:30"},ny,Date.parse("2027-03-14T05:00Z"))!).toISOString(),"2027-03-14T07:00:00.000Z");
  const r = {kind:"calendar" as const,time:"01:30"};
  const a = nextTime(r,ny,Date.parse("2027-11-07T04:00Z"))!;
  assert.equal(new Date(a).toISOString(),"2027-11-07T05:30:00.000Z");
  assert.equal(new Date(nextTime(r,ny,a)!).toISOString(),"2027-11-08T06:30:00.000Z");
});

test("a job survives reopen, has one owner per run and interrupted execution isn't repeated", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"schedule-store-"));
  const file = path.join(dir,"reminders.sqlite");
  const create = new ReminderStore(file);
  create.save(task());
  create.close();
  const a = new ReminderStore(file), b = new ReminderStore(file);
  t.after(() => { a.close(); b.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal(a.claim(anchor-1),undefined);
  const run = a.claim(anchor)!;
  assert.equal(run.state,"running");
  assert.equal(b.claim(anchor),undefined);
  assert.equal(b.claim(anchor+120001),undefined);
  assert.equal(b.run(run.id)?.state,"unknown");
  assert.equal(a.update({...run,state:"ready"},"running",anchor),false);
  assert.equal(a.recent("job").length,1);
});

test("cancellation, confirmed pages and restart are independent of execution", () => {
  const db=new ReminderStore(":memory:");
  try {
    db.save(task());
    const r=db.claim(anchor)!;
    db.update({...r,state:"ready",pages:["one","two"],page:1,receipts:["ok"]},"running",anchor);
    const send=db.claim(anchor)!;
    assert.equal(send.state,"sending");
    assert.equal(send.page,1);
    assert.equal(db.claim(anchor+1),undefined);
    db.cancelOpen("job");
    assert.equal(db.renew(send,anchor+2),false);
    assert.equal(db.update({...send,state:"sent"},"sending"),false);
    assert.equal(db.run(r.id)?.state,"cancelled");
  } finally {db.close();}
});

test("recurrence skips missed slots, stays anchored and records a non-overlap", () => {
  const db=new ReminderStore(":memory:");
  try {
    db.save({...task(),rule:{kind:"interval",first:anchor,period:3600000}});
    const when=anchor+3*3600000;
    assert.equal(db.claim(when),undefined);
    assert.equal(db.recent("job")[0]?.state,"missed");
    assert.equal(db.get("job")?.next,when+3600000);
    const r=db.claim(when+3600000)!;
    db.renew(r,when+2*3600000-1);
    assert.equal(db.claim(when+2*3600000),undefined);
    assert.match(db.recent("job")[0]!.note!,/上次/);
    assert.equal(db.get("job")?.next,when+3*3600000);
  } finally {db.close();}
});
