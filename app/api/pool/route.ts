import {applyRecordPatch} from '@/lib/record-patch';
import {missingOwnerSupport} from '@/lib/month-close';
import {listDocuments} from '@/lib/document-storage';
import {canonicalRecord} from '@/lib/workflow-controls';
import {systemLog} from '@/lib/system-log';
import {load,prepareWorkspaceSave} from '@/lib/storage';
import {getChatGPTUser} from '@/app/chatgpt-auth';
import {fullAccess,sameOrigin,body} from '@/lib/server/request';
import {auditAccess} from '@/lib/audit-center';
import {audit} from '@/lib/pool';
function missingFrom(previous: readonly {id:string}[] | undefined) {
 const existing = new Set(previous?.map(row => row.id));
 return (row: {id:string}) => !existing.has(row.id);
}

export async function GET(){try{const u=fullAccess(await getChatGPTUser());const snapshot=await load(u.userId);if(!auditAccess(u.role))snapshot.data.audit=[];return Response.json(snapshot,{headers:{'Cache-Control':'private, no-store'}});}catch{return Response.json({error:'Access denied or records unavailable'},{status:403});}}
export async function POST(request:Request){
 const timings:string[]=[];
 let started=performance.now();
 function mark(stage:string){const now=performance.now();timings.push(`${stage};dur=${(now-started).toFixed(1)}`);started=now;}
 function measuredResponse(value:unknown){const response=Response.json(value);mark("serialize");response.headers.set("Server-Timing",timings.join(", "));return response;}
 try{sameOrigin(request);const u=fullAccess(await getChatGPTUser(),true),p=await body(request,4000000);if(!Number.isInteger(p.revision)||typeof p.operation!=='string'||!p.operation||p.operation.length>100)throw Error('Invalid save request');mark("request");const prepared=await prepareWorkspaceSave(u.userId,p.operation);const old=prepared.snapshot();mark("snapshot");if(old.operationApplied)return measuredResponse(old);if(p.revision!==old.revision)throw Error('CONFLICT: Records changed. Reload before saving.');if(!!p.data===!!p.changes)throw Error('Send one workspace record or revision-bound changes');const incoming=p.changes?applyRecordPatch(old.data,p.changes):p.data;if(!incoming||!Array.isArray(incoming.audit))throw Error('Invalid record payload');
 if(canonicalRecord(incoming.workflow??null)!==canonicalRecord(old.data.workflow??null))throw Error('Use the approval workflow to change approvals or record states');
 for(const chart of (incoming.glControls?.charts ?? []).filter(missingFrom(old.data.glControls?.charts))){if(typeof chart.source!=='string')throw Error('Invalid chart source');const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(chart.source)))).map(b=>b.toString(16).padStart(2,'0')).join('');if(hash!==chart.hash)throw Error('Chart source hash does not match uploaded file');}
 for(const key of ['contributions','events'] as const)for(const record of (incoming.closeControls?.[key] ?? []).filter(missingFrom(old.data.closeControls?.[key]))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 const newChecks=(incoming.ownerRun?.checks??[]).filter((c:any)=>!old.data.ownerRun?.checks.some(p=>p.id===c.id));
 if(newChecks.length){const docs=(await listDocuments(u.userId)).map(d=>({statementId:d.statement_id,expenseId:d.expense_id}));for(const c of newChecks){const ids=new Set(c.lines.map((l:any)=>l.statementId));if(missingOwnerSupport(incoming,c.period,docs).some(m=>ids.has(m.statementId)))throw Error('Attach original support for all repair, labor and material charges before recording this owner payment.');c.created=new Date().toISOString();}}
 for(const policy of (incoming.ownerRunPolicies ?? []).filter(missingFrom(old.data.ownerRunPolicies))){policy.reviewer=u.displayName;policy.created=new Date().toISOString();}
 const closing=(incoming.closeControls?.events??[]).filter((e:any)=>e.kind==='Closed'&&!old.data.closeControls?.events.some(p=>p.id===e.id));if(closing.length){const docs=(await listDocuments(u.userId)).map(d=>({statementId:d.statement_id,expenseId:d.expense_id}));for(const e of closing)if(missingOwnerSupport(incoming,e.period,docs).length)throw Error('Attach supporting invoices for manual repair, labor and material charges before closing.');}
 for(const record of (incoming.statementLifecycle ?? []).filter(missingFrom(old.data.statementLifecycle))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const key of ['approvals','checks','voids','prints','observations'] as const)for(const record of (incoming.ownerRun?.[key] ?? []).filter(missingFrom(old.data.ownerRun?.[key]))){record.reviewer=u.displayName;}
 for(const key of ['journalRecords','transferRecords'] as const)for(const record of (incoming.accounting?.[key] ?? []).filter(missingFrom(old.data.accounting?.[key]))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const key of ['books','entries','rules','reconciliations','reconciliationDrafts','paymentConnections'] as const)for(const record of (incoming.accounting?.native?.[key] ?? []).filter(missingFrom(old.data.accounting?.native?.[key]))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const record of (incoming.budgetPlans ?? []).filter(missingFrom(old.data.budgetPlans))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const record of (incoming.reportLayouts ?? []).filter(missingFrom(old.data.reportLayouts))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const record of (incoming.serviceConnections ?? []).filter(missingFrom(old.data.serviceConnections))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const record of (incoming.accounting?.bankSetup ?? []).filter(missingFrom(old.data.accounting?.bankSetup))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 for(const key of ['receipts','deposits','reviews'] as const)for(const record of (incoming.accounting?.bankWorkflow?.[key] ?? []).filter(missingFrom(old.data.accounting?.bankWorkflow?.[key]))){record.reviewer=u.displayName;record.created=new Date().toISOString();}
 // A client cannot supply the actor of a new audit event or rewrite an existing audit event.
 audit(incoming,'Workspace saved',u.displayName+' · changes saved with immutable revision history');const oldIds=new Set(old.data.audit.map(e=>e.id));for(const event of incoming.audit)if(!oldIds.has(event.id)){event.actor=u.displayName;event.actorId=u.authId;event.at=new Date().toISOString();}
 mark("prepare");const saved=await prepared.commit(p.revision,incoming);mark("commit");await systemLog(u.userId,u.displayName,'Records','Info','Workspace saved','Revision '+saved.revision+' · Supabase PostgreSQL');mark("log");return measuredResponse(saved);
 }catch(e){const message=e instanceof Error?e.message:'Save failed';return Response.json({error:message},{status:message.startsWith('CONFLICT')?409:400});}}
