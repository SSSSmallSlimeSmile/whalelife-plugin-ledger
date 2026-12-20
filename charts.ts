/*! 账本插件的主页：统计图。
 *
 * 分两页：
 *   主页 /plugins/ledger/          卡片 + 每日柱状图 + 模型排名，不提供天数切换
 *   详情 /plugins/ledger/detail    1/7/30 天切换 + 明细表（原 renderBody）
 *
 * 主页不扫日志：骨架先吐出去，数据走 /plugins/ledger/days 取。
 * 原来整页要读几千个执行文件，7 秒才响应；宿主把插件页放进 iframe，
 * 父页面在这期间重渲染就会把 iframe 换掉，于是永远是白卡。
 * 所以这里只有一段固定 HTML，加上一个 fetch。
 */

/** 主页骨架 + 图表脚本。数据没回来时显示灰色占位柱。 */
type PriceRow = { input?: number; output?: number; cached?: number };

export function chartShell(price: Record<string, PriceRow> = {}, verified = ""): string {
  const priceCount = Object.keys(price ?? {}).length;
  // textarea 里放 JSON，尖括号和 & 要转义，否则会把标签提前闭合。
  const priceText = JSON.stringify(price ?? {}, null, 2)
    .replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
  return `<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>账本</title>
<style>
:root{color-scheme:light dark;--accent:#5b7cfa;--accent-2:#8f88e8;--line:rgba(128,128,128,.28)}
body{font:14px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;padding:20px 22px 40px;max-width:1120px}
h1{font-size:18px;margin:0 0 4px}
p.sub{margin:0 0 18px;opacity:.65;font-size:13px}
.stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:0 0 22px}
.card{border:1px solid var(--line);border-radius:8px;padding:12px 14px}
.card small{display:block;font-size:12px;opacity:.7;margin:0 0 6px}
.card .val{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}
.card .foot{font-size:11.5px;opacity:.55;margin-top:4px}
h2{font-size:14px;margin:0}
.panel{border-top:1px solid var(--line);padding-top:14px;margin:0 0 22px}
.panel-head{display:flex;align-items:baseline;gap:10px;margin:0 0 12px}
.badge{font-size:11.5px;opacity:.6;border:1px solid var(--line);border-radius:20px;padding:1px 9px}
.hour-chart{display:flex;gap:10px;padding:6px 0 22px}
.hour-yaxis{display:flex;flex-direction:column;justify-content:space-between;font-size:11px;opacity:.6;padding:0 0 18px;min-width:54px;text-align:right}
.hour-plot{flex:1;position:relative}
.hour-grid{position:absolute;inset:0 0 18px}
.hour-grid i{position:absolute;left:0;right:0;border-top:1px dashed var(--line)}
.hour-bars{display:flex;align-items:flex-end;gap:6px;height:170px;padding:0 0 18px}
.hour-bar{flex:1;position:relative;display:flex;align-items:flex-end;height:100%}
.hour-stack{width:100%;display:flex;flex-direction:column-reverse;height:100%;justify-content:flex-start}
.hour-seg{display:block;width:100%;border-radius:3px 3px 0 0}
.hour-mark{position:absolute;bottom:-18px;left:50%;transform:translateX(-50%);font-size:10.5px;opacity:.55;font-style:normal;white-space:nowrap}
.hour-bar.day-zero .hour-stack{height:2px;background:var(--line);border-radius:2px}
.hour-tip{display:none;position:absolute;bottom:100%;left:50%;transform:translateX(-50%);z-index:5;
  background:var(--bg,#fff);border:1px solid var(--line);border-radius:7px;padding:8px 10px;min-width:150px;
  box-shadow:0 6px 20px rgba(0,0,0,.12);font-size:12px;white-space:nowrap}
.hour-tip.flip{left:auto;right:0;transform:none}
.hour-bar:hover .hour-tip{display:block}
.hour-tip strong{display:block;font-size:12px;margin:0 0 5px}
.hour-tip-row{display:flex;align-items:center;gap:6px;opacity:.85}
.hour-tip-row b{margin-left:auto;font-weight:600}
.hour-tip-row i{width:8px;height:8px;border-radius:2px;display:inline-block}
.hour-tip-row.empty{opacity:.5}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:12.5px;font-variant-numeric:tabular-nums}
th,td{text-align:right;white-space:nowrap;padding:8px 10px;border-bottom:1px solid var(--line)}
th{font-weight:500;opacity:.75}
th:first-child,td:first-child{text-align:left;padding-left:0}
td{vertical-align:top}
.exec-table td:first-child,.exec-table th:first-child{width:100%}
.sess-name{font-weight:500;white-space:normal;overflow-wrap:anywhere}
.sess-id{font-size:11px;opacity:.5;font-family:ui-monospace,Consolas,monospace}
.usage-ranking{display:flex;flex-direction:column;gap:9px;min-width:680px}
.rank{display:grid;grid-template-columns:minmax(120px,240px) 1fr 140px repeat(2,145px);gap:10px;align-items:center;font-size:12.5px}
.rank span:nth-last-child(-n+3){text-align:right}
.rank.header{opacity:.7;font-size:12px}
.rank-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rank-track{height:8px;background:var(--line);border-radius:5px;overflow:hidden}
.rank-fill{height:100%;background:var(--accent);border-radius:5px}
.rank-value{opacity:.7;font-variant-numeric:tabular-nums;white-space:nowrap}
.skel-card .val{color:transparent;background:var(--line);border-radius:4px;width:70%}
.skel-bars{display:flex;align-items:flex-end;gap:6px;height:170px}
.skel-bars i{flex:1;background:var(--line);border-radius:3px 3px 0 0;opacity:.5}
.metric-tabs{display:inline-flex;gap:2px;border:1px solid var(--line);border-radius:20px;padding:2px;margin-left:auto}
.metric-tabs button{font:inherit;font-size:11.5px;border:0;background:none;color:inherit;opacity:.6;
  padding:2px 10px;border-radius:20px;cursor:pointer}
.metric-tabs button.on{background:var(--accent);color:#fff;opacity:1}
a.more{font-size:12.5px;text-decoration:none;color:var(--accent)}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:11.5px;opacity:.8;margin:0 0 8px}
.legend-item{display:inline-flex;align-items:center;gap:5px}
.legend-item i{width:9px;height:9px;border-radius:2px;display:inline-block}
.legend-more{opacity:.6}
.hour-stack{gap:1px}
.price-panel{margin:24px 0 0;border-top:1px solid var(--line);padding-top:14px}
.price-panel summary{cursor:pointer;font-size:13px;display:flex;align-items:center;gap:8px}
.price-panel textarea{width:100%;box-sizing:border-box;margin:10px 0 0;padding:9px 11px;border:1px solid var(--line);
  border-radius:6px;font:12.5px/1.55 ui-monospace,Consolas,monospace;background:transparent;color:inherit;resize:vertical}
.price-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 2px}
.price-actions .file{display:inline-block;padding:5px 11px;border:1px solid var(--line);border-radius:6px;cursor:pointer;font-size:12.5px}
.price-actions .file input{display:none}
.price-actions button{font:inherit;font-size:12.5px;padding:5px 13px;border:0;border-radius:6px;background:var(--accent);color:#fff;cursor:pointer}
.price-msg{font-size:12.5px;opacity:.7}
.price-msg.ok{color:#2f9e6a;opacity:1}
.price-msg.err{color:#d24a4a;opacity:1}
.toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 14px}
.toolbar-label{font-size:12.5px;opacity:.7}
.toolbar-hint{font-size:11.5px;opacity:.5}
.toolbar .metric-tabs{margin-left:0}
.busy-note{font-size:12.5px;opacity:.75;margin:0 0 12px;padding:7px 11px;border:1px solid var(--line);border-radius:6px}
</style>
<body>
<h1>账本</h1>
<p class="sub">读执行日志统计真实用量，只读；不改宿主的任何文件。<br><b>金额是自填价目表重算的参考值，不是服务商官方价格，也不是账单</b>——价目表可在本页下方编辑或导入，由使用者自行维护；没配价目的模型显示「—」。
<a class="more" href="/plugins/ledger/detail">看明细 →</a></p>
<div id="chart">
  <div class="stats-grid">${
    Array.from({ length: 9 }).map(() => '<div class="card skel-card"><small>&nbsp;</small><div class="val">0</div><div class="foot">&nbsp;</div></div>').join("")
  }</div>
  <div class="panel"><div class="panel-head"><h2>每日输入 token</h2></div>
  <div class="skel-bars">${
    [38, 62, 45, 81, 55, 92, 48].map((h) => `<i style="height:${h}%"></i>`).join("")
  }</div></div>
</div>
<details class="price-panel" id="price-panel">
  <summary>价目表<span class="badge">${priceCount} 个模型</span></summary>
  <p class="sub" style="margin:8px 0 10px">单位「美元 / 百万 token」。键写 <code>provider|模型条目id</code> 或 <code>provider|模型名</code>；没配的模型金额显示「—」。<b>这是自填价目，不是服务商官方价，也不是账单。</b> 核验日期：${verified || "无"}</p>
  <div class="price-actions">
    <label class="file">选择文件…<input type="file" id="price-file" accept=".json,application/json"></label>
    <button type="button" id="price-save">保存</button>
    <span id="price-msg" class="price-msg"></span>
  </div>
  <textarea id="price-json" rows="12" spellcheck="false">${priceText}</textarea>
</details>
<script>
(function(){
  var file=document.getElementById("price-file"), area=document.getElementById("price-json"),
      btn=document.getElementById("price-save"), msg=document.getElementById("price-msg");
  if(!file||!area||!btn||!msg) return;
  file.addEventListener("change",function(){
    var f=file.files&&file.files[0]; if(!f) return;
    var r=new FileReader();
    r.onload=function(){ area.value=String(r.result||""); msg.textContent="已读入 "+f.name; msg.className="price-msg ok"; };
    r.onerror=function(){ msg.textContent="读文件失败"; msg.className="price-msg err"; };
    r.readAsText(f,"utf-8");
  });
  btn.addEventListener("click",function(){
    var data;
    try{ data=JSON.parse(area.value); }
    catch(e){ msg.textContent="JSON 有问题："+e.message; msg.className="price-msg err"; return; }
    msg.textContent="保存中…"; msg.className="price-msg";
    fetch("/plugins/ledger/price",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({price:data})})
      .then(function(r){ return r.json(); })
      .then(function(j){
        if(j.ok){ msg.textContent="已保存 "+j.count+" 个模型的价目"; msg.className="price-msg ok";
          setTimeout(function(){ location.reload(); },900); }
        else { msg.textContent="没存成："+(j.error||"未知"); msg.className="price-msg err"; }
      })
      .catch(function(e){ msg.textContent="请求失败："+e; msg.className="price-msg err"; });
  });
})();
</script>
<script>
var box = document.getElementById("chart");
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){
  return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c];});}
function n(v){return Number(v||0).toLocaleString("en-US");}
function short(v){
  v = Number(v||0);
  if (v >= 1e9) return (v/1e9).toFixed(v>=1e10?0:1)+"B";
  if (v >= 1e6) return (v/1e6).toFixed(v>=1e7?0:1)+"M";
  if (v >= 1e3) return (v/1e3).toFixed(v>=1e4?0:1)+"K";
  return String(Math.round(v));
}
function money(v){return v == null ? "—" : "$" + Number(v).toFixed(4);}
function savingLabel(v){return v < 0 ? "缓存多付" : "缓存省下";}
function savingAmount(v){return money(v == null ? null : Math.abs(v));}
function duration(ms){
  return ms == null ? "—" : ms < 1000 ? Number(ms.toFixed(1))+" ms" : (ms/1000).toFixed(2)+" s";
}
function countLabel(count){return "n="+n(count);}
function average(ms,count){return count ? duration(ms)+" ("+countLabel(count)+")" : "—";}
function moneyTick(v){
  v = Number(v||0);
  if (v >= 1000) return "$" + (v/1000).toFixed(v>=10000?0:1) + "k";
  if (v >= 10) return "$" + v.toFixed(0);
  if (v >= 1) return "$" + v.toFixed(1);
  return "$" + v.toFixed(2);
}
function nice(v){
  if (!(v>0)) return 1;
  var e = Math.pow(10, Math.floor(Math.log(v)/Math.LN10)), f = v/e;
  var m = f<=1?1: f<=2?2: f<=2.5?2.5: f<=5?5:10;
  return m*e;
}
function cards(s){
  var rate = s.input ? (s.cached/s.input*100).toFixed(1) : "0.0";
  var list = [
    ["请求", n(s.rounds) + " 次", "日志里落盘的每一次"],
    ["输入 token", short(s.input), "每轮重发的上下文"],
    ["输出 token", short(s.output), "模型写出来的部分（含已上报的思考）"],
    ["缓存命中", rate + "%", "全部模型按 token 量合并算", "缓存命中 = 所有模型、所有请求的 cached tokens 之和 ÷ 输入 tokens 之和。按 token 量加权，不是各模型命中率的平均。"],
    ["参考金额", money(s.cost), s.pricedRounds < s.rounds ? "仅计入已定价的 " + n(s.pricedRounds) + " 次" : "按你填的价目重算"],
    ["平均每次耗时", duration(s.avgTotalMs), countLabel(s.totalMsN) + " · 中位 " + duration(s.p50TotalMs)],
    ["平均首字", duration(s.avgFirstTextMs), countLabel(s.firstTextMsN) + " · 中位 " + duration(s.p50FirstTextMs)],
    ["思考占比", s.reasoningPct == null ? "—" : s.reasoningPct.toFixed(1) + "%", countLabel(s.reasoningN) + " · 占全部输出"],
    [savingLabel(s.saved), savingAmount(s.saved), "与全按输入价相比"]
  ];
  return '<div class="stats-grid">' + list.map(function(c){
    var tip = c[3] ? ' title="' + esc(c[3]) + '"' : '';
    return '<div class="card"' + tip + '><small>' + c[0] + '</small><div class="val">' + esc(c[1]) +
      '</div><div class="foot">' + esc(c[2]) + '</div></div>';
  }).join("") + '</div>';
}
function dayChart(days, metric){
  if (!days.length) return '<p class="sub">这几天没有记录。</p>';
  var isCost = metric === "cost";
  function val(d){ return isCost ? (d.cost == null ? 0 : Number(d.cost)) : (Number(d.input)||0); }
  function fmt(v){ return isCost ? money(v) : short(v); }
  function tick(v){ return isCost ? moneyTick(v) : short(v); }
  var raw = Math.max.apply(null, days.map(val).concat([0]));
  if (isCost && days.some(d => d.rounds) && !days.some(d => d.cost != null))
    return '<p class="sub">有请求记录，未配价目或单价不完整。</p>';
  var step = nice(raw/4), top = step*4;
  var ticks = [4,3,2,1,0].map(function(i){return tick(step*i);});
  var grid = [4,3,2,1].map(function(i){return '<i style="bottom:'+i*25+'%"></i>';}).join("");
  var every = days.length > 14 ? Math.ceil(days.length/6) : 1;
  var bars = days.map(function(d, i){
    var v = val(d);
    var h = v ? Math.max(1.5, v/top*100) : 0;
    var flip = i > days.length*0.72 ? " flip" : "";
    var segs = (d.parts||[]).map(function(p){
      var pv = isCost ? (p.cost == null ? 0 : Number(p.cost)) : (Number(p.input)||0);
      if (!pv) return "";
      var ph = Math.max(0.8, pv/top*100);
      return '<span class="hour-seg" style="height:'+ph.toFixed(3)+'%;background:'+modelColor(p.name)+'" title="'+esc(p.name)+'"></span>';
    }).join("");
    var fill = h ? (segs || '<span class="hour-seg" style="height:'+h.toFixed(3)+'%;background:var(--accent)"></span>') : "";
    var tip = d.rounds
      ? '<div class="hour-tip'+flip+'"><strong>'+esc(d.day)+' · '+(isCost ? money(d.cost) : fmt(v))+'</strong>'+
        (d.parts||[]).map(function(p){
          var pv = isCost ? (p.cost == null ? "—" : money(p.cost)) : short(p.input);
          return '<span class="hour-tip-row"><i style="background:'+modelColor(p.name)+'"></i>'+esc(p.name)+'<b>'+pv+'</b></span>';
        }).join("")+
        '<span class="hour-tip-row">输出<b>'+short(d.output)+'</b></span>'+
        '<span class="hour-tip-row">调用<b>'+n(d.rounds)+' 次</b></span>'+
        '<span class="hour-tip-row">参考<b>'+(d.cost == null ? "—" : money(d.cost))+'</b></span></div>'
      : '<div class="hour-tip'+flip+'"><strong>'+esc(d.day)+'</strong><span class="hour-tip-row empty">无记录</span></div>';
    var mark = (i % every === 0) ? '<em class="hour-mark">'+String(d.day).slice(5)+'</em>' : "";
    return '<div class="hour-bar'+(v?"":" day-zero")+'"><div class="hour-stack">'+fill+'</div>'+mark+tip+'</div>';
  }).join("");
  return '<div class="hour-chart"><div class="hour-yaxis">' +
    ticks.map(function(t){return "<span>"+t+"</span>";}).join("") +
    '</div><div class="hour-plot"><div class="hour-grid">'+grid+
    '</div><div class="hour-bars">'+bars+'</div></div></div>';
}
function modelColor(name){
  var h = 0;
  for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
function hour24Chart(hours, metric, emptyText){
  var isCost = metric === "cost";
  function val(d){ return isCost ? (d.cost == null ? 0 : Number(d.cost)) : (Number(d.input)||0); }
  function fmt(v){ return isCost ? money(v) : short(v); }
  function tick(v){ return isCost ? moneyTick(v) : short(v); }
  // 后端给的就是 24 格、按时间升序，直接照排；没有 label 的老数据自己补一个。
  var slots = (hours || []).map(function(h){
    return h && h.label ? h : Object.assign({}, h, { label: String(h.hour).padStart(2, "0") + ":00" });
  });
  if (!slots.length) return '<p class="sub">'+(emptyText||"今天还没有记录。")+'</p>';
  var raw = Math.max.apply(null, slots.map(val).concat([0]));
  if (!slots.some(d => d.rounds)) return '<p class="sub">'+(emptyText||"今天还没有记录。")+'</p>';
  if (isCost && !slots.some(d => d.cost != null))
    return '<p class="sub">有请求记录，未配价目或单价不完整。</p>';
  var step = nice(raw/4), top = step*4;
  var ticks = [4,3,2,1,0].map(function(i){return tick(step*i);});
  var grid = [4,3,2,1].map(function(i){return '<i style="bottom:'+i*25+'%"></i>';}).join("");
  var names = Array.from(new Set(slots.flatMap(d => (d.parts||[]).map(p => p.name))));
  var bars = slots.map(function(d, i){
    var v = val(d);
    var flip = i > 17 ? " flip" : "";
    var segs = (d.parts||[]).map(function(p){
      var pv = isCost ? (p.cost == null ? 0 : Number(p.cost)) : (Number(p.input)||0);
      if (!pv) return "";
      var ph = Math.max(0.8, pv/top*100);
      return '<span class="hour-seg" style="height:'+ph.toFixed(3)+'%;background:'+modelColor(p.name)+'" title="'+esc(p.name)+'"></span>';
    }).join("");
    var tip = d.rounds
      ? '<div class="hour-tip'+flip+'"><strong>'+esc(d.label)+' · '+(isCost ? money(d.cost) : fmt(v))+'</strong>' +
        (d.parts||[]).map(function(p){
          var pv = isCost ? (p.cost == null ? "—" : money(p.cost)) : short(p.input);
          return '<span class="hour-tip-row"><i style="background:'+modelColor(p.name)+'"></i>'+esc(p.name)+'<b>'+pv+'</b></span>';
        }).join("") +
        '<span class="hour-tip-row">调用<b>'+n(d.rounds)+' 次</b></span>' +
        '<span class="hour-tip-row">参考<b>'+(d.cost == null ? "—" : money(d.cost))+'</b></span></div>'
      : '<div class="hour-tip'+flip+'"><strong>'+esc(d.label)+'</strong><span class="hour-tip-row empty">无记录</span></div>';
    var mark = (i % 3 === 0) ? '<em class="hour-mark">'+esc(d.label)+'</em>' : "";
    return '<div class="hour-bar'+(d.rounds?"":" day-zero")+'"><div class="hour-stack">'+segs+'</div>'+mark+tip+'</div>';
  }).join("");
  var legend = names.length > 1
    ? '<div class="legend">' + names.slice(0, 8).map(function(nm){
        return '<span class="legend-item"><i style="background:'+modelColor(nm)+'"></i>'+esc(nm)+'</span>';
      }).join("") + (names.length > 8 ? '<span class="legend-more">+' + (names.length - 8) + '</span>' : "") + '</div>'
    : "";
  return legend + '<div class="hour-chart"><div class="hour-yaxis">' +
    ticks.map(function(t){return "<span>"+t+"</span>";}).join("") +
    '</div><div class="hour-plot"><div class="hour-grid">'+grid+
    '</div><div class="hour-bars">'+bars+'</div></div></div>';
}
function ranking(models, metric){
  if (!models.length) return "";
  var cost = metric === "cost";
  var key = cost ? "cost" : "input";
  var top = models.slice().sort(function(a,b){
    return Number(a[key] == null) - Number(b[key] == null) || (Number(b[key])||0) - (Number(a[key])||0);
  }).slice(0, 8);
  var max = Math.max.apply(null, top.map(function(m){return Number(m[key])||0;}));
  var head = '<div class="rank header"><span>模型</span><span></span><span>请求 · ' + (cost ? "参考金额" : "输入") + '</span><span>平均耗时</span><span>平均首字</span></div>';
  return '<div class="scroll"><div class="usage-ranking">' + head + top.map(function(m){
    var v = Number(m[key])||0;
    var w = (max > 0 && v > 0) ? Math.max(2, Math.round(v/max*100)) : 0;
    var val = cost ? (m.cost == null ? "未配价目" : money(m.cost)) : short(m.input);
    var name = (m.provider || "?") + "|" + (m.label || m.modelId || "?");
    return '<div class="rank"><span class="rank-name" title="'+esc(name)+'">'+esc(name)+'</span>'+
      '<div class="rank-track"><div class="rank-fill" style="width:'+w+'%"></div></div>'+
      '<span class="rank-value">'+esc(n(m.rounds)+' 次 · '+val)+'</span>'+
      '<span>'+esc(average(m.avgTotalMs,m.totalMsN))+'</span>'+
      '<span>'+esc(average(m.avgFirstTextMs,m.firstTextMsN))+'</span></div>';
  }).join("") + "</div></div>";
}
function table(headers, rows, cls){
  if (!rows.length) return '<p class="sub">所选日期没有记录。</p>';
  return '<div class="scroll"><table'+(cls ? ' class="'+cls+'"' : '')+'><thead><tr>'+headers.map(function(h){
    return '<th>'+esc(h)+'</th>';
  }).join("")+'</tr></thead><tbody>'+rows.map(function(row){
    return '<tr>'+row.map(function(cell){
      // 需要自己拼 HTML 的单元格传 {html:"..."}（调用方负责转义）。
      if (cell && typeof cell === "object" && typeof cell.html === "string") return '<td>'+cell.html+'</td>';
      return '<td>'+esc(cell)+'</td>';
    }).join("")+'</tr>';
  }).join("")+'</tbody></table></div>';
}
function fmtTime(iso){
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso || "—");
  function p(v){ return (v < 10 ? "0" : "") + v; }
  return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+" "+
    p(d.getHours())+":"+p(d.getMinutes())+":"+p(d.getSeconds());
}
function diagnostics(s){
  var reasoning = s.reasoningN ? n(s.reasoning) : "—";
  var executions = (s.topExecutions||[]).map(function(e){
    var id = String(e.session || "");
    var name = e.sessionName || "";
    var who = name
      ? '<span class="sess-name">'+esc(name)+'</span><br><span class="sess-id">'+esc(id)+'</span>'
      : '<span class="sess-name">'+esc(id)+'</span>';
    return [
      { html: who },
      { html: '<span title="'+esc(e.startedAt)+'">'+esc(fmtTime(e.startedAt))+'</span>' },
      n(e.requests),
      { html: '<span title="'+esc(n(e.input))+'">'+esc(short(e.input))+'</span>' },
      money(e.cost)
    ];
  });
  var providers = (s.byProvider||[]).map(function(p){
    return [p.provider, n(p.rounds), n(p.input), n(p.output), n(p.cached), money(p.cost)];
  });
  var sessions = (s.topSessions||[]).map(function(r){
    var id = String(r.session || "");
    var name = r.sessionName || "";
    var who = name
      ? '<span class="sess-name">'+esc(name)+'</span><br><span class="sess-id">'+esc(id)+'</span>'
      : '<span class="sess-name">'+esc(id)+'</span>';
    return [
      { html: who },
      n(r.executions),
      n(r.requests),
      { html: '<span title="'+esc(n(r.input))+'">'+esc(short(r.input))+'</span>' },
      money(r.cost)
    ];
  });
  return '<div class="panel"><h2>缓存与思考</h2>'+
    '<p>'+savingLabel(s.saved)+'的钱 <b>'+esc(savingAmount(s.saved))+'</b> · 思考 token <b>'+esc(reasoning)+'</b>（'+
    esc(countLabel(s.reasoningN))+' · 占输出 '+esc(s.reasoningPct == null ? "—" : s.reasoningPct.toFixed(1)+"%")+'） · 思考估算 <b>'+esc(money(s.reasoningCost))+'</b></p>'+
    '<p class="sub">金额只汇总有对应单价的部分。思考费用已包含在输出费用中。</p>'+
    '<h2>失败 / 截断</h2><p>错误事件 <b>'+esc(n(s.errorEvents))+'</b> 次 · 输出截断 <b>'+
    esc(n(s.truncated))+'</b> 次。error 事件数不等于 LLM 请求失败数。</p></div>'+
    '<div class="panel"><div class="panel-head"><h2>最贵的会话</h2></div><p class="sub">按会话汇总所选范围的参考金额，降序最多 10 个。会话一栏显示改名后的名字，下一行灰字是会话 id。</p>'+
    table(["会话","执行","请求","输入","参考金额"],sessions,"exec-table")+'</div>'+
    '<div class="panel"><div class="panel-head"><h2>最贵的执行</h2><span class="badge">共 '+
    esc(n(s.executionsTotal))+' 次</span></div><p class="sub">按已知金额降序，未定价的执行按输入量排在后面，最多显示 10 次。会话一栏显示改名后的名字，下一行灰字是会话 id；开始时间按本机时区。</p>'+
    table(["会话","开始时间","请求","输入","参考金额"],executions,"exec-table")+'</div>'+
    '<div class="panel"><div class="panel-head"><h2>按 provider 汇总</h2></div>'+
    table(["提供商","请求","输入","输出","缓存命中","参考金额"],providers)+'</div>';
}
var PALETTE = ["#5b7cfa","#8f88e8","#4fb3a3","#e0a04a","#d4727c","#6aa6d8","#9c8f5e","#7d7f8c"];
function pickDays(v, fallback, allowed){
  var ok = allowed || [1, "y", 7, 30];
  var s = String(v == null ? "" : v);
  for (var i = 0; i < ok.length; i++) if (String(ok[i]) === s) return ok[i];
  return fallback;
}
var query = {};
try { new URLSearchParams(location.search).forEach(function(v, k){ query[k] = v; }); } catch(e) {}
var state = {
  metric: "input",
  cardDays: pickDays(query.cd, 7),
  chartDays: pickDays(query.ch, 7, [7, 30]),
  rankDays: pickDays(query.rd, 7),
  hourDay: query.hd === "y" ? "y" : "1",
  rankMetric: query.rm === "cost" ? "cost" : "input"
};
function syncUrl(){
  try {
    history.replaceState(null, "", "?cd=" + state.cardDays + "&ch=" + state.chartDays + "&rd=" + state.rankDays + "&hd=" + state.hourDay + "&rm=" + state.rankMetric);
  } catch(e) { /* iframe 或 file 下可能不让改地址，无所谓 */ }
}
var cache = {}, ready = {}, renderSeq = 0;
function load(days){
  var key = String(days);
  if (!cache[key]) {
    ready[key] = false;
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl ? setTimeout(function(){ ctl.abort(); }, 60000) : null;
    var q = key === "y" ? "days=1&offset=1" : "days=" + encodeURIComponent(key);
    cache[key] = fetch("/plugins/ledger/days?" + q, {cache:"no-store", signal: ctl ? ctl.signal : undefined})
      .then(function(r){ return r.json(); })
      .catch(function(e){
        var msg = (e && e.name === "AbortError") ? "超过 60 秒没回来" : String(e);
        return { ok:false, error: msg };
      })
      .then(function(j){
        if (timer) clearTimeout(timer);
        if (j && j.ok && !j.summary) j = { ok:false, error:"缺少统计结果" };
        ready[key] = !!(j && j.ok);
        if (!j || !j.ok) delete cache[key];   // 失败不缓存，下次 render 会重试
        return j;
      });
  }
  return cache[key];
}
var RANGE_NAME = { 1:"今日", y:"昨日", 7:"近7日", 30:"近30日" };
function busyText(list){
  var uniq = [];
  list.forEach(function(d){ if (uniq.indexOf(d) < 0) uniq.push(d); });
  return uniq.map(function(d){ return RANGE_NAME[d] || (d + " 天"); }).join(" / ");
}
function noteBusy(list){
  var el = document.getElementById("busy-note");
  if (!el) {
    el = document.createElement("div");
    el.id = "busy-note";
    el.className = "busy-note";
    box.parentNode.insertBefore(el, box);
  }
  el.textContent = "正在统计" + busyText(list) + "…（要读几千个执行文件，第一次可能要几十秒）";
}
function clearBusy(){ var el = document.getElementById("busy-note"); if (el) el.remove(); }
function metricTabs(cur){
  var isCost = cur === "cost";
  return '<span class="metric-tabs">' +
    '<button data-metric="input" class="' + (isCost ? "" : "on") + '">输入 token</button>' +
    '<button data-metric="cost" class="' + (isCost ? "on" : "") + '">参考金额</button></span>';
}
function rangeTabs(kind, cur, opts){
  return '<span class="metric-tabs">' + opts.map(function(o){
    var on = String(cur) === String(o[0]) ? "on" : "";
    return '<button data-' + kind + '="' + o[0] + '" class="' + on + '">' + o[1] + '</button>';
  }).join("") + '</span>';
}
function rankMetricTabs(cur){
  var isCost = cur === "cost";
  return '<span class="metric-tabs">' +
    '<button data-rankmetric="input" class="' + (isCost ? "" : "on") + '">按 token</button>' +
    '<button data-rankmetric="cost" class="' + (isCost ? "on" : "") + '">按金额</button></span>';
}
function failNote(what, res){
  var days = what === "rank" ? state.rankDays : state.chartDays;
  var name = RANGE_NAME[days] || (days + " 天");
  return '<p class="sub">' + esc(name + "这张没取到：" + ((res && res.error) || "未知错误")) + '</p>';
}
function render(){
  var seq = ++renderSeq;
  var metric = state.metric;
  var isCost = metric === "cost";
  var need = [state.cardDays, state.chartDays, state.rankDays];
  var waiting = need.filter(function(d){ return !ready[String(d)]; });
  if (waiting.length) noteBusy(waiting); else clearBusy();
  Promise.all([load(state.cardDays), load(state.chartDays), load(state.rankDays)]).then(function(pair){
    if (seq !== renderSeq) return;
    var cd = pair[0], ch = pair[1], rd = pair[2];
    if (!cd || !cd.ok) {
      clearBusy();
      box.innerHTML =
        '<div class="toolbar"><span class="toolbar-label">统计范围</span>' +
        rangeTabs("carddays", state.cardDays, [["y","昨日"],[1,"今日"],[7,"近7日"],[30,"近30日"]]) +
        '<span class="toolbar-hint">卡片跟着它变；下面两张图各有自己的切换</span></div>' +
        '<p class="sub">读不到数据：' + esc((cd && cd.error) || "未知错误") + '（点上面的范围可以重试）</p>';
      bind();
      return;
    }
    clearBusy();
    box.innerHTML =
      '<div class="toolbar"><span class="toolbar-label">统计范围</span>' +
      rangeTabs("carddays", state.cardDays, [["y","昨日"],[1,"今日"],[7,"近7日"],[30,"近30日"]]) +
      '<span class="toolbar-hint">卡片跟着它变；下面两张图各有自己的切换</span></div>' +
      cards(cd.summary) +
      '<div class="panel"><div class="panel-head"><h2>' + (state.hourDay === "y" ? "昨日" : "今日") + ' 00:00–24:00</h2>' +
      rangeTabs("hourday", state.hourDay, [["y","昨日"],["1","今日"]]) + metricTabs(metric) +
      '<span class="badge">按钟点 · 分模型</span></div>' +
      hour24Chart((state.hourDay === "y" ? cd.summary.byHour24Prev : cd.summary.byHour24) || [], metric, state.hourDay === "y" ? "昨天还没有记录。" : "今天还没有记录。") +
      '<p class="sub">' + (state.hourDay === "y" ? "昨天的 0 点到 24 点，整天完整。" : "今天的 0 点到 24 点，还没到的小时留空。") + '每小时一格；一根柱子里按模型分段堆叠。</p></div>' +
      '<div class="panel"><div class="panel-head"><h2>每日' + (isCost ? "参考金额" : "输入 token") + '</h2>' +
      rangeTabs("chartdays", state.chartDays, [[7,"近7日"],[30,"近30日"]]) +
      '<span class="badge">按天 · 分模型</span></div>' + ((ch && ch.ok) ? dayChart((ch.summary && ch.summary.byDay) || [], metric) : failNote("chart", ch)) +
      '<p class="sub">' + (isCost
        ? "按价目表重算的参考值，不是账单；没配价目的模型不计。"
        : "输入是每轮重发的上下文，钱基本花在这里。") + '</p></div>' +
      '<div class="panel"><div class="panel-head"><h2>模型排名</h2>' +
      rangeTabs("rankdays", state.rankDays, [["y","昨日"],[1,"今日"],[7,"近7日"],[30,"近30日"]]) +
      rankMetricTabs(state.rankMetric) + '</div>' +
      ((rd && rd.ok) ? ranking(rd.summary.byModelTotal || rd.summary.byModel || [], state.rankMetric) : failNote("rank", rd)) + '</div>' +
      diagnostics(cd.summary);
    bind();
  });
}
// 按钮高亮与内容由同一次 render 一起替换，等待时保留当前画面。
function bind(){
  [].forEach.call(box.querySelectorAll("[data-metric]"), function(b){
    b.onclick = function(){ state.metric = b.getAttribute("data-metric"); render(); };
  });
  [].forEach.call(box.querySelectorAll("[data-carddays]"), function(b){
    b.onclick = function(){ state.cardDays = pickDays(b.getAttribute("data-carddays"), 7); syncUrl(); render(); };
  });
  [].forEach.call(box.querySelectorAll("[data-hourday]"), function(b){
    b.onclick = function(){ state.hourDay = b.getAttribute("data-hourday") === "y" ? "y" : "1"; syncUrl(); render(); };
  });
  [].forEach.call(box.querySelectorAll("[data-chartdays]"), function(b){
    b.onclick = function(){ state.chartDays = Number(b.getAttribute("data-chartdays")); syncUrl(); render(); };
  });
  [].forEach.call(box.querySelectorAll("[data-rankmetric]"), function(b){
    b.onclick = function(){ state.rankMetric = b.getAttribute("data-rankmetric"); syncUrl(); render(); };
  });
  [].forEach.call(box.querySelectorAll("[data-rankdays]"), function(b){
    b.onclick = function(){ state.rankDays = pickDays(b.getAttribute("data-rankdays"), 7); syncUrl(); render(); };
  });
}
render();
</script>`;
}
