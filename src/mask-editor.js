/* Local binary retouching of the person silhouette. Strokes live in the original photo's coordinates. */
globalThis.ZatoMaskEditor = (() => {
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));

  function toOriginal(point, frame, img) {
    const x = point.x + frame.x, y = point.y + frame.y;
    switch (frame.turn) {
      case 1: return {x:y, y:img.naturalHeight-x};
      case 2: return {x:img.naturalWidth-x, y:img.naturalHeight-y};
      case 3: return {x:img.naturalWidth-y, y:x};
      default: return {x,y};
    }
  }

  function toFrame(p, frame, img) {
    let x = p.x, y = p.y;
    switch (frame.turn) {
      case 1: x=img.naturalHeight-p.y; y=p.x; break;
      case 2: x=img.naturalWidth-p.x; y=img.naturalHeight-p.y; break;
      case 3: x=p.y; y=img.naturalWidth-p.x; break;
    }
    return {x:x-frame.x, y:y-frame.y};
  }

  function pixelMask(base, width, height) {
    const mask = {width, height, data:new Uint8Array(width*height)};
    if (!base) return mask;
    if (width === base.width && height === base.height) {mask.data.set(base.data); return mask;}
    const columns = Int32Array.from({length:width}, (_, x) => Math.floor((x+0.5)*base.width/width));
    for (let y=0, i=0; y<height; y++) {
      const row = Math.floor((y+0.5)*base.height/height)*base.width;
      for (let x=0; x<width; x++, i++) mask.data[i]=base.data[row+columns[x]];
    }
    return mask;
  }

  // Rasterize a round brush between consecutive samples. Only pixels within
  // the segment's radius are touched, including along long diagonal drags.
  function brushSegment(mask, frame, bounds, a, b, radius, ink) {
    const {width,height,data} = mask;
    const sx=width/frame.w, sy=height/frame.h;
    const dx=b.x-a.x, dy=b.y-a.y, lengthSquared=dx*dx+dy*dy;
    const firstY=Math.max(0,Math.floor(Math.max(bounds.top,Math.min(a.y,b.y)-radius)*sy));
    const endY=Math.min(height,Math.ceil(Math.min(bounds.bottom,Math.max(a.y,b.y)+radius)*sy));
    for (let y=firstY; y<endY; y++) {
      const cy=(y+0.5)/sy;
      if (cy<bounds.top || cy>=bounds.bottom) continue;
      const lo = dy ? clamp((cy-radius-a.y)/dy,0,1) : 0;
      const hi = dy ? clamp((cy+radius-a.y)/dy,0,1) : 1;
      const x0=a.x+dx*lo, x1=a.x+dx*hi;
      const firstX=Math.max(0,Math.floor(Math.max(bounds.left,Math.min(x0,x1)-radius)*sx));
      const endX=Math.min(width,Math.ceil(Math.min(bounds.right,Math.max(x0,x1)+radius)*sx));
      for (let x=firstX; x<endX; x++) {
        const cx=(x+0.5)/sx;
        if (cx<bounds.left || cx>=bounds.right) continue;
        const t=lengthSquared ? clamp(((cx-a.x)*dx+(cy-a.y)*dy)/lengthSquared,0,1) : 0;
        const ex=cx-a.x-t*dx, ey=cy-a.y-t*dy;
        if (ex*ex+ey*ey<=radius*radius) data[y*width+x]=ink;
      }
    }
  }

  function replay(mask, strokes, frame, img) {
    for (const stroke of strokes) {
      const c=toFrame(stroke.clip[0],frame,img), d=toFrame(stroke.clip[1],frame,img);
      const bounds={left:Math.min(c.x,d.x), top:Math.min(c.y,d.y),
        right:Math.max(c.x,d.x), bottom:Math.max(c.y,d.y)};
      if (bounds.right<=0 || bounds.bottom<=0 || bounds.left>=frame.w || bounds.top>=frame.h) continue;
      let last=toFrame(stroke.points[0],frame,img);
      for (const point of stroke.points) {
        const next=toFrame(point,frame,img);
        brushSegment(mask,frame,bounds,last,next,stroke.radius,stroke.ink);
        last=next;
      }
    }
  }

  function create({photo,container,onChange=()=>{},onEditingChange=()=>{}}) {
    const style=document.createElement("style");
    style.textContent=`
      #mask-tools{font-size:15px;margin-top:5px}
      #mask-tools button{line-height:1.65;white-space:nowrap}
      #mask-tools button[aria-pressed=true],#mask-apply{color:white;text-decoration:underline;text-underline-offset:3px}
      #mask-tools label{display:inline-flex;align-items:center;gap:5px}
      #mask-tools select{font:inherit;color:white;border:1px solid #777;background:#111}
      #mask-panel{display:flex;flex-wrap:wrap;align-items:center;gap:3px 13px}
      #mask-panel span{color:var(--quiet);font-size:13px}
      #mask-surface{position:absolute;inset:0;z-index:3;touch-action:none;cursor:crosshair;opacity:.62;image-rendering:pixelated}
      #mask-cursor{position:absolute;z-index:4;transform:translate(-50%,-50%);border:1px solid white;border-radius:50%;box-shadow:0 0 0 1px black;pointer-events:none}
      .photo[data-mask-editing=true] #input-canvas{display:block!important;clip-path:none}
      .photo[data-mask-editing=true] #result-canvas,.photo[data-mask-editing=true] .tags,.photo[data-mask-editing=true] .divider{display:none}
      @media(max-width:600px){#mask-tools button,#mask-tools select{min-height:30px}}
    `;
    document.head.appendChild(style);
    container.innerHTML=`<button id="mask-edit" type="button" aria-controls="mask-panel" aria-expanded="false">修整剪影</button>
      <div id="mask-panel" hidden><button id="mask-paint" type="button" aria-pressed="true">补画</button>
      <button id="mask-erase" type="button" aria-pressed="false">擦除</button>
      <label>笔径<select id="mask-size" title="预览中的画笔直径">
      <option>1</option><option>3</option><option selected>8</option><option>16</option><option>32</option></select>px</label>
      <button type="button" id="mask-undo">撤销一笔</button><button type="button" id="mask-apply">应用</button>
      <button type="button" id="mask-cancel">取消</button><span>金色为人物范围</span></div>`;
    const find=id=>container.querySelector("#"+id);
    const toggle=find("mask-edit"), panel=find("mask-panel"), size=find("mask-size"), undo=find("mask-undo");
    const surface=document.createElement("canvas"), cursor=document.createElement("span");
    surface.id="mask-surface"; surface.tabIndex=0;
    surface.setAttribute("aria-label","修整人物剪影画布");
    cursor.id="mask-cursor"; cursor.setAttribute("aria-hidden","true");
    photo.append(surface,cursor);
    const ctx=surface.getContext("2d");
    const gold=new Uint32Array(new Uint8Array([246,184,88,255]).buffer)[0];
    let img=null, frame=null, base=null, saved=[], draft=null, available=false, ink=1;
    let active=null, preview=null, pixels=null, overlay=null, rendered=null, repaint=0;
    surface.hidden=cursor.hidden=container.hidden=true;

    function getMask() {
      if (!frame || !saved.length) return base;
      if (!rendered) {
        rendered=pixelMask(base,frame.w,frame.h);
        replay(rendered,saved,frame,img);
      }
      return rendered;
    }
    function redraw() {
      if (repaint) return;
      repaint=requestAnimationFrame(()=>{
        repaint=0;
        if (!draft) return;
        for (let i=0; i<overlay.length; i++) overlay[i]=preview.data[i] ? gold : 0;
        ctx.putImageData(pixels,0,0);
      });
    }
    function rebuildPreview() {
      const scale=Math.min(1,1024/Math.max(frame.w,frame.h));
      const w=Math.max(1,Math.round(frame.w*scale)), h=Math.max(1,Math.round(frame.h*scale));
      if (!pixels || pixels.width!==w || pixels.height!==h) {
        surface.width=w; surface.height=h; pixels=ctx.createImageData(w,h);
        overlay=new Uint32Array(pixels.data.buffer);
      }
      preview=pixelMask(base,w,h); replay(preview,draft,frame,img); redraw();
      undo.disabled=!draft.length;
    }
    function open() {
      if (!available || !frame || draft) return;
      draft=saved.slice(); surface.hidden=panel.hidden=false; toggle.hidden=true;
      photo.dataset.maskEditing="true"; toggle.setAttribute("aria-expanded","true");
      rebuildPreview(); surface.focus({preventScroll:true}); onEditingChange(true);
    }
    function close(refocus) {
      if (!draft) return;
      const pointer=active && active.id;
      active=null; draft=null; preview=null; pixels=null; overlay=null;
      if (pointer!=null && surface.hasPointerCapture(pointer)) surface.releasePointerCapture(pointer);
      cancelAnimationFrame(repaint); repaint=0;
      surface.hidden=cursor.hidden=panel.hidden=true; toggle.hidden=false; surface.width=surface.height=1;
      delete photo.dataset.maskEditing; toggle.setAttribute("aria-expanded","false");
      if (refocus && available) toggle.focus({preventScroll:true});
      onEditingChange(false);
    }
    function setFrame(original,next) {
      if (original!==img) saved=[];
      close(false); img=original; frame=next; base=null; rendered=null;
    }
    function setBase(mask) {
      if (base===mask) return;
      base=mask; rendered=null;
      if (draft) rebuildPreview();
    }
    function setAvailable(value) {
      available=!!value; container.hidden=!available;
      if (!available) close(false);
    }
    function choose(next) {
      ink=next;
      find("mask-paint").setAttribute("aria-pressed",String(next===1));
      find("mask-erase").setAttribute("aria-pressed",String(next===0));
    }
    function apply() {
      if (!draft) return;
      const changed=saved.length!==draft.length || saved.some((stroke,i)=>stroke!==draft[i]);
      saved=draft; rendered=changed ? null : rendered;
      close(true);
      if (changed) onChange(getMask());
    }
    function undoStroke() {
      if (!draft || !draft.length || active) return;
      draft.pop(); rebuildPreview();
    }
    toggle.addEventListener("click",open);
    find("mask-paint").addEventListener("click",()=>choose(1));
    find("mask-erase").addEventListener("click",()=>choose(0));
    find("mask-apply").addEventListener("click",apply);
    find("mask-cancel").addEventListener("click",()=>close(true));
    undo.addEventListener("click",undoStroke);
    function pointAt(event) {
      const rect=surface.getBoundingClientRect();
      const r=Number(size.value)*frame.w/(2*rect.width);
      let x=(event.clientX-rect.left)*frame.w/rect.width, y=(event.clientY-rect.top)*frame.h/rect.height;
      if (r<=0.5) {x=Math.floor(x)+0.5; y=Math.floor(y)+0.5;}
      cursor.hidden=false;
      cursor.style.left=x/frame.w*100+"%"; cursor.style.top=y/frame.h*100+"%";
      cursor.style.width=Math.max(1,2*r)/frame.w*100+"%"; cursor.style.height=Math.max(1,2*r)/frame.h*100+"%";
      return {x,y};
    }
    const extent=()=>({left:0,top:0,right:frame.w,bottom:frame.h});
    surface.addEventListener("pointerdown",event=>{
      if (!draft || active || event.button!==0) return;
      event.preventDefault(); event.stopPropagation(); surface.focus({preventScroll:true});
      const p=pointAt(event), radius=Math.max(0.5,Number(size.value)*frame.w/(2*surface.clientWidth));
      const stroke={ink,radius,points:[toOriginal(p,frame,img)],clip:[
        toOriginal({x:0,y:0},frame,img),toOriginal({x:frame.w,y:frame.h},frame,img)]};
      draft.push(stroke); active={id:event.pointerId,stroke,last:p};
      surface.setPointerCapture(event.pointerId);
      brushSegment(preview,frame,extent(),p,p,radius,ink); redraw(); undo.disabled=false;
    });
    function move(event) {
      if (!draft || (active && event.pointerId!==active.id)) return;
      const p=pointAt(event);
      if (!active || (p.x===active.last.x && p.y===active.last.y)) return;
      const {stroke,last}=active;
      stroke.points.push(toOriginal(p,frame,img));
      brushSegment(preview,frame,extent(),last,p,stroke.radius,stroke.ink);
      active.last=p; redraw();
    }
    surface.addEventListener("pointermove",move);
    surface.addEventListener("pointerup",event=>{
      if (!active || event.pointerId!==active.id) return;
      move(event); active=null;
      if (event.pointerType==="touch") cursor.hidden=true;
    });
    surface.addEventListener("lostpointercapture",()=>{active=null;});
    surface.addEventListener("pointerleave",()=>{cursor.hidden=true;});
    function keys(event) {
      if (!draft) return;
      if (event.key==="Escape") close(true);
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==="z") undoStroke();
      else return;
      event.preventDefault(); event.stopPropagation();
    }
    surface.addEventListener("keydown",keys); panel.addEventListener("keydown",keys);
    return {setFrame,setBase,setAvailable,getMask,
      get editing(){return draft!==null;},get hasEdits(){return saved.length>0;}};
  }
  return {create};
})();
