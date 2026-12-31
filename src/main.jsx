import {definition,maxSteps} from '../lib/workflow-definition.mjs';
import Dialog from './Dialog.jsx';
import RunBoard from './RunBoard.jsx';
import OwnedWorkflows from './OwnedWorkflows.jsx';
import DeviceConnection from './DeviceConnection.jsx';
import {createHubStartIntents} from './hub-start-intents.mjs';
import {startVisiblePolling} from '../lib/visible-polling.mjs';
import {useSharedSignIn} from "../shared/sso/useSharedSignIn.jsx";
import { LoginPanel, EmailSignIn, EthereumSignIn } from "./shared/login/LoginPanel.jsx";
import React,{useState,useEffect,useRef} from 'react';import {createRoot} from 'react-dom/client';
import {productLinks} from './product-links.mjs';
import {LayoutGrid,ChevronDown,Workflow,ShieldCheck,Globe,Activity,Plus,Search,ChevronRight,ArrowUpRight,Play,Pause,Users,Bot,X,Check,ExternalLink,Trash2,RefreshCw,Wallet,Download,Layers,Link,Clock,LogOut,AlertCircle} from 'lucide-react';
import {createSiweMessage} from 'viem/siwe';import {siteUrl,sites} from '../lib/sites.mjs';import './style.css';
async function api(path,body,readHeaders={}){const r=await fetch('/api/'+path,{cache:'no-store',method:body===undefined?'GET':'POST',headers:body===undefined?readHeaders:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const data=await r.json();if(!r.ok)throw Object.assign(Error(data.error||'Unable to complete request.'),{status:r.status,roles:data.roles,issues:data.issues,path});return data;}
const short=a=>a.slice(0,6)+'…'+a.slice(-4);
function save(name,data){const u=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=u;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);}
const Badge=({kind,children})=><span className={'badge '+(kind||'')}>{children}</span>;
function ProductSwitcher() {
  const disclosure = useRef(null);
  useEffect(() => {
    const details = disclosure.current;
    function closeOutside(event) {
      // Only the compact sidebar overlays content. Collapsing the inline
      // list on pointerdown would move the next link before its click.
      if (details.open && !details.contains(event.target) && matchMedia('(max-width:900px)').matches) {
        details.open = false;
      }
    }
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, []);

  function closeOnEscape(event) {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary').focus();
    }
  }

  return (
    <details className="product-switcher" ref={disclosure} onKeyDown={closeOnEscape}>
      <summary>
        <LayoutGrid size={19} aria-hidden="true" />
        Bittrees <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <nav aria-label="Bittrees products">
        {productLinks('workflows').map(({ id, label, url, current }) =>
          current ? (
            <span key={id} aria-current="page">{label} <Check size={16} aria-hidden="true" /></span>
          ) : (
            <a key={id} href={url} target="_blank" rel="noreferrer">
              {label} <ArrowUpRight size={16} aria-hidden="true" />
            </a>
          )
        )}
      </nav>
    </details>
  );
}

const workflowTabs = [['all','All workflows',Workflow],['automated','Automated',Bot],['human','Human managed',Users]];
function WorkflowTabs({type, setType, items, children}) {
  function navigate(event, index) {
    const last = workflowTabs.length - 1;
    const next = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0,
      End: last
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const [id] = workflowTabs[next];
    setType(id);
    document.getElementById('tab-' + id).focus();
  }
  return <section className="registry">
    <div className="registry-tabs" role="tablist" aria-label="Workflow execution type">
      {workflowTabs.map(([id,label,Icon], index) =>
        <button key={id} id={'tab-' + id} role="tab" aria-selected={type === id}
          aria-controls={'panel-' + id} tabIndex={type === id ? 0 : -1}
          className={type === id ? 'selected' : ''} onClick={() => setType(id)}
          onKeyDown={event => navigate(event, index)}>
          <Icon size={16}/>{label}<span>{id === 'all' ? items.length : items.filter(w => w.kind === id).length}</span>
        </button>)}
    </div>
    {workflowTabs.map(([id]) =>
      <div key={id} id={'panel-' + id} role="tabpanel" aria-labelledby={'tab-' + id} hidden={type !== id}>
        {type === id && children}
      </div>)}
  </section>;
}
const authorityReasons={
 execute:'Starting this workflow requires execution access. Viewing its definition does not grant that access.',
 manage:'Changing hub status requires workflow administration for this project or the registry.',
 remove:'Removing this listing requires workflow administration for this project or the registry.',
 history:'Run history and completion evidence require a separate run-history grant.'
};
function lockReason(policy){
 if(policy.policyExpired===true)return 'The Roles policy has expired. Review its renewal with the TLD controller.';
 if(policy.workflowSuspended===true)return 'Workflow access is suspended for this account. Contact the TLD controller for review.';
 if(policy.policyActive!==true)return 'Roles could not confirm an active policy. Refresh to check again.';
 if(policy.workflowAuthorityActive!==true)return 'The active Roles policy does not enable workflow authority.';
 return '';
}
function localTime(value){
 return Number.isFinite(Date.parse(value))?new Date(value).toLocaleString():'Unknown';
}
function PolicyStatus({policy,onView}){
 const reason=lockReason(policy);
 const state=policy.policyExpired?'Expired':policy.policyActive?'Active':policy.policyExpired==null?'Unverified':'Inactive';
 const suspension=policy.workflowSuspended==null?'Unknown':policy.workflowSuspended?'Suspended':'Not suspended';
 return <div className={'authority-banner'+(reason?' locked':'')} role="status">
  {reason?<AlertCircle size={21}/>:<ShieldCheck size={21}/>}
  <div>
   <strong>{reason&&'Writes locked · '}Roles policy · {state}</strong>
   <p>Revision {policy.policyRevision??'unknown'} · {policy.policyExpired?'Expired':'Expires'} {localTime(policy.policyExpiresAt)} · Workflow access · {suspension}</p>
   {reason&&<p>{reason}</p>}
   <a href={policy.controllerUrl||policy.roles?.controllerUrl||siteUrl('tld')} target="_blank" rel="noreferrer">TLD controller <ArrowUpRight size={13}/></a>
  </div>
  {onView&&<button onClick={onView}>View authority <ChevronRight size={16}/></button>}
 </div>;
}
function workflowStatus(w){
 if(w.status==='paused')return 'Paused';
 return w.control==='source'?'Tracked':'Active';
}
function freshness(value){
 const time=Date.parse(value);
 return !Number.isFinite(time)?'unknown':Date.now()-time>180000?'stale':'current';
}
function SourceStatus({sync}){
 const checked=freshness(sync.checkedAt);
 return <div className="control-note">
  <strong>Source sync {checked} · Last checked {localTime(sync.checkedAt)}</strong>
  {sync.lastSeenAt&&<p>Device last seen {localTime(sync.lastSeenAt)}. {freshness(sync.lastSeenAt)==='stale'&&'Device may be offline.'}</p>}
 </div>;
}
function siteStatus(site,sources){
 const source=sources.find(s=>s.project===site);
 if(source?.status==='current')return 'Sync '+freshness(source.checkedAt);
 if(source?.status==='unavailable')return 'Sync unavailable';
 return site==='roles'?'Policy connected':'Reviewed handoff';
}
function startLabel(intent,fallback){
 return intent?.prepared?'Review previous start':intent?.recovery?'Check previous start':intent?.acknowledged?'Start another run':intent?'Retry start':fallback;
}
function WorkflowControls({workflow:w,busy,deviceWorkerEnabled,start,intent,change,remove}){
 const source=w.control==='source', paused=w.status==='paused';
 const url=siteUrl(w.site)+(w.site==='ai'?'/workflows':'');
 return <div className="drawer-actions">
   {w.sourceSync&&<p id="source-readonly">Synced listings are read-only. You cannot hide or remove them here. Only source controls can change the schedule.</p>}
   {source?<a className="primary" href={url} target="_blank" rel="noreferrer"><ExternalLink size={16}/> Open source controls</a>
    :<button className="primary" disabled={busy||paused||(w.adapter==='local-ai'&&!deviceWorkerEnabled)} onClick={start}><Play size={16}/> {startLabel(intent,w.kind==='automated'?'Run workflow':'Start workflow')}</button>}
   {w.sourceSync?<button disabled aria-describedby="source-readonly">Hide from hub</button>
    :<button disabled={busy} onClick={change}>{paused?<Play size={16}/>:<Pause size={16}/>} {source?(paused?'Resume listing':'Pause listing'):(paused?'Resume in hub':'Pause in hub')}</button>}
   {!w.sourceSync&&<button className="danger icon-button" aria-label="Remove workflow" disabled={busy} onClick={remove}><Trash2 size={17}/></button>}
 </div>;
}
function App(){
 const [authorityError,setAuthorityError]=useState(null),[denial,setDenial]=useState('');
 function viewAuthority(reason=''){setDenial(reason);setActionError('');setModal('authority');}
 const addDirty=useRef(false);
 const [deviceConnection,setDeviceConnection]=useState('');
 const [deviceBusy,setDeviceBusy]=useState(false);
 const [sources,setSources]=useState([]),[items,setItems]=useState([]),[me,setMe]=useState(null),[runs,setRuns]=useState([]),[projectRoles,setProjectRoles]=useState([]),[loaded,setLoaded]=useState(false),[error,setError]=useState(''),[workspaceError,setWorkspaceError]=useState(''),[runsError,setRunsError]=useState(''),[actionError,setActionError]=useState(''),[lastLoadedAt,setLastLoadedAt]=useState(null),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false),[section,setSection]=useState(new URLSearchParams(location.search).has('run')?'runs':'workflows'),[type,setType]=useState('all'),[role,setRole]=useState(new URLSearchParams(location.search).get('role')||''),[site,setSite]=useState(new URLSearchParams(location.search).get('site')||''),[query,setQuery]=useState(''),[status,setStatus]=useState('all'),[sort,setSort]=useState('name'),[selected,setSelected]=useState(null),[modal,setModal]=useState(null),[removeId,setRemoveId]=useState(null),[startTarget,setStartTarget]=useState(null);
useSharedSignIn(me?.identity || null, loaded&&!authorityError);
 const walletChanged=useRef(false),workspaceRequest=useRef(0),hubStarts=useRef(null);
 if(!hubStarts.current)hubStarts.current=createHubStartIntents(undefined,()=>window.sessionStorage);
 function invalidateHubSession(){hubStarts.current.invalidate();workspaceRequest.current++;}
 const clearPrivate=()=>{setSources([]);setItems([]);setRuns([]);setProjectRoles([]);setSelected(null);};
 function clearActions(){
  setRemoveId(null);setStartTarget(null);setModal(current=>current==='authority'?current:null);
  setNotice('');setDenial('');setActionError('');
 }
 function authorityFailed(roles){
  workspaceRequest.current++;clearPrivate();clearActions();setAuthorityError(roles);setWorkspaceError('');
 }
 const load=async()=>{
  // A slow poll must not restore controls after a newer authority response.
  const request=++workspaceRequest.current,acknowledged=hubStarts.current.acknowledged();
  try{
   const c=await api('workspace'),m=c.me;
   if(request!==workspaceRequest.current)return;
   setAuthorityError(null);setWorkspaceError('');setRunsError('');setLastLoadedAt(Date.now());
   if(hubStarts.current.identify(m?.identity||null)){setBusy(false);clearActions();setSelected(null);setDeviceConnection('');}
   setMe(m);setLoaded(true);
   if(!m?.identity||lockReason(m)){clearPrivate();clearActions();return {m};}
   setItems(c.workflows);setSources(c.sources||[]);setProjectRoles(c.projectRoles||[]);setRuns(c.runs||[]);
   for(const w of c.workflows)if(m.permissions.includes(w.id))hubStarts.current.restore(w);
   hubStarts.current.refreshed(acknowledged,m.canReadRuns?c.runs||[]:[]);
   return {c,m};
  }catch(e){
   if(request!==workspaceRequest.current)return;
   setLoaded(true);
   if(e.status===401){invalidateHubSession();setBusy(false);clearPrivate();clearActions();setAuthorityError(null);setMe({identity:null});setWorkspaceError('');}
   else if(e.roles)authorityFailed(e.roles);
   else setWorkspaceError(e.message);
   throw e;
  }
 };
 useEffect(()=>startVisiblePolling(()=>{if(!walletChanged.current)return load().catch(()=>{});},{intervalMs:30000}),[]);
 useEffect(()=>{const handler=()=>{if(!me?.identity?.startsWith('0x'))return;walletChanged.current=true;invalidateHubSession();setBusy(false);clearPrivate();clearActions();setAuthorityError(null);setMe({identity:null});api('auth/logout',{}).catch(()=>{});};window.ethereum?.on?.('accountsChanged',handler);return()=>window.ethereum?.removeListener?.('accountsChanged',handler);},[me?.identity]);
 async function run(fn,target='page',isCurrent=()=>true){if(busy)return;setBusy(true);setError('');setActionError('');if(target==='runs')setRunsError('');setNotice('');try{await fn();}catch(e){if(!isCurrent())return;if(e.status===401){invalidateHubSession();setBusy(false);clearPrivate();clearActions();setAuthorityError(null);setMe({identity:null});}else if(e.roles){authorityFailed(e.roles);if(e.path!=='workspace')await load().catch(()=>{});}else if(e.status===403||e.status===409){await load().catch(()=>{});}if(target==='drawer'||target==='modal')setActionError(e.message);else if(target==='runs')setRunsError(e.message);else if(target!=='workspace')setError(e.message);}finally{if(isCurrent())setBusy(false);}}
 async function signIn(){if(!window.ethereum)throw Error('Open this website in a browser with an Ethereum wallet installed.');invalidateHubSession();const [address]=await window.ethereum.request({method:'eth_requestAccounts'});const c=await api('auth/nonce',{});const issuedAt=new Date();const message=createSiweMessage({address,chainId:1,domain:c.domain,uri:c.uri,nonce:c.nonce,version:'1',issuedAt,expirationTime:new Date(issuedAt.getTime()+300000),statement:'Sign in to Bittrees Workflows. Your permissions are decided by Bittrees Roles.'});const signature=await window.ethereum.request({method:'personal_sign',params:['0x'+Array.from(new TextEncoder().encode(message),b=>b.toString(16).padStart(2,'0')).join(''),address]});await api('auth/wallet',{message,signature});walletChanged.current=false;await load();setModal(null);setNotice('Wallet connected. Current Roles permissions loaded.');}
 const manages=site=>Boolean(me?.admin||me?.managedProjects?.includes(site));
 function needAdmin(fn,site){if(!me?.identity){setModal('login');return;}if(!me.admin&&!me.managedProjects?.includes(site)){viewAuthority('manage');return;}run(fn,'drawer');}
 async function statusChange(w,next){await api('workflows/status',{workflowId:w.id,status:next,revision:w.revision});await load();if(next==='removed')setSelected(null);closeRemove();setNotice(next==='removed'?'Workflow removed from the registry. Its run history is retained.':w.control==='source'?(next==='paused'?'Hub listing paused.':'Hub listing resumed.')+' Source schedules are unchanged.':next==='paused'?'Workflow paused in hub.':'Workflow resumed in hub.');}
 const roles=[...new Set(items.flatMap(w=>w.roles))].sort();
 const filtered=items.filter(w=>(type==='all'||w.kind===type)&&(!role||w.roles.some(r=>r.trim().toLowerCase()===role.trim().toLowerCase()))&&(!site||w.site===site)&&(status==='all'||workflowStatus(w).toLowerCase()===status)&&(!query||[w.name,w.description,w.site,...w.roles].join(' ').toLowerCase().includes(query.toLowerCase()))).sort((a,b)=>sort==='steps'?b.steps.length-a.steps.length:sort==='site'?a.site.localeCompare(b.site)||a.name.localeCompare(b.name):sort==='role'?a.roles[0].localeCompare(b.roles[0])||a.name.localeCompare(b.name):a.name.localeCompare(b.name));
 const active=items.find(w=>w.id===selected);
 const remove=items.find(w=>w.id===removeId);
 function closeDrawer(){if(deviceBusy)return;setSelected(null);setActionError('');}
 function closeModal(){
  if(modal==='add'&&(busy||addDirty.current&&!window.confirm('Discard this unsaved workflow and its steps?')))return;
  setModal(null);setStartTarget(null);setActionError('');
 }
 function closeRemove(){setRemoveId(null);setActionError('');}
 function openWorkflow(id){setSelected(id);setActionError('');setError('');}
 const drawerIntent=hubStarts.current.intent(active?.id);
 function beginWorkflow(w,target='drawer',intent){
  if(!w||busy)return;
  if(!me?.identity){setModal('login');return;}
  if(!me.permissions.includes(w.id)){viewAuthority('execute');return;}
  if(intent?.recovery){
   const {entry}=intent,request=workspaceRequest.current;
   const current=()=>hubStarts.current.current(entry);
   setModal(null);setStartTarget(null);
   void run(async()=>{
    const result=await hubStarts.current.recover(entry,headers=>api('runs/start-status',undefined,headers),
     ()=>request===workspaceRequest.current,{
      workflow:w,connectionId:deviceConnection,post:body=>api('runs/start',body),
      confirm:({workflowId,operationId,identity,device,revision})=>window.confirm(
       'No matching run was visible. A request may still be in flight. Retry only this original operation?\n'+
       [identity,workflowId,'Revision '+revision,device,operationId].filter(Boolean).join('\n'))
     });
    if(!result||!current())return;
    setSelected(null);setSection('runs');setNotice('Original operation confirmed.');
   },target,current);
   return;
  }
  const report=message=>target==='runs'?setRunsError(message):setActionError(message);
  if(w.adapter==='local-ai'&&!deviceConnection){report('Choose an approved local device in this workflow before starting.');return;}
  let entry;
  try{entry=hubStarts.current.acquire({identity:me.identity,workflowId:w.id,workflow:w,...(w.adapter==='local-ai'?{connectionId:deviceConnection}:{})},intent?.acknowledged?intent.entry:undefined);}
  catch(e){report(e.message);return;}
  const current=()=>hubStarts.current.current(entry);
  setModal(null);setStartTarget(null);
  void run(async()=>{
   const result=await hubStarts.current.send(entry,body=>api('runs/start',body));
   if(!current())return;
   const confirmation=result.notice||'Run created. Follow its progress below.';
   setSelected(null);setSection('runs');setNotice(confirmation);
   try{await load();}
   catch(e){if(current()&&!e.roles)setNotice(confirmation+' The list could not refresh. Refresh to check progress.');}
  },target,current);
 }
 function requestStart(w,intent){
  if(!me?.identity){setModal('login');return;}
  if(!me.permissions.includes(w.id)){viewAuthority('execute');return;}
  if(!intent?.recovery&&!me.canReadRuns){setStartTarget({w,intent});setModal('run-visibility');return;}
  beginWorkflow(w,'drawer',intent);
 }
 function resumeWorkflow(w){
  if(!me?.identity){setModal('login');return;}
  if(!manages(w.site)){viewAuthority('manage');return;}
  run(()=>statusChange(w,'active'),'runs');
 }
 function runAgain(w,intent){beginWorkflow(w,'runs',intent);}
 async function emailRequest(email){return api('auth/email',{email});}
 async function emailVerify(challenge,code){invalidateHubSession();await api('auth/verify-email',{challenge,code});walletChanged.current=false;await load();setModal(null);}
 if(!loaded)return <div className="login-page"><div className="login-card"><Workflow size={30}/><h1>Bittrees Workflows</h1><p>Checking your sign-in…</p></div></div>;
 const policy=authorityError||me;
 const locked=Boolean((authorityError||me?.identity)&&lockReason(policy));
 const signOut=()=>run(async()=>{invalidateHubSession();await api('auth/logout',{});await load();closeModal();},'modal');
 const authorityDialog=modal==='authority'&&<Dialog busy={busy} title="Workflow authority" close={closeModal}
   description={locked?undefined:authorityReasons[denial]||'Roles checks the current policy on each action. Workflow access requires an approved role.'}>
  <PolicyStatus policy={policy}/>
  {!locked&&<dl><dt>Your access</dt><dd>{me.admin?'Workflow administrator':me.projectAdministrator||me.managedProjects?.length?'Project administrator':me.ecosystemView?'Ecosystem viewing':me.permissions.length?'Workflow execution':'No administration or execution access reported'}</dd></dl>}
  <p className="help">A controller Safe transaction is required to activate a new grant. Transferring an ENS name does not transfer a grant.</p>
  <div className="modal-actions">
   <a className="primary" href="https://roles.bittrees.org/authority" target="_blank" rel="noreferrer">Open Roles <ArrowUpRight size={15}/></a>
   {!authorityError&&me?.canPrepareProposal&&policy.policyActive&&!policy.workflowSuspended&&!policy.policyExpired&&<button disabled={busy} onClick={()=>run(async()=>{
    const result=await api('authority/proposal',{});
    if(result.controllerUrl)setMe(current=>({...current,controllerUrl:result.controllerUrl}));
    save('workflow-controller-policy-proposal.json',result);
    setNotice('Exact policy proposal downloaded. Review and approve it through the controller Safe in TLD.');
   },'modal')}><Download size={16}/> Prepare policy review</button>}
  </div>
  <button className="text-button" disabled={busy} onClick={signOut}><LogOut size={14}/> Sign out</button>
  {(actionError||error)&&<p className="form-error" role="alert">{actionError||error}</p>}
 </Dialog>;
 if(locked)return <main className="locked-workspace">
  <h1>Bittrees Workflows</h1>
  <PolicyStatus policy={policy} onView={()=>viewAuthority()}/>
  <button disabled={busy} onClick={()=>load().catch(()=>{})}><RefreshCw size={16}/> Refresh workflows</button>
  {workspaceError&&<p role="alert">{workspaceError}</p>}
  {notice&&<p role="status">{notice}</p>}
  {authorityDialog}
 </main>;
 if(!me?.identity)return <main className="bt-login-page"><LoginMethods busy={busy} onWallet={()=>run(signIn)} onEmail={emailRequest} onVerify={emailVerify} outerError={error}/></main>;
 const starts=hubStarts.current.acknowledged().filter(e=>e.identity===me.identity&&
  me.permissions.includes(e.body.workflowId)&&items.some(w=>w.id===e.body.workflowId));
 const visibleSites=me.ecosystemView?[...new Set([...sites,...items.map(w=>w.site),...(me.managedProjects||[])])]:[...new Set([...items.map(w=>w.site),...(me.managedProjects||[])])];
 return <div className="shell">
 <aside className="sidebar"><a href="/" className="brand" aria-label="Bittrees Workflows"><span className="brand-mark"><Workflow size={25}/></span><span>bittrees<strong>workflows</strong></span></a>
 <ProductSwitcher />
 <div className="scope-label">Bittrees workspace</div><a className="authority-nav" aria-label="Roles authority" href="https://roles.bittrees.org"><ShieldCheck size={19}/><span>Roles authority<small>Access across Bittrees</small></span><ArrowUpRight size={15}/></a><nav aria-label="Main navigation">{[['workflows',Workflow,'Workflows'],['my-workflows',Workflow,'My workflows'],['runs',Activity,'Work activity'],['sites',Globe,'Connected websites'],['roles',Users,'Project roles']].map(([id,Icon,label])=><button className={section===id?'nav active':'nav'} aria-current={section===id?'page':undefined} key={id} onClick={()=>{setSection(id);setSelected(null);}}><Icon size={19}/>{label}{id==='workflows'&&<span className="nav-count">{items.length}</span>}</button>)}</nav><div className="sidebar-note"><Layers size={20}/><p>One place to follow the work.<br/><span>Each website keeps its own source controls.</span></p><a href="https://index.bittrees.org">Explore Bittrees <ArrowUpRight size={14}/></a></div><button className="identity" aria-label={'Workflow authority for '+me.identity} onClick={()=>viewAuthority()}><span className="avatar"><Wallet size={18}/></span><span>{me?.identity?(me.identity.startsWith('0x')?short(me.identity):me.identity):'Sign in'}<small>{me?.admin?'Workflow administrator':me?.projectAdministrator?'Project administrator':me?.ecosystemView?'Ecosystem viewing':me?.managedProjects?.length?'Project administrator':'Roles permissions applied'}</small></span><ChevronRight size={16}/></button></aside>
 <main><header className="topbar"><div className="breadcrumb">Bittrees <ChevronRight size={13}/> <span>{section==='my-workflows'?'My workflows':section==='workflows'?'Workflows':section==='runs'?'Work activity':section==='roles'?'Project roles':'Connected websites'}</span></div><div className="top-actions">{me?.projectAdministrator&&<a href="https://roles.bittrees.org/role-management?project=workflow"><ShieldCheck size={15}/> Manage Workflows roles</a>}<a href="https://roles.bittrees.org/authority"><ShieldCheck size={15}/> Roles governs access</a><button className="icon-button" aria-label="Refresh workflows" title="Refresh" disabled={busy} onClick={()=>load().catch(()=>{})}><RefreshCw size={17}/></button></div></header>
 <div className="content"><div className="heading"><div><h1>{section==='my-workflows'?'My workflows':section==='workflows'?'Workflows':section==='runs'?'Work activity':section==='roles'?'Project roles':'Connected websites'}</h1><p>{section==='my-workflows'?'Build and run your own workflows within your current role.':section==='workflows'?'Workflows available through your current project roles.':section==='runs'?'Follow execution, review evidence, and pick up the next human step.':section==='roles'?'Role definitions for the projects you are authorized to administer or view.':'Workflow metadata refreshes automatically. Source apps keep their execution controls.'}</p></div>{section==='workflows'&&(me.admin||me.managedProjects?.length>0)&&<button className="primary" aria-label="Add workflow" onClick={()=>{addDirty.current=false;setActionError('');setModal('add')}}><Plus size={17}/> Add workflow</button>}</div>
 {workspaceError&&<div className="message error" role="status"><AlertCircle size={18}/><span>Refresh failed; showing last known data. Last updated {lastLoadedAt?new Date(lastLoadedAt).toLocaleString():'not yet'}.</span><button aria-label="Retry workspace refresh" onClick={()=>load().catch(()=>{})}>Retry</button></div>}
 {sources.some(s=>s.status==='unavailable')&&<p role="status" className="form-error">Workflow sync unavailable for {sources.filter(s=>s.status==='unavailable').map(s=>s.project).join(', ')}. Refresh to retry.</p>}{error&&<div className="message error" role="alert"><AlertCircle size={18}/>{error}<button aria-label="Dismiss error" onClick={()=>setError('')}><X size={16}/></button></div>}{notice&&<div className="message success" role="status"><Check size={18}/>{notice}<button aria-label="Dismiss notification" onClick={()=>setNotice('')}><X size={16}/></button></div>}
 <PolicyStatus policy={policy} onView={()=>viewAuthority()}/>
 {section==='workflows'&&<><div className="overview"><div><span className="overview-icon total"><Workflow size={20}/></span><div><strong>{items.length}</strong><span>All workflows</span></div></div><div><span className="overview-icon automated"><Bot size={20}/></span><div><strong>{items.filter(w=>w.kind==='automated').length}</strong><span>Automated</span></div></div><div><span className="overview-icon human"><Users size={20}/></span><div><strong>{items.filter(w=>w.kind==='human').length}</strong><span>Human managed</span></div></div><div><span className="overview-icon paused"><Pause size={19}/></span><div><strong>{items.filter(w=>w.status==='paused').length}</strong><span>Paused</span></div></div></div>
 <WorkflowTabs type={type} setType={setType} items={items}>
 <div className="filters"><label className="search"><Search size={17}/><input aria-label="Search workflows" placeholder="Search workflows…" value={query} onChange={e=>setQuery(e.target.value)}/></label><select aria-label="Filter by role" value={role} onChange={e=>setRole(e.target.value)}><option value="">All roles</option>{roles.map(r=><option key={r}>{r}</option>)}</select><select aria-label="Filter by website" value={site} onChange={e=>setSite(e.target.value)}><option value="">All websites</option>{visibleSites.map(s=><option key={s}>{s}</option>)}</select><select aria-label="Filter by status" value={status} onChange={e=>setStatus(e.target.value)}><option value="all">All statuses</option><option value="active">Active</option><option value="tracked">Tracked</option><option value="paused">Paused</option></select><select aria-label="Sort workflows" value={sort} onChange={e=>setSort(e.target.value)}><option value="name">Sort: name</option><option value="role">Sort: role</option><option value="site">Sort: website</option><option value="steps">Sort: steps</option></select></div><div className="list-header"><span>Workflow</span><span>Responsible roles</span><span>Process</span><span>Status</span></div>
 {!loaded?<div className="empty">Loading the workflow registry…</div>:filtered.length===0?<div className="empty"><Search size={27}/><h3>No workflows match your access and filters.</h3><button onClick={()=>{setQuery('');setRole('');setSite('');setType('all');setStatus('all');}}>Clear filters</button></div>:filtered.map(w=><button className="workflow-row" key={w.id} onClick={()=>openWorkflow(w.id)}><span className={'row-icon '+w.kind}>{w.kind==='automated'?<Bot size={21}/>:<Users size={21}/>}</span><span className="row-title"><strong>{w.name}</strong><span><span>{w.site}.bittrees.org{w.control==='source'&&(w.sourceSync?' · Source status':' · Hub listing')}</span><Badge kind={w.kind}>{w.kind==='automated'?'Automated':'Human managed'}</Badge></span></span><span className="row-roles">{w.roles.slice(0,2).map(r=><span key={r}>{r}</span>)}{w.roles.length>2&&<small>+{w.roles.length-2}</small>}</span><span className="row-process"><span className="mini-process">{w.steps.slice(0,5).map((s,i)=><i key={i} className={s.mode}/>)}</span><span>{w.steps.length} steps</span></span><span className={'status '+w.status}><i/>{workflowStatus(w)}</span><ChevronRight size={18}/></button>)}<div className="registry-footer"><span>{filtered.length} of {items.length} workflows</span><span>Source-reviewed definitions · execution history is connected separately</span></div>
 </WorkflowTabs>
 <div className="bottom-note"><Link size={17}/><span>Need to change who can do what? Manage permissions in <a href="https://roles.bittrees.org">Bittrees Roles</a>.</span><button onClick={()=>save('bittrees-workflow-catalogue.json',{workflows:items,exportedAt:new Date().toISOString()})}><Download size={15}/> Export registry</button></div></>}
 {section==='my-workflows'&&<OwnedWorkflows key={me.identity} identity={me.identity} projects={visibleSites}/>}
 {section==='runs'&&<section className="run-list">
 {starts.map(entry=>{
  const id=entry.body.workflowId;
  const row=me.canReadRuns&&entry.visible&&runs.find(r=>r.workflowId===id&&r.id===entry.result.id);
  return <section className="control-note" aria-label="Confirmed start" key={entry.body.operationId}>
   <strong>{items.find(w=>w.id===id).name} · Start confirmed</strong>
   <p className="run-reference">Run {entry.result.id}</p>
   <p>{row?'Last visible status: '+row.status:'Status unavailable in the current view.'}</p>
   <button disabled={busy} onClick={()=>load().catch(()=>{})}>Check status</button>
   {lastLoadedAt&&<small> Last workspace update {new Date(lastLoadedAt).toLocaleTimeString()}</small>}
  </section>;
 })}
 {runsError&&<p className="form-error" role="alert">{runsError}</p>}{!me?.canReadRuns?<div className="empty"><ShieldCheck size={32}/><h2>Run history needs Roles access</h2><p>Your current role needs a separate grant to view execution records and completion evidence.</p><button className="primary" onClick={()=>viewAuthority('history')}>{me?.identity?'View authority':'Connect wallet'}</button></div>:runs.length===0?starts.length?null:<div className="empty"><Activity size={32}/><h2>No runs yet</h2><p>Start a hub-managed workflow to create a run and follow its steps.</p><button onClick={()=>setSection('workflows')}>Browse workflows</button></div>:<RunBoard runs={runs} workflows={items} onWorkflowSelect={id=>{setSection('workflows');openWorkflow(id);}} renderRun={r=>{const workflow=items.find(w=>w.id===r.workflowId),intent=hubStarts.current.intent(r.workflowId);return <RunCard key={r.id} run={r} workflow={workflow} busy={busy} canExecute={me.permissions.includes(r.workflowId)} canManageWorkflow={Boolean(workflow&&manages(workflow.site))} onWorkflowSelect={id=>{setSection('workflows');openWorkflow(id);}} resumeWorkflow={resumeWorkflow} intent={intent} runAgain={()=>runAgain(workflow,intent)} update={(body)=>run(async()=>{await api('runs/update',{...body,runId:r.id,workflowId:r.workflowId,revision:r.revision});await load();},'runs')}/>;}} />}</section>}
 {section==='sites'&&<div className="site-grid">{visibleSites.map(s=><article key={s}><div className="site-title"><span className="site-icon"><Globe size={20}/></span><h2>{s==='roles'?'Roles authority':s[0].toUpperCase()+s.slice(1)}</h2>{s==='roles'&&<ShieldCheck size={19}/>}</div><p>{s==='roles'?'Top-level authority for workflow administration and permissions.':'Source controls and source permissions stay with this website.'}</p><div className="site-meta"><span>{items.filter(w=>w.site===s).length} workflows</span><Badge>{siteStatus(s,sources)}</Badge></div><div className="site-links"><button onClick={()=>{setSite(s);setSection('workflows');}}>View workflows</button><a href={siteUrl(s)} target="_blank" rel="noreferrer">Open website <ArrowUpRight size={15}/></a></div></article>)}</div>}
 {section==='roles'&&<div className="project-role-list">{projectRoles.length===0?<div className="empty"><ShieldCheck size={30}/><h2>No project-role overview available</h2><p>Project administrators and Bittrees partners can inspect the role definitions in their approved scope.</p></div>:projectRoles.map(project=><article className="run-card" key={project.project}><h2>{project.project}.bittrees.org</h2><p className="help">{project.canManage?'Project workflow administration':'Project role visibility'}</p>{project.canManage&&<a href={'https://roles.bittrees.org/role-management?project='+encodeURIComponent(project.project)}>Manage roles</a>}<p><a href={project.catalogUrl}>Current roles and assignments in Roles</a></p><h3>Workflow responsibilities</h3><p className="help">A role can support multiple workflows. Assignments and execution access come from the approved Roles policy.</p><div className="project-role-grid">{project.roles.map(r=><div key={r.resource}><strong>{r.name}</strong><a href={r.workflowUrl}>{r.workflowCount} linked workflow{r.workflowCount===1?'':'s'}</a><ul>{r.workflows.map(w=><li key={w.id}>{w.name}</li>)}</ul><small>{r.resource}</small></div>)}</div><h3>Approved workflow roles</h3><p className="help">Roles policy revision {project.policyRevision} · Refreshes every 30 seconds</p>{project.policyRoles.length?<div className="table-wrap"><table><thead><tr><th>Role</th><th>Members</th><th>Assignments</th></tr></thead><tbody>{project.policyRoles.map(r=><tr key={r.id}><td>{r.id}</td><td>{r.memberCount}</td><td>{r.assignmentCount}</td></tr>)}</tbody></table></div>:<p>No project-specific workflow roles are approved yet.</p>}</article>)}</div>}
 <footer><span>Bittrees Workflows</span><span>Roles → permissions → workflows → steps</span><a href="https://index.bittrees.org">Bittrees directory <ArrowUpRight size={13}/></a></footer></div></main>
 {active&&<Dialog title={active.name} description={active.description} busy={busy||deviceBusy} close={closeDrawer}
   drawerBadge={<Badge kind={active.kind}>{active.kind==='automated'?<Bot size={14}/>:<Users size={14}/>} {active.kind==='automated'?'Automated':'Human managed'}</Badge>}>
 <div className="workflow-meta"><span><Globe size={15}/><a href={siteUrl(active.site)} target="_blank" rel="noreferrer">{active.site}.bittrees.org <ArrowUpRight size={13}/></a></span><span><Users size={15}/>{active.roles.join(', ')}</span>{active.schedule&&<span><Clock size={15}/>{active.schedule}</span>}<Badge kind={active.status}>{workflowStatus(active)}{active.control==='source'&&(active.sourceSync?' · Source status':' · Hub listing')}</Badge></div>
 {active.sourceSync&&<SourceStatus sync={active.sourceSync}/>}
 <div className="control-note"><strong>{active.control==='hub'?'Managed in this hub':'Managed at its source website'}</strong><p>{active.control==='hub'?'Runs and receipts are stored here. Pausing stops new runs and further step completion until resumed.':active.sourceSync?active.sourceSync.project==='ai'&&active.sourceSync.sourceId.startsWith('local:')?'This workflow is managed on its paired Mac. Use Templates for saved workflows or Connections for investor research. Changes sync when that Mac is online.':'Changes made in the source app appear here on refresh. Open its source controls to trigger, pause or remove it.':'Trigger and pause this process at its source. Hub status only controls its listing; source schedules continue independently.'}</p></div>
 {active.progress&&<section className="control-note" aria-label="Research progress"><h3>Research and verification progress</h3>{active.progress.verificationTarget&&<><p><strong>{active.progress.fullyVerifiedPeople ?? 'Not checked'} / {active.progress.verificationTarget} fully verified CRM investors</strong></p><p>{active.progress.verificationAvailable===false?'Verification source unavailable; showing last confirmed count.':'Source-confirmed verification labels and all six evidence checks; linked organizations required.'}{active.progress.verificationCheckedAt&&<> Checked {new Date(active.progress.verificationCheckedAt).toLocaleString()}.</>} Final completion also requires a duplicate and identity audit.</p></>}<p><strong>{active.progress.datasetTarget ? `${active.progress.datasetPeople ?? 'Not checked'} / ${active.progress.datasetTarget} people in the research dataset` : `${active.progress.peopleSaved} / ${active.progress.target} people saved by this run`}</strong></p><p>{active.progress.peopleSaved} saved by this run · {active.progress.pagesProcessed} pages processed · {active.progress.queued} queued · {active.progress.failures} source/model failures</p>{active.progress.datasetPeople!==undefined&&<p>{active.progress.datasetPeople} research people in the connected dataset, including other runs and manual additions.</p>}{active.progress.crmPeople!==undefined&&<p>{active.progress.crmPeople} source-linked CRM people. Historical mappings may be included; this is separate from active, unique and fully verified investor counts.</p>}
 <p>Research progress {freshness(active.progress.measuredAt)} · Measured {localTime(active.progress.measuredAt)}{active.progress.crmCheckedAt&&<>. CRM checked {localTime(active.progress.crmCheckedAt)}</>}.</p></section>}
 <div className="process-heading"><h3>The process</h3><span>{active.steps.length} steps</span></div><ol className="steps">{active.steps.map((s,i)=><li key={i}><span className="step-number">{i+1}</span><div><h4>{s.title}</h4><p>{s.description}</p><div><Badge kind={s.mode}>{s.mode==='automated'?<Bot size={12}/>:<Users size={12}/>} {s.mode==='automated'?'Automated step':'Human step'}</Badge><span className="step-role">{s.role}</span></div></div></li>)}</ol><details className="evidence"><summary>Definition source and coverage</summary><p>{active.evidence}</p><p>{active.sourceSync?'Synced from '+active.site+'. Last checked '+localTime(active.sourceSync.checkedAt)+'. '+(active.sourceSync.visibility==='owner'?'Visible only to its owner.':'Visible to authorized project and ecosystem roles.'):'Reviewed process definition. Source execution receipts remain at their source.'}</p>{active.sourceSync&&<p>Source ID: {active.sourceSync.sourceId}</p>}<p>Definition revision {active.revision}</p></details>{active.adapter==='local-ai'&&!me.deviceWorkerEnabled&&<p className="control-note">Local AI execution needs approval before this workflow can run.</p>}{active.adapter==='local-ai'&&me.deviceWorkerEnabled&&<DeviceConnection key={JSON.stringify([me.identity,active.id])} identity={me.identity} api={api} workflow={active} onSelect={setDeviceConnection} onBusyChange={setDeviceBusy}/>}{actionError&&<p className="form-error" role="alert">{actionError}</p>}
 <WorkflowControls workflow={active} busy={busy||deviceBusy} deviceWorkerEnabled={me.deviceWorkerEnabled}
  intent={drawerIntent} start={()=>requestStart(active,drawerIntent)}
  change={()=>needAdmin(()=>statusChange(active,active.status==='paused'?'active':'paused'),active.site)}
  remove={()=>{if(manages(active.site)){setRemoveId(active.id);setActionError('');}else viewAuthority('remove')}}/>
 </Dialog>}
 {authorityDialog}
 {modal&&modal!=='authority'&&<Dialog busy={busy} title={modal==='add'?'Add a workflow':modal==='login'?'Connect your wallet':'Start this run?'} close={closeModal}
   description={modal==='run-visibility'?'Start this run? You will need run-history access to follow it.':undefined}>
 {modal==='login'?<LoginMethods busy={busy} onWallet={()=>run(signIn)} onEmail={emailRequest} onVerify={emailVerify}/>:modal==='add'?<AddForm projectRoles={projectRoles} dirty={addDirty} cancel={closeModal} deviceWorkerEnabled={me.deviceWorkerEnabled} sitesAllowed={me.admin?visibleSites:me.managedProjects||[]} busy={busy} submit={(w,validationFailed)=>run(async()=>{
  try{await api('workflows/create',{workflow:w});}
  catch(e){if(e.status===400&&e.issues?.length)return validationFailed(e.issues);throw e;}
  setModal(null);setNotice('Workflow added to the registry.');await load();
 },'modal')}/>:modal==='run-visibility'?<><p><a href="https://roles.bittrees.org/authority" target="_blank" rel="noreferrer">Request run-history access in Roles <ArrowUpRight size={14}/></a></p><div className="modal-actions"><button onClick={closeModal}>Cancel</button><button className="primary" disabled={busy||!startTarget} onClick={()=>beginWorkflow(startTarget.w,'drawer',startTarget.intent)}>{startLabel(startTarget?.intent,'Start run')}</button></div></>:null}{(actionError||error)&&<p className="form-error" role="alert">{actionError||error}</p>}</Dialog>}
 {remove&&<Dialog busy={busy} title="Remove this workflow?" close={closeRemove}
   description={<><strong>{remove.name}</strong> will leave the registry. Its run history remains available, and any open hub runs will be cancelled. Source workflows continue at their source.</>}>
 {actionError&&<p className="form-error" role="alert">{actionError}</p>}<div className="modal-actions"><button onClick={()=>closeRemove()}>Keep workflow</button><button className="danger-fill" disabled={busy} onClick={()=>run(()=>statusChange(remove,'removed'),'modal')}>Remove workflow</button></div></Dialog>}
 </div>;
}
function AddForm({submit,busy,sitesAllowed,deviceWorkerEnabled,projectRoles,dirty,cancel}){
 const [name,setName]=useState(''),[description,setDescription]=useState(''),[site,setSite]=useState(sitesAllowed[0]||'');
 const [roles,setRoles]=useState('Operations'),[control,setControl]=useState('hub'),[kind,setKind]=useState('human'),[adapter,setAdapter]=useState('roles-health');
 const [steps,setSteps]=useState([{key:0,title:'',role:'Operations',description:'',mode:'human'}]);
 const form=useRef(null),nextKey=useRef(1),[errors,setErrors]=useState({});
 const hub=control==='hub',automated=hub&&kind==='automated',health=automated&&adapter==='roles-health';
 const project=projectRoles.find(p=>p.project===site);
 const templates=(project?.policyRoles||[]).flatMap(r=>[r.name,r.id]).filter(Boolean);
 // Project role IDs follow workflowRoleDefinitions in lib/role-definitions.mjs.
 function matchesTemplate(label){
  const slug=label.toLowerCase().replace(/[^a-z0-9]+/g,'.').replace(/^\.|\.$/g,'');
  return templates.some(t=>t.toLowerCase()===label.toLowerCase()||t==='workflow.role.'+site+'.'+slug);
 }
 const labels=roles.split(',').map(r=>r.trim()).filter(Boolean);
 const known=[...new Set([...(project?.roles||[]).map(r=>r.name),...templates])].filter(r=>r.length<=60);
 const custom=[...new Set([...labels,...steps.map(s=>s.role.trim())])].filter(r=>r&&!matchesTemplate(r));
 const prefix=roles.slice(0,roles.lastIndexOf(',')+1);
 function changed(){dirty.current=true;setErrors({});}
 function replaceSteps(next){changed();setSteps(next);}
 function update(i,k,v){replaceSteps(steps.map((s,j)=>j===i?{...s,[k]:v}:s));}
 function move(i,delta){
  const next=steps.slice();
  next.splice(i+delta,0,...next.splice(i,1));
  replaceSteps(next);
 }
 function showIssues(issues){
  const fields={};
  for(const {path,message} of issues){
   const key=path[0]==='roles'?'roles':path.join('.')||'steps';
   fields[key]??=message;
  }
  setErrors(fields);
  requestAnimationFrame(()=>form.current?.querySelector('[aria-invalid=true]')?.focus());
 }
 function field(key){
  return errors[key]?{'aria-invalid':true,'aria-describedby':'error-'+key}:{};
 }
 function error(key){
  return errors[key]&&<span className="form-error" id={'error-'+key} role="alert">{errors[key]}</span>;
 }
 function saveWorkflow(e){
  e.preventDefault();
  if(busy)return;
  const result=definition.safeParse({name,description,site:sitesAllowed.includes(site)?site:'',roles:labels,kind,control,
   ...(automated?{adapter}:{}),steps:steps.map(({key,...s})=>({...s,mode:hub?kind:s.mode}))});
  if(!result.success)return showIssues(result.error.issues);
  setErrors({});submit(result.data,showIssues);
 }
 return <form className="registry-builder" ref={form} onSubmit={saveWorkflow} noValidate onChange={changed}>
  <label>Workflow name<input {...field('name')} required maxLength={120} value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Review a new contributor"/>{error('name')}</label>
  <label>What does it do?<textarea {...field('description')} required maxLength={1200} value={description} onChange={e=>setDescription(e.target.value)}/>{error('description')}</label>
  <div className="form-grid">
   <label>Source website<select {...field('site')} value={site} onChange={e=>setSite(e.target.value)}>{sitesAllowed.map(s=><option key={s}>{s}</option>)}</select>{error('site')}</label>
   <label>Responsible roles<input {...field('roles')} list="responsibilities" required value={roles} onChange={e=>setRoles(e.target.value)} placeholder="Operations, Reviewer"/>{error('roles')}</label>
  </div>
  <datalist id="responsibilities">{known.map(r=><option key={r} value={prefix?prefix+' '+r:r}/>)}</datalist>
  <datalist id="step-roles">{[...new Set([...known,...labels])].map(r=><option key={r} value={r}/>)}</datalist>
  <p className="help">Choose a suggested role or enter a custom label. Separate roles with commas.</p>
  {custom.length>0&&<p className="role-warning" role="status">No matching Roles template is visible for {custom.join(', ')} in {site}. Labels do not grant access.</p>}
  <div className="form-grid">
   <label>Controls<select {...field('control')} value={control} onChange={e=>setControl(e.target.value)}><option value="hub">Managed in this hub</option><option value="source">Source website handoff</option></select>{error('control')}</label>
   <label>Execution<select {...field('kind')} value={kind} onChange={e=>setKind(e.target.value)}><option value="human">Human managed</option><option value="automated">Automated</option></select>{error('kind')}</label>
  </div>
  {automated&&<label>Run with<select {...field('adapter')} value={adapter} onChange={e=>setAdapter(e.target.value)}><option value="roles-health">Roles health check</option><option value="local-ai">Local AI — text-generation sequence</option></select>{error('adapter')}</label>}
  {automated&&!health&&!deviceWorkerEnabled&&<p className="help">You can save this workflow now. Local AI execution still needs approval.</p>}
  <p className="help">{!hub?'The source website controls execution. Each step can be human or automated.':health?'Roles health runs one fixed availability check. Changing adapters keeps your steps.':'All hub steps use the selected execution type.'} Run history needs a separate grant.</p>
  <h3 tabIndex={-1} {...field('steps')}>Process steps ({steps.length} of {maxSteps})</h3>
  {error('steps')||health&&steps.length>1&&<p className="form-error">Keep one step for Roles health or change adapters.</p>}
  {health&&<button type="button" onClick={()=>{
   if(window.confirm('Replace all steps with the standard Roles availability check?'))replaceSteps([{key:nextKey.current++,title:'Check Roles availability',role:labels[0]||'Operations',description:'Read the Roles health service and record its response.',mode:'automated'}]);
  }}>Reset to standard check</button>}
  {steps.map((s,i)=>{
   const path='steps.'+i+'.';
   return <fieldset key={s.key}><legend>Step {i+1}</legend>
    <label>Step name<input {...field(path+'title')} required maxLength={120} value={s.title} onChange={e=>update(i,'title',e.target.value)}/>{error(path+'title')}</label>
    <label>Instructions<textarea {...field(path+'description')} required maxLength={600} value={s.description} onChange={e=>update(i,'description',e.target.value)}/>{error(path+'description')}</label>
    <div className="form-grid">
     <label>Responsible role<input {...field(path+'role')} required list="step-roles" maxLength={60} value={s.role} onChange={e=>update(i,'role',e.target.value)}/>{error(path+'role')}</label>
     <label>Step execution<select {...field(path+'mode')} disabled={hub} value={hub?kind:s.mode} onChange={e=>update(i,'mode',e.target.value)}><option value="human">Human</option><option value="automated">Automated</option></select>{error(path+'mode')}</label>
    </div>
    {steps.length>1&&<div className="step-actions">
     <button type="button" disabled={!i} onClick={()=>move(i,-1)}>Move up</button>
     <button type="button" disabled={i===steps.length-1} onClick={()=>move(i,1)}>Move down</button>
     <button type="button" className="text-button danger" onClick={()=>{if(window.confirm('Remove step '+(i+1)+(s.title?' “'+s.title+'”':'')+'?'))replaceSteps(steps.filter((_,j)=>i!==j));}}>Remove step</button>
    </div>}
   </fieldset>;
  })}
  <button type="button" disabled={health||steps.length>=maxSteps} onClick={()=>replaceSteps([...steps,{key:nextKey.current++,title:'',role:labels[0]||'Operations',description:'',mode:kind}])}><Plus size={16}/> Add step</button>
  <div className="modal-actions"><button type="button" disabled={busy} onClick={cancel}>Cancel</button><button className="primary" disabled={busy} type="submit">{busy?'Saving…':'Add workflow'}</button></div>
 </form>;
}

function CrmNoteReview({review,busy,approve}){
 const [confirmed,setConfirmed]=useState(false);
 const url='https://crm.bittrees.org/?workspace='+encodeURIComponent(review.workspace)+'&record='+encodeURIComponent(review.task_id);
 return <section className="control-note">
   <h3>Approve one CRM task note</h3>
   <p><a href={url} target="_blank" rel="noreferrer">Review the CRM task</a> · Revision {review.task_revision}</p>
   <p>Assigned agent <code>{review.principal}</code></p>
   <label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/> I approve this agent adding one note to this task revision.</label>
   <button className="primary" disabled={busy||!confirmed} onClick={approve}>Approve and queue</button>
 </section>;
}
function RunCard({run:r,workflow,busy,update,canExecute,onWorkflowSelect,canManageWorkflow,resumeWorkflow,runAgain,intent}) {
 const [note,setNote]=useState(''),[confirmation,setConfirmation]=useState(null);
 const next=r.steps.findIndex(s=>s.status!=='completed');
 const workflowActive=workflow?.status==='active', governed=r.manualCompletion===false;
 const canComplete=Boolean(canExecute&&workflowActive&&!governed&&r.kind!=='automated'&&r.status==='running');
 const canPause=Boolean(canExecute&&workflowActive&&!governed&&r.kind!=='automated'&&r.status==='running'&&r.canPause===true);
 const canResume=Boolean(canExecute&&workflowActive&&!governed&&r.kind!=='automated'&&r.status==='paused'&&r.canResume===true);
 const canCancel=Boolean(canExecute&&['running','paused'].includes(r.status));
 const pausedWorkflow=Boolean(workflow?.control==='hub'&&workflow.status==='paused'&&['running','paused'].includes(r.status));
 const confirmComplete=()=>{if(next<0||note.trim().length<3)return;setConfirmation({type:'complete',step:r.steps[next]});};
 const confirmCancel=()=>setConfirmation({type:'cancel'});
 return <>
 <article className="run-card">
  <div className="run-heading"><div><h2>{r.name}</h2><p>{new Date(r.createdAt).toLocaleString()} · Definition {r.definitionRevision}</p><div className="run-links">{workflow&&onWorkflowSelect&&<button className="text-button" onClick={()=>onWorkflowSelect(workflow.id)}>Open workflow</button>}{r.sourceUrl&&<a href={r.sourceUrl} target="_blank" rel="noreferrer">Open source task</a>}</div></div><Badge kind={r.status}>{r.status==='paused'?'Paused':r.status}</Badge></div>
  {governed&&<div className="control-note"><strong>Source completion only</strong><p>{r.manualCompletionReason||'This step is completed by the source app; it cannot be completed here.'}</p></div>}
  {pausedWorkflow&&<div className="control-note"><strong>Workflow is paused</strong><p>Resume the workflow before completing or resuming this run.</p>{canManageWorkflow&&<button className="primary" disabled={busy} onClick={()=>resumeWorkflow(workflow)}><Play size={15}/> Resume in hub</button>}</div>}
  {r.noteReview&&canExecute&&<CrmNoteReview review={r.noteReview} busy={busy} approve={()=>update({action:'approve-crm-note',confirmed:true})}/>}
  {r.correction&&<div className="control-note"><strong>Index correction — approval required before publication</strong><p>{r.correction.siteName}</p><p style={{whiteSpace:"pre-wrap"}}>{r.correction.details}</p>{r.correction.source&&<a href={r.correction.source} target="_blank" rel="noreferrer">Supporting source (unverified)</a>}<p><a href={"https://crm.bittrees.org/?workspace="+r.correction.workspaceId+"&record="+r.correction.taskId} target="_blank" rel="noreferrer">Open assigned CRM task</a></p><p>Reference: {r.correction.submissionId}</p><p>The assigned reviewer must approve the exact correction. This workflow does not publish website changes.</p></div>}
  {r.proposal&&<div className="control-note"><strong>{r.status==='paused'?'Briefing follow-up proposal — awaiting review':'Briefing follow-up review'}</strong><p>{r.source?.title}</p><p>{r.signal}</p><a href={r.source?.briefingUrl} target="_blank" rel="noreferrer">Read the source briefing</a><p>IPFS: {r.source?.cid}</p><p>Generated text is untrusted evidence. Accepting starts human review only.</p></div>}
  <ol className="steps">{r.steps.map((s,i)=><li key={i}><span className={'step-number '+s.status}>{s.status==='completed'?<Check size={16}/>:i+1}</span><div><h4>{s.title}</h4><p>{s.note||s.description}</p><small>{s.role} · {s.status}</small>{canComplete&&i===next&&s.mode==='human'&&<div className="complete-step"><label>Completion note or evidence<input value={note} onChange={e=>setNote(e.target.value)} maxLength={2000} placeholder="Record the completed work or evidence link"/></label><button className="primary" disabled={busy||note.trim().length<3} onClick={confirmComplete}><Check size={15}/> {r.correction&&i===2?"Approve publication":"Complete step"}</button></div>}</div></li>)}</ol>
  {canExecute&&['running','paused'].includes(r.status)&&<div className="run-actions">{canPause&&<button disabled={busy} onClick={()=>update({action:'pause'})}><Pause size={15}/> Pause run</button>}{canResume&&<button disabled={busy} onClick={()=>update({action:'resume'})}><Play size={15}/> {r.proposal?'Accept for review':'Resume run'}</button>}{canCancel&&<button className="danger" disabled={busy} onClick={confirmCancel}>Cancel run</button>}</div>}
  {r.kind==='automated'&&r.status==='failed'&&canExecute&&workflowActive&&workflow?.control==='hub'&&<div className="run-actions"><button className="primary" disabled={busy} onClick={runAgain}><RefreshCw size={15}/> {startLabel(intent,'Run again')}</button></div>}
  {r.deviceReceipts?.length>0&&<details><summary>Local AI execution and evidence</summary>{r.deviceReceipts.map(j=><section key={j.id}><h4>Step {j.step_index+1} · {j.state}</h4><p>{j.attempts} attempts{j.state==='running'&&j.attempts>=5&&Date.parse(j.lease_until)<=Date.now()?' · Retry limit reached; review this run.':''}</p>{j.evidence&&<><p>{j.evidence.model} · {j.completed_at}</p><pre style={{whiteSpace:'pre-wrap'}}>{j.evidence.output}</pre><small>Evidence {j.evidence_hash} · Instruction {j.evidence.inputHash}</small></>}</section>)}</details>}
  <small className="run-reference">Run {r.id}</small>
 </article>
 {confirmation?.type==='complete'&&<Dialog busy={busy} title="Complete this step?" close={()=>setConfirmation(null)} description={<><strong>{confirmation.step.title}</strong> in <strong>{r.name}</strong>.</>}><p>This records completion and cannot be undone.</p><div className="modal-actions"><button onClick={()=>setConfirmation(null)}>Keep reviewing</button><button className="primary" disabled={busy} onClick={()=>{setConfirmation(null);update({action:'complete',stepIndex:next,note});setNote('');}}>Complete step</button></div></Dialog>}
 {confirmation?.type==='cancel'&&<Dialog busy={busy} title="Cancel this run?" close={()=>setConfirmation(null)} description={<><strong>{r.name}</strong></>}><p>Pending steps will be cancelled.</p><div className="modal-actions"><button onClick={()=>setConfirmation(null)}>Keep run</button><button className="danger-fill" disabled={busy} onClick={()=>{setConfirmation(null);update({action:'cancel'});}}>Cancel run</button></div></Dialog>}
 </>;
}
createRoot(document.getElementById('root')).render(<App/>);
function LoginMethods({busy,onWallet,onEmail,onVerify,outerError}){
 const [email,setEmail]=useState(''),[challenge,setChallenge]=useState(''),[code,setCode]=useState(''),[pending,setPending]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 const perform=async(fn)=>{if(pending||busy)return;setPending(true);setError('');try{await fn();}catch(e){setError(e.message);}finally{setPending(false);}};
 return <LoginPanel product="Workflows" email={<EmailSignIn email={email} onEmailChange={setEmail} challenge={challenge} code={code} onCodeChange={setCode} busy={busy||pending} onReset={()=>{setChallenge('');setCode('');setMessage('');}} onSubmit={e=>{e.preventDefault();perform(async()=>{if(challenge)await onVerify(challenge,code);else{const result=await onEmail(email);setChallenge(result.challenge);setMessage(result.message);}});}}/>} wallet={<EthereumSignIn busy={busy||pending} onClick={onWallet}/>} notice={<>{message&&<p role="status">{message}</p>}{(error||outerError)&&<p role="alert">{error||outerError}</p>}</>} footer={<p>Access is governed by <a href="https://roles.bittrees.org">Bittrees Roles</a>.</p>}/>;
}
