import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";

let owner:pg.Pool, app:pg.Pool, srv:Awaited<ReturnType<typeof buildServer>>, A:string, B:string;
const P="00000000-0000-0000-0000-0000000000a1", Q="00000000-0000-0000-0000-0000000000b1";
const h=(tenant=A,principal=P)=>({authorization:`Bearer test:${tenant}:${principal}`});
beforeAll(async()=>{
  ({owner,app}=await freshDb());
  A=(await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B=(await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')",[A,P,B,Q]);
  srv=await buildServer({pool:app,allowTestSessions:true});
});
afterAll(async()=>{await srv?.close();await owner?.end();await app?.end();});
const post=(url:string,payload:object,headers=h())=>srv.inject({method:"POST",url,payload,headers});
const version=async(lid:string,n:number)=>(await owner.query("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=$2",[lid,n])).rows[0];
async function fixture(headers=h()) {
  const project=(await post("/v1/projects",{brief:"p"},headers)).json().id;
  expect((await post(`/v1/projects/${project}/scripts`,{content:"earlier dialogue",base_revision:0},headers)).statusCode).toBe(201);
  const script=(await owner.query("SELECT id FROM scripts WHERE project_id=$1",[project])).rows[0].id;
  const scene=(await post(`/v1/projects/${project}/scenes`,{position:1},headers)).json().id;
  const shot=(await post(`/v1/scenes/${scene}/shots`,{duration_frames:24},headers)).json().shot_id;
  return {project,script,shot,shotVersion:await version(shot,1),scriptVersion:await version(script,1)};
}
const save=(f:Awaited<ReturnType<typeof fixture>>,ids:string[],base=0,headers=h())=>post(`/v1/shots/${f.shot}/production-contexts`,{shot_version_id:f.shotVersion.id,input_version_ids:ids,base_revision:base},headers);
const read=(id:string,headers=h())=>srv.inject({method:"GET",url:`/v1/production-contexts/${id}`,headers});

describe("CM-D02: exact immutable draft production lineage",()=>{
  it("retains an earlier manifest when a development dependency is carried forward, and creates an explicit replacement",async()=>{
    const f=await fixture(); const s1=f.scriptVersion;
    expect((await post("/v1/dependencies",{from:s1.id,to:f.shotVersion.id,edge_type:"uses",reason:"development"})).statusCode).toBe(201);
    const first=await save(f,[s1.id]); expect(first.statusCode).toBe(201); const old=first.json();
    expect(old).toMatchObject({revision:1,parent_context_id:null,state:"DRAFT_ONLY",generation_ready:false,manifest:{inputs:[{id:s1.id,hash:s1.hash}]}});
    expect((await post(`/v1/projects/${f.project}/scripts`,{content:"replacement dialogue",base_revision:1})).statusCode).toBe(201);
    const s2=await version(f.script,2);
    expect((await owner.query("SELECT count(*)::int n FROM dependencies WHERE from_version_id=$1 AND to_version_id=$2",[s2.id,f.shotVersion.id])).rows[0].n).toBe(1);
    const second=await save(f,[s2.id],1); expect(second.statusCode).toBe(201); const replacement=second.json();
    expect(replacement).toMatchObject({revision:2,parent_context_id:old.id,state:"DRAFT_ONLY",generation_ready:false,manifest:{inputs:[{id:s2.id,hash:s2.hash}]}});
    expect(replacement.context_hash).not.toBe(old.context_hash);
    expect((await read(old.id)).json()).toEqual(old);
    expect((await save(f,[s2.id],1)).statusCode).toBe(409);
    await expect(withTenant(app,A,c=>c.query("UPDATE production_contexts SET input_version_ids='{}' WHERE id=$1",[old.id]))).rejects.toThrow(/permission denied/);
    await expect(withTenant(app,A,c=>c.query("DELETE FROM production_contexts WHERE id=$1",[old.id]))).rejects.toThrow(/permission denied/);
  });
  it("canonicalizes ordering and rejects duplicate, inaccessible and cross-project inputs",async()=>{
    const f=await fixture(), sameTenant=await fixture(), otherTenant=await fixture(h(B,Q));
    const projectVersion=await version(f.project,1);
    const first=await save(f,[projectVersion.id,f.scriptVersion.id]); expect(first.statusCode).toBe(201);
    const second=await save(f,[f.scriptVersion.id,projectVersion.id],1); expect(second.statusCode).toBe(201);
    expect(first.json().context_hash).toBe(second.json().context_hash);
    expect((await save(f,[f.scriptVersion.id,f.scriptVersion.id],2)).statusCode).toBe(422);
    expect((await save(f,[sameTenant.scriptVersion.id],2)).statusCode).toBe(409);
    expect((await save(f,[otherTenant.scriptVersion.id],2)).statusCode).toBe(404);
    expect((await read(first.json().id,h(B,Q))).statusCode).toBe(404);
    await expect(withTenant(app,A,c=>c.query(`INSERT INTO production_contexts(tenant_id,project_id,shot_id,shot_version_id,revision,parent_context_id,input_version_ids,created_by)
      VALUES($1,$2,$3,$4,3,$5,$6,$7)`,[A,f.project,f.shot,f.shotVersion.id,second.json().id,[sameTenant.scriptVersion.id],P]))).rejects.toThrow(/outside project/);
  });
  it("serializes competing revisions while leaving a complete immutable draft record",async()=>{
    const f=await fixture(); const responses=await Promise.all([save(f,[f.scriptVersion.id]),save(f,[f.scriptVersion.id])]);
    expect(responses.map(r=>r.statusCode).sort()).toEqual([201,409]);
    expect((await owner.query("SELECT count(*)::int n FROM production_contexts WHERE shot_id=$1",[f.shot])).rows[0].n).toBe(1);
  });
});
