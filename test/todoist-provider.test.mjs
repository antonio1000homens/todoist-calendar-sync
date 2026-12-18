import assert from "node:assert/strict";
import test from "node:test";
import { Todoist, withTodoistInventoryScope } from "../dist/providers.js";

test("exact Todoist v1 reads normalize checked and preserve active-only 404", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let response = { id: "task-1", content: "fixture", checked: false, completed_at: null, is_deleted: false };
  globalThis.fetch = async url => {
    assert.equal(url, "https://api.todoist.com/api/v1/tasks/task-1");
    return response ? Response.json(response) : new Response("Not found", { status: 404 });
  };
  const todoist = new Todoist("v1-schema-test");
  assert.equal((await todoist.getTask("task-1")).is_completed, false);
  response = { ...response, checked: true, completed_at: "2026-09-17T08:08:17.598Z" };
  assert.equal((await todoist.getTask("task-1")).is_completed, true);
  response = { ...response, is_completed: false };
  await assert.rejects(todoist.getTask("task-1"), /conflicting completion fields/);
  response = null;
  await assert.rejects(todoist.getTask("task-1"), { status: 404 });
});

test("Todoist completion rereads the exact task and issues one idempotent close command",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(url.endsWith("/tasks/task-1"))return Response.json({id:"task-1",content:"Disposable recurrence",is_completed:false,
      due:{date:"2099-01-01",string:"every day",is_recurring:true}});
    if(url.endsWith("/sync")){
      const form=new URLSearchParams(init.body);
      const commands=JSON.parse(form.get("commands"));
      assert.equal(commands.length,1);
      assert.equal(commands[0].type,"item_close");
      assert.deepEqual(commands[0].args,{id:"task-1"});
      return Response.json({sync_status:{[commands[0].uuid]:"ok"}});
    }
    throw new Error(`Unexpected Todoist request: ${init.method||"GET"} ${url}`);
  };
  try{
    const todoist=new Todoist("test-token");
    assert.equal(await todoist.completeTask("task-1", "2099-01-01"), "completed");
    assert.equal(calls.length,2);
    assert.equal(calls[0].init.method||"GET","GET");
    assert.equal(calls[1].init.method,"POST");
  }finally{globalThis.fetch=originalFetch;}
});

test("Calendar task creation recovers the same Todoist task after a committed command response is lost",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  let loseFirstResponse=true;
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    if(url.endsWith("/sync")){
      const form=new URLSearchParams(init.body);
      const commands=JSON.parse(form.get("commands"));
      assert.equal(commands.length,1);
      assert.equal(commands[0].type,"item_add");
      assert.equal(commands[0].args.project_id,"project-1");
      assert.equal(commands[0].args.content,"Calendar fixture");
      assert.equal(commands[0].args.due.date,"2099-03-04T09:30:00Z");
      if(loseFirstResponse){
        loseFirstResponse=false;
        throw new TypeError("simulated lost response after Todoist committed item_add");
      }
      return Response.json({sync_status:{[commands[0].uuid]:"ok"},
        temp_id_mapping:{[commands[0].temp_id]:"task-created"}});
    }
    if(url.endsWith("/tasks/task-created"))
      return Response.json({id:"task-created",project_id:"project-1",content:"Calendar fixture",is_completed:false});
    throw new Error(`Unexpected Todoist request: ${url}`);
  };
  try{
    const todoist=new Todoist("test-token");
    const task={content:"Calendar fixture",project_id:"project-1",due:{datetime:"2099-03-04T09:30:00Z"}};
    await assert.rejects(todoist.upsertTask(task,undefined,["instance-id","calendar-master-id"]),/simulated lost response/);
    const recovered=await todoist.upsertTask(task,undefined,["instance-id","calendar-master-id"]);
    assert.equal(recovered.id,"task-created");
    const commands=calls.filter(call=>call.url.endsWith("/sync")).map(call=>JSON.parse(new URLSearchParams(call.init.body).get("commands"))[0]);
    assert.equal(commands.length,2);
    assert.equal(commands[0].uuid,commands[1].uuid,"retry must reuse the Sync command UUID");
    assert.equal(commands[0].temp_id,commands[1].temp_id,"retry must reuse the temporary ID");
    assert.equal(calls.filter(call=>call.url.endsWith("/tasks/task-created")).length,1,"the retry reads back the task mapped to the original temporary ID");
  }finally{globalThis.fetch=originalFetch;}
});

test("Todoist completion does not advance an already completed task again",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    return Response.json({id:"task-2",content:"Already done",is_completed:true,completed_at:"2099-01-01T10:00:00Z"});
  };
  try{
    const todoist=new Todoist("test-token");
    assert.equal(await todoist.completeTask("task-2", "2099-01-01"), "already_completed");
    assert.equal(calls.length,1,"the provider reread is enough to suppress a repeated completion");
  }finally{globalThis.fetch=originalFetch;}
});

test("Todoist reopens the exact task through the native reopen endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  };
  try {
    const todoist = new Todoist("reopen-test-token");
    await todoist.reopenTask("task/with-special-id");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.todoist.com/api/v1/tasks/task%2Fwith-special-id/reopen");
    assert.equal(calls[0].init.method, "POST");
  } finally { globalThis.fetch = originalFetch; }
});

test("Todoist project preflight requires the exact configured project identity",async()=>{
  const originalFetch=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,init={})=>{
    calls.push({url,init});
    return Response.json({id:"project-1",name:"antonio1000homens"});
  };
  try{
    const todoist=new Todoist("test-token");
    assert.deepEqual(await todoist.getProject("project-1"),{id:"project-1",name:"antonio1000homens"});
    assert.match(calls[0].url,/\/projects\/project-1$/);
    await assert.rejects(todoist.getProject("project-2"),/exact configured project/);
  }finally{globalThis.fetch=originalFetch;}
});

test("Todoist read retries honor a 429 retry_after hint within the configured maintenance budget",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    if(calls===1)return Response.json({error:"Too many requests",error_extra:{retry_after:0}}, {status:429});
    return Response.json({results:[{id:"comment-1",content:"fixture"}],next_cursor:null});
  };
  const todoist=new Todoist("test-token",{readRetries:7,maxRetryDelayMs:10_000});
  const comments=await todoist.listProjectComments("project-1",true);
  assert.equal(calls,2);
  assert.equal(comments[0].id,"comment-1");
});

test("Todoist honors Retry-After values beyond the exponential backoff ceiling",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let calls=0,scheduledDelay;
  t.mock.method(globalThis,"setTimeout",(callback,delay)=>{
    scheduledDelay=delay;
    queueMicrotask(callback);
    return 0;
  });
  globalThis.fetch=async()=>{
    calls++;
    if(calls===1)return Response.json({error:"Too many requests",error_extra:{retry_after:131}}, {status:429});
    return Response.json({id:"task-1"});
  };
  const todoist=new Todoist("test-token",{rateLimitRetries:1,maxRetryDelayMs:10_000,honorFullRetryAfter:true});
  assert.equal((await todoist.getTask("task-1")).id,"task-1");
  assert.equal(scheduledDelay,131_000);
  assert.equal(calls,2);
});

test("ordinary Todoist workers do not sleep beyond their inline Retry-After budget",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let calls=0,scheduled=false;
  t.mock.method(globalThis,"setTimeout",()=>{scheduled=true;return 0;});
  globalThis.fetch=async()=>{calls++;return Response.json({error:"Too many requests",error_extra:{retry_after:131}}, {status:429});};
  const todoist=new Todoist("worker-token-510",{rateLimitRetries:1,maxRetryDelayMs:10_000});
  await assert.rejects(()=>todoist.getTask("task-1"),{status:429});
  assert.equal(calls,1);
  assert.equal(scheduled,false);
});

test("Todoist read retries stop at their configured bound when the provider remains rate limited",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    return Response.json({error:"Too many requests",error_extra:{retry_after:0}}, {status:429});
  };
  const todoist=new Todoist("test-token",{readRetries:2,maxRetryDelayMs:10_000});
  await assert.rejects(()=>todoist.listProjectComments("project-1",true),{status:429});
  assert.equal(calls,3,"the initial request plus two configured retries");
});

test("Todoist maintenance retries explicitly rejected 429 comment writes only",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    if(calls===1)return Response.json({error:"Too many requests",error_extra:{retry_after:0}}, {status:429});
    return Response.json({id:"comment-created",content:"sync mapping"});
  };
  const todoist=new Todoist("test-token",{rateLimitRetries:2,maxRetryDelayMs:10_000});
  const comment=await todoist.createProjectComment("project-1","sync mapping");
  assert.equal(calls,2);
  assert.equal(comment.id,"comment-created");

  calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({error:"unavailable"},{status:503});};
  await assert.rejects(()=>todoist.createProjectComment("project-1","sync mapping"),{status:503});
  assert.equal(calls,1,"ambiguous write failures are never replayed");
});

test("Todoist maintenance requests are paced across concurrent callers",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const starts=[];
  globalThis.fetch=async url=>{
    starts.push(Date.now());
    return Response.json({id:String(url).split("/").at(-1)});
  };
  const todoist=new Todoist("shared-maintenance-token-510",{minRequestIntervalMs:25});
  const secondClient=new Todoist("shared-maintenance-token-510");
  await Promise.all([todoist.getTask("task-1"),secondClient.getTask("task-2")]);
  assert.equal(starts.length,2);
  assert.ok(starts[1]-starts[0]>=20,"concurrent migration reads reserve distinct paced slots");
});

test("comparison task evidence deduplicates exact reads and 404 across clients, but fresh reads bypass it", async () => {
  const originalFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async url => {
    reads++;
    return url.endsWith("/missing") ? new Response("missing",{status:404}) : Response.json({id:"live",content:"task"});
  };
  try {
    await withTodoistInventoryScope(async () => {
      const a = new Todoist("528-comparison"), b = new Todoist("528-comparison");
      await Promise.all([a.getTask("live",false),b.getTask("live",false)]);
      assert.equal(reads,1);
      for (const client of [a,b]) await assert.rejects(client.getTask("missing",false),{status:404});
      assert.equal(reads,2);
      await a.getTask("live");
      assert.equal(reads,3);
    });
    await withTodoistInventoryScope(() => new Todoist("528-comparison").getTask("live",false));
    assert.equal(reads,4);
  } finally { globalThis.fetch = originalFetch; }
});

test("fresh project comment verification bypasses scoped write-through after lost response", async () => {
  const originalFetch = globalThis.fetch;
  let reads = 0, content = "old";
  globalThis.fetch = async (url,init={}) => {
    if (url.endsWith("/sync")) return Response.json({});
    if (init.method === "POST") {
      content = "external replacement";
      throw new Error("response lost");
    }
    reads++;
    return Response.json({results:[{id:"comment",project_id:"project",content}],next_cursor:null});
  };
  try {
    await withTodoistInventoryScope(async () => {
      const a = new Todoist("528-lost-comment"), b = new Todoist("528-lost-comment");
      assert.equal((await a.listProjectComments("project"))[0].content,"old");
      await assert.rejects(a.updateComment("comment","new"),/response lost/);
      assert.equal((await b.listProjectComments("project"))[0].content,"external replacement");
      assert.equal(reads,2);
      content = "changed again";
      assert.equal((await a.listProjectComments("project",true))[0].content,"changed again");
      assert.equal(reads,3);
    });
  } finally { globalThis.fetch = originalFetch; }
});
