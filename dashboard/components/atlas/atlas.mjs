const paths={
 search:'M17 17l5 5M19 11a8 8 0 1 1-16 0 8 8 0 1 1 16 0',
 export:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
 theme:'M21 13A9 9 0 0 1 11 3 9 9 0 1 0 21 13Z',
 reload:'M20 11a8 8 0 1 0-2 7M20 4v7h-7',
 close:'M6 6l12 12M18 6 6 18'
}
const icon=k=>`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[k]}"/></svg>`
const esc=v=>String(v??'—').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';')
const formatter=new Intl.NumberFormat('en-US',{maximumFractionDigits:2})
const num=v=>v==null||!Number.isFinite(Number(v))?'—':formatter.format(Number(v))
const short=s=>!s?'—':esc(s.length>19?s.slice(0,9)+'…'+s.slice(-6):s)
const time=s=>s&&Number.isFinite(Date.parse(s))?new Date(s).toISOString().slice(11,19):'—'
const palette=['var(--mint)','#52b7ee','#2dc7a4','#f7b752','#f4879b','#57bdd0','#94ca78','#c597e0']
const labels={overview:'Network',nodes:'Nodes',blocks:'Blocks',clients:'Clients',upgrades:'Upgrades','pq-progress':'Quantum',detail:'Block details'}
const dimensions={accounts:'Accounts',consensus:'Consensus',oldKeys:'Old keys',apps:'Applications',data:'Data',proofs:'Proofs',bridges:'Bridges',network:'Network'}
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null
// Only canonical labels from SkyNet's client parser can select an asset.
// Custom clients get a neutral initial, never an inferred brand or external URL.
const brands=new Map([
 ['XDC','xdc-logo'],['Geth','geth'],['Nethermind','nethermind'],
 ['Reth','reth'],['Erigon','erigon'],['Besu','besu'],
 ...['xOne','xOne (Rust)','xOne (TS)','xOne (C++)','xOne (Py)'].map(label=>[label,'xone'])
])
export function clientMark(label){return brands.get(label)}
export function chainMark(symbol){
 if(symbol==='XDC'||symbol==='TXDC')return 'xdc-logo'
 if(symbol==='ETH')return 'ethereum'
}
export function countBy(nodes,key){
 const counts=new Map()
 for(const n of nodes)counts.set(n[key],(counts.get(n[key])||0)+1)
 return [...counts].sort((a,b)=>b[1]-a[1])
}
export function status(n){
 return !n.active?'Inactive':n.syncing?'Syncing':'Active'
}
export function interval(b,older){
 if(!b.timestamp||!older.timestamp||b.number-older.number!==1)return null
 const ms=Date.parse(b.timestamp)-Date.parse(older.timestamp)
 return ms>=0?ms/1000:null
}
export function selectNodes(nodes,net,family){
 return nodes.filter(n=>(!net||n.chainId===net)&&(!family||n.family===family))
}

function matcher(term){
 const q=term.trim().toLowerCase()
 const height=/^#?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(q)?q.replace(/^#/,'').replaceAll(',',''):null
 return item=>{
  if(!q)return false
  if(Object.hasOwn(item,'name'))return !q.startsWith('#')&&(!!item.name?.toLowerCase().includes(q)||!!item.family?.toLowerCase().includes(q))
  if(height!==null)return String(item.number)===height
  return !!item.hash?.toLowerCase().includes(q)||!!item.miner?.toLowerCase().includes(q)
 }
}
export function matches(item,term){return matcher(term)(item)}
const pageSize=50
export function rowPage(rows,term,page){
 const q=term.trim().toLowerCase()
 const first=page*pageSize
 const found=[]
 if(!q){
  for(let i=first;i<Math.min(rows.length,first+pageSize);i++)found.push(i)
  return {found,total:rows.length}
 }
 const match=matcher(q)
 const numeric=/^[#0-9,]+$/.test(q)
 let total=0
 for(let i=0;i<rows.length;i++){
  const r=rows[i]
  const node=Object.hasOwn(r,'name')
  if(!match(r)){
   if(!node&&numeric)continue
   if(!(node&&status(r).toLowerCase().startsWith(q))&&!Object.values(r).join(' ').toLowerCase().includes(q))continue
  }
  if(total>=first&&found.length<pageSize)found.push(i)
  total++
 }
 return {found,total}
}
export function stageTone(stage){
 if(stage==='Classical')return 'classical'
 if(['Devnet','Public testnet','Live on mainnet'].includes(stage))return 'observed'
 if(['Already PQ','On by default'].includes(stage))return 'adopted'
 if(['Research','Draft spec'].includes(stage))return 'reported'
 return ''
}
export function hasSource(cell){
 return ['measured','declared','issue','schedule'].includes(cell?.source?.kind)
}
export function mount(root,source){
 const preview=!!source.sample
 const v3=location.pathname.replace(/\/$/,'')==='/v3'
 let rowIndex=0,compareId,layer,view,net,filter='',family='',metric='tx',limit=60,day=true,auto=false
 let data,rows=[],values=[],windowBlocks=[],loading=false,disposed=false
 try{day=localStorage.getItem('sky-theme')!=='dark';auto=!preview&&(v3?sessionStorage.getItem('sky-refresh')!=='off':sessionStorage.getItem('sky-refresh')==='on')}catch{}
 const $=s=>root.querySelector(s)
 const url=(v,n=net,f='')=>{
  const path=['upgrades','pq-progress','detail'].includes(v)?'/network/'+(v==='detail'?'blocks':v):'/'
  const query=new URLSearchParams()
  if(n||v3||preview)query.set('net',n)
  if((v3||path==='/')&&v!=='overview')query.set('view',v)
  if(f)query.set('client',f)
  return (preview?'#':'')+(v3?'/v3':path)+(query.size?'?'+query:'')
 }
 const name=id=>esc(source.names[id]||(id==null?'Unknown network':'Chain '+id))
 const mark=(key,label)=>{
  const src=key&&source.marks[key]
  if(!src)return `<span class="mark initial" aria-hidden="true">${esc(Array.from(label||'?')[0])}</span>`
  return `<img class="mark ${key}" src="${esc(src)}" alt="" width="24" height="24">`
 }
 const network=id=>`<span class="brand">${mark(chainMark(source.symbols[id]),source.names[id])}${name(id)}</span>`
 const client=f=>`<span class="brand">${mark(clientMark(f),f)}${esc(f)}</span>`
 const link=(v,t,n=net,f='')=>`<a class="link" href="${esc(url(v,n,f))}">${esc(t)}</a>`
 function navigate(){
  const u=new URL(preview?location.hash.slice(1)||'/':location.pathname+location.search,'https://skynet.xdcindia.com')
  const p=v3?'':u.pathname.split('/').pop()
  compareId=Number(u.searchParams.get('compare'))
  layer=u.searchParams.get('layer')
  const tab=p==='blocks'?'detail':p||u.searchParams.get('view')
  view=Object.hasOwn(labels,tab)?tab:'overview'
  const raw=u.searchParams.get('net')??((v3||preview)?'50':'')
  const id=/^\d+$/.test(raw)?Number(raw):0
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
  rowIndex=0
  loading=true
  if(preview){
   data=source.sample(chain())
   data.chains=Object.keys(source.names).map(id=>({chainId:+id,label:source.names[id],...source.samplePq(+id)}))
  }
  else{
   data={nodes:source.nodes,blocks:[],pq:null,tip:null}
   if(view==='overview'||view==='pq-progress'){
    data.pqLoading=true
    api('chain/pq-progress').then(result=>{
     data.chains=result.chains
     data.checkedAt=result.checkedAt
     data.pq=result.chains.find(c=>c.chainId===chain())
     data.pqPartial=!!result.errors?.length
    }).catch(()=>{data.pqError=true}).finally(()=>{
     data.pqLoading=false
     if(disposed)return
     if(view==='overview'&&$('#quantum'))$('#quantum').innerHTML=quantum()
     if(view==='pq-progress'){loading=false;render()}
    })
   }
   if(view==='pq-progress'){render();return}
   if(!['nodes','clients'].includes(view))render()
   try{
    if(view==='upgrades')data.tip=(await api('stats/chain-tip?chainId='+chain())).lastBlockNumber
    else if(['overview','blocks','detail'].includes(view))data.blocks=(await api('chain/blocks?chainId='+chain()+'&limit=150')).blocks||[]
   }catch{data.error=true}
  }
  loading=false
  if(!disposed)render()
 }
 const table=(titles,body)=>`<div class="scroll" tabindex="0"><table><thead><tr>${titles.map(t=>'<th>'+t+'</th>').join('')}</tr></thead><tbody>${body||'<tr><td colspan="'+titles.length+'">'+(loading?'Loading observations…':'No matching observations.')+'</td></tr>'}</tbody></table></div>`
 function health(ns){
  if(data.nodes==null)return '<section class="pad"><h2>Node health</h2><p>Node data unavailable.</p></section>'
  const counts={Active:0,Syncing:0,Inactive:0}
  for(const node of ns)counts[status(node)]++
  return `<section class="pad health"><div class="flex between"><h2>Node health</h2>${view==='nodes'?'<small>'+esc(family||source.names[net]||'All networks')+'</small>':link('nodes','View nodes')}</div>
  <div class="total"><b>${counts.Active+counts.Syncing}</b><span> / ${ns.length} online</span></div>
  <div class="matrix" tabindex="0" style="--cols:${Math.min(17,Math.max(8,Math.ceil(ns.length/4)))}">${ns.slice(0,136).map((n,i)=>`<button class="${status(n)}" data-node="${i}" title="${esc(n.name)} · ${status(n)}" aria-label="Inspect ${esc(n.name)}, ${status(n)}"></button>`).join('')||'<p>No reporting nodes</p>'}</div>
  ${ns.length>136?'<small>Showing the first 136 nodes. Search the full table below.</small>':''}
  <div class="key flex between">${['Active','Syncing','Inactive'].map(s=>`<span><i class="${s}"></i>${s} <b>${counts[s]}</b></span>`).join('')}</div></section>`
 }
 function stats(ns,bs){
  const times=bs.slice(0,30).map((b,i)=>bs[i+1]?interval(b,bs[i+1]):null).filter(v=>v!=null)
  const latency=ns.filter(n=>n.active&&n.chainId===chain()&&n.latencyMs!=null).map(n=>n.latencyMs)
  return `  <section class="readings">
   <a href="${url('detail',chain())}">Latest block<b>${bs.length?'#':''}${num(bs[0]?.number)}</b></a>
   <a href="${url('blocks',chain())}">Avg. block time<b>${num(mean(times))}${times.length?' s':''}</b></a>
   <a href="${url('nodes',chain())}">Avg. RPC latency<b>${num(mean(latency))}${latency.length?' ms':''}</b></a>
   <a href="${url('nodes')}">Active nodes<b>${data.nodes==null?'—':num(ns.filter(n=>status(n)==='Active').length)}</b></a>
  </section>
  <div class="grid telemetry">${activity(ns,bs)}<section id="quantum" class="pad" aria-live="polite">${quantum()}</section></div>
  <form class="flex lookup" role="search">${icon('search')}<input type="search" maxlength="128" aria-label="Search blocks, producers, nodes or clients" placeholder="Block number, hash, producer, node or client" ${loading?'disabled':''}><button class="btn" ${loading?'disabled':''}>Search</button></form>
  <p class="scope">${network(chain())} · ${bs.length} recent blocks · ${net?'Selected network':'All networks'} · ${data.nodes==null?'Nodes unavailable':ns.length+' reporting nodes'}</p>
  <div id="results" aria-live="polite"></div>
`
 }
 function chart(bs){
  windowBlocks=bs.slice(0,limit).reverse()
  values=windowBlocks.map((b,i)=>metric==='tx'?b.txCount:i?interval(b,windowBlocks[i-1]):null)
  const valid=values.filter(x=>x!=null)
  const max=Math.max(4,Math.ceil(Math.max(...valid)/4)*4)
  const barWidth=640/Math.max(1,values.length)
  const buttons=(a,key,active)=>'<div class="seg flex">'+Object.entries(a).map(([k,t])=>`<button data-${key}="${k}" aria-pressed="${k===String(active)}">${t}</button>`).join('')+'</div>'
  return `<section class="pad activity"><div class="flex between"><h2>Network activity</h2>${buttons({tx:'Transactions',time:'Block time'},'metric',metric)}</div>
   <div class="flex between"><div><strong class="big">${num(metric==='tx'&&valid.length?valid.reduce((a,b)=>a+b,0):mean(valid))}${metric==='time'&&valid.length?' s':''}</strong><small>${metric==='tx'?'Transactions across '+valid.length+' blocks':'Mean of '+valid.length+' intervals'} · ${name(chain())}</small></div>
   <select aria-label="Block window" id="limit">${[30,60,120].map(n=>`<option value="${n}" ${limit===n?'selected':''}>Last ${n}</option>`).join('')}</select></div>
   ${valid.length>1?`<div class="graph"><svg class="chart" tabindex="0" role="img" aria-label="Recent ${metric==='tx'?'transactions per block':'block intervals in seconds'}. Use left and right keys to inspect." viewBox="0 0 688 204" preserveAspectRatio="none">
   <g transform="translate(36,9)" font-size="12" fill="var(--sub)">
   ${[0,1,2,3,4].map(i=>`<path d="M0 ${i*42.5}h640" stroke="var(--line)" stroke-dasharray="4 4"/><text x="-8" y="${4+i*42.5}" text-anchor="end">${num(max-i*max/4)}</text><text x="${i*160}" y="192" text-anchor="${i===0?'start':i===4?'end':'middle'}">${time(windowBlocks[Math.round(i*(values.length-1)/4)].timestamp)}</text>`).join('')}
   ${values.map((v,i)=>v==null?'':`<rect x="${i*barWidth+1}" y="${170-170*v/max}" width="${barWidth-2}" height="${170*v/max}" rx="${Math.min(3,barWidth/3)}" fill="var(--mint)" opacity="${.56+.44*v/max}"/>`).join('')}
   <path id="cross" stroke="var(--sub)" stroke-dasharray="4 4"/></g></svg><div class="tip" hidden></div></div>`:`<p style="padding:65px 0">${loading?'Loading recent blocks…':'Insufficient block measurements for a trend.'}</p>`}</section>`
 }
 function distribution(ns){
  if(data.nodes==null)return '<section class="pad"><h2>Client diversity</h2><p>Node data unavailable.</p></section>'
  const families=countBy(ns,'family')
  const full=view==='clients'
  return `<section class="pad clients ${full?'complete':''}"><div class="flex between"><h2>${full?'Reporting nodes by client':'Client diversity'}</h2>${full?link('nodes','View nodes'):link('clients','View all')}</div>
  <div class="total"><b>${families.length}</b> client families${full?' · Share of reporting nodes, independent of stake':''}</div>
  <div class="segments">${families.map(([f,n],i)=>`<i style="flex:${n};background:${palette[i%palette.length]}" title="${esc(f)} · ${n} ${n===1?'node':'nodes'}"></i>`).join('')}</div>
  <div class="familyList">${families.map(([f,n],i)=>`<a class="legend" href="${esc(url('nodes',net,f))}"><i class="dot" style="color:${palette[i%palette.length]}"></i>${client(f)}<span class="end muted" data-unit="${n===1?' node':' nodes'}">${n}</span><b>${num(Math.round(1000*n/ns.length)/10)}%</b></a>`).join('')||'<p>No reporting nodes</p>'}</div></section>`
 }
 function listing(){
  const nodes=view==='nodes'||view==='clients',wide=view==='detail',compact=view==='overview'
  if(nodes&&data.nodes==null)return '<p class="pad">Node data unavailable.</p>'
  if(!nodes&&data.error)return '<p class="pad">Block data unavailable.</p>'
  const {found,total}=rowPage(rows,filter,rowIndex)
  const first=rowIndex*pageSize
  const pager=total<=pageSize?'':`<div class="pager flex between"><span aria-live="polite">${num(first+1)}–${num(first+found.length)} of ${num(total)}</span>
   <div class="flex"><button class="btn" data-page="-1" ${rowIndex?'':'disabled'}>Previous</button>
   <button class="btn" data-page="1" ${first+found.length<total?'':'disabled'}>Next</button></div></div>`
  return pager+table(nodes?['Node','Network','Status','Client','Block','Peers','Latency']:compact?['Block','UTC','Txs','Producer']:['Block','Time (UTC)','Transactions','Gas used','Producer','Block hash',...(wide?['EL bytes','CL bytes','Slot','QC']:[])],found.map(i=>{
   const r=rows[i]
   const inspect=t=>`<button data-row="${i}">${t}</button>`
   const fields=nodes?[inspect(esc(r.name)),network(r.chainId),`<span class="pill ${r.active&&!r.syncing?'':'warn'}">${status(r)}</span>`,client(r.family),num(r.blockNumber),num(r.peers),num(r.latencyMs)+(r.latencyMs==null?'':' ms')]:
   compact?[inspect('#'+num(r.number)),time(r.timestamp),num(r.txCount),short(r.miner)]:
   [inspect('#'+num(r.number)),time(r.timestamp),num(r.txCount),num(r.gasUsed),short(r.miner),'<span class="mono">'+short(r.hash)+'</span>',...(wide?[num(r.elSizeBytes),num(r.clSizeBytes),num(r.slot),esc(r.qc?.kind)]:[])]
   return '<tr>'+fields.map(v=>'<td>'+v+'</td>').join('')+'</tr>'
  }).join(''))
 }
 function activity(ns,bs){
  const recent=bs.slice(0,48).reverse()
  const peak=Math.max(1,...recent.map(b=>b.txCount??0))
  const online=ns.filter(n=>n.active).length
  const count=recent.filter(b=>b.txCount!=null).length
  return `<section class="pulse pad">
   <div class="flex between"><h2>Block activity</h2>${link('blocks','Explore blocks →',chain())}</div>
   <div class="flex between"><span class="pulseNumber">${count?num(recent.reduce((n,b)=>n+(b.txCount??0),0)):'—'}</span><span>Transactions · ${count} of ${recent.length} blocks</span></div>
   <div class="columns" role="group" aria-label="Recent blocks, oldest first. Use the left and right arrow keys.">${recent.map((b,i)=>`<button data-block="${i}" tabindex="${i===recent.length-1?0:-1}" style="--h:${b.txCount==null?0:Math.max(2,b.txCount/peak*100)}%" aria-label="Block ${num(b.number)}, ${num(b.txCount)} transactions" title="#${num(b.number)} · ${num(b.txCount)} tx"></button>`).join('')||'<span>No recent blocks</span>'}</div>
   <div class="flex between"><span>${time(recent[0]?.timestamp)} UTC</span><span>${time(recent.at(-1)?.timestamp)} UTC</span></div>
   <a class="online flex between" href="${url('nodes')}"><span>Nodes online${net?'':' · All networks'}</span><b>${data.nodes==null?'Unavailable':num(online)+' / '+num(ns.length)} →</b></a>
  </section>`
 }
 const questions={accounts:'How do users sign transactions?',consensus:'How do validators sign blocks and votes?',oldKeys:'Can users retire older keys?',apps:'Can wallets and contracts verify new signatures?',data:'How are data commitments protected?',proofs:'Which assumptions do proofs depend on?',bridges:'How are cross-chain messages verified?',network:'How are peer and RPC connections protected?'}
 const keys=Object.keys(dimensions)
 const stage=c=>c?.stage||(data.pqLoading?'Loading':data.pqError?'Unavailable':'No data')
 const kind=c=>({measured:'Measured',schedule:'Schedule',declared:'Declaration',issue:'Proposal'})[c?.source?.kind]||'No source'
 const badge=c=>`<span class="stage ${stageTone(c?.stage)}">${esc(stage(c))}</span>`
 const pqNotice=()=>data.pqError?'Evidence unavailable. Refresh to retry.':data.pqPartial?'Some inputs failed. Check each source before using these stages.':data.pqLoading?'Loading network evidence…':preview?'Illustrative stages · Sample data':data.checkedAt?'Checked '+esc(new Date(data.checkedAt).toUTCString()):'Check the source for each stage.'
 function quantum(){
  const pq=data.pq
  return `<div class="flex between"><h2>Quantum readiness</h2>${link('pq-progress','Compare networks →',chain())}</div>
   <p>${name(chain())} · ${pqNotice()}</p>
   <div class="summaryRows">${['accounts','consensus','oldKeys'].map(k=>{
    const c=pq?.cells?.[k]
    return `<a class="summaryRow" href="${esc(url('pq-progress',chain())+'&layer='+k)}"><span>${dimensions[k]}</span><small>${esc(kind(c))}</small>${badge(c)}</a>`
   }).join('')}</div>
   <div class="flex between coverage"><span>Sources available</span><div class="ticks">${keys.map(k=>`<i class="${hasSource(pq?.cells?.[k])?'filled':''}" title="${dimensions[k]} · ${esc(stage(pq?.cells?.[k]))}"></i>`).join('')}</div>
   <b>${pq?keys.filter(k=>hasSource(pq.cells?.[k])).length+' / 8':'—'}</b></div>`
 }
 function evidence(cell,id){
  const src=cell?.source
  const issue=src?.issue
  const target=Number.isSafeInteger(issue)?'https://github.com/XDCIndia/SkyNet/issues/'+issue:src?.kind==='schedule'?url('upgrades',id):src?.href?.startsWith('/network/')?src.href:''
  return `<div><b>${name(id)}</b><p>${esc(cell?.detail||'No observation is available for this dimension.')}</p>
   <small>${esc(cell?.basis||kind(cell))}</small> ${target?`<a class="link" href="${esc(target)}">${esc(src.label||'View source')} ↗</a>`:esc(src?.label||'')}</div>`
 }
 function comparison(){
  const candidates=(data.chains||[]).filter(row=>row.chainId!==chain())
  const peer=candidates.find(row=>row.chainId===compareId)||candidates.find(row=>row.chainId===(chain()===50?5051:50))||candidates[0]
  const pq=data.pq
  const next=pq?.next
  const cell=c=>`<div>${badge(c)}<small>${esc(kind(c))}</small></div>`
  return `<section class="comparison">
    <div class="pad flex between"><div><h2>Compare networks</h2><p>${pqNotice()}</p></div>
    ${peer?`<label>Compare with <select id="peer">${candidates.map(row=>`<option value="${Number(row.chainId)}" ${row===peer?'selected':''}>${esc(row.label||source.names[row.chainId])} · ${Number(row.chainId)}</option>`).join('')}</select></label>`:''}</div>
    <div class="pair pairHead"><span>Dimension</span>${network(chain())}${peer?network(peer.chainId):'No comparison'}</div>
    ${keys.map(k=>`<details data-layer="${k}" ${layer===k?'open':''}><summary class="pair"><strong>${dimensions[k]}</strong>${cell(pq?.cells?.[k])}${cell(peer?.cells?.[k])}</summary>
      <div class="pair explain"><b>${questions[k]}</b>${evidence(pq?.cells?.[k],chain())}${peer?evidence(peer.cells?.[k],peer.chainId):''}</div></details>`).join('')}
    <div class="pad"><h2>How to read the evidence</h2><p>Measured shows what SkyNet observed. A schedule names an activation block. A declaration or proposal describes intent. A devnet result applies only to that network. Missing evidence leaves the status unknown.</p>
    ${next?link('upgrades','Next for '+(source.names[chain()]||chain())+' · '+next.title+' · #'+num(next.block),chain()):''}
    ${preview?'':'<a class="link" href="/api/v1/chain/pq-progress">Inspect source data ↗</a>'}</div></section>`
 }
 function protocol(){
  if(view==='pq-progress')return comparison()
  const schedule=source.schedules.find(s=>s.chainId===chain())
  return '<section class="fork"><div class="pad"><h2>'+network(chain())+' · Fork schedule</h2><p>Observed tip · '+num(data.tip)+'</p></div>'+(schedule?table(['Upgrade','Activation block','Status','Notes'],schedule.upgrades.map(u=>'<tr><td>'+esc(u.name)+'</td><td>'+num(u.block)+'</td><td><span class="pill '+(u.block==null||data.tip==null?'neutral':u.block>data.tip?'warn':'')+'">'+(u.block==null?'Unscheduled':data.tip==null?'Tip unknown':u.block<=data.tip?'Reached':'Scheduled')+'</span></td><td>'+esc(u.note||u.alias)+'</td></tr>').join('')):'<p class="pad">No explicit schedule for this chain.</p>')+'</section>'
 }
 function render(){
  const ns=selectNodes(data.nodes||[],net,family)
  const bs=data.blocks,home=view==='overview',nodes=['nodes','clients'].includes(view),proto=['pq-progress','upgrades'].includes(view)
  rows=nodes?ns:home?bs.slice(0,6):bs
  const page=view==='detail'?'blocks':view
  document.title=labels[view]+' · '+(source.names[net]||'All networks')+' | XDC SkyNet'
  const classic=v3?('/?net='+chain()+'&classic=1'):preview?'https://skynet.xdcindia.com'+url(view,net,family).slice(1):location.pathname+location.search+(location.search?'&':'?')+'classic=1'
  const names={...source.names}
  for(const n of data.nodes||[])if(n.chainId&&!names[n.chainId])names[n.chainId]='Chain '+n.chainId
  if(net&&!names[net])names[net]='Chain '+net
  root.innerHTML=`<div id="atlas" class="${day?'day':''}"><header><div class="wrap flex"><a class="logo" href="${url('overview')}"><img src="${esc(source.marks.wordmark)}" alt="XDC Network" width="100" height="32">SkyNet</a>
  <nav aria-label="Main navigation">${Object.keys(labels).slice(0,6).map(v=>`<a class="${page===v?'on':''}" ${page===v?'aria-current="page"':''} href="${url(v,['upgrades','pq-progress'].includes(v)?chain():net)}">${labels[v]}</a>`).join('')}</nav>
  <div class="flex end"><div class="picker">${net?mark(chainMark(source.symbols[net]),source.names[net]):''}<select id="net" aria-label="Network">${proto||view==='detail'?'':'<option value="0">All networks</option>'}${Object.entries(names).map(([id,n])=>`<option value="${Number(id)}" ${net===+id?'selected':''}>${esc(n)} · ${Number(id)}</option>`).join('')}</select></div><button class="btn" id="theme" aria-label="Switch color theme">${icon('theme')}</button></div></div></header>
  <div class="wrap"><div class="flex between title"><div><div class="flex"><h1>${home&&net?name(net):home?'Network overview':view==='clients'?'Client diversity':view==='nodes'?'Node explorer':view==='pq-progress'?'Quantum readiness':view==='upgrades'?'Network upgrades':labels[view]}</h1><span class="pill ${preview||data.error||data.pqError||data.pqPartial||data.nodes==null?'warn':''}">${preview?'Sample data':loading?'Loading':data.error||data.pqError||data.pqPartial||data.nodes==null?'Partial data':'Snapshot'}</span></div>
  <p class="${preview?'':'stamp'}">${home&&net?'Chain '+chain():net?name(net):'All networks'} · ${nodes?'Reporting nodes by client family':proto?'Chain ID '+chain():home?'Network overview':name(chain())+' block activity'}${preview?'':' · '+esc(source.asOf)+' UTC'}</p></div>
  <div class="flex">${preview?'':'<button class="btn" id="auto" aria-pressed="'+auto+'">Auto · '+(auto?'30s':'Off')+'</button>'}<button class="btn" id="reload">${icon('reload')} Refresh</button><button class="btn" id="export">${icon('export')} Export</button></div></div>
  ${data.error||data.nodes==null?'<p class="pad">Some observations are unavailable. Refresh to retry.</p>':''}
  ${home?stats(ns,bs):view==='nodes'?`<div class="grid split fleet"><section class="pad"><h2>Reporting networks</h2>${countBy(ns,'chainId').map(([id,count])=>`<a class="networkRow flex between" href="${esc(url('nodes',id,family))}">${network(id)}<b>${count} ${count===1?'node':'nodes'}</b></a>`).join('')||(data.nodes==null?'<p>Node data unavailable.</p>':'<p>No nodes found</p>')}</section>${health(ns)}</div>`:''}
  ${home?'<div class="grid split recent">':view==='clients'?distribution(ns):view==='blocks'?chart(bs):''}
  ${proto?protocol():`<section><div class="flex between pad"><h2>${nodes?'Reporting nodes':'Latest blocks'}${family?' · '+esc(family):''}</h2>${home?link('blocks','View all blocks'):`<div class="flex between">${family?link('nodes','Clear client'):view==='blocks'?link('detail','Block details',chain()):view==='detail'?link('blocks','Activity'):''}<input type="search" aria-label="Filter rows" placeholder="Search ${nodes?'nodes':'blocks'}…" value="${esc(filter)}"></div>`}</div><div id="list">${listing()}</div></section>`}
  ${home?distribution(ns)+'</div>':''}
  <footer class="flex between"><span class="brand">${mark('xdc-logo','XDC')}XDC Network · SkyNet</span><div class="flex"><a href="${esc(classic)}">${preview?'Open production':'Classic view'}</a> · <a href="${preview?'https://skynet.xdcindia.com':''}/pages">All pages</a></div></footer></div>
  <dialog><div class="flex between"><h2>Observation details</h2><button class="btn" aria-label="Close" id="close">${icon('close')}</button></div><dl></dl></dialog></div>`
  $('#theme').onclick=()=>{day=!day;$('#atlas').classList.toggle('day',day);try{localStorage.setItem('sky-theme',day?'light':'dark')}catch{}}
  $('#net').onchange=e=>location.href=url(view,+e.target.value,family)
  if($('#auto'))$('#auto').onclick=()=>{
   auto=!auto
   try{sessionStorage.setItem('sky-refresh',auto?'on':'off')}catch{}
   $('#auto').textContent='Auto · '+(auto?'30s':'Off')
   $('#auto').setAttribute('aria-pressed',String(auto))
  }
  $('#reload').onclick=()=>preview?load():location.reload()
  $('#export').onclick=()=>{
   const payload={sample:preview,network:net,blockChainId:chain(),view,nodes:data.nodes==null?null:ns,blocks:data.error?null:bs,pq:data.pq,checkedAt:data.checkedAt,comparison:view==='pq-progress'?data.chains?.find(c=>c.chainId===Number($('#peer')?.value)):undefined,tip:data.tip,schedule:source.schedules.find(s=>s.chainId===chain())}
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}));a.download='skynet-'+view+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)
  }
  if(!home&&$('input'))$('input').oninput=e=>{rowIndex=0;filter=e.target.value;$('#list').innerHTML=listing()}
  $('#close').onclick=()=>$('dialog').close()
  function inspect(item){
   const isNode=Object.hasOwn(item,'name')
   $('dialog h2').textContent=isNode?item.name:'Block #'+num(item.number)
   const unit=(v,u)=>v==null?'—':num(v)+' '+u
   const fields=isNode?[
    ['Network',source.names[item.chainId]||item.chainId],
    ['Status',status(item)],
    ['Client',item.family],['Block height',num(item.blockNumber)],
    ['Peers',num(item.peers)],['RPC latency',unit(item.latencyMs,'ms')],
    ['Country',item.country],['Last seen',item.lastSeen]
   ]:[
    ['Network',source.names[chain()]||chain()],['Timestamp',item.timestamp],
    ['Transactions',num(item.txCount)],['Gas used',num(item.gasUsed)],
    ['Gas limit',num(item.gasLimit)],['Producer',item.miner],['Block hash',item.hash],
    ['Execution size',unit(item.elSizeBytes,'bytes')],['Beacon size',unit(item.clSizeBytes,'bytes')],
    ['Slot',num(item.slot)],['Consensus',item.qc?.kind],['Signatures',num(item.qc?.signatures)],
    ['Extra data',item.extraDecoded||item.extraData]
   ]

   $('dl').innerHTML=fields.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+(k==='Client'?client(v):k==='Network'?network(isNode?item.chainId:chain()):esc(v))+'</dd>').join('')
   $('dialog').showModal()
  }
  if(home){
   const form=$('.lookup'),input=$('.lookup input'),results=$('#results')
   const search=()=>{
    filter=input.value.trim()
    if(!filter){results.replaceChildren();return}
    const match=matcher(filter),hits=[]
    let total=0
    for(const list of [bs,ns])for(const item of list)if(match(item)){
     total++
     if(hits.length<8)hits.push(item)
    }
    results.innerHTML='<p>'+(total?total+(total===1?' match':' matches')+(total>8?' · First 8 shown':''):'No matches in this snapshot.')+'</p>'+
     hits.map((item,i)=>`<button class="flex between" data-hit="${i}">${Object.hasOwn(item,'name')?esc(item.name)+' · '+name(item.chainId)+client(item.family):'Block #'+num(item.number)+'<small>'+short(item.hash)+'</small>'}</button>`).join('')
    results.onclick=e=>{
     const hit=e.target.closest('[data-hit]')
     if(hit)inspect(hits[+hit.dataset.hit])
    }
   }
   input.oninput=search
   form.onsubmit=e=>{e.preventDefault();(results.querySelector('button')||input).focus()}
  }
  if($('.columns'))$('.columns').onkeydown=e=>{
   if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return
   e.preventDefault()
   const bars=e.currentTarget.children
   const i=Number(e.target.dataset.block)
   const next=e.key==='Home'?0:e.key==='End'?bars.length-1:i+(e.key==='ArrowLeft'?-1:1)
   if(!bars[next])return
   e.target.tabIndex=-1
   bars[next].tabIndex=0
   bars[next].focus()
  }
  if($('.columns'))$('.columns').onclick=e=>{
   const bar=e.target.closest('[data-block]')
   if(bar)inspect(bs[Math.min(48,bs.length)-1-Number(bar.dataset.block)])
  }
  if($('#peer'))$('#peer').onchange=e=>{
   const open=$('.comparison details[open]')?.dataset.layer
   location.href=url('pq-progress',chain())+'&compare='+Number(e.target.value)+(open?'&layer='+open:'')
  }
  if($('.matrix'))$('.matrix').onclick=e=>{
   const b=e.target.closest('[data-node]')
   if(b)inspect(ns[+b.dataset.node])
  }
  if($('#list'))$('#list').onclick=e=>{
   const step=e.target.closest('[data-page]')
   if(step&&!step.disabled){
    rowIndex+=Number(step.dataset.page)
    $('#list').innerHTML=listing()
    const next=$('[data-page="'+step.dataset.page+'"]')
    const target=next?.disabled?$('[data-page]:not(:disabled)'):next
    target?.focus()
    return
   }
   const btn=e.target.closest('[data-row]')
   if(btn)inspect(rows[+btn.dataset.row])
  }
  if($('.activity'))bindChart()
 }
 // Replacing only the chart preserves scroll positions and table state.
 function bindChart(){
  function redraw(focus){
   $('.activity').outerHTML=chart(data.blocks)
   bindChart()
   $(focus)?.focus({preventScroll:true})
  }
  $('#limit').onchange=e=>{limit=+e.target.value;redraw('#limit')}
  root.querySelectorAll('[data-metric]').forEach(b=>b.onclick=()=>{
   if(metric===b.dataset.metric)return
   metric=b.dataset.metric
   redraw('[data-metric="'+metric+'"]')
  })
  const chartEl=$('.chart')
  if(chartEl){
   let index=values.length-1
   const show=i=>{
    index=Math.max(0,Math.min(values.length-1,i))
    const x=(index+.5)/values.length,tip=$('.tip')
    tip.hidden=false;tip.style.left=Math.min(55,x*85)+'%'
    tip.textContent='#'+num(windowBlocks[index].number)+' · '+num(values[index])+(metric==='tx'?' tx':' s')
    $('#cross').setAttribute('d','M'+640*x+' 0v170')
   }
   chartEl.onpointermove=e=>show(Math.floor(((e.clientX-chartEl.getBoundingClientRect().left)/chartEl.clientWidth*688-36)/640*values.length))
   chartEl.onkeydown=e=>{if(['ArrowRight','ArrowLeft'].includes(e.key)){e.preventDefault();show(index+(e.key==='ArrowRight'?1:-1))}}
   chartEl.onblur=chartEl.onpointerleave=()=>{$('.tip').hidden=true;$('#cross').removeAttribute('d')}
  }
 }
 if(preview)window.addEventListener('hashchange',navigate)
 navigate()
 const timer=preview?null:setInterval(()=>{
  if(auto&&!rowIndex&&!data.pqLoading&&!document.hidden&&!loading&&!filter&&!$('dialog')?.open&&!root.querySelector('button:focus,a:focus,input:focus,select:focus,details[open],.chart:focus,.chart:hover')&&window.scrollY<50)location.reload()
 },30000)
 return ()=>{clearInterval(timer);disposed=true;window.removeEventListener('hashchange',navigate);root.replaceChildren()}
}
