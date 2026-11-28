import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const workflows = {
  CRM: ['Prospecto', 'Propuesta', 'Negociaci�n', 'Ganado', 'Cerrado'],
  Proveedores: ['Evaluaci�n', 'Activo', 'Suspendido'],
  Contratos: ['Borrador', 'Revisi�n legal', 'Firmado', 'Archivado'],
  Proyectos: ['Pendiente', 'En curso', 'Completado']
};
const roles = ['Ventas', 'Operaciones', 'Riesgo', 'Legal', 'COO', 'CEO'];
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const options = values => values.map(x => `<option>${escape(x)}</option>`).join('');
const today = () => new Date().toISOString().slice(0,10);

export function database(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY, kind TEXT, title TEXT, owner TEXT, stage TEXT, due TEXT, notes TEXT);
    CREATE TABLE IF NOT EXISTS feed(source TEXT, external_id TEXT, department TEXT, title TEXT, PRIMARY KEY(source,external_id,department));
    CREATE TABLE IF NOT EXISTS sync(source TEXT PRIMARY KEY, status TEXT, checked TEXT);
    CREATE TABLE IF NOT EXISTS advice(id INTEGER PRIMARY KEY, role TEXT, brief TEXT, created TEXT);`);
  return db;
}
async function get(url, token) {
  const response = await fetch(url, {headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw Error('HTTP '+response.status);
  return response.json();
}
export async function synchronize(db, env) {
  async function run(source, configured, job) {
    let status = 'Pendiente de configuraci�n';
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
        status = 'Actualizado';
      } catch { status = 'Fall� la actualizaci�n'; }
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
  await run('Microsoft 365',env.OG_GRAPH_TOKEN && env.OG_MAILBOXES,async () => {
    const rows=[];
    for(const [dept,email] of Object.entries(JSON.parse(env.OG_MAILBOXES))) {
      if(!/^[\w.+-]+@opervixgroup\.com$/i.test(email)) throw Error('Mailbox domain');
      const root='https://graph.microsoft.com/v1.0/users/'+encodeURIComponent(email);
      const end=new Date(Date.now()+7*86400000).toISOString();
      for(const [prefix,path] of [['Correo','/mailFolders/inbox/messages?$top=20&$orderby=receivedDateTime%20desc&$select=id,subject'],['Agenda','/calendarView?startDateTime='+today()+'T00:00:00Z&endDateTime='+end+'&$top=50&$orderby=start/dateTime&$select=id,subject,start']]) {
        const data=await get(root+path,env.OG_GRAPH_TOKEN);
        for(const v of data.value) rows.push([prefix+':'+v.id,dept,prefix+' � '+(v.start?.dateTime?.slice(0,16).replace('T',' ') || '')+' '+(v.subject || '(Sin asunto)')]);
      }
    }
    return rows;
  });
}
export function page(db,kind) {
  const tabs=Object.keys(workflows);
  if(!tabs.includes(kind)) kind='CRM';
  const rows=db.prepare('SELECT * FROM records ORDER BY length(due)=0,due,id DESC').all();
  const sync=db.prepare('SELECT * FROM sync').all();
  const review=rows.filter(r=>r.due && r.due<=today() && !['Ganado','Cerrado','Archivado','Completado'].includes(r.stage));
  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Opervix Headquarters</title><style>
  *{box-sizing:border-box}body{margin:0;background:#f8f6f0;color:#172c42;font:16px system-ui}header{background:#142a40;color:white;padding:20px 5%;display:flex;gap:18px;align-items:center}header img{width:56px}main{max-width:1250px;margin:auto;padding:24px}h1{font:2rem Georgia;margin:0}h2{font:1.55rem Georgia}nav,.board,form{display:flex;gap:10px;flex-wrap:wrap}nav a,button{padding:9px 13px;border-radius:5px;background:#193852;color:white;text-decoration:none;border:0;cursor:pointer}a[aria-current=true]{background:#674f2c}.lane,details{background:#fff;border:1px solid #d9d4c8;padding:14px;border-radius:8px}.lane{flex:1;min-width:160px}article{border-top:2px solid #bcaa83;margin:10px 0;padding:10px 0}input,select,textarea{padding:8px;max-width:100%}small{color:#536271}details{margin:12px 0}summary{cursor:pointer;font-weight:600}label{display:grid;gap:4px}p{overflow-wrap:anywhere}</style>
  <header><img alt="Opervix" src="/opervix-logo-luxury.webp"><h1>Headquarters</h1></header><main><nav>${tabs.map(t=>`<a aria-current="${kind===t}" href="/?view=${encodeURIComponent(t)}">${t}</a>`).join('')}</nav>
  <h2>${kind}</h2><details><summary>Crear registro</summary><form method="post" action="/record"><input type="hidden" name="kind" value="${kind}"><label>Nombre<input required maxlength="180" name="title"></label><label>Responsable<select name="owner">${options(roles)}</select></label><label>Vencimiento<input type="date" name="due"></label><label>Notas<textarea maxlength="2000" name="notes"></textarea></label><button>Guardar</button></form></details>
  <div class="board">${workflows[kind].map(stage=>`<section class="lane"><strong>${stage}</strong>${rows.filter(r=>r.kind===kind&&r.stage===stage).map(r=>`<article><b>${escape(r.title)}</b><p>${escape(r.notes)}</p><small>${escape(r.owner)} � ${escape(r.due)}</small><form method="post" action="/stage"><input type="hidden" name="id" value="${r.id}"><label>Etapa<select name="stage">${options([stage,...workflows[kind].filter(s=>s!==stage)])}</select></label><button>Actualizar</button></form></article>`).join('')}</section>`).join('')}</div>
  <h2>Seguimiento ejecutivo</h2>${review.map(r=>`<p>${escape(r.due)} � ${escape(r.owner)} � ${escape(r.title)}</p>`).join('') || 'Sin vencimientos pendientes para hoy.'}
  <details><summary>An�lisis con IA</summary><form method="post" action="/brief"><label>Perspectiva<select name="role">${options(['Riesgo','Legal','COO','CEO'])}</select></label><button>Analizar registros</button></form>${db.prepare('SELECT * FROM advice ORDER BY id DESC LIMIT 4').all().map(a=>`<p><b>${escape(a.role)}</b> � ${escape(a.created)}<br>${escape(a.brief)}</p>`).join('')}</details>
  <h2>Conexiones corporativas</h2>${sync.map(s=>`<details><summary>${escape(s.source)} � ${escape(s.status)}</summary><small>Ultimo intento ${escape(s.checked)}</small>${db.prepare('SELECT * FROM feed WHERE source=? ORDER BY department,title').all(s.source).map(f=>`<p>${escape(f.department)} � ${escape(f.title)}</p>`).join('')}</details>`).join('')}</main></html>`;
}
export function start(env=process.env) {
  if(!env.OG_HQ_PASSWORD || env.OG_HQ_PASSWORD.length<20 || !env.OG_HQ_DB) throw Error('Set OG_HQ_DB and OG_HQ_PASSWORD (20+ characters)');
  const db=database(env.OG_HQ_DB);
  const hash=s=>createHash('sha256').update(s).digest();
  const expected=hash('Basic '+Buffer.from('admin:'+env.OG_HQ_PASSWORD).toString('base64'));
  const refresh=async()=>{try{await synchronize(db,env)}finally{setTimeout(refresh,900000).unref()}};
  void refresh();
  return http.createServer(async(req,res)=>{
    const fail=(code,msg)=>{res.writeHead(code);res.end(msg)};
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'");
    if(!timingSafeEqual(expected,hash(req.headers.authorization || ''))) {res.setHeader('WWW-Authenticate','Basic realm="Opervix Headquarters"');return fail(401,'Acceso privado');}
    try {
      const url=new URL(req.url,'http://localhost');
      if(req.method==='GET' && url.pathname==='/opervix-logo-luxury.webp') {
        const {readFile}=await import('node:fs/promises');
        const logo=await readFile(new URL('../../public/opervix-logo-luxury.webp',import.meta.url));
        res.setHeader('Content-Type','image/webp');return res.end(logo);
      }
      if(req.method==='GET' && url.pathname==='/') {res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(page(db,url.searchParams.get('view')));}
      if(req.method!=='POST') return fail(404,'Ruta desconocida');
      if(!req.headers.origin || new URL(req.headers.origin).host!==req.headers.host) return fail(403,'Origen inv�lido');
      let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>10000)return fail(413,'Formulario demasiado grande');}
      const data=Object.fromEntries(new URLSearchParams(body));
      let kind=data.kind;
      if(url.pathname==='/record'){
        if(!Object.hasOwn(workflows,kind)||!roles.includes(data.owner)||!data.title?.trim()||data.title.length>180||data.notes?.length>2000||(data.due&&!/^\d{4}-\d{2}-\d{2}$/.test(data.due)))return fail(400,'Registro inv�lido');
        db.prepare('INSERT INTO records(kind,title,owner,stage,due,notes) VALUES(?,?,?,?,?,?)').run(kind,data.title.trim(),data.owner,workflows[kind][0],data.due||'',data.notes||'');
      }else if(url.pathname==='/stage'){
        const row=db.prepare('SELECT kind FROM records WHERE id=?').get(data.id);if(!row||!workflows[row.kind].includes(data.stage))return fail(400,'Etapa inv�lida');
        kind=row.kind;db.prepare('UPDATE records SET stage=? WHERE id=?').run(data.stage,data.id);
      }else if(url.pathname==='/brief'){
        if(!['Riesgo','Legal','COO','CEO'].includes(data.role))return fail(400,'Rol inv�lido');
        if(!env.OPENAI_API_KEY || !env.OG_AI_MODEL)return fail(503,'Configura el proveedor de IA en Headquarters.');
        const records=db.prepare('SELECT kind,stage,owner,due FROM records ORDER BY id DESC LIMIT 100').all();
        const response=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({model:env.OG_AI_MODEL,messages:[{role:'system',content:'Resume en espa�ol prioridades desde la perspectiva de '+data.role+'. Basa las observaciones solo en los metadatos. Identifica informaci�n faltante.'},{role:'user',content:JSON.stringify(records)}]}),signal:AbortSignal.timeout(40000)});
        if(!response.ok)return fail(502,'An�lisis temporalmente indisponible');
        const note=(await response.json()).choices?.[0]?.message?.content;
        if(!note)return fail(502,'An�lisis vac�o');
        db.prepare('INSERT INTO advice(role,brief,created) VALUES(?,?,?)').run(data.role,note,new Date().toISOString());
      }else return fail(404,'Ruta desconocida');
      res.writeHead(303,{Location:'/?view='+encodeURIComponent(kind||'CRM')});res.end();
    }catch{return fail(500,'No se pudo completar la operaci�n');}
  }).listen(Number(env.OG_HQ_PORT||4180),'127.0.0.1');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)start();

