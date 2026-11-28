import {departmentalDrafts} from './departmental-drafts.mjs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const workflows = {
  CRM: ['Prospecto', 'Propuesta', 'Negociación', 'Ganado', 'Cerrado'],
  Proveedores: ['Evaluación', 'Activo', 'Suspendido'],
  Contratos: ['Borrador', 'Revisión legal', 'Firmado', 'Archivado'],
  Proyectos: ['Pendiente', 'En curso', 'Completado']
};
const roles = ['Ventas', 'Operaciones', 'Riesgo', 'Legal', 'COO', 'CEO'];
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const today = () => new Date().toISOString().slice(0,10);

export function database(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY, kind TEXT, title TEXT, owner TEXT, stage TEXT, due TEXT, notes TEXT);
    CREATE TABLE IF NOT EXISTS feed(source TEXT, external_id TEXT, department TEXT, title TEXT, PRIMARY KEY(source,external_id,department));
    CREATE INDEX IF NOT EXISTS feed_source_department_title ON feed(source,department,title);
    CREATE TABLE IF NOT EXISTS sync(source TEXT PRIMARY KEY, status TEXT, checked TEXT);
    CREATE TABLE IF NOT EXISTS advice(id INTEGER PRIMARY KEY, role TEXT, brief TEXT, created TEXT);`);
  db.exec(`CREATE TABLE IF NOT EXISTS prospect_details (
    record_id INTEGER PRIMARY KEY REFERENCES records(id), contact TEXT NOT NULL,
    source TEXT NOT NULL, next_action TEXT NOT NULL)`);
  db.exec("CREATE TABLE IF NOT EXISTS advice_review (advice_id INTEGER PRIMARY KEY REFERENCES advice(id), decision TEXT NOT NULL CHECK(decision IN ('accepted','dismissed')), reviewed_at TEXT NOT NULL)");
  db.exec('CREATE TABLE IF NOT EXISTS website_requests(submission TEXT PRIMARY KEY, record_id INTEGER NOT NULL REFERENCES records(id)); CREATE TABLE IF NOT EXISTS prospect_reviews(record_id INTEGER NOT NULL REFERENCES records(id), stage TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(record_id,stage,role))');
  db.exec('CREATE TABLE IF NOT EXISTS prospect_decisions(record_id INTEGER,stage TEXT,role TEXT,decision TEXT,decided TEXT,PRIMARY KEY(record_id,stage,role))');
  db.exec('CREATE TABLE IF NOT EXISTS prospect_review_snapshot(record_id INTEGER, stage TEXT, role TEXT, text TEXT, PRIMARY KEY(record_id,stage,role))');
  db.exec('CREATE TABLE IF NOT EXISTS prospect_ai(record_id INTEGER,stage TEXT,role TEXT,es TEXT NOT NULL,en TEXT NOT NULL,PRIMARY KEY(record_id,stage,role))');
  return db;
}
export async function generateProspectDrafts(db,env,request=fetch){
  if(!env.OPENAI_API_KEY || !env.OG_AI_MODEL)return 0;
  const pending=db.prepare(`SELECT r.id,r.stage,r.due FROM records r WHERE r.kind='CRM'
    AND (SELECT count(*) FROM prospect_ai a WHERE a.record_id=r.id AND a.stage=r.stage)<5
    ORDER BY r.id LIMIT 10`).all();
  for(const record of pending){
    const response=await request('https://api.openai.com/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(40000),
      headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({model:env.OG_AI_MODEL,response_format:{type:'json_object'},messages:[
        {role:'system',content:'Draft one concrete next review step per department for this CRM stage. Use only supplied workflow metadata. Provide Spanish and English. Do not claim action taken. Return JSON keyed by '+analysisRoles.join(', ')+', each containing es and en strings.'},
        {role:'user',content:JSON.stringify({stage:record.stage,due:record.due||null})}]})});
    if(!response.ok)throw Error('Prospect AI unavailable');
    const drafts=JSON.parse((await response.json()).choices?.[0]?.message?.content||'null');
    if(!analysisRoles.every(role=>['es','en'].every(lang=>typeof drafts?.[role]?.[lang]==='string' && drafts[role][lang].trim() && drafts[role][lang].length<=2000)))throw Error('Incomplete prospect drafts');
    db.exec('BEGIN IMMEDIATE');
    try{
      const add=db.prepare('INSERT OR IGNORE INTO prospect_ai SELECT id,stage,?,?,? FROM records WHERE id=? AND stage=?');
      for(const role of analysisRoles)add.run(role,drafts[role].es,drafts[role].en,record.id,record.stage);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  return pending.length;
}
export function captureWebsiteRequest(db, body) {
  if (!body || typeof body !== 'object') throw new TypeError('Invalid request');
  const fields = {};
  for (const [key, limit] of Object.entries({submission:200,name:180,email:240,organization:180,service:200,message:2000,campaign:180,medium:40})) {
    const value = body[key] ?? '';
    if (typeof value !== 'string' || value.length > limit) throw new TypeError('Invalid field');
    fields[key] = value.trim();
  }
  if (!fields.submission || !fields.name || !fields.organization || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) throw new TypeError('Missing contact details');
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT record_id FROM website_requests WHERE submission=?').get(fields.submission);
    if (previous) { db.exec('COMMIT'); return false; }
    const record = db.prepare("INSERT INTO records(kind,title,owner,stage,due,notes) VALUES('CRM',?,'Ventas','Prospecto','',?)").run(fields.organization,[fields.service,fields.message].filter(Boolean).join('\n'));
    const id = record.lastInsertRowid;
    db.prepare('INSERT INTO prospect_details VALUES(?,?,?,?)').run(id,fields.name+' <'+fields.email+'>',['www.opervixgroup.com',fields.medium,fields.campaign].filter(Boolean).join(' / '),'Revisar solicitud');
    db.prepare('INSERT INTO website_requests VALUES(?,?)').run(fields.submission,id);
    queueProspectReviews(db,id,'Prospecto');
    db.exec('COMMIT');
    return true;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function queueProspectReviews(db,id,stage) {
  const insert=db.prepare('INSERT OR IGNORE INTO prospect_reviews VALUES(?,?,?)');
  for (const role of analysisRoles) insert.run(id,stage,role);
}
async function get(url, token) {
  const response = await fetch(url, {headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw Error('HTTP '+response.status);
  return response.json();
}
async function graphAccessToken(env) {
  if (!env.OG_GRAPH_CLIENT_SECRET) return env.OG_GRAPH_TOKEN;
  const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!guid.test(env.OG_GRAPH_TENANT_ID) || !guid.test(env.OG_GRAPH_CLIENT_ID)) throw Error('Invalid Graph identity');
  const response = await fetch('https://login.microsoftonline.com/'+env.OG_GRAPH_TENANT_ID+'/oauth2/v2.0/token', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(20000),
    body:new URLSearchParams({grant_type:'client_credentials',scope:'https://graph.microsoft.com/.default',
      client_id:env.OG_GRAPH_CLIENT_ID,client_secret:env.OG_GRAPH_CLIENT_SECRET})
  });
  if (!response.ok) throw Error('Graph authentication failed');
  const result = await response.json();
  if (result.token_type?.toLowerCase() !== 'bearer' || !result.access_token) throw Error('Invalid Graph response');
  return result.access_token;
}
export async function synchronize(db, env) {
  async function run(source, configured, job) {
    let status = 'Pendiente de configuración';
    if (configured) {
      try {
        const rows = await job();
        db.exec('BEGIN');
        try {
          db.prepare('DELETE FROM feed WHERE source=?').run(source);
          const insert = db.prepare('INSERT OR REPLACE INTO feed VALUES(?,?,?,?)');
          for (const row of rows) insert.run(source,...row);
          db.exec('COMMIT');
        } catch(error) { db.exec('ROLLBACK'); throw error; }
        status = source==='Microsoft 365' ? 'En vivo' : 'Actualizado';
      } catch { status = 'Falló la actualización'; }
    }
    db.prepare('INSERT OR REPLACE INTO sync VALUES(?,?,?)').run(source,status,new Date().toISOString());
  }
  await run('QuickBooks', env.OG_QBO_TOKEN && /^\d+$/.test(env.OG_QBO_REALM || '') && env.OG_QBO_COMPANY, async () => {
    const root = 'https://quickbooks.api.intuit.com/v3/company/'+env.OG_QBO_REALM;
    const info = await get(root+'/companyinfo/'+env.OG_QBO_REALM,env.OG_QBO_TOKEN);
    if(info.CompanyInfo?.CompanyName !== env.OG_QBO_COMPANY) throw Error('Company mismatch');
    const rows=[];
    for(let start=1;;start+=100) {
      const data=await get(root+'/query?query='+encodeURIComponent('select * from Vendor startposition '+start+' maxresults 100'),env.OG_QBO_TOKEN);
      const vendors=data.QueryResponse?.Vendor || [];
      for(const v of vendors) rows.push([v.Id,'Finanzas',v.DisplayName]);
      if(vendors.length<100) return rows;
    }
  });
  await run('Microsoft 365',(env.OG_GRAPH_TOKEN || env.OG_GRAPH_CLIENT_SECRET) && env.OG_MAILBOXES,async () => {
    const rows=[];
    const mailboxes=Object.entries(JSON.parse(env.OG_MAILBOXES));
    const expected=Number(env.OG_GRAPH_EXPECTED_MAILBOXES || mailboxes.length);
    if (!mailboxes.length || mailboxes.length!==expected || new Set(mailboxes.map(([,address])=>address.toLowerCase())).size!==expected) throw Error('Incomplete mailbox configuration');
    const token=await graphAccessToken(env);
    for(const [dept,email] of mailboxes) {
      if(!/^[\w.+-]+@opervixgroup\.com$/i.test(email)) throw Error('Mailbox domain');
      const root='https://graph.microsoft.com/v1.0/users/'+encodeURIComponent(email);
      const end=new Date(Date.now()+7*86400000).toISOString();
      for(const [prefix,path] of [['Correo','/mailFolders/inbox/messages?$top=20&$orderby=receivedDateTime%20desc&$select=id,subject'],['Agenda','/calendarView?startDateTime='+today()+'T00:00:00Z&endDateTime='+end+'&$top=50&$orderby=start/dateTime&$select=id,subject,start']]) {
        const data=await get(root+path,token);
        for(const v of data.value) rows.push([prefix+':'+v.id,dept,prefix+' · '+(v.start?.dateTime?.slice(0,16).replace('T',' ') || '')+' '+(v.subject || '(Sin asunto)')]);
      }
    }
    return rows;
  });
}
const analysisRoles = ['Riesgo', 'Legal', 'COO', 'CEO', 'Equipo de TI'];
const english = {
  "En vivo":"Live",
  "Borradores para revisar":"Drafts for your review","Aceptar":"Accept","Descartar":"Dismiss","Sin borradores pendientes.":"No drafts awaiting review.",
  "Sin actividad": "No activity", "Automatización IA": "AI automation",
  "Contacto comercial":"Business contact", "Fuente":"Lead source", "Próxima acción":"Next action",
  "Equipo de TI": "IT Team",
  "Proveedores": "Vendors",
  "Contratos": "Contracts",
  "Proyectos": "Projects",
  "Prospecto": "Prospect",
  "Propuesta": "Proposal",
  "Negociación": "Negotiation",
  "Ganado": "Won",
  "Cerrado": "Closed",
  "Evaluación": "Evaluation",
  "Activo": "Active",
  "Suspendido": "Suspended",
  "Borrador": "Draft",
  "Revisión legal": "Legal review",
  "Firmado": "Signed",
  "Archivado": "Archived",
  "Pendiente": "Pending",
  "En curso": "In progress",
  "Completado": "Completed",
  "Ventas": "Sales",
  "Operaciones": "Operations",
  "Riesgo": "Risk",
  "Finanzas": "Finance",
  "Crear registro": "Create record",
  "Nombre": "Name",
  "Responsable": "Assigned to",
  "Vencimiento": "Due date",
  "Notas": "Notes",
  "Guardar": "Save",
  "Etapa": "Stage",
  "Actualizar": "Update",
  "Seguimiento ejecutivo": "Executive follow-up",
  "Sin vencimientos pendientes para hoy.": "Nothing due today.",
  "Análisis con IA": "AI analysis",
  "Perspectiva": "Perspective",
  "Analizar registros": "Analyze records",
  "Conexiones corporativas": "Corporate connections",
  "Último intento": "Last attempt",
  "Actualizado": "Updated",
  "Pendiente de configuración": "Setup required",
  "Falló la actualización": "Update failed",
  "Acceso privado": "Private access",
  "Ruta desconocida": "Unknown route",
  "Origen inválido": "Invalid origin",
  "Formulario demasiado grande": "Form too large",
  "Registro inválido": "Invalid record",
  "Etapa inválida": "Invalid stage",
  "Rol inválido": "Invalid role",
  "Configura el proveedor de IA en Headquarters.": "Configure the AI provider in Headquarters.",
  "Análisis temporalmente indisponible": "Analysis temporarily unavailable",
  "Análisis vacío": "Empty analysis",
  "No se pudo completar la operación": "Could not complete the operation",
  "Correo": "Email",
  "Agenda": "Calendar",
  "(Sin asunto)": "(No subject)",
  "Ejemplo simulado": "Simulated example",
  "Ejemplo": "Example",
  "28 nov 2026": "Nov 28, 2026",
  "Preparar propuesta de soporte para 84 unidades.": "Prepare a support proposal for 84 units.",
  "Agendar llamada con la junta.": "Schedule a call with the board.",
  "Confirmar alcance y horario de soporte.": "Confirm scope and support hours.",
  "Soporte de red para Altavista.": "Network support for Altavista.",
  "Revisar certificado de seguro.": "Review the certificate of insurance.",
  "Altavista · soporte anual": "Altavista · annual support",
  "Validar cláusula de renovación antes de firma.": "Review the renewal clause before signing.",
  "Altavista · puesta en marcha": "Altavista · onboarding",
  "Coordinar inventario de equipos y responsables.": "Coordinate the equipment inventory and assign owners.",
  "Red Norte IT · proveedor de ejemplo": "Red Norte IT · sample vendor",
  "Correo · Revisión de renovación de Altavista": "Email · Altavista renewal review",
  "Agenda · 30 nov, 10:00 · Reunión con Altavista": "Calendar · Nov 30, 10:00 · Meeting with Altavista",
  "Verificar la renovación de Altavista antes de firmar.": "Review the Altavista renewal before signing.",
  "Solicitar el certificado de seguro de Fibra Central.": "Request Fibra Central’s certificate of insurance.",
  "Coordinar el inventario antes del 7 de diciembre.": "Coordinate the inventory before December 7.",
  "Dar seguimiento a las dos oportunidades comerciales más avanzadas.": "Follow up on the two most advanced sales opportunities."
};
const translate = (value,lang) => lang === 'en' && Object.hasOwn(english,value) ? english[value] : value;
export function page(db,kind,lang="es") {
  const t = value => translate(value,lang);
  const choices = values => values.map(v=>`<option value="${escape(v)}">${escape(t(v))}</option>`).join("");
  const tabs=Object.keys(workflows);
  if(!tabs.includes(kind)) kind='CRM';
  const decisions=new Map(db.prepare('SELECT * FROM prospect_decisions').all().map(d=>[JSON.stringify([d.record_id,d.stage,d.role]),d.decision]));
  function reviews(r){
    if(r.kind!=='CRM')return '';
    const es=lang==='es';
    return '<details><summary>'+(es?'Borradores por departamento':'Department drafts')+'</summary>'+departmentalDrafts(r.title,workflows.CRM.indexOf(r.stage),lang).map(d=>{
      const prior=decisions.get(JSON.stringify([r.id,r.stage,d.role]));
      const draft=db.prepare('SELECT es,en FROM prospect_ai WHERE record_id=? AND stage=? AND role=?').get(r.id,r.stage,d.role);
      const shown=draft?.[lang]||d.text;
      const signature=createHash('sha256').update(shown).digest('hex');
      const controls=prior ? (prior==='accepted'?(es?'Aprobado':'Approved'):(es?'Descartado':'Dismissed')) : `<form method="post" action="/prospect-review"><input type="hidden" name="language" value="${lang}"><input type="hidden" name="signature" value="${signature}"><input type="hidden" name="id" value="${r.id}"><input type="hidden" name="stage" value="${escape(r.stage)}"><input type="hidden" name="role" value="${escape(d.role)}"><button name="decision" value="accepted">${es?'Aprobar':'Approve'}</button><button name="decision" value="dismissed">${es?'Descartar':'Dismiss'}</button></form>`;
      const ai=db.prepare('SELECT es,en FROM prospect_ai WHERE record_id=? AND stage=? AND role=?').get(r.id,r.stage,d.role);
      const text=ai && !prior ? ai[lang] : d.text;
      const reviewed=db.prepare('SELECT text FROM prospect_review_snapshot WHERE record_id=? AND stage=? AND role=?').get(r.id,r.stage,d.role);
      return '<h4>'+escape(d.label)+'</h4><p>'+escape(reviewed?.text||text)+'</p>'+controls;
    }).join('')+'</details>';
  }
  const rows=db.prepare('SELECT records.*, contact, source, next_action FROM records LEFT JOIN prospect_details ON records.id=prospect_details.record_id ORDER BY length(due)=0,due,id DESC').all();
  const sync=db.prepare('SELECT * FROM sync').all();
  const review=rows.filter(r=>r.due && r.due<=today() && !['Ganado','Cerrado','Archivado','Completado'].includes(r.stage));
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Opervix HQ CRM</title><style>
  *{box-sizing:border-box}body{margin:0;background:#f8f6f0;color:#172c42;font:16px system-ui}header{background:#142a40;color:white;padding:20px 5%;display:flex;gap:18px;align-items:center}header img{width:56px}main{max-width:1250px;margin:auto;padding:24px}h1{font:2rem Georgia;margin:0}h2{font:1.55rem Georgia}nav,.board,form{display:flex;gap:10px;flex-wrap:wrap}nav a,button{padding:9px 13px;border-radius:5px;background:#193852;color:white;text-decoration:none;border:0;cursor:pointer}a[aria-current=true]{background:#674f2c}.lane,details{background:#fff;border:1px solid #d9d4c8;padding:14px;border-radius:8px}.lane{flex:1;min-width:160px}article{border-top:2px solid #bcaa83;margin:10px 0;padding:10px 0}input,select,textarea{padding:8px;max-width:100%}small{color:#536271}details{margin:12px 0}summary{cursor:pointer;font-weight:600}label{display:grid;gap:4px}p{overflow-wrap:anywhere}</style>
  <header><img alt="Opervix" src="/opervix-logo-luxury.webp"><h1>Opervix HQ CRM</h1><nav style="margin-left:auto" aria-label="Idioma / Language">${["es","en"].map(code=>`<a lang="${code}" aria-current="${code===lang}" href="/?view=${encodeURIComponent(kind)}&amp;lang=${code}">${code==="es"?"Español":"English"}</a>`).join("")}</nav></header><main><nav>${tabs.map(t=>`<a aria-current="${kind===t}" href="/?view=${encodeURIComponent(t)}">${translate(t,lang)}</a>`).join('')}</nav>
  <h2>${t(kind)}</h2><details><summary>${t("Crear registro")}</summary><form method="post" action="/record"><input type="hidden" name="kind" value="${kind}"><label>${t("Nombre")}<input required maxlength="180" name="title"></label><label>${t("Responsable")}<select name="owner">${choices(roles)}</select></label><label>${t("Vencimiento")}<input type="date" name="due"></label>${kind==="CRM"?`<label>${t("Contacto comercial")}<input name="contact" maxlength="240"></label><label>${t("Fuente")}<input name="source" maxlength="500"></label><label>${t("Próxima acción")}<input name="next_action" maxlength="500"></label>`:""}<label>${t("Notas")}<textarea maxlength="2000" name="notes"></textarea></label><button>${t("Guardar")}</button></form></details>
  <div class="board">${workflows[kind].map(stage=>`<section class="lane"><strong>${t(stage)}</strong>${rows.filter(r=>r.kind===kind&&r.stage===stage).map(r=>`<article><b>${escape(r.title)}</b><p>${escape(r.notes)}</p>${[[t("Contacto comercial"),r.contact],[t("Fuente"),r.source],[t("Próxima acción"),r.next_action]].filter(([,v])=>v).map(([label,value])=>`<p><strong>${label}</strong> · ${escape(value)}</p>`).join("")}<small>${escape(t(r.owner))} · ${escape(r.due)}</small><form method="post" action="/stage"><input type="hidden" name="id" value="${r.id}"><label>${t("Etapa")}<select name="stage">${choices([stage,...workflows[kind].filter(s=>s!==stage)])}</select></label><button>${t("Actualizar")}</button></form>${reviews(r)}</article>`).join('')}</section>`).join('')}</div>
  <h2>${t("Seguimiento ejecutivo")}</h2>${review.map(r=>`<p>${escape(r.due)} · ${escape(t(r.owner))} · ${escape(r.title)}</p>`).join('') || t('Sin vencimientos pendientes para hoy.')}
  <details><summary>${t("Análisis con IA")}</summary><form method="post" action="/brief"><label>${t("Perspectiva")}<select name="role">${choices(analysisRoles)}</select></label><button>${t("Analizar registros")}</button></form><h3>${t("Borradores para revisar")}</h3>${db.prepare('SELECT a.* FROM advice a LEFT JOIN advice_review r ON r.advice_id=a.id WHERE r.advice_id IS NULL ORDER BY a.id DESC').all().map(a=>`<article><b>${escape(t(a.role))}</b> · ${escape(a.created)}<p style="white-space:pre-wrap">${escape(a.brief)}</p><form method="post" action="/review"><input type="hidden" name="id" value="${a.id}"><button name="decision" value="accepted">${t("Aceptar")}</button><button name="decision" value="dismissed">${t("Descartar")}</button></form>${reviews(r)}</article>`).join('') || t("Sin borradores pendientes.")}</details>
  <h2>${t("Conexiones corporativas")}</h2>${sync.map(s=>`<details><summary>${escape(t(s.source))} · ${escape(t(s.status))}</summary><small>${t("Último intento")} ${escape(s.checked)}</small>${db.prepare('SELECT * FROM feed WHERE source=? ORDER BY department,title').all(s.source).map(f=>`<p>${escape(t(f.department))} · ${escape(f.title.replace(/^(Correo|Agenda)(?= ·)/, prefix=>t(prefix)).replace(/\(Sin asunto\)$/,()=>t('(Sin asunto)')))}</p>`).join('')}</details>`).join('')}</main></html>`;
}
export async function automaticAnalysis(db, env, request = fetch) {
  if (!env.OPENAI_API_KEY || !env.OG_AI_MODEL) return 'Pendiente de configuración';
  const records = db.prepare('SELECT kind,stage,owner,due,COUNT(*) AS total FROM records GROUP BY kind,stage,owner,due ORDER BY kind,stage,owner,due').all();
  const feeds = db.prepare('SELECT source,department,COUNT(*) AS total FROM feed GROUP BY source,department ORDER BY source,department').all();
  const connections = db.prepare("SELECT source,status FROM sync WHERE source IN ('Microsoft 365','QuickBooks') ORDER BY source").all();
  if (!records.length && !feeds.length) return 'Sin actividad';
  const input = JSON.stringify({day:today(), records, feeds, connections});
  const signature = createHash('sha256').update(env.OG_AI_MODEL + input).digest('hex');
  db.exec('CREATE TABLE IF NOT EXISTS ai_cycle (id INTEGER PRIMARY KEY CHECK(id=1), signature TEXT NOT NULL)');
  const current = () => db.prepare('SELECT signature FROM ai_cycle WHERE id=1').get()?.signature;
  if (current() === signature) return 'Actualizado';
  const response = await request('https://api.openai.com/v1/chat/completions', {
    method:'POST', signal:AbortSignal.timeout(40000),
    headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({model:env.OG_AI_MODEL,response_format:{type:'json_object'},messages:[
      {role:'system',content:'Return a JSON object keyed exactly by '+JSON.stringify(analysisRoles)+'. For each key provide two concise proposed options for Miguel to review, each in Spanish and English. Use only supplied aggregate workflow metadata. Acknowledge missing or stale sources. Do not claim access to messages, contracts or amounts. Never claim to execute actions.'},
      {role:'user',content:input}
    ]})
  });
  if (!response.ok) throw Error('AI request failed');
  const notes = JSON.parse((await response.json()).choices?.[0]?.message?.content || '{}');
  if (!analysisRoles.every(role => typeof notes[role]==='string' && notes[role].trim() && notes[role].length<=4000)) throw Error('Incomplete AI analysis');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (current() !== signature) {
      const add = db.prepare('INSERT INTO advice(role,brief,created) VALUES(?,?,?)');
      const stamp = new Date().toISOString();
      for (const role of analysisRoles) add.run(role,notes[role],stamp);
      db.prepare('INSERT OR REPLACE INTO ai_cycle VALUES(1,?)').run(signature);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return 'Actualizado';
}

export function start(env=process.env) {
  if(!env.OG_HQ_PASSWORD || env.OG_HQ_PASSWORD.length<20 || !env.OG_HQ_DB) throw Error('Set OG_HQ_DB and OG_HQ_PASSWORD (20+ characters)');
  const db=database(env.OG_HQ_DB);
  const hash=s=>createHash('sha256').update(s).digest();
  const expected=hash('Basic '+Buffer.from('admin:'+env.OG_HQ_PASSWORD).toString('base64'));
  const refresh=async()=>{
    let status='Falló la actualización';
    try {
      await synchronize(db,env);
      await generateProspectDrafts(db,env);
      status=await automaticAnalysis(db,env);
    } catch { /* The next cycle retries failed work. */ }
    try {
      db.prepare('INSERT OR REPLACE INTO sync VALUES(?,?,?)').run('Automatización IA',status,new Date().toISOString());
    } finally { setTimeout(refresh,900000).unref(); }
  };
  void refresh();
  return http.createServer(async(req,res)=>{
    const requestUrl=new URL(req.url,'http://localhost');
    const mount=requestUrl.pathname==='/platform'||requestUrl.pathname.startsWith('/platform/')?'/platform':'';
    const requested=requestUrl.searchParams.get('lang');
    const lang=['es','en'].includes(requested)?requested:(/(?:^|; )og_lang=en(?:;|$)/.test(req.headers.cookie||'')?'en':'es');
    if(['es','en'].includes(requested))res.setHeader('Set-Cookie','og_lang='+lang+'; Path=/; SameSite=Lax; HttpOnly');
    const fail=(code,msg)=>{res.writeHead(code);res.end(translate(msg,lang))};
    res.setHeader('Cache-Control','no-store');
    if (requestUrl.pathname === '/integrations/website/requests' && req.method === 'POST') {
      if (!env.OG_WEBSITE_INTAKE_KEY || env.OG_WEBSITE_INTAKE_KEY.length < 32 || !timingSafeEqual(hash(req.headers.authorization || ''),hash('Bearer '+env.OG_WEBSITE_INTAKE_KEY))) return fail(401,'Acceso privado');
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return fail(415,'Formato inválido');
      try {
        const chunks=[]; let size=0;
        for await (const chunk of req) {size+=chunk.length; if(size>20000)return fail(413,'Formulario demasiado grande'); chunks.push(chunk);}
        const created=captureWebsiteRequest(db,JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(created?201:200); return res.end();
      } catch(error) {return fail(error instanceof TypeError || error instanceof SyntaxError ? 400 : 500,'No se pudo completar la operación');}
    }
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'");
    if(!timingSafeEqual(expected,hash(req.headers.authorization || ''))) {res.setHeader('WWW-Authenticate','Basic realm="Opervix HQ CRM"');return fail(401,'Acceso privado');}
    try {
      const url=new URL(req.url,'http://localhost');
      if(mount)url.pathname=url.pathname.slice(mount.length)||'/';
      if(req.method==='GET' && url.pathname==='/opervix-logo-luxury.webp') {
        const {readFile}=await import('node:fs/promises');
        const logo=await readFile(new URL('../../public/opervix-logo-luxury.webp',import.meta.url));
        res.setHeader('Content-Type','image/webp');return res.end(logo);
      }
      if(req.method==='GET' && url.pathname==='/') {
        res.setHeader('Content-Type','text/html; charset=utf-8');
        const html=page(db,url.searchParams.get('view'),lang);
        return res.end(mount?html.replace(/(href|action|src)="\/(?!\/)/g,'$1="/platform/'):html);
      }
      if(req.method!=='POST') return fail(404,'Ruta desconocida');
      if(!req.headers.origin || new URL(req.headers.origin).host!==req.headers.host) return fail(403,'Origen inválido');
      let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>10000)return fail(413,'Formulario demasiado grande');}
      const data=Object.fromEntries(new URLSearchParams(body));
      let kind=data.kind;
      if(url.pathname==='/record'){
        if(!Object.hasOwn(workflows,kind)||!roles.includes(data.owner)||!data.title?.trim()||data.title.length>180||data.notes?.length>2000||(data.due&&!/^\d{4}-\d{2}-\d{2}$/.test(data.due)))return fail(400,'Registro inválido');
        const {contact='',source='',next_action=''}=data;
        if(contact.length>240||source.length>500||next_action.length>500)return fail(400,'Registro inválido');
        db.exec('BEGIN');
        try {
          const result=db.prepare('INSERT INTO records(kind,title,owner,stage,due,notes) VALUES(?,?,?,?,?,?)').run(kind,data.title.trim(),data.owner,workflows[kind][0],data.due||'',data.notes||'');
          if(kind==='CRM')queueProspectReviews(db,result.lastInsertRowid,workflows.CRM[0]); if(kind==='CRM')db.prepare('INSERT INTO prospect_details VALUES(?,?,?,?)').run(result.lastInsertRowid,contact,source,next_action);
          db.exec('COMMIT');
        } catch(error) { db.exec('ROLLBACK'); throw error; }
      }else if(url.pathname==='/stage'){
        const row=db.prepare('SELECT kind FROM records WHERE id=?').get(data.id);if(!row||!workflows[row.kind].includes(data.stage))return fail(400,'Etapa inválida');
        kind=row.kind;
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE records SET stage=? WHERE id=?').run(data.stage,data.id);
          if (kind==='CRM') queueProspectReviews(db,data.id,data.stage);
          db.exec('COMMIT');
        } catch(error) {db.exec('ROLLBACK'); throw error;}
      }else if(url.pathname==='/prospect-review'){
        if(!analysisRoles.includes(data.role)||!['accepted','dismissed'].includes(data.decision))return fail(400,'Registro inválido');
        const card=db.prepare("SELECT id,title,stage FROM records WHERE kind='CRM' AND id=? AND stage=?").get(data.id,data.stage);
        if(!card)return fail(409,'Registro inválido');
        const language=data.language==='en'?'en':'es';
        const draft=db.prepare('SELECT es,en FROM prospect_ai WHERE record_id=? AND stage=? AND role=?').get(card.id,card.stage,data.role);
        const reviewedText=draft?.[language]||departmentalDrafts(card.title,workflows.CRM.indexOf(card.stage),language).find(d=>d.role===data.role).text;
        if(data.signature!==createHash('sha256').update(reviewedText).digest('hex'))return fail(409,'Recarga la ficha para revisar el borrador actual.');
        db.exec('BEGIN IMMEDIATE');
        try{
        const changed=db.prepare("INSERT OR IGNORE INTO prospect_decisions SELECT id,stage,?,?,? FROM records WHERE kind='CRM' AND id=? AND stage=?").run(data.role,data.decision,new Date().toISOString(),data.id,data.stage);
        if(!changed.changes){db.exec('ROLLBACK');return fail(409,'Registro inválido');}
        db.prepare('INSERT INTO prospect_review_snapshot VALUES(?,?,?,?)').run(card.id,card.stage,data.role,reviewedText);
        db.exec('COMMIT');
        }catch(error){db.exec('ROLLBACK');throw error;}
        kind='CRM';
      }else if(url.pathname==='/review'){
        if(!['accepted','dismissed'].includes(data.decision))return fail(400,'Registro inválido');
        const row=db.prepare('SELECT id FROM advice WHERE id=?').get(data.id || '');
        if(!row)return fail(404,'Registro inválido');
        db.prepare('INSERT OR IGNORE INTO advice_review VALUES(?,?,?)').run(row.id,data.decision,new Date().toISOString());
      }else if(url.pathname==='/brief'){
        if(!analysisRoles.includes(data.role))return fail(400,'Rol inválido');
        if(!env.OPENAI_API_KEY || !env.OG_AI_MODEL)return fail(503,'Configura el proveedor de IA en Headquarters.');
        const records=db.prepare('SELECT kind,stage,owner,due FROM records ORDER BY id DESC LIMIT 100').all();
        const response=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({model:env.OG_AI_MODEL,messages:[{role:'system',content:'Resume en '+(lang==='en'?'inglés':'español')+' prioridades desde la perspectiva de '+data.role+'. Basa las observaciones solo en los metadatos. Presenta dos opciones como borradores para revisión por Miguel. Identifica información faltante.'},{role:'user',content:JSON.stringify(records)}]}),signal:AbortSignal.timeout(40000)});
        if(!response.ok)return fail(502,'Análisis temporalmente indisponible');
        const note=(await response.json()).choices?.[0]?.message?.content;
        if(!note)return fail(502,'Análisis vacío');
        db.prepare('INSERT INTO advice(role,brief,created) VALUES(?,?,?)').run(data.role,note,new Date().toISOString());
      }else return fail(404,'Ruta desconocida');
      res.writeHead(303,{Location:mount+'/?view='+encodeURIComponent(kind||'CRM')});res.end();
    }catch{return fail(500,'No se pudo completar la operación');}
  }).listen(Number(env.OG_HQ_PORT||4180),'127.0.0.1');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)start();




