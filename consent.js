// School years start in August. January belongs to the preceding first semester.
function ceremonyTerm(date) {
  const month = Number(date.slice(5,7));
  const year = Number(date.slice(0,4)) - 1911 - (month < 8 ? 1 : 0);
  return year + (month === 1 || month >= 8 ? '-1' : '-2');
}
async function consentDigest(term,cls,name) {
  const key = [term,normalizeClassLookup(cls),name.normalize('NFKC').trim()].join('|');
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
}
function consentRef(term) {
  return firebase.database().ref('slide_name_consent/' + term);
}
async function lookupConsent(date,cls,name) {
  let [year,half] = ceremonyTerm(date).split('-').map(Number);
  // Only a missing class can fall back. A negative or absent student in an
  // imported class must never be granted consent by an older roster.
  while (year >= 115 && year <= 999) {
    const term = year + '-' + half;
    const ref = consentRef(term);
    const total = (await ref.child('_classes/'+cls+'/total').once('value')).val();
    if (total !== null) {
      if (!Number.isInteger(total) || total < 1) return false;
      const digest = await consentDigest(term,cls,name);
      return (await ref.child(digest).once('value')).val() === true;
    }
    if (half === 2) half = 1;
    else { year--; half = 2; }
  }
  return false;
}

const consentUI = Object.fromEntries(['overlay','year','half','state','files','preview','save','close']
  .map(key => [key,document.getElementById('consent-'+key)]));
let consentSession = null;
function openConsent() {
  if (!isAdmin() || !db) return;
  const [year,half] = ceremonyTerm(currentDate).split('-');
  consentUI.year.value = year;
  consentUI.half.value = half;
  consentUI.overlay.classList.add('show');
  loadConsentTerm();
}
function closeConsent() {
  if (consentSession?.saving) return;
  consentSession = null;
  consentUI.overlay.classList.remove('show');
  consentUI.preview.replaceChildren();
  consentUI.files.value = '';
}
async function loadConsentTerm() {
  if (!isAdmin() || consentSession?.saving) return;
  const term = consentUI.year.value+'-'+consentUI.half.value;
  const session = consentSession = {term};
  consentUI.preview.replaceChildren();
  consentUI.files.value = '';
  consentUI.save.disabled = consentUI.files.disabled = true;
  if (!/^\d{3}-[12]$/.test(term) || Number(consentUI.year.value)<115) {
    consentUI.state.textContent='請輸入 115 以上的三位數學年度。'; return;
  }
  consentUI.state.textContent='正在讀取本學期的授權紀錄…';
  try {
    const data = (await consentRef(term).once('value')).val() || {};
    if (session !== consentSession) return;
    if (Object.keys(data).length && !data._classes) throw Error('缺少班級索引');
    session.classes = data._classes || {};
    const classes = Object.keys(session.classes).sort();
    const approved = Object.values(session.classes).reduce((n,c)=>n+c.approved,0);
    consentUI.state.textContent = classes.length
      ? term+' 已匯入 '+classes.length+' 班，'+approved+' 人同意。已匯入班級：'+classes.join('、')
      : term+' 尚未匯入。將沿用各班先前的授權紀錄，查無同意時顯示「姓＋同學」。';
    consentUI.files.disabled=false;
  } catch {
    if (session === consentSession) consentUI.state.textContent='無法確認目前名單，請檢查管理者權限及網路後重新開啟。';
  }
}
const consentCell = v => String(v ?? '').normalize('NFKC').trim();
async function readConsentFiles(files,term) {
  const classes = {};
  for (const file of files) {
    const fileTerm = file.name.normalize('NFKC').match(/^(\d{3})[-_](1|2)/);
    if (fileTerm && fileTerm[1]+'-'+fileTerm[2] !== term) throw Error(file.name+' 的學期與選擇的 '+term+' 不符。');
    if (!/\.xlsx$/i.test(file.name)) throw Error('請選擇 .xlsx 彙整表。');
    let book;
    try { book = XLSX.read(new Uint8Array(await file.arrayBuffer()),{type:'array'}); }
    catch { throw Error(file.name+' 無法讀取，請確認是未加密的 Excel 活頁簿。'); }
    for (const tab of book.SheetNames) {
      const sheet = book.Sheets[tab];
      const grid = XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:'',blankrows:true});
      const label = file.name+'／'+tab;
      if (!grid.length) continue;
      const required = ['班級','姓名','同意公開及授權','不同意公開及授權'];
      const start = grid.findIndex(row=>required.every(h=>row.map(consentCell).includes(h)));
      if (start<0) throw Error(label+' 缺少必要欄位：'+required.join('、'));
      const headers = grid[start].map(consentCell);
      if (required.some(h=>headers.indexOf(h)!==headers.lastIndexOf(h))) throw Error(label+' 有重複欄位。');
      const records = new Map();
      let cls = '';
      for (const [i,row] of grid.entries()) {
        if (i<=start || !row.some(v=>consentCell(v))) continue;
        const get = h=>consentCell(row[headers.indexOf(h)]);
        const code = normalizeClassLookup(get('班級')), name = get('姓名');
        const tabClass = normalizeClassLookup(tab);
        if (!/^[1-6]\d{2}$/.test(code) || !name || (cls && code!==cls) || (/^\d{3}$/.test(tabClass) && code!==tabClass))
          throw Error(label+' 第 '+(i+1)+' 列班級或姓名缺漏，或班級不一致。');
        cls = code;
        const yes = get(required[2]), no = get(required[3]), note = get('備註');
        const marked = value=>/^(v|✓|✔|☑)$/i.test(value);
        const state = marked(yes) && !no && !note ? 'approved' : marked(no) && !yes ? 'denied' : 'pending';
        // Conflicting or duplicate identities cannot be safely distinguished on slides.
        records.set(name,records.has(name) ? 'pending' : state);
      }
      if (!cls) throw Error(label+' 沒有學生資料，未更新。');
      if (classes[cls]) throw Error(cls+' 班出現多次，請每班只保留一張完整工作表。');
      const entry = classes[cls] = {total:records.size,approved:0,denied:0,keys:{}};
      for (const [name,state] of records) {
        if (state==='denied') entry.denied++;
        if (state!=='approved') continue;
        entry.keys[await consentDigest(term,cls,name)] = true;
        entry.approved++;
      }
    }
  }
  if (!Object.keys(classes).length) throw Error('找不到有效的班級工作表。');
  return classes;
}
function consentPreview(classes,old) {
  const container=consentUI.preview;
  const table=document.createElement('table');
  const head=table.createTHead().insertRow();
  for (const text of ['班級','原人數','新名單','同意','不同意','待確認','新增同意','移除同意']) {
    const cell=document.createElement('th'); cell.textContent=text; head.append(cell);
  }
  const body=table.createTBody();
  const totals=Array(7).fill(0);
  const addRow=(label,values)=>{
    const row=body.insertRow();
    for (const value of [label,...values]) row.insertCell().textContent=value;
  };
  for (const [cls,c] of Object.entries(classes)) {
    const prior=old[cls]?.keys || {};
    const counts=[old[cls]?.total || 0,c.total,c.approved,c.denied,c.total-c.approved-c.denied,
      Object.keys(c.keys).filter(k=>!prior[k]).length,Object.keys(prior).filter(k=>!c.keys[k]).length];
    addRow(cls,counts);
    counts.forEach((v,i)=>totals[i]+=v);
  }
  addRow('合計',totals);
  const summary=document.createElement('strong');
  summary.textContent=Object.keys(classes).length+' 班，共 '+totals[1]+' 人。同意 '+totals[2]+' 人、不同意 '+totals[3]+' 人、待確認 '+totals[4]+' 人。';
  container.replaceChildren(summary,table);
  container.scrollTop=0;
  return totals;
}
async function previewConsent() {
  const session=consentSession, files=[...consentUI.files.files];
  if (!session?.classes || !isAdmin() || session.saving) return;
  const request=session.request=Symbol();
  session.changes=null;
  consentUI.save.disabled=true;
  consentUI.preview.textContent=files.length?'正在核對各班授權資料…':'';
  if (!files.length) return;
  try {
    await new Promise((resolve,reject)=>loadXLSX(resolve,()=>reject(Error('Excel 元件載入失敗，請重新選檔。'))));
    const changes=await readConsentFiles(files,session.term);
    if (session!==consentSession || request!==session.request) return;
    session.totals=consentPreview(changes,session.classes);
    session.changes=changes;
    consentUI.save.disabled=false;
  } catch (err) {
    if (session===consentSession && request===session.request) consentUI.preview.textContent=err.message+' 本次未更新。';
  }
}
function mergeConsent(data,session) {
  const next={...data,_classes:{...data?._classes}};
  for (const [cls,c] of Object.entries(session.changes)) {
    const old=next._classes[cls];
    const previous=session.classes[cls];
    const signature=x=>JSON.stringify([x?.total,x?.approved,x?.denied,Object.keys(x?.keys || {}).sort()]);
    if (signature(old)!==signature(previous)) return;
    for (const digest of Object.keys(old?.keys || {})) delete next[digest];
    Object.assign(next,c.keys);
    next._classes[cls]=c;
  }
  return next;
}
async function saveConsent() {
  const session=consentSession;
  if (!isAdmin() || !session?.changes || session.saving || session.term!==consentUI.year.value+'-'+consentUI.half.value) return;
  const [old,total,approved,denied,pending,added,removed]=session.totals;
  if (!confirm('確認更新 '+session.term+' 的 '+Object.keys(session.changes).length+' 班？\n原有 '+old+' 人，新名單 '+total+' 人。\n同意 '+approved+' 人、不同意 '+denied+' 人、待確認 '+pending+' 人。\n新增 '+added+' 筆同意，移除 '+removed+' 筆同意。\n\n這些班級會以新表完整取代，其他班級和學期不變。')) return;
  session.saving=true;
  const controls=[consentUI.year,consentUI.half,consentUI.files,consentUI.close,consentUI.save];
  controls.forEach(el=>el.disabled=true);
  let message;
  const ref=consentRef(session.term);
  // Keep the term in the local cache while the transaction checks for concurrent edits.
  const keepLoaded=()=>{};
  try {
    ref.on('value',keepLoaded,()=>{});
    await ref.once('value');
    const result=await ref.transaction(data=>mergeConsent(data,session),undefined,false);
    message=result.committed ? '已更新 '+session.term+' 共 '+Object.keys(session.changes).length+' 班。請重新預覽並下載簡報。' : '名單已被其他管理者更新，請重新選檔核對。';
  } catch { message='無法更新，請檢查網路及管理者權限後重試。'; }
  finally { ref.off('value',keepLoaded); }
  session.saving=false;
  controls.forEach(el=>el.disabled=false);
  if (!isAdmin()) {closeConsent();return;}
  const refresh=loadConsentTerm();
  consentUI.preview.textContent=message;
  await refresh;
}
consentUI.year.onchange=consentUI.half.onchange=loadConsentTerm;
consentUI.files.onchange=previewConsent;
consentUI.save.onclick=saveConsent;
