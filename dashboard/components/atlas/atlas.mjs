const paths={
 export:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
 theme:'M21 13A9 9 0 0 1 11 3 9 9 0 1 0 21 13Z',
 reload:'M20 11a8 8 0 1 0-2 7M20 4v7h-7',
 close:'M6 6l12 12M18 6 6 18'
}
const icon=k=>`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[k]}"/></svg>`
const logo='<svg width="38" height="38" viewBox="0 0 40 40" aria-hidden="true"><g transform="rotate(-32,20,20)" fill="var(--mint)"><path d="M4 17a16 16 0 0 1 31-3L4 20zM36 23A16 16 0 0 1 5 26l31-6z"/><path d="M0 23 40 15 36 18 2 25z"/></g></svg>'
const esc=v=>String(v??'—').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';')
const num=v=>v==null||!Number.isFinite(Number(v))?'—':Number(v).toLocaleString('en-US',{maximumFractionDigits:2})
const short=s=>!s?'—':esc(s.length>19?s.slice(0,9)+'…'+s.slice(-6):s)
const time=s=>s&&Number.isFinite(Date.parse(s))?new Date(s).toISOString().slice(11,19):'—'
const palette=['var(--mint)','#52b7ee','#2dc7a4','#f7b752','#f4879b','#57bdd0','#94ca78','#c597e0']
const labels={overview:'Overview',nodes:'Nodes',blocks:'Blocks',clients:'Clients',upgrades:'Upgrades','pq-progress':'PQ progress',detail:'Block details'}
const dimensions={accounts:'Accounts',consensus:'Consensus',oldKeys:'Old keys',apps:'Applications',data:'Data',proofs:'Proofs',bridges:'Bridges',network:'Network'}
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null
// Decorative projection. The links illustrate connectivity, not measured locations.
function drawGlobe(canvas){
 if(!canvas)return
 const ctx=canvas.getContext('2d')
 if(!ctx)return
 const c=ctx,rad=Math.PI/180
 c.scale(2,2)
 c.translate(294,233)
 const R=199,tilt=22*rad
 const project=(lon,lat)=>{
  const a=(lon-46)*rad,b=lat*rad,x=Math.cos(b)*Math.sin(a),y=Math.sin(b),z=Math.cos(a)*Math.cos(b)
  return [R*x,R*(Math.sin(tilt)*z-Math.cos(tilt)*y),Math.sin(tilt)*y+Math.cos(tilt)*z]
 }
 const dot=(x,y,r,color)=>{
  c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fillStyle=color;c.fill()
 }
 const glow=(x,y,r,color)=>{
  const g=c.createRadialGradient(x,y,0,x,y,r)
  g.addColorStop(0,color);g.addColorStop(1,'#534fff00');dot(x,y,r,g)
 }
 const land=[
  '-17,14 -16,23 -9,31 -5,36 10,37 12,33 22,32 32,31 43,11 52,12 49,4 42,-3 40,-14 35,-20 33,-28 26,-34 18,-35 12,-20 14,-10 9,4 -6,5',
  '-10,36 -9,44 -2,44 -5,49 8,54 12,56 14,54 23,55 31,60 23,60 29,67 19,62 18,56 6,58 5,62 16,69 28,72 39,67 41,64 57,69 74,72 83,73 98,77 119,73 145,72 164,68 180,67 178,62 160,60 155,51 137,55 134,48 128,41 127,35 122,39 118,37 123,31 118,24 108,21 106,16 109,11 105,9 102,14 99,10 104,2 101,2 97,14 92,20 88,22 80,15 77,8 72,18 68,24 60,25 53,27 49,30 56,23 58,24 60,21 50,15 43,12 38,22 34,29 36,34 27,36 27,41 35,42 40,42 39,45 30,46 27,42 23,40 23,36 17,43 13,46 17,40 16,38 11,43 7,44 1,41 -1,38',
  '-6,50 -5,56 -6,59 -2,58 2,52','-11,51 -10,55 -6,55 -6,52','-24,64 -20,67 -14,66 -14,63',
  '44,-25 43,-18 50,-12 49,-21','79,10 82,7 80,5','95,6 105,0 106,-6 100,-3','109,2 117,7 119,0 115,-4 110,-3','114,-22 122,-15 134,-12 140,-16 144,-11 151,-24 153,-32 146,-39 131,-32 115,-35',
  '-80,9 -72,12 -61,10 -49,1 -35,-6 -40,-19 -53,-28 -66,-54 -72,-49 -74,-24 -81,-5',
  '-55,61 -60,68 -68,78 -40,84 -18,78 -24,69 -42,60'
 ].map(s=>s.split(' ').map(p=>p.split(',').map(Number)))
 function inside(poly,x,y){
  let hit=false
  for(let i=0,j=poly.length-1;i<poly.length;j=i++){
   const [a,b]=poly[i],[d,e]=poly[j]
   if((b>y)!==(e>y)&&x<(d-a)*(y-b)/(e-b)+a)hit=!hit
  }
  return hit
 }
 let seed=33
 const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)
 for(let i=0;i<295;i++)dot(rand()*560-310,rand()*310-240,rand()*.9,'#b4c7ff88')
 glow(12,-50,276,'#7267ff')
 glow(-82,-121,132,'#666dff')
 const sea=c.createRadialGradient(8,36,18,0,0,R)
 sea.addColorStop(0,'#100e38');sea.addColorStop(.7,'#242065');sea.addColorStop(.94,'#3933a0');sea.addColorStop(1,'#8887ff')
 dot(0,0,R,sea)
 c.strokeStyle='#bdcfff';c.lineWidth=1.4;c.stroke()
 for(let lat=-65;lat<87;lat+=1.24){
  const step=1.24/Math.cos(lat*rad)
  for(let lon=-95;lon<181;lon+=step){
   const [x,y,z]=project(lon,lat)
   if(z<=0||y>83)continue
   const earth=land.some(poly=>inside(poly,lon,lat))
   dot(x,y,earth?1.3:.7,earth?'rgba(192,207,255,'+(.47+rand()*.53)+')':'#938fff55')
  }
 }
 const hubs=[[-3,41],[13,52],[29,41],[55,25],[73,19],[104,1],[117,31],[78,32],[37,-1],[2,7],[91,53],[18,60]]
 for(const [a,b,h] of [[0,4,104],[1,5,132],[1,3,62],[2,6,90],[3,4,26],[3,8,42],[4,5,34],[7,10,31],[4,6,84],[0,9,22],[11,10,80],[1,8,40],[1,7,93],[2,4,38]]){
  const [x,y]=project(...hubs[a]),[u,v]=project(...hubs[b])
  c.beginPath();c.moveTo(x,y);c.quadraticCurveTo((x+u)/2,(y+v)/2-h,u,v)
  c.strokeStyle=h>70?'#dddfffab':'#afbfff88';c.lineWidth=.9;c.stroke()
 }
 for(const hub of hubs){
  const [x,y]=project(...hub)
  glow(x,y,19,'#97bdff');dot(x,y,6,'#cddaff4d');dot(x,y,2.8,'#fff')
 }
}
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

export function mount(root,source){
 const preview=!!source.sample
 let view,net,filter='',family='',metric='tx',limit=60,day=true,auto=false
 let globe,data,rows=[],values=[],windowBlocks=[],loading=false,disposed=false
 try{day=localStorage.getItem('sky-theme')!=='dark';auto=!preview&&sessionStorage.getItem('sky-refresh')==='on'}catch{}
 const $=s=>root.querySelector(s)
 const url=(v,n=net,f='')=>{
  const path=['upgrades','pq-progress','detail'].includes(v)?'/network/'+(v==='detail'?'blocks':v):'/'
  const query=new URLSearchParams()
  if(n)query.set('net',n)
  if(path==='/'&&v!=='overview')query.set('view',v)
  if(f)query.set('client',f)
  return (preview?'#':'')+path+(query.size?'?'+query:'')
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
  const p=u.pathname.split('/').pop()
  const tab=p==='blocks'?'detail':p||u.searchParams.get('view')
  view=Object.hasOwn(labels,tab)?tab:'overview'
  const raw=u.searchParams.get('net')||''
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
  loading=true
  if(preview)data=source.sample(chain())
  else{
   data={nodes:source.nodes,blocks:[],pq:null,tip:null}
   if(!['nodes','clients'].includes(view))render()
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
 function health(ns){
  const counts={Active:0,Syncing:0,Inactive:0}
  for(const node of ns)counts[status(node)]++
  return `<section class="pad health"><div class="flex between"><h2>Node health</h2>${view==='nodes'?'<small>'+esc(family||source.names[net]||'All networks')+'</small>':link('nodes','View nodes')}</div>
  <div class="total"><b>${data.nodes==null?'—':counts.Active+counts.Syncing}</b><span> / ${ns.length} online</span></div>
  <div class="matrix" style="--cols:${Math.min(17,Math.max(8,Math.ceil(ns.length/4)))}">${ns.slice(0,136).map((n,i)=>`<button class="${status(n)}" data-node="${i}" title="${esc(n.name)} · ${status(n)}" aria-label="Inspect ${esc(n.name)}, ${status(n)}"></button>`).join('')||'<p>No nodes in this sample</p>'}</div>
  ${ns.length>136?link('nodes','See all '+ns.length+' nodes'):''}
  <div class="key flex between">${['Active','Syncing','Inactive'].map(s=>`<span><i class="${s}"></i>${s} <b>${counts[s]}</b></span>`).join('')}</div></section>`
 }
 function stats(ns,bs){
  const times=bs.slice(0,30).map((b,i)=>bs[i+1]?interval(b,bs[i+1]):null).filter(v=>v!=null)
  const latency=ns.filter(n=>n.active&&n.chainId===chain()&&n.latencyMs!=null).map(n=>n.latencyMs)
  return `<div class="grid split lead"><section class="hero"><canvas width="1120" height="640" aria-hidden="true"></canvas>
  <div class="heroContent"><div class="flex chain">${network(chain())}<span class="id">Chain ${chain()}</span></div>
  <a href="${url('detail',chain())}" class="height"><span>Latest block</span><strong>${bs.length?'<em>#</em>':''}${num(bs[0]?.number)}</strong></a>
  <div class="readings"><a href="${url('blocks',chain())}">Avg. block time<b>${num(mean(times))}${times.length?' s':''}</b></a><a href="${url('nodes',chain())}">Avg. RPC latency<b>${num(mean(latency))}${latency.length?' ms':''}</b></a></div></div></section>${health(ns)}</div>`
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
  const families=countBy(ns,'family')
  const full=view==='clients'
  return `<section class="pad clients ${full?'complete':''}"><div class="flex between"><h2>${full?'Reporting nodes by client':'Client diversity'}</h2>${full?link('nodes','View nodes'):link('clients','View all')}</div>
  <div class="total"><b>${data.nodes==null?'—':families.length}</b> client families${full?' · Share of reporting nodes, independent of stake':''}</div>
  <div class="segments">${families.map(([f,n],i)=>`<i style="flex:${n};background:${palette[i%palette.length]}" title="${esc(f)} · ${n} ${n===1?'node':'nodes'}"></i>`).join('')}</div>
  <div class="familyList">${families.map(([f,n],i)=>`<a class="legend" href="${esc(url('nodes',net,f))}"><i class="dot" style="color:${palette[i%palette.length]}"></i>${client(f)}<span class="end muted" data-unit="${n===1?' node':' nodes'}">${n}</span><b>${num(Math.round(1000*n/ns.length)/10)}%</b></a>`).join('')||'<p>No reporting nodes</p>'}</div></section>`
 }
 function listing(){
  const nodes=view==='nodes'||view==='clients',wide=view==='detail'
  const query=filter.trim().toLowerCase()
  const items=[]
  rows.forEach((r,i)=>{
   if(!query||Object.values(r).join(' ').toLowerCase().includes(query))items.push([r,i])
  })
  return table(nodes?['Node','Network','Status','Client','Block','Peers','Latency']:['Block','Time (UTC)','Transactions','Gas used','Producer','Block hash',...(wide?['EL bytes','CL bytes','Slot','QC']:[])],items.map(([r,i])=>{
   const inspect=t=>`<button data-row="${i}">${t}</button>`
   const fields=nodes?[inspect(esc(r.name)),network(r.chainId),`<span class="pill ${r.active&&!r.syncing?'':'warn'}">${status(r)}</span>`,client(r.family),num(r.blockNumber),num(r.peers),num(r.latencyMs)+(r.latencyMs==null?'':' ms')]:
   [inspect('#'+num(r.number)),time(r.timestamp),num(r.txCount),num(r.gasUsed),short(r.miner),'<span class="mono">'+short(r.hash)+'</span>',...(wide?[num(r.elSizeBytes),num(r.clSizeBytes),num(r.slot),esc(r.qc?.kind)]:[])]
   return '<tr>'+fields.map(v=>'<td>'+v+'</td>').join('')+'</tr>'
  }).join(''))
 }
 function protocol(){
  if(view==='pq-progress')return '<section class="pq"><div class="pad"><h2>'+network(chain())+' · Post-quantum evidence</h2><p>Select a dimension to inspect the evidence for ' +name(chain())+'.</p></div>'+Object.entries(dimensions).map(([k,title])=>{
   const cell=data.pq?.cells?.[k]
   return `<details><summary>${title} <span class="pill ${!cell||cell.stage==='Not tracked'?'neutral':''}">${esc(cell?.stage||(loading?'Loading':'No data'))}</span></summary><p>${esc(cell?.detail||'No evidence available in this snapshot.')}</p><small>${esc(cell?.source?.label||cell?.basis||'')}</small></details>`
  }).join('')+'</section>'
  const schedule=source.schedules.find(s=>s.chainId===chain())
  return '<section class="fork"><div class="pad"><h2>'+network(chain())+' · Fork schedule</h2><p>Observed tip · '+num(data.tip)+'</p></div>'+(schedule?table(['Upgrade','Activation block','Status','Notes'],schedule.upgrades.map(u=>'<tr><td>'+esc(u.name)+'</td><td>'+num(u.block)+'</td><td><span class="pill '+(u.block==null||data.tip==null?'neutral':u.block>data.tip?'warn':'')+'">'+(u.block==null?'Unscheduled':data.tip==null?'Tip unknown':u.block<=data.tip?'Reached':'Scheduled')+'</span></td><td>'+esc(u.note||u.alias)+'</td></tr>').join('')):'<p class="pad">No explicit schedule for this chain.</p>')+'</section>'
 }
 function render(){
  const ns=selectNodes(data.nodes||[],net,family)
  const bs=data.blocks,home=view==='overview',nodes=['nodes','clients'].includes(view),proto=['pq-progress','upgrades'].includes(view)
  rows=nodes?ns:home?bs.slice(0,6):bs
  const page=view==='detail'?'blocks':view
  document.title='SkyNet · '+labels[view]+' · '+(source.names[net]||'All networks')
  const classic=preview?'https://skynet.xdcindia.com'+url(view,net,family).slice(1):location.pathname+location.search+(location.search?'&':'?')+'classic=1'
  const names={...source.names}
  for(const n of data.nodes||[])if(n.chainId&&!names[n.chainId])names[n.chainId]='Chain '+n.chainId
  if(net&&!names[net])names[net]='Chain '+net
  root.innerHTML=`<div id="atlas" class="${day?'day':''}"><header><div class="wrap flex"><a class="logo" href="${url('overview')}">${logo}SkyNet</a>
  <nav aria-label="Main navigation">${Object.keys(labels).slice(0,6).map(v=>`<a class="${page===v?'on':''}" ${page===v?'aria-current="page"':''} href="${url(v,['upgrades','pq-progress'].includes(v)?chain():net)}">${labels[v]}</a>`).join('')}</nav>
  <div class="flex end"><div class="picker">${net?mark(chainMark(source.symbols[net]),source.names[net]):''}<select id="net" aria-label="Network">${proto||view==='detail'?'':'<option value="0">All networks</option>'}${Object.entries(names).map(([id,n])=>`<option value="${Number(id)}" ${net===+id?'selected':''}>${esc(n)} · ${Number(id)}</option>`).join('')}</select></div><button class="btn" id="theme" aria-label="Switch color theme">${icon('theme')}</button></div></div></header>
  <div class="wrap"><div class="flex between title"><div><div class="flex"><h1>${home?'Network overview':view==='clients'?'Client diversity':view==='nodes'?'Node explorer':view==='pq-progress'?'Quantum readiness':view==='upgrades'?'Network upgrades':labels[view]}</h1><span class="pill ${preview||data.error||data.nodes==null?'warn':''}">${preview?'Sample data':loading?'Loading':data.error||data.nodes==null?'Partial data':'Snapshot'}</span></div>
  <p class="${preview?'':'stamp'}">${net?name(net):'All networks'} · ${nodes?'Reporting nodes by client family':proto?'Chain ID '+chain():home?'Block and node telemetry':name(chain())+' block activity'}${preview?'':' · '+esc(source.asOf)+' UTC'}</p></div>
  <div class="flex">${preview?'':'<button class="btn" id="auto" aria-pressed="'+auto+'">Auto · '+(auto?'30s':'Off')+'</button>'}<button class="btn" id="reload">${icon('reload')} Refresh</button><button class="btn" id="export">${icon('export')} Export</button></div></div>
  ${data.error||data.nodes==null?'<p class="pad">Some observations are unavailable. Refresh to retry.</p>':''}
  ${home?stats(ns,bs):view==='nodes'?`<div class="grid split fleet"><section class="pad"><h2>Reporting networks</h2>${countBy(ns,'chainId').map(([id,count])=>`<a class="networkRow flex between" href="${esc(url('nodes',id,family))}">${network(id)}<b>${count} ${count===1?'node':'nodes'}</b></a>`).join('')||'<p>No nodes found</p>'}</section>${health(ns)}</div>`:''}
  ${home?`<div class="grid split">${chart(bs)}${distribution(ns)}</div>`:view==='clients'?distribution(ns):view==='blocks'?chart(bs):''}
  ${proto?protocol():`<section><div class="flex between pad"><h2>${nodes?'Reporting nodes':'Latest blocks'}${family?' · '+esc(family):''}</h2>${home?link('blocks','View all blocks'):`<div class="flex between">${family?link('nodes','Clear client'):view==='blocks'?link('detail','Block details',chain()):view==='detail'?link('blocks','Activity'):''}<input type="search" aria-label="Filter rows" placeholder="Search ${nodes?'nodes':'blocks'}…" value="${esc(filter)}"></div>`}</div><div id="list">${listing()}</div></section>`}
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
   const payload={sample:preview,network:net,view,nodes:ns,blocks:bs,pq:data.pq,tip:data.tip,schedule:source.schedules.find(s=>s.chainId===chain())}
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}));a.download='skynet-'+view+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)
  }
  if($('input'))$('input').oninput=e=>{filter=e.target.value;$('#list').innerHTML=listing()}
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
   if(globe)$('canvas').replaceWith(globe)
   else {globe=$('canvas');drawGlobe(globe)}
  }
  if($('.matrix'))$('.matrix').onclick=e=>{
   const b=e.target.closest('[data-node]')
   if(b)inspect(ns[+b.dataset.node])
  }
  if($('#list'))$('#list').onclick=e=>{
   const btn=e.target.closest('[data-row]')
   if(btn)inspect(rows[+btn.dataset.row])
  }
  if($('.activity'))bindChart()
 }
 // Replacing only the chart preserves the globe, scroll positions and table state.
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
  if(auto&&!document.hidden&&!loading&&!filter&&!$('dialog')?.open&&!root.querySelector('input:focus,select:focus,details[open],.chart:focus,.chart:hover')&&window.scrollY<50)location.reload()
 },30000)
 return ()=>{clearInterval(timer);disposed=true;window.removeEventListener('hashchange',navigate);root.replaceChildren()}
}
