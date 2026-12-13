const paths={
 cube:'M12 2 2 7.5v10L12 23l10-5.5v-10L12 2Zm0 11L2 7.5M12 13l10-5.5M12 13v10',
 nodes:'M4 3h16v7H4zM4 14h16v7H4zM7 6.5h1m-1 11h1',
 clock:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
 pulse:'M2 12h5l3-9 4 18 3-9h5',
 export:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
 theme:'M21 13A9 9 0 0 1 11 3 9 9 0 1 0 21 13Z',
 reload:'M20 11a8 8 0 1 0-2 7M20 4v7h-7',
 close:'M6 6l12 12M18 6 6 18'
}
const icon=k=>`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[k]}"/></svg>`
const logo='<svg width="36" height="36" viewBox="0 0 40 40" fill="var(--mint)" aria-hidden="true"><path d="M20 1 39 11 20 21 1 11zm0 6-8 4 8 4 8-4z" fill-rule="evenodd"/><path d="m1 16 19 10 19-10v6L20 32 1 22z" opacity=".8"/><path d="m1 26 19 10 19-10v4L20 40 1 30z" opacity=".5"/></svg>'
const esc=v=>String(v??'—').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';')
const num=v=>v==null||!Number.isFinite(Number(v))?'—':Number(v).toLocaleString('en-US',{maximumFractionDigits:2})
const short=s=>!s?'—':esc(s.length>19?s.slice(0,9)+'…'+s.slice(-6):s)
const time=s=>s&&Number.isFinite(Date.parse(s))?new Date(s).toISOString().slice(11,19):'—'
const palette=['var(--mint)','var(--blue)','var(--violet)','var(--gold)','#f586a2','#57bdd0','#94ca78','#c597e0']
const labels={overview:'Overview',nodes:'Nodes',blocks:'Blocks',clients:'Clients',upgrades:'Upgrades','pq-progress':'PQ progress',detail:'Block details'}
const dimensions={accounts:'Accounts',consensus:'Consensus',oldKeys:'Old keys',apps:'Applications',data:'Data',proofs:'Proofs',bridges:'Bridges',network:'Network'}
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null
function line(values,w,h,max,min=0){
 return values.map((v,i)=>v==null?'':(i&&values[i-1]!=null?'L':'M')+(i*w/(values.length-1)).toFixed(2)+' '+(h-(v-min)*h/(max-min||1)).toFixed(2)).join(' ')
}
function spark(a,color,id){
 if(a.length<2||a.some(v=>v==null))return ''
 const path=line(a,100,32,Math.max(...a),Math.min(...a))
 return `<svg class="spark" viewBox="0 -2 100 43" aria-hidden="true"><defs><linearGradient id="s${id}" x2="0" y2="1"><stop stop-color="${color}" stop-opacity=".28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs><path d="${path} L100 40 H0Z" fill="url(#s${id})"/><path d="${path}" stroke="${color}" fill="none" stroke-width="2" stroke-linejoin="round"/></svg>`
}
export function mount(root,source){
 const preview=!!source.sample
 let view,net,filter='',family='',metric='tx',limit=60,day=false,auto=false
 let data,rows=[],values=[],windowBlocks=[],loading=false,disposed=false
 try{day=localStorage.getItem('sky-theme')==='light';auto=!preview&&sessionStorage.getItem('sky-refresh')==='on'}catch{}
 const $=s=>root.querySelector(s)
 const url=(v,n=net,f='')=>{
  const path=['upgrades','pq-progress','detail'].includes(v)?'/network/'+(v==='detail'?'blocks':v):'/'
  const query=new URLSearchParams()
  if(n)query.set('net',n)
  if(path==='/'&&v!=='overview')query.set('view',v)
  if(f)query.set('client',f)
  return (preview?'#':'')+path+(query.size?'?'+query:'')
 }
 const name=id=>esc(source.names[id]||('Chain '+id))
 const link=(v,t,n=net,f='')=>`<a class="link" href="${esc(url(v,n,f))}">${esc(t)}</a>`
 function navigate(){
  const u=new URL(preview?location.hash.slice(1)||'/':location.pathname+location.search,'https://skynet.xdcindia.com')
  const p=u.pathname.split('/').pop()
  const tab=p==='blocks'?'detail':p||u.searchParams.get('view')
  view=Object.hasOwn(labels,tab)?tab:'overview'
  const id=Number(u.searchParams.get('net'))
  net=Number.isSafeInteger(id)&&id>0?id:(['detail','upgrades','pq-progress'].includes(view)?50:0)
  family=view==='nodes'?(u.searchParams.get('client')||''):''
  filter=''
  load()
  window.scrollTo(0,0)
 }
 const chain=()=>net||50
 async function api(path){
  const r=await fetch('/api/v1/'+path,{signal:AbortSignal.timeout(12000)})
  if(!r.ok)throw Error('Unavailable')
  return (await r.json()).data
 }
 async function load(){
  if(!preview&&loading)return
  loading=true
  if(preview)data=source.sample(chain())
  else{
   data={nodes:source.nodes,blocks:[],pq:null,tip:null}
   render()
   try{
    if(view==='pq-progress')data.pq=(await api('chain/pq-progress')).chains.find(c=>c.chainId===chain())
    else if(view==='upgrades')data.tip=(await api('stats/chain-tip?chainId='+chain())).lastBlockNumber
    else if(['overview','blocks','detail'].includes(view))data.blocks=(await api('chain/blocks?chainId='+chain()+'&limit=150')).blocks||[]
   }catch{data.error=true}
  }
  loading=false
  if(!disposed)render()
 }
 const table=(titles,body)=>`<div class="scroll" tabindex="0"><table><thead><tr>${titles.map(t=>'<th>'+t+'</th>').join('')}</tr></thead><tbody>${body||'<tr><td colspan="'+titles.length+'">'+(loading?'Loading observations…':'No matching observations.')+'</td></tr>'}</tbody></table></div>`
 function stats(ns,bs){
  const a=bs.slice(0,22).reverse(),times=a.slice(1).map((b,i)=>interval(b,a[i]))
  const active=ns.filter(n=>n.active)
  const latency=active.map(n=>n.latencyMs).filter(v=>v!=null)
  const peers=active.map(n=>n.peers).filter(v=>v!=null)
  return '<div class="grid">'+[
   ['cube','Latest block',num(bs[0]?.number),name(chain()),a.map(b=>b.number),'detail','Block heights'],
   ['nodes','Active nodes',data.nodes==null?'—':num(active.length),num(ns.length)+' in sample',peers.slice(-20),'nodes','Peer counts across active nodes'],
   ['clock','Avg. block time',num(mean(times.filter(v=>v!=null)))+(times.some(v=>v!=null)?' s':''),'Recent blocks',times,'blocks','Block intervals'],
   ['pulse','RPC latency',num(mean(latency))+(latency.length?' ms':''),'Active node mean',latency.slice(-20),'nodes','Latency across active nodes']
  ].map(([k,t,v,s,x,d,h],i)=>`<a class="stat" href="${url(d,d==='detail'?chain():net)}" title="${h}"><div class="flex"><span class="tile" style="--ink:${palette[i]}">${icon(k)}</span>${t}</div><strong>${v}</strong><small>${s}</small>${spark(x,palette[i],i)}</a>`).join('')+'</div>'
 }
 function interval(b,older){
  if(!b.timestamp||!older.timestamp)return null;const d=(Date.parse(b.timestamp)-Date.parse(older.timestamp))/1000
  return b.number-older.number===1&&d>=0?d:null
 }
 function chart(bs){
  windowBlocks=bs.slice(0,limit).reverse()
  values=windowBlocks.map((b,i)=>metric==='tx'?b.txCount:i?interval(b,windowBlocks[i-1]):null)
  const valid=values.filter(x=>x!=null)
  const max=Math.max(4,Math.ceil(Math.max(...valid)/4)*4)
  const path=line(values,640,170,max)
  const buttons=(a,key,active)=>'<div class="seg flex">'+Object.entries(a).map(([k,t])=>`<button data-${key}="${k}" aria-pressed="${k===String(active)}">${t}</button>`).join('')+'</div>'
  return `<section class="pad"><div class="flex between"><h2>Network activity</h2>${buttons({tx:'Transactions',time:'Block time'},'metric',metric)}</div>
   <div class="flex between"><div><strong class="big">${num(metric==='tx'&&valid.length?valid.reduce((a,b)=>a+b,0):mean(valid))}${metric==='time'&&valid.length?' s':''}</strong><small>${metric==='tx'?'Transactions across '+valid.length+' blocks':'Mean of '+valid.length+' intervals'} · ${name(chain())}</small></div>
   <select aria-label="Block window" id="limit">${[30,60,120].map(n=>`<option value="${n}" ${limit===n?'selected':''}>Last ${n}</option>`).join('')}</select></div>
   ${valid.length>1?`<div class="graph"><svg class="chart" tabindex="0" role="img" aria-label="Recent ${metric==='tx'?'transactions per block':'block intervals in seconds'}. Use left and right keys to inspect." viewBox="0 0 688 204" preserveAspectRatio="none">
   <defs><linearGradient id="area" x2="0" y2="1"><stop stop-color="var(--mint)" stop-opacity=".38"/><stop offset="1" stop-color="var(--mint)" stop-opacity=".015"/></linearGradient></defs>
   <g transform="translate(36,9)" font-size="12" fill="var(--sub)">
   ${[0,1,2,3,4].map(i=>`<path d="M0 ${i*42.5}h640" stroke="var(--line)" stroke-dasharray="4 4"/><text x="-8" y="${4+i*42.5}" text-anchor="end">${num(max-i*max/4)}</text><text x="${i*160}" y="192" text-anchor="${i===0?'start':i===4?'end':'middle'}">${time(windowBlocks[Math.round(i*(values.length-1)/4)].timestamp)}</text>`).join('')}
   ${valid.length===values.length||metric==='time'&&valid.length===values.length-1?`<path d="${path} L640 170 H${metric==='tx'?0:640/(values.length-1)}Z" fill="url(#area)"/>`:''}
   <path d="${path}" stroke="var(--mint)" stroke-width="2.6" stroke-linejoin="round" fill="none"/><path id="cross" stroke="var(--sub)" stroke-dasharray="4 4"/></g></svg><div class="tip" hidden></div></div>`:`<p style="padding:65px 0">${loading?'Loading recent blocks…':'Insufficient block measurements for a trend.'}</p>`}</section>`
 }
 function donut(ns){
  const counts=new Map()
  ns.forEach(n=>counts.set(n.family,(counts.get(n.family)||0)+1))
  const families=[...counts].sort((a,b)=>b[1]-a[1])
  const list=view==='clients'||families.length<=5?families:[...families.slice(0,4),['Other',families.slice(4).reduce((a,b)=>a+b[1],0)]]
  let offset=0
  return `<section class="pad"><div class="flex between"><h2>Client diversity</h2>${view==='clients'?link('nodes','View nodes'):link('clients','View all')}</div>
  <div class="ring"><svg viewBox="0 0 120 120" width="100%"><circle cx="60" cy="60" r="50" fill="none" stroke="var(--soft)" stroke-width="14"/>${list.map(([f,n],i)=>{
   const size=100*n/ns.length,start=offset;offset+=size
   return `<circle cx="60" cy="60" r="50" fill="none" pathLength="100" stroke="${palette[i%8]}" stroke-width="14" stroke-dasharray="${Math.max(.1,size-(list.length>1?.8:0))} 100" stroke-dashoffset="${-start}" transform="rotate(-90 60 60)"><title>${esc(f)} · ${n}</title></circle>`
  }).join('')}</svg><div class="center"><b>${families.length}</b><small>Clients</small></div></div>
  ${list.map(([f,n],i)=>`<a class="legend" href="${esc(f==='Other'&&view!=='clients'?url('clients'):url('nodes',net,f))}"><i class="dot" style="color:${palette[i%8]}"></i>${esc(f)}<span class="end muted">${n}</span><b>${num(Math.round(1000*n/ns.length)/10)}%</b></a>`).join('')||'<p>No reporting nodes</p>'}</section>`
 }
 function listing(){
  const nodes=view==='nodes'||view==='clients',wide=view==='detail'
  const items=rows.map((r,i)=>[r,i]).filter(([r])=>Object.values(r).join(' ').toLowerCase().includes(filter.toLowerCase()))
  return table(nodes?['Node','Network','Status','Client','Block','Peers','Latency']:['Block','Time (UTC)','Transactions','Gas used','Producer','Block hash',...(wide?['EL bytes','CL bytes','Slot','QC']:[])],items.map(([r,i])=>{
   const inspect=t=>`<button data-row="${i}">${t}</button>`
   const fields=nodes?[inspect(esc(r.name)),name(r.chainId),`<span class="pill ${r.active&&!r.syncing?'':'warn'}">${!r.active?'Inactive':r.syncing?'Syncing':'Active'}</span>`,esc(r.family),num(r.blockNumber),num(r.peers),num(r.latencyMs)+(r.latencyMs==null?'':' ms')]:
   [inspect('#'+num(r.number)),time(r.timestamp),num(r.txCount),num(r.gasUsed),short(r.miner),'<span class="mono">'+short(r.hash)+'</span>',...(wide?[num(r.elSizeBytes),num(r.clSizeBytes),num(r.slot),esc(r.qc?.kind)]:[])]
   return '<tr>'+fields.map(v=>'<td>'+v+'</td>').join('')+'</tr>'
  }).join(''))
 }
 function protocol(){
  if(view==='pq-progress')return '<section><div class="pad"><h2>Post-quantum readiness</h2><p>Expand a dimension to review the evidence for '+name(chain())+'.</p></div>'+Object.entries(dimensions).map(([k,title])=>{
   const cell=data.pq?.cells?.[k]
   return `<details><summary>${title} <span class="pill">${esc(cell?.stage||(loading?'Loading':'No data'))}</span></summary><p>${esc(cell?.detail||'No evidence available in this snapshot.')}</p><small>${esc(cell?.source?.label||cell?.basis||'')}</small></details>`
  }).join('')+'</section>'
  const schedule=source.schedules.find(s=>s.chainId===chain())
  return '<section><div class="pad"><h2>Fork schedule</h2><p>Observed tip · '+num(data.tip)+'</p></div>'+(schedule?table(['Upgrade','Activation block','Status','Notes'],schedule.upgrades.map(u=>'<tr><td>'+esc(u.name)+'</td><td>'+num(u.block)+'</td><td>'+(u.block==null?'Unscheduled':data.tip==null?'Tip unknown':u.block<=data.tip?'Reached':'Scheduled')+'</td><td>'+esc(u.note||u.alias)+'</td></tr>').join('')):'<p class="pad">No explicit schedule for this chain.</p>')+'</section>'
 }
 function render(){
  const ns=(data.nodes||[]).filter(n=>(!net||n.chainId===net)&&(!family||family===n.family))
  const bs=data.blocks,home=view==='overview',nodes=['nodes','clients'].includes(view),proto=['pq-progress','upgrades'].includes(view)
  rows=nodes?ns:home?bs.slice(0,6):bs
  const page=view==='detail'?'blocks':view
  const classic=preview?'https://skynet.xdcindia.com'+url(view,net,family).slice(1):location.pathname+location.search+(location.search?'&':'?')+'classic=1'
  const names={...source.names}
  if(!preview)for(const n of data.nodes||[])if(n.chainId&&!names[n.chainId])names[n.chainId]='Chain '+n.chainId
  if(net&&!names[net])names[net]='Chain '+net
  root.innerHTML=`<div id="atlas" class="${day?'day':''}"><header><div class="wrap flex"><a class="logo" href="${url('overview')}">${logo}SkyNet</a>
  <nav>${Object.keys(labels).slice(0,6).map(v=>`<a class="${page===v?'on':''}" ${page===v?'aria-current="page"':''} href="${url(v,['upgrades','pq-progress'].includes(v)?chain():net)}">${labels[v]}</a>`).join('')}</nav>
  <div class="flex end"><select id="net" aria-label="Network">${proto||view==='detail'?'':'<option value="0">All networks</option>'}${Object.entries(names).map(([id,n])=>`<option value="${Number(id)}" ${net===+id?'selected':''}>${esc(n)} · ${Number(id)}</option>`).join('')}</select><button class="btn" id="theme" aria-label="Switch color theme">${icon('theme')}</button></div></div></header>
  <div class="wrap"><div class="flex between title"><div><div class="flex"><h1>${home?'Network overview':view==='clients'?'Client diversity':labels[view]}</h1><span class="pill ${preview||data.error?'warn':''}">${preview?'Sample data':loading?'Loading':data.error?'Partial data':'Snapshot'}</span></div>
  <p>${net?name(net):'All networks'} · ${nodes?'Reporting nodes by client family':proto?'Chain ID '+chain():name(chain())+' block activity'}${preview?'':' · '+esc(source.asOf)+' UTC'}</p></div>
  <div class="flex">${preview?'':'<button class="btn" id="auto" aria-pressed="'+auto+'">Auto · '+(auto?'30s':'Off')+'</button>'}<button class="btn" id="reload">${icon('reload')} Refresh</button><button class="btn" id="export">${icon('export')} Export</button></div></div>
  ${data.error||data.nodes==null?'<p class="pad">Some observations are unavailable. Refresh to retry.</p>':''}
  ${home?stats(ns,bs):''}
  ${home||view==='clients'?`<div class="grid split">${home?chart(bs):`<section class="pad"><h2>Node share by client</h2><p>Shares represent reporting nodes, independent of stake or voting weight.</p>${[...new Set(ns.map(n=>n.family))].map(f=>{const count=ns.filter(n=>n.family===f).length;return '<div style="margin-top:15px">'+link('nodes',f+' · '+count,net,f)+'<div style="background:var(--soft);border-radius:6px"><div style="height:9px;margin-top:6px;border-radius:6px;background:var(--mint);width:'+100*count/ns.length+'%"></div></div></div>'}).join('')}</section>`}${donut(ns)}</div>`:view==='blocks'?chart(bs):''}
  ${proto?protocol():`<section><div class="flex between pad"><h2>${nodes?'Reporting nodes':'Latest blocks'}${family?' · '+esc(family):''}</h2>${home?link('blocks','View all blocks'):`<div class="flex between">${family?link('nodes','Clear client'):view==='blocks'?link('detail','Block details',chain()):view==='detail'?link('blocks','Activity'):''}<input type="search" aria-label="Filter rows" placeholder="Search ${nodes?'nodes':'blocks'}…" value="${esc(filter)}"></div>`}</div><div id="list">${listing()}</div></section>`}
  <footer class="flex between"><span>SkyNet · XDC Network</span><div class="flex"><a href="${esc(classic)}">${preview?'Open production':'Classic view'}</a> · <a href="${preview?'https://skynet.xdcindia.com':''}/pages">All pages</a></div></footer></div>
  <dialog><div class="flex between"><h2>Observation details</h2><button class="btn" aria-label="Close" id="close">${icon('close')}</button></div><dl></dl></dialog></div>`
  $('#theme').onclick=()=>{day=!day;$('#atlas').classList.toggle('day',day);try{localStorage.setItem('sky-theme',day?'light':'dark')}catch{}}
  $('#net').onchange=e=>location.href=url(view,+e.target.value)
  if($('#auto'))$('#auto').onclick=()=>{
   auto=!auto
   try{sessionStorage.setItem('sky-refresh',auto?'on':'off')}catch{}
   $('#auto').textContent='Auto · '+(auto?'30s':'Off')
   $('#auto').setAttribute('aria-pressed',String(auto))
  }
  $('#reload').onclick=()=>preview?load():location.reload()
  $('#export').onclick=()=>{
   const payload={sample:preview,network:net,view,nodes:ns,blocks:bs,pq:data.pq,tip:data.tip,schedule:source.schedules.find(s=>s.chainId===chain())}
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}));a.download='skynet-'+view+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)
  }
  if($('input'))$('input').oninput=e=>{filter=e.target.value;$('#list').innerHTML=listing()}
  $('#close').onclick=()=>$('dialog').close()
  if($('#list'))$('#list').onclick=e=>{
   const btn=e.target.closest('[data-row]');if(!btn)return
   $('dl').innerHTML=Object.entries(rows[+btn.dataset.row]).map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v&&typeof v==='object'?JSON.stringify(v):v)+'</dd>').join('')
   $('dialog').showModal()
  }
  if($('#limit'))$('#limit').onchange=e=>{limit=+e.target.value;render()}
  root.querySelectorAll('[data-metric]').forEach(b=>b.onclick=()=>{metric=b.dataset.metric;render()})
  const chartEl=$('.chart')
  if(chartEl){
   let index=values.length-1
   const show=i=>{
    index=Math.max(0,Math.min(values.length-1,i))
    const x=index/(values.length-1),tip=$('.tip')
    tip.hidden=false;tip.style.left=Math.min(55,x*85)+'%'
    tip.textContent='#'+num(windowBlocks[index].number)+' · '+num(values[index])+(metric==='tx'?' tx':' s')
    $('#cross').setAttribute('d','M'+640*x+' 0v170')
   }
   chartEl.onpointermove=e=>show(Math.round((e.offsetX/chartEl.clientWidth*688-36)/640*(values.length-1)))
   chartEl.onkeydown=e=>{if(['ArrowRight','ArrowLeft'].includes(e.key)){e.preventDefault();show(index+(e.key==='ArrowRight'?1:-1))}}
   chartEl.onblur=chartEl.onpointerleave=()=>{$('.tip').hidden=true;$('#cross').removeAttribute('d')}
  }
 }
 if(preview)window.addEventListener('hashchange',navigate)
 navigate()
 const timer=preview?null:setInterval(()=>{
  if(auto&&!document.hidden&&!loading&&!filter&&!$('dialog')?.open&&!root.querySelector('input:focus,select:focus,details[open],.chart:focus,.chart:hover')&&window.scrollY<50)location.reload()
 },30000)
 return ()=>{clearInterval(timer);disposed=true;window.removeEventListener('hashchange',navigate);root.replaceChildren()}
}
