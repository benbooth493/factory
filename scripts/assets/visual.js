(function(){
  var D=JSON.parse(document.getElementById('factory-data').textContent||'{}');
  var panel=document.getElementById('panel');
  function el(t,txt,cls){var e=document.createElement(t);if(txt!=null)e.textContent=txt;if(cls)e.className=cls;return e;}
  function clear(){document.querySelectorAll('svg.dimmed').forEach(function(s){s.classList.remove('dimmed');
    s.querySelectorAll('.on').forEach(function(x){x.classList.remove('on');});});}
  function close(){panel.hidden=true;clear();}
  function sel(svg,attr,v){return Array.prototype.filter.call(svg.querySelectorAll('['+attr+']'),function(x){return x.getAttribute(attr)===v;});}
  function open(dia,id,focusPanel){
    var d=D[dia+':'+id];if(!d)return;
    var node=Array.prototype.filter.call(document.querySelectorAll('.node'),function(n){return n.getAttribute('data-dia')===String(dia)&&n.getAttribute('data-id')===id;})[0];
    clear();
    if(node){var svg=node.ownerSVGElement;svg.classList.add('dimmed');node.classList.add('on');
      sel(svg,'data-from',id).concat(sel(svg,'data-to',id)).forEach(function(e){e.classList.add('on');
        var other=e.getAttribute('data-from')===id?e.getAttribute('data-to'):e.getAttribute('data-from');
        sel(svg,'data-id',other).forEach(function(n){n.classList.add('on');});});}
    var body=panel.querySelector('.body');body.textContent='';
    body.appendChild(el('h3',d.label));
    if(d.kind)body.appendChild(el('span',d.kind,'chip'));
    if(d.change)body.appendChild(el('span',d.change,'chip'));
    if(d.sub)body.appendChild(el('p',d.sub,'muted'));
    String(d.detail||'').split(/\n\s*\n/).forEach(function(p){if(!p.trim())return;var para=el('p');
      p.trim().split('`').forEach(function(t,i){para.appendChild(i%2?el('code',t):document.createTextNode(t));});
      body.appendChild(para);});
    if(d.sources.length){body.appendChild(el('h4','Source'));var ul=el('ul');d.sources.forEach(function(s){var li=el('li');
      if(s.href&&/^https?:\/\//.test(s.href)){var a=el('a',s.text);a.href=s.href;a.target='_blank';a.rel='noopener';li.appendChild(a);}
      else li.appendChild(el('code',s.text));ul.appendChild(li);});body.appendChild(ul);}
    [['out','Uses'],['in','Used by']].forEach(function(p){var list=d[p[0]];if(!list.length)return;
      body.appendChild(el('h4',p[1]));var ul=el('ul');list.forEach(function(x){var li=el('li');
        var b=el('button',d.names[x[0]]||x[0],'jump');b.type='button';b.onclick=function(){open(dia,x[0],true);};li.appendChild(b);
        if(x[1])li.appendChild(el('span',' — '+x[1],'muted'));ul.appendChild(li);});body.appendChild(ul);});
    panel.hidden=false;if(focusPanel)panel.querySelector('.close').focus();
  }
  document.addEventListener('click',function(ev){
    var n=ev.target.closest&&ev.target.closest('.node');
    if(n){open(n.getAttribute('data-dia'),n.getAttribute('data-id'));ev.stopPropagation();return;}
    var f=ev.target.closest&&ev.target.closest('button.fit');
    if(f){var c=f.closest('figure').querySelector('.canvas');var on=c.classList.toggle('fitted');f.setAttribute('aria-pressed',on);return;}
    if(!(ev.target.closest&&ev.target.closest('.panel')))close();
  });
  document.addEventListener('keydown',function(ev){
    if(ev.key==='Escape')close();
    var n=ev.target.closest&&ev.target.closest('.node');
    if(n&&(ev.key==='Enter'||ev.key===' ')){ev.preventDefault();open(n.getAttribute('data-dia'),n.getAttribute('data-id'),true);}
  });
  panel.querySelector('.close').addEventListener('click',close);
})();
