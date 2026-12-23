// Generate app icon at runtime (no external PNG required)
(function(){
  try{
    const sz=192,c=document.createElement('canvas');c.width=sz;c.height=sz;
    const ctx=c.getContext('2d');
    ctx.fillStyle='#115ea3';
    if(ctx.roundRect)ctx.roundRect(0,0,sz,sz,sz*0.2);else ctx.rect(0,0,sz,sz);
    ctx.fill();
    ctx.fillStyle='#fff';ctx.font=`bold ${sz*0.62}px Arial,sans-serif`;
    ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText('N',sz/2,sz*0.53);
    const url=c.toDataURL('image/png');
    const atl=document.querySelector('link[rel="apple-touch-icon"]');
    if(atl)atl.href=url;
  }catch(e){}
})();

const SK="nous_v4";
let currentUser=null;

// ── SUPABASE CONFIG ──
// SUPABASE_KEY is the anon/publishable key — intentionally client-visible (Supabase design).
// Security model: authentication via Supabase Auth (JWT); data access gated by the session token.
// RLS is ACTIVE on nous_event/nous_activity and on the attachments bucket.
// Unauthenticated requests with the anon key alone are rejected by Supabase.
const SUPABASE_URL = 'https://uojnjhpvwmgslerallxj.supabase.co';
const SUPABASE_KEY = 'sb_publishable_sTY9Fhw42eOQ-jSAD_pKNg_a8QhW6Vs';
// Eine Zeile pro Termin bzw. pro Protokolleintrag statt eines gemeinsamen JSON-Blobs.
const T_EVENT = 'nous_event';
const T_ACT   = 'nous_activity';
const T_ATTMIG = 'nous_attachment_migration';
// Anhänge liegen im Storage, nicht im Termin-JSON: Base64-Fotos hatten die
// Termin-Zeile auf 17 MB aufgebläht und damit jeden Sync-Vorgang lahmgelegt.
const BUCKET = 'attachments';
// Zahlungen gehören zu keinem Termin. Sie liegen deshalb in einer
// reservierten Zeile derselben Tabelle statt in einer eigenen — eine neue
// Tabelle hätte eine Migration samt RLS-Regeln auf der laufenden Datenbank
// verlangt. Die Zeile wird beim Laden herausgefiltert und erreicht die
// Terminlisten nie.
const LEDGER_ID = '__ledger__';
// ── FEATURE-SCHALTER: KOSTEN ───────────────────────────────────────────
// Die Kostenfunktion ist vollständig implementiert, aber vorerst stillgelegt:
// Sie soll erst live gehen, wenn geklärt ist, wie sie sich sauber in den
// übrigen Ablauf einfügt. Der Schalter blendet ausschließlich Bedienung und
// Anzeige aus. Bereits erfasste Kostenpositionen und Zahlungen bleiben
// gespeichert, werden weiter synchronisiert und beim Bearbeiten eines Termins
// unverändert übernommen — ein `true` hier genügt, um alles wieder sichtbar
// zu machen.
const FEATURE_KOSTEN = false;
const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    // Nötig für „Passwort vergessen“: Der Link aus der Mail führt mit einem
    // Wiederherstellungs-Token zurück in die App, den der Client hier ausliest.
    detectSessionInUrl: true,
    storageKey: 'nous_auth'
  }
});
const MONTHS=['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
const DAYS=['Mo','Di','Mi','Do','Fr','Sa','So'];
const SL={blocker:'Blocker',save:'Save the Date',zugesagt:'Zugesagt',teilweise:'Teilweise gebucht',final:'Final'};
const SC={blocker:'sb-blocker',save:'sb-save',zugesagt:'sb-zugesagt',teilweise:'sb-teilweise',final:'sb-final'};
const SCB={blocker:'s-blocker',save:'s-save',zugesagt:'s-zugesagt',teilweise:'s-teilweise',final:'s-final'};
const OL={gemeinsam:'Gemeinsam',toja:'Toja',johann:'Johann'};
const OC={gemeinsam:'ob-gemeinsam',toja:'ob-toja',johann:'ob-johann'};
const PERSONS=['toja','johann'], DIRS=['an','ab'];

// ── STATUSMODELL ───────────────────────────────────────────────────────
// Der frühere eine Status vermischte zwei Dinge: die Rückmeldung an den
// Gastgeber (Blocker → Save the Date → Zugesagt) und den eigenen
// Buchungsstand (Teilweise gebucht → Final). Beides steht jetzt getrennt
// und je Person im Termin:
//   ev.reply   = {toja:'zugesagt', johann:'abgesagt'}   Rückmeldung
//   ev.booking = {toja:'final',    johann:'offen'}      Buchungsstand
// Wer abgesagt hat, gehört nicht mehr zum Termin (siehe personRange).
// Ältere Termine kennen nur status/statusToja/statusJohann. Sie werden beim
// Lesen übersetzt und beim nächsten Speichern im neuen Format abgelegt. Die
// alten Felder schreibt die App weiter mit, damit ein Gerät, das noch die
// vorige Version geladen hat, bis zum Neuladen etwas Sinnvolles anzeigt.
const RL={blocker:'Blocker',ausstehend:'Rückmeldung ausstehend',zugesagt:'Zugesagt',abgesagt:'Abgesagt'};
const BL={offen:'Offen',teilweise:'Teilweise gebucht',final:'Final'};
const OPEN_REPLIES=new Set(['blocker','ausstehend']);
// Angezeigt wird je Person genau ein Status: bis zur Zusage die Rückmeldung,
// danach der Buchungsstand. „Zugesagt“ heißt also: zugesagt, noch nichts
// gebucht. Gespeichert bleiben Rückmeldung und Buchung getrennt.
const STL={blocker:'Blocker',ausstehend:'Ausstehend',zugesagt:'Zugesagt',teilweise:'Teilweise gebucht',final:'Final',abgesagt:'Abgesagt'};
const STC={blocker:'sb-blocker',ausstehend:'sb-ausstehend',zugesagt:'sb-zugesagt',teilweise:'sb-teilweise',final:'sb-final',abgesagt:'sb-abgesagt'};
function combinedStatus(r,b){return r==='zugesagt'&&(b==='teilweise'||b==='final')?b:r;}
function splitStatus(s){return (s==='teilweise'||s==='final')?{reply:'zugesagt',booking:s}:{reply:RL[s]?s:'ausstehend',booking:'offen'};}
function participants(ev){
  const o=(ev&&ev.owner)||'gemeinsam';
  return o==='gemeinsam'?PERSONS.slice():(PERSONS.includes(o)?[o]:[]);
}
function legacyStatusOf(ev,p){
  if((ev.owner||'gemeinsam')==='gemeinsam'){
    const s=p==='toja'?ev.statusToja:ev.statusJohann;
    return s||ev.status||'save';
  }
  return ev.status||'save';
}
function replyOf(ev,p){
  const r=ev&&ev.reply&&ev.reply[p];
  if(r&&RL[r]) return r;
  const s=legacyStatusOf(ev,p);
  return s==='blocker'?'blocker':s==='save'?'ausstehend':'zugesagt';
}
function bookingOf(ev,p){
  const b=ev&&ev.booking&&ev.booking[p];
  if(b&&BL[b]) return b;
  const s=legacyStatusOf(ev,p);
  return (s==='teilweise'||s==='final')?s:'offen';
}
function legacyStatusFrom(r,b){
  if(r==='blocker') return 'blocker';
  if(r==='zugesagt') return b==='final'?'final':b==='teilweise'?'teilweise':'zugesagt';
  return 'save';
}
function statusOf(ev,p){return combinedStatus(replyOf(ev,p),bookingOf(ev,p));}
function isDeclined(ev,p){return replyOf(ev,p)==='abgesagt';}
function activeParticipants(ev){return participants(ev).filter(p=>!isDeclined(ev,p));}
function fullyDeclined(ev){const ps=participants(ev);return ps.length>0&&ps.every(p=>isDeclined(ev,p));}
// Teilzusage: je Sub-Event lässt sich festhalten, wer dazu abgesagt hat.
function subDeclined(sub,p){return !!(sub&&sub.declined&&sub.declined[p]);}
function subDeclinedForAll(ev,sub){
  const ps=activeParticipants(ev);
  return ps.length>0&&ps.every(p=>subDeclined(sub,p));
}
// Aus Sicht des angemeldeten Nutzers abgesagt? Ohne Nutzer: für alle.
function subDeclinedForViewer(ev,sub){
  if(currentUser&&participants(ev).includes(currentUser)) return isDeclined(ev,currentUser)||subDeclined(sub,currentUser);
  return subDeclinedForAll(ev,sub);
}
// Dresscode: Sub-Event vor Termin
function effectiveDress(ev,sub){return ((sub&&sub.dresscode)||'').trim()||((ev&&ev.dresscode)||'').trim();}
// Die Person, aus deren Sicht ein Termin angezeigt wird
function viewPerson(ev){
  const ps=participants(ev);
  if(currentUser&&ps.includes(currentUser)) return currentUser;
  return ps.find(p=>!isDeclined(ev,p))||ps[0]||null;
}
function cardStatusClass(ev){
  if(fullyDeclined(ev)) return 's-abgesagt';
  const p=viewPerson(ev);
  if(!p) return 's-save';
  const r=replyOf(ev,p),b=bookingOf(ev,p);
  if(r==='blocker') return 's-blocker';
  if(r==='ausstehend') return 's-save';
  if(r==='abgesagt') return 's-abgesagt';
  return b==='final'?'s-final':b==='teilweise'?'s-teilweise':'s-zugesagt';
}
// Gleicher Status für alle: ein Badge. Sonst je Person eines (T:/J:).
function statusBadgesHtml(ev){
  const ps=participants(ev);
  if(!ps.length) return '';
  const st=ps.map(p=>statusOf(ev,p));
  if(new Set(st).size===1) return `<span class="status-badge ${STC[st[0]]}">${STL[st[0]]}</span>`;
  return ps.map((p,i)=>`<span class="status-badge ${STC[st[i]]}" style="font-size:0.6rem">${p==='toja'?'T':'J'}: ${STL[st[i]]}</span>`).join('');
}
// Statusfilter: trifft zu, wenn eine beteiligte Person diesen Status hat
function matchesStatusFilter(ev){
  if(!activeStatusFilters.size) return true;
  const ps=participants(ev);
  return ps.some(p=>activeStatusFilters.has(statusOf(ev,p)));
}

// ── RSVP ───────────────────────────────────────────────────────────────
// ev.hasRsvp      Gibt es eine Rückmeldung an den Gastgeber? (beim Anlegen abgefragt)
// ev.rsvpDeadline Frist dafür
// ev.rsvpSent     je Person: Rückmeldung tatsächlich verschickt? false = beschlossen,
//                 aber noch nicht mitgeteilt (dazu gehört ein To-do der Art 'rsvp').
function rsvpOpenFor(ev,p){
  if(!ev||!ev.hasRsvp) return false;
  if(OPEN_REPLIES.has(replyOf(ev,p))) return true;
  return !!(ev.rsvpSent&&ev.rsvpSent[p]===false);
}
function rsvpOpenPersons(ev){return participants(ev).filter(p=>rsvpOpenFor(ev,p));}
function daysUntil(ds){
  const a=new Date(todayStr()+'T00:00:00'),b=new Date(ds+'T00:00:00');
  return Math.round((b-a)/86400000);
}
function rsvpUrgency(days){return days<=1?'rsvp-urgent':days<=14?'rsvp-soon':'rsvp-calm';}
function rsvpDueText(days){
  if(days<0) return `überfällig seit ${-days} Tag${days===-1?'':'en'}`;
  if(days===0) return 'heute fällig';
  if(days===1) return 'morgen fällig';
  return `in ${days} Tagen`;
}
let events=[],payments=[],editId=null,pendingAtt=[],pvId=null,selIds=new Set(),bulkMode=false,calY,calM,subCnt=0,todoCnt=0;
let notesQuill=null;

// Airport IATA → address mapping
const AIRPORTS={
  FRA:'Flughafen Frankfurt, 60549 Frankfurt am Main',
  MUC:'Flughafen München, Nordallee 25, 85356 München',
  HAM:'Flughafen Hamburg, Flughafenstraße 1-3, 22335 Hamburg',
  BER:'Flughafen Berlin Brandenburg, 12521 Berlin',
  DUS:'Flughafen Düsseldorf, Flughafenstraße, 40474 Düsseldorf',
  STR:'Flughafen Stuttgart, Flughafenstraße, 70629 Stuttgart',
  CGN:'Flughafen Köln/Bonn, Kennedystraße, 51147 Köln',
  NUE:'Flughafen Nürnberg, 90411 Nürnberg',
  VIE:'Flughafen Wien, 1300 Wien-Schwechat',
  ZRH:'Flughafen Zürich, 8058 Zürich',
  GVA:'Flughafen Genf, 1215 Genf',
  LHR:'London Heathrow Airport, Hounslow TW6',
  LGW:'London Gatwick Airport, Horley Surrey RH6',
  STN:'London Stansted Airport, Essex CM24',
  CDG:'Paris Charles de Gaulle, 95700 Roissy-en-France',
  ORY:'Paris Orly Airport, Orly',
  AMS:'Amsterdam Schiphol, Evert van de Beekstraat, Schiphol',
  BCN:'Barcelona El Prat Airport, El Prat de Llobregat',
  MAD:'Madrid Barajas Airport, Madrid',
  PMI:'Flughafen Palma de Mallorca',
  IBZ:'Flughafen Ibiza',
  AGP:'Málaga Costa del Sol Airport',
  ALC:'Alicante-Elche Airport',
  TFS:'Tenerife Sur Airport',
  LPA:'Gran Canaria Airport',
  FCO:'Rome Fiumicino Airport, Via dell\'Aeroporto, Fiumicino',
  MXP:'Milano Malpensa Airport, Ferno',
  ATH:'Athens International Airport, Spata',
  IST:'Istanbul Airport, Arnavutköy',
  DXB:'Dubai International Airport',
  DOH:'Hamad International Airport, Doha',
  JFK:'John F. Kennedy International Airport, New York',
  LGA:'LaGuardia Airport, Queens, New York',
  EWR:'Newark Liberty International Airport, Newark',
  LAX:'Los Angeles International Airport',
  ORD:'O\'Hare International Airport, Chicago',
  MIA:'Miami International Airport',
  SFO:'San Francisco International Airport',
  SIN:'Singapore Changi Airport',
  NRT:'Tokyo Narita International Airport',
  HND:'Tokyo Haneda Airport',
  ICN:'Seoul Incheon International Airport',
  CPH:'Copenhagen Airport Kastrup',
  OSL:'Oslo Gardermoen Airport',
  ARN:'Stockholm Arlanda Airport',
  HEL:'Helsinki Vantaa Airport',
  DUB:'Dublin Airport',
  LIS:'Lissabon Humberto Delgado Airport',
  OPO:'Porto Francisco Sá Carneiro Airport',
  PRG:'Prag Václav Havel Airport',
  WAW:'Warschau Chopin Airport',
  BUD:'Budapest Ferenc Liszt Airport',
  GRZ:'Flughafen Graz, 8073 Feldkirchen',
  SZG:'Flughafen Salzburg, Innsbrucker Bundesstraße 95, 5020 Salzburg',
  INN:'Flughafen Innsbruck, Fürstenweg 180, 6020 Innsbruck',
};

// German public holidays (national + Bayern/Hessen distinctions)
function _easterDate(y){const a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),mo=Math.floor((h+l-7*m+114)/31),dy=((h+l-7*m+114)%31)+1;return new Date(y,mo-1,dy);}
function _shiftDate(d,n){const r=new Date(d);r.setDate(r.getDate()+n);return r;}
function _ds(d){return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
const _holCache={};
function getHolidays(year){
  if(_holCache[year]) return _holCache[year];
  const h={}, e=_easterDate(year);
  // states: null=bundesweit, 'BY'=nur Bayern, 'HE'=nur Hessen, 'BYHE'=Bayern+Hessen (nicht bundesweit)
  const add=(d,name,states)=>{h[_ds(d)]={name,states};};
  add(new Date(year,0,1),'Neujahr',null);
  add(new Date(year,0,6),'Hl. Drei Könige','BY');
  add(_shiftDate(e,-2),'Karfreitag',null);
  add(_shiftDate(e,1),'Ostermontag',null);
  add(new Date(year,4,1),'Tag der Arbeit',null);
  add(_shiftDate(e,39),'Christi Himmelfahrt',null);
  add(_shiftDate(e,50),'Pfingstmontag',null);
  add(_shiftDate(e,60),'Fronleichnam','BYHE');
  add(new Date(year,7,15),'Mariä Himmelfahrt','BY');
  add(new Date(year,9,3),'Tag der Einheit',null);
  add(new Date(year,10,1),'Allerheiligen','BY');
  add(new Date(year,11,25),'1. Weihnachtstag',null);
  add(new Date(year,11,26),'2. Weihnachtstag',null);
  return _holCache[year]=h;
}

function formatNominatimAddress(a, cc){
  if(!a) return '';
  const road=a.road||a.pedestrian||a.footway||a.path||a.cycleway||'';
  const hnum=a.house_number||'';
  const city=a.city||a.town||a.village||a.municipality||a.county||'';
  const post=a.postcode||'';
  const state=a.state||a.province||'';
  const suburb=a.suburb||a.neighbourhood||a.quarter||'';
  const c=cc?cc.toLowerCase():'';

  let street='', cityPart='';
  // HouseNr before street: FR, MC only (e.g. "10 Rue de la Paix")
  const numFirst=new Set(['fr','mc']);
  // HouseNr after street (Straße/Calle/Via Nr): DE, AT, CH, NL, BE, LU, PL, CZ,
  //   SK, HU, RO, HR, SI, BG, GR, TR, SE, NO, DK, FI, UA, RS, LT, LV, EE, IS,
  //   ES, IT, PT (e.g. "Calle Mayor 10", "Via Roma 10", "Rua Augusta 23")
  const numAfter=new Set(['de','at','ch','nl','be','lu','pl','cz','sk','hu','ro',
    'hr','si','bg','gr','tr','se','no','dk','fi','ua','rs','lt','lv','ee','is',
    'es','it','pt']);
  // HouseNr before, City then Postcode: GB, IE, AU, NZ
  const gbStyle=new Set(['gb','ie','au','nz']);
  // HouseNr before, City, State ZIP: US, CA
  const usStyle=new Set(['us','ca']);

  if(numFirst.has(c)){
    street=road&&hnum?`${hnum} ${road}`:road||hnum;
    cityPart=post&&city?`${post} ${city}`:city||post;
    return [street,cityPart].filter(Boolean).join(', ');
  }
  if(numAfter.has(c)){
    street=road&&hnum?`${road} ${hnum}`:road||hnum;
    cityPart=post&&city?`${post} ${city}`:city||post;
    return [street,cityPart].filter(Boolean).join(', ');
  }
  if(gbStyle.has(c)){
    street=road&&hnum?`${hnum} ${road}`:road||hnum;
    const sub=suburb&&suburb!==city?suburb:'';
    cityPart=city&&post?`${city} ${post}`:city||post;
    return [street,sub,cityPart].filter(Boolean).join(', ');
  }
  if(usStyle.has(c)){
    street=road&&hnum?`${hnum} ${road}`:road||hnum;
    const stateZip=state&&post?`${state} ${post}`:state||post;
    return [street,city,stateZip].filter(Boolean).join(', ');
  }
  // Default: same as numAfter (most common globally)
  street=road&&hnum?`${road} ${hnum}`:road||hnum;
  cityPart=post&&city?`${post} ${city}`:city||post;
  return [street,cityPart].filter(Boolean).join(', ');
}

function resolveAddr(addr){
  if(!addr)return addr;
  const code=addr.trim().toUpperCase();
  return AIRPORTS[code]||(code.length===3&&/^[A-Z]{3}$/.test(code)?code+' Airport':addr);
}

// Navigation helper
let _navPickerAddr='';
function openNav(addr,e){
  if(e){e.stopPropagation();}
  if(!addr) return;
  addr=resolveAddr(addr);
  const isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
  if(isIOS){
    _navPickerAddr=addr;
    document.getElementById('navPickerAddr').textContent=addr;
    document.getElementById('navPickerBackdrop').classList.add('open');
  } else {
    window.open('https://www.google.com/maps/search/?q='+encodeURIComponent(addr),'_blank','noopener,noreferrer');
  }
}
function closeNavPicker(){document.getElementById('navPickerBackdrop').classList.remove('open');}
function navPickerOpen(app){
  const q=encodeURIComponent(_navPickerAddr);
  closeNavPicker();
  if(app==='apple') window.location.href='https://maps.apple.com/?q='+q;
  else if(app==='google') window.location.href='comgooglemaps://?q='+q+'&views=&zoom=14';
  else if(app==='waze') window.location.href='waze://?q='+q+'&navigate=yes';
}
function navLink(addr,label,extraClass=''){
  if(!addr) return '';
  const safeAttr=addr.replace(/"/g,'&quot;');
  return `<span class="nav-btn-loc${extraClass?' '+extraClass:''}" data-action="openNav" data-addr="${safeAttr}">${esc(label||addr)}</span>`;
}
// Ohne Quill (offline, CDN gestört) ein schlichtes Textfeld, damit das
// Formular trotzdem funktioniert und Notizen nicht verloren gehen.
let notesPlain=null;
function initQuill(){
  if(notesQuill||notesPlain) return;
  if(typeof Quill==='undefined'){
    const box=document.getElementById('f_notes_editor');
    if(!box) return;
    console.warn('[nous] Quill nicht geladen – Notizen als einfaches Textfeld');
    box.innerHTML='<textarea id="f_notes_plain" placeholder="Weitere Infos…" style="width:100%;min-height:96px"></textarea>';
    notesPlain=box.firstChild;
    return;
  }
  notesQuill=new Quill('#f_notes_editor',{
    theme:'snow',
    placeholder:'Weitere Infos…',
    modules:{toolbar:[[{header:[1,2,false]}],['bold','italic','underline'],[{list:'ordered'},{list:'bullet'}],['clean']]}
  });
}

// Strict allowlist: only tags/attributes Quill's snow theme produces.
// No href, src, style, or event handlers — prevents stored XSS via notes.
const NOTES_PURIFY_CFG={
  ALLOWED_TAGS:['p','br','strong','em','u','h1','h2','ul','ol','li','span'],
  ALLOWED_ATTR:['class'],   // ql-* classes for indent/align
  ALLOW_DATA_ATTR:false,
  FORCE_BODY:true,
};
function sanitizeNotes(html){
  if(!html||!html.trim()) return '';
  // Fail-closed: Fehlt DOMPurify (Netz, Prüfsumme), wird kein HTML übernommen –
  // wohl aber der reine Text. Früher kam hier '' zurück, und Notizen gingen
  // beim Speichern stillschweigend verloren.
  if(typeof DOMPurify==='undefined') return notesPlainHtml(html);
  return DOMPurify.sanitize(html, NOTES_PURIFY_CFG);
}
// Nur Text, jede Zeile ein Absatz, alles maskiert. DOMParser legt ein inertes
// Dokument an: Darin laufen keine Skripte und es wird nichts nachgeladen.
function notesTextToHtml(text){
  const lines=String(text||'').replace(/\r/g,'').split('\n');
  while(lines.length&&!lines[lines.length-1].trim()) lines.pop();
  return lines.map(l=>l.trim()?`<p>${esc(l)}</p>`:'<p><br></p>').join('');
}
function notesHtmlToText(html){
  const doc=new DOMParser().parseFromString(String(html||''),'text/html');
  doc.querySelectorAll('br').forEach(b=>b.replaceWith('\n'));
  doc.querySelectorAll('p,li,h1,h2,h3,div').forEach(b=>b.append('\n'));
  return doc.body.textContent.replace(/\n+$/,'');
}
function notesPlainHtml(html){
  if(!notesPlainHtml.warned){notesPlainHtml.warned=true;console.warn('[nous] DOMPurify nicht geladen – Notizen nur als Text');}
  return notesTextToHtml(notesHtmlToText(html));
}

// Safe Quill loader — never calls dangerouslyPasteHTML.
// Path: raw HTML → DOMPurify → Quill clipboard.convert (HTML→Delta) → setContents (Delta).
// Delta has no HTML injection surface; setContents is the safe Quill v2 load API.
// Handles both new sanitized HTML and legacy unsanitized HTML from older saves.
function loadNotesIntoQuill(html){
  initQuill();
  if(notesPlain){
    // Unverändert gespeichert bleibt die Formatierung erhalten
    notesPlain.dataset.orig=html||'';
    notesPlain.value=notesPlain.dataset.origText=html?notesHtmlToText(html):'';
    return;
  }
  if(!notesQuill) return;
  if(!html||!html.trim()){notesQuill.setContents([]);return;}
  const clean=sanitizeNotes(html);
  if(!clean){notesQuill.setContents([]);return;}
  // clipboard.convert({html}) returns a Delta — no raw HTML touches the DOM
  const delta=notesQuill.clipboard.convert({html:clean});
  notesQuill.setContents(delta);
}

// Safe Quill exporter.
// Prefers getSemanticHTML() (official v2 API, clean output) over root.innerHTML.
// Result is sanitized again before storage as a second safety layer.
function exportNotesFromQuill(){
  if(notesPlain){
    if(notesPlain.dataset.orig&&notesPlain.value===notesPlain.dataset.origText) return notesPlain.dataset.orig;
    return notesPlain.value.trim()?notesTextToHtml(notesPlain.value):'';
  }
  if(!notesQuill||!notesQuill.getText().trim()) return '';
  if(typeof DOMPurify==='undefined') return notesTextToHtml(notesQuill.getText());
  const raw=typeof notesQuill.getSemanticHTML==='function'
    ? notesQuill.getSemanticHTML()
    : notesQuill.root.innerHTML;
  // getSemanticHTML macht aus jedem Leerzeichen &nbsp; – dann bricht die
  // Notiz in der Übersicht nicht mehr um. Die Anzeige (.ql-editor) behält
  // Leerzeichen ohnehin bei (pre-wrap).
  return sanitizeNotes(raw.replace(/&nbsp;|\u00a0/g,' '));
}
const ACT_KEY='nous_activity_v1';
let activityLog=[];
function loadActivity(){try{const l=localStorage.getItem(ACT_KEY);if(l)activityLog=JSON.parse(l);}catch(e){console.warn('[nous] Aktivitätslog konnte nicht gelesen werden',e);}}
function saveActivity(){try{localStorage.setItem(ACT_KEY,JSON.stringify(activityLog.slice(0,200)));}catch(e){console.warn('[nous] Aktivitätslog konnte nicht gespeichert werden (Storage voll?)',e);}}
// Das Protokoll liegt als eine Zeile pro Eintrag in nous_activity.
// Anhängen kollidiert nie, deshalb entfällt das frühere Zusammenführen ganzer Listen.
function actRowToEntry(r){return{id:r.id,type:r.type,evTitle:r.ev_title,evId:r.ev_id||'',detail:r.detail,ts:r.ts,user:r.actor};}
function insertActivityEntry(entry){
  if(!entry||!entry.id||activityLog.some(a=>a.id===entry.id)) return false;
  activityLog.unshift(entry);
  activityLog.sort((a,b)=>String(b.ts||'').localeCompare(String(a.ts||'')));
  activityLog=activityLog.slice(0,200);
  saveActivity();
  return true;
}
async function loadActivityFromSupabase(){
  const{data,error}=await sb.from(T_ACT).select('id,type,ev_title,ev_id,detail,ts,actor').order('ts',{ascending:false}).limit(200);
  if(error){reportSyncError('Aktivitäten konnten nicht geladen werden',error,true);return false;}
  activityLog=(data||[]).map(actRowToEntry);
  saveActivity();
  return true;
}
// evId verweist auf den Termin, zu dem der Eintrag gehört. Er bleibt leer,
// wo es keinen gibt (Zahlungen) oder keinen mehr geben kann (gelöschte Termine).
async function logActivity(type,evTitle,detail,evId){
  const entry={id:'act_'+Date.now()+'_'+Math.random().toString(36).slice(2,8),type,evTitle,evId:evId||'',detail,ts:new Date().toISOString(),user:currentUser||null};
  insertActivityEntry(entry);
  renderActivity();renderAktuellIfActive();
  const{error}=await sb.from(T_ACT).insert({id:entry.id,type,ev_title:evTitle,ev_id:evId||null,detail,ts:entry.ts,actor:currentUser||null});
  if(error) reportSyncError('Aktivität konnte nicht übertragen werden',error);
}
async function clearActivity(){
  if(!confirm('Aktivitätsprotokoll löschen?'))return;
  const{error}=await sb.from(T_ACT).delete().neq('id','');
  if(error){reportSyncError('Protokoll konnte nicht gelöscht werden',error);return;}
  activityLog=[];saveActivity();renderActivity();renderAktuellIfActive();showToast('Protokoll gelöscht');
}
function fmtAbsTime(iso){
  if(!iso)return '';
  const d=new Date(iso);
  const pad=n=>String(n).padStart(2,'0');
  return `${pad(d.getDate())}.${pad(d.getMonth()+1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtRelTime(iso){
  if(!iso)return '';
  const diff=Date.now()-new Date(iso).getTime();
  const m=Math.floor(diff/60000),h=Math.floor(diff/3600000),d=Math.floor(diff/86400000);
  if(d>0)return `vor ${d} Tag${d>1?'en':''}`;
  if(h>0)return `vor ${h} Std.`;
  if(m>0)return `vor ${m} Min.`;
  return 'gerade eben';
}
// Solange die Kostenfunktion abgeschaltet ist, sollen auch die bereits
// protokollierten Kosten- und Zahlungsvorgänge nicht mehr im Update-Feed
// erscheinen. Gefiltert wird ausschließlich die Anzeige — das Protokoll
// selbst bleibt vollständig erhalten.
function isKostenActivity(a){
  return ((a&&a.evTitle)||'')==='Zahlung'||/^Ausgabe: /.test((a&&a.detail)||'');
}
function visibleActivity(){
  if(FEATURE_KOSTEN) return activityLog;
  return activityLog.filter(a=>!isKostenActivity(a)).map(a=>{
    const raw=String(a.detail||'');
    const sep=raw.includes('\n')?'\n':' · ';
    const detail=raw.split(sep).filter(part=>part!=='Kosten geändert').join(sep);
    if(detail===a.detail) return a;
    return Object.assign({},a,{detail:detail||'Details aktualisiert'});
  });
}

// Zu welchem Termin gehört ein Protokolleintrag? Neue Einträge führen die
// Event-ID mit und sind damit auch nach einer Umbenennung eindeutig. Ältere
// Einträge kennen nur den Titel; für sie wird über den Titel aufgelöst.
// Gibt es den Termin nicht mehr, bleibt der Eintrag schlicht nicht anklickbar.
function activityEventId(a){
  if(!a) return '';
  if(a.evId&&events.some(e=>e.id===a.evId)) return a.evId;
  // Löschungen nie über den Titel auflösen: Der protokollierte Termin ist
  // fort, ein gleichnamiger noch bestehender wäre ein anderer. Ein Eintrag
  // „Termin gelöscht" würde sonst einen fremden Termin öffnen.
  if(a.type==='delete') return '';
  const title=a.evTitle||'';
  if(!title) return '';
  const hits=events.filter(e=>e.title===title);
  if(hits.length===1) return hits[0].id;
  if(!hits.length) return '';
  // Mehrere Termine gleichen Titels: der zeitlich nächstgelegene passt am ehesten.
  const ref=Date.parse(a.ts||'')||0;
  const dist=e=>Math.abs((Date.parse(evPrimaryDate(e)||'')||0)-ref);
  return hits.slice().sort((x,y)=>dist(x)-dist(y))[0].id;
}

// Gemeinsames Markup für Update-Feed und Update-Übersicht: Einträge mit
// auflösbarem Termin öffnen dessen Vorschau. Das große Symbol zeigt die Art
// der (wichtigsten) Änderung; bei mehreren Änderungen steht jede in einer
// eigenen Zeile mit eigenem Symbol.
function activityItemHtml(a){
  const lines=activityLines(a);
  let main;
  if(a.type==='create') main={icon:'plus',cls:'ai-create'};
  else if(a.type==='delete') main={icon:'trash',cls:'ai-delete'};
  else if(a.type==='todo') main={icon:'check',cls:'ai-todo'};
  else main=changeKind(lines[0]||'');
  const who=a.user==='toja'?'Toja':a.user==='johann'?'Johann':null;
  const personBadge=who?`<span style="font-weight:700;color:${a.user==='toja'?'var(--toja-color)':'var(--johann-color)'}">${who}</span> · `:'';
  const evId=activityEventId(a);
  const link=evId?` activity-item-link" data-action="openPreview" data-ev-id="${esc(evId)}" role="button" tabindex="0" title="Termin öffnen`:'';
  const MAX=5;
  let detailHtml='';
  if(lines.length>1){
    detailHtml=`<div class="act-lines">${lines.slice(0,MAX).map(l=>`<div class="act-line">${svgIcon(changeKind(l).icon)}<span>${esc(l)}</span></div>`).join('')}
      ${lines.length>MAX?`<div class="act-more">+${lines.length-MAX} weitere Änderung${lines.length-MAX>1?'en':''}</div>`:''}</div>`;
  } else if(lines.length){
    detailHtml=`<div class="activity-detail">${esc(lines[0])}</div>`;
  }
  return `<div class="activity-item${link}">
    <div class="activity-icon ${main.cls}">${svgIcon(main.icon)}</div>
    <div class="activity-body">
      <div class="activity-title">${esc(a.evTitle)||'—'}</div>
      ${detailHtml}
      <div class="activity-time">${personBadge}${fmtRelTime(a.ts)} · ${fmtAbsTime(a.ts)}</div>
    </div>
    ${evId?'<div class="activity-chevron" aria-hidden="true">›</div>':''}
  </div>`;
}

function renderActivity(){
  const c=document.getElementById('activityFeed');if(!c)return;
  const acts=visibleActivity();
  if(!acts.length){
    c.innerHTML=`<div class="activity-empty"><div class="activity-empty-text">Noch keine Aktivität aufgezeichnet</div></div>`;
    return;
  }
  c.innerHTML=acts.map(activityItemHtml).join('');
}
let activeStatusFilters=new Set(),activeOwnerFilters=new Set();
// Suche und offenes Filter-Dropdown in „Alle Termine“ (siehe FILTER / SUCHE)
let searchQuery='',openFdd=null,_overviewIds=null;

// AUTH
function detectPerson(user){
  return user.user_metadata?.person||null;
}

function bindStaticHandlers(){
  // Form element listeners (can't use delegation for onchange/oninput on specific IDs)
  const q=(id,ev,fn)=>{const el=document.getElementById(id);if(el)el.addEventListener(ev,fn);};
  q('f_owner','change',syncOwnerRestrictions);
  q('f_dateTo','change',autoDetectMultiday);
  q('f_allday','change',toggleAllday);
  q('f_dateFrom','change',suggestDateTo);
  q('f_dateFrom','change',syncSubDates);
  q('f_dateTo','change',()=>setSuggestedDateTo(''));
  q('f_location','input',function(){addrSearch(this,'f_location_dd','f_lat','f_lon');});
  q('f_dresscode','input',syncSubDressPlaceholders);
  q('searchInput','input',onSearchInput);
  q('searchInput','keydown',e=>{if(e.key==='Escape'){e.preventDefault();if(searchQuery)clearSearch();else e.target.blur();}});
  // Drag-drop on file drop area
  const fd=document.getElementById('fileDropArea');
  if(fd){
    fd.addEventListener('dragover',handleDragOver);
    fd.addEventListener('dragleave',handleDragLeave);
    fd.addEventListener('drop',handleDrop);
  }
  // File input onchange
  const fi=document.getElementById('fileInput');
  if(fi) fi.addEventListener('change',function(){handleFiles(this);});
  // Ersatzdarstellung für das Google-Maps-Symbol. Stand als onerror-Attribut im
  // HTML und wurde von der CSP blockiert, die Ersatzdarstellung kam nie.
  const gi=document.getElementById('gmapsIcon');
  if(gi){
    const fallback=()=>{if(gi.parentNode)gi.replaceWith(document.createTextNode('G'));};
    gi.addEventListener('error',fallback);
    if(gi.complete&&gi.naturalWidth===0) fallback();
  }
}
// Blendet die im Markup mit data-feature markierten Bereiche aus, solange
// der zugehörige Schalter aus ist.
function applyFeatureFlags(){
  if(FEATURE_KOSTEN) return;
  document.querySelectorAll('[data-feature="kosten"]').forEach(el=>{el.style.display='none';});
}

function initApp(user){
  currentUser=detectPerson(user);
  bindStaticHandlers();
  document.getElementById('lockScreen').style.display='none';
  document.getElementById('lockForm').style.display='none';
  document.getElementById('lockLoading').style.display='block';
  document.getElementById('app').classList.add('visible');
  const n=new Date();calY=n.getFullYear();calM=n.getMonth();
  // Chip im Header
  const name=currentUser==='toja'?'Toja':currentUser==='johann'?'Johann':(user.email||'');
  ['userChipName','userMenuName'].forEach(id=>{const el=document.getElementById(id);if(el)el.textContent=name;});
  activeOwnerFilters=new Set();
  activeStatusFilters=new Set();
  loadActivity();
  loadData();
}

async function signIn(){
  const email=document.getElementById('pwEmail').value.trim();
  const pw=document.getElementById('pwInput').value;
  const errEl=document.getElementById('pwError');
  errEl.textContent='';
  if(!email||!pw){errEl.textContent='Bitte E-Mail und Passwort eingeben';return;}
  const btn=document.querySelector('.lock-btn');
  btn.textContent='…';btn.disabled=true;
  const {data,error}=await sb.auth.signInWithPassword({email,password:pw});
  btn.textContent='Anmelden';btn.disabled=false;
  if(error){errEl.textContent='Falsches Passwort oder unbekannte E-Mail';return;}
  initApp(data.user);
}

// Schickt einen Link zum Zurücksetzen an die eingegebene Adresse. Die Antwort
// verrät bewusst nicht, ob es zu der Adresse ein Konto gibt.
async function forgotPassword(){
  const email=document.getElementById('pwEmail').value.trim();
  const errEl=document.getElementById('pwError');
  errEl.classList.remove('ok');
  if(!email){errEl.textContent='Bitte zuerst die E-Mail-Adresse eingeben';document.getElementById('pwEmail').focus();return;}
  const btn=document.querySelector('.lock-forgot');
  btn.disabled=true;
  const {error}=await sb.auth.resetPasswordForEmail(email,{redirectTo:location.origin+location.pathname});
  if(error){
    btn.disabled=false;
    errEl.textContent=error.status===429?'Zu viele Anfragen – bitte später erneut versuchen':'Senden fehlgeschlagen: '+error.message;
    return;
  }
  errEl.classList.add('ok');
  errEl.textContent='Falls ein Konto existiert, ist ein Link zum Zurücksetzen unterwegs. Bitte Postfach prüfen.';
  setTimeout(()=>{btn.disabled=false;},60000);
}

function openPwModal(recovery){
  document.getElementById('pwModalTitle').textContent=recovery?'Neues Passwort festlegen':'Passwort ändern';
  document.getElementById('pwModal').classList.add('open');
}

async function signOut(){
  appInitialized=false;
  // Sync-Zustand vollständig zurücksetzen, sonst schreibt eine neue Anmeldung
  // gegen einen Kanal und einen Cache der vorherigen Sitzung.
  remoteReady=false;
  if(syncRetryTimer){clearInterval(syncRetryTimer);syncRetryTimer=null;}
  if(syncChannel){try{sb.removeChannel(syncChannel);}catch(e){}syncChannel=null;}
  attUrlCache.clear();
  await sb.auth.signOut();
  currentUser=null;
  events=[];activityLog=[];
  try{localStorage.removeItem(SK);}catch(e){}
  try{localStorage.removeItem(ACT_KEY);}catch(e){}
  document.getElementById('pwInput').value='';
  document.getElementById('pwEmail').value='';
  // showLockScreen() wird durch onAuthStateChange(SIGNED_OUT) getriggert
}

// Zwei Menüs in der Kopfzeile: ☰ = weitere Ansichten, Name = Konto
function toggleHeaderMenu(menuId,btnId,e){
  e.stopPropagation();
  const m=document.getElementById(menuId);
  const open=m.style.display==='none';
  closeHamburger();closeUserMenu();
  if(open){m.style.display='block';document.getElementById(btnId)?.setAttribute('aria-expanded','true');}
}
function toggleHamburger(e){toggleHeaderMenu('hamburgerMenu','hamburgerBtn',e);}
function toggleUserMenu(e){toggleHeaderMenu('userMenu','userChip',e);}
function closeHamburger(){
  const m=document.getElementById('hamburgerMenu');if(m)m.style.display='none';
  document.getElementById('hamburgerBtn')?.setAttribute('aria-expanded','false');
}
function closeUserMenu(){
  const m=document.getElementById('userMenu');if(m)m.style.display='none';
  document.getElementById('userChip')?.setAttribute('aria-expanded','false');
}
function openMenuView(tab){closeHamburger();switchTab(tab);}
function toggleCardMenu(evId,e){
  e.stopPropagation();
  document.querySelectorAll('.card-menu.open').forEach(m=>{if(m.id!=='cm_'+evId)m.classList.remove('open');});
  document.getElementById('cm_'+evId)?.classList.toggle('open');
}
document.addEventListener('click',e=>{
  closeHamburger();closeUserMenu();
  if(!e.target.closest('.fdd')) closeFdd();
  document.querySelectorAll('.card-menu.open').forEach(m=>m.classList.remove('open'));
});

async function changePassword(){
  const pw=document.getElementById('pwNew').value;
  const pw2=document.getElementById('pwConfirm').value;
  const err=document.getElementById('pwModalError');
  err.textContent='';
  if(pw.length<6){err.textContent='Mindestens 6 Zeichen';return;}
  if(pw!==pw2){err.textContent='Passwörter stimmen nicht überein';return;}
  const btn=document.querySelector('#pwModal .btn-primary');
  btn.textContent='…';btn.disabled=true;
  const {error}=await sb.auth.updateUser({password:pw});
  btn.textContent='Speichern';btn.disabled=false;
  if(error){err.textContent='Fehler: '+error.message;return;}
  closeModal('pwModal');
  document.getElementById('pwNew').value='';
  document.getElementById('pwConfirm').value='';
  showToast('Passwort erfolgreich geändert');
}

// Auth-State-Handler — feuert bei Seitenload, Token-Refresh und Logout automatisch
let appInitialized=false;
sb.auth.onAuthStateChange((event,session)=>{
  if(event==='SIGNED_IN'||event==='INITIAL_SESSION'||event==='TOKEN_REFRESHED'){
    if(session?.user){
      if(!appInitialized){appInitialized=true;initApp(session.user);}
      else currentUser=detectPerson(session.user); // stille Token-Aktualisierung
    } else {
      showLockScreen();
    }
  } else if(event==='PASSWORD_RECOVERY'){
    // Über den Link aus der Mail angemeldet: direkt neues Passwort abfragen.
    if(session?.user&&!appInitialized){appInitialized=true;initApp(session.user);}
    openPwModal(true);
  } else if(event==='SIGNED_OUT'){
    showLockScreen();
  }
});

function showLockScreen(){
  appInitialized=false;
  document.getElementById('lockScreen').style.display='flex';
  document.getElementById('lockLoading').style.display='none';
  document.getElementById('lockForm').style.display='block';
  document.getElementById('app').classList.remove('visible');
}

document.getElementById('pwInput').addEventListener('keydown',e=>{if(e.key==='Enter')signIn();});
document.getElementById('pwEmail').addEventListener('keydown',e=>{if(e.key==='Enter')document.getElementById('pwInput').focus();});

// ── STORAGE ──
// Termine liegen als eine Zeile pro Termin in nous_event. Früher lag der gesamte
// Bestand in einem einzigen JSON-Blob: wer zuletzt speicherte, schrieb seine
// komplette Liste zurück und löschte damit die zwischenzeitlich vom anderen
// angelegten Termine. Zeilenweise Speicherung macht paralleles Arbeiten an
// verschiedenen Terminen konfliktfrei.

// Vor dem ersten erfolgreichen Laden darf nichts geschrieben werden: der lokale
// Cache kann veraltet sein und würde neuere Serverstände überschreiben.
let remoteReady=false;
let syncRetryTimer=null;

function setSyncState(ok){
  const el=document.getElementById('syncWarning');
  if(el) el.classList.toggle('vis',!ok);
}
// Sync-Fehler wurden bisher stillschweigend verschluckt — die App meldete
// „Gespeichert“, obwohl nichts beim anderen ankam. Jetzt werden sie sichtbar.
// Fehlgeschlagene Hintergrund-Abgleiche zeigen nur das Banner: sie laufen
// wiederholt, eine Meldung pro Versuch wäre reine Belästigung. Eine vom
// Nutzer ausgelöste Aktion meldet sich dagegen immer.
function reportSyncError(msg,err,quiet){
  console.error('[nous] '+msg,err);
  if(!quiet) showToast(msg);
  setSyncState(false);
}
function syncGuard(){
  if(remoteReady) return true;
  showToast('Synchronisierung läuft noch — bitte einen Moment');
  return false;
}
function renderAktuellIfActive(){
  try{if(document.getElementById('view-aktuell').classList.contains('active'))renderAktuell();}catch(e){}
}

// localStorage ist nur ein Anzeige-Cache für den Kaltstart. Anhänge gehören
// nicht hinein — sie sprengen das Quota, und der Fehler bliebe unbemerkt.
function slimAttachments(list){
  return (list||[]).map(a=>{
    const o={name:a.name,type:a.type};
    if(a.path)o.path=a.path;
    if(a.size)o.size=a.size;
    return o;
  });
}
const PAY_SK='nous_payments_v1';
function cacheEvents(){
  try{
    localStorage.setItem(SK,JSON.stringify(events.map(ev=>Object.assign({},ev,{attachments:slimAttachments(ev.attachments)}))));
    localStorage.setItem(PAY_SK,JSON.stringify(payments));
  }catch(e){console.warn('[nous] Events konnten nicht lokal zwischengespeichert werden',e);}
}
function readPaymentsRow(r){
  const list=r&&r.data&&r.data.payments;
  return Array.isArray(list)?list:[];
}
async function persistPayments(){
  if(!remoteReady) return false;
  const{error}=await sb.from(T_EVENT).upsert({id:LEDGER_ID,data:{ledger:true,payments},updated_by:currentUser||null});
  if(error){reportSyncError('Zahlung konnte nicht gespeichert werden',error);return false;}
  setSyncState(true);
  return true;
}

function rowToEvent(r){return Object.assign({},r.data,{id:r.id,updatedAt:r.updated_at});}
function eventToRow(ev){
  const data=Object.assign({},ev,{attachments:slimAttachments(ev.attachments)});
  delete data.updatedAt; // steht als Spalte in der Zeile, gesetzt von der Datenbank
  return {id:ev.id,data,updated_by:currentUser||null};
}

function renderEverything(){
  renderAll();
  try{if(document.getElementById('view-calendar').classList.contains('active'))renderCal();}catch(e){console.warn('[nous] renderCal fehlgeschlagen',e);}
  renderAktuellIfActive();
  try{if(document.getElementById('view-offen').classList.contains('active'))renderOffen();}catch(e){console.warn('[nous] renderOffen fehlgeschlagen',e);}
  if(FEATURE_KOSTEN){try{if(document.getElementById('view-kosten').classList.contains('active'))renderKosten();}catch(e){console.warn('[nous] renderKosten fehlgeschlagen',e);}}
  updateOpenBadge();
  renderDetailPane();
  hydrateAttachmentImages();
}
// Lokal zwischenspeichern und neu zeichnen. Das Schreiben zum Server erfolgt
// bewusst getrennt über persistEvent(), damit Fehler dort auffallen.
function saveData(){cacheEvents();renderEverything();}

async function persistEvent(ev){
  if(!remoteReady) return false;
  const{error}=await sb.from(T_EVENT).upsert(eventToRow(ev));
  if(error){reportSyncError('Termin konnte nicht gespeichert werden',error);return false;}
  setSyncState(true);
  return true;
}
// Weiches Löschen: die Zeile bleibt mit deleted=true stehen, damit das Löschen
// auch Geräte erreicht, die zwischenzeitlich offline waren.
async function persistEventDeleted(id){
  if(!remoteReady) return false;
  const{error}=await sb.from(T_EVENT).update({deleted:true,updated_by:currentUser||null}).eq('id',id);
  if(error){reportSyncError('Termin konnte nicht gelöscht werden',error);return false;}
  setSyncState(true);
  return true;
}

async function loadEventsFromSupabase(){
  const{data,error}=await sb.from(T_EVENT).select('id,data,updated_at,deleted');
  if(error){reportSyncError('Termine konnten nicht geladen werden',error,true);return false;}
  const rows=(data||[]).filter(r=>!r.deleted);
  payments=readPaymentsRow(rows.find(r=>r.id===LEDGER_ID));
  events=rows.filter(r=>r.id!==LEDGER_ID).map(rowToEvent);
  cacheEvents();
  return true;
}

// Der Server ist die Wahrheit: eingehende Zeilen werden unverändert übernommen.
function applyEventRow(r){
  if(r.id===LEDGER_ID){payments=r.deleted?[]:readPaymentsRow(r);return true;}
  const i=events.findIndex(e=>e.id===r.id);
  if(r.deleted){if(i<0)return false;events.splice(i,1);return true;}
  const ev=rowToEvent(r);
  if(i<0)events.push(ev);else events[i]=ev;
  return true;
}
function removeEventRow(id){
  const i=id?events.findIndex(e=>e.id===id):-1;
  if(i<0) return false;
  events.splice(i,1);
  return true;
}

async function reloadFromSupabase(){
  const ok=await loadEventsFromSupabase();
  if(ok){setSyncState(true);renderEverything();}
  return ok;
}
async function reloadActivityFromSupabase(){
  const ok=await loadActivityFromSupabase();
  if(ok){renderActivity();renderAktuellIfActive();}
  return ok;
}

// Solange der erste Ladeversuch scheitert, bleibt die App schreibgesperrt.
// Ohne Wiederholung bliebe sie das bis zum nächsten Neustart.
function scheduleSyncRetry(){
  if(syncRetryTimer) return;
  syncRetryTimer=setInterval(async()=>{
    if(!await loadEventsFromSupabase()) return;
    clearInterval(syncRetryTimer);syncRetryTimer=null;
    remoteReady=true;setSyncState(true);renderEverything();
    await reloadActivityFromSupabase();
    migrateLegacyAttachments();
  },15000);
}

let syncChannel=null;
function subscribeRealtime(){
  if(syncChannel){try{sb.removeChannel(syncChannel);}catch(e){}syncChannel=null;}
  // Realtime muss das Zugriffstoken der Sitzung kennen, sonst filtert RLS alles weg.
  try{Promise.resolve(sb.realtime.setAuth()).catch(e=>console.warn('[nous] Realtime-Auth',e));}
  catch(e){console.warn('[nous] Realtime-Auth',e);}
  syncChannel=sb.channel('nous-sync')
    .on('postgres_changes',{event:'*',schema:'public',table:T_EVENT},payload=>{
      let changed=false;
      if(payload.eventType==='DELETE') changed=removeEventRow(payload.old&&payload.old.id);
      else if(payload.new&&payload.new.id) changed=applyEventRow(payload.new);
      if(changed){cacheEvents();renderEverything();}
    })
    .on('postgres_changes',{event:'INSERT',schema:'public',table:T_ACT},payload=>{
      if(payload.new&&insertActivityEntry(actRowToEntry(payload.new))){renderActivity();renderAktuellIfActive();}
    })
    .subscribe(status=>{
      console.log('[Supabase] Realtime:',status);
      // Nach (Wieder-)Verbinden vollständig nachladen: während der Unterbrechung
      // gesendete Änderungen werden nicht nachgeliefert.
      if(status==='SUBSCRIBED'&&remoteReady){reloadFromSupabase();reloadActivityFromSupabase();}
      if(status==='CHANNEL_ERROR'||status==='TIMED_OUT') setSyncState(false);
    });
}

async function loadData(){
  try{const l=localStorage.getItem(SK);if(l)events=JSON.parse(l);}catch(e){console.warn('[nous] localStorage Fehler',e);}
  try{const l=localStorage.getItem(PAY_SK);if(l)payments=JSON.parse(l);}catch(e){console.warn('[nous] localStorage Fehler',e);}
  renderAll();renderCal();renderAktuell();updateOpenBadge();
  const[evOk]=await Promise.all([loadEventsFromSupabase(),loadActivityFromSupabase()]);
  remoteReady=evOk;
  setSyncState(evOk);
  renderEverything();renderActivity();
  subscribeRealtime();
  if(evOk) migrateLegacyAttachments();
  else scheduleSyncRetry();
}

// Beim Zurückkehren in den Tab neu laden (z.B. nach Gerätewechsel)
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&appInitialized){reloadFromSupabase();reloadActivityFromSupabase();}
});

// TABS
// Feste Tabs; alle übrigen Ansichten öffnen sich über ☰ (MENU_TABS)
const TABS_ORDER=['aktuell','calendar','overview'];
const MENU_TABS={offen:'Offene Punkte',kosten:'Kosten'};
// Kurzform für schmale Bildschirme, damit „+ Termin“ in der Leiste bleibt
const MENU_TABS_SHORT={offen:'Offen'};
let timeFilter='all';
let currentTab='aktuell';

function switchTab(n,el){
  if(n==='kosten'&&!FEATURE_KOSTEN){n='aktuell';el=null;}
  if(n==='todos'||n==='invites') n='offen'; // frühere Ansichten
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
  if(el&&el.classList.contains('tab')) el.classList.add('active');
  else{const te=document.querySelector(`.tab[data-tab="${n}"]`);if(te)te.classList.add('active');}
  // Über ☰ geöffnete Ansicht als zusätzlichen, aktiven Tab anzeigen
  const extra=document.getElementById('tabExtra');
  if(extra){
    const long=MENU_TABS[n]||'',short=MENU_TABS_SHORT[n]||long;
    extra.innerHTML=long?(short!==long?`<span class="te-long">${esc(long)}</span><span class="te-short">${esc(short)}</span>`:esc(long)):'';
    extra.style.display=long?'':'none';
    extra.classList.toggle('active',!!long);
    extra.closest('.tabs')?.classList.toggle('has-extra',!!long);
  }
  document.querySelectorAll('.ham-nav').forEach(x=>x.classList.toggle('active',x.dataset.tab===n));
  document.getElementById('view-'+n).classList.add('active');
  currentTab=n;
  openFdd=null;
  if(n==='overview') renderFilterBars();
  if(n==='calendar') renderCal();
  else if(n==='aktuell') renderAktuell();
  else if(n==='offen') renderOffen();
  else if(n==='kosten') renderKosten();
  else renderAll();
  renderDetailPane();
}

// Swipe-Navigation zwischen Tabs (iOS)
(function(){
  let sx=0,sy=0;
  document.addEventListener('touchstart',e=>{sx=e.touches[0].clientX;sy=e.touches[0].clientY;},{passive:true});
  document.addEventListener('touchend',e=>{
    const dx=e.changedTouches[0].clientX-sx;
    const dy=e.changedTouches[0].clientY-sy;
    if(Math.abs(dx)<52||Math.abs(dy)>Math.abs(dx)*0.65)return;
    // Nicht im Map-Modal oder innerhalb scrollbarer Elemente
    const target=e.target;
    if(target.closest('#mapModal,.modal-overlay.open,.cal-grid,.modal-body,.yc-scroll'))return;
    const idx=TABS_ORDER.indexOf(currentTab);
    if(idx<0) return; // in den ☰-Ansichten kein Wischen
    if(dx<0&&idx<TABS_ORDER.length-1) switchTab(TABS_ORDER[idx+1],null);
    else if(dx>0&&idx>0) switchTab(TABS_ORDER[idx-1],null);
  },{passive:true});
})();

// Konflikt antippen: Kalender auf diesem Tag öffnen
function openConflictDay(ds){
  const d=new Date(ds+'T00:00:00');
  calY=d.getFullYear();calM=d.getMonth();_ycScrolledYear=null;
  switchTab('calendar');showCalDay(ds);
  if(calMode==='year') scrollYearCalTo(ds);
}
/// Kalender: Zurück zu Heute
function calToday(){
  const n=new Date();calY=n.getFullYear();calM=n.getMonth();
  _ycScrolledYear=null; // Jahresansicht springt wieder zu heute
  renderCal();showCalDay(_ds(n));
}

// ── ADDRESS AUTOCOMPLETE ──
const addrTimers={};
function addrSearch(input,dropdownId,latId,lonId){
  const q=input.value.trim();
  const dd=document.getElementById(dropdownId);
  if(!dd) return;
  if(q.length<3){dd.classList.remove('open');dd.innerHTML='';return;}
  clearTimeout(addrTimers[dropdownId]);
  // Store input reference on dropdown for later
  dd._inputEl=input;
  dd._latId=latId;
  dd._lonId=lonId;
  addrTimers[dropdownId]=setTimeout(async()=>{
    try{
      const url=`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=5&addressdetails=1`;
      const r=await fetch(url);
      const data=await r.json();
      if(!data.length){dd.classList.remove('open');return;}
      dd.innerHTML=data.map(item=>{
        const formatted=formatNominatimAddress(item.address,item.address?.country_code);
        const stored=formatted||(item.display_name.split(', ').slice(0,5).join(', '));
        const country=item.address?.country||'';
        return `<div class="addr-option"
          data-name="${stored.replace(/"/g,'&quot;').replace(/'/g,'&#39;')}"
          data-lat="${item.lat}"
          data-lon="${item.lon}">
          <strong>${esc(formatted||stored)}</strong>${country?'<br><span style="color:var(--text3);font-size:0.74rem">'+esc(country)+'</span>':''}
        </div>`;
      }).join('');
      // Attach click handlers directly (no inline onclick — avoids escaping issues)
      dd.querySelectorAll('.addr-option').forEach(opt=>{
        opt.addEventListener('mousedown',e=>{e.preventDefault();selectAddrEl(opt,dd);});
        opt.addEventListener('touchend',e=>{e.preventDefault();selectAddrEl(opt,dd);});
      });
      dd.classList.add('open');
    }catch(e){console.warn('[nous] Adressvorschlag fehlgeschlagen',e);}
  },300);
}

function selectAddrEl(option,dd){
  const name=option.dataset.name;
  const lat=option.dataset.lat;
  const lon=option.dataset.lon;
  // Set the input value
  if(dd._inputEl) dd._inputEl.value=name;
  // Set hidden lat/lon
  if(dd._latId){const el=document.getElementById(dd._latId);if(el)el.value=lat;}
  if(dd._lonId){const el=document.getElementById(dd._lonId);if(el)el.value=lon;}
  // Also handle class-based lat/lon (subevents, accoms)
  if(dd._inputEl){
    const wrap=dd._inputEl.closest('.addr-wrap');
    if(wrap){
      const latHid=wrap.querySelector('input[type=hidden].sub-lat,input[type=hidden].ac-lat');
      const lonHid=wrap.querySelector('input[type=hidden].sub-lon,input[type=hidden].ac-lon');
      if(latHid) latHid.value=lat;
      if(lonHid) lonHid.value=lon;
    }
  }
  dd.classList.remove('open');
  dd.innerHTML='';
}

// Keep old selectAddr as alias for any remaining inline calls
function selectAddr(option,dropdownId,latId,lonId){
  const dd=document.getElementById(dropdownId);
  if(dd){dd._latId=latId;dd._lonId=lonId;selectAddrEl(option,dd);}
}

// Close dropdowns on outside click
document.addEventListener('click',e=>{
  if(!e.target.closest('.addr-wrap')) document.querySelectorAll('.addr-dropdown.open').forEach(d=>d.classList.remove('open'));
});

// ── UNTERKUNFT ──
let accomCnt=0;
function addAccom(data){
  accomCnt++;
  const id='accom_'+accomCnt;
  const container=document.getElementById('accomContainer');
  if(!container) return;
  const n=container.children.length+1;
  const div=document.createElement('div');
  div.className='accom-item'; div.id=id;
  div.innerHTML=`
    <div class="accom-item-head">
      <span class="accom-num">Unterkunft ${n}</span>
      <button type="button" class="remove-btn" data-action="removeSelf" data-target="${id}">✕</button>
    </div>
    <div class="form-row" style="margin-bottom:8px">
      <div class="form-group"><label>Name</label><input type="text" class="ac-name" placeholder="z.B. Hotel Miramar" value="${esc(data?.name||'')}"></div>
      <div class="form-group"><label>Buchungsreferenz</label><input type="text" class="ac-ref" placeholder="z.B. BK123456" value="${esc(data?.ref||'')}"></div>
    </div>
    <div class="form-group" style="margin-bottom:8px"><label>Adresse</label>
      <div class="addr-wrap">
        <input type="text" class="ac-addr" placeholder="Adresse suchen…" autocomplete="off" value="${esc(data?.addr||'')}"
          data-action="addrSearchInput" data-dd="acdd_${id}" data-lat="aclat_${id}" data-lon="aclon_${id}">
        <input type="hidden" class="ac-lat" value="${esc(data?.lat||'')}">
        <input type="hidden" class="ac-lon" value="${esc(data?.lon||'')}">
        <div class="addr-dropdown" id="acdd_${id}"></div>
      </div>
    </div>
    <div class="form-row" style="margin-bottom:8px">
      <div class="form-group"><label>Check-in Datum</label><input type="date" class="ac-cin-date" value="${esc(data?.cinDate||'')}"></div>
      <div class="form-group"><label>Check-in Zeit</label><input type="time" class="ac-cin-time" value="${esc(data?.cinTime||'')}"></div>
    </div>
    <div class="form-row" style="margin-bottom:8px">
      <div class="form-group"><label>Check-out Datum</label><input type="date" class="ac-cout-date" value="${esc(data?.coutDate||'')}"></div>
      <div class="form-group"><label>Check-out Zeit</label><input type="time" class="ac-cout-time" value="${esc(data?.coutTime||'')}"></div>
    </div>
    <div class="form-group" style="margin-bottom:8px"><label>Buchungslink</label><input type="text" class="ac-link" placeholder="https://…" value="${esc(data?.link||'')}"></div>
    <div class="form-group"><label>Notizen</label><textarea class="ac-notes" style="min-height:52px" placeholder="Notizen zur Unterkunft…">${esc(data?.notes||'')}</textarea></div>`;
  container.appendChild(div);
}

function collectAccoms(){
  return Array.from(document.querySelectorAll('#accomContainer .accom-item')).map(item=>({
    name:item.querySelector('.ac-name')?.value||'',
    ref:item.querySelector('.ac-ref')?.value||'',
    addr:item.querySelector('.ac-addr')?.value||'',
    lat:item.querySelector('.ac-lat')?.value||'',
    lon:item.querySelector('.ac-lon')?.value||'',
    cinDate:item.querySelector('.ac-cin-date')?.value||'',
    cinTime:item.querySelector('.ac-cin-time')?.value||'',
    coutDate:item.querySelector('.ac-cout-date')?.value||'',
    coutTime:item.querySelector('.ac-cout-time')?.value||'',
    link:item.querySelector('.ac-link')?.value||'',
    notes:item.querySelector('.ac-notes')?.value||''
  })).filter(a=>a.name||a.addr);
}

// ── MAP ──
let mapInstance=null;
const STATUS_COLORS={save:'#c9a600',zugesagt:'#0f6cbd',teilweise:'#d07000',alles:'#107c10',final:'#107c10'};

// Karte lohnt sich, sobald irgendein Ort hinterlegt ist – auch ohne gespeicherte
// Koordinaten, denn diese werden beim Öffnen der Karte nachgeschlagen.
function eventHasMapData(ev){
  if(!ev) return false;
  if((ev.lat&&ev.lon)||ev.location) return true;
  if((ev.accommodations||[]).some(a=>(a.lat&&a.lon)||a.addr)) return true;
  if((ev.subevents||[]).some(s=>(s.lat&&s.lon)||s.location)) return true;
  return PERSONS.some(p=>DIRS.some(d=>{
    const raw=(ev.transport&&ev.transport[p]&&ev.transport[p][d])||[];
    const legs=Array.isArray(raw)?raw:(raw&&raw.type?[raw]:[]);
    return legs.some(l=>l&&(l.type==='flug'||l.type==='zug')&&l.data&&(l.data.from||l.data.to));
  }));
}

// Geocoding mit lokalem Cache – hält die Nominatim-Last klein und macht
// wiederholtes Öffnen der Karte schnell.
const GEOCACHE_KEY='nous_geocache_v1';
let _geoCache=null,_geoLastCall=0;
function geoCache(){
  if(_geoCache) return _geoCache;
  try{_geoCache=JSON.parse(localStorage.getItem(GEOCACHE_KEY)||'{}');}catch(e){_geoCache={};}
  if(!_geoCache||typeof _geoCache!=='object') _geoCache={};
  return _geoCache;
}
async function geocodeCached(q){
  if(!q) return null;
  const key=String(q).trim().toLowerCase();
  if(!key) return null;
  const cache=geoCache();
  if(cache[key]) return cache[key];
  // Nominatim-Nutzungsrichtlinie: maximal eine Anfrage pro Sekunde
  const wait=1000-(Date.now()-_geoLastCall);
  if(wait>0) await new Promise(r=>setTimeout(r,wait));
  _geoLastCall=Date.now();
  const url=`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=de`;
  const resp=await fetch(url);
  if(!resp.ok) return null;
  const data=await resp.json();
  if(!data||!data[0]) return null;
  const lat=parseFloat(data[0].lat),lon=parseFloat(data[0].lon);
  if(isNaN(lat)||isNaN(lon)) return null;
  cache[key]={lat,lon};
  const keys=Object.keys(cache);
  if(keys.length>300) delete cache[keys[0]];
  try{localStorage.setItem(GEOCACHE_KEY,JSON.stringify(cache));}catch(e){}
  return cache[key];
}

function openEventMap(evId){
  const ev=events.find(e=>e.id===evId); if(!ev) return;
  document.getElementById('mapModalTitle').textContent=ev.title;
  document.getElementById('mapModal').classList.add('open');

  setTimeout(async()=>{
    const container=document.getElementById('mapContainer');
    if(!container) return;
    if(mapInstance){mapInstance.remove();mapInstance=null;}

    mapInstance=L.map('mapContainer',{zoomControl:true});
    // Kachel-Quelle ohne API-Key (CartoDB-Basemaps verlangen inzwischen einen Schlüssel
    // und liefern sonst nur noch ein "API KEY REQUIRED"-Wasserzeichen zurück).
    const tiles=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{
      attribution:'&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>-Mitwirkende',
      maxZoom:19
    }).addTo(mapInstance);
    let tileErrLogged=false;
    tiles.on('tileerror',()=>{ if(!tileErrLogged){tileErrLogged=true;console.warn('[nous] Kartenkacheln konnten nicht geladen werden');} });

    const markers=[];

    function mkIcon(html,size=16){
      return L.divIcon({html,className:'',iconSize:[size,size],iconAnchor:[size/2,size/2]});
    }
    // Tropfenförmiger Pin mit Symbol – ersetzt die früheren, im Code leeren Icons,
    // die zu unsichtbaren Markern geführt haben.
    function mkPin(color,glyph){
      return L.divIcon({
        className:'',
        html:`<div style="position:relative;width:28px;height:36px">`+
             `<svg width="28" height="36" viewBox="0 0 28 36" xmlns="http://www.w3.org/2000/svg">`+
             `<path d="M14 1C7.4 1 2 6.3 2 12.9 2 21.4 14 35 14 35s12-13.6 12-22.1C26 6.3 20.6 1 14 1z" fill="${color}" stroke="#fff" stroke-width="2"/></svg>`+
             `<div style="position:absolute;left:0;top:5px;width:28px;display:flex;align-items:center;justify-content:center">${glyph}</div>`+
             `</div>`,
        iconSize:[28,36],iconAnchor:[14,36],popupAnchor:[0,-32]
      });
    }
    const GLYPH_PLANE='<svg width="15" height="15" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>';
    const GLYPH_TRAIN='<svg width="15" height="15" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M12 2c-4 0-8 .5-8 4v9.5A3.5 3.5 0 0 0 7.5 19L6 20.5v.5h12v-.5L16.5 19a3.5 3.5 0 0 0 3.5-3.5V6c0-3.5-3.6-4-8-4zM7.5 17A1.5 1.5 0 1 1 9 15.5 1.5 1.5 0 0 1 7.5 17zM11 10H6V6h5zm2 0V6h5v4zm3.5 7a1.5 1.5 0 1 1 1.5-1.5 1.5 1.5 0 0 1-1.5 1.5z"/></svg>';
    const GLYPH_BED='<svg width="15" height="15" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M7 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm12-6h-8v7H3V5H1v15h2v-3h18v3h2v-9a4 4 0 0 0-4-4z"/></svg>';
    function fitMap(){
      if(!mapInstance) return;
      if(!markers.length){mapInstance.setView([48.1,11.6],5);return;}
      if(markers.length===1){mapInstance.setView(markers[0].getLatLng(),13);return;}
      mapInstance.fitBounds(L.featureGroup(markers).getBounds().pad(0.2));
    }
    // Das Modal wird eingeblendet, während die Karte entsteht: Leaflet misst dann eine
    // falsche Containergröße, wodurch Kacheln fehlen und Marker verschoben wirken.
    function refit(){
      if(!mapInstance) return;
      mapInstance.invalidateSize({animate:false});
      fitMap();
    }
    mapInstance.whenReady(()=>requestAnimationFrame(refit));
    setTimeout(refit,350);
    if(window.ResizeObserver){
      const ro=new ResizeObserver(()=>{ if(mapInstance) mapInstance.invalidateSize({animate:false}); });
      ro.observe(container);
      mapInstance.on('unload',()=>ro.disconnect());
    }

    // Hauptort
    const evIcon=mkIcon(`<div style="width:16px;height:16px;border-radius:50%;background:${STATUS_COLORS[ev.status]||'#0f6cbd'};border:3px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.35)"></div>`);
    const evDates=ev.multiday?`${fmtD(ev.dateFrom)} – ${fmtD(ev.dateTo)}`:fmtD(ev.date);
    const evPopup=`<strong>${esc(ev.title)}</strong><br>${evDates}`;
    // Orte ohne gespeicherte Koordinaten (z.B. frei eingetippte Adressen) werden
    // unten nachgeschlagen, statt einfach von der Karte zu verschwinden.
    const pending=[];
    if(ev.lat&&ev.lon){
      const m=L.marker([parseFloat(ev.lat),parseFloat(ev.lon)],{icon:evIcon}).addTo(mapInstance);
      m.bindPopup(evPopup).openPopup();
      markers.push(m);
    } else if(ev.location){
      pending.push({searchQ:resolveAddr(ev.location)||ev.location,icon:evIcon,popup:evPopup,open:true});
    }

    // Subevents
    (ev.subevents||[]).forEach(s=>{
      const icon=mkIcon(`<div style="width:12px;height:12px;border-radius:50%;background:#5c2e91;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.3)"></div>`,12);
      const popup=`<strong>${esc(s.title)||'Subevent'}</strong><br>${fmtD(s.date)}${s.time?' · '+esc(s.time):''}`;
      if(s.lat&&s.lon){
        const m=L.marker([parseFloat(s.lat),parseFloat(s.lon)],{icon}).addTo(mapInstance);
        m.bindPopup(popup);
        markers.push(m);
      } else if(s.location){
        pending.push({searchQ:s.location,icon,popup});
      }
    });

    // Unterkünfte
    (ev.accommodations||[]).forEach(ac=>{
      const icon=mkPin('#a4262c',GLYPH_BED);
      const popup=`<strong>${esc(ac.name)||'Unterkunft'}</strong>${ac.addr?'<br>'+esc(ac.addr):''}${ac.cinDate?'<br>Check-in: '+fmtD(ac.cinDate):''}`;
      if(ac.lat&&ac.lon){
        const m=L.marker([parseFloat(ac.lat),parseFloat(ac.lon)],{icon}).addTo(mapInstance);
        m.bindPopup(popup);
        markers.push(m);
      } else if(ac.addr){
        pending.push({searchQ:ac.addr,icon,popup});
      }
    });

    // Bekannte Marker sofort zeigen; alles Weitere wird unten geokodiert
    fitMap();

    // Collect relevant transport locations:
    // Anreise → arrival airport/station of the LAST leg (final destination near the event)
    // Abreise → departure airport/station of the FIRST leg (nearest to the event)
    // Connections/layovers in between are excluded.
    const seen=new Set();
    const sortByDep=legs=>[...legs].sort((a,b)=>(a.data?.dep||a.data?.time||'').localeCompare(b.data?.dep||b.data?.time||''));
    PERSONS.forEach(p=>{
      DIRS.forEach(d=>{
        const raw=(ev.transport&&ev.transport[p]&&ev.transport[p][d])||[];
        const legs=sortByDep(Array.isArray(raw)?raw:(raw&&raw.type?[raw]:[])).filter(l=>l&&l.type);
        if(!legs.length) return;
        // For Anreise: event-side airport = `to` of the last leg
        // For Abreise: event-side airport = `from` of the first leg
        const leg=d==='an'?legs[legs.length-1]:legs[0];
        if(leg.type==='flug'&&leg.data){
          const q=d==='an'?leg.data.to:leg.data.from;
          if(!q||seen.has(q)) return;
          seen.add(q);
          pending.push({searchQ:resolveAddr(q)||q,icon:mkPin('#0f6cbd',GLYPH_PLANE),popup:`<strong>${esc(q)}</strong><br>Flughafen`});
        } else if(leg.type==='zug'&&leg.data){
          const q=d==='an'?leg.data.to:leg.data.from;
          if(!q||seen.has(q)) return;
          seen.add(q);
          pending.push({searchQ:q+' Bahnhof',icon:mkPin('#038387',GLYPH_TRAIN),popup:`<strong>${esc(q)}</strong><br>Bahnhof`});
        }
      });
    });

    if(!pending.length) return;

    // Nacheinander geokodieren – Nominatim erlaubt nur eine Anfrage pro Sekunde.
    const thisMap=mapInstance;
    for(const loc of pending){
      if(mapInstance!==thisMap) return;
      try{
        const pos=await geocodeCached(loc.searchQ);
        if(!pos||mapInstance!==thisMap) continue;
        const m=L.marker([pos.lat,pos.lon],{icon:loc.icon}).addTo(mapInstance);
        m.bindPopup(loc.popup);
        if(loc.open) m.openPopup();
        markers.push(m);
        fitMap();
      }catch(e){console.warn('[nous] Kartenmarkierung konnte nicht gesetzt werden',e);}
    }

    if(mapInstance===thisMap) refit();
  },150);
}

// ── SYMBOLE ────────────────────────────────────────────────────────────
// Linien-Symbole (24er-Raster), einheitlich statt gemischter Emojis.
const ICON={
  plus:'<path d="M12 5v14M5 12h14"/>',
  trash:'<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
  check:'<path d="M20 6 9 17l-5-5"/>',
  plane:'<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
  train:'<rect x="5" y="3" width="14" height="13" rx="3"/><path d="M5 10h14M8.5 13h.01M15.5 13h.01M8 16l-2 4M16 16l2 4"/>',
  car:'<path d="M5 16h14v-4l-2-5H7l-2 5z"/><path d="M5 12h14"/><circle cx="7.5" cy="16.5" r="1.5"/><circle cx="16.5" cy="16.5" r="1.5"/>',
  route:'<circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M8.5 19H17a3.5 3.5 0 0 0 0-7H7a3.5 3.5 0 0 1 0-7h8.5"/>',
  calendar:'<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  pin:'<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/>',
  pencil:'<path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
  list:'<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  bed:'<path d="M2 4v16M2 8h17a3 3 0 0 1 3 3v9M2 17h20M6 8v9"/>',
  note:'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/>',
  clip:'<path d="m21.4 11-9.2 9.2a6 6 0 0 1-8.5-8.5l8.6-8.6a4 4 0 0 1 5.7 5.7l-8.6 8.6a2 2 0 0 1-2.8-2.8l8.5-8.5"/>',
  shirt:'<path d="M20.4 3.5 16 2a4 4 0 0 1-8 0L3.6 3.5a2 2 0 0 0-1.3 2.2l.6 3.5a1 1 0 0 0 1 .8H6v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V10h2.1a1 1 0 0 0 1-.8l.6-3.5a2 2 0 0 0-1.3-2.2z"/>',
  mail:'<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
  ticket:'<path d="M3 9a3 3 0 0 0 0 6v3a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3a3 3 0 0 0 0-6V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2z"/><path d="M13 5v2M13 11v2M13 17v2"/>',
  userx:'<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="m17 8 5 5M22 8l-5 5"/>',
  users:'<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
  euro:'<path d="M4 10h12M4 14h9M19 6a7.7 7.7 0 0 0-5.2-2A7.9 7.9 0 0 0 6 12c0 4.4 3.5 8 7.8 8 2 0 3.8-.8 5.2-2"/>',
  clock:'<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  bell:'<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
  login:'<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>',
  logout:'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  dot:'<circle cx="12" cy="12" r="3"/>'
};
function svgIcon(name){
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]||ICON.dot}</svg>`;
}
function legIconName(leg){return leg&&leg.type==='flug'?'plane':leg&&leg.type==='zug'?'train':leg&&leg.type==='auto'?'car':'route';}

// Welche Art von Änderung beschreibt eine Protokollzeile? Neue Zeilen beginnen
// mit festen Stichworten (buildChangeLines); ältere Einträge („Transport
// geändert", „Status: …") werden über dieselben Muster grob zugeordnet.
function changeKind(line){
  const t=String(line||'').trim();
  if(/^Neuer Termin/.test(t)) return {icon:'plus',cls:'ai-create'};
  if(/^Termin gelöscht/.test(t)) return {icon:'trash',cls:'ai-delete'};
  if(/^Flug\b/.test(t)) return {icon:'plane',cls:'ai-transport'};
  if(/^Zug\b/.test(t)) return {icon:'train',cls:'ai-transport'};
  if(/^Auto\b/.test(t)) return {icon:'car',cls:'ai-transport'};
  if(/^(Strecke|Transport)/.test(t)) return {icon:'route',cls:'ai-transport'};
  if(/^Teilzusage/.test(t)) return {icon:'userx',cls:'ai-status'};
  if(/^Status\b.*→ (Teilweise gebucht|Final)$/.test(t)) return {icon:'ticket',cls:'ai-status'};
  if(/^(Rückmeldung|Status|RSVP|Einladung|Zusage|Absage)/.test(t)) return {icon:'mail',cls:'ai-status'};
  if(/^Buchung/.test(t)) return {icon:'ticket',cls:'ai-status'};
  if(/^(Datum|Zeitraum|Uhrzeit|An-\/Abreise)/.test(t)) return {icon:'calendar',cls:'ai-date'};
  if(/^Ort/.test(t)) return {icon:'pin',cls:'ai-place'};
  if(/^Dresscode/.test(t)) return {icon:'shirt',cls:'ai-dress'};
  if(/^Sub-?[Ee]vent/.test(t)) return {icon:'list',cls:'ai-sub'};
  if(/^To-do/.test(t)) return {icon:'check',cls:'ai-todo'};
  if(/^Unterkunft/.test(t)) return {icon:'bed',cls:'ai-accom'};
  if(/^Notizen/.test(t)) return {icon:'note',cls:'ai-misc'};
  if(/^Anh/.test(t)) return {icon:'clip',cls:'ai-misc'};
  if(/^Titel/.test(t)) return {icon:'pencil',cls:'ai-misc'};
  if(/^Für wen/.test(t)) return {icon:'users',cls:'ai-misc'};
  if(/^(Kosten|Ausgabe|Zahlung)/.test(t)) return {icon:'euro',cls:'ai-misc'};
  return {icon:'pencil',cls:'ai-edit'};
}
// Neue Einträge trennen Änderungen per Zeilenumbruch, ältere per „ · ".
// Die Kurzbeschreibung eines neuen Termins enthält „ · " und bleibt ganz.
function activityLines(a){
  const d=String((a&&a.detail)||'');
  if(!d) return [];
  if(d.includes('\n')) return d.split('\n').filter(Boolean);
  if(a.type==='edit') return d.split(' · ').filter(Boolean);
  return [d];
}

// ── OFFENE RSVPs ───────────────────────────────────────────────────────
// Die Erinnerungsstufen (4 Wochen, 2 Wochen, 1 Tag, am Tag selbst) zeigt die
// RSVP-Liste in Aktuell: Ab 4 Wochen erscheint ein RSVP in der Vorschau, ab
// 2 Wochen gelb, ab 1 Tag rot, am Tag selbst „heute fällig".
// Alle offenen RSVPs bevorstehender Termine, aufgeteilt nach Art:
// „decide" = noch nicht zu- oder abgesagt, „send" = entschieden, aber dem
// Gastgeber noch nicht geschickt. Nach Frist sortiert, ohne Frist zuletzt.
function openRsvpItems(){
  const today=todayStr(),out=[];
  events.forEach(ev=>{
    if(!ev.hasRsvp||(evLastDate(ev)||'')<today) return;
    const open=rsvpOpenPersons(ev);
    if(!open.length) return;
    const days=ev.rsvpDeadline?daysUntil(ev.rsvpDeadline):null;
    const decide=open.filter(p=>OPEN_REPLIES.has(replyOf(ev,p)));
    const send=open.filter(p=>!OPEN_REPLIES.has(replyOf(ev,p)));
    if(decide.length) out.push({ev,kind:'decide',persons:decide,days});
    if(send.length) out.push({ev,kind:'send',persons:send,days});
  });
  const k=x=>x.days===null?1e9:x.days;
  return out.sort((a,b)=>k(a)-k(b)||(evFirstDate(a.ev)||'').localeCompare(evFirstDate(b.ev)||''));
}
// Wer muss was: „Beide", „Toja" bzw. „Beide: Zusage", „Toja: Teilzusage · Johann: Absage"
function rsvpItemWho(ev,kind,persons){
  const two=persons.length>1;
  if(kind==='decide') return two?'Beide':personLabel(persons[0]);
  const what=p=>replyOf(ev,p)==='abgesagt'?'Absage':(ev.subevents||[]).some(s=>subDeclined(s,p))?'Teilzusage':'Zusage';
  if(two&&new Set(persons.map(what)).size===1) return 'Beide: '+what(persons[0]);
  return persons.map(p=>`${personLabel(p)}: ${what(p)}`).join(' · ');
}
function rsvpItemHtml({ev,kind,persons,days}){
  const u=days===null?'':rsvpUrgency(days);
  const evDate=ev.multiday?fmtDShort(ev.dateFrom):fmtDShort(ev.date);
  const ps=esc(persons.join(','));
  const due=days===null
    ?`<div class="rsvp-item-due rsvp-nodue">keine Frist</div>`
    :`<div class="rsvp-item-due ${u}">${rsvpDueText(days)}<div style="font-size:0.68rem;font-weight:600;color:var(--text3)">${fmtDShort(ev.rsvpDeadline)}</div></div>`;
  return `<div class="rsvp-item ${u}">
    <div class="rsvp-item-row">
      ${kind==='send'?`<button type="button" class="todos-feed-cb rsvp-cb" data-action="markRsvpSent" data-ev-id="${esc(ev.id)}" data-persons="${ps}" title="Als an den Gastgeber gesendet abhaken" aria-label="${esc(ev.title)}: als gesendet abhaken"></button>`:''}
      <div class="rsvp-item-main" data-action="openPreview" data-ev-id="${esc(ev.id)}">
        <div class="rsvp-item-body">
          <div class="rsvp-item-title">${esc(ev.title)}</div>
          <div class="rsvp-item-meta">Termin ${evDate} · ${esc(rsvpItemWho(ev,kind,persons))}</div>
        </div>
        ${due}
      </div>
    </div>
    ${kind==='decide'?`<div class="rsvp-item-actions">
      <button type="button" class="rsvp-act yes" data-action="quickRsvp" data-val="zugesagt" data-ev-id="${esc(ev.id)}" data-persons="${ps}">Zusagen</button>
      <button type="button" class="rsvp-act no" data-action="quickRsvp" data-val="abgesagt" data-ev-id="${esc(ev.id)}" data-persons="${ps}">Absagen</button>
    </div>`:''}
  </div>`;
}
// ── OFFENE PUNKTE ─────────────────────────────────────────────────────
// Eine Liste für alles, was noch zu tun ist:
//   invite       neuer gemeinsamer Termin der anderen Person (Teilnehmen/Ablehnen)
//   rsvp-decide  Rückmeldung an den Gastgeber noch entscheiden
//   rsvp-send    entschieden, aber dem Gastgeber noch nicht geschickt
//   transport    zugesagt, aber noch kein Transport hinterlegt
//   hotel        zugesagt, Übernachtung nötig, aber keine Unterkunft hinterlegt
//   todo         offene To-dos laufender und kommender Termine
// Ein Punkt gilt je Termin und Art; persons sind alle, die er betrifft.
// Der rote Zähler zählt die Punkte der angemeldeten Person: Einladungen immer,
// alles andere, sobald es in den nächsten zwei Monaten fällig ist.

// Städte, erkannt am Ortstext oder, wenn der Ort über die Adresssuche
// gewählt wurde, an den Koordinaten (Umkreis NEAR_KM um die Stadtmitte)
const CITIES={
  frankfurt:{names:['frankfurt'],pos:[50.1109,8.6821]},
  berlin:{names:['berlin'],pos:[52.5200,13.4050]},
  munchen:{names:['munchen','muenchen','munich'],pos:[48.1372,11.5756]},
  koln:{names:['koln','koeln','cologne'],pos:[50.9375,6.9603]}
};
const NEAR_KM=25;
// Dort gibt es eine Bleibe: keine Frage nach der Unterkunft
const NO_HOTEL_CITIES=['berlin','munchen','frankfurt','koln'];
// Wohnort: keine Frage nach dem Transport
const HOME_CITIES=['frankfurt'];
const OP_SCOPE_SK='nous_op_scope';
let opScope=(()=>{try{return localStorage.getItem(OP_SCOPE_SK)==='all'?'all':'mine';}catch(e){return 'mine';}})();
let _offenIds=[];
const OP_ICON={invite:'users','rsvp-decide':'mail','rsvp-send':'mail',transport:'plane',hotel:'bed',todo:'check'};

function otherPerson(p){return p==='toja'?'johann':p==='johann'?'toja':null;}
function invitePendingFor(ev,p){return !!(p&&ev.invite&&ev.invite.status==='pending'&&ev.invite.to===p);}
function monthsAhead(n){const [y,m,d]=todayStr().split('-').map(Number);return _ds(new Date(y,m-1+n,d));}
// Ort des Termins, ersatzweise die Orte der Sub-Events
function checkPlace(ev){
  return normSearch(ev.location||(ev.subevents||[]).map(s=>s.location).filter(Boolean).join(' ')).trim();
}
function evCoords(ev){
  const lat=parseFloat(ev.lat),lon=parseFloat(ev.lon);
  return Number.isFinite(lat)&&Number.isFinite(lon)?[lat,lon]:null;
}
function kmBetween([a,b],[c,d]){
  const r=Math.PI/180,x=Math.sin((c-a)*r/2)**2+Math.cos(a*r)*Math.cos(c*r)*Math.sin((d-b)*r/2)**2;
  return 12742*Math.asin(Math.sqrt(x));
}
function inCity(ev,keys){
  const place=checkPlace(ev),pos=evCoords(ev);
  return keys.some(k=>{
    const c=CITIES[k];
    if(place&&c.names.some(n=>new RegExp('\\b'+n+'\\b').test(place))) return true;
    return !!pos&&kmBetween(pos,c.pos)<=NEAR_KM;
  });
}

// Teilstrecken einer Person; dazu die der anderen mit „Für beide gelten"
function personLegs(ev,p,dir){
  const tr=ev.transport||{},o=otherPerson(p);
  const own=(tr[p]&&tr[p][dir])||[],shared=((o&&tr[o]&&tr[o][dir])||[]).filter(l=>l&&l.sharedWithBoth);
  return [...own,...shared].filter(l=>l&&l.type);
}
// Stand einer Buchung für Person p: null (keine Frage nötig), 'open',
// 'entered' (hinterlegt), 'dismissed' („Schon erledigt") oder 'final'.
// Gefragt wird nur nach einer Zusage und nur für kommende Termine.
function bookingState(ev,p,kind){
  if(replyOf(ev,p)!=='zugesagt') return null;
  const r=personRange(ev,p);
  if(!r||r.from<todayStr()) return null;
  const multi=r.from!==r.to;
  const an=personLegs(ev,p,'an'),ab=personLegs(ev,p,'ab');
  const done=ev.checksDone||{};
  const fin=bookingOf(ev,p)==='final';
  if(kind==='transport'){
    // Ohne Ort lässt sich nichts beurteilen: dann nur bei mehrtägigen Terminen
    const known=!!(checkPlace(ev)||evCoords(ev));
    if(known?inCity(ev,HOME_CITIES):!multi) return null;
    return an.length||ab.length?'entered':fin?'final':done['transport:'+p]?'dismissed':'open';
  }
  // Übernachtung: mehrtägig, oder An- bzw. Abreise an einem anderen Tag
  const overnight=multi||an.some(l=>l.data&&l.data.date&&l.data.date<r.from)||ab.some(l=>l.data&&l.data.date&&l.data.date>r.to);
  if(!overnight||inCity(ev,NO_HOTEL_CITIES)) return null;
  return (ev.accommodations||[]).some(a=>a&&(a.name||a.addr))?'entered':fin?'final':done.hotel?'dismissed':'open';
}
function missingBookings(ev,p){return ['transport','hotel'].filter(k=>bookingState(ev,p,k)==='open');}

function collectOpenPoints(scope){
  const today=todayStr(),items=[];
  const me=currentUser||null;
  const show=persons=>!me||scope==='all'||persons.includes(me);
  // Solange die Einladung offen ist, steht der Termin nur dort
  const held=ev=>invitePendingFor(ev,me);
  if(me) events.forEach(ev=>{
    if(invitePendingFor(ev,me)) items.push({kind:'invite',ev,persons:[me],due:evFirstDate(ev)||null});
  });
  openRsvpItems().forEach(x=>{
    if(held(x.ev)||!show(x.persons)) return;
    items.push({kind:x.kind==='decide'?'rsvp-decide':'rsvp-send',ev:x.ev,persons:x.persons,due:x.ev.rsvpDeadline||evFirstDate(x.ev)||null});
  });
  events.forEach(ev=>{
    if(held(ev)) return;
    const by={transport:[],hotel:[]};
    participants(ev).forEach(p=>missingBookings(ev,p).forEach(k=>by[k].push(p)));
    ['transport','hotel'].forEach(k=>{
      if(!by[k].length||!show(by[k])) return;
      const due=by[k].map(p=>personRange(ev,p).from).sort()[0];
      items.push({kind:k,ev,persons:by[k],due});
    });
  });
  events.forEach(ev=>{
    if(held(ev)||(evLastDate(ev)||'')<today) return;
    const add=(t,sub)=>{
      // RSVP-To-dos stehen schon als „an Gastgeber senden" in der Liste
      if(!t||t.done||t.kind==='rsvp') return;
      const persons=t.owner&&t.owner!=='beide'?[t.owner]:participants(ev);
      if(!persons.length||!show(persons)) return;
      items.push({kind:'todo',ev,persons,todo:t,sub,due:t.dueDate||(sub&&sub.date)||evFirstDate(ev)||null});
    };
    (ev.todos||[]).forEach(t=>add(t,null));
    (ev.subevents||[]).forEach(s=>(s.todos||[]).forEach(t=>add(t,s)));
  });
  return items;
}
function opSort(a,b){
  const k=x=>x.due||'9999-99-99';
  return k(a).localeCompare(k(b))||(a.ev.title||'').localeCompare(b.ev.title||'');
}
function opBadgeCount(){
  if(!currentUser) return 0;
  const lim=monthsAhead(2);
  return collectOpenPoints('mine').filter(x=>x.kind==='invite'||(x.due&&x.due<=lim)).length;
}
function updateOpenBadge(){
  const n=opBadgeCount();
  ['opBadgeBtn','opBadgeMenu'].forEach(id=>{
    const el=document.getElementById(id);
    if(!el) return;
    el.textContent=n>99?'99+':String(n);
    el.style.display=n>0?'':'none';
  });
  const btn=document.getElementById('hamburgerBtn');
  if(btn) btn.setAttribute('aria-label',n?`Weitere Ansichten, ${n} offene Punkte`:'Weitere Ansichten');
  // Zahl auch am App-Symbol, sofern das System es zulässt (installierte Web-App)
  try{if(navigator.setAppBadge)(n?navigator.setAppBadge(n):navigator.clearAppBadge()).catch(()=>{});}catch(e){}
}

// Überschneidungen aus Sicht der eingeladenen Person, nur künftige Tage
function inviteConflicts(ev,p){
  const today=todayStr(),r=personRange(ev,p)||evRange(ev);
  return events.map(e=>{
    if(e.id===ev.id) return null;
    const ov=personOverlap(ev,e,p,r);
    return ov&&ov.to>=today?{ev:e,ov}:null;
  }).filter(Boolean);
}
// ── Darstellung: eine Karte je Termin, darin eine Zeile je Punkt ──
const OP_ORDER={invite:0,'rsvp-decide':1,'rsvp-send':2,transport:3,hotel:4,todo:5};
// Fälligkeit einer Zeile: eigene Frist (RSVP, To-do) oder der Termin selbst
function opOwnDeadline(x){
  if(x.kind==='rsvp-decide'||x.kind==='rsvp-send') return x.ev.rsvpDeadline||'';
  if(x.kind==='todo') return x.todo.dueDate||'';
  return '';
}
function opWho(persons){return persons.length>1?'Beide':persons[0]!==currentUser?personLabel(persons[0]):'';}
function opWhoTag(persons){const w=opWho(persons);return w?` <span class="op-who">${esc(w)}</span>`:'';}
function opBtn(cls,action,label,attrs){return `<button type="button" class="rsvp-act ${cls}" data-action="${action}" ${attrs}>${label}</button>`;}
function opRowHtml(x,o){
  const ev=x.ev,id=esc(ev.id),ps=esc((x.persons||[]).join(','));
  const evAttr=`data-ev-id="${id}"`;
  let lead=`<span class="op-ico">${svgIcon(OP_ICON[x.kind]||'check')}</span>`,text='',sub='',acts='',extra='';
  switch(x.kind){
    case 'invite':{
      const inv=ev.invite;
      text=`Von ${personLabel(inv.from)} `+(inv.via==='switch'?'auf Gemeinsam umgestellt':inv.via==='new'?'neu eingetragen':'eingeladen');
      if(inv.via) sub=`Für dich eingetragen: ${STL[statusOf(ev,inv.to)]}`;
      acts=opBtn('yes','acceptInvite','Teilnehmen',evAttr)+opBtn('no','declineInvite','Ablehnen',evAttr);
      const cf=o.compact?[]:inviteConflicts(ev,inv.to);
      if(cf.length) extra=`<div class="invite-conflict"><div class="invite-conflict-title">Überschneidung (${cf.length})</div>${cf.map(({ev:c,ov})=>`<div class="invite-conflict-item">· ${esc(c.title)} – ${ov.from===ov.to?fmtD(ov.from):fmtD(ov.from)+' – '+fmtD(ov.to)}</div>`).join('')}</div>`;
      break;
    }
    case 'rsvp-decide':
      text='RSVP: zusagen oder absagen?'+opWhoTag(x.persons);
      acts=opBtn('yes','quickRsvp','Zusagen',`data-val="zugesagt" ${evAttr} data-persons="${ps}"`)+opBtn('no','quickRsvp','Absagen',`data-val="abgesagt" ${evAttr} data-persons="${ps}"`);
      break;
    case 'rsvp-send':
      lead=`<button type="button" class="todos-feed-cb rsvp-cb" data-action="markRsvpSent" ${evAttr} data-persons="${ps}" title="Als an den Gastgeber gesendet abhaken" aria-label="${esc(ev.title)}: RSVP als gesendet abhaken"></button>`;
      text='RSVP an Gastgeber senden';
      sub=esc(rsvpItemWho(ev,'send',x.persons));
      break;
    case 'transport':
    case 'hotel':
      text=(x.kind==='hotel'?'Unterkunft':'Transport')+opWhoTag(x.persons);
      sub='Noch nichts hinterlegt – schon erledigt?';
      acts=opBtn('op-done','checkDone','Schon erledigt',`data-kind="${x.kind}" ${evAttr} data-persons="${ps}"`)+opBtn('','opFill','Eintragen',`data-kind="${x.kind}" ${evAttr} data-persons="${ps}"`);
      break;
    case 'booked':{
      lead=`<span class="op-ico op-ok">${svgIcon('check')}</span>`;
      text=x.what==='hotel'?'Unterkunft':'Transport';
      sub=x.state==='entered'?'hinterlegt':x.state==='final'?'gebucht':'erledigt';
      break;
    }
    case 'todo':
      lead=`<button type="button" class="todos-feed-cb rsvp-cb" data-action="opToggleTodo" ${evAttr} data-todo-id="${esc(x.todo.id)}" title="Erledigt" aria-label="${esc(x.todo.text||'To-do')}: erledigt"></button>`;
      text=esc(x.todo.text||'—')+opWhoTag(x.persons);
      if(x.sub) sub=esc(x.sub.title||'Sub-Event');
      break;
  }
  const dl=opOwnDeadline(x);
  let due='';
  if(dl){const d=daysUntil(dl);due=`<div class="op-row-due ${rsvpUrgency(d)}">${rsvpDueText(d)}<span>${x.kind==='todo'?'':'Frist '}${fmtDShort(dl)}</span></div>`;}
  return `<div class="op-row${x.kind==='booked'?' op-row-ok':''}" data-kind="${x.kind}">
    ${lead}
    <div class="op-row-body"><div class="op-row-text">${text}</div>${sub?`<div class="op-row-sub">${sub}</div>`:''}</div>
    ${due}
    ${acts?`<div class="op-row-acts">${acts}</div>`:''}
    ${extra}
  </div>`;
}
// Punkte je Termin bündeln; dazu erledigte Buchungen als ✓-Zeile, sofern
// niemand mehr offen ist (Stand des Termins, nicht nur der eigenen Sicht).
function opCards(items){
  const byEv=new Map();
  items.forEach(x=>{
    if(!byEv.has(x.ev.id)) byEv.set(x.ev.id,{ev:x.ev,items:[]});
    byEv.get(x.ev.id).items.push(x);
  });
  const cards=[...byEv.values()];
  cards.forEach(c=>{
    const ev=c.ev;
    c.invite=c.items.some(x=>x.kind==='invite');
    // Fälligkeit der Karte: früheste Frist bzw. der Termin
    c.due=c.items.map(x=>opOwnDeadline(x)||x.due||'9999-99-99').sort()[0];
    c.rows=c.items.slice();
    if(!c.invite) ['transport','hotel'].forEach(k=>{
      const st=participants(ev).map(p=>bookingState(ev,p,k)).filter(Boolean);
      if(st.length&&!st.includes('open')){
        const state=st.includes('entered')?'entered':st.includes('final')?'final':'dismissed';
        c.rows.push({kind:'booked',what:k,state,ev});
      }
    });
    const rank=x=>x.kind==='booked'?(x.what==='hotel'?OP_ORDER.hotel:OP_ORDER.transport)+0.5:OP_ORDER[x.kind];
    c.rows.sort((a,b)=>rank(a)-rank(b)||(opOwnDeadline(a)||a.due||'').localeCompare(opOwnDeadline(b)||b.due||''));
  });
  return cards.sort((a,b)=>(a.invite?0:1)-(b.invite?0:1)||a.due.localeCompare(b.due)||(a.ev.title||'').localeCompare(b.ev.title||''));
}
function opCardHtml(c,o){
  o=o||{};
  const ev=c.ev,id=esc(ev.id);
  const first=evFirstDate(ev),last=evLastDate(ev);
  const d=first?daysUntil(first):null;
  const when=d===null?'':d<0?'läuft':d===0?'heute':d===1?'morgen':`in ${d} Tagen`;
  const dates=first?(last&&last!==first?`${fmtDShort(first)} – ${fmtDShort(last)}`:fmtDShort(first)+(ev.time?' · '+ev.time:'')):'';
  const place=ev.location?esc(ev.location.split(',')[0]):'';
  const urg=c.invite?'op-invite from-'+esc(ev.invite.from):c.due<'9999'?rsvpUrgency(daysUntil(c.due)):'';
  const rows=(o.compact?c.rows.filter(x=>x.kind!=='booked'):c.rows).map(x=>opRowHtml(x,o)).join('');
  return `<div class="op-card ${urg}">
    <div class="op-card-head" data-action="openPreview" data-ev-id="${id}">
      <div class="op-card-titles"><div class="op-card-title">${esc(ev.title)}</div><div class="op-card-meta">${[dates,place].filter(Boolean).join(' · ')}</div></div>
      ${when?`<div class="op-card-when">${when}</div>`:''}
    </div>
    <div class="op-rows">${rows}</div>
  </div>`;
}
function setOpScope(s){
  opScope=s==='all'?'all':'mine';
  try{localStorage.setItem(OP_SCOPE_SK,opScope);}catch(e){}
  renderOffen();renderDetailPane();
}
function renderOffen(){
  const feed=document.getElementById('offenFeed');
  if(!feed) return;
  const items=collectOpenPoints(opScope);
  const cards=opCards(items);
  const inv=cards.filter(c=>c.invite),rest=cards.filter(c=>!c.invite);
  _offenIds=cards.map(c=>c.ev.id);
  let html='<div class="op-head">';
  if(currentUser) html+=`<div class="seg op-scope" role="group" aria-label="Wessen Punkte">
      <button type="button" class="seg-btn${opScope==='mine'?' active':''}" data-action="setOpScope" data-val="mine" aria-pressed="${opScope==='mine'}">Meine</button>
      <button type="button" class="seg-btn${opScope==='all'?' active':''}" data-action="setOpScope" data-val="all" aria-pressed="${opScope==='all'}">Beide</button>
    </div>`;
  const n=opBadgeCount();
  html+=`<div class="op-summary">${items.length} offen${currentUser&&n?` · ${n} bald fällig`:''}</div></div>`;
  const sec=(title,list)=>list.length?`<div class="aktuell-section op-section"><div class="aktuell-section-title">${esc(title)}<span class="op-sec-count">${list.length}</span></div><div class="op-cards">${list.map(c=>opCardHtml(c)).join('')}</div></div>`:'';
  html+=sec(currentUser?`Von ${personLabel(otherPerson(currentUser))}`:'Neue gemeinsame Termine',inv);
  html+=sec('Termine',rest);
  if(!items.length) html+=`<div class="aktuell-today-empty" style="margin:20px 0">Alles erledigt – keine offenen Punkte.</div>`;
  feed.innerHTML=html;
}
// Aktuell: die dringendsten drei Termine der angemeldeten Person
function offenCompactHtml(){
  const items=collectOpenPoints('mine');
  if(!items.length) return '';
  const cards=opCards(items),top=cards.slice(0,3);
  const n=opBadgeCount();
  return `<div class="aktuell-section" id="offenSection"><div class="aktuell-section-title">Offene Punkte${n?`<span class="invite-badge-inline op-title-badge">${n}</span>`:''}</div><div class="op-cards">
    ${top.map(c=>opCardHtml(c,{compact:true})).join('')}
    <button type="button" class="rsvp-toggle" data-action="switchTab" data-tab="offen">${cards.length>top.length?`Alle offenen Punkte (${items.length} in ${cards.length} Terminen)`:'Zur Liste'} ›</button>
  </div></div>`;
}

// „Schon erledigt": Frage nach Transport bzw. Unterkunft dauerhaft ausblenden,
// auch wenn nichts eingetragen wird. Unterkunft gilt für den ganzen Termin.
async function markCheckDone(evId,kind,persons,undo){
  if(!syncGuard()) return;
  const ev=events.find(e=>e.id===evId);if(!ev||!persons.length) return;
  const next=JSON.parse(JSON.stringify(ev));
  const cd=Object.assign({},next.checksDone||{});
  (kind==='hotel'?['hotel']:persons.map(p=>'transport:'+p)).forEach(k=>{if(undo) delete cd[k]; else cd[k]=true;});
  next.checksDone=cd;
  next.updatedAt=new Date().toISOString();
  if(!await persistEvent(next)){await reloadFromSupabase();return;}
  replaceEvent(next);saveData();
  const what=kind==='hotel'?'Unterkunft':'Transport';
  const who=persons.length>1?'beide':personLabel(persons[0]);
  logActivity('edit',ev.title,undo?`${what}: doch noch offen (${who})`:`${what}: als erledigt markiert (${who})`,ev.id);
  if(!undo) showToast(`${what} als erledigt markiert`,{label:'Rückgängig',fn:()=>markCheckDone(evId,kind,persons,true)});
}
// „Eintragen": Formular öffnen und direkt zum passenden Abschnitt springen.
// Der Abschnitt wird aufgeklappt und bekommt eine leere Unterkunft bzw.
// Teilstrecke, damit der Eintrag nicht versehentlich im Feld „Ort" landet.
function openModalAt(evId,kind,persons){
  openModal(evId);
  const p=persons.includes(currentUser)?currentUser:(persons[0]||'johann');
  const box=kind==='hotel'?document.getElementById('accomContainer'):document.getElementById(`legs_${p}_an`);
  if(!box) return;
  const body=box.closest('.form-section-body');
  if(body&&!body.classList.contains('open')) toggleModalSection(body.previousElementSibling);
  let field=null;
  if(kind==='hotel'){
    // Check-in/-out aus den Termindaten vorschlagen (zählt allein nicht als Eintrag)
    const ev=events.find(e=>e.id===evId),r=ev&&(personRange(ev,p)||evRange(ev));
    if(!box.querySelector('.accom-item')) addAccom(r?{cinDate:r.from,coutDate:r.to}:null);
    field=box.querySelector('.accom-item:last-child .ac-name');
  } else {
    if(!box.querySelector('.leg-item')) addLeg(p,'an');
    const leg=box.querySelector('.leg-item:last-child');
    field=leg&&document.getElementById(leg.id.replace('leg_block_','leg_')+'_type');
  }
  const target=kind==='hotel'?box:(document.getElementById('transport-person-'+p)||box);
  setTimeout(()=>{
    target.scrollIntoView({block:'start',behavior:'smooth'});
    target.classList.remove('form-flash');void target.offsetWidth;target.classList.add('form-flash');
    if(field) try{field.focus({preventScroll:true});}catch(e){}
  },60);
}
async function opToggleTodo(evId,todoId){
  if(await toggleTodo(evId,todoId)) showToast('To-do erledigt',{label:'Rückgängig',fn:()=>toggleTodo(evId,todoId)});
}

// ── AKTUELL ────────────────────────────────────────────────────────────
function legMainText(leg){
  const d=leg.data||{};
  if(leg.type==='flug'||leg.type==='zug'){
    const route=d.from&&d.to?`${d.from} → ${d.to}`:'';
    return [d.num||(leg.type==='flug'?'Flug':'Zug'),route].filter(Boolean).join(' · ');
  }
  if(leg.type==='auto') return leg.note?`Auto · ${leg.note}`:'Auto';
  return leg.note||'Transport';
}
function legMetaText(leg){
  const d=leg.data||{};
  const t=[];
  if(d.dep) t.push('ab '+d.dep);
  if(d.arr) t.push('an '+d.arr);
  if(leg.type==='auto'&&leg.eta) t.push('Ankunft ca. '+leg.eta);
  if(leg.type!=='auto'&&leg.type!=='sonstiges'&&leg.note) t.push(leg.note);
  return t.join(' · ');
}
// Teilstrecken, die die Person an einem Tag fährt. Ohne Datum gehört die
// Anreise auf ihren ersten, die Abreise auf ihren letzten Tag.
function viewerLegsOn(ev,ds,viewers){
  const tr=ev.transport||{};
  const out=[];
  DIRS.forEach(dir=>{
    mergeLegs(tr.toja?.[dir]||[],tr.johann?.[dir]||[]).forEach(({leg,who})=>{
      const persons=who==='beide'?PERSONS:[who];
      const mine=persons.filter(p=>viewers.includes(p)&&!isDeclined(ev,p));
      if(!mine.length) return;
      let date=leg.data&&leg.data.date;
      if(!date){
        const r=personRange(ev,mine[0])||evRange(ev);
        if(!r) return;
        date=dir==='an'?r.from:r.to;
      }
      if(date!==ds) return;
      out.push({leg,who,dir});
    });
  });
  return out.sort((a,b)=>(legTime(a.leg)||a.leg.eta||'').localeCompare(legTime(b.leg)||b.leg.eta||''));
}
function dayCardRow(icon,iconCls,label,main,meta,time,extra){
  return `<div class="day-card-row">
    <div class="day-card-icon ${iconCls}">${svgIcon(icon)}</div>
    <div class="day-card-body">
      <div class="day-card-label">${label}</div>
      <div class="day-card-main">${main}</div>
      ${meta?`<div class="day-card-meta">${meta}</div>`:''}
      ${extra||''}
    </div>
    ${time?`<div class="day-card-time">${esc(time)}</div>`:''}
  </div>`;
}
function dressBadge(dc){return dc?`<div class="day-card-dress">${svgIcon('shirt')}${esc(dc)}</div>`:'';}

function renderAktuell(){
  const feed=document.getElementById('aktuellFeed');
  if(!feed) return;
  const now=new Date();
  const today=todayStr();
  const tomorrow=_ds(_shiftDate(now,1));
  const nowMin=now.getHours()*60+now.getMinutes();
  // Aus wessen Sicht? Angemeldete Person, sonst beide
  const viewers=currentUser?[currentUser]:PERSONS.slice();
  // Ein Tag mit nur abgesagten Sub-Events zählt nicht (siehe dayOccupancy)
  const presentToday=ev=>viewers.some(p=>dayOccupancy(ev,p,today));
  const whoTag=who=>!currentUser||who==='beide'?(who==='beide'?'Beide':personLabel(who)):'';

  // ── HEUTE: eine Tageskarte je Termin, bei dem man heute dabei ist ──
  const todayEvents=events.filter(presentToday).sort((a,b)=>{
    // Laufende mehrtägige Termine zuerst, dann nach Uhrzeit
    if(!!a.multiday!==!!b.multiday) return a.multiday?-1:1;
    return (a.time||'').localeCompare(b.time||'');
  });
  const coveredLegs=new Set();
  const cards=todayEvents.map(ev=>{
    const r=personRange(ev,viewers.find(p=>personPresentOn(ev,p,today)))||evRange(ev);
    let sub='';
    if(ev.multiday&&r){
      const total=Math.round((new Date(r.to)-new Date(r.from))/86400000)+1;
      const n=Math.round((new Date(today)-new Date(r.from))/86400000)+1;
      sub=`Tag ${n} von ${total}`;
    } else sub=ev.allday||!ev.time?'Ganztägig':ev.time+(ev.timeEnd?'–'+ev.timeEnd:'')+' Uhr';
    let rows='';
    // Transport der Person heute
    viewerLegsOn(ev,today,viewers).forEach(({leg,who,dir})=>{
      coveredLegs.add(leg);
      const tag=whoTag(who);
      rows+=dayCardRow(legIconName(leg),'ai-transport',(dir==='an'?'Anreise':'Abreise')+(tag?' · '+tag:''),
        esc(legMainText(leg)),esc(legMetaText(leg)),legTime(leg)||leg.eta||'');
    });
    // Check-in / Check-out heute
    if(viewers.some(p=>personPresentOn(ev,p,today))){
      (ev.accommodations||[]).forEach(ac=>{
        if(ac.cinDate===today) rows+=dayCardRow('bed','ai-accom','Check-in',esc(ac.name||'Unterkunft'),ac.addr?navLink(ac.addr):'',ac.cinTime||'');
        if(ac.coutDate===today) rows+=dayCardRow('bed','ai-accom','Check-out',esc(ac.name||'Unterkunft'),ac.addr?navLink(ac.addr):'',ac.coutTime||'');
      });
    }
    // Das anstehende Sub-Event (läuft gerade oder kommt als Nächstes)
    const declinedForViewers=s=>viewers.every(p=>!personPresentOn(ev,p,s.date||today)||subDeclined(s,p));
    const upcoming=(ev.subevents||[]).filter(s=>{
      if(!s.date||declinedForViewers(s)) return false;
      if(s.date>today) return true;
      if(s.date<today) return false;
      const iv=subInterval(s);
      return !iv||nowMin<=iv.to+30;
    }).sort((a,b)=>((a.date||'')+(a.time||'')).localeCompare((b.date||'')+(b.time||'')));
    if(upcoming.length){
      const s=upcoming[0];
      const iv=s.date===today?subInterval(s):null;
      const running=iv&&nowMin>=iv.from&&nowMin<iv.to;
      const label=running?'Jetzt':s.date===today?'Als Nächstes':s.date===tomorrow?'Morgen':fmtDShort(s.date);
      const meta=[s.time?s.time+(s.timeEnd?'–'+s.timeEnd:'')+' Uhr':'',s.location?navLink(s.location):''].filter(Boolean).join(' · ');
      const later=upcoming.slice(1).filter(x=>x.date===s.date).map(x=>`${esc(x.title||'—')}${x.time?' '+x.time:''}`);
      rows+=dayCardRow('list','ai-sub',label,esc(s.title||'—'),meta,'',
        dressBadge(effectiveDress(ev,s))+(later.length?`<div class="day-card-later">Danach: ${later.join(' · ')}</div>`:''));
    } else if(!ev.multiday||!(ev.subevents||[]).length){
      // Termin ohne Sub-Events: Ort und Dresscode direkt anzeigen
      const meta=ev.location?navLink(ev.location):'';
      if(meta||ev.dresscode) rows+=dayCardRow('pin','ai-place','Ort',meta||'—','', '',dressBadge(ev.dresscode));
    }
    return `<div class="day-card" data-action="openPreview" data-ev-id="${esc(ev.id)}">
      <div class="day-card-head">
        <div style="min-width:0"><div class="day-card-title">${esc(ev.title)}</div>${ev.location&&ev.multiday?`<div class="day-card-meta">${esc(ev.location.split(',')[0])}</div>`:''}</div>
        <div class="day-card-sub">${sub}</div>
      </div>
      ${rows}
    </div>`;
  });

  // Teilstrecken heute ohne passende Tageskarte (z.B. Anreise am Vortag)
  const looseLegs=[];
  events.forEach(ev=>viewerLegsOn(ev,today,viewers).forEach(x=>{if(!coveredLegs.has(x.leg))looseLegs.push(Object.assign({ev},x));}));
  const looseHtml=looseLegs.map(({ev,leg,who,dir})=>{
    const tag=whoTag(who);
    return `<div class="day-card" data-action="openPreview" data-ev-id="${esc(ev.id)}" style="border-left-color:var(--blue)">
      ${dayCardRow(legIconName(leg),'ai-transport',(dir==='an'?'Anreise':'Abreise')+(tag?' · '+tag:'')+' · '+esc(ev.title),esc(legMainText(leg)),esc(legMetaText(leg)),legTime(leg)||leg.eta||'')}
    </div>`;
  }).join('');

  // Am Vorabend (ab 16 Uhr): Flug/Zug von morgen
  let morgenHtml='';
  if(nowMin>=16*60){
    const legs=[];
    events.forEach(ev=>viewerLegsOn(ev,tomorrow,viewers).forEach(x=>legs.push(Object.assign({ev},x))));
    morgenHtml=legs.map(({ev,leg,who,dir})=>{
      const tag=whoTag(who);
      return `<div class="day-card" data-action="openPreview" data-ev-id="${esc(ev.id)}" style="border-left-color:var(--blue3)">
        ${dayCardRow(legIconName(leg),'ai-transport',(dir==='an'?'Anreise':'Abreise')+(tag?' · '+tag:'')+' · '+esc(ev.title),esc(legMainText(leg)),esc(legMetaText(leg)),legTime(leg)||leg.eta||'')}
      </div>`;
    }).join('');
  }

  // BEVORSTEHEND — die nächsten drei Termine nach heute
  const upcomingEvs=filtered()
    .filter(e=>(e.date||e.dateFrom||'')>today&&!fullyDeclined(e))
    .sort((a,b)=>(a.date||a.dateFrom||'').localeCompare(b.date||b.dateFrom||''))
    .slice(0,3);

  // Die andere Person ist heute bei etwas, bei dem man selbst nicht dabei ist
  const otherUser=currentUser==='toja'?'johann':currentUser==='johann'?'toja':null;
  const otherName=otherUser?personLabel(otherUser):'';
  const otherColor=otherUser==='toja'?'var(--toja-color)':'var(--johann-color)';
  const otherSoft=otherUser==='toja'?'var(--toja-soft)':'var(--johann-soft)';
  const otherEventsToday=otherUser?events.filter(ev=>personPresentOn(ev,otherUser,today)&&!personPresentOn(ev,currentUser,today)):[];

  let html='';
  html+=`<div class="aktuell-section"><div class="aktuell-section-title">Heute</div>`;
  if(otherEventsToday.length){
    html+=`<div style="background:${otherSoft};border:1px solid ${otherColor};border-radius:8px;padding:8px 10px;margin-bottom:8px">
      <div style="font-size:0.68rem;font-weight:700;color:${otherColor};text-transform:uppercase;letter-spacing:0.07em;margin-bottom:5px">${otherName} heute</div>
      ${otherEventsToday.map(ev=>`<div style="display:flex;align-items:center;gap:6px;padding:4px 0;cursor:pointer;border-radius:5px" data-action="openPreview" data-ev-id="${ev.id}">
        <span style="font-size:0.78rem;font-weight:600;color:var(--text);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(ev.title)}</span>
        <span style="font-size:0.72rem;color:var(--text3);flex-shrink:0">${ev.multiday?fmtD(ev.dateFrom)+' – '+fmtD(ev.dateTo):ev.time?ev.time+' Uhr':'Ganztägig'}</span>
      </div>`).join('')}
    </div>`;
  }
  if(!cards.length&&!looseHtml){
    html+=`<div class="aktuell-today-empty">Heute stehen keine Aktivitäten an.</div>`;
  } else {
    html+=`<div class="heute-list">${cards.join('')}${looseHtml}</div>`;
  }
  if(morgenHtml) html+=`<div class="heute-subhead">Morgen</div><div class="heute-list">${morgenHtml}</div>`;
  html+=`</div>`;

  // Bevorstehend
  html+=`<div class="aktuell-section"><div class="aktuell-section-title">Bevorstehend</div>`;
  html+=upcomingEvs.length?`<div class="event-list">${upcomingEvs.map(e=>renderCard(e)).join('')}</div>`
    :`<div class="aktuell-today-empty">Keine bevorstehenden Termine</div>`;
  html+=`</div>`;

  // Kosten — nur der Saldo, Details im eigenen Tab
  const aktOpen=FEATURE_KOSTEN?openPositions():[];
  if(FEATURE_KOSTEN&&(aktOpen.length||payments.length)){
    const aktBal=totalBalanceCents();
    html+=`<div class="aktuell-section"><div class="aktuell-section-title">Kosten</div>
      <div class="bal-card" style="margin-bottom:0">
        <div>
          <div class="bal-amount ${balanceClass(aktBal)}">${balanceText(aktBal)}</div>
          <div style="font-size:0.72rem;color:var(--text3);margin-top:3px">${aktOpen.length} ${aktOpen.length===1?'Position':'Positionen'} · ${fmtEur(sumTotal(aktOpen.map(x=>x.exp)))} Kosten</div>
        </div>
        <button class="btn-secondary" data-action="switchTab" data-tab="kosten" style="font-size:0.78rem;padding:0 14px;min-height:38px;border-radius:8px;white-space:nowrap">Details</button>
      </div></div>`;
  }

  // Offene Punkte: die dringendsten fünf, darunter der Weg zur ganzen Liste
  html+=offenCompactHtml();

  // Updates — die letzten 10 Einträge
  const recentActs=visibleActivity().slice(0,10);
  html+=`<div class="aktuell-section"><div class="aktuell-section-title">Updates</div>`;
  html+=recentActs.length?recentActs.map(activityItemHtml).join('')
    :`<div class="aktuell-today-empty">Noch keine Aktivität aufgezeichnet</div>`;
  html+=`</div>`;

  feed.innerHTML=html;
}

// ── FILTER (Dropdowns) ────────────────────────────────────────────────
// Status und Wer sind Mehrfachauswahl, der Zeitraum eine Einfachauswahl.
// Die Leiste steht in „Alle Termine“; Status und Wer wirken wie bisher auch
// auf Kalender und Aktuell.
const TIME_OPTS=[['all','Alle'],['upcoming','Anstehend'],['past','Vergangen']];
const STATUS_ORDER=['blocker','ausstehend','zugesagt','teilweise','final','abgesagt'];
const STATUS_OPTS=STATUS_ORDER.map(k=>[k,STL[k]]);
const OWNER_OPTS=[['gemeinsam','Gemeinsam'],['toja','Toja'],['johann','Johann']];
function filtersActive(){return timeFilter!=='all'||activeStatusFilters.size>0||activeOwnerFilters.size>0;}
function fddItem(group,val,label,sel){
  return `<div class="fdd-item${sel?' sel':''}" role="option" aria-selected="${sel}" data-action="pickFilter" data-group="${group}" data-val="${val}"><span class="fdd-check">${sel?svgIcon('check'):''}</span>${esc(label)}</div>`;
}
function fddHtml(scope,key,label,summary,items){
  const id=scope+':'+key,open=openFdd===id;
  return `<div class="fdd${open?' open':''}">
    <button type="button" class="fdd-btn${summary?' on':''}" data-action="toggleFdd" data-dd="${id}" aria-haspopup="listbox" aria-expanded="${open}">${esc(label)}${summary?`: <b>${esc(summary)}</b>`:''}<span class="fdd-caret">▾</span></button>
    <div class="fdd-menu" role="listbox">${items}</div>
  </div>`;
}
function multiSummary(set,opts){
  if(!set.size) return '';
  const labels=opts.filter(([v])=>set.has(v)).map(([,l])=>l);
  return labels.length<=2?labels.join(', '):labels.length+' gewählt';
}
function filterBarHtml(scope){
  let html='';
  if(scope==='overview'){
    html+=fddHtml(scope,'time','Zeitraum',timeFilter==='all'?'':TIME_OPTS.find(o=>o[0]===timeFilter)[1],
      TIME_OPTS.map(([v,l])=>fddItem('time',v,l,timeFilter===v)).join(''));
  }
  html+=fddHtml(scope,'status','Status',multiSummary(activeStatusFilters,STATUS_OPTS),
    fddItem('status','all','Alle',!activeStatusFilters.size)
    +STATUS_OPTS.map(([v,l])=>fddItem('status',v,l,activeStatusFilters.has(v))).join(''));
  html+=fddHtml(scope,'owner','Wer',multiSummary(activeOwnerFilters,OWNER_OPTS),
    fddItem('owner','all','Alle',!activeOwnerFilters.size)+OWNER_OPTS.map(([v,l])=>fddItem('owner',v,l,activeOwnerFilters.has(v))).join(''));
  const anything=filtersActive()||(scope==='overview'&&searchQuery.trim());
  if(anything) html+=`<button type="button" class="fdd-reset" data-action="resetFilters" data-scope="${scope}">Zurücksetzen</button>`;
  return html;
}
function renderFilterBars(){
  const c=document.getElementById('overviewFilters');if(c)c.innerHTML=filterBarHtml('overview');
}
function toggleFdd(id,e){
  e.stopPropagation();
  openFdd=openFdd===id?null:id;
  renderFilterBars();
}
function closeFdd(){if(openFdd){openFdd=null;renderFilterBars();}}
function afterFilterChange(){
  renderAll();
  try{if(document.getElementById('view-calendar').classList.contains('active'))renderCal();}catch(e){console.warn('[nous] renderCal fehlgeschlagen',e);}
  try{if(document.getElementById('view-aktuell').classList.contains('active'))renderAktuell();}catch(e){console.warn('[nous] renderAktuell fehlgeschlagen',e);}
  renderFilterBars();
  renderDetailPane();
}
function pickFilter(group,val,e){
  e.stopPropagation();
  if(group==='time'){timeFilter=val;openFdd=null;}
  else{
    const set=group==='status'?activeStatusFilters:activeOwnerFilters;
    if(val==='all') set.clear();
    else if(set.has(val)) set.delete(val); else set.add(val);
  }
  afterFilterChange();
}
function resetFilters(){
  timeFilter='all';activeStatusFilters.clear();activeOwnerFilters.clear();openFdd=null;
  setSearchQuery('');
  afterFilterChange();
}

// ── SUCHE ──────────────────────────────────────────────────────────────
// Durchsucht Titel, Ort, Personen, Dresscode, Notizen, Sub-Events, Unterkünfte,
// Transport, To-dos und die Feiertage, auf die ein Termin fällt („Weihnachten“
// findet so auch Termine am 1./2. Weihnachtstag). Groß-/Kleinschreibung und
// Akzente spielen keine Rolle; mehrere Wörter müssen alle vorkommen.
function normSearch(s){return String(s==null?'':s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/ß/g,'ss');}
function searchWords(q){return normSearch(q).split(/\s+/).filter(Boolean);}
function plainText(html){
  return String(html||'').replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
}
function searchFields(ev){
  const f=[];
  const add=(label,text)=>{const t=String(text==null?'':text).trim();if(t)f.push({label,text:t,n:normSearch(t)});};
  add('title',ev.title);
  add('Ort',ev.location);
  add('Wer',OL[ev.owner||'gemeinsam']);
  add('Dresscode',ev.dresscode);
  add('Notizen',plainText(ev.notes));
  (ev.subevents||[]).forEach(sub=>{
    const n=sub.title||'Sub-Event';
    add('Sub-Event',sub.title);add('Ort ('+n+')',sub.location);add('Notiz ('+n+')',sub.note);add('Dresscode ('+n+')',sub.dresscode);
    (sub.todos||[]).forEach(t=>add('To-do',t.text));
  });
  (ev.accommodations||[]).forEach(a=>{add('Unterkunft',a.name);add('Unterkunft',a.addr);});
  const tr=ev.transport||{};
  PERSONS.forEach(p=>['an','ab'].forEach(dir=>((tr[p]||{})[dir]||[]).forEach(leg=>{
    const d=leg.data||{};
    add('Transport',[d.num,d.from,d.to].filter(Boolean).join(' · '));
    add('Transport',leg.note);
  })));
  (ev.todos||[]).forEach(t=>add('To-do',t.text));
  // Feiertage im Zeitraum (höchstens 31 Tage)
  const from=evFirstDate(ev),to=evLastDate(ev);
  if(from){
    const d=new Date(from+'T00:00:00');
    for(let k=0;k<31;k++){
      const ds=_ds(d);if(to&&ds>to||!to&&k>0)break;
      const hol=getHolidays(d.getFullYear())[ds];
      if(hol) add('Feiertag',hol.name);
      d.setDate(d.getDate()+1);
    }
  }
  return f;
}
// null = kein Treffer, sonst die Fundstellen, die auf der Karte nicht ohnehin stehen
function searchEvent(ev,words){
  const f=searchFields(ev);
  if(!words.every(w=>f.some(x=>x.n.includes(w)))) return null;
  const visible=f.filter(x=>x.label==='title'||x.label==='Ort'||x.label==='Wer');
  const rest=words.filter(w=>!visible.some(x=>x.n.includes(w)));
  const hits=[];
  f.forEach(x=>{
    if(x.label==='title'||x.label==='Ort'||x.label==='Wer') return;
    if(rest.some(w=>x.n.includes(w))&&!hits.some(h=>h.label===x.label&&h.text===x.text)) hits.push(x);
  });
  return {hits};
}
// Suchbegriffe im Text markieren (auch wenn sie sich nur in Akzenten unterscheiden)
function highlightText(text,words){
  text=String(text||'');
  if(!words||!words.length) return esc(text);
  let norm='';const map=[];
  for(let i=0;i<text.length;i++){const n=normSearch(text[i]);for(let k=0;k<n.length;k++){norm+=n[k];map.push(i);}}
  const ranges=[];
  words.forEach(w=>{let at=norm.indexOf(w);while(w&&at>=0){ranges.push([map[at],map[at+w.length-1]+1]);at=norm.indexOf(w,at+w.length);}});
  if(!ranges.length) return esc(text);
  ranges.sort((a,b)=>a[0]-b[0]);
  const merged=[];ranges.forEach(r=>{const l=merged[merged.length-1];if(l&&r[0]<=l[1])l[1]=Math.max(l[1],r[1]);else merged.push([...r]);});
  let out='',pos=0;
  merged.forEach(([a,b])=>{out+=esc(text.slice(pos,a))+'<mark class="hl">'+esc(text.slice(a,b))+'</mark>';pos=b;});
  return out+esc(text.slice(pos));
}
function searchHitHtml(r,words){
  if(!r||!r.hits.length) return '';
  const shown=r.hits.slice(0,2).map(h=>`<span class="sh-label">${esc(h.label)}:</span> ${highlightText(h.text.length>80?h.text.slice(0,80)+'…':h.text,words)}`);
  return `<div class="search-hit">${shown.join(' · ')}${r.hits.length>2?` · +${r.hits.length-2}`:''}</div>`;
}
let _searchT=null;
function setSearchQuery(q){
  searchQuery=q;
  const inp=document.getElementById('searchInput');
  if(inp&&inp.value!==q) inp.value=q;
  const clr=document.querySelector('.search-clear');
  if(clr) clr.style.display=q?'':'none';
}
function onSearchInput(e){
  setSearchQuery(e.target.value);
  clearTimeout(_searchT);
  _searchT=setTimeout(()=>{renderAll();renderFilterBars();renderDetailPane();},150);
}
function clearSearch(){
  setSearchQuery('');renderAll();renderFilterBars();renderDetailPane();
  document.getElementById('searchInput')?.focus();
}
// Lupe im Header (und „/“ bzw. Strg/⌘+K): öffnet „Alle Termine“ mit dem Suchfeld
function openSearch(){
  closeHamburger();closeUserMenu();
  if(currentTab!=='overview') switchTab('overview');
  window.scrollTo(0,0);
  const inp=document.getElementById('searchInput');
  if(inp){inp.focus();inp.select();}
}

function filtered(){
  let list=events;
  if(activeStatusFilters.size>0) list=list.filter(matchesStatusFilter);
  if(activeOwnerFilters.size>0) list=list.filter(e=>activeOwnerFilters.has(e.owner||'gemeinsam'));
  return list;
}

// ── KOSTEN / AUSLAGEN ──────────────────────────────────────────────────
// Je Position wird festgehalten, wer verauslagt hat (paidBy) und wer die
// Kosten trägt (bearer: beide je zur Hälfte, oder eine Person allein).
// Erst daraus ergibt sich der Saldo — wer wem wie viel schuldet.
// Beträge stehen in Euro; gerechnet wird durchgehend in Cent, damit sich
// keine Rundungsfehler aufsummieren.
function parseAmount(str){
  if(str==null) return NaN;
  const t=String(str).replace(/[€\s]/g,'').replace(/\.(?=\d{3}(\D|$))/g,'').replace(',','.');
  if(!t) return NaN;
  return /^-?\d+(\.\d+)?$/.test(t)?parseFloat(t):NaN;
}
function expCents(e){
  const n=Number(e&&e.amount);
  return Number.isFinite(n)?Math.round(n*100):0;
}
function fmtEur(cents){
  return (cents/100).toLocaleString('de-DE',{minimumFractionDigits:2,maximumFractionDigits:2})+' €';
}
// Anteil, den `person` an dieser Position zu tragen hat (in Cent)
function expShareCents(e,person){
  const c=expCents(e);
  const bearer=e.bearer||'beide';
  if(bearer==='beide'){
    const half=Math.round(c/2);
    return person==='johann'?half:c-half;
  }
  return bearer===person?c:0;
}
// Saldo dieser Position: positiv = Johann schuldet Toja, negativ = umgekehrt
function expBalanceCents(e){
  const c=expCents(e);
  if(!c) return 0;
  if(e.paidBy==='toja') return expShareCents(e,'johann');
  if(e.paidBy==='johann') return -expShareCents(e,'toja');
  return 0;
}
function eventExpenses(ev){return Array.isArray(ev.expenses)?ev.expenses:[];}
// Alle Positionen über alle Termine, jeweils mit ihrem Termin
function allExpenses(){
  const out=[];
  events.forEach(ev=>eventExpenses(ev).forEach(exp=>out.push({ev,exp})));
  return out;
}
function sumBalance(list){return list.reduce((s,e)=>s+expBalanceCents(e),0);}
function sumTotal(list){return list.reduce((s,e)=>s+expCents(e),0);}
// Eine Zahlung von Johann an Toja verringert Johanns Schuld und umgekehrt
function paymentCents(p){
  const n=Number(p&&p.amount);
  return Number.isFinite(n)?Math.round(n*100):0;
}
function paymentBalanceCents(p){
  const c=paymentCents(p);
  return p.from==='johann'?-c:c;
}
function paymentsBalance(list){return (list||[]).reduce((s,p)=>s+paymentBalanceCents(p),0);}
// Positionen, die in den Saldo eingehen. settledAt stammt aus der früheren
// Alles-oder-nichts-Abrechnung; solche Posten gelten als erledigt.
function openPositions(){return allExpenses().filter(x=>expCents(x.exp)&&!x.exp.settledAt);}
function totalBalanceCents(){
  return sumBalance(openPositions().map(x=>x.exp))+paymentsBalance(payments);
}
function paymentDirText(p){
  return p.from==='johann'?'Johann → Toja':'Toja → Johann';
}
// Datum, unter dem eine Position zeitlich einsortiert wird
function expenseDate(ev,exp){return (exp&&exp.date)||evPrimaryDate(ev)||'';}
function lastPaymentDate(){
  return payments.reduce((m,p)=>(p.date&&p.date>m)?p.date:m,'');
}
function balanceText(cents){
  if(cents===0) return 'Ausgeglichen';
  return cents>0?`Johann schuldet Toja ${fmtEur(cents)}`:`Toja schuldet Johann ${fmtEur(-cents)}`;
}
function balanceClass(cents){return cents===0?'bal-even':cents>0?'bal-toja':'bal-johann';}
const BEARER_LABEL={beide:'beide je zur Hälfte',toja:'Toja allein',johann:'Johann allein'};

// ── ANWESENHEIT JE PERSON ──────────────────────────────────────────────
// Ein gemeinsamer Termin kann für Toja und Johann an unterschiedlichen Tagen
// beginnen und enden (ev.personDates). dateFrom/dateTo bleiben dabei die
// Klammer über beide Anwesenheiten, damit Listen, Filter und Kalender
// unverändert mit einem Zeitraum je Termin rechnen können.
function evRange(ev){
  const from=ev.dateFrom||ev.date||'';
  if(!from) return null;
  return {from,to:ev.dateTo||ev.date||from};
}
// true, sobald mindestens eine Person vom Gesamtzeitraum abweicht
function hasPersonDates(ev){
  if((ev.owner||'gemeinsam')!=='gemeinsam'||!ev.personDates) return false;
  const full=evRange(ev);
  if(!full) return false;
  return PERSONS.some(p=>{
    const d=ev.personDates[p];
    return d&&d.from&&d.to&&(d.from!==full.from||d.to!==full.to);
  });
}
// Zeitraum, in dem `person` bei diesem Termin anwesend ist; null = nicht beteiligt
function personRange(ev,person){
  const full=evRange(ev);
  if(!full) return null;
  // Wer abgesagt hat, ist nicht mehr Teil des Termins.
  if(isDeclined(ev,person)) return null;
  const owner=ev.owner||'gemeinsam';
  if(owner!=='gemeinsam') return owner===person?full:null;
  const d=ev.personDates&&ev.personDates[person];
  return (d&&d.from&&d.to)?{from:d.from,to:d.to}:full;
}
function personPresentOn(ev,person,ds){
  const r=personRange(ev,person);
  return !!r&&ds>=r.from&&ds<=r.to;
}
function presentPersons(ev,ds){return PERSONS.filter(p=>personPresentOn(ev,p,ds));}
// Überschneidung zweier Termine aus Sicht einer Person; null = keine
function personOverlap(a,b,person,aRange){
  const ra=aRange||personRange(a,person), rb=personRange(b,person);
  if(!ra||!rb) return null;
  const from=ra.from>rb.from?ra.from:rb.from;
  const to=ra.to<rb.to?ra.to:rb.to;
  return from<=to?{from,to}:null;
}
function personLabel(p){return p==='toja'?'Toja':'Johann';}
// Farbige Zeitraumzeile je Person — nur wenn es tatsächlich Abweichungen gibt
function personDatesHtml(ev){
  if(!hasPersonDates(ev)) return '';
  const col={toja:'var(--toja-color)',johann:'var(--johann-color)'};
  return `<div class="pp-list">`+PERSONS.map(p=>{
    const r=personRange(ev,p);
    if(!r) return `<div class="pp-row"><span class="pp-name" style="color:${col[p]}">${personLabel(p)}</span><span class="pp-range" style="text-decoration:line-through;color:var(--text3)">abgesagt</span></div>`;
    return `<div class="pp-row"><span class="pp-name" style="color:${col[p]}">${personLabel(p)}</span><span class="pp-range">${fmtDShort(r.from)} – ${fmtDShort(r.to)}</span></div>`;
  }).join('')+`</div>`;
}

const CONFLICT_SK='nous_dismissed_conflicts_v1';
let dismissedConflictKeys=new Set(JSON.parse(localStorage.getItem(CONFLICT_SK)||'[]'));
let conflictingEventIds=new Set();

function saveDismissedConflicts(){
  try{localStorage.setItem(CONFLICT_SK,JSON.stringify([...dismissedConflictKeys]));}catch(e){}
}
function todayStr(){return _ds(new Date());}
function conflictKey(date,evs){return date+'::'+evs.map(e=>e.id).sort().join(',');}
function dismissConflict(key){
  dismissedConflictKeys.add(key);
  saveDismissedConflicts();
  document.getElementById('conflict-item-'+CSS.escape(key))?.remove();
  const listEl=document.getElementById('conflictList');
  if(listEl&&!listEl.children.length) document.getElementById('conflictBanner')?.classList.remove('vis');
}
function dismissConflictBanner(){
  document.querySelectorAll('#conflictList .conflict-item').forEach(el=>{
    if(el.dataset.key) dismissedConflictKeys.add(el.dataset.key);
  });
  saveDismissedConflicts();
  document.getElementById('conflictBanner').classList.remove('vis');
}

// ── BELEGUNG JE PERSON UND TAG ─────────────────────────────────────────
// Grundlage der Konfliktprüfung. Ergebnis: null (frei), {all:true} (ganzer
// Tag) oder {from,to} in Minuten. Regeln:
//  · Wer abgesagt hat, ist nicht belegt (personRange liefert dann null).
//  · Liegen an einem Tag nur abgesagte Sub-Events, ist der Tag frei — auch
//    wenn an dem Tag eine Anreise oder ein Check-in steht.
//  · Eintägige Termine belegen ihre Uhrzeit (ohne Ende: 2 Stunden), ohne
//    Uhrzeit den ganzen Tag.
//  · Mehrtägige Termine belegen die Tage dazwischen ganz. Am An- und
//    Abreisetag zählt die Zeit ab Abfahrt bzw. erstem Programmpunkt und bis
//    Ankunft bzw. letztem Programmpunkt — so kollidiert ein Mittagessen am
//    Freitag nicht mit einem Vorabend um 19 Uhr.
const DEFAULT_DURATION=120;
function subInterval(s){
  const st=timeToMin(s.time);
  if(st<0) return null;
  let en=timeToMin(s.timeEnd);
  if(en<0) en=Math.min(st+DEFAULT_DURATION,1440);
  else if(en<=st) en=1440; // über Mitternacht: bis Tagesende
  return {from:st,to:en};
}
function legInterval(leg){
  const d=leg.data||{};
  const pts=[d.dep,d.arr,leg.eta].map(timeToMin).filter(m=>m>=0);
  if(!pts.length) return null;
  return {from:Math.min(...pts),to:Math.max(...pts)};
}
function dayOccupancy(ev,p,ds){
  const r=personRange(ev,p);
  if(!r||ds<r.from||ds>r.to) return null;
  const subsDay=(ev.subevents||[]).filter(s=>s.date===ds);
  const accepted=subsDay.filter(s=>!subDeclined(s,p));
  if(subsDay.length&&!accepted.length) return null;
  const subIvs=accepted.map(subInterval);
  if(!ev.multiday){
    if(ev.allday) return {all:true};
    const st=timeToMin(ev.time);
    const ivs=subIvs.filter(Boolean);
    if(st<0&&(!ivs.length||ivs.length<accepted.length)) return {all:true};
    let from=st>=0?st:Math.min(...ivs.map(i=>i.from));
    if(ivs.length) from=Math.min(from,...ivs.map(i=>i.from));
    const en=timeToMin(ev.timeEnd);
    let to=en>from?en:(en>=0?1440:from+DEFAULT_DURATION);
    if(ivs.length) to=Math.max(to,...ivs.map(i=>i.to));
    return {from,to:Math.min(to,1440)};
  }
  const isFirst=ds===r.from,isLast=ds===r.to;
  if(!isFirst&&!isLast) return {all:true};
  // An- bzw. Abreise der Person an diesem Tag; ohne Datum gehört die
  // Anreise auf den ersten, die Abreise auf den letzten Tag.
  const legIvs=[];
  DIRS.forEach(dir=>legsOf(ev,p,dir).forEach(leg=>{
    const ld=(leg.data&&leg.data.date)||(dir==='an'?r.from:r.to);
    if(ld===ds){const iv=legInterval(leg);if(iv)legIvs.push(iv);}
  }));
  const ivs=[...subIvs.filter(Boolean),...legIvs];
  const untimedSub=subIvs.some(i=>!i);
  const from=isFirst&&ivs.length&&!untimedSub?Math.min(...ivs.map(i=>i.from)):0;
  const to=isLast&&ivs.length&&!untimedSub?Math.max(...ivs.map(i=>i.to)):1440;
  if(from===0&&to===1440) return {all:true};
  return {from,to};
}
function occOverlap(a,b){
  if(!a||!b) return false;
  if(a.all||b.all) return true;
  return a.from<b.to&&b.from<a.to;
}

function detectConflicts(){
  const banner=document.getElementById('conflictBanner');
  const listEl=document.getElementById('conflictList');
  if(!banner||!listEl) return;

  const today=todayStr();
  // Ab heute: je Tag und Person, welche Termine wann belegen
  const slots={}; // ds → person → [{ev,occ}]
  events.forEach(ev=>{
    PERSONS.forEach(p=>{
      const r=personRange(ev,p);
      if(!r||r.to<today) return;
      let d=new Date((r.from<today?today:r.from)+'T00:00:00');
      const end=new Date(r.to+'T00:00:00');
      while(d<=end){
        const ds=_ds(d);
        const occ=dayOccupancy(ev,p,ds);
        if(occ){
          ((slots[ds]=slots[ds]||{})[p]=slots[ds][p]||[]).push({ev,occ});
        }
        d.setDate(d.getDate()+1);
      }
    });
  });

  const conflicts=[];
  conflictingEventIds=new Set();
  Object.entries(slots).forEach(([date,byPerson])=>{
    const conflicting=new Set();
    Object.values(byPerson).forEach(list=>{
      for(let i=0;i<list.length;i++)
        for(let j=i+1;j<list.length;j++)
          if(occOverlap(list[i].occ,list[j].occ)){conflicting.add(list[i].ev);conflicting.add(list[j].ev);}
    });
    if(conflicting.size>1){
      const key=conflictKey(date,[...conflicting]);
      if(!dismissedConflictKeys.has(key)){
        conflicts.push({date,evs:[...conflicting],key});
        conflicting.forEach(ev=>conflictingEventIds.add(ev.id));
      }
    }
  });

  conflicts.sort((a,b)=>a.date.localeCompare(b.date));

  if(conflicts.length===0){
    banner.classList.remove('vis');
    return;
  }

  banner.classList.add('vis');
  listEl.innerHTML=conflicts.map(({date,evs,key})=>`
    <div class="conflict-item" id="conflict-item-${esc(key)}" data-key="${esc(key)}">
      <div class="conflict-dot"></div>
      <span class="conflict-link" data-action="openConflictDay" data-date="${esc(date)}" role="button" tabindex="0" title="Im Kalender ansehen"><strong>${fmtD(date)}:</strong>&nbsp;${evs.map(e=>esc(e.title)).join(' · ')}</span>
      <button class="conflict-item-dismiss" data-action="dismissConflict" data-key="${esc(key)}" title="Ausblenden">✕</button>
    </div>`).join('');
}


// COLLAPSIBLE MODAL SECTIONS
function toggleModalSection(btn){
  const arrow=btn.querySelector('.form-section-toggle-arrow');
  const body=btn.nextElementSibling;
  if(!body) return;
  const isOpen=body.classList.contains('open');
  body.classList.toggle('open',!isOpen);
  if(arrow) arrow.classList.toggle('open',!isOpen);
}

// COLLAPSIBLE CARD SECTIONS
function toggleSection(btn){
  const arrow=btn.querySelector('.card-section-arrow');
  const body=btn.nextElementSibling;
  if(!body) return;
  const isOpen=body.classList.contains('open');
  body.classList.toggle('open',!isOpen);
  if(arrow) arrow.classList.toggle('open',!isOpen);
}

// BULK
function toggleBulk(){bulkMode=!bulkMode;selIds.clear();document.getElementById('bulkBtn').classList.toggle('active',bulkMode);document.getElementById('bulkBar').classList.toggle('vis',bulkMode);renderAll();}
function toggleSel(id){selIds.has(id)?selIds.delete(id):selIds.add(id);document.getElementById('bulkInfo').textContent=selIds.size+' ausgewählt';renderAll();}
function selectAll(){filtered().forEach(e=>selIds.add(e.id));document.getElementById('bulkInfo').textContent=selIds.size+' ausgewählt';renderAll();}
function bulkExport(){showToast('Export wurde deaktiviert');}

// HELPERS
function esc(s){if(!s)return '';return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function safeUrl(url){if(!url)return '';const u=url.trim();return /^https?:\/\//i.test(u)?u:'';}
function fmtD(d){if(!d)return '';const dt=new Date(d+'T00:00:00');const wd=dt.toLocaleDateString('de-DE',{weekday:'short'});return wd+', '+dt.toLocaleDateString('de-DE',{day:'2-digit',month:'short',year:'numeric'});}
function fmtDShort(d){if(!d)return '';const dt=new Date(d+'T00:00:00');const wd=dt.toLocaleDateString('de-DE',{weekday:'short'});return wd+', '+dt.toLocaleDateString('de-DE',{day:'2-digit',month:'short'});}
function nowTs(){return new Date().toISOString().replace(/[-:]/g,'').slice(0,15)+'Z';}
function genId(){return 'ev_'+Date.now()+'_'+Math.random().toString(36).slice(2,6);}
function genTodoId(){return 't_'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);}
function genUid(){return 'nous-'+Date.now()+'-'+Math.random().toString(36).slice(2,9)+'@nous.app';}
function safe(s){return(s||'event').replace(/[^a-zA-Z0-9äöüÄÖÜß\-_\s]/g,'').replace(/\s+/g,'_').slice(0,40);}
function icsTs(date,time,allday){if(!date)return '';const d=date.replace(/-/g,'');if(allday)return d;if(time){const t=time.replace(':','')+'00';return d+'T'+t;}return d+'T000000';}

// SMART DATE SYNC
// Zuletzt automatisch vorgeschlagenes Enddatum. Nur solange im Feld genau
// dieser Vorschlag steht, gilt er als unberuehrt und darf mitgezogen werden —
// ein selbst gewaehltes Ende bleibt unangetastet.
let suggestedDateTo='';
function setSuggestedDateTo(v){suggestedDateTo=v||'';}
// Beim Festlegen des Beginns wird derselbe Tag als Ende vorgeschlagen. Das
// spart das zweite Scrollen im Datepicker und aendert nichts an der Semantik:
// Ende == Beginn bleibt ein eintaegiger Termin (siehe autoDetectMultiday).
function suggestDateTo(){
  const fromEl=document.getElementById('f_dateFrom');
  const toEl=document.getElementById('f_dateTo');
  if(!fromEl||!toEl) return;
  const from=fromEl.value;
  if(!from) return;
  const to=toEl.value;
  if(!to||to===suggestedDateTo||to<from){
    toEl.value=from;
    suggestedDateTo=from;
  }
}
function syncSubDates(){
  const from=document.getElementById('f_dateFrom').value;
  if(!from)return;
  const year=from.slice(0,4);
  document.querySelectorAll('.sub-date').forEach(el=>{
    el.min=from;
    // Vorgeschlagenes, noch nicht geaendertes Subevent-Datum zieht mit.
    if(el.hasAttribute('data-autodate')&&el.value===el.dataset.autodate){
      el.value=from;el.dataset.autodate=from;
    }
    if(!el.value) el.setAttribute('placeholder',year);
  });
  const toEl=document.getElementById('f_dateTo');
  if(toEl){toEl.min=from;}
  ['t_toja_an_flugdate','t_toja_ab_flugdate','t_johann_an_flugdate','t_johann_ab_flugdate',
   't_toja_an_zugdate','t_toja_ab_zugdate','t_johann_an_zugdate','t_johann_ab_zugdate'].forEach(id=>{
    const el=document.getElementById(id);
    if(el) el.min=year+'-01-01';
  });
  autoDetectMultiday();
}

// RENDER
function evPrimaryDate(e){return e.multiday?(e.dateFrom||''):(e.date||e.dateFrom||'');}

// ── TRANSPORT: BEIDE PERSONEN ZU EINER LISTE ───────────────────────────
// Fahren beide dieselbe Strecke, soll sie einmal als „Beide" erscheinen und
// nicht zweimal je Person. Zusammengeführt wird über den Haken „gemeinsam"
// und, wo der fehlt, über Flug-/Zugnummer bzw. Notiz.
function legMatchKey(leg){
  if(!leg||!leg.type) return null;
  if(leg.type==='flug'){const n=(leg.data?.num||'').trim();return n?`flug_${n.toLowerCase()}`:null;}
  if(leg.type==='zug'){const n=(leg.data?.num||'').trim();return n?`zug_${n.toLowerCase()}`:null;}
  if(leg.type==='auto') return `auto_${(leg.note||'').trim().toLowerCase()}`;
  if(leg.type==='sonstiges'){const n=(leg.note||'').trim();return n?`son_${n.toLowerCase()}`:null;}
  return null;
}
function legTime(leg){return leg?.data?.dep||leg?.data?.time||'';}
function sortLegsByTime(legs){return [...legs].sort((a,b)=>legTime(a).localeCompare(legTime(b)));}
function mergeLegs(tRaw,jRaw){
  const tLegs=sortLegsByTime(Array.isArray(tRaw)?tRaw:(tRaw&&tRaw.type?[tRaw]:[]));
  const jLegs=sortLegsByTime(Array.isArray(jRaw)?jRaw:(jRaw&&jRaw.type?[jRaw]:[]));
  const usedT=new Set(),usedJ=new Set(),out=[];
  tLegs.forEach((l,i)=>{if(l?.sharedWithBoth){out.push({leg:l,who:'beide'});usedT.add(i);}});
  jLegs.forEach((l,i)=>{if(l?.sharedWithBoth&&!usedJ.has(i)){out.push({leg:l,who:'beide'});usedJ.add(i);}});
  const tMap=new Map();
  tLegs.forEach((l,i)=>{if(!usedT.has(i)&&l){const k=legMatchKey(l);if(k)tMap.set(k,i);}});
  jLegs.forEach((l,i)=>{if(!usedJ.has(i)&&l){const k=legMatchKey(l);if(k&&tMap.has(k)){const ti=tMap.get(k);out.push({leg:tLegs[ti],who:'beide'});usedT.add(ti);usedJ.add(i);}}});
  tLegs.forEach((l,i)=>{if(!usedT.has(i)&&l?.type)out.push({leg:l,who:'toja'});});
  jLegs.forEach((l,i)=>{if(!usedJ.has(i)&&l?.type)out.push({leg:l,who:'johann'});});
  return out.sort((a,b)=>legTime(a.leg).localeCompare(legTime(b.leg)));
}

// ── ZEITLEISTE EINES TERMINS ───────────────────────────────────────────
// Anreise, Unterkunft, Sub-Events und Abreise standen bisher nach Kategorie
// sortiert untereinander — die Abreise also vor den Sub-Events, die sie
// zeitlich abschließt. Hier werden sie stattdessen in die Reihenfolge
// gebracht, in der sie tatsächlich stattfinden, und nach Tagen gruppiert.
//
// Nicht jeder Eintrag trägt ein Datum: Auto- und Sonstiges-Etappen haben
// keines, und Zeiten dürfen fehlen. Fehlt das Datum, wird es aus der
// Richtung erschlossen (Anreise → erster Tag, Abreise → letzter Tag);
// fehlt die Uhrzeit, ordnet die Art den Eintrag innerhalb des Tages ein.
const TL_PRIO={an:0,checkin:1,accom:1,sub:2,checkout:3,ab:4};
const TL_FALLBACK_TIME={an:'00:00',checkin:'00:01',accom:'00:01',sub:'00:02',checkout:'23:58',ab:'23:59'};
function evFirstDate(ev){return ev.multiday?(ev.dateFrom||ev.date||''):(ev.date||ev.dateFrom||'');}
function evLastDate(ev){return ev.multiday?(ev.dateTo||ev.dateFrom||ev.date||''):(ev.date||ev.dateFrom||'');}
function buildEventTimeline(ev){
  const items=[];
  const push=(kind,date,time,payload)=>{
    items.push(Object.assign({kind,date:date||'',time:time||'',
      sortTime:time||TL_FALLBACK_TIME[kind]||'12:00',prio:TL_PRIO[kind]??2},payload));
  };
  const tr=ev.transport||{};
  DIRS.forEach(d=>{
    const fallback=d==='an'?evFirstDate(ev):evLastDate(ev);
    mergeLegs(tr.toja?.[d]||[],tr.johann?.[d]||[]).forEach(({leg,who})=>{
      push(d,leg.data?.date||fallback,legTime(leg)||leg.eta||'',{leg,who,dir:d});
    });
  });
  (ev.accommodations||[]).forEach(a=>{
    if(a.cinDate||a.coutDate){
      if(a.cinDate||a.cinTime) push('checkin',a.cinDate||evFirstDate(ev),a.cinTime,{accom:a});
      if(a.coutDate||a.coutTime) push('checkout',a.coutDate||evLastDate(ev),a.coutTime,{accom:a});
    } else {
      // Ohne Datumsangabe lässt sich kein Check-in erfinden: die Unterkunft
      // erscheint dann als ein Eintrag zu Beginn des Termins.
      push('accom',evFirstDate(ev),'',{accom:a});
    }
  });
  (ev.subevents||[]).forEach(sub=>{ push('sub',sub.date,sub.time,{sub}); });

  const dated=items.filter(i=>i.date).sort((a,b)=>
    a.date.localeCompare(b.date)||a.sortTime.localeCompare(b.sortTime)||a.prio-b.prio);
  const undated=items.filter(i=>!i.date);
  const days=[];
  dated.forEach(i=>{
    const last=days[days.length-1];
    if(last&&last.date===i.date) last.items.push(i);
    else days.push({date:i.date,items:[i]});
  });
  return {days,undated,count:items.length};
}

function timeToMin(t){if(!t)return -1;const[h,m]=t.split(':').map(Number);return h*60+m;}

function renderAll(){
  const now=todayStr();
  let list=filtered();
  const words=searchWords(searchQuery);
  const results=new Map();
  if(words.length) list=list.filter(e=>{const r=searchEvent(e,words);if(r)results.set(e.id,r);return !!r;});
  // Zuerst anstehende (auch laufende) chronologisch, dann vergangene, die jüngsten zuerst
  const isPast=e=>{const d=evLastDate(e);return !!d&&d<now;};
  const startKey=e=>(evPrimaryDate(e)||'9999')+' '+(e.allday||!e.time?'':e.time);
  let upcoming=list.filter(e=>!isPast(e)).sort((a,b)=>startKey(a).localeCompare(startKey(b)));
  let past=list.filter(isPast).sort((a,b)=>startKey(b).localeCompare(startKey(a)));
  if(timeFilter==='upcoming') past=[];
  else if(timeFilter==='past') upcoming=[];
  _overviewIds=[...upcoming,...past].map(e=>e.id);
  const c=document.getElementById('eventList');
  if(c){
    const opts=words.length?{words,results}:null;
    let html='';
    const total=upcoming.length+past.length;
    if(words.length||filtersActive()){
      html+=`<div class="search-summary">${total?`${total} ${words.length?'Treffer':total===1?'Termin':'Termine'}`:''}</div>`;
    }
    if(!total){
      html+=words.length
        ?`<div class="empty-state"><div class="empty-title">Keine Treffer für „${esc(searchQuery.trim())}“</div><div class="empty-sub">Andere Schreibweise versuchen oder Filter zurücksetzen.</div></div>`
        :filtersActive()
          ?`<div class="empty-state"><div class="empty-title">Keine Termine</div><div class="empty-sub">Mit diesen Filtern gibt es nichts anzuzeigen.</div></div>`
          :`<div class="empty-state"><div class="empty-title">Keine Termine</div><div class="empty-sub">Erstelle deinen ersten gemeinsamen Termin</div></div>`;
    }
    if(upcoming.length) html+=`<div class="tl-section-head">Anstehend <span>${upcoming.length}</span></div>`+timelineHtml(upcoming,false,opts);
    if(past.length) html+=`<div class="tl-section-head">Vergangen <span>${past.length}</span></div>`+timelineHtml(past,true,opts);
    c.innerHTML=html;
  }
  detectConflicts();
}

function renderTimeline(cid,list){
  const c=document.getElementById(cid);
  if(!c)return;
  if(!list.length){c.innerHTML=`<div class="empty-state"><div class="empty-title">Keine Termine</div><div class="empty-sub">Erstelle deinen ersten gemeinsamen Termin</div></div>`;return;}
  c.innerHTML=timelineHtml(list,false,null);
}
// Nach Tagen gruppiert; newestFirst dreht die Reihenfolge der Tage um
function timelineHtml(list,newestFirst,opts){
  const groups={};
  list.forEach(ev=>{const d=evPrimaryDate(ev)||'';if(!groups[d])groups[d]=[];groups[d].push(ev);});
  const sortedDates=Object.keys(groups).sort((a,b)=>(a||'9999').localeCompare(b||'9999'));
  if(newestFirst) sortedDates.reverse();
  const card=e=>renderCard(e,opts?{words:opts.words,hit:searchHitHtml(opts.results.get(e.id),opts.words)}:null);

  let html='';
  sortedDates.forEach(d=>{
    const dayEvs=[...groups[d]].sort((a,b)=>{
      const at=timeToMin(a.time),bt=timeToMin(b.time);
      if(at===-1&&bt===-1)return 0;if(at===-1)return 1;if(bt===-1)return -1;return at-bt;
    });
    html+=`<div class="tl-date-head"><span>${d?fmtD(d):'Ohne Datum'}</span></div>`;

    // Pair overlapping timed events (within 60 min) into 2-col rows
    const rows=[];
    dayEvs.forEach(ev=>{
      const t=timeToMin(ev.time);
      if(t>-1&&rows.length){
        const last=rows[rows.length-1];
        if(last.length<2&&timeToMin(last[last.length-1].time)>-1&&Math.abs(t-timeToMin(last[last.length-1].time))<60){
          last.push(ev);return;
        }
      }
      rows.push([ev]);
    });
    rows.forEach(row=>{
      if(row.length===2){
        html+=`<div class="tl-row-2">${row.map(e=>`<div class="tl-col">${card(e)}</div>`).join('')}</div>`;
      } else {
        html+=card(row[0]);
      }
    });
  });
  return html;
}

function renderList(cid,list){
  const c=document.getElementById(cid);
  if(!list.length){c.innerHTML=`<div class="empty-state"><div class="empty-title">Keine Termine</div><div class="empty-sub">Erstelle deinen ersten gemeinsamen Termin</div></div>`;return;}
  c.innerHTML=list.map(e=>renderCard(e)).join('');
}

function ownerDot(o){if(o==='toja')return 'dot-toja';if(o==='johann')return 'dot-johann';return 'dot-beide';}

// RSVP-Hinweis auf der Karte, solange die Rückmeldung noch aussteht
function rsvpCardLine(e){
  const open=rsvpOpenPersons(e);
  if(!open.length||!e.rsvpDeadline) return open.length?`<div class="card-rsvp rsvp-calm">RSVP offen · ohne Frist</div>`:'';
  const days=daysUntil(e.rsvpDeadline);
  const who=participants(e).length>1&&open.length<participants(e).length?' ('+open.map(personLabel).join(', ')+')':'';
  return `<div class="card-rsvp ${rsvpUrgency(days)}">RSVP bis ${fmtDShort(e.rsvpDeadline)} · ${rsvpDueText(days)}${who}</div>`;
}
function renderCard(e,opts){
  const isM=e.multiday;
  const ds=isM?`${fmtD(e.dateFrom)} – ${fmtD(e.dateTo)}`:fmtD(e.date);
  const ppHtml=personDatesHtml(e);
  // In den Abschnitten der Karte steht das Jahr schon in der Kopfzeile darüber.
  // Weggelassen wird es nur, solange alles im selben Jahr liegt — ein Termin
  // über den Jahreswechsel behält die volle Angabe.
  const cardYear=(evPrimaryDate(e)||'').slice(0,4);
  const fmtDCard=d=>((d||'').slice(0,4)===cardYear?fmtDShort(d):fmtD(d));
  const ts=(!e.allday&&e.time)?e.time+' Uhr':'Ganztägig';
  const sel=selIds.has(e.id);
  const cardCls=cardStatusClass(e);
  const statusBadges=statusBadgesHtml(e);
  const rsvpLine=rsvpCardLine(e);

  let sections='';

  if(e.subevents&&e.subevents.length){
    const sortedSubs=[...e.subevents].sort((a,b)=>((a.date||'')+(a.time||'')).localeCompare((b.date||'')+(b.time||'')));
    const declinedCount=sortedSubs.filter(s=>subDeclinedForViewer(e,s)).length;
    // Abgesagte Sub-Events ausgegraut ans Ende, damit die ersten drei Zeilen
    // zeigen, was tatsächlich stattfindet.
    const ordered=[...sortedSubs.filter(s=>!subDeclinedForViewer(e,s)),...sortedSubs.filter(s=>subDeclinedForViewer(e,s))];
    sections+=`<div class="card-section">
      <div class="card-section-toggle" data-action="toggleSection">
        <span class="card-section-title">Subevents (${e.subevents.length}${declinedCount?' · '+declinedCount+' abgesagt':''})</span>
        <span class="card-section-arrow">▾</span>
      </div>
      <div class="card-section-body">
        ${ordered.slice(0,3).map(s=>{const dc=effectiveDress(e,s);const decl=subDeclinedForViewer(e,s);return `<div class="sub-row${decl?' sub-declined':''}"><div class="sub-dot"></div><span>${esc(s.title)||'—'}${s.date?' · '+fmtDCard(s.date):''}${s.time?' · '+esc(s.time):''}${dc&&!decl?`<span class="dress-tag">${esc(dc)}</span>`:''}</span></div>`;}).join('')}
        ${e.subevents.length>3?`<div style="font-size:0.72rem;color:var(--text3);margin-top:2px">+${e.subevents.length-3} weitere</div>`:''}
      </div>
    </div>`;
  }

  const openTodos=(e.todos||[]).filter(t=>!t.done);
  const doneTodos=(e.todos||[]).filter(t=>t.done);
  if(openTodos.length){
    sections+=`<div class="card-section">
      <div class="card-section-toggle" data-action="toggleSection">
        <span class="card-section-title">To-dos — ${openTodos.length} offen${doneTodos.length?' · '+doneTodos.length+' erledigt':''}</span>
        <span class="card-section-arrow">▾</span>
      </div>
      <div class="card-section-body">
        ${openTodos.slice(0,4).map(t=>`<div class="todo-row">
          <div class="todo-check" data-action="toggleTodoCard" data-ev-id="${e.id}" data-todo-id="${t.id}">✓</div>
          <span style="flex:1">${esc(t.text)||'—'}</span>
          <div class="todo-owner-dot ${ownerDot(t.owner||'beide')}"></div>
        </div>`).join('')}
        ${openTodos.length>4?`<div style="font-size:0.72rem;color:var(--text3);margin-top:2px">+${openTodos.length-4} weitere</div>`:''}
      </div>
    </div>`;
  }

  // Transport summary — chronological across all persons
  const tr=e.transport||{};
  const cardLegStr=leg=>{
    if(leg.type==='flug'&&leg.data){const f=leg.data;return `${esc(f.num)} ${esc(f.from)}→${esc(f.to)}${f.dep?' · '+esc(f.dep):''}${f.arr?'–'+esc(f.arr):''}`.trim();}
    if(leg.type==='zug'&&leg.data){const t=leg.data;return `${esc(t.num)} ${esc(t.from)}→${esc(t.to)}${t.dep?' · '+esc(t.dep):''}${t.arr?'–'+esc(t.arr):''}`.trim();}
    if(leg.type==='auto') return [leg.eta?'ETA '+esc(leg.eta):'',leg.note?esc(leg.note):''].filter(Boolean).join(' · ')||'Auto';
    if(leg.type==='sonstiges') return `⋯ ${esc(leg.note)||''}`;
    return '';
  };
  const trWhoColor={beide:'var(--purple)',toja:'var(--toja-color)',johann:'var(--johann-color)'};
  const trWhoLabel={beide:'Beide',toja:'Toja',johann:'Johann'};
  const trRows={an:mergeLegs(tr.toja?.an||[],tr.johann?.an||[]),ab:mergeLegs(tr.toja?.ab||[],tr.johann?.ab||[])};
  const hasAn=trRows.an.length>0,hasAb=trRows.ab.length>0;
  if(hasAn||hasAb){
    const trCount=trRows.an.length+trRows.ab.length;
    let trHtml=`<div class="card-section">
      <div class="card-section-toggle" data-action="toggleSection">
        <span class="card-section-title">Transport (${trCount})</span>
        <span class="card-section-arrow">▾</span>
      </div>
      <div class="card-section-body">`;
    if(hasAn){
      trHtml+=`<div style="font-size:0.68rem;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:0.07em;margin:4px 0 3px">Anreise</div>`;
      trHtml+=trRows.an.map(({leg,who})=>{const s=cardLegStr(leg);return s?`<div class="sub-row" style="margin-left:6px"><div class="sub-dot" style="background:var(--blue);opacity:0.5"></div><span style="font-size:0.76rem"><span style="color:${trWhoColor[who]};font-weight:700">${trWhoLabel[who]}</span> ${s}</span></div>`:''}).join('');
    }
    if(hasAb){
      trHtml+=`<div style="font-size:0.68rem;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:0.07em;margin:${hasAn?'7px':'4px'} 0 3px">Abreise</div>`;
      trHtml+=trRows.ab.map(({leg,who})=>{const s=cardLegStr(leg);return s?`<div class="sub-row" style="margin-left:6px"><div class="sub-dot" style="background:var(--red);opacity:0.4"></div><span style="font-size:0.76rem"><span style="color:${trWhoColor[who]};font-weight:700">${trWhoLabel[who]}</span> ${s}</span></div>`:''}).join('');
    }
    trHtml+='</div></div>';
    sections+=trHtml;
  }

  const cardExps=FEATURE_KOSTEN?eventExpenses(e).filter(x=>expCents(x)):[];
  if(cardExps.length){
    const openExps=cardExps.filter(x=>!x.settledAt);
    const bal=sumBalance(openExps);
    sections+=`<div class="card-section">
      <div class="card-section-toggle" data-action="toggleSection">
        <span class="card-section-title">Kosten (${cardExps.length}) — ${fmtEur(sumTotal(cardExps))}</span>
        <span class="card-section-arrow">▾</span>
      </div>
      <div class="card-section-body">
        ${cardExps.slice(0,4).map(x=>`<div class="sub-row"><div class="sub-dot" style="background:var(--blue);opacity:0.5"></div><span>${esc(x.desc)||'—'} · ${fmtEur(expCents(x))} · <span style="color:var(--${x.paidBy}-color);font-weight:700">${personLabel(x.paidBy)}</span>${x.settledAt?' · abgerechnet':''}</span></div>`).join('')}
        ${cardExps.length>4?`<div style="font-size:0.72rem;color:var(--text3);margin-top:2px">+${cardExps.length-4} weitere</div>`:''}
        <div style="font-size:0.74rem;margin-top:4px" class="${balanceClass(bal)}"><strong>${openExps.length?balanceText(bal):'Alles abgerechnet'}</strong></div>
      </div>
    </div>`;
  }

  // Accommodations in card
  if(e.accommodations&&e.accommodations.length){
    sections+=`<div class="card-section">
      <div class="card-section-toggle" data-action="toggleSection">
        <span class="card-section-title">Unterkunft (${e.accommodations.length})</span>
        <span class="card-section-arrow">▾</span>
      </div>
      <div class="card-section-body">
        ${e.accommodations.slice(0,2).map(a=>{const sl=safeUrl(a.link);return `<div class="sub-row" style="flex-direction:column;align-items:flex-start;gap:2px"><div style="display:flex;align-items:flex-start;gap:6px"><div class="sub-dot" style="background:#9b7ec8;opacity:0.7;flex-shrink:0"></div><span>${esc(a.name)||'—'}${a.cinDate?' · '+fmtDCard(a.cinDate):''}${a.coutDate?' – '+fmtDCard(a.coutDate):''}</span></div>${a.ref?`<div style="font-size:0.72rem;color:var(--text2);padding-left:14px">Ref: <span style="font-family:monospace">${esc(a.ref)}</span></div>`:''}${sl?`<div style="padding-left:14px"><a href="${sl}" target="_blank" rel="noopener noreferrer" style="font-size:0.72rem;color:var(--blue)">🔗 Buchungslink</a></div>`:''}</div>`;}).join('')}
      </div>
    </div>`;
  }

  if(e.attachments&&e.attachments.length){
    sections+=`<div class="card-section">
      <div class="card-section-toggle" data-action="toggleSection">
        <span class="card-section-title">Anhänge (${e.attachments.length})</span>
        <span class="card-section-arrow">▾</span>
      </div>
      <div class="card-section-body">
        <div class="att-row">${e.attachments.map(a=>a.type&&a.type.startsWith('image/')?`<div class="att-thumb">${attImgTag(a,'')}</div>`:`<div class="att-thumb">📄</div>`).join('')}</div>
      </div>
    </div>`;
  }

  return `<div class="event-card ${cardCls} ${sel?'selected':''}" data-action="openPreview" data-ev-id="${e.id}" style="cursor:pointer">
    <div class="card-select ${bulkMode?'vis':''} ${sel?'chk':''}" data-action="toggleSel" data-ev-id="${e.id}">${sel?'✓':''}</div>
    <div class="card-header" style="${bulkMode?'padding-left:38px':''}">
      <div class="card-left">
        <div class="card-title-row">
          <div class="card-title">${opts&&opts.words?highlightText(e.title,opts.words):esc(e.title)}</div>
          <span class="badge ${OC[e.owner||'gemeinsam']}">${OL[e.owner||'gemeinsam']}</span>
        </div>
        <div class="card-meta">
          <span>${ds}</span>
          ${!isM?`<span>${ts}</span>`:''}
        </div>
        ${ppHtml||''}
        ${e.location?`<div class="card-meta" style="margin-top:2px">${navLink(e.location)}</div>`:''}
        ${e.dresscode&&!(e.subevents&&e.subevents.length)?`<div class="card-meta" style="margin-top:2px"><span class="dress-tag" style="margin-left:0">${esc(e.dresscode)}</span></div>`:''}
        ${rsvpLine}
        ${opts&&opts.hit||''}
      </div>
      <div class="card-right">
        ${statusBadges}
        <div class="card-actions">
          <div class="card-menu-wrap">
            <div class="card-btn card-menu-btn" data-action="toggleCardMenu" data-ev-id="${e.id}" title="Optionen">⋮</div>
            <div class="card-menu" id="cm_${e.id}">
              <div class="card-menu-item" data-action="openPreview" data-ev-id="${e.id}">Vorschau</div>
              <div class="card-menu-item" data-action="openModal" data-ev-id="${e.id}">Bearbeiten</div>
              ${FEATURE_KOSTEN?`<div class="card-menu-item" data-action="openExpenseModal" data-ev-id="${e.id}">Ausgabe hinzufügen</div>`:''}
              ${eventHasMapData(e)?`<div class="card-menu-item" data-action="openEventMap" data-ev-id="${e.id}">Karte</div>`:''}
            </div>
          </div>
        </div>
      </div>
    </div>
    ${sections}
  </div>`;
}

// TOGGLE TODO IN CARD
async function toggleTodo(evId,todoId){
  if(!syncGuard()) return false;
  const ev=events.find(e=>e.id===evId);if(!ev)return false;
  let todo=(ev.todos||[]).find(t=>t.id===todoId);
  if(!todo){
    for(const sub of (ev.subevents||[])){
      todo=(sub.todos||[]).find(t=>t.id===todoId);
      if(todo) break;
    }
  }
  if(!todo) return false;
  todo.done=!todo.done;
  // RSVP-To-do abgehakt = Rückmeldung an den Gastgeber ist verschickt
  if(todo.kind==='rsvp'){
    ev.rsvpSent=Object.assign({},ev.rsvpSent||{});
    (todo.rsvpFor||[]).forEach(p=>{ev.rsvpSent[p]=todo.done;});
  }
  saveData();
  // Erst übertragen, dann protokollieren: sonst meldet das Protokoll eine
  // Änderung, die beim anderen nie angekommen ist.
  if(!await persistEvent(ev)){await reloadFromSupabase();return false;}
  logActivity('todo',ev.title,`To-do ${todo.done?'erledigt':'wieder geöffnet'}: „${todo.text}"`,ev.id);
  return true;
}

// CALENDAR
// Monats- oder Jahresansicht; die Wahl bleibt auf dem Gerät gespeichert.
const CAL_MODE_SK='nous_cal_mode';
let calMode=(()=>{try{return localStorage.getItem(CAL_MODE_SK)==='year'?'year':'month';}catch(e){return 'month';}})();
function setCalMode(m){
  calMode=m==='year'?'year':'month';
  try{localStorage.setItem(CAL_MODE_SK,calMode);}catch(e){}
  _ycScrolledYear=null;
  renderCal();
}
function calPrev(){if(calMode==='year'){calY--;}else{calM--;if(calM<0){calM=11;calY--;}}renderCal();}
function calNext(){if(calMode==='year'){calY++;}else{calM++;if(calM>11){calM=0;calY++;}}renderCal();}
let selCalDay=null;

function renderCal(){
  document.querySelectorAll('.cal-mode-btn').forEach(b=>b.classList.toggle('active',b.dataset.mode===calMode));
  const yc=document.getElementById('yearCal'),mc=document.getElementById('monthCal');
  if(yc) yc.style.display=calMode==='year'?'':'none';
  if(mc) mc.style.display=calMode==='year'?'none':'';
  if(calMode==='year'){renderYearCal();return;}
  document.getElementById('calLabel').textContent=MONTHS[calM]+' '+calY;
  const today=todayStr();
  const fd=new Date(calY,calM,1).getDay(), off=(fd===0)?6:fd-1;
  const dim=new Date(calY,calM+1,0).getDate();
  const prevY=calM===0?calY-1:calY, prevM=calM===0?11:calM-1;
  const prevDim=new Date(calY,calM,0).getDate();
  const nextY=calM===11?calY+1:calY, nextM=calM===11?0:calM+1;

  // Day labels
  document.getElementById('calDayLabels').innerHTML=DAYS.map(d=>`<div class="cal-day-label">${d}</div>`).join('');

  // Build cells: prev-month tail + current month + next-month head to fill complete weeks
  const cells=[];
  for(let i=off-1;i>=0;i--){
    const d=prevDim-i;
    cells.push({date:`${prevY}-${String(prevM+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`,other:true});
  }
  for(let d=1;d<=dim;d++){
    cells.push({date:`${calY}-${String(calM+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`,other:false});
  }
  const trailing=cells.length%7===0?0:7-(cells.length%7);
  for(let d=1;d<=trailing;d++){
    cells.push({date:`${nextY}-${String(nextM+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`,other:true});
  }

  const cellDates=cells.map(c=>c.date);
  const firstDate=cellDates[0], lastDate=cellDates[cellDates.length-1];

  const multiEvs=filtered().filter(e=>e.multiday&&e.dateFrom&&e.dateTo&&e.dateTo>=firstDate&&e.dateFrom<=lastDate);
  const singleEvs=filtered().filter(e=>!e.multiday&&e.date);

  // Assign bar rows (max 3)
  const barRows=[];
  const rowOccupied={};
  for(let r=0;r<3;r++) rowOccupied[r]={};

  multiEvs.forEach(ev=>{
    let sc=-1,ec=-1;
    cellDates.forEach((d,i)=>{if(d>=ev.dateFrom&&d<=ev.dateTo){if(sc===-1)sc=i;ec=i;}});
    if(sc===-1) return;
    let row=-1;
    for(let r=0;r<3;r++){
      let free=true;
      for(let ci=sc;ci<=ec;ci++){if(rowOccupied[r][ci]){free=false;break;}}
      if(free){row=r;break;}
    }
    if(row===-1) return;
    for(let ci=sc;ci<=ec;ci++) rowOccupied[row][ci]=true;
    barRows.push({ev,sc,ec,row});
  });

  const years=[...new Set(cells.map(c=>parseInt(c.date.slice(0,4))))];
  const holidays=Object.assign({},...years.map(y=>getHolidays(y)));

  let gridHtml='';
  cells.forEach(({date:ds,other},ci)=>{
    const singleOnDay=singleEvs.filter(e=>e.date===ds);
    const dots=singleOnDay.slice(0,4).map(e=>`<div class="cal-dot ow-${e.owner||'gemeinsam'}"></div>`).join('');
    const hol=holidays[ds];
    const barsOnCell=barRows.filter(b=>ci>=b.sc&&ci<=b.ec);
    // Highest bar row used on this cell (0-indexed; -1 = no bars)
    const maxRow=barsOnCell.length>0?Math.max(...barsOnCell.map(b=>b.row)):-1;
    // Hide holiday label when all 3 bar rows are occupied (no space below)
    const showHoliday=hol&&maxRow<2;
    let holHtml='';
    if(showHoliday){
      const badge=hol.states==='BY'?'<span class="cal-hol-badge badge-by">BY</span>':hol.states==='HE'?'<span class="cal-hol-badge badge-he">HE</span>':hol.states==='BYHE'?'<span class="cal-hol-badge badge-byhe">BY·HE</span>':'';
      holHtml=`<div class="cal-holiday hol-${hol.states||'nat'}" title="${esc(hol.name)}${hol.states==='BY'?' (nur Bayern)':hol.states==='HE'?' (nur Hessen)':hol.states==='BYHE'?' (Bayern + Hessen)':''}">${esc(hol.name)}${badge}</div>`;
    }
    let barsHtml='';
    barsOnCell.forEach(b=>{
      const isStart=ci===b.sc,isEnd=ci===b.ec,isSolo=isStart&&isEnd;
      const isRowStart=ci%7===0&&ci>b.sc;
      // Tagesgenaue Einfärbung: gemeinsame Tage grün, Alleintage in Personenfarbe
      const present=presentPersons(b.ev,ds);
      const owner=b.ev.owner||'gemeinsam';
      const segCls=owner!=='gemeinsam'?`bar-ow-${owner}`
        :present.length===1?`bar-ow-${present[0]}`
        :present.length===0?'bar-absent':'bar-ow-gemeinsam';
      const cls=`cal-bar-segment ${segCls}${isSolo?' bar-solo':isStart?' bar-start':isEnd?' bar-end':isRowStart?' bar-row-start':''}`;
      const top=26+b.row*16;
      const label=(isStart||isRowStart)?`<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;display:block">${esc(b.ev.title)||SL[b.ev.status]||''}</span>`:`<span></span>`;
      barsHtml+=`<div class="${cls}" style="position:absolute;top:${top}px;left:${isStart||isRowStart?'2px':'0'};right:${isEnd?'2px':'0'};pointer-events:auto;overflow:hidden" data-action="showCalDay" data-day="${ds}" title="${esc(b.ev.title)}${hasPersonDates(b.ev)?' · '+esc(present.length?present.map(personLabel).join(' + '):'niemand anwesend'):''}">${label}</div>`;
    });
    const hasBar=barsHtml.length>0;
    // Cell height: bars + holiday row below (14px) when shown, otherwise normal padding
    const barsH=hasBar?26+(maxRow+1)*16:0;
    const minH=showHoliday?Math.max(52,barsH+16):hasBar?barsH+4:0;
    const extraHeight=minH>52?`--cell-min:${minH}px`:'';
    gridHtml+=`<div class="cal-cell${other?' other-month':''}${ds===today?' today':''}${selCalDay===ds?' sel-day':''}${hol?' has-holiday':''}" data-action="showCalDay" data-day="${ds}" style="${extraHeight}">
      <span class="day-num">${parseInt(ds.slice(8))}</span>
      ${singleOnDay.length?`<div class="cal-dots">${dots}</div>`:''}
      ${barsHtml}
      ${holHtml}
    </div>`;
  });

  document.getElementById('calGrid').innerHTML=gridHtml;
}
// ── JAHRESKALENDER ─────────────────────────────────────────────────────
// Klassischer Jahresplaner: die Monate als Spalten, eine Zeile je Tag
// (1.–31.). Auf dem iPhone stehen zwei Monate nebeneinander; Monate werden
// waagerecht, Tage senkrecht gescrollt. Jede Zelle nennt Datum und Wochentag,
// montags steht die Kalenderwoche. Termine laufen in festen Spuren, damit
// ein mehrtägiger Termin über die Tage hinweg an derselben Stelle bleibt.
// Tage, die man abgesagt hat (Termin oder alle Sub-Events des Tages),
// erscheinen ausgegraut.
// Mehrtägige Termine laufen als senkrechte Balken am linken Zellrand (bis zu
// drei nebeneinander), rechts stehen Termintitel, Sub-Events mit Uhrzeit und
// eintägige Termine als farbige Chips.
const YC_BAR_LANES=3;
let _ycScrolledYear=null;
function isoWeek(dt){
  const d=new Date(Date.UTC(dt.getFullYear(),dt.getMonth(),dt.getDate()));
  const day=d.getUTCDay()||7;
  d.setUTCDate(d.getUTCDate()+4-day);
  const y0=new Date(Date.UTC(d.getUTCFullYear(),0,1));
  return Math.ceil(((d-y0)/86400000+1)/7);
}
// Wer ist an diesem Tag bei diesem Termin tatsächlich belegt?
function occupiedPersons(ev,ds){return participants(ev).filter(p=>dayOccupancy(ev,p,ds));}
function ycChipClass(ev,ds){
  const occ=occupiedPersons(ev,ds);
  if(!occ.length) return 'absent';
  const owner=ev.owner||'gemeinsam';
  if(owner!=='gemeinsam') return 'ow-'+owner;
  return occ.length===1?'ow-'+occ[0]:'ow-gemeinsam';
}
// Titelzeile eines mehrtägigen Termins: Farbe nach dem ganzen Termin, nicht nach
// dem ersten Tag, damit ein abgesagter Auftakt nicht den Termin durchstreicht.
function ycTitleClass(ev){
  if(fullyDeclined(ev)) return 'absent';
  const owner=ev.owner||'gemeinsam';
  if(owner!=='gemeinsam') return 'ow-'+owner;
  const ps=activeParticipants(ev);
  return ps.length===1?'ow-'+ps[0]:'ow-gemeinsam';
}
// So viele Monatsspalten wie Platz ist (mind. 2, höchstens 12). Am Handy
// je ≥ 150 px, am Desktop ≥ 120 px, damit auf großen Bildschirmen alle
// 12 Monate nebeneinander passen.
function sizeYearCal(){
  const box=document.getElementById('yearCal');
  if(!box||!box.clientWidth) return;
  const dayW=30,w=box.clientWidth,minW=isWide()?120:150;
  const n=Math.max(2,Math.min(12,Math.floor((w-dayW)/minW)));
  box.style.setProperty('--ycw',Math.floor((w-dayW)/n)+'px');
}
function scrollYearCalTo(ds){
  const box=document.getElementById('yearCal');
  if(!box) return;
  const m=parseInt(ds.slice(5,7),10)-1,d=parseInt(ds.slice(8,10),10);
  const head=box.querySelector(`.yc-month[data-month="${m}"]`);
  const dayCol=box.querySelector('.yc-daynum');
  if(!head||!dayCol) return;
  // Monat möglichst so, dass er ganz sichtbar ist; Tag mit einer Zeile Luft
  const maxLeft=box.scrollWidth-box.clientWidth;
  box.scrollLeft=Math.min(maxLeft,Math.max(0,head.offsetLeft-dayCol.offsetWidth));
  box.scrollTop=Math.max(0,(d-2)*dayCol.offsetHeight);
}
// Zeilen je Tag richten sich nach der Zeilenhöhe aus dem CSS (--ych): am
// großen Bildschirm drei, am Handy und bei wenig Höhe zwei.
let _ycLines=0;
function ycMaxLines(){
  const box=document.getElementById('yearCal');
  const h=box?parseFloat(getComputedStyle(box).getPropertyValue('--ych')):0;
  return h>=60?3:2;
}
function renderYearCal(){
  const box=document.getElementById('yearCal');
  if(!box) return;
  sizeYearCal();
  _ycLines=ycMaxLines();
  document.getElementById('calLabel').textContent=String(calY);
  const keepLeft=box.scrollLeft,keepTop=box.scrollTop;
  const now=new Date(),today=todayStr();
  const holidays=getHolidays(calY);
  const list=filtered();
  const pad=n=>String(n).padStart(2,'0');
  // Spuren je Monat
  const months=[];
  for(let m=0;m<12;m++){
    const dim=new Date(calY,m+1,0).getDate();
    const mFrom=`${calY}-${pad(m+1)}-01`,mTo=`${calY}-${pad(m+1)}-${pad(dim)}`;
    const evs=list.map(ev=>({ev,r:evRange(ev)})).filter(x=>x.r&&x.r.from<=mTo&&x.r.to>=mFrom)
      .map(x=>({ev:x.ev,r:x.r,multi:x.r.from<x.r.to,from:x.r.from<mFrom?mFrom:x.r.from,to:x.r.to>mTo?mTo:x.r.to}))
      .sort((a,b)=>a.from.localeCompare(b.from)||b.to.localeCompare(a.to)||(a.ev.time||'').localeCompare(b.ev.time||''));
    // Spuren nur für die Balken der mehrtägigen Termine
    const laneEnd=[];
    evs.filter(x=>x.multi).forEach(x=>{
      let l=laneEnd.findIndex(end=>end<x.from);
      if(l<0){l=laneEnd.length;laneEnd.push(x.to);} else laneEnd[l]=x.to;
      x.lane=l;
    });
    const lanes=Math.min(YC_BAR_LANES,laneEnd.length);
    months.push({dim,evs,padL:lanes?5+lanes*7:4});
  }
  let html=`<div class="yc-grid"><div class="yc-corner"></div>`;
  for(let m=0;m<12;m++) html+=`<div class="yc-month${calY===now.getFullYear()&&m===now.getMonth()?' cur':''}" data-month="${m}">${MONTHS[m]}</div>`;
  for(let d=1;d<=31;d++){
    html+=`<div class="yc-daynum">${d}</div>`;
    for(let m=0;m<12;m++){
      const {dim,evs,padL}=months[m];
      if(d>dim){html+=`<div class="yc-cell none"></div>`;continue;}
      const ds=`${calY}-${pad(m+1)}-${pad(d)}`;
      const dt=new Date(calY,m,d);
      const wdi=(dt.getDay()+6)%7;
      const hol=holidays[ds];
      const onDay=evs.filter(x=>ds>=x.from&&ds<=x.to);
      // Balken: durchgehend über die Tage, abgerundet an Anfang und Ende
      let bars='';
      onDay.filter(x=>x.multi&&x.lane<YC_BAR_LANES).forEach(x=>{
        const cls=['yc-bar',ycChipClass(x.ev,ds),ds===x.r.from?'first':'',ds===x.r.to?'last':''].filter(Boolean).join(' ');
        bars+=`<div class="${cls}" style="left:${3+x.lane*7}px" title="${esc(x.ev.title)}"></div>`;
      });
      // Zeilen rechts, je Termin gruppiert: zuerst die mehrtägigen in der
      // Reihenfolge ihrer Balken (Titel nur am ersten Tag bzw. Monatsanfang,
      // darunter die Sub-Events des Tages), danach eintägige Termine nach Uhrzeit.
      // So steht ein Sub-Event nie unter dem Titel eines fremden Termins.
      const subLines=ev=>(ev.subevents||[]).filter(sub=>sub.date===ds)
        .sort((a,b)=>(a.time||'').localeCompare(b.time||''))
        .map(sub=>{
          const off=subDeclinedForAll(ev,sub)||fullyDeclined(ev);
          const tip=`${ev.title||''} · ${sub.title||''}${sub.time?' · '+sub.time+(sub.timeEnd?'–'+sub.timeEnd:''):''}${off?' (abgesagt)':''}`;
          return `<div class="yc-line${off?' off':''}" title="${esc(tip)}">${sub.time?`<b>${esc(sub.time)}</b> `:''}${esc(sub.title||'Sub-Event')}</div>`;
        });
      const lines=[];
      onDay.filter(x=>x.multi).sort((a,b)=>a.lane-b.lane).forEach(x=>{
        if(ds===x.from) lines.push(`<div class="yc-title ${ycTitleClass(x.ev)}" title="${esc(x.ev.title)}">${esc(x.ev.title)}</div>`);
        lines.push(...subLines(x.ev));
      });
      onDay.filter(x=>!x.multi).map(x=>({ev:x.ev,t:!x.ev.allday&&x.ev.time?x.ev.time:''}))
        .sort((a,b)=>a.t.localeCompare(b.t)).forEach(({ev,t})=>{
          lines.push(`<div class="yc-chip ${ycChipClass(ev,ds)}" title="${esc(ev.title)}">${esc((t?t+' ':'')+(ev.title||''))}</div>`);
          lines.push(...subLines(ev));
        });
      // Was nicht mehr passt, zählt ein kleines „+N“ in der Kopfzeile.
      const maxLines=_ycLines;
      const shown=lines.slice(0,maxLines);
      const more=lines.length-shown.length;
      const cls=['yc-cell',wdi>=5?'we':'',hol?'hol':'',ds===today?'today':'',selCalDay===ds?'sel':''].filter(Boolean).join(' ');
      html+=`<div class="${cls}" data-action="showCalDay" data-day="${ds}" style="padding-left:${padL}px">
        ${bars}
        <div class="yc-cell-head"><span class="yc-num">${d}</span><span class="yc-wd">${DAYS[wdi]}</span>${hol?`<span class="yc-hol" title="${esc(hol.name)}">${esc(hol.name)}</span>`:''}${more?`<span class="yc-more" title="${more} weitere">+${more}</span>`:''}${wdi===0?`<span class="yc-kw">KW ${isoWeek(dt)}</span>`:''}</div>
        ${shown.join('')}
      </div>`;
    }
  }
  html+=`</div>`;
  box.innerHTML=html;
  if(_ycScrolledYear!==calY){
    // Beim ersten Öffnen eines Jahres zum aktuellen Monat und Tag springen
    _ycScrolledYear=calY;
    scrollYearCalTo(calY===now.getFullYear()?today:`${calY}-01-01`);
  } else {
    box.scrollLeft=keepLeft;box.scrollTop=keepTop;
  }
}

function calDayHtml(ds,forPane){
  const de=filtered().filter(e=>e.multiday?ds>=e.dateFrom&&ds<=e.dateTo:e.date===ds);
  const hol=getHolidays(parseInt(ds.slice(0,4)))[ds];
  const holNote=hol?`<div class="cal-day-holiday hol-${hol.states||'nat'}">${esc(hol.name)}${hol.states==='BY'?' <small>(nur Bayern)</small>':hol.states==='HE'?' <small>(nur Hessen)</small>':hol.states==='BYHE'?' <small>(Bayern · Hessen)</small>':''}</div>`:'';
  if(!de.length){
    if(forPane) return `<div class="cal-day-title">${fmtD(ds)}</div>${holNote}<div class="dp-empty-small">Keine Termine an diesem Tag.</div>`;
    return hol?`<div class="cal-day-title">${fmtD(ds)}</div>${holNote}`:'';
  }
  return `<div class="cal-day-title">${fmtD(ds)}</div>${holNote}`+de.map(e=>renderCard(e)).join('');
}
function showCalDay(ds){
  selCalDay=ds;renderCal();
  document.getElementById('calDayEvents').innerHTML=calDayHtml(ds,false);
  paneState.calendar={mode:'day',ds};
  renderDetailPane();
  hydrateAttachmentImages();
}

// ── DESKTOP: DETAILSPALTE ──────────────────────────────────────────────
// Ab 1024 px Breite stehen die Ansichten links und rechts eine Spalte mit den
// Details zum gewählten Termin (statt eines Overlays). Im Kalender zeigt sie
// den gewählten Tag; ein Termin daraus öffnet sich mit „Zurück" zum Tag.
// Liste links, Details rechts: im Querformat ab 640 px Breite, also am
// Desktop, auf dem iPad quer und auf dem iPhone quer. Hochkant bleibt es
// bei einer Spalte mit Overlay. Muss zur Media Query in index.html passen.
const WIDE_MQ=window.matchMedia('(orientation:landscape) and (min-width:640px)');
function isWide(){return WIDE_MQ.matches;}
const paneState={}; // je Ansicht: {mode:'event',id,back} oder {mode:'day',ds}
function nextUpcomingEvent(){
  const today=todayStr();
  return events.filter(e=>(evLastDate(e)||'')>=today&&!fullyDeclined(e))
    .sort((a,b)=>(evFirstDate(a)||'').localeCompare(evFirstDate(b)||'')||(a.time||'').localeCompare(b.time||''))[0]||null;
}
function showEventInPane(id){
  const prev=paneState[currentTab];
  let back=null;
  if(currentTab==='calendar') back=prev&&prev.mode==='day'?prev:(prev&&prev.back)||{mode:'day',ds:selCalDay||todayStr()};
  paneState[currentTab]={mode:'event',id,back};
  renderDetailPane();
  const pane=document.getElementById('detailPane');if(pane)pane.scrollTop=0;
}
function paneBack(){
  const st=paneState[currentTab];
  if(st&&st.back){paneState[currentTab]=st.back;renderDetailPane();}
}
function markActiveEvent(id){
  document.querySelectorAll('.views [data-ev-id].dp-active').forEach(el=>el.classList.remove('dp-active'));
  if(!id) return;
  document.querySelectorAll(`.views [data-action="openPreview"][data-ev-id="${CSS.escape(id)}"]`).forEach(el=>el.classList.add('dp-active'));
}
function renderDetailPane(){
  const pane=document.getElementById('detailPane');
  if(!pane) return;
  document.getElementById('mainWrap')?.setAttribute('data-tab',currentTab);
  if(!isWide()){if(pane.innerHTML)pane.innerHTML='';markActiveEvent(null);return;}
  let st=paneState[currentTab];
  if(st&&st.mode==='event'&&!events.some(e=>e.id===st.id)) st=paneState[currentTab]=st.back||null; // gelöscht
  if(!st&&currentTab==='calendar') st={mode:'day',ds:selCalDay||todayStr()};
  // In „Alle Termine“ nur, was die Liste (Suche/Filter) gerade zeigt
  if(currentTab==='overview'&&_overviewIds&&(searchQuery.trim()||filtersActive())){
    if(st&&st.mode==='event'&&!_overviewIds.includes(st.id)) st=null;
    if(!st&&_overviewIds.length) st={mode:'event',id:_overviewIds[0],back:null};
    if(!st){
      pane.innerHTML=`<div class="dp-empty"><div class="dp-empty-icon">${svgIcon('calendar')}</div>Keine passenden Termine.</div>`;
      markActiveEvent(null);return;
    }
  }
  if(!st&&currentTab==='offen'&&_offenIds.length) st={mode:'event',id:_offenIds[0],back:null};
  if(!st){const n=nextUpcomingEvent();if(n) st={mode:'event',id:n.id,back:null,auto:true};}
  if(!st){
    pane.innerHTML=`<div class="dp-empty"><div class="dp-empty-icon">${svgIcon('calendar')}</div>Termin auswählen, um die Details hier zu sehen.</div>`;
    markActiveEvent(null);return;
  }
  if(st.mode==='day'){
    pane.innerHTML=`<div class="dp-day">${calDayHtml(st.ds,true)}</div>`;
    markActiveEvent(null);hydrateAttachmentImages();return;
  }
  const ev=events.find(e=>e.id===st.id);
  const back=st.back?`<button type="button" class="dp-back" data-action="paneBack">‹ ${esc(fmtD(st.back.ds))}</button>`:'';
  pane.innerHTML=`<div class="dp-head">
      ${back}
      <div class="dp-title-row">
        <h2 class="dp-title">${esc(ev.title)}</h2>
        <div class="dp-actions">
          ${eventHasMapData(ev)?`<button type="button" class="btn-secondary dp-btn" data-action="openEventMap" data-ev-id="${esc(ev.id)}">Karte</button>`:''}
          <button type="button" class="btn-primary dp-btn" data-action="openModal" data-ev-id="${esc(ev.id)}">Bearbeiten</button>
        </div>
      </div>
      ${st.auto?`<div class="dp-auto">${(evFirstDate(ev)||'')<=todayStr()?'Läuft gerade':'Nächster Termin'}</div>`:''}
    </div>
    <div class="dp-body">${previewBodyHtml(ev)}</div>`;
  markActiveEvent(ev.id);
  hydrateAttachmentImages();
}
WIDE_MQ.addEventListener('change',()=>{renderEverything();});

// ── OVERLAY-SCROLLBALKEN ───────────────────────────────────────────────
// Am Rechner (Maus/Trackpad) ersetzen schlanke Balken über dem Inhalt die
// festen Scrollleisten von Jahreskalender und Detailspalte. Sie erscheinen
// nur, wenn tatsächlich gescrollt wird (oder die Maus an den Rand fährt, um
// einen Balken greifen zu können), und blenden danach wieder aus. Auf
// Touch-Geräten bleibt es bei den eingebauten Balken des Systems.
const FINE_MQ=window.matchMedia('(hover:hover) and (pointer:fine)');
let _lastUserInput=0;
['wheel','keydown','pointerdown','touchstart'].forEach(t=>window.addEventListener(t,()=>{_lastUserInput=Date.now();},{passive:true,capture:true}));
const _osHosts=[];
function attachOverlayScroll(el){
  if(!el||el._os) return;
  const v=document.createElement('div');v.className='os-thumb os-v';
  const h=document.createElement('div');h.className='os-thumb os-h';
  document.body.append(v,h);
  const os={el,v,h,timer:null,drag:null,near:false};
  el._os=os;_osHosts.push(os);
  const syncHost=()=>el.classList.toggle('os-host',FINE_MQ.matches);
  syncHost();FINE_MQ.addEventListener('change',syncHost);
  os.update=()=>{
    const r=el.getBoundingClientRect();
    const usable=FINE_MQ.matches&&r.width>0&&r.height>0&&el.offsetParent!==null;
    const sh=el.scrollHeight,ch=el.clientHeight,sw=el.scrollWidth,cw=el.clientWidth;
    // Laufen beide Balken, bleibt unten rechts eine Ecke frei
    const both=sh>ch+1&&sw>cw+1,trV=ch-6-(both?8:0),trH=cw-6-(both?8:0);
    os.trV=trV;os.trH=trH;
    if(usable&&sh>ch+1){
      const len=Math.max(32,trV*ch/sh),top=r.top+3+(trV-len)*(el.scrollTop/(sh-ch));
      Object.assign(v.style,{display:'block',left:(r.right-10)+'px',top:top+'px',height:len+'px'});
    } else v.style.display='none';
    if(usable&&sw>cw+1){
      const len=Math.max(32,trH*cw/sw),left=r.left+3+(trH-len)*(el.scrollLeft/(sw-cw));
      Object.assign(h.style,{display:'block',top:(r.bottom-10)+'px',left:left+'px',width:len+'px'});
    } else h.style.display='none';
  };
  const hideLater=()=>{
    clearTimeout(os.timer);
    os.timer=setTimeout(()=>{if(!os.drag&&!os.near){v.classList.remove('vis');h.classList.remove('vis');}},900);
  };
  os.show=()=>{os.update();v.classList.add('vis');h.classList.add('vis');hideLater();};
  // Nur echtes Scrollen zeigt die Balken, nicht das Springen beim Neuzeichnen
  el.addEventListener('scroll',()=>{
    if(os.drag||Date.now()-_lastUserInput<1200) os.show(); else if(v.classList.contains('vis')||h.classList.contains('vis')) os.update();
  },{passive:true});
  // Maus nahe am rechten/unteren Rand: Balken einblenden, damit man ihn greifen kann
  el.addEventListener('mousemove',e=>{
    const r=el.getBoundingClientRect();
    const near=(el.scrollHeight>el.clientHeight+1&&r.right-e.clientX<16)||(el.scrollWidth>el.clientWidth+1&&r.bottom-e.clientY<16);
    if(near&&!os.near){os.near=true;os.show();}
    else if(!near&&os.near){os.near=false;hideLater();}
  });
  el.addEventListener('mouseleave',()=>{if(os.near){os.near=false;hideLater();}});
  // Ziehen am Balken
  [[v,'y'],[h,'x']].forEach(([th,axis])=>{
    th.addEventListener('mouseenter',()=>{os.near=true;clearTimeout(os.timer);});
    th.addEventListener('mouseleave',()=>{os.near=false;if(!os.drag)hideLater();});
    th.addEventListener('pointerdown',e=>{
      e.preventDefault();th.setPointerCapture(e.pointerId);th.classList.add('drag');
      os.drag={axis,start:axis==='y'?e.clientY:e.clientX,pos:axis==='y'?el.scrollTop:el.scrollLeft};
    });
    th.addEventListener('pointermove',e=>{
      if(!os.drag||os.drag.axis!==axis) return;
      const d=(axis==='y'?e.clientY:e.clientX)-os.drag.start;
      if(axis==='y'){const len=parseFloat(v.style.height)||32;el.scrollTop=os.drag.pos+d*(el.scrollHeight-el.clientHeight)/Math.max(1,(os.trV||0)-len);}
      else{const len=parseFloat(h.style.width)||32;el.scrollLeft=os.drag.pos+d*(el.scrollWidth-el.clientWidth)/Math.max(1,(os.trH||0)-len);}
    });
    const end=e=>{if(!os.drag)return;os.drag=null;th.classList.remove('drag');try{th.releasePointerCapture(e.pointerId);}catch(_){}hideLater();};
    th.addEventListener('pointerup',end);th.addEventListener('pointercancel',end);
  });
}
// Seite gescrollt oder Fenster verändert: sichtbare Balken mitführen
['scroll','resize'].forEach(t=>window.addEventListener(t,()=>_osHosts.forEach(os=>{if(os.v.classList.contains('vis')||os.h.classList.contains('vis'))os.update();}),{passive:true}));
attachOverlayScroll(document.getElementById('yearCal'));
attachOverlayScroll(document.getElementById('detailPane'));
let _resizeT=null;
window.addEventListener('resize',()=>{clearTimeout(_resizeT);_resizeT=setTimeout(()=>{
  if(currentTab!=='calendar'||calMode!=='year') return;
  if(ycMaxLines()!==_ycLines) renderYearCal(); else sizeYearCal();
},120);});

// ── KOSTEN-ANSICHT ─────────────────────────────────────────────────────
// 'alle' = sämtliche Positionen, 'seit' = nur die nach der letzten Zahlung
let kostenScope='alle';
function setKostenScope(v){kostenScope=v;renderKosten();}

function renderKosten(){
  if(!FEATURE_KOSTEN) return;
  const feed=document.getElementById('kostenFeed');
  if(!feed) return;
  const positions=openPositions();
  const bal=totalBalanceCents();
  const paidSum=payments.reduce((s,p)=>s+paymentCents(p),0);

  let html=`<div class="bal-card">
    <div>
      <div class="bal-label">Saldo</div>
      <div class="bal-amount ${balanceClass(bal)}">${balanceText(bal)}</div>
      <div style="font-size:0.72rem;color:var(--text3);margin-top:3px">${fmtEur(sumTotal(positions.map(x=>x.exp)))} Kosten · ${fmtEur(paidSum)} gezahlt</div>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      <button class="btn-primary" data-action="openExpenseModal" style="font-size:0.78rem;padding:0 14px;min-height:38px;border-radius:8px;white-space:nowrap">+ Ausgabe</button>
      <button class="btn-secondary" data-action="openPaymentModal" style="font-size:0.78rem;padding:0 14px;min-height:38px;border-radius:8px;white-space:nowrap">Zahlung erfassen</button>
    </div>
  </div>`;

  // Positionen je Termin — vollständige Historie, jüngster Termin zuerst
  const cutoff=lastPaymentDate();
  const useScope=kostenScope==='seit'&&cutoff;
  const shown=useScope?positions.filter(x=>expenseDate(x.ev,x.exp)>cutoff):positions;
  html+=`<div class="aktuell-section"><div class="aktuell-section-title">Positionen</div>`;
  if(cutoff){
    html+=`<div class="exp-filter">
      <div class="filter-chip${kostenScope==='alle'?' active':''}" data-action="setKostenScope" data-scope="alle">Alle</div>
      <div class="filter-chip${kostenScope==='seit'?' active':''}" data-action="setKostenScope" data-scope="seit">Seit letzter Zahlung</div>
    </div>`;
  }
  if(!shown.length){
    html+=`<div class="aktuell-today-empty">${useScope?'Seit der letzten Zahlung nichts angefallen':'Keine Kostenpositionen erfasst'}</div>`;
  } else {
    const byEvent=new Map();
    shown.forEach(({ev,exp})=>{
      if(!byEvent.has(ev.id)) byEvent.set(ev.id,{ev,list:[]});
      byEvent.get(ev.id).list.push(exp);
    });
    html+=[...byEvent.values()]
      .sort((a,b)=>(evPrimaryDate(b.ev)||'').localeCompare(evPrimaryDate(a.ev)||''))
      .map(({ev,list})=>{
        const gb=sumBalance(list);
        return `<div class="exp-group">
          <div class="exp-group-title" data-action="openPreview" data-ev-id="${ev.id}">${esc(ev.title)}</div>
          <div class="exp-group-sub">${ev.multiday?fmtD(ev.dateFrom)+' – '+fmtD(ev.dateTo):fmtD(ev.date)}</div>
          ${list.map(x=>`<div class="exp-row">
            <div class="exp-row-main">
              <div>${esc(x.desc)||'—'}${x.date?` <span class="exp-row-meta" style="display:inline">· ${fmtD(x.date)}</span>`:''}</div>
              <div class="exp-row-meta">verauslagt: <span style="color:var(--${x.paidBy}-color);font-weight:700">${personLabel(x.paidBy)}</span> · getragen: ${BEARER_LABEL[x.bearer||'beide']}</div>
            </div>
            <span class="exp-row-amount">${fmtEur(expCents(x))}</span>
          </div>`).join('')}
          <div class="exp-row" style="border-top:1px solid var(--border);margin-top:5px;padding-top:5px">
            <span class="${balanceClass(gb)}" style="font-weight:700">${balanceText(gb)}</span>
            <span class="exp-row-amount">${fmtEur(sumTotal(list))}</span>
          </div>
        </div>`;
      }).join('');
  }
  html+=`</div>`;

  // Geleistete Zahlungen
  html+=`<div class="aktuell-section"><div class="aktuell-section-title">Zahlungen</div>`;
  if(!payments.length){
    html+=`<div class="aktuell-today-empty">Noch keine Zahlungen erfasst</div>`;
  } else {
    html+=`<div class="exp-group">`+[...payments]
      .sort((a,b)=>(b.date||'').localeCompare(a.date||''))
      .map(p=>`<div class="pay-row">
        <div class="exp-row-main">
          <div class="pay-dir" style="color:var(--${p.from}-color)">${paymentDirText(p)}</div>
          <div class="exp-row-meta">${p.date?fmtD(p.date):'ohne Datum'}${p.note?' · '+esc(p.note):''}</div>
        </div>
        <span class="exp-row-amount">${fmtEur(paymentCents(p))}</span>
        <button class="remove-todo" data-action="askDeletePayment" data-pay-id="${esc(p.id)}" title="Zahlung löschen">✕</button>
      </div>`).join('')+`</div>`;
  }
  html+=`</div>`;

  // Positionen aus der früheren Alles-oder-nichts-Abrechnung
  const legacy=allExpenses().filter(x=>expCents(x.exp)&&x.exp.settledAt);
  if(legacy.length){
    html+=`<div class="aktuell-section"><div class="aktuell-section-title">Früher abgerechnet</div>
      <div class="exp-group">
        <div class="exp-row"><div class="exp-row-main">
          <div>${legacy.length} ${legacy.length===1?'Position':'Positionen'} aus einer früheren Abrechnung</div>
          <div class="exp-row-meta">Gehen nicht in den Saldo ein. Sie stehen weiterhin beim jeweiligen Termin.</div>
        </div><span class="exp-row-amount">${fmtEur(sumTotal(legacy.map(x=>x.exp)))}</span></div>
      </div></div>`;
  }
  feed.innerHTML=html;
}

// ── AUSGABE SCHNELL ERFASSEN ───────────────────────────────────────────
// Ausgaben fallen unterwegs an. Sie sollen sich erfassen lassen, ohne den
// ganzen Termin zu öffnen: Betrag, Zweck, fertig — der Rest ist vorbelegt.
// Reihenfolge der Terminauswahl: laufende zuerst, dann kommende, dann
// vergangene. Der wahrscheinlichste Termin steht damit oben.
function expensePickerEvents(){
  const today=todayStr();
  const withRange=events.map(ev=>{
    const from=ev.multiday?(ev.dateFrom||''):(ev.date||'');
    const to=(ev.multiday?(ev.dateTo||ev.dateFrom):(ev.date||''))||from;
    return {ev,from,to};
  });
  const byFrom=(a,b)=>a.from.localeCompare(b.from);
  const running=withRange.filter(x=>x.from&&x.from<=today&&x.to>=today).sort(byFrom);
  const upcoming=withRange.filter(x=>x.from>today).sort(byFrom);
  const past=withRange.filter(x=>x.from&&x.to<today).sort((a,b)=>b.to.localeCompare(a.to));
  const undated=withRange.filter(x=>!x.from);
  return [...running,...upcoming,...past,...undated].map(x=>x.ev);
}
function openExpenseModal(evId){
  if(!FEATURE_KOSTEN) return;
  const list=expensePickerEvents();
  if(!list.length){showToast('Bitte zuerst einen Termin anlegen');return;}
  const sel=document.getElementById('q_event');
  if(!sel) return;
  sel.innerHTML=list.map(ev=>{
    const ds=ev.multiday?`${fmtD(ev.dateFrom)} – ${fmtD(ev.dateTo)}`:fmtD(ev.date);
    return `<option value="${esc(ev.id)}">${esc(ev.title)||'—'}${ds?' · '+ds:''}</option>`;
  }).join('');
  sel.value=(evId&&list.some(ev=>ev.id===evId))?evId:list[0].id;
  document.getElementById('q_amount').value='';
  document.getElementById('q_desc').value='';
  document.getElementById('q_date').value=todayStr();
  document.getElementById('q_paid').value=currentUser||'toja';
  _quickBearerTouched=false;
  syncQuickBearer();
  document.getElementById('expenseModal').classList.add('open');
  // Direkt in den Betrag springen — auf dem iPhone öffnet das die Tastatur
  setTimeout(()=>document.getElementById('q_amount').focus(),50);
}
// Bei Terminen für eine Person trägt im Zweifel diese Person die Kosten.
// Sobald der Nutzer die Kostentragung selbst gesetzt hat, bleibt seine Wahl
// stehen — ein Terminwechsel darf eine bewusste Angabe nicht überschreiben.
let _quickBearerTouched=false;
function markQuickBearerTouched(){_quickBearerTouched=true;}
function syncQuickBearer(){
  if(_quickBearerTouched) return;
  const ev=events.find(e=>e.id===document.getElementById('q_event')?.value);
  const owner=(ev&&ev.owner)||'gemeinsam';
  const b=document.getElementById('q_bearer');
  if(b) b.value=owner==='gemeinsam'?'beide':owner;
}
async function saveQuickExpense(){
  if(!syncGuard()) return;
  const ev=events.find(e=>e.id===document.getElementById('q_event').value);
  if(!ev){showToast('Bitte einen Termin wählen');return;}
  const amount=parseAmount(document.getElementById('q_amount').value);
  if(!Number.isFinite(amount)||amount<=0){showToast('Bitte einen gültigen Betrag eingeben');return;}
  const desc=document.getElementById('q_desc').value.trim();
  if(!desc){showToast('Bitte angeben, wofür');return;}
  const exp={
    id:'x_'+Date.now().toString(36)+Math.random().toString(36).slice(2,6),
    desc,amount,
    paidBy:document.getElementById('q_paid').value,
    bearer:document.getElementById('q_bearer').value,
    date:document.getElementById('q_date').value||'',
    settledAt:''
  };
  const before=eventExpenses(ev);
  ev.expenses=[...before,exp];
  saveData();
  if(!await persistEvent(ev)){ev.expenses=before;saveData();return;}
  closeModal('expenseModal');
  logActivity('edit',ev.title,`Ausgabe: ${desc} · ${fmtEur(expCents(exp))} · verauslagt ${personLabel(exp.paidBy)}`,ev.id);
  showToast(`${fmtEur(expCents(exp))} erfasst`);
  renderEverything();
}

// ── ZAHLUNG ERFASSEN ───────────────────────────────────────────────────
function openPaymentModal(){
  if(!FEATURE_KOSTEN) return;
  const bal=totalBalanceCents();
  const fromEl=document.getElementById('p_from');
  const amtEl=document.getElementById('p_amount');
  const dateEl=document.getElementById('p_date');
  const noteEl=document.getElementById('p_note');
  const hint=document.getElementById('p_hint');
  if(!fromEl) return;
  // Vorbelegung: der Schuldner zahlt den offenen Saldo an den anderen
  fromEl.value=bal<0?'toja':'johann';
  amtEl.value=bal?(Math.abs(bal)/100).toFixed(2).replace('.',','):'';
  dateEl.value=todayStr();
  noteEl.value='';
  hint.textContent=bal?`Offener Saldo: ${balanceText(bal)}`:'Der Saldo ist ausgeglichen.';
  document.getElementById('paymentModal').classList.add('open');
}
async function savePayment(){
  if(!syncGuard()) return;
  const amount=parseAmount(document.getElementById('p_amount').value);
  if(!Number.isFinite(amount)||amount<=0){showToast('Bitte einen gültigen Betrag eingeben');return;}
  const p={
    id:'p_'+Date.now().toString(36)+Math.random().toString(36).slice(2,6),
    from:document.getElementById('p_from').value,
    amount,
    date:document.getElementById('p_date').value||todayStr(),
    note:document.getElementById('p_note').value.trim()
  };
  payments.push(p);
  cacheEvents();
  if(!await persistPayments()){payments=payments.filter(x=>x.id!==p.id);cacheEvents();return;}
  closeModal('paymentModal');
  logActivity('edit','Zahlung',`${paymentDirText(p)} · ${fmtEur(paymentCents(p))}${p.note?' · '+p.note:''}`);
  showToast('Zahlung erfasst');
  renderEverything();
}
function askDeletePayment(id){
  const p=payments.find(x=>x.id===id);
  if(!p) return;
  askConfirm('Zahlung löschen?',`${paymentDirText(p)} · ${fmtEur(paymentCents(p))} — der Saldo ändert sich entsprechend.`,'Löschen',()=>deletePayment(id));
}
async function deletePayment(id){
  if(!syncGuard()) return;
  const before=payments;
  const p=payments.find(x=>x.id===id);
  if(!p) return;
  payments=payments.filter(x=>x.id!==id);
  cacheEvents();
  if(!await persistPayments()){payments=before;cacheEvents();return;}
  logActivity('delete','Zahlung',`${paymentDirText(p)} · ${fmtEur(paymentCents(p))} gelöscht`);
  showToast('Zahlung gelöscht');
  renderEverything();
}

// EINLADUNGEN
// Trägt eine Person einen gemeinsamen Termin ein oder stellt einen eigenen auf
// Gemeinsam um, landet er bei der anderen unter „Offene Punkte":
// ev.invite={from,to,status:'pending'|'accepted'|'declined',via:'new'|'switch',at}.
// Einladungen ohne via stammen aus der Vorversion (Schalter „… einladen"):
// Der Termin bleibt dort bis zur Annahme ein eigener.
function nextInvite(existing,ev){
  const prev=(existing&&existing.invite)||null;
  const other=otherPerson(currentUser);
  if((ev.owner||'gemeinsam')==='gemeinsam'){
    const becameShared=!existing||(existing.owner||'gemeinsam')!=='gemeinsam';
    // Wer schon als abgesagt eingetragen ist, muss nichts mehr entscheiden
    if(becameShared&&other&&replyOf(ev,other)!=='abgesagt')
      return {from:currentUser,to:other,status:'pending',via:existing?'switch':'new',at:new Date().toISOString()};
    return prev;
  }
  return prev&&prev.status==='pending'&&!prev.via&&existing&&existing.owner===ev.owner?prev:null;
}
// Teilnehmen: Die Rückmeldung bleibt, wie die andere Person sie eingetragen
// hat. Ablehnen: Die eigene Rückmeldung wird „Abgesagt".
async function answerInvite(id,accept){
  if(!syncGuard()) return;
  const ev=events.find(e=>e.id===id);
  if(!ev||!ev.invite||ev.invite.status!=='pending') return;
  const me=ev.invite.to;
  const next=JSON.parse(JSON.stringify(ev));
  next.invite.status=accept?'accepted':'declined';
  next.invite.answeredAt=new Date().toISOString();
  let detail;
  if((next.owner||'gemeinsam')!=='gemeinsam'){
    if(accept){
      // Vorversion: Die eingeladene Person übernimmt die Rückmeldung des
      // Inhabers; gebucht hat sie selbst noch nichts.
      const from=next.owner,to=otherPerson(from);
      const r=replyOf(ev,from),b=bookingOf(ev,from);
      next.reply={[from]:r,[to]:r};
      next.booking={[from]:b,[to]:'offen'};
      next.owner='gemeinsam';
      Object.assign(next,legacyStatusFields('gemeinsam',next.reply,next.booking));
    }
    detail=accept?'Einladung angenommen – Termin jetzt Gemeinsam':'Einladung abgelehnt';
  } else if(accept){
    detail=`${personLabel(me)} nimmt teil`;
  } else {
    const reply={},booking={};
    PERSONS.forEach(p=>{reply[p]=replyOf(ev,p);booking[p]=bookingOf(ev,p);});
    reply[me]='abgesagt';
    Object.assign(next,legacyStatusFields('gemeinsam',reply,booking),{reply,booking});
    detail=`${personLabel(me)} nimmt nicht teil · Rückmeldung: Abgesagt`;
  }
  next.sequence=(ev.sequence||0)+1;
  next.updatedAt=new Date().toISOString();
  if(!await persistEvent(next)){await reloadFromSupabase();return;}
  replaceEvent(next);saveData();
  logActivity('edit',ev.title,detail,ev.id);
  showToast(accept?'Teilnahme bestätigt':'Abgelehnt – für dich abgesagt',{label:'Rückgängig',fn:()=>restoreEvent(ev,'Antwort auf die Einladung zurückgenommen')});
}
function acceptInvite(id){return answerInvite(id,true);}
function declineInvite(id){return answerInvite(id,false);}
// Stellt einen früheren Stand wieder her (für „Rückgängig")
async function restoreEvent(snap,detail){
  if(!syncGuard()) return;
  const back=Object.assign(JSON.parse(JSON.stringify(snap)),{sequence:((events.find(e=>e.id===snap.id)||snap).sequence||0)+1,updatedAt:new Date().toISOString()});
  if(!await persistEvent(back)){await reloadFromSupabase();return;}
  replaceEvent(back);saveData();
  if(detail) logActivity('edit',snap.title,detail,snap.id);
}

// MODAL
function openModal(id){
  editId=id||null;pendingAtt=[];subCnt=0;todoCnt=0;
  resetForm();
  const delBtn=document.getElementById('btnDeleteEvent');
  if(delBtn){delBtn.style.display=id?'inline-flex':'none';if(id)delBtn.dataset.evId=id;}
  if(id){const ev=events.find(e=>e.id===id);if(ev)populateForm(ev);document.getElementById('modalTitle').textContent='Termin bearbeiten';}
  else document.getElementById('modalTitle').textContent='Neuer Termin';
  document.getElementById('eventModal').classList.add('open');
}
function closeModal(id){document.getElementById(id).classList.remove('open');}

let legCnt=0; // counter for unique leg IDs

function resetForm(){
  ['f_title','f_date','f_time','f_timeEnd','f_dateFrom','f_dateTo','f_location','f_lat','f_lon','f_dresscode','f_rsvpDeadline'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  loadNotesIntoQuill('');
  // Neuer Termin: RSVP muss ausdrücklich beantwortet werden, daher keine Vorauswahl.
  setRsvpValue('');
  PERSONS.forEach(p=>{
    const r=document.getElementById('f_status_'+p);
    if(r){r.value='ausstehend';delete r.dataset.touched;}
  });
  document.getElementById('f_owner').value='gemeinsam';
  document.getElementById('f_allday').checked=false;
  PERSONS.forEach(p=>DIRS.forEach(d=>{
    const c=document.getElementById(`legs_${p}_${d}`);
    if(c) c.innerHTML='';
  }));
  document.getElementById('subContainer').innerHTML='';
  document.getElementById('todosContainer').innerHTML='';
  document.getElementById('attList').innerHTML='';
  document.getElementById('accomContainer').innerHTML='';
  document.getElementById('expensesContainer').innerHTML='';
  updateExpensesSummary();
  const fSplit=document.getElementById('f_splitDates');if(fSplit)fSplit.checked=false;
  PERSONS.forEach(p=>['f_from_','f_to_'].forEach(pre=>{const el=document.getElementById(pre+p);if(el)el.value='';}));
  togglePerPersonDates();
  setSuggestedDateTo('');
  autoDetectMultiday();toggleAllday();
  syncOwnerRestrictions();
  syncStatusUi();
}

function populateForm(ev){
  document.getElementById('f_title').value=ev.title||'';
  document.getElementById('f_owner').value=ev.owner||'gemeinsam';
  // Je Person ein Status (Rückmeldung bzw. Buchungsstand); alte Termine werden dabei übersetzt.
  // Wer im Termin nicht vorkommt (Einzeltermin), bekommt den Stand des Inhabers
  // vorbelegt — das greift, falls der Termin auf „Gemeinsam" umgestellt wird.
  const ps=participants(ev);
  PERSONS.forEach(p=>{
    const src=ps.includes(p)?p:ps[0];
    const r=document.getElementById('f_status_'+p);
    if(r) r.value=src?statusOf(ev,src):'ausstehend';
  });
  // Termine aus der Zeit vor der RSVP-Abfrage: Ein Save the Date war praktisch
  // immer eine Einladung mit Rückmeldung — so ist die Abfrage dort vorbelegt.
  const rsvp=ev.hasRsvp!==undefined?!!ev.hasRsvp:participants(ev).some(p=>legacyStatusOf(ev,p)==='save');
  setRsvpValue(rsvp?'1':'0');
  document.getElementById('f_rsvpDeadline').value=ev.rsvpDeadline||'';
  document.getElementById('f_dresscode').value=ev.dresscode||'';
  document.getElementById('f_timeEnd').value=ev.timeEnd||'';
  document.getElementById('f_location').value=ev.location||'';
  const fLat=document.getElementById('f_lat');const fLon=document.getElementById('f_lon');
  if(fLat) fLat.value=ev.lat||''; if(fLon) fLon.value=ev.lon||'';
  loadNotesIntoQuill(ev.notes||'');
  if(ev.multiday){
    document.getElementById('f_dateFrom').value=ev.dateFrom||'';
    document.getElementById('f_dateTo').value=ev.dateTo||'';
    setSuggestedDateTo('');
  } else {
    document.getElementById('f_dateFrom').value=ev.date||'';
    // Auch beim Bearbeiten steht im Ende-Feld der Tag des Beginns, statt leer
    // zu bleiben; als reiner Vorschlag bleibt der Termin damit eintaegig.
    document.getElementById('f_dateTo').value=ev.date||'';
    setSuggestedDateTo(ev.date||'');
    document.getElementById('f_time').value=ev.time||'';
    document.getElementById('f_allday').checked=!!ev.allday;
  }
  // Populate transport legs
  PERSONS.forEach(p=>DIRS.forEach(d=>{
    document.getElementById(`legs_${p}_${d}`).innerHTML='';
    const legs=(ev.transport&&ev.transport[p]&&ev.transport[p][d])||[];
    // Support old format (single object) and new format (array)
    const legsArr=Array.isArray(legs)?legs:(legs&&legs.type?[legs]:[]);
    legsArr.forEach(leg=>addLeg(p,d,leg));
  }));
  autoDetectMultiday();toggleAllday();
  syncOwnerRestrictions();
  // Populate per-person arrival/departure
  const fSplit=document.getElementById('f_splitDates');
  if(fSplit){
    const pd=ev.personDates;
    const on=!!(pd&&PERSONS.every(p=>pd[p]&&pd[p].from&&pd[p].to));
    fSplit.checked=on;
    PERSONS.forEach(p=>{
      const f=document.getElementById(`f_from_${p}`), t=document.getElementById(`f_to_${p}`);
      if(f) f.value=on?pd[p].from:'';
      if(t) t.value=on?pd[p].to:'';
    });
    togglePerPersonDates();
  }
  if(ev.subevents&&ev.subevents.length)ev.subevents.forEach(s=>addSub(s));
  if(ev.todos&&ev.todos.length)ev.todos.forEach(t=>addTodo('todosContainer',t));
  if(ev.attachments){pendingAtt=[...ev.attachments];renderAttList();}
  document.getElementById('accomContainer').innerHTML='';
  if(ev.accommodations&&ev.accommodations.length) ev.accommodations.forEach(a=>addAccom(a));
  document.getElementById('expensesContainer').innerHTML='';
  if(FEATURE_KOSTEN) eventExpenses(ev).forEach(x=>addExpense(x));
  updateExpensesSummary();
  syncStatusUi();
}

// ── STATUS / RSVP IM FORMULAR ──────────────────────────────────────────
function setRsvpValue(v){
  const h=document.getElementById('f_hasRsvp');
  if(h) h.value=v;
  syncStatusUi();
}
// Neuer Termin: Ohne RSVP ist der Termin aus eigener Sicht zugesagt, mit RSVP
// steht die Rückmeldung noch aus – solange der Status nicht von Hand
// gewählt wurde. Bestehende Termine behalten ihren Status.
function applyRsvpChoice(v){
  if(!editId){
    PERSONS.forEach(p=>{
      const r=document.getElementById('f_status_'+p);
      if(r&&!r.dataset.touched) r.value=v==='1'?'ausstehend':'zugesagt';
    });
  }
  setRsvpValue(v);
}
function formHasRsvp(){return document.getElementById('f_hasRsvp')?.value==='1';}
function formParticipants(){
  const o=document.getElementById('f_owner')?.value||'gemeinsam';
  return o==='gemeinsam'?PERSONS.slice():[o];
}
function formStatus(p){return document.getElementById('f_status_'+p)?.value||'ausstehend';}
function formReply(p){return splitStatus(formStatus(p)).reply;}
function formBooking(p){return splitStatus(formStatus(p)).booking;}
// Hält RSVP-Schalter, Frist, Statuszeilen und die Zusage-Chips der
// Sub-Events mit Inhaber, RSVP-Antwort und Rückmeldung in Einklang.
function syncStatusUi(){
  const v=document.getElementById('f_hasRsvp')?.value||'';
  document.querySelectorAll('#f_rsvp_seg .seg-btn').forEach(b=>b.classList.toggle('active',b.dataset.val===v));
  if(v) document.getElementById('f_rsvp_seg')?.classList.remove('seg-missing');
  const dl=document.getElementById('rsvpDeadlineGroup');
  if(dl) dl.style.display=v==='1'?'':'none';
  const ps=formParticipants();
  PERSONS.forEach(p=>{
    const row=document.getElementById('statusRow_'+p);
    if(row) row.style.display=ps.includes(p)?'':'none';
    const copy=row?.querySelector('.status-copy');
    if(copy) copy.style.display=ps.length>1?'':'none';
    const name=row?.querySelector('.status-row-name');
    if(name) name.style.visibility=ps.length>1?'':'hidden';
  });
  syncSubRsvpChips();
}
function syncSubRsvpChips(){
  const on=formHasRsvp();
  const ps=formParticipants().filter(p=>formReply(p)!=='abgesagt');
  document.querySelectorAll('.subevent-item').forEach(item=>{
    const box=item.querySelector('.sub-rsvp');
    if(!box) return;
    box.style.display=on&&ps.length?'':'none';
    const declined=readSubDeclined(item);
    let shown=0,off=0;
    box.querySelectorAll('.sub-rsvp-chip').forEach(chip=>{
      const p=chip.dataset.person,vis=ps.includes(p);
      chip.style.display=vis?'':'none';
      chip.classList.toggle('declined',!!declined[p]);
      chip.title=declined[p]?`${personLabel(p)} hat abgesagt — antippen für Zusage`:`${personLabel(p)} hat zugesagt — antippen für Absage`;
      if(vis){shown++;if(declined[p])off++;}
    });
    item.classList.toggle('sub-declined-all',on&&shown>0&&off===shown);
  });
}
function readSubDeclined(item){
  try{return JSON.parse(item.dataset.declined||'{}')||{};}catch(e){return {};}
}
function toggleSubDecline(chip){
  const item=chip.closest('.subevent-item');
  if(!item) return;
  const d=readSubDeclined(item),p=chip.dataset.person;
  if(d[p]) delete d[p]; else d[p]=true;
  item.dataset.declined=JSON.stringify(d);
  syncSubRsvpChips();
}
function syncSubDressPlaceholders(){
  const main=(document.getElementById('f_dresscode')?.value||'').trim();
  document.querySelectorAll('.sub-dress').forEach(el=>{el.placeholder=main?`wie Termin: ${main}`:'z.B. Cocktail';});
}

function autoDetectMultiday(){
  const from=document.getElementById('f_dateFrom').value;
  const to=document.getElementById('f_dateTo').value;
  const isM=!!(to&&to>from);
  document.getElementById('singleDate').style.display=isM?'none':'block';
  updatePerPersonVisibility();
}
function toggleAllday(){document.getElementById('timeGroup').style.display=document.getElementById('f_allday').checked?'none':'contents';}

// ── ABWEICHENDE AN-/ABREISE JE PERSON (Formular) ────────────────────────
// Nur sinnvoll bei mehrtägigen, gemeinsamen Terminen: bei einem Einzeltag oder
// einem Termin für nur eine Person gibt es nichts zu unterscheiden.
function updatePerPersonVisibility(){
  const sec=document.getElementById('perPersonDatesSection');
  if(!sec) return;
  const owner=document.getElementById('f_owner')?.value||'gemeinsam';
  const from=document.getElementById('f_dateFrom')?.value||'';
  const to=document.getElementById('f_dateTo')?.value||'';
  // Nicht abwählen, nur ausblenden — beim Wiederherstellen des Zeitraums
  // stehen die Eingaben dann noch. Gespeichert wird nur, was sichtbar gilt.
  sec.style.display=(owner==='gemeinsam'&&to&&to>from)?'':'none';
}
function togglePerPersonDates(){
  const on=!!document.getElementById('f_splitDates')?.checked;
  const box=document.getElementById('perPersonDatesFields');
  if(box) box.style.display=on?'':'none';
  if(!on) return;
  const from=document.getElementById('f_dateFrom')?.value||'';
  const to=document.getElementById('f_dateTo')?.value||from;
  PERSONS.forEach(p=>{
    const f=document.getElementById(`f_from_${p}`), t=document.getElementById(`f_to_${p}`);
    if(f&&!f.value) f.value=from;
    if(t&&!t.value) t.value=to;
  });
}
// Der Gesamtzeitraum ist die Klammer über beide Anwesenheiten und wird
// mitgezogen, sobald jemand früher anreist oder später abreist.
function syncSplitDates(){
  if(!document.getElementById('f_splitDates')?.checked) return;
  const fromEl=document.getElementById('f_dateFrom'), toEl=document.getElementById('f_dateTo');
  if(!fromEl||!toEl) return;
  let min=fromEl.value, max=toEl.value||fromEl.value;
  PERSONS.forEach(p=>{
    const f=document.getElementById(`f_from_${p}`)?.value||'';
    const t=document.getElementById(`f_to_${p}`)?.value||'';
    if(f&&(!min||f<min)) min=f;
    if(t&&(!max||t>max)) max=t;
  });
  if(min&&min!==fromEl.value) fromEl.value=min;
  if(max&&min&&max>min&&max!==toEl.value) toEl.value=max;
  autoDetectMultiday();syncSubDates();
}
// Übernimmt Ankunfts-/Abreisetag aus den erfassten Transport-Teilstrecken:
// Ankunft = letzte Teilstrecke der Anreise, Abreise = erste der Abreise.
function datesFromTransport(person){
  const legDate=l=>(l&&l.data&&l.data.date)||'';
  const sorted=dir=>collectLegs(person,dir).filter(legDate)
    .sort((a,b)=>(legDate(a)+(a.data.dep||'')).localeCompare(legDate(b)+(b.data.dep||'')));
  const an=sorted('an'), ab=sorted('ab');
  const from=an.length?legDate(an[an.length-1]):'';
  const to=ab.length?legDate(ab[0]):'';
  if(!from&&!to){showToast(`Kein Transport mit Datum für ${personLabel(person)} hinterlegt`);return;}
  if(from){const el=document.getElementById(`f_from_${person}`);if(el)el.value=from;}
  if(to){const el=document.getElementById(`f_to_${person}`);if(el)el.value=to;}
  syncSplitDates();
  showToast(`An-/Abreise ${personLabel(person)} aus Transport übernommen`);
}
function toggleLegType(legId){
  const val=document.getElementById(`leg_${legId}_type`).value;
  const fl=document.getElementById(`leg_${legId}_flug`);
  const zg=document.getElementById(`leg_${legId}_zug`);
  const ot=document.getElementById(`leg_${legId}_other`);
  if(fl) fl.style.display=val==='flug'?'flex':'none';
  if(zg) zg.style.display=val==='zug'?'flex':'none';
  if(ot) ot.style.display=(val==='auto'||val==='sonstiges')?'block':'none';
  const etaRow=document.getElementById(`leg_${legId}_auto_eta_row`);
  if(etaRow) etaRow.style.display=val==='auto'?'flex':'none';
}

function copyTransport(to,from){
  DIRS.forEach(d=>copyDirLegs(to,d,from,d));
  showToast(`Gesamter Transport von ${from==='toja'?'Toja':'Johann'} übernommen`);
}

function syncOwnerRestrictions(){
  const owner=document.getElementById('f_owner')?.value||'gemeinsam';
  const tojaSec=document.getElementById('transport-person-toja');
  const johannSec=document.getElementById('transport-person-johann');
  if(tojaSec&&johannSec){
    if(owner==='toja'){
      tojaSec.style.opacity='';tojaSec.style.pointerEvents='';
      johannSec.style.opacity='0.35';johannSec.style.pointerEvents='none';
      if(!johannSec.querySelector('.owner-restricted-note')){
        const note=document.createElement('div');
        note.className='owner-restricted-note';
        note.style.cssText='font-size:0.72rem;color:var(--text3);text-align:center;padding:6px 0;font-style:italic';
        note.textContent='Nur Toja — kein Transport für Johann';
        johannSec.appendChild(note);
      }
    } else if(owner==='johann'){
      johannSec.style.opacity='';johannSec.style.pointerEvents='';
      tojaSec.style.opacity='0.35';tojaSec.style.pointerEvents='none';
      if(!tojaSec.querySelector('.owner-restricted-note')){
        const note=document.createElement('div');
        note.className='owner-restricted-note';
        note.style.cssText='font-size:0.72rem;color:var(--text3);text-align:center;padding:6px 0;font-style:italic';
        note.textContent='Nur Johann — kein Transport für Toja';
        tojaSec.appendChild(note);
      }
    } else {
      tojaSec.style.opacity='';tojaSec.style.pointerEvents='';
      johannSec.style.opacity='';johannSec.style.pointerEvents='';
      tojaSec.querySelectorAll('.owner-restricted-note').forEach(n=>n.remove());
      johannSec.querySelectorAll('.owner-restricted-note').forEach(n=>n.remove());
    }
  }
  syncStatusUi();

  // Update existing todo selects in the main form
  document.querySelectorAll('#todosContainer .todo-owner-select').forEach(sel=>restrictTodoSelect(sel,owner));
  updatePerPersonVisibility();
}

function restrictTodoSelect(sel,owner){
  if(!owner) owner=document.getElementById('f_owner')?.value||'gemeinsam';
  if(owner==='toja'||owner==='johann'){
    sel.value=owner;
    updateTodoOwnerStyle(sel);
    sel.disabled=true;
    sel.style.opacity='0.6';
  } else {
    sel.disabled=false;
    sel.style.opacity='';
  }
}

// TODOS
function addTodo(containerId,data){
  todoCnt++;
  const id='todo_'+todoCnt;
  const c=document.getElementById(containerId);
  if(!c){console.warn('addTodo: container not found:',containerId);return;}
  const div=document.createElement('div');
  div.className='todo-item';div.id=id;
  // Kennung und Art bleiben beim Bearbeiten erhalten: neu vergebene IDs ließen
  // jedes Speichern als „To-dos geändert" im Protokoll erscheinen, und die
  // Verknüpfung eines RSVP-To-dos mit der Rückmeldung ginge verloren.
  if(data&&data.id) div.dataset.todoId=data.id;
  if(data&&data.kind) div.dataset.kind=data.kind;
  if(data&&Array.isArray(data.rsvpFor)) div.dataset.rsvpFor=data.rsvpFor.join(',');
  const isDone=data&&data.done;
  // Respect event owner for main todos (not subevent todos)
  const isMainTodo=containerId==='todosContainer';
  const eventOwner=isMainTodo?(document.getElementById('f_owner')?.value||'gemeinsam'):'gemeinsam';
  let ownerVal=(data&&data.owner)||'beide';
  if(isMainTodo&&!data&&(eventOwner==='toja'||eventOwner==='johann')) ownerVal=eventOwner;
  const isLocked=isMainTodo&&(eventOwner==='toja'||eventOwner==='johann');
  div.innerHTML=`
    <div class="todo-cb ${isDone?'checked':''}" data-action="toggleTodoCb" data-id="${id}">${isDone?'✓':''}</div>
    <div class="todo-main">
      <input type="text" class="todo-text-input ${isDone?'done-text':''}" placeholder="To-do beschreiben…" value="${esc(data?.text||'')}">
      <div class="todo-datetime">
        <input type="date" class="todo-due-date" value="${esc(data?.dueDate||'')}" style="font-size:0.75rem;padding:3px 6px;min-height:0;border-radius:6px">
        <input type="time" class="todo-due-time" value="${esc(data?.dueTime||'')}" style="font-size:0.75rem;padding:3px 6px;min-height:0;border-radius:6px">
      </div>
    </div>
    <select class="todo-owner-select ow-${ownerVal}" data-action="updateTodoOwnerStyle" ${isLocked?'disabled style="opacity:0.6"':''}>
      ${eventOwner==='gemeinsam'?`<option value="beide" ${ownerVal==='beide'?'selected':''}>Beide</option>`:''}
      <option value="toja" ${ownerVal==='toja'?'selected':''} ${eventOwner==='johann'?'style="display:none"':''}>Toja</option>
      <option value="johann" ${ownerVal==='johann'?'selected':''} ${eventOwner==='toja'?'style="display:none"':''}>Johann</option>
    </select>
    <button class="remove-todo" data-action="removeSelf" data-target="${id}">✕</button>`;
  c.appendChild(div);
}
function toggleTodoCb(id){
  const div=document.getElementById(id);if(!div)return;
  const cb=div.querySelector('.todo-cb');
  const inp=div.querySelector('.todo-text-input');
  const isDone=cb.classList.contains('checked');
  cb.classList.toggle('checked',!isDone);cb.textContent=isDone?'':'✓';
  inp.classList.toggle('done-text',!isDone);
}
function updateTodoOwnerStyle(sel){
  sel.className='todo-owner-select ow-'+sel.value;
}
function collectTodos(containerId){
  if(!containerId) return [];
  const container=document.getElementById(containerId);
  if(!container) return [];
  return Array.from(container.querySelectorAll('.todo-item')).map(item=>{
    const t={
      id:item.dataset.todoId||genTodoId(),
      text:item.querySelector('.todo-text-input').value,
      done:item.querySelector('.todo-cb').classList.contains('checked'),
      owner:item.querySelector('.todo-owner-select').value,
      dueDate:item.querySelector('.todo-due-date')?.value||'',
      dueTime:item.querySelector('.todo-due-time')?.value||''
    };
    if(item.dataset.kind) t.kind=item.dataset.kind;
    if(item.dataset.rsvpFor) t.rsvpFor=item.dataset.rsvpFor.split(',').filter(Boolean);
    return t;
  }).filter(t=>t.text.trim());
}

// KOSTENPOSITIONEN IM FORMULAR
let expCnt=0;
function addExpense(data){
  expCnt++;
  const rowId='exp_'+expCnt;
  const c=document.getElementById('expensesContainer');
  if(!c) return;
  const paid=(data&&data.paidBy)||currentUser||'toja';
  const owner=document.getElementById('f_owner')?.value||'gemeinsam';
  // Bei Terminen für eine Person trägt im Zweifel diese Person die Kosten
  const bearer=(data&&data.bearer)||(owner==='gemeinsam'?'beide':owner);
  const amount=data&&Number.isFinite(Number(data.amount))?Number(data.amount).toFixed(2).replace('.',','):'';
  const settled=(data&&data.settledAt)||'';
  const div=document.createElement('div');
  div.className='exp-item'+(settled?' settled':'');
  div.id=rowId;
  div.dataset.expId=(data&&data.id)||'x_'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  div.dataset.settledAt=settled;
  const dis=settled?' disabled':'';
  div.innerHTML=`
    <input type="text" class="exp-desc" placeholder="Wofür?" value="${esc(data?.desc||'')}"${dis}>
    <input type="text" class="exp-amount" inputmode="decimal" placeholder="0,00" value="${esc(amount)}"${dis}>
    <span class="exp-tag">bezahlt</span>
    <select class="exp-paid ow-${paid}" data-action="updateExpStyle"${dis}>
      <option value="toja" ${paid==='toja'?'selected':''}>Toja</option>
      <option value="johann" ${paid==='johann'?'selected':''}>Johann</option>
    </select>
    <span class="exp-tag">getragen</span>
    <select class="exp-bearer ow-${bearer}" data-action="updateExpStyle"${dis}>
      <option value="beide" ${bearer==='beide'?'selected':''}>Beide</option>
      <option value="toja" ${bearer==='toja'?'selected':''}>Toja</option>
      <option value="johann" ${bearer==='johann'?'selected':''}>Johann</option>
    </select>
    <input type="date" class="exp-date" value="${esc(data?.date||'')}"${dis}>
    ${settled
      ?`<span class="exp-settled-tag" title="Am ${esc(fmtAbsTime(settled))} abgerechnet">✓ abgerechnet</span>`
      :`<button type="button" class="remove-todo" data-action="removeExpense" data-target="${rowId}">✕</button>`}`;
  c.appendChild(div);
  updateExpensesSummary();
}
function updateExpStyle(sel){
  const base=sel.classList.contains('exp-paid')?'exp-paid':'exp-bearer';
  sel.className=base+' ow-'+sel.value;
  updateExpensesSummary();
}
function removeExpense(id){
  document.getElementById(id)?.remove();
  updateExpensesSummary();
}
function collectExpenses(){
  return Array.from(document.querySelectorAll('#expensesContainer .exp-item')).map(item=>{
    const raw=item.querySelector('.exp-amount').value.trim();
    return {
      id:item.dataset.expId,
      desc:item.querySelector('.exp-desc').value.trim(),
      amount:raw?parseAmount(raw):0,
      paidBy:item.querySelector('.exp-paid').value,
      bearer:item.querySelector('.exp-bearer').value,
      date:item.querySelector('.exp-date')?.value||'',
      settledAt:item.dataset.settledAt||''
    };
  }).filter(e=>e.desc||e.amount);
}
// Laufende Zusammenfassung unter den Zeilen — der Saldo soll schon beim
// Eintragen sichtbar sein, nicht erst nach dem Speichern.
function updateExpensesSummary(){
  const el=document.getElementById('expensesSummary');
  if(!el) return;
  const list=collectExpenses().filter(e=>Number.isFinite(e.amount)&&e.amount);
  if(!list.length){el.textContent='';return;}
  const open=list.filter(e=>!e.settledAt);
  const bal=sumBalance(open);
  const settledCount=list.length-open.length;
  el.innerHTML=`Gesamt ${fmtEur(sumTotal(list))} · <span class="${balanceClass(bal)}" style="font-weight:700">${balanceText(bal)}</span>`
    +(settledCount?` · ${settledCount} bereits abgerechnet`:'');
}

// SUBEVENTS
function addSub(data){
  subCnt++;const id='sub_'+subCnt;
  const c=document.getElementById('subContainer');
  const mainDate=document.getElementById('f_dateFrom').value||document.getElementById('f_date').value||'';
  // Ein neu angelegtes Subevent startet auf dem Tag des Termin-Beginns.
  // Gespeicherte Subevents behalten ihr Datum — auch ein leeres.
  const subDate=data?(data.date||''):mainDate;
  const subAuto=data?'':` data-autodate="${esc(subDate)}"`;
  const div=document.createElement('div');div.className='subevent-item';div.id=id;
  // Teilzusage: wer zu diesem Sub-Event abgesagt hat
  div.dataset.declined=JSON.stringify((data&&data.declined)||{});
  const mainDress=(document.getElementById('f_dresscode')?.value||'').trim();
  div.innerHTML=`<div class="sub-item-head"><span class="sub-num">Subevent ${c.children.length+1}</span><button class="remove-btn" data-action="removeSelf" data-target="${id}">✕</button></div>
    <div class="sub-rsvp" style="display:none">
      <span class="sub-rsvp-label">Zusage</span>
      ${PERSONS.map(p=>`<button type="button" class="sub-rsvp-chip" data-action="toggleSubDecline" data-person="${p}">${personLabel(p)}</button>`).join('')}
    </div>
    <div class="form-row" style="margin-bottom:7px">
      <div class="form-group"><label>Titel</label><input type="text" class="sub-title" placeholder="z.B. Abendessen" value="${esc(data?.title||'')}"></div>
      <div class="form-group"><label>Datum</label><input type="date" class="sub-date" value="${esc(subDate)}"${subAuto} min="${esc(mainDate)}"></div>
    </div>
    <div class="form-row-3" style="margin-bottom:7px">
      <div class="form-group"><label>Beginn</label><input type="time" class="sub-time" value="${esc(data?.time||'')}"></div>
      <div class="form-group"><label>Ende</label><input type="time" class="sub-timeend" value="${esc(data?.timeEnd||'')}"></div>
      <div class="form-group"><label>Ort</label>
        <div class="addr-wrap">
          <input type="text" class="sub-loc" placeholder="Ort" value="${esc(data?.location||'')}" autocomplete="off" data-action="addrSearchInput" data-dd="sub-dd-${subCnt}" data-lat="sub-lat-${subCnt}" data-lon="sub-lon-${subCnt}">
          <input type="hidden" class="sub-lat" value="${esc(data?.lat||'')}"><input type="hidden" class="sub-lon" value="${esc(data?.lon||'')}">
          <div class="addr-dropdown" id="sub-dd-${subCnt}"></div>
        </div>
      </div>
    </div>
    <div class="form-row" style="margin-bottom:8px">
      <div class="form-group"><label>Dresscode</label><input type="text" class="sub-dress" list="dresscodeList" autocomplete="off" placeholder="${mainDress?'wie Termin: '+esc(mainDress):'z.B. Cocktail'}" value="${esc(data?.dresscode||'')}"></div>
      <div class="form-group"><label>Notizen</label><input type="text" class="sub-note" placeholder="Kurze Notiz" value="${esc(data?.note||'')}"></div>
    </div>
    <div style="font-size:0.7rem;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:0.07em;margin-bottom:5px">To-dos</div>
    <div class="todos-container" id="sub-todos-${id}"></div>
    <button class="add-todo-btn" data-action="addTodo" data-target="sub-todos-${id}" style="margin-top:5px">+ To-do</button>`;
  c.appendChild(div);
  if(data&&data.todos&&data.todos.length)data.todos.forEach(t=>addTodo('sub-todos-'+id,t));
  syncSubRsvpChips();
}
function collectSubs(){
  const ps=formParticipants();
  return Array.from(document.querySelectorAll('.subevent-item')).map(item=>{
    const sub={
      title:item.querySelector('.sub-title').value,
      date:item.querySelector('.sub-date').value,
      time:item.querySelector('.sub-time').value,
      timeEnd:item.querySelector('.sub-timeend').value,
      location:item.querySelector('.sub-loc')?.value||'',
      lat:item.querySelector('.sub-lat')?.value||'',
      lon:item.querySelector('.sub-lon')?.value||'',
      dresscode:(item.querySelector('.sub-dress')?.value||'').trim(),
      note:item.querySelector('.sub-note').value,
      todos:collectTodos(item.querySelector('.todos-container[id^="sub-todos-"]')?.id||'')
    };
    // Absagen nur für tatsächliche Teilnehmer und nur bei RSVP-Terminen
    const d=readSubDeclined(item),declined={};
    if(formHasRsvp()) ps.forEach(p=>{if(d[p])declined[p]=true;});
    if(Object.keys(declined).length) sub.declined=declined;
    return sub;
  });
}

// ATTACHMENTS
// safeDataImg: validate base64 data URI before using as img src to prevent injection.
function safeDataImg(data){
  return typeof data==='string'&&/^data:image\/(jpeg|png|gif|webp);base64,/.test(data)?data:'';
}
// safeDataPdf: validate base64 PDF data URI before embedding.
function safeDataPdf(data){
  return typeof data==='string'&&/^data:application\/pdf;base64,/.test(data)?data:'';
}

// ── ANHÄNGE IM STORAGE ──
// Anhänge werden als Datei im privaten Bucket abgelegt; im Termin steht nur
// noch {name, type, path, size}. Der Bucket ist privat, Bilder werden deshalb
// über kurzlebige signierte URLs geladen und diese im Speicher zwischengehalten.
const ATT_PIXEL='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const attUrlCache=new Map();

function dataUriToBytes(dataUri){
  const b64=String(dataUri||'').split(',')[1];
  if(!b64) return null;
  const raw=atob(b64);
  const bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++) bytes[i]=raw.charCodeAt(i);
  return bytes;
}

async function attSignedUrls(paths){
  const wanted=[...new Set((paths||[]).filter(Boolean))];
  const now=Date.now();
  const missing=wanted.filter(p=>{const c=attUrlCache.get(p);return !c||c.exp<now;});
  if(missing.length){
    const{data,error}=await sb.storage.from(BUCKET).createSignedUrls(missing,3600);
    if(error) console.warn('[nous] Signierte URLs fehlgeschlagen',error);
    else (data||[]).forEach(d=>{
      if(d&&d.signedUrl&&!d.error) attUrlCache.set(d.path,{url:d.signedUrl,exp:now+50*60*1000});
    });
  }
  const out={};
  wanted.forEach(p=>{const c=attUrlCache.get(p);if(c)out[p]=c.url;});
  return out;
}

// Bild-Tags werden zunächst mit einem Platzhalter gerendert und die signierte
// URL danach nachgereicht — signieren ist asynchron, Rendern ist es nicht.
function attImgTag(a,attrs){
  if(a&&a.data) return `<img src="${safeDataImg(a.data)}" ${attrs}>`;
  if(a&&a.path) return `<img src="${ATT_PIXEL}" data-att-path="${esc(a.path)}" ${attrs}>`;
  return `<img src="${ATT_PIXEL}" ${attrs}>`;
}
async function hydrateAttachmentImages(){
  const els=[...document.querySelectorAll('img[data-att-path]')];
  if(!els.length) return;
  const map=await attSignedUrls(els.map(el=>el.dataset.attPath));
  els.forEach(el=>{
    const url=map[el.dataset.attPath];
    if(url){el.src=url;el.removeAttribute('data-att-path');}
  });
}

// Fotos aus dem Telefon sind mehrere Megabyte groß. Ohne Verkleinerung wächst
// der Bestand wieder so weit, dass jeder Abgleich unbrauchbar langsam wird.
const ATT_MAX_EDGE=2000, ATT_QUALITY=0.82, ATT_COMPRESS_ABOVE=900*1024;
async function compressImage(file){
  if(!file.type.startsWith('image/')||file.type==='image/gif') return file;
  try{
    const bmp=await createImageBitmap(file);
    const scale=Math.min(1,ATT_MAX_EDGE/Math.max(bmp.width,bmp.height));
    if(scale===1&&file.size<=ATT_COMPRESS_ABOVE){bmp.close&&bmp.close();return file;}
    const w=Math.round(bmp.width*scale),h=Math.round(bmp.height*scale);
    const c=document.createElement('canvas');c.width=w;c.height=h;
    c.getContext('2d').drawImage(bmp,0,0,w,h);
    bmp.close&&bmp.close();
    const blob=await new Promise(r=>c.toBlob(r,'image/jpeg',ATT_QUALITY));
    if(!blob||blob.size>=file.size) return file;
    return new File([blob],String(file.name||'bild').replace(/\.[^.]+$/,'')+'.jpg',{type:'image/jpeg'});
  }catch(e){console.warn('[nous] Bildkomprimierung übersprungen',e);return file;}
}

async function uploadAttachment(evId,a){
  const bytes=dataUriToBytes(a.data);
  if(!bytes) throw new Error('Anhang ohne Inhalt: '+(a.name||''));
  const ext=(String(a.type||'').split('/')[1]||'bin').replace('jpeg','jpg');
  const path=`${evId}/${Date.now()}_${Math.random().toString(36).slice(2,8)}.${ext}`;
  const{error}=await sb.storage.from(BUCKET).upload(path,new Blob([bytes],{type:a.type}),{contentType:a.type,upsert:false});
  if(error) throw error;
  return {name:a.name,type:a.type,path,size:bytes.length};
}
async function uploadPendingAttachments(evId,list){
  const out=[];
  for(const a of (list||[])){
    if(a.path||!a.data){
      const kept={name:a.name,type:a.type};
      if(a.path)kept.path=a.path;
      if(a.size)kept.size=a.size;
      out.push(kept);
    } else out.push(await uploadAttachment(evId,a));
  }
  return out;
}
// Beim Entfernen eines Anhangs auch die Datei löschen, sonst bleiben Dateileichen zurück.
async function deleteRemovedAttachments(existing,next){
  const before=((existing&&existing.attachments)||[]).map(a=>a.path).filter(Boolean);
  if(!before.length) return;
  const after=new Set((next||[]).map(a=>a.path).filter(Boolean));
  const gone=before.filter(p=>!after.has(p));
  if(!gone.length) return;
  const{error}=await sb.storage.from(BUCKET).remove(gone);
  if(error) console.warn('[nous] Verwaiste Anhänge nicht entfernt',error);
}

// Einmalige Übernahme der Altbestände: die Base64-Anhänge liegen in einer
// Staging-Tabelle und wandern von dort in den Storage. claimed_at verhindert,
// dass beide Geräte dieselbe Datei gleichzeitig hochladen.
async function migrateLegacyAttachments(){
  try{
    const{data:rows,error}=await sb.from(T_ATTMIG).select('event_id,claimed_at');
    if(error||!rows||!rows.length) return;
    const cutoff=new Date(Date.now()-10*60*1000).toISOString();
    for(const row of rows){
      if(row.claimed_at&&row.claimed_at>cutoff) continue;
      const{data:claim}=await sb.from(T_ATTMIG).update({claimed_at:new Date().toISOString()})
        .eq('event_id',row.event_id).or(`claimed_at.is.null,claimed_at.lt."${cutoff}"`).select('event_id');
      if(!claim||!claim.length) continue;
      try{
        const{data:full,error:loadErr}=await sb.from(T_ATTMIG).select('attachments').eq('event_id',row.event_id).single();
        if(loadErr) throw loadErr;
        const uploaded=await uploadPendingAttachments(row.event_id,(full&&full.attachments)||[]);
        const ev=events.find(e=>e.id===row.event_id);
        if(ev){
          ev.attachments=uploaded;
          if(!await persistEvent(ev)) throw new Error('Termin konnte nach Anhang-Übernahme nicht gespeichert werden');
        }
        await sb.from(T_ATTMIG).delete().eq('event_id',row.event_id);
        saveData();
        showToast('Anhänge übernommen');
      }catch(e){
        console.error('[nous] Anhang-Übernahme fehlgeschlagen',e);
        await sb.from(T_ATTMIG).update({claimed_at:null}).eq('event_id',row.event_id);
      }
    }
  }catch(e){console.error('[nous] Anhang-Übernahme fehlgeschlagen',e);}
}

// ATTACHMENT LIGHTBOX
// Open a full-size preview when an attachment in the preview modal is tapped.
// Images are shown inline; PDFs open in a new tab via a blob URL (the strict
// CSP forbids framing data:/blob: URLs, so we can't embed them in-page).
let attBlobUrl=null;
function dataUriToBlobUrl(dataUri,mime){
  const bytes=dataUriToBytes(dataUri);
  return bytes?URL.createObjectURL(new Blob([bytes],{type:mime})):null;
}
function revokeAttBlob(){if(attBlobUrl){URL.revokeObjectURL(attBlobUrl);attBlobUrl=null;}}
async function openAttPreview(evId,idx){
  const ev=events.find(e=>e.id===evId);if(!ev||!ev.attachments)return;
  const a=ev.attachments[parseInt(idx,10)];if(!a)return;
  const content=document.getElementById('attLightboxContent');
  const nameEl=document.getElementById('attLightboxName');
  if(!content)return;
  revokeAttBlob();
  nameEl.textContent=a.name||'';
  const isImg=!!(a.type&&a.type.startsWith('image/'));
  // Anhänge aus dem Storage: signierte URL. Noch nicht hochgeladene Anhänge im
  // offenen Formular liegen weiterhin als Data-URI vor.
  let url='';
  if(a.path){
    const m=await attSignedUrls([a.path]);
    url=m[a.path]||'';
  }else if(a.data){
    if(isImg) url=safeDataImg(a.data);
    else{
      const src=safeDataPdf(a.data);
      if(src){attBlobUrl=dataUriToBlobUrl(src,'application/pdf');url=attBlobUrl||'';}
    }
  }
  if(!url){showToast('Vorschau nicht verfügbar');return;}
  if(isImg){
    content.innerHTML=`<img src="${esc(url)}" alt="${esc(a.name||'')}">`;
  }else if(a.type==='application/pdf'){
    content.innerHTML=`<div style="display:flex;flex-direction:column;align-items:center;gap:14px;color:#fff">
      <div style="font-size:3.5rem">📄</div>
      <a class="att-lightbox-dl" href="${esc(url)}" target="_blank" rel="noopener noreferrer">PDF in neuem Tab öffnen</a>
    </div>`;
  }else{
    showToast('Vorschau nicht verfügbar');return;
  }
  document.getElementById('attLightbox').classList.add('open');
}
function closeAttPreview(){
  const lb=document.getElementById('attLightbox');
  if(lb)lb.classList.remove('open');
  const content=document.getElementById('attLightboxContent');
  if(content)content.innerHTML='';
  revokeAttBlob();
}

// checkMagicB64: verify file magic bytes match the declared MIME type.
// Defends against renamed files (e.g. .exe renamed to .jpg) and MIME-type spoofing.
function checkMagicB64(dataURI,type){
  try{
    const b64=dataURI.split(',')[1];if(!b64)return false;
    const raw=atob(b64.slice(0,20));
    const b=Array.from(raw).map(ch=>ch.charCodeAt(0));
    if(type==='image/jpeg') return b[0]===0xFF&&b[1]===0xD8&&b[2]===0xFF;
    if(type==='image/png')  return b[0]===0x89&&b[1]===0x50&&b[2]===0x4E&&b[3]===0x47;
    if(type==='image/gif')  return b[0]===0x47&&b[1]===0x49&&b[2]===0x46&&b[3]===0x38;
    if(type==='image/webp') return b[0]===0x52&&b[1]===0x49&&b[2]===0x46&&b[3]===0x46&&b[8]===0x57&&b[9]===0x45&&b[10]===0x42&&b[11]===0x50;
    if(type==='application/pdf') return b[0]===0x25&&b[1]===0x50&&b[2]===0x44&&b[3]===0x46;
    return false;
  }catch(e){return false;}
}

// SVG excluded: SVG data-URIs can carry inline scripts and execute in some img contexts
const ALLOWED_UPLOAD_MIME=new Set(['image/jpeg','image/png','image/gif','image/webp','application/pdf']);
const MAX_UPLOAD_IMAGE=25*1024*1024, MAX_UPLOAD_FILE=5*1024*1024;
function validateFile(file){
  if(!ALLOWED_UPLOAD_MIME.has(file.type)){showToast(`Dateityp nicht erlaubt: ${file.type||'unbekannt'}`);return false;}
  // Bilder werden vor dem Upload verkleinert, das Rohmaterial darf grösser sein.
  const max=file.type.startsWith('image/')?MAX_UPLOAD_IMAGE:MAX_UPLOAD_FILE;
  if(file.size>max){showToast(`Max. ${Math.round(max/1048576)} MB pro Datei`);return false;}
  return true;
}
// Bilder werden vor der Aufnahme verkleinert. Die Magic-Byte-Prüfung läuft
// gegen die komprimierte Fassung, die dann auch hochgeladen wird.
async function addAttachmentFiles(files){
  let added=0;
  for(const original of Array.from(files||[])){
    if(!validateFile(original)) continue;
    const file=await compressImage(original);
    const data=await toB64(file);
    if(!checkMagicB64(data,file.type)){showToast(`Dateiformat ungültig: ${file.type}`);continue;}
    pendingAtt.push({name:file.name||('bild_'+Date.now()+'.png'),type:file.type,data});
    added++;
  }
  if(added>0) renderAttList();
  return added;
}
async function handleFiles(input){await addAttachmentFiles(input.files);}
async function addFileObjects(files){
  const added=await addAttachmentFiles(files);
  if(added>0) showToast(`${added} Datei${added>1?'en':''} hinzugefügt`);
}
function handleDragOver(e){e.preventDefault();e.stopPropagation();document.getElementById('fileDropArea').classList.add('drag-over');}
function handleDragLeave(e){e.preventDefault();document.getElementById('fileDropArea').classList.remove('drag-over');}
function handleDrop(e){
  e.preventDefault();e.stopPropagation();
  document.getElementById('fileDropArea').classList.remove('drag-over');
  if(e.dataTransfer.files.length)addFileObjects(e.dataTransfer.files);
}
document.addEventListener('paste',function(e){
  const modal=document.getElementById('eventModal');
  if(!modal||!modal.classList.contains('open'))return;
  const active=document.activeElement;
  if(active&&(active.tagName==='INPUT'||active.tagName==='TEXTAREA'))return;
  const files=e.clipboardData&&e.clipboardData.files;
  if(files&&files.length){e.preventDefault();addFileObjects(files);return;}
  // image from clipboard (e.g. screenshot)
  const items=e.clipboardData&&e.clipboardData.items;
  if(!items)return;
  const imageItems=Array.from(items).filter(it=>it.kind==='file'&&it.type.startsWith('image/'));
  if(imageItems.length){
    e.preventDefault();
    addFileObjects(imageItems.map(it=>it.getAsFile()).filter(Boolean));
  }
});
function toB64(f){return new Promise(r=>{const fr=new FileReader();fr.onload=e=>r(e.target.result);fr.readAsDataURL(f);});}
function renderAttList(){
  const list=document.getElementById('attList');
  if(!list) return;
  list.innerHTML=pendingAtt.map((a,i)=>{
    const isImg=a.type&&a.type.startsWith('image/');
    return `<div class="att-item" style="${isImg?'flex-direction:column;align-items:flex-start;padding:6px 8px;gap:4px':''}">
      ${isImg?attImgTag(a,'style="width:100%;max-width:160px;max-height:100px;object-fit:cover;border-radius:3px;border:1px solid var(--border)"'):'📄'}
      <div style="display:flex;align-items:center;gap:5px;width:100%">
        <span style="flex:1;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:0.72rem">${esc(a.name)}</span>
        <span class="att-rm" data-action="removeAtt" data-idx="${i}">✕</span>
      </div>
    </div>`;
  }).join('');
  hydrateAttachmentImages();
}

// TRANSPORT LEGS
// Copy all legs from one direction to another
function copyDirLegs(toPerson, toDir, fromPerson, fromDir){
  const fromLegs=collectLegs(fromPerson,fromDir);
  if(!fromLegs.length){showToast('Keine Teilstrecken zum Kopieren');return;}
  document.getElementById(`legs_${toPerson}_${toDir}`).innerHTML='';
  fromLegs.forEach(leg=>addLeg(toPerson,toDir,leg));
  showToast(`${fromLegs.length} Teilstrecke${fromLegs.length>1?'n':''} übernommen`);
}

// Auto-fill return destination from last arrival of outbound
function autoFillReturn(person){
  const anLegs=collectLegs(person,'an');
  const abContainer=document.getElementById(`legs_${person}_ab`);
  if(!anLegs.length||!abContainer) return;
  // Get last leg's destination
  const lastLeg=anLegs[anLegs.length-1];
  if(!lastLeg||!lastLeg.data) return;
  const lastTo=lastLeg.data.to||lastLeg.data.to||'';
  if(!lastTo) return;
  // Find first leg in ab and set its 'from' field if empty
  const firstAbLeg=abContainer.querySelector('.leg-item');
  if(!firstAbLeg) return;
  const lid=firstAbLeg.id.replace('leg_block_','');
  const fromFlug=document.getElementById(`leg_${lid}_flugfrom`);
  const fromZug=document.getElementById(`leg_${lid}_zugfrom`);
  if(fromFlug&&!fromFlug.value) fromFlug.value=lastTo;
  if(fromZug&&!fromZug.value) fromZug.value=lastTo;
}

function makeLegDraggable(div, container){
  div.draggable=true;
  div.addEventListener('dragstart',e=>{
    e.dataTransfer.setData('text/plain',div.id);
    div.classList.add('dragging');
  });
  div.addEventListener('dragend',()=>{
    div.classList.remove('dragging');
    container.querySelectorAll('.leg-item').forEach(l=>l.classList.remove('drag-over'));
    renumberLegs(container);
  });
  div.addEventListener('dragover',e=>{
    e.preventDefault();
    container.querySelectorAll('.leg-item').forEach(l=>l.classList.remove('drag-over'));
    div.classList.add('drag-over');
  });
  div.addEventListener('drop',e=>{
    e.preventDefault();
    const dragId=e.dataTransfer.getData('text/plain');
    const dragEl=document.getElementById(dragId);
    if(dragEl&&dragEl!==div) container.insertBefore(dragEl,div);
    container.querySelectorAll('.leg-item').forEach(l=>l.classList.remove('drag-over'));
  });
}

function renumberLegs(container){
  Array.from(container.querySelectorAll('.leg-num')).forEach((el,i)=>{
    el.textContent=`Teilstrecke ${i+1}`;
  });
}

function addLeg(person, dir, data){
  legCnt++;
  const lid=`${person}_${dir}_${legCnt}`;
  const container=document.getElementById(`legs_${person}_${dir}`);
  if(!container) return;
  const legNum=container.children.length+1;
  const type=(data&&data.type)||'';
  const div=document.createElement('div');
  div.className='leg-item'; div.id=`leg_block_${lid}`;
  div.innerHTML=`
    <div class="leg-header">
      <span class="leg-drag-handle" title="Ziehen zum Sortieren">⠿</span>
      <span class="leg-num">Teilstrecke ${legNum}</span>
      <button type="button" class="remove-btn" data-action="removeLeg" data-lid="${lid}" data-person="${person}" data-dir="${dir}">✕</button>
    </div>
    <div class="form-group" style="margin-bottom:8px">
      <label>Transportmittel</label>
      <select id="leg_${lid}_type" data-action="toggleLegType" data-lid="${lid}">
        <option value="">— wählen —</option>
        <option value="flug" ${type==='flug'?'selected':''}>✈ Flug</option>
        <option value="zug" ${type==='zug'?'selected':''}>🚄 Zug</option>
        <option value="auto" ${type==='auto'?'selected':''}>🚗 Auto</option>
        <option value="sonstiges" ${type==='sonstiges'?'selected':''}>⋯ Sonstiges</option>
      </select>
    </div>
    <div id="leg_${lid}_flug" style="display:${type==='flug'?'flex':'none'};flex-direction:column;gap:7px">
      <div class="form-group"><label>Flugnummer</label>
        <div style="display:flex;gap:7px">
          <input type="text" id="leg_${lid}_flugnum" placeholder="LH1234" style="flex:1" value="${esc((data&&data.type==='flug'&&data.data&&data.data.num)||'')}" data-action="flightKeydown" data-lid="${lid}">
          <button type="button" data-action="lookupFlightLeg" data-lid="${lid}" style="padding:8px 10px;background:var(--blue);color:#fff;border:none;border-radius:4px;font-size:0.75rem;font-weight:700;font-family:'Nunito',sans-serif;cursor:pointer;white-space:nowrap">Suchen</button>
        </div>
      </div>
      <div class="form-group"><label>Datum</label><input type="date" id="leg_${lid}_flugdate" value="${esc((data&&data.type==='flug'&&data.data&&data.data.date)||'')}"></div>
      <div class="form-row">
        <div class="form-group"><label>Von (IATA)</label><input type="text" id="leg_${lid}_flugfrom" placeholder="FRA" value="${esc((data&&data.type==='flug'&&data.data&&data.data.from)||'')}"></div>
        <div class="form-group"><label>Nach (IATA)</label><input type="text" id="leg_${lid}_flugto" placeholder="BCN" value="${esc((data&&data.type==='flug'&&data.data&&data.data.to)||'')}"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Abflug</label><input type="time" id="leg_${lid}_flugdep" value="${esc((data&&data.type==='flug'&&data.data&&data.data.dep)||'')}"></div>
        <div class="form-group"><label>Ankunft</label><input type="time" id="leg_${lid}_flugarr" value="${esc((data&&data.type==='flug'&&data.data&&data.data.arr)||'')}"></div>
      </div>
    </div>
    <div id="leg_${lid}_zug" style="display:${type==='zug'?'flex':'none'};flex-direction:column;gap:7px">
      <div class="form-row">
        <div class="form-group"><label>Zugnummer</label><input type="text" id="leg_${lid}_zugnum" placeholder="ICE 1234" value="${esc((data&&data.type==='zug'&&data.data&&data.data.num)||'')}"></div>
        <div class="form-group"><label>Datum</label><input type="date" id="leg_${lid}_zugdate" value="${esc((data&&data.type==='zug'&&data.data&&data.data.date)||'')}"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Von</label><input type="text" id="leg_${lid}_zugfrom" placeholder="Frankfurt Hbf" value="${esc((data&&data.type==='zug'&&data.data&&data.data.from)||'')}"></div>
        <div class="form-group"><label>Nach</label><input type="text" id="leg_${lid}_zugto" placeholder="Paris Est" value="${esc((data&&data.type==='zug'&&data.data&&data.data.to)||'')}"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Abfahrt</label><input type="time" id="leg_${lid}_zugdep" value="${esc((data&&data.type==='zug'&&data.data&&data.data.dep)||'')}"></div>
        <div class="form-group"><label>Ankunft</label><input type="time" id="leg_${lid}_zugarr" value="${esc((data&&data.type==='zug'&&data.data&&data.data.arr)||'')}"></div>
      </div>
    </div>
    <div id="leg_${lid}_other" style="display:${(type==='auto'||type==='sonstiges')?'block':'none'}">
      <div id="leg_${lid}_auto_eta_row" style="display:${type==='auto'?'flex':'none'}">
        <div class="form-group"><label>Ankunft (ETA)</label><input type="time" id="leg_${lid}_auto_eta" value="${esc((data&&data.type==='auto'&&data.eta)||'')}"></div>
      </div>
      <div class="form-group"><label>Details</label><textarea id="leg_${lid}_note" style="min-height:44px" placeholder="Details…">${esc((data&&(data.type==='auto'||data.type==='sonstiges')&&data.note)||'')}</textarea></div>
    </div>
    <div class="toggle-row" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">
      <label class="toggle"><input type="checkbox" id="leg_${lid}_shared" ${data&&data.sharedWithBoth?'checked':''}><span class="toggle-slider"></span></label>
      <span class="toggle-label" style="font-size:0.8rem">Für beide gelten</span>
    </div>`;
  container.appendChild(div);
  makeLegDraggable(div, container);
  // Auto-fill return 'from' when adding first abreise leg
  if(dir==='ab'&&container.children.length===1&&!data){
    setTimeout(()=>autoFillReturn(person),50);
  }
}

async function lookupFlightLeg(lid){
  const numEl=document.getElementById(`leg_${lid}_flugnum`);
  const dateEl=document.getElementById(`leg_${lid}_flugdate`);
  if(!numEl||!numEl.value.trim()){showToast('Bitte Flugnummer eingeben');return;}
  numEl.disabled=true; showToast('Flugdaten werden gesucht…');
  const flightNum=numEl.value.trim().replace(/\s/g,'').toUpperCase();
  const flightDate=dateEl&&dateEl.value?dateEl.value:'';
  const ask=async date=>{
    let url=`/.netlify/functions/aviationstack?flight_iata=${encodeURIComponent(flightNum)}&limit=1`;
    if(date) url+=`&flight_date=${encodeURIComponent(date)}`;
    const resp=await fetch(url);
    try{return await resp.json();}catch(e){return {error:{code:'',message:'Unlesbare Antwort'}};}
  };
  try{
    let data=await ask(flightDate);
    let ohneDatum=false;
    // Der Gratistarif deckt nur aktuelle Flüge ab. Wird das Datum abgelehnt,
    // liefert die Abfrage ohne Datum wenigstens Strecke und Planzeiten.
    if(flightDate&&data.error&&/restricted|not_supported|historical/i.test(data.error.code||'')){
      data=await ask('');
      ohneDatum=true;
    }
    if(data.error){
      showToast(flightErrorText(data.error));
      numEl.disabled=false;
      return;
    }
    if(!data.data||!data.data.length){
      showToast('Flug nicht gefunden — bitte manuell eingeben');
      numEl.disabled=false;
      return;
    }
    const f=data.data[0];
    const dep=f.departure||{},arr=f.arrival||{};
    const fromEl=document.getElementById(`leg_${lid}_flugfrom`);
    const toEl=document.getElementById(`leg_${lid}_flugto`);
    const depEl=document.getElementById(`leg_${lid}_flugdep`);
    const arrEl=document.getElementById(`leg_${lid}_flugarr`);
    if(fromEl) fromEl.value=dep.iata||'';
    if(toEl) toEl.value=arr.iata||'';
    if(dep.scheduled){
      const t=new Date(dep.scheduled);
      if(depEl) depEl.value=`${String(t.getUTCHours()).padStart(2,'0')}:${String(t.getUTCMinutes()).padStart(2,'0')}`;
      if(dateEl&&!dateEl.value&&!ohneDatum) dateEl.value=t.toISOString().slice(0,10);
    }
    if(arr.scheduled){
      const t=new Date(arr.scheduled);
      if(arrEl) arrEl.value=`${String(t.getUTCHours()).padStart(2,'0')}:${String(t.getUTCMinutes()).padStart(2,'0')}`;
    }
    showToast(`${flightNum}: ${dep.iata||'?'}→${arr.iata||'?'}${ohneDatum?' (aktueller Flugplan)':''}`);
  }catch(e){
    showToast('Flugabfrage nicht erreichbar');
  }
  numEl.disabled=false;
}
// Aus dem Fehlercode von AviationStack eine Meldung machen, mit der man etwas
// anfangen kann. Bisher hieß jeder Fehlschlag „Flug nicht gefunden".
function flightErrorText(err){
  const code=(err&&err.code)||'';
  const map={
    not_configured:'Flugabfrage nicht eingerichtet (Schlüssel fehlt in Netlify)',
    invalid_access_key:'AviationStack-Schlüssel ist ungültig',
    missing_access_key:'AviationStack-Schlüssel fehlt',
    inactive_user:'AviationStack-Konto ist inaktiv',
    usage_limit_reached:'AviationStack-Kontingent aufgebraucht',
    rate_limit_reached:'Zu viele Abfragen — später erneut versuchen',
    https_access_restricted:'AviationStack-Tarif erlaubt kein HTTPS',
    function_access_restricted:'Diese Abfrage ist im AviationStack-Tarif nicht enthalten',
    historical_data_restricted:'Flüge zu anderen Tagen sind im AviationStack-Tarif nicht enthalten'
  };
  return map[code]||(err&&err.message)||'Flugabfrage fehlgeschlagen';
}

function collectLegs(person, dir){
  const container=document.getElementById(`legs_${person}_${dir}`);
  if(!container) return [];
  return Array.from(container.querySelectorAll('.leg-item')).map(item=>{
    const lid=item.id.replace('leg_block_','');
    const type=document.getElementById(`leg_${lid}_type`)?.value||'';
    if(!type) return null;
    const obj={type};
    if(type==='flug'){
      obj.data={
        num:document.getElementById(`leg_${lid}_flugnum`)?.value||'',
        date:document.getElementById(`leg_${lid}_flugdate`)?.value||'',
        from:document.getElementById(`leg_${lid}_flugfrom`)?.value||'',
        to:document.getElementById(`leg_${lid}_flugto`)?.value||'',
        dep:document.getElementById(`leg_${lid}_flugdep`)?.value||'',
        arr:document.getElementById(`leg_${lid}_flugarr`)?.value||''
      };
    } else if(type==='zug'){
      obj.data={
        num:document.getElementById(`leg_${lid}_zugnum`)?.value||'',
        date:document.getElementById(`leg_${lid}_zugdate`)?.value||'',
        from:document.getElementById(`leg_${lid}_zugfrom`)?.value||'',
        to:document.getElementById(`leg_${lid}_zugto`)?.value||'',
        dep:document.getElementById(`leg_${lid}_zugdep`)?.value||'',
        arr:document.getElementById(`leg_${lid}_zugarr`)?.value||''
      };
    } else {
      obj.note=document.getElementById(`leg_${lid}_note`)?.value||'';
      if(type==='auto') obj.eta=document.getElementById(`leg_${lid}_auto_eta`)?.value||'';
    }
    obj.sharedWithBoth=document.getElementById(`leg_${lid}_shared`)?.checked||false;
    return obj;
  }).filter(Boolean);
}

function collectTransport(){
  const out={};
  PERSONS.forEach(p=>{
    out[p]={};
    DIRS.forEach(d=>{ out[p][d]=collectLegs(p,d); });
  });
  return out;
}

// SAVE
function releaseSaveBtn(btn){if(btn){btn.disabled=false;btn.textContent='Speichern';}}
async function saveEvent(){
  const title=document.getElementById('f_title').value.trim();
  if(!title){showToast('Bitte Titel eingeben');return;}
  if(!syncGuard()) return;
  // Die RSVP-Frage wird beim Anlegen ausdrücklich beantwortet.
  const rsvpVal=document.getElementById('f_hasRsvp')?.value||'';
  if(!rsvpVal){
    document.getElementById('f_rsvp_seg')?.classList.add('seg-missing');
    document.getElementById('rsvpGroup')?.scrollIntoView({block:'center',behavior:'smooth'});
    showToast('Bitte angeben, ob es eine Rückmeldung an den Gastgeber (RSVP) gibt');
    return;
  }
  let dateFrom=document.getElementById('f_dateFrom').value;
  let dateTo=document.getElementById('f_dateTo').value;
  const isM=!!(dateTo&&dateTo>dateFrom);
  // Abweichende An-/Abreise: nur bei mehrtägigen, gemeinsamen Terminen
  const splitOn=isM&&document.getElementById('f_owner').value==='gemeinsam'&&!!document.getElementById('f_splitDates')?.checked;
  let personDates=null;
  if(splitOn){
    personDates={};
    for(const p of PERSONS){
      const f=document.getElementById(`f_from_${p}`)?.value||'';
      const t=document.getElementById(`f_to_${p}`)?.value||'';
      if(!f||!t){showToast(`Bitte An- und Abreise für ${personLabel(p)} angeben`);return;}
      if(t<f){showToast(`${personLabel(p)}: Abreise liegt vor der Anreise`);return;}
      personDates[p]={from:f,to:t};
      // Der Gesamtzeitraum muss beide Anwesenheiten umschließen
      if(f<dateFrom) dateFrom=f;
      if(t>dateTo) dateTo=t;
    }
  }
  if(FEATURE_KOSTEN){
    const badExp=collectExpenses().find(e=>!Number.isFinite(e.amount));
    if(badExp){showToast(`Betrag bei „${badExp.desc||'Kostenposition'}" ist keine gültige Zahl`);return;}
  }
  const existing=editId?events.find(e=>e.id===editId):null;
  const wasEdit=!!editId;
  const evId=editId||genId();

  // ── Status je Person ──
  const owner=document.getElementById('f_owner').value;
  const ps=owner==='gemeinsam'?PERSONS.slice():[owner];
  const hasRsvp=rsvpVal==='1';
  const rsvpDeadline=hasRsvp?(document.getElementById('f_rsvpDeadline')?.value||''):'';
  const reply={},booking={};
  ps.forEach(p=>{
    reply[p]=formReply(p);
    booking[p]=formBooking(p);
  });
  const subevents=collectSubs();
  const todos=collectTodos('todosContainer');
  const rsvpSent={};
  ps.forEach(p=>{if(existing&&existing.rsvpSent&&p in existing.rsvpSent) rsvpSent[p]=!!existing.rsvpSent[p];});
  // Ein erledigtes RSVP-To-do heißt: Rückmeldung ist raus.
  todos.filter(t=>t.kind==='rsvp').forEach(t=>(t.rsvpFor||[]).forEach(p=>{if(ps.includes(p)) rsvpSent[p]=!!t.done;}));

  // ── Rückfrage, sobald aus „Blocker/ausstehend" eine Zu- oder Absage wird ──
  const oldReply=p=>existing?replyOf(existing,p):'ausstehend';
  const answeredNow=hasRsvp?ps.filter(p=>OPEN_REPLIES.has(oldReply(p))&&(reply[p]==='zugesagt'||reply[p]==='abgesagt')):[];
  let rsvpCtx=null;
  if(answeredNow.length){
    const dlg=await openRsvpDialog({persons:answeredNow,reply,subevents,deadline:rsvpDeadline});
    if(!dlg) return; // zurück ins Formular, nichts gespeichert
    applyRsvpResult({persons:answeredNow,reply,dlg,subevents,todos,rsvpSent,deadline:rsvpDeadline});
    rsvpCtx={answered:dlg.answered,persons:answeredNow};
  }

  const saveBtn=document.querySelector('#eventModal [data-action="saveEvent"]');
  if(saveBtn){saveBtn.disabled=true;saveBtn.textContent='Speichern …';}
  // Anhänge zuerst in den Storage laden; im Termin steht nur noch die Referenz.
  let attachments;
  try{
    attachments=await uploadPendingAttachments(evId,pendingAtt);
  }catch(err){
    releaseSaveBtn(saveBtn);
    reportSyncError('Anhänge konnten nicht hochgeladen werden',err);
    return;
  }
  // Alte Statusfelder weiter mitschreiben (für Geräte mit der Vorversion)
  const legacy=legacyStatusFields(owner,reply,booking);
  const ev={
    id:evId,uid:(existing&&existing.uid)||genUid(),
    sequence:existing?((existing.sequence||0)+1):0,
    title,
    ...legacy,
    reply,booking,hasRsvp,rsvpDeadline,rsvpSent,
    owner,
    location:document.getElementById('f_location').value,
    lat:document.getElementById('f_lat')?.value||'',
    lon:document.getElementById('f_lon')?.value||'',
    dresscode:(document.getElementById('f_dresscode')?.value||'').trim(),
    notes:exportNotesFromQuill(),
    multiday:isM,allday:document.getElementById('f_allday').checked,
    transport:collectTransport(),
    todos,
    accommodations:collectAccoms(),
    expenses:FEATURE_KOSTEN?collectExpenses():eventExpenses(existing||{}),
    attachments,
    subevents,
    updatedAt:new Date().toISOString()
  };
  if(isM){ev.dateFrom=dateFrom;ev.dateTo=dateTo;ev.personDates=personDates;}
  else{ev.date=dateFrom;ev.time=document.getElementById('f_time').value;ev.timeEnd=document.getElementById('f_timeEnd')?.value||'';ev.personDates=null;}
  // Neu als Gemeinsam eingetragen oder darauf umgestellt: Die andere Person
  // findet den Termin unter „Offene Punkte" (siehe nextInvite).
  ev.invite=nextInvite(existing,ev);
  // „Schon erledigt" bei Transport/Unterkunft bleibt beim Bearbeiten erhalten
  if(existing&&existing.checksDone) ev.checksDone=existing.checksDone;
  // Erst zum Server schreiben. Scheitert das, bleibt das Formular offen und die
  // Eingabe erhalten — bisher meldete die App Erfolg, auch wenn nichts ankam.
  const ok=await persistEvent(ev);
  releaseSaveBtn(saveBtn);
  if(!ok) return;
  await deleteRemovedAttachments(existing,attachments);

  let detail;
  if(wasEdit&&existing){
    // Speichern ohne inhaltliche Änderung erzeugt keinen Update-Eintrag.
    const lines=buildChangeLines(existing,ev,rsvpCtx);
    detail=lines.length?lines.join('\n'):null;
  } else {
    const dateStr=ev.multiday?`${fmtD(ev.dateFrom)} – ${fmtD(ev.dateTo)}`:fmtD(ev.date);
    const extra=[];
    if(ev.hasRsvp&&ev.rsvpDeadline) extra.push('RSVP bis '+fmtDShort(ev.rsvpDeadline));
    if(rsvpCtx) extra.push(rsvpCtx.answered?'Rückmeldung gesendet':'Rückmeldung noch offen – To-do angelegt');
    detail=[`Neuer Termin · ${dateStr} · ${replySummary(ev)}`,...extra].join('\n');
  }
  // Der Realtime-Rücklauf des eigenen Schreibvorgangs kann schneller sein als
  // dieser Code. Deshalb ersetzen statt anhängen, sonst entsteht ein Duplikat.
  const idx=events.findIndex(e=>e.id===evId);
  if(idx<0) events.push(ev); else events[idx]=ev;
  saveData();closeModal('eventModal');
  showToast(wasEdit?'Termin aktualisiert':'Termin gespeichert');
  if(detail) logActivity(wasEdit?'edit':'create',ev.title,detail,ev.id);
}

// Wendet das Ergebnis des RSVP-Dialogs an: Teilzusagen an den Sub-Events,
// „an Gastgeber gesendet" und das RSVP-To-do. Ändert die übergebenen
// Objekte (subevents, todos, rsvpSent) direkt.
function applyRsvpResult({persons,reply,dlg,subevents,todos,rsvpSent,deadline}){
  const acceptors=persons.filter(p=>reply[p]==='zugesagt');
  if(acceptors.length&&subevents.length&&dlg.scope){
    subevents.forEach((s,i)=>{
      const d=Object.assign({},s.declined||{});
      acceptors.forEach(p=>{
        const off=dlg.scope==='partial'&&!(dlg.checks[i]&&dlg.checks[i][p]);
        if(off) d[p]=true; else delete d[p];
      });
      if(Object.keys(d).length) s.declined=d; else delete s.declined;
    });
  }
  persons.forEach(p=>{rsvpSent[p]=dlg.answered;});
  if(dlg.answered){
    // Offene RSVP-To-dos dieser Personen sind damit erledigt
    todos.forEach(t=>{if(t.kind==='rsvp'&&!t.done&&(t.rsvpFor||[]).some(p=>persons.includes(p))) t.done=true;});
  } else {
    const text=rsvpTodoText(persons,reply,dlg.scope==='partial');
    const open=todos.find(t=>t.kind==='rsvp'&&!t.done);
    if(open){
      open.rsvpFor=[...new Set([...(open.rsvpFor||[]),...persons])];
      open.text=open.rsvpFor.length>persons.length?rsvpTodoText(open.rsvpFor,reply,dlg.scope==='partial'):text;
      open.owner=open.rsvpFor.length>1?'beide':open.rsvpFor[0];
      if(deadline) open.dueDate=deadline;
    } else {
      todos.push({id:genTodoId(),text,done:false,owner:persons.length>1?'beide':persons[0],
        dueDate:deadline,dueTime:'',kind:'rsvp',rsvpFor:persons.slice()});
    }
  }
}
function legacyStatusFields(owner,reply,booking){
  return owner==='gemeinsam'
    ?{status:legacyStatusFrom(reply.toja,booking.toja),statusToja:legacyStatusFrom(reply.toja,booking.toja),statusJohann:legacyStatusFrom(reply.johann,booking.johann)}
    :{status:legacyStatusFrom(reply[owner],booking[owner]),statusToja:'',statusJohann:''};
}
function replaceEvent(ev){
  const i=events.findIndex(e=>e.id===ev.id);
  if(i<0) events.push(ev); else events[i]=ev;
}

// ── RSVP DIREKT AUS DER LISTE ──────────────────────────────────────────
// Zu- oder Absage ohne das Termin-Formular: derselbe Dialog wie beim
// Speichern (schon geantwortet? alles/teilweise?), danach sofort speichern.
async function quickRsvp(evId,persons,answer){
  if(!syncGuard()) return;
  const ev=events.find(e=>e.id===evId);if(!ev||!persons.length) return;
  const reply={},booking={};
  participants(ev).forEach(p=>{reply[p]=replyOf(ev,p);booking[p]=bookingOf(ev,p);});
  persons.forEach(p=>{reply[p]=answer;});
  const next=JSON.parse(JSON.stringify(ev));
  next.subevents=next.subevents||[];next.todos=next.todos||[];
  const rsvpSent=Object.assign({},next.rsvpSent||{});
  const deadline=ev.rsvpDeadline||'';
  const dlg=await openRsvpDialog({persons,reply,subevents:next.subevents,deadline,title:ev.title,cancelLabel:'Abbrechen'});
  if(!dlg) return;
  applyRsvpResult({persons,reply,dlg,subevents:next.subevents,todos:next.todos,rsvpSent,deadline});
  Object.assign(next,legacyStatusFields(ev.owner||'gemeinsam',reply,booking),
    {reply,booking,rsvpSent,sequence:(ev.sequence||0)+1,updatedAt:new Date().toISOString()});
  if(!await persistEvent(next)){await reloadFromSupabase();return;}
  replaceEvent(next);saveData();
  showToast(answer==='zugesagt'?'Zusage eingetragen':'Absage eingetragen');
  const lines=buildChangeLines(ev,next,{answered:dlg.answered,persons});
  if(lines.length) logActivity('edit',ev.title,lines.join('\n'),ev.id);
}
// Häkchen „an Gastgeber gesendet" (sent=false macht es rückgängig). Erledigt
// bzw. öffnet auch das zugehörige RSVP-To-do.
async function setRsvpSent(evId,persons,sent,reopenTodoIds){
  if(!syncGuard()) return;
  const ev=events.find(e=>e.id===evId);if(!ev||!persons.length) return;
  const next=JSON.parse(JSON.stringify(ev));
  next.rsvpSent=Object.assign({},next.rsvpSent||{});
  persons.forEach(p=>{next.rsvpSent[p]=sent;});
  const touched=[];
  (next.todos||[]).forEach(t=>{
    if(t.kind!=='rsvp'||!(t.rsvpFor||[]).some(p=>persons.includes(p))) return;
    if(sent&&!t.done&&(t.rsvpFor||[]).every(p=>next.rsvpSent[p]===true)){t.done=true;touched.push(t.id);}
    if(!sent&&t.done&&(reopenTodoIds||[]).includes(t.id)){t.done=false;touched.push(t.id);}
  });
  next.updatedAt=new Date().toISOString();
  if(!await persistEvent(next)){await reloadFromSupabase();return;}
  replaceEvent(next);saveData();
  const who=persons.length>1?'beide':personLabel(persons[0]);
  logActivity('edit',ev.title,sent?`RSVP: Rückmeldung an Gastgeber gesendet (${who})`:`RSVP: Rückmeldung doch noch nicht gesendet (${who})`,ev.id);
  if(sent) showToast('Als gesendet markiert',{label:'Rückgängig',fn:()=>setRsvpSent(evId,persons,false,touched)});
}

function rsvpTodoText(persons,reply,partial){
  const kinds=[...new Set(persons.map(p=>reply[p]))];
  if(kinds.length===1&&kinds[0]==='zugesagt') return partial?'Teilzusage an Gastgeber senden':'Zusage an Gastgeber senden';
  if(kinds.length===1&&kinds[0]==='abgesagt') return 'Absage an Gastgeber senden';
  return 'Rückmeldung an Gastgeber senden ('+persons.map(p=>`${personLabel(p)}: ${reply[p]==='zugesagt'?'Zusage':'Absage'}`).join(', ')+')';
}
// Kurzfassung des Status für das Protokoll
function replySummary(ev){
  const ps=participants(ev);
  const st=ps.map(p=>statusOf(ev,p));
  if(new Set(st).size<=1){const s=st[0]||'ausstehend';return s==='ausstehend'?RL.ausstehend:STL[s];}
  return ps.map((p,i)=>`${personLabel(p)}: ${STL[st[i]]}`).join(', ');
}

// ── RSVP-DIALOG ────────────────────────────────────────────────────────
// Erscheint beim Speichern, wenn aus „Blocker/ausstehend" eine Zu- oder
// Absage wird: (1) Wurde dem Gastgeber schon geantwortet? (2) Für alles
// oder nur teilweise zugesagt? (3) Bei Teilzusage: zu welchen Sub-Events?
let _rsvpResolve=null,_rsvpState=null;
function openRsvpDialog(ctx){
  return new Promise(resolve=>{
    _rsvpResolve=resolve;
    const acceptors=ctx.persons.filter(p=>ctx.reply[p]==='zugesagt');
    const subs=ctx.subevents.map((s,i)=>({s,i})).sort((a,b)=>((a.s.date||'')+(a.s.time||'')).localeCompare((b.s.date||'')+(b.s.time||'')));
    const checks={};
    ctx.subevents.forEach((s,i)=>{checks[i]={};acceptors.forEach(p=>{checks[i][p]=!subDeclined(s,p);});});
    const anyDeclined=ctx.subevents.some(s=>acceptors.some(p=>subDeclined(s,p)));
    _rsvpState={ctx,acceptors,subs,checks,answered:null,scope:anyDeclined?'partial':null};
    const cancel=document.querySelector('#rsvpModal .modal-footer [data-action="rsvpCancel"]');
    if(cancel) cancel.textContent=ctx.cancelLabel||'Zurück';
    renderRsvpDialog();
    document.getElementById('rsvpModal').classList.add('open');
  });
}
function renderRsvpDialog(){
  const st=_rsvpState;if(!st) return;
  const {ctx,acceptors}=st;
  const who=ctx.persons.length>1&&new Set(ctx.persons.map(p=>ctx.reply[p])).size===1
    ?`${ctx.persons.map(personLabel).join(' und ')}: <strong>${RL[ctx.reply[ctx.persons[0]]]}</strong>`
    :ctx.persons.map(p=>`${personLabel(p)}: <strong>${RL[ctx.reply[p]]}</strong>`).join(' · ');
  const btn=(action,val,label,on)=>`<button type="button" class="seg-btn${on?' active':''}" data-action="${action}" data-val="${val}">${label}</button>`;
  let html=`<div class="rsvp-sub" style="margin:0">${ctx.title?`<strong>${esc(ctx.title)}</strong><br>`:''}${who}${ctx.deadline?` · Frist ${fmtDShort(ctx.deadline)}`:''}</div>`;
  html+=`<div><div class="rsvp-q">Wurde dem Gastgeber schon geantwortet?</div>
    <div class="rsvp-choice">${btn('rsvpAnswer','1','Ja, ist erledigt',st.answered===true)}${btn('rsvpAnswer','0','Nein, noch nicht',st.answered===false)}</div>
    ${st.answered===false?`<div class="rsvp-note" style="margin-top:8px">Nous legt das To-do „${esc(rsvpTodoText(ctx.persons,ctx.reply,st.scope==='partial'))}" an${ctx.deadline?` (fällig am ${fmtDShort(ctx.deadline)})`:''}. Sobald es abgehakt ist, gilt die Rückmeldung als verschickt.</div>`:''}
  </div>`;
  if(acceptors.length&&ctx.subevents.length){
    html+=`<div><div class="rsvp-q">Für alles zugesagt oder nur teilweise?</div>
      <div class="rsvp-choice">${btn('rsvpScope','all','Für alles',st.scope==='all')}${btn('rsvpScope','partial','Nur teilweise',st.scope==='partial')}</div></div>`;
    if(st.scope==='partial'){
      const cols=`grid-template-columns:1fr ${acceptors.map(()=>'54px').join(' ')}`;
      html+=`<div><div class="rsvp-q">Zu welchen Sub-Events wurde zugesagt?</div>
        <div class="rsvp-sub">Nicht angehakte Sub-Events werden ausgegraut und zählen nicht mehr zum Termin – auch nicht bei Konflikten.</div>
        <div class="rsvp-subs">
          <div class="rsvp-subs-head" style="${cols}"><span>Sub-Event</span>${acceptors.map(p=>`<span style="text-align:center;color:var(--${p}-color)">${personLabel(p)}</span>`).join('')}</div>
          ${st.subs.map(({s,i})=>`<div class="rsvp-sub-row" style="${cols}">
            <div><div class="rsvp-sub-title">${esc(s.title)||'—'}</div><div class="rsvp-sub-meta">${[s.date?fmtDShort(s.date):'',s.time?s.time+(s.timeEnd?'–'+s.timeEnd:''):''].filter(Boolean).join(' · ')}</div></div>
            ${acceptors.map(p=>`<input type="checkbox" data-action="rsvpCheck" data-idx="${i}" data-person="${p}" ${st.checks[i]&&st.checks[i][p]?'checked':''} aria-label="${esc(personLabel(p)+': '+(s.title||'Sub-Event'))}">`).join('')}
          </div>`).join('')}
        </div></div>`;
    }
  }
  document.getElementById('rsvpBody').innerHTML=html;
  const needScope=acceptors.length&&ctx.subevents.length;
  const ready=st.answered!==null&&(!needScope||st.scope!==null);
  const cb=document.getElementById('rsvpConfirmBtn');
  if(cb){cb.disabled=!ready;cb.style.opacity=ready?'':'0.5';}
}
function rsvpDialogAction(action,t){
  const st=_rsvpState;if(!st) return;
  if(action==='rsvpAnswer') st.answered=t.dataset.val==='1';
  else if(action==='rsvpScope') st.scope=t.dataset.val;
  renderRsvpDialog();
}
function rsvpCheckChanged(t){
  const st=_rsvpState;if(!st) return;
  const i=t.dataset.idx,p=t.dataset.person;
  if(!st.checks[i]) st.checks[i]={};
  st.checks[i][p]=t.checked;
}
function closeRsvpDialog(result){
  document.getElementById('rsvpModal').classList.remove('open');
  const r=_rsvpResolve;_rsvpResolve=null;
  const st=_rsvpState;_rsvpState=null;
  if(r) r(result&&st?{answered:st.answered,scope:st.scope,checks:st.checks}:null);
}
function rsvpConfirm(){
  const st=_rsvpState;if(!st) return;
  const needScope=st.acceptors.length&&st.ctx.subevents.length;
  if(st.answered===null||(needScope&&st.scope===null)){showToast('Bitte beide Fragen beantworten');return;}
  if(st.scope==='partial'&&st.acceptors.length&&st.ctx.subevents.every((s,i)=>st.acceptors.every(p=>!st.checks[i][p]))){
    showToast('Mindestens ein Sub-Event ankreuzen – sonst bitte „Abgesagt" wählen');return;
  }
  closeRsvpDialog(true);
}

// ── ÄNDERUNGSPROTOKOLL ─────────────────────────────────────────────────
// Statt „Transport geändert" steht je Änderung eine eigene Zeile, die sagt,
// was genau passiert ist. Das Symbol im Update-Feed leitet sich aus dem
// Anfang der Zeile ab (siehe changeKind), deshalb beginnen alle Zeilen mit
// einem festen Stichwort.
function legDesc(leg){
  const d=leg.data||{};
  const route=d.from&&d.to?` ${d.from}→${d.to}`:'';
  if(leg.type==='flug') return `Flug ${d.num||''}${route}`.replace(/\s+/g,' ').trim();
  if(leg.type==='zug') return `Zug ${d.num||''}${route}`.replace(/\s+/g,' ').trim();
  if(leg.type==='auto') return `Auto${leg.note?' ('+leg.note+')':''}`;
  return `Strecke${leg.note?' ('+leg.note+')':''}`;
}
// Vergleich unabhängig von Schlüsselreihenfolge, leeren Feldern und
// Zahl/Text: Das Formular schreibt z.B. sharedWithBoth:false oder leere
// Strings, die im gespeicherten Termin fehlen – das ist keine Änderung.
function canon(x){
  if(Array.isArray(x)) return '['+x.map(canon).join(',')+']';
  if(x&&typeof x==='object'){
    return '{'+Object.keys(x).sort().filter(k=>{const v=x[k];return !(v===''||v===null||v===undefined||v===false||(Array.isArray(v)&&!v.length));})
      .map(k=>JSON.stringify(k)+':'+canon(x[k])).join(',')+'}';
  }
  if(typeof x==='number') return JSON.stringify(String(x));
  return JSON.stringify(x===undefined?null:x);
}
function sameData(a,b){return canon(a)===canon(b);}
function legsOf(ev,p,dir){
  const l=ev&&ev.transport&&ev.transport[p]&&ev.transport[p][dir];
  return Array.isArray(l)?l.filter(x=>x&&x.type):(l&&l.type?[l]:[]);
}
function transportChanges(a,b){
  const out=new Map(); // Beschreibung → Personen
  const add=(text,p)=>{if(!out.has(text))out.set(text,new Set());out.get(text).add(p);};
  PERSONS.forEach(p=>DIRS.forEach(dir=>{
    const dirLabel=dir==='an'?'Anreise':'Abreise';
    const key=l=>legMatchKey(l)||JSON.stringify(l);
    const oldL=legsOf(a,p,dir),newL=legsOf(b,p,dir);
    const oldM=new Map(oldL.map(l=>[key(l),l])),newM=new Map(newL.map(l=>[key(l),l]));
    newM.forEach((l,k)=>{
      if(!oldM.has(k)) add(`${legDesc(l)} hinzugefügt|${dirLabel}`,p);
      else if(!sameData(oldM.get(k),l)){
        const o=oldM.get(k).data||{},n=l.data||{};
        const t=[];
        if((o.date||'')!==(n.date||'')) t.push('Datum '+(n.date?fmtDShort(n.date):'—'));
        if((o.dep||'')!==(n.dep||'')) t.push(`ab ${n.dep||'—'}`);
        if((o.arr||'')!==(n.arr||'')) t.push(`an ${n.arr||'—'}`);
        add(`${legDesc(l)} geändert${t.length?': '+t.join(', '):''}|${dirLabel}`,p);
      }
    });
    oldM.forEach((l,k)=>{if(!newM.has(k)) add(`${legDesc(l)} entfernt|${dirLabel}`,p);});
  }));
  return [...out.entries()].map(([k,set])=>{
    const [text,dirLabel]=k.split('|');
    const who=set.size===2?'beide':personLabel([...set][0]);
    return `${text} (${who}, ${dirLabel})`;
  });
}
function rangeText(ev){
  if(ev.multiday) return `${fmtDShort(ev.dateFrom)} – ${fmtDShort(ev.dateTo)}`;
  return ev.date?fmtDShort(ev.date):'—';
}
function timeText(ev){
  if(ev.multiday) return '';
  if(ev.allday) return 'ganztägig';
  return ev.time?ev.time+(ev.timeEnd?'–'+ev.timeEnd:''):'—';
}
function allTodos(ev){
  const out=[];
  (ev.todos||[]).forEach(t=>out.push(t));
  (ev.subevents||[]).forEach(s=>(s.todos||[]).forEach(t=>out.push(t)));
  return out;
}
function subKeyList(list){
  const seen={};
  return (list||[]).map(s=>{
    const base=(s.title||'').trim().toLowerCase()||'—';
    seen[base]=(seen[base]||0)+1;
    return [base+'#'+seen[base],s];
  });
}
function buildChangeLines(a,b,rsvpCtx){
  const L=[];
  if(a.title!==b.title) L.push(`Titel: „${a.title}" → „${b.title}"`);
  if((a.owner||'gemeinsam')!==(b.owner||'gemeinsam')) L.push(`Für wen: ${OL[a.owner||'gemeinsam']} → ${OL[b.owner||'gemeinsam']}`);
  // Status je Person; gleiche Änderung bei beiden → eine Zeile
  const ps=[...new Set([...participants(a),...participants(b)])].filter(p=>participants(b).includes(p));
  const diffLine=(label,getA,getB,names)=>{
    const ch=ps.filter(p=>getA(p)!==getB(p));
    if(!ch.length) return;
    const sameAll=ch.length===ps.length&&ps.length>1&&new Set(ch.map(p=>getA(p)+'>'+getB(p))).size===1;
    if(sameAll||ps.length===1) L.push(`${label}: ${names[getA(ch[0])]} → ${names[getB(ch[0])]}`);
    else ch.forEach(p=>L.push(`${label} ${personLabel(p)}: ${names[getA(p)]} → ${names[getB(p)]}`));
  };
  diffLine('Status',p=>statusOf(a,p),p=>statusOf(b,p),STL);
  if(!!a.hasRsvp!==!!b.hasRsvp) L.push(b.hasRsvp?'RSVP: Rückmeldung an Gastgeber erforderlich':'RSVP: keine Rückmeldung erforderlich');
  if((a.rsvpDeadline||'')!==(b.rsvpDeadline||'')&&b.hasRsvp) L.push(`RSVP-Frist: ${a.rsvpDeadline?fmtDShort(a.rsvpDeadline):'—'} → ${b.rsvpDeadline?fmtDShort(b.rsvpDeadline):'—'}`);
  if(rsvpCtx) L.push(rsvpCtx.answered?'RSVP: Rückmeldung an Gastgeber gesendet':'RSVP: Rückmeldung noch nicht gesendet – To-do angelegt');
  // Zeitraum und Uhrzeit
  if(rangeText(a)!==rangeText(b)) L.push(`${b.multiday?'Zeitraum':'Datum'}: ${rangeText(a)} → ${rangeText(b)}`);
  if(!b.multiday&&!a.multiday&&timeText(a)!==timeText(b)) L.push(`Uhrzeit: ${timeText(a)} → ${timeText(b)}`);
  if(!sameData(a.personDates||{},b.personDates||{})) L.push('Datum: An-/Abreise je Person geändert');
  if((a.location||'')!==(b.location||'')) L.push(b.location?`Ort: ${b.location.split(',')[0]}`:'Ort entfernt');
  if((a.dresscode||'')!==(b.dresscode||'')) L.push(b.dresscode?`Dresscode: ${b.dresscode}`:'Dresscode entfernt');
  transportChanges(a,b).forEach(t=>L.push(t));
  // Sub-Events: über den Titel zugeordnet
  const sa=new Map(subKeyList(a.subevents)),sb2=new Map(subKeyList(b.subevents));
  const strip=s=>JSON.stringify(['title','date','time','timeEnd','location','note'].map(k=>s[k]||''));
  sb2.forEach((s,k)=>{
    const t=s.title||'Sub-Event';
    if(!sa.has(k)){L.push(`Sub-Event „${t}" hinzugefügt${s.date?' ('+fmtDShort(s.date)+(s.time?', '+s.time:'')+')':''}`);return;}
    const o=sa.get(k);
    if(strip(o)!==strip(s)) L.push(`Sub-Event „${t}" geändert`);
    if((o.dresscode||'')!==(s.dresscode||'')) L.push(s.dresscode?`Dresscode „${t}": ${s.dresscode}`:`Dresscode „${t}" entfernt`);
    const off=PERSONS.filter(p=>!subDeclined(o,p)&&subDeclined(s,p)),on=PERSONS.filter(p=>subDeclined(o,p)&&!subDeclined(s,p));
    if(off.length) L.push(`Teilzusage: „${t}" abgesagt (${off.map(personLabel).join(', ')})`);
    if(on.length) L.push(`Teilzusage: „${t}" wieder zugesagt (${on.map(personLabel).join(', ')})`);
  });
  sa.forEach((s,k)=>{if(!sb2.has(k)) L.push(`Sub-Event „${s.title||'Sub-Event'}" entfernt`);});
  // To-dos über ihre Kennung
  const ta=new Map(allTodos(a).map(t=>[t.id,t])),tb=new Map(allTodos(b).map(t=>[t.id,t]));
  tb.forEach((t,id)=>{
    const o=ta.get(id);
    if(!o) L.push(`To-do hinzugefügt: „${t.text}"`);
    else if(!!o.done!==!!t.done) L.push(`To-do ${t.done?'erledigt':'wieder geöffnet'}: „${t.text}"`);
    else if(o.text!==t.text||(o.dueDate||'')!==(t.dueDate||'')||(o.owner||'')!==(t.owner||'')) L.push(`To-do geändert: „${t.text}"`);
  });
  ta.forEach((t,id)=>{if(!tb.has(id)) L.push(`To-do entfernt: „${t.text}"`);});
  // Unterkünfte über den Namen
  const ak=list=>new Map((list||[]).map((x,i)=>[(x.name||'').trim().toLowerCase()||('#'+i),x]));
  const aa=ak(a.accommodations),ab=ak(b.accommodations);
  ab.forEach((x,k)=>{
    if(!aa.has(k)) L.push(`Unterkunft „${x.name||'Unterkunft'}" hinzugefügt`);
    else if(!sameData({...aa.get(k),lat:'',lon:''},{...x,lat:'',lon:''})){
      const o=aa.get(k);
      const t=[];
      if((o.cinDate||'')!==(x.cinDate||'')||(o.cinTime||'')!==(x.cinTime||'')) t.push('Check-in');
      if((o.coutDate||'')!==(x.coutDate||'')||(o.coutTime||'')!==(x.coutTime||'')) t.push('Check-out');
      L.push(`Unterkunft „${x.name||'Unterkunft'}" geändert${t.length?': '+t.join(', '):''}`);
    }
  });
  aa.forEach((x,k)=>{if(!ab.has(k)) L.push(`Unterkunft „${x.name||'Unterkunft'}" entfernt`);});
  if((a.notes||'')!==(b.notes||'')) L.push('Notizen geändert');
  const attKey=x=>x.path||x.name||'';
  const atA=new Set((a.attachments||[]).map(attKey)),atB=new Set((b.attachments||[]).map(attKey));
  (b.attachments||[]).forEach(x=>{if(!atA.has(attKey(x))) L.push(`Anhang hinzugefügt: ${x.name||'Datei'}`);});
  (a.attachments||[]).forEach(x=>{if(!atB.has(attKey(x))) L.push(`Anhang entfernt: ${x.name||'Datei'}`);});
  if(!sameData(a.expenses||[],b.expenses||[])) L.push('Kosten geändert');
  return L;
}

// DELETE
let _pendingDeleteId=null,_pendingConfirm=null;
// Derselbe Dialog auch für andere Bestätigungen als das Löschen
function askConfirm(title,sub,okLabel,fn){
  _pendingDeleteId=null;
  _pendingConfirm=fn;
  document.getElementById('confirmDialogTitle').textContent=title;
  document.getElementById('confirmDialogSub').textContent=sub;
  const ok=document.getElementById('confirmDialogOk');
  if(ok){ok.textContent=okLabel||'OK';ok.className='btn-primary';}
  document.getElementById('confirmOverlay').classList.add('open');
}
function delEvent(id){
  const ev=events.find(e=>e.id===id);if(!ev)return;
  _pendingDeleteId=id;
  _pendingConfirm=null;
  document.getElementById('confirmDialogTitle').textContent=`„${ev.title}" löschen?`;
  document.getElementById('confirmDialogSub').textContent='Diese Aktion kann nicht rückgängig gemacht werden.';
  const ok=document.getElementById('confirmDialogOk');
  if(ok){ok.textContent='Löschen';ok.className='btn-danger';}
  document.getElementById('confirmOverlay').classList.add('open');
}
async function confirmDialogOk(){
  const id=_pendingDeleteId, fn=_pendingConfirm;  // save before closing clears it
  closeConfirmDialog();
  if(fn){fn();return;}
  if(!id)return;
  if(!syncGuard()) return;
  const ev=events.find(e=>e.id===id);
  const delTitle=ev?ev.title:'';
  const delDate=ev?(ev.multiday?fmtD(ev.dateFrom):fmtD(ev.date)):'';
  events=events.filter(e=>e.id!==id);
  closeModal('eventModal');closeModal('previewModal');
  saveData();
  if(!await persistEventDeleted(id)){await reloadFromSupabase();return;}
  logActivity('delete',delTitle,`Termin gelöscht · ${delDate}`);
  showToast('Termin gelöscht');
}
function closeConfirmDialog(){
  document.getElementById('confirmOverlay').classList.remove('open');
  _pendingDeleteId=null;
  _pendingConfirm=null;
}

// PREVIEW
// Termindetails: am Handy als Overlay, am Desktop in der Detailspalte rechts
function openPreview(id){
  pvId=id;const ev=events.find(e=>e.id===id);if(!ev)return;
  if(isWide()){showEventInPane(id);return;}
  document.getElementById('pvTitle').textContent=ev.title;
  document.getElementById('pvBody').innerHTML=previewBodyHtml(ev);
  hydrateAttachmentImages();
  const hasMap=eventHasMapData(ev);
  const pvMapBtn=document.getElementById('pvMapBtn');
  if(pvMapBtn){pvMapBtn.style.display=hasMap?'':'none';if(hasMap)pvMapBtn.dataset.evId=id;}
  document.getElementById('previewModal').classList.add('open');
}
function previewBodyHtml(ev){
  const id=ev.id;
  const ds=ev.multiday?`${fmtD(ev.dateFrom)} – ${fmtD(ev.dateTo)}`:fmtD(ev.date);
  const ts=(!ev.allday&&ev.time)?ev.time+' Uhr':'Ganztägig';
  const ownerColors={'toja':'var(--toja-color)','johann':'var(--johann-color)','beide':'var(--purple)'};
  const ownerLabels={'toja':'Toja','johann':'Johann','beide':'Beide'};

  const pvStatusBadge=statusBadgesHtml(ev);
  // RSVP: Frist und wer noch antworten muss
  let rsvpVal='';
  if(ev.hasRsvp){
    const open=rsvpOpenPersons(ev);
    const parts=[];
    if(ev.rsvpDeadline){
      const days=daysUntil(ev.rsvpDeadline);
      parts.push(`bis ${fmtD(ev.rsvpDeadline)}`+(open.length?` · <span class="${rsvpUrgency(days)}" style="font-weight:700">${rsvpDueText(days)}</span>`:''));
    }
    parts.push(open.length
      ?'offen'+(participants(ev).length>1&&open.length<participants(ev).length?' ('+open.map(personLabel).join(', ')+')':'')
      :'erledigt');
    rsvpVal=parts.join(' · ');
  }
  let html=`<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
    ${pvStatusBadge}
    <span class="badge ${OC[ev.owner||'gemeinsam']}">${OL[ev.owner||'gemeinsam']}</span>
  </div>
  <div style="background:var(--surface2);border:1px solid var(--border);border-radius:6px;padding:10px;margin-bottom:10px">
    <div class="pv-grid">
      <div class="pv-row${ev.multiday?' full':''}"><div class="pv-label">Datum</div><div class="pv-val">${ds}</div></div>
      ${hasPersonDates(ev)?`<div class="pv-row full"><div class="pv-label">Anwesenheit</div><div class="pv-val">${personDatesHtml(ev)}</div></div>`:''}
      ${!ev.multiday?`<div class="pv-row"><div class="pv-label">Uhrzeit</div><div class="pv-val">${(!ev.allday&&ev.time&&ev.timeEnd)?ev.time+'–'+ev.timeEnd+' Uhr':ts}</div></div>`:''}
      ${ev.location?`<div class="pv-row full"><div class="pv-label">Ort</div><div class="pv-val">${navLink(ev.location,'','wrap')}</div></div>`:''}
      ${ev.dresscode?`<div class="pv-row"><div class="pv-label">Dresscode</div><div class="pv-val"><span class="dress-tag" style="margin-left:0">${esc(ev.dresscode)}</span></div></div>`:''}
      ${rsvpVal?`<div class="pv-row full"><div class="pv-label">RSVP</div><div class="pv-val">${rsvpVal}</div></div>`:''}
    </div>
    ${ev.notes?`<div class="pv-divider"></div><div class="pv-row"><div class="pv-label">Notizen</div><div class="pv-val pv-notes-html ql-editor" style="font-size:0.84rem;padding:0;min-height:0">${sanitizeNotes(ev.notes)}</div></div>`:''}
  </div>`;

  if(ev.todos&&ev.todos.length){
    html+=`<div class="pv-block" style="margin-bottom:8px"><div class="pv-block-title">To-dos</div>`+
      ev.todos.map(t=>`<div class="pv-todo-row ${t.done?'done':''}">
        <div style="width:14px;height:14px;border-radius:2px;border:1.5px solid ${t.done?'var(--blue)':'var(--border2)'};background:${t.done?'var(--blue)':'#fff'};display:flex;align-items:center;justify-content:center;font-size:0.6rem;color:#fff;flex-shrink:0">${t.done?'✓':''}</div>
        <span style="flex:1">${esc(t.text)}</span>
        <span style="font-size:0.68rem;color:${ownerColors[t.owner||'beide']};font-weight:700">${ownerLabels[t.owner||'beide']}</span>
      </div>`).join('')+`</div>`;
  }

  const pvExps=FEATURE_KOSTEN?eventExpenses(ev).filter(x=>expCents(x)):[];
  if(pvExps.length){
    const openExps=pvExps.filter(x=>!x.settledAt);
    const bal=sumBalance(openExps);
    html+=`<div class="pv-block" style="margin-bottom:8px"><div class="pv-block-title">Kosten</div>`+
      pvExps.map(x=>`<div class="exp-row">
        <div class="exp-row-main">
          <div>${esc(x.desc)||'—'}</div>
          <div class="exp-row-meta">verauslagt: <span style="color:var(--${x.paidBy}-color);font-weight:700">${personLabel(x.paidBy)}</span> · getragen: ${BEARER_LABEL[x.bearer||'beide']}${x.settledAt?' · abgerechnet':''}</div>
        </div>
        <span class="exp-row-amount">${fmtEur(expCents(x))}</span>
      </div>`).join('')+
      `<div class="exp-row" style="border-top:1px solid var(--border);margin-top:5px;padding-top:5px">
        <span style="font-weight:700">Gesamt</span><span class="exp-row-amount">${fmtEur(sumTotal(pvExps))}</span>
      </div>
      <div class="exp-row"><span class="${balanceClass(bal)}" style="font-weight:700">${openExps.length?balanceText(bal):'Alles abgerechnet'}</span></div>
    </div>`;
  }

  // ── ABLAUF ───────────────────────────────────────────────────────────
  // Eine Zeitleiste statt getrennter Blöcke für Transport, Unterkunft und
  // Sub-Events: Die Einträge stehen in der Reihenfolge, in der sie
  // stattfinden, bei mehrtägigen Terminen nach Tagen gruppiert.
  const tl=buildEventTimeline(ev);
  if(tl.count){
    const tlWhoColor={beide:'var(--purple)',toja:'var(--toja-color)',johann:'var(--johann-color)'};
    const tlWhoLabel={beide:'Beide',toja:'Toja',johann:'Johann'};
    const legTypeLabel={flug:'Flug',zug:'Zug',auto:'Auto',sonstiges:'Sonstiges'};

    // Zeitleisten-Zeile: links die Uhrzeit, rechts der Eintrag.
    const tlRow=(kindCls,timeText,title,meta,extra)=>
      `<div class="pv-tl-row ${kindCls}">
        <div class="pv-tl-time">${timeText?esc(timeText):''}</div>
        <div class="pv-tl-body">
          <div class="pv-tl-title">${title}</div>
          ${meta?`<div class="pv-tl-meta">${meta}</div>`:''}
          ${extra||''}
        </div>
      </div>`;

    const legTitle=leg=>{
      const d=leg.data||{};
      if(leg.type==='flug'||leg.type==='zug'){
        const route=d.from&&d.to?`${navLink(d.from,d.from)} → ${navLink(d.to,d.to)}`:'';
        return [esc(d.num)||legTypeLabel[leg.type],route].filter(Boolean).join(' · ');
      }
      return esc(leg.note)||legTypeLabel[leg.type]||'Transport';
    };
    const legMeta=(leg,who,dir,i_time)=>{
      const d=leg.data||{};
      const parts=[`<span style="font-weight:700;color:${tlWhoColor[who]}">${tlWhoLabel[who]}</span>`,
                   dir==='an'?'Anreise':'Abreise'];
      if(d.arr) parts.push('an '+esc(d.arr));
      if(leg.type==='auto'&&leg.eta&&!i_time) parts.push('ETA '+esc(leg.eta));
      if(leg.type!=='auto'&&leg.type!=='sonstiges'&&leg.note) parts.push(esc(leg.note));
      return parts.join(' · ');
    };
    const accomExtra=a=>{
      const sl=safeUrl(a.link);
      return [a.addr?`<div class="pv-tl-line">${navLink(a.addr)}</div>`:'',
        a.ref?`<div class="pv-tl-line">Buchungsreferenz: <span style="font-family:monospace;color:var(--text)">${esc(a.ref)}</span></div>`:'',
        sl?`<div class="pv-tl-line"><a href="${sl}" target="_blank" rel="noopener noreferrer" style="color:var(--blue)">🔗 Buchungslink</a></div>`:'',
        a.notes?`<div class="pv-tl-line">${esc(a.notes)}</div>`:''].filter(Boolean).join('');
    };
    const subExtra=sub=>!(sub.todos&&sub.todos.length)?'':
      `<div class="pv-tl-line">`+sub.todos.map(t=>`<div class="pv-tl-todo${t.done?' done':''}">
        <span>${t.done?'✓':'○'}</span><span>${esc(t.text)}</span>
        <span style="color:${ownerColors[t.owner||'beide']};font-weight:700">${ownerLabels[t.owner||'beide']}</span>
      </div>`).join('')+`</div>`;

    const itemHtml=i=>{
      if(i.kind==='an'||i.kind==='ab')
        return tlRow('tl-'+i.kind,i.time,legTitle(i.leg),legMeta(i.leg,i.who,i.dir,i.time),'');
      if(i.kind==='checkin'||i.kind==='accom')
        return tlRow('tl-accom',i.time,
          `${i.kind==='checkin'?'Check-in':'Unterkunft'} · ${esc(i.accom.name)||'—'}`,
          i.accom.coutDate?'bis '+fmtD(i.accom.coutDate)+(i.accom.coutTime?', '+esc(i.accom.coutTime):''):'',
          accomExtra(i.accom));
      if(i.kind==='checkout')
        return tlRow('tl-accom',i.time,`Check-out · ${esc(i.accom.name)||'—'}`,'','');
      const sub=i.sub;
      const dc=effectiveDress(ev,sub);
      // Abgesagt: für alle Teilnehmer ausgegraut; für einzelne nur vermerkt
      const declAll=subDeclinedForAll(ev,sub)||fullyDeclined(ev);
      const declWho=activeParticipants(ev).filter(p=>subDeclined(sub,p));
      const meta=[sub.timeEnd?'bis '+esc(sub.timeEnd):'',sub.location?navLink(sub.location):'',
        declAll?'<span style="font-weight:700">abgesagt</span>':declWho.length?`<span style="font-weight:700">ohne ${declWho.map(personLabel).join(', ')}</span>`:''].filter(Boolean).join(' · ');
      const dressHtml=dc&&!declAll?`<div class="pv-tl-line"><span class="dress-tag" style="margin-left:0">${esc(dc)}</span></div>`:'';
      return tlRow('tl-sub'+(declAll?' tl-declined':''),i.time,esc(sub.title)||'—',meta,dressHtml+subExtra(sub));
    };

    // Tagesüberschriften nur, wenn der Termin mehrere Tage berührt.
    const multiDay=tl.days.length>1;
    html+=`<div class="pv-block" style="margin-bottom:8px"><div class="pv-block-title">Ablauf</div><div class="pv-tl">`;
    tl.days.forEach(day=>{
      if(multiDay) html+=`<div class="pv-tl-day">${fmtD(day.date)}</div>`;
      html+=day.items.map(itemHtml).join('');
    });
    if(tl.undated.length){
      html+=`<div class="pv-tl-day">Ohne Datum</div>`+tl.undated.map(itemHtml).join('');
    }
    html+=`</div></div>`;
  }

  if(ev.attachments&&ev.attachments.length){
    html+=`<div class="pv-block"><div class="pv-block-title">Anhänge</div><div style="display:flex;flex-wrap:wrap;gap:6px">`+
      ev.attachments.map((a,i)=>a.type&&a.type.startsWith('image/')?
        attImgTag(a,`class="pv-att" data-action="openAttPreview" data-ev-id="${id}" data-att-idx="${i}" style="width:60px;height:60px;object-fit:cover;border-radius:4px;border:1px solid var(--border)" title="${esc(a.name||'')}"`)
        :`<div class="pv-att" data-action="openAttPreview" data-ev-id="${id}" data-att-idx="${i}" style="width:60px;height:60px;background:var(--surface3);border:1px solid var(--border);border-radius:4px;display:flex;flex-direction:column;align-items:center;justify-content:center;font-size:1.3rem" title="${esc(a.name||'')}">📄<span style="font-size:0.5rem;color:var(--text2);max-width:54px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 3px">${esc(a.name||'')}</span></div>`
      ).join('')+`</div></div>`;
  }

  return html;
}
function editFromPv(){closeModal('previewModal');openModal(pvId);}
function openEventMapFromPv(id){closeModal('previewModal');openEventMap(id||pvId);}
function exportFromPv(){}  // export removed

// EXPORT



function buildSubIcs(parent,s){
  const stamp=nowTs();
  const uid=`sub-${parent.uid}-${(s.title||'').replace(/\s/g,'')}-${s.date||''}`;
  let ics=`BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Nous//Nous//DE\r\nCALSCALE:GREGORIAN\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:${stamp}\r\nSEQUENCE:0\r\n`;
  if(!s.time){ics+=`DTSTART;VALUE=DATE:${(s.date||'').replace(/-/g,'')}\r\nDTEND;VALUE=DATE:${(s.date||'').replace(/-/g,'')}\r\n`;}
  else{ics+=`DTSTART:${icsTs(s.date,s.time,false)}\r\n`;ics+=`DTEND:${icsTs(s.date,s.timeEnd||s.time,false)}\r\n`;}
  let desc=s.note||'';
  if(s.todos&&s.todos.length){const open=s.todos.filter(t=>!t.done);if(open.length)desc+=(desc?'\\n\\n':'')+'To-dos: '+open.map(t=>t.text).join(', ');}
  ics+=`SUMMARY:${s.title||'Subevent'} (${parent.title})\r\n`;
  if(s.location)ics+=`LOCATION:${s.location}\r\n`;
  if(desc)ics+=`DESCRIPTION:${desc}\r\n`;
  ics+=`END:VEVENT\r\nEND:VCALENDAR`;return ics;
}


function showToast(msg,action){
  const ex=document.querySelector('.toast');if(ex)ex.remove();
  const t=document.createElement('div');t.className='toast';t.textContent=msg;
  if(action){
    const b=document.createElement('button');
    b.type='button';b.className='toast-action';b.textContent=action.label;
    b.addEventListener('click',()=>{t.remove();action.fn();});
    t.appendChild(b);
  }
  document.body.appendChild(t);setTimeout(()=>t.remove(),action?6000:2800);
}

// ── UNIFIED EVENT DELEGATION ──────────────────────────────────────────────
// Replaces all inline onclick/onchange/oninput/onkeydown attributes.
// For static elements: data-action on the element itself.
// For dynamic elements (renderCard, addLeg, etc.): data-action on generated markup.
document.addEventListener('click', e=>{
  const t=e.target.closest('[data-action]');
  if(!t) return;
  const a=t.dataset.action;
  switch(a){
    // Auth / header
    case 'signIn': signIn(); break;
    case 'toggleHamburger': toggleHamburger(e); break;
    case 'toggleUserMenu': toggleUserMenu(e); break;
    case 'openMenuView': openMenuView(t.dataset.tab); break;
    case 'openNewModal': openModal();closeHamburger(); break;
    case 'openPwModal': openPwModal(false);closeUserMenu(); break;
    case 'forgotPassword': forgotPassword(); break;
    case 'signOut': signOut(); break;
    // Tabs
    case 'switchTab': switchTab(t.dataset.tab,t); break;
    // Filter und Suche
    case 'toggleFdd': toggleFdd(t.dataset.dd,e); break;
    case 'pickFilter': pickFilter(t.dataset.group,t.dataset.val,e); break;
    case 'resetFilters': resetFilters(); break;
    case 'clearSearch': clearSearch(); break;
    case 'openSearch': e.stopPropagation(); openSearch(); break;
    // Banners / nav
    case 'datesFromTransport': datesFromTransport(t.dataset.person); break;
    case 'addExpense': addExpense(); break;
    case 'removeExpense': removeExpense(t.dataset.target); break;
    case 'openExpenseModal': e.stopPropagation(); openExpenseModal(t.dataset.evId); closeHamburger(); break;
    case 'saveQuickExpense': saveQuickExpense(); break;
    case 'openPaymentModal': openPaymentModal(); break;
    case 'savePayment': savePayment(); break;
    case 'askDeletePayment': askDeletePayment(t.dataset.payId); break;
    case 'setKostenScope': setKostenScope(t.dataset.scope); break;
    case 'dismissConflictBanner': dismissConflictBanner(); break;
    case 'dismissConflict': e.stopPropagation(); dismissConflict(t.dataset.key); break;
    case 'calPrev': calPrev(); break;
    case 'calNext': calNext(); break;
    case 'calToday': calToday(); break;
    case 'copyStatusToOther':{
      const src=t.dataset.source,dst=src==='toja'?'johann':'toja';
      const a=document.getElementById('f_status_'+src),b=document.getElementById('f_status_'+dst);
      if(a&&b){b.value=a.value;b.dataset.touched='1';}
      syncStatusUi();
      break;
    }
    // Status / RSVP
    case 'setRsvp': applyRsvpChoice(t.dataset.val); break;
    case 'toggleSubDecline': toggleSubDecline(t); break;
    case 'rsvpAnswer': case 'rsvpScope': rsvpDialogAction(a,t); break;
    case 'rsvpCancel': closeRsvpDialog(false); break;
    case 'rsvpConfirm': rsvpConfirm(); break;
    case 'opFill': e.stopPropagation(); openModalAt(t.dataset.evId,t.dataset.kind,(t.dataset.persons||'').split(',').filter(Boolean)); break;
    case 'checkDone': markCheckDone(t.dataset.evId,t.dataset.kind,(t.dataset.persons||'').split(',').filter(Boolean)); break;
    case 'opToggleTodo': e.stopPropagation(); opToggleTodo(t.dataset.evId,t.dataset.todoId); break;
    case 'setOpScope': setOpScope(t.dataset.val); break;
    case 'openConflictDay': openConflictDay(t.dataset.date); break;
    case 'paneBack': paneBack(); break;
    case 'markRsvpSent': setRsvpSent(t.dataset.evId,(t.dataset.persons||'').split(',').filter(Boolean),true); break;
    case 'quickRsvp': quickRsvp(t.dataset.evId,(t.dataset.persons||'').split(',').filter(Boolean),t.dataset.val); break;
    case 'setCalMode': setCalMode(t.dataset.mode); break;
    // Modals
    case 'closeModal': closeModal(t.dataset.modal); break;
    case 'closeMapModal': closeModal('mapModal');if(mapInstance){mapInstance.remove();mapInstance=null;} break;
    case 'saveEvent': saveEvent(); break;
    case 'editFromPv': editFromPv(); break;
    case 'openEventMapFromPv': openEventMapFromPv(t.dataset.evId); break;
    case 'changePassword': changePassword(); break;
    // Confirm dialog
    case 'closeConfirmDialog': closeConfirmDialog(); break;
    case 'confirmDialogOk': confirmDialogOk(); break;
    // Nav picker
    case 'closeNavPicker': closeNavPicker(); break;
    case 'stopProp': e.stopPropagation(); break;
    case 'navPickerOpen': navPickerOpen(t.dataset.app); break;
    case 'openNav': openNav(t.dataset.addr,e); break;
    // Form sections
    case 'toggleModalSection': toggleModalSection(t); break;
    case 'toggleSection': e.stopPropagation(); toggleSection(t); break;
    // Form dynamic buttons
    case 'addTodo': addTodo(t.dataset.target); break;
    case 'addSub': addSub(); break;
    case 'addAccom': addAccom(); break;
    case 'addLeg': addLeg(t.dataset.person,t.dataset.dir); break;
    case 'copyDirLegs': copyDirLegs(t.dataset.toPerson,t.dataset.toDir,t.dataset.fromPerson,t.dataset.fromDir); break;
    // Todo interactions
    case 'toggleTodoCard':
      e.stopPropagation();
      toggleTodo(t.dataset.evId,t.dataset.todoId);
      break;
    case 'toggleTodoCb': toggleTodoCb(t.dataset.id); break;
    // Card interactions
    case 'toggleSel': e.stopPropagation(); toggleSel(t.dataset.evId); break;
    case 'toggleCardMenu': toggleCardMenu(t.dataset.evId,e); break;
    case 'openPreview': openPreview(t.dataset.evId); break;
    case 'openModal': e.stopPropagation(); openModal(t.dataset.evId); break;
    case 'openEventMap': openEventMap(t.dataset.evId); break;
    case 'delEvent': delEvent(t.dataset.evId); break;
    // Calendar
    case 'showCalDay': showCalDay(t.dataset.day); break;
    // Einladungen (Offene Punkte)
    case 'acceptInvite': acceptInvite(t.dataset.evId); break;
    case 'declineInvite': declineInvite(t.dataset.evId); break;
    // Remove-self
    case 'removeSelf': document.getElementById(t.dataset.target)?.remove(); break;
    // Leg remove
    case 'removeLeg':
      document.getElementById('leg_block_'+t.dataset.lid)?.remove();
      renumberLegs(document.getElementById('legs_'+t.dataset.person+'_'+t.dataset.dir));
      break;
    // Flight lookup
    case 'lookupFlightLeg': lookupFlightLeg(t.dataset.lid); break;
    // Attachment remove
    case 'removeAtt':
      pendingAtt.splice(parseInt(t.dataset.idx),1);
      renderAttList();
      break;
    // Attachment preview (lightbox)
    case 'openAttPreview': openAttPreview(t.dataset.evId,t.dataset.attIdx); break;
    case 'closeAttPreview': closeAttPreview(); break;
  }
});

document.addEventListener('change', e=>{
  const t=e.target.closest('[data-action]');
  if(!t) return;
  const a=t.dataset.action;
  if(a==='toggleLegType') toggleLegType(t.dataset.lid);
  else if(a==='updateTodoOwnerStyle') updateTodoOwnerStyle(t);
  else if(a==='updateExpStyle') updateExpStyle(t);
  else if(a==='syncQuickBearer') syncQuickBearer();
  else if(a==='markQuickBearerTouched') markQuickBearerTouched();
  else if(a==='togglePerPersonDates') togglePerPersonDates();
  else if(a==='syncSplitDates') syncSplitDates();
  else if(a==='replyChanged'){t.dataset.touched='1';syncStatusUi();}
  else if(a==='rsvpCheck') rsvpCheckChanged(t);
});

document.addEventListener('input', e=>{
  if(e.target.closest('#expensesContainer')) updateExpensesSummary();
  const t=e.target.closest('[data-action]');
  if(!t) return;
  if(t.dataset.action==='addrSearchInput')
    addrSearch(t,t.dataset.dd,t.dataset.lat,t.dataset.lon);
});

document.addEventListener('keydown', e=>{
  const t=e.target.closest('[data-action]');
  if(!t) return;
  if(t.dataset.action==='flightKeydown'&&e.key==='Enter')
    lookupFlightLeg(t.dataset.lid);
  // Anklickbare Update-Einträge auch per Tastatur öffnen
  if(t.dataset.action==='openPreview'&&t.getAttribute('role')==='button'&&(e.key==='Enter'||e.key===' ')){
    e.preventDefault();
    openPreview(t.dataset.evId);
  }
});

// Suche per Tastatur: „/“ oder Strg/⌘+K (nicht beim Tippen in Feldern)
document.addEventListener('keydown',e=>{
  const k=e.key;
  const typing=e.target.closest('input,textarea,select,[contenteditable="true"],.ql-editor');
  const modalOpen=document.querySelector('.modal-overlay.open,.confirm-overlay.open');
  if(((k==='k'||k==='K')&&(e.metaKey||e.ctrlKey))||(k==='/'&&!typing&&!e.metaKey&&!e.ctrlKey&&!e.altKey)){
    if(modalOpen||!document.getElementById('app').classList.contains('visible')) return;
    e.preventDefault();openSearch();
  }
  if(k==='Escape'&&openFdd) closeFdd();
});

// Ausgeblendete Funktionen abschalten, sobald das Markup steht.
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',applyFeatureFlags);
else applyFeatureFlags();

// ── SERVICE WORKER ──
// Stand bisher als Inline-Skript in index.html und wurde dort von der CSP
// blockiert — die automatische Aktualisierung lief deshalb nie an.
if('serviceWorker' in navigator){
  window.addEventListener('load',()=>{
    navigator.serviceWorker.register('/sw.js').then(reg=>{
      document.addEventListener('visibilitychange',()=>{
        if(!document.hidden) reg.update();
      });
      reg.addEventListener('updatefound',()=>{
        const sw=reg.installing;
        if(!sw) return;
        sw.addEventListener('statechange',()=>{
          // Neue Version aktiv: neu laden, damit beide Geräte denselben Code fahren.
          if(sw.state==='installed'&&navigator.serviceWorker.controller) window.location.reload();
        });
      });
    }).catch(e=>console.warn('[nous] Service Worker nicht registriert',e));
  });
}
