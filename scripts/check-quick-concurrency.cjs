// Synthetic fixture only. Run in a fresh isolated PostgreSQL 17 database.
const {readFileSync:read}=require("node:fs");
const {randomUUID:uuid}=require("node:crypto");
const {Client}=require("pg");
const assert=require("node:assert/strict");
const client=()=>new Client({host:'127.0.0.1',port:55472,database:'quick_synthetic',user:'postgres',password:'fixture-only',ssl:false,statement_timeout:12000});
const clients=[client(),client(),client()];
const [a,b,c]=clients;
const q=async(db,sql,params=[])=>Object.values((await db.query(sql,params)).rows[0])[0];
const file=(name)=>read("supabase/migration-drafts/"+name+".sql","utf8");
const user=uuid(),other=uuid();
const setup=async()=>{
 await Promise.all(clients.map(x=>x.connect()));
 console.log("PostgreSQL",await q(c,"show server_version"));
 assert.equal(await q(c,"select current_database()"),"quick_synthetic");
 await c.query(read("src/test/fixtures/citationPassBaseline.sql","utf8"));
 const tests=read("src/test/quickCitationGroups.test.ts","utf8");
 const start=tests.indexOf("alter table public.credit_ledger add column");
 assert(start>0);
 await c.query(tests.slice(start,tests.indexOf(String.fromCharCode(96),start)));
 const g=file("20261013100000_citation_request_refund_guards");
 const section=(from,to)=>g.slice(g.indexOf("CREATE OR REPLACE FUNCTION public."+from+"("),g.indexOf("CREATE OR REPLACE FUNCTION public."+to+"("));
 await c.query(section("_citation_canonical_json","begin_citation_request"));
 await c.query(section("refund_credits_for_user","finish_citation_request"));
 for(const name of ["20261013163000_citation_recovery_history_identity","20261124180000_citation_pass_checkout","20261125195300_takbull_page_completed_status","20261124181500_citation_pass_owner_pilot","20261125220000_takbull_settle_paid_package","20261125223000_pool_free_sources_after_pass","20261130140000_open_ended_citation_passes","20261229000000_quick_citation_groups"]){
  const sql=file(name);
  // Hosted function hashes differ in the synthetic baseline.
  await c.query(sql.replace(/DO \$(gate|guard)\$[\s\S]*?\$\1\$;/g,""));
 }
 await c.query("insert into public.profiles(id) values ($1),($2)",[user,other]);
 for(const db of clients)await db.query("select set_config('test.role','service_role',false),set_config('test.uid',$1,false)",[user]);
 assert.notEqual(a.processID,b.processID);
};
const group=uuid();
const begin=(db,id=group,n=2,retry=[])=>{
 const parts=Array.from({length:n},(_,i)=>({text:"Law "+i,kind:"source"}));
 const plan=parts.map(({text})=>({messages:[{role:"user",content:text}],rawInput:text,batchId:null,foreignLookup:null}));
 return q(db,"select public.begin_quick_group($1,$2,null,$3,$4,$5,$6)",[user,id,parts.map(p=>p.text).join("; "),JSON.stringify(parts),JSON.stringify(plan),JSON.stringify(retry)]);
};
const start=(db,t,id=group)=>q(db,"select public.start_quick_item($1,$2,$3,$4)",[user,id,t.requestId,t.attemptToken]);
const finish=(db,t,output,id=group)=>q(db,"select public.finish_quick_item($1,$2,$3,$4,$5,$6,$7)",[user,id,t.requestId,t.attemptToken,output?"succeeded":"failed",output,output?{content:output}:null]);
const race=async(title,first,second)=>{
 await a.query("BEGIN");
 try{
  const x=await first(a);
  const wait=second(b);
  let blocked=false;
  for(let i=0;i<80&&!blocked;i++){
   blocked=await q(c,"select $1::int = any(pg_blocking_pids($2::int))",[a.processID,b.processID]);
   if(!blocked)await new Promise(r=>setTimeout(r,10));
  }
  await a.query("COMMIT");
  const y=await wait;
  assert.equal(blocked,true,title+" must overlap");
  console.log("Observed lock contention:",title);
  return [x,y];
 }catch(e){await a.query("ROLLBACK");throw e}
};
async function main(){
 await setup();
 for(const role of ["anon","authenticated"]){
  assert.equal(await q(c,"select has_table_privilege($1,'public.quick_citation_groups','SELECT')",[role]),false);
  assert.equal(await q(c,"select bool_or(has_function_privilege($1,oid,'EXECUTE')) from pg_proc where proname in ('begin_quick_group','finish_quick_item','get_quick_group','start_quick_item','allow_quick_suggestion')",[role]),false);
 }
 const [first,repeated]=await race("same group",db=>begin(db),db=>begin(db));
 assert.equal(first.claims.length,2);assert.equal(repeated.claims.length,0);
 assert.equal((await q(c,"select public.get_quick_group($1,$2)",[other,group])).error,"GROUP_NOT_FOUND");
 const [t1,t2]=first.claims;
 const permits=await race("same permit",db=>start(db,t1),db=>start(db,t1));
 assert.deepEqual(permits.map(x=>x.execute),[true,false]);
 assert.equal((await start(b,t2)).execute,true);
 const [,partial]=await race("success and failure",db=>finish(db,t1,"First 2026."),db=>finish(db,t2,null));
 assert.equal(partial.charged,1);assert.equal(partial.reserved,0);assert.equal(partial.items[1].status,"failed");
 const retry=db=>begin(db,group,2,[t2.requestId]);
 const [r1,r2]=await race("same retry",retry,retry);
 assert.equal(r1.claims.length,1);assert.equal(r2.claims.length,0);
 const t3=r1.claims[0];assert.equal(t3.index,1);
 assert.equal((await start(a,t3)).execute,true);
 const settle=db=>finish(db,t3,"Second 2026.");
 const [done,again]=await race("duplicate settlement",settle,settle);
 assert.equal(done.output,"First 2026; Second 2026.");assert.equal(again.charged,2);
 assert.equal(await q(c,"select count(*)::int from public.citation_history"),1);
 assert.equal(await q(c,"select formatted_output from public.citation_history"),done.output);
 assert.equal(await q(c,"select count(*)::int from public.citation_trial_sources where state='succeeded'"),2);
 const extra=uuid();
 const more=await begin(a,extra);
 for(const t of more.claims){await start(a,t,extra);await finish(a,t,"Third 2026.",extra)}
 const x=uuid(),y=uuid();
 const [winner,loser]=await race("last available trial unit",db=>begin(db,x,1),db=>begin(db,y,1));
 assert.equal(winner.claims.length,1);assert.equal(loser.ok,false);assert.equal(loser.error,"INSUFFICIENT_CREDITS");
 const t=winner.claims[0];await start(a,t,x);await finish(a,t,"Final 2026.",x);
 assert.equal(await q(c,"select count(*)::int from public.citation_trial_sources where state='succeeded'"),5);
 assert.equal(await q(c,"select count(*)::int from public.citation_history"),3);
 console.log("PASS six independent-session races, one failed attempt refunded, five completed, three history rows, ownership and role checks.");
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>Promise.all(clients.map(db=>db.end())));
