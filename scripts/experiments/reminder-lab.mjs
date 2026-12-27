// Opt-in model integration experiment. No channel adapter, user state store, or external delivery.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";

const args = process.argv.slice(2);
const live = args.length === 1 && args[0] === "--live";
if (!live && !(args.length === 1 && args[0] === "--self-test")) {
  console.log("先 npm run build。--live 使用已配置的 Codex 模型，每行是一条消息，只写临时库和本地收件箱。--self-test 不联网。");
  process.exit(args.length ? 1 : 0);
}

// The synthetic clock cases in selfTest never enter the live conversation or tool inputs.
const dir = mkdtempSync(join(tmpdir(), "chat-codex-reminder-lab-"));
const file = join(dir, "lab.sqlite");
const DAY = 86_400_000;
const OFFSET = 8 * 3_600_000; // Laboratory scope: modern Beijing wall times only.
const local = ms => new Date(ms + OFFSET).toISOString().slice(0, 19);
const clock = () => Date.now();
const schema = {
  action: { type: "string", enum: ["create", "replace", "cancel", "list"] },
  id: { type: "integer", description: "Existing reminder id for replace or cancel. Otherwise 0." },
  text: { type: "string", description: "What to tell the user, in their language. Empty for cancel/list." },
  kind: { type: "string", enum: ["after", "once", "weekly", "none"] },
  seconds: { type: "integer", description: "For after only: elapsed seconds since user input. Otherwise 0." },
  date: { type: "string", description: "For once only: Beijing calendar date YYYY-MM-DD. Otherwise empty." },
  time: { type: "string", description: "For once or weekly: Beijing HH:mm in 24h time. Otherwise empty." },
  days: { type: "array", items: { type: "integer" }, description: "For weekly only: ISO weekdays, Monday 1 to Sunday 7. Otherwise empty." },
};
const tool = {
  type: "function", name: "manage_reminder",
  description: "Manage personal reminders in this local experiment. Use the conversation to infer intent and references. Replace requires the full new rule. Query if unsure which item. No scheduling on incomplete details, discussion, quotes or negation. Ask for clarification instead.",
  inputSchema: { type: "object", properties: schema, required: Object.keys(schema), additionalProperties: false },
};

function check(ok) {
  if (!ok) throw new Error("invalid");
}

function nextDue(a, anchor) {
  check(typeof a.text === "string" && a.text.trim() && a.text.length <= 256 && !/[\x00-\x1f]/.test(a.text));
  check(Array.isArray(a.days) && Number.isSafeInteger(a.seconds));
  if (a.kind === "after") {
    check(a.seconds > 0 && a.seconds <= 366 * 86400 && !a.days.length && a.date === "" && a.time === "");
    return anchor + 1000 * a.seconds;
  }
  check(a.seconds === 0 && typeof a.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(a.time));
  if (a.kind === "once") {
    check(!a.days.length && typeof a.date === "string" && /^\d{4}-\d\d-\d\d$/.test(a.date));
    const due = Date.parse(a.date + "T" + a.time + ":00+08:00");
    check(Number.isFinite(due) && due > anchor && local(due).slice(0, 10) === a.date);
    return due;
  }
  check(a.kind === "weekly" && a.date === "" && a.days.length && a.days.length <= 7);
  check(a.days.every(d => Number.isInteger(d) && d >= 1 && d <= 7));
  const today = Date.parse(local(anchor).slice(0, 10) + "T" + a.time + ":00+08:00");
  for (let d = 0; d <= 7; d++) {
    const due = today + d * DAY;
    if (due > anchor && a.days.includes(new Date(due + OFFSET).getUTCDay() || 7)) return due;
  }
  throw new Error("invalid weekday");
}

function open() {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, rule TEXT NOT NULL, due INTEGER NOT NULL, rev INTEGER NOT NULL, active INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS inbox(id INTEGER, due INTEGER, body TEXT, fired INTEGER, PRIMARY KEY(id,due))");
  return db;
}
function transaction(db, f) {
  db.exec("BEGIN IMMEDIATE");
  try { const x = f(); db.exec("COMMIT"); return x; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}
function list(db) {
  return db.prepare("SELECT id, rule, due, rev FROM jobs WHERE active=1 ORDER BY due").all()
    .map(row => ({ id:row.id, next:local(row.due), rev:row.rev, ...JSON.parse(row.rule) }));
}
function apply(db, a, anchor) {
  check(a && typeof a === "object" && Object.keys(a).length === Object.keys(schema).length);
  check(Object.keys(a).every(k => Object.hasOwn(schema,k)) && schema.action.enum.includes(a.action));
  check(Number.isSafeInteger(a.id) && (["cancel","replace"].includes(a.action) ? a.id > 0 : a.id === 0));
  if (a.action === "cancel" || a.action === "list") {
    check(a.kind === "none" && a.seconds === 0 && a.time === "" && a.date === "" &&
      a.text === "" && Array.isArray(a.days) && !a.days.length);
  }
  if (a.action === "list") return list(db);
  return transaction(db, () => {
    if (a.action === "cancel") {
      check(db.prepare("UPDATE jobs SET active=0,rev=rev+1 WHERE id=? AND active=1").run(a.id).changes === 1);
      return { cancelled:a.id };
    }
    const due = nextDue(a, anchor);
    const { action, id, ...rule } = a;
    const json = JSON.stringify(rule);
    let key = id;
    if (action === "create") {
      key = db.prepare("INSERT INTO jobs(rule,due,rev,active) VALUES (?,?,1,1)").run(json,due).lastInsertRowid;
    } else {
      check(db.prepare("UPDATE jobs SET rule=?,due=?,rev=rev+1 WHERE id=? AND active=1").run(json,due,id).changes === 1);
    }
    return list(db).find(j => j.id === key);
  });
}
function tick(db, now) {
  const rows = db.prepare("SELECT id,due,rule FROM jobs WHERE active=1 AND due<=?").all(now);
  if (!rows.length) return [];
  return transaction(db, () => {
    const fired = [];
    for (const row of rows) {
      const rule = JSON.parse(row.rule);
      const repeat = rule.kind === "weekly";
      const updated = db.prepare("UPDATE jobs SET active=?,due=? WHERE id=? AND active=1 AND due=? AND rule=?")
        .run(repeat ? 1 : 0,repeat ? nextDue(rule, now) : row.due,row.id,row.due,row.rule);
      if (!updated.changes) continue;
      db.prepare("INSERT INTO inbox VALUES (?,?,?,?)").run(row.id,row.due,rule.text,now);
      fired.push({ id:row.id, text:rule.text, lateMs:now-row.due });
    }
    return fired;
  });
}

function selfTest() {
  const now = Date.parse("2026-12-14T14:20:00+08:00");
  const one = {action:"create",id:0,kind:"after",text:"test",seconds:180,date:"",time:"",days:[]};
  const weekly = {...one,kind:"weekly",seconds:0,time:"17:45",days:[2]};
  let db = open();
  assert.equal(apply(db,one,now).next,"2026-12-14T14:23:00");
  assert.equal(apply(db,weekly,now).next,"2026-12-15T17:45:00");
  assert.throws(()=>apply(db,{...one,recipient:"other"},now));
  assert.throws(()=>apply(db,{...weekly,kind:"once",date:"2027-02-30",days:[]},now));
  assert.throws(()=>apply(db,{...one,seconds:-1},now));
  db.close();
  db = open();
  try {
    assert.equal(tick(db,now+179999).length,0);
    assert.equal(tick(db,now+180000).length,1);
    assert.equal(tick(db,now+180000).length,0);
    apply(db,{...weekly,action:"replace",id:2,time:"13:40"},now);
    assert.equal(tick(db,Date.parse("2026-12-15T13:40:00+08:00")).length,1);
    assert.equal(list(db)[0].next,"2026-12-22T13:40:00");
    const cancel = { ...one, action:"cancel", id:2, seconds:0, text:"", kind:"none" };
    assert.throws(() => apply(db, {...cancel, id:99}, now));
    apply(db,cancel,now);
    assert.deepEqual(list(db),[]);
    console.log("OK · calendar, validation, reopen, update, weekly recurrence, cancellation and duplicate wake");
  } finally { db.close(); }
}

async function run() {
  const { AppServerRpcClient } = await import("../../dist/src/codex/app-server/rpc-client.js");
  process.chdir(dir);
  const db=open();
  let timer, lines;
  function wake() {
    clearTimeout(timer);
    for(const row of tick(db,clock())) console.log("LOCAL_INBOX",JSON.stringify(row));
    const { due } = db.prepare("SELECT min(due) AS due FROM jobs WHERE active=1").get();
    if (due !== null) timer=setTimeout(wake,Math.max(1,Math.min(due-clock(),60_000)));
  }
  let thread, turn, ended, changed, anchor, response;
  const seen=new Map();
  const rpc=new AppServerRpcClient({
    codexBin:"codex", requestTimeoutMs:30000,
    onFatalError:()=>{ ended="failed"; },
    onNotification:({method,params:p})=>{
      if (!thread || p?.threadId!==thread) return;
      if (method==="turn/started") turn=p.turn.id;
      if (method==="item/completed" && p.turnId===turn && p.item.type==="agentMessage") response=p.item.text;
      if (method==="turn/completed" && p.turn.id===turn) ended=p.turn.status;
    },
    onServerRequest:({id,method,params:p})=>{
      if (!turn || ended || method!=="item/tool/call" || p?.tool!==tool.name || p.threadId!==thread ||
          p.turnId!==turn || p.namespace!=null || !p.callId) {
        rpc.writeMessage({id,error:{code:-32601,message:"Unsupported"}});return;
      }
      if (seen.has(p.callId)) { rpc.writeMessage({id,result:seen.get(p.callId)});return; }
      let result;
      try {
        const a=p.arguments;
        check(!changed || a.action==="list");
        const record=apply(db,a,anchor);
        if(a.action!=="list") {
          changed=true;
          // A failed wake must not undo or misreport a committed operation.
          queueMicrotask(wake);
        }
        console.log("TOOL",a.action,JSON.stringify(record));
        result={success:true,contentItems:[{type:"inputText",text:JSON.stringify(record)}]};
      } catch {
        result={success:false,contentItems:[{type:"inputText",text:"Invalid or ambiguous. Ask the user. No change."}]};
      }
      seen.set(p.callId,result);
      rpc.writeMessage({id,result});
    },
  });
  try {
    await rpc.start();
    const start=await rpc.request("thread/start",{
      cwd:dir,ephemeral:true,isolatedDynamicTools:true,dynamicTools:[tool],environments:[],
      approvalPolicy:"never",sandbox:"read-only",
      baseInstructions:"你是中文日程助手。根据用户本轮真实意图及对话上下文工作。实验只支持本人提醒，不可调用其他服务。",
      developerInstructions:"只有明确要求创建、修改、取消或查看提醒才用工具。时间不清楚时只问缺的条件，不能擅定。翻译、讨论与转述不应建任务。参考时间会随消息提供。可以查询后写入，每轮最多一次变更。以工具结果为准，不得虚构已保存。用一句话回答。",
    });
    check(start.isolatedDynamicTools===true && start.thread.ephemeral===true);
    thread=start.thread.id;
    console.log("LOCAL_DB",file);
    console.log("只在本进程打开时轮询，按 Ctrl+D 退出。文本将交给本机配置的模型，勿输入隐私数据。");
    lines=createInterface({input:process.stdin,crlfDelay:Infinity});
    for await (const line of lines) {
      if(!line.trim())continue;
      anchor=clock();turn=undefined;ended=undefined;response=undefined;changed=false;seen.clear();
      const user="参考北京时间 "+local(anchor)+"，星期"+(new Date(anchor+OFFSET).getUTCDay()||7)+"。用户原话\n"+line;
      const result=await rpc.request("turn/start",{threadId:thread,input:[{type:"text",text:user,text_elements:[]}],effort:"low"});
      turn=result.turn.id;
      for(let i=0;!ended && i<900;i++)await wait(100);
      check(ended==="completed");
      console.log("MODEL",JSON.stringify(response??""));
      console.log("ACTIVE",JSON.stringify(list(db)));
    }
    wake();
  }finally{
    clearTimeout(timer);lines?.close();await rpc.stop();db.close();
  }
}
if(live)await run();
else selfTest();
