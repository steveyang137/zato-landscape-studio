/* Loaded on demand. TensorFlow.js and both BodyPix model artifacts are bundled locally. */
/*__PEOPLE_TF__*/
/*__PEOPLE_WASM_JS__*/

globalThis.ZatoPeople = (() => {
  "use strict";
  let modelPromise;

  async function selectBackend(tf) {
    try {
      if (typeof WebAssembly !== "undefined" && await tf.env().getAsync("WASM_HAS_SIMD_SUPPORT")) {
        // The standalone file and static host can both run this single-threaded CPU binary.
        tf.env().set("WASM_HAS_MULTITHREAD_SUPPORT",false);
        const embedded = "data:application/wasm;base64," + /*__PEOPLE_WASM_BINARY__*/;
        tf.wasm.setWasmPaths({
          "tfjs-backend-wasm.wasm":embedded,
          "tfjs-backend-wasm-simd.wasm":embedded,
          "tfjs-backend-wasm-threaded-simd.wasm":embedded
        });
        if (await tf.setBackend("wasm")) return;
      }
    } catch {
      // Some environments disable WebAssembly. All required kernels also exist in pure JS.
    }
    await tf.setBackend("cpu");
  }

  async function openModel() {
    const tf = globalThis.tf;
    await selectBackend(tf);
    const graph = /*__PEOPLE_GRAPH__*/;
    const bytes = Uint8Array.from(atob(/*__PEOPLE_WEIGHTS__*/), c => c.charCodeAt(0));
    return tf.loadGraphModel(tf.io.fromMemory({
      modelTopology: graph.modelTopology,
      weightSpecs: graph.weightsManifest[0].weights,
      weightData: bytes.buffer
    }));
  }

  function alignedSize(length) {
    // The MobileNet graph is fully convolutional with output stride eight.
    return 8 * Math.max(2, Math.round((length - 1) / 8)) + 1;
  }

  function readWindow(image, region, w, h) {
    const rgb = new Float32Array(w*h*3);
    const {x,y,width,height} = region;
    const {data} = image;
    for (let j=0, p=0; j<h; j++) {
      const sy=y+j*(height-1)/(h-1), y0=Math.floor(sy), y1=Math.min(y+height-1,y0+1);
      const fy=sy-y0, top=y0*image.width, bottom=y1*image.width;
      for (let i=0; i<w; i++) {
        const sx=x+i*(width-1)/(w-1), x0=Math.floor(sx), x1=Math.min(x+width-1,x0+1);
        const fx=sx-x0, a=(top+x0)*4, b=(top+x1)*4, c=(bottom+x0)*4, d=(bottom+x1)*4;
        // Composite translucent pixels on middle gray before normalization.
        const wa=(1-fy)*(1-fx)*data[a+3]/255, wb=(1-fy)*fx*data[b+3]/255;
        const wc=fy*(1-fx)*data[c+3]/255, wd=fy*fx*data[d+3]/255;
        const coverage=wa+wb+wc+wd;
        for (let k=0; k<3; k++) {
          rgb[p++]=(wa*data[a+k]+wb*data[b+k]+wc*data[c+k]+wd*data[d+k])/127.5-coverage;
        }
      }
    }
    return rgb;
  }

  function predict(model, image, region, longEdge) {
    const scale = longEdge/Math.max(region.width,region.height);
    const w = alignedSize(region.width*scale), h = alignedSize(region.height*scale);
    const tf = globalThis.tf;
    const mask = tf.tidy(() => {
      const input = tf.tensor4d(readWindow(image,region,w,h),[1,h,w,3]);
      const logits = model.execute(input,"float_segments");
      return tf.image.resizeBilinear(logits,[h,w],true).greater(0).dataSync();
    });
    return {width:w, height:h, data:mask};
  }

  // Only add complete, small components that the full-scene pass missed.
  // This keeps tile seams and conflicting outlines out of larger silhouettes.
  function selectDistantPeople(tile, rect, image, whole) {
    const {width:w,height:h,data} = tile;
    const queue = new Int32Array(data.length);
    const gx = Array.from({length:w}, (_,x)=>Math.round((rect.x + x*(rect.width-1)/(w-1))*(whole.width-1)/(image.width-1)));
    const gy = Array.from({length:h}, (_,y)=>Math.round((rect.y + y*(rect.height-1)/(h-1))*(whole.height-1)/(image.height-1))*whole.width);
    let found=false;
    for (let start=0; start<data.length; start++) {
      if (data[start]!==1) continue;
      queue[0]=start; data[start]=0;
      let size=1, overlap=0, left=w,right=0,top=h,bottom=0;
      for (let head=0; head<size; head++) {
        const p=queue[head], x=p%w, y=(p-x)/w;
        overlap+=whole.data[gy[y]+gx[x]];
        left=Math.min(left,x); right=Math.max(right,x); top=Math.min(top,y); bottom=Math.max(bottom,y);
        if (x>0 && data[p-1]===1) {data[p-1]=0; queue[size++]=p-1;}
        if (x+1<w && data[p+1]===1) {data[p+1]=0; queue[size++]=p+1;}
        if (y>0 && data[p-w]===1) {data[p-w]=0; queue[size++]=p-w;}
        if (y+1<h && data[p+w]===1) {data[p+w]=0; queue[size++]=p+w;}
      }
      const clipped = (rect.x>0 && left<3) || (rect.y>0 && top<3) ||
        (rect.x+rect.width<image.width && right>=w-3) || (rect.y+rect.height<image.height && bottom>=h-3);
      if (clipped || size<12 || size>data.length*.06 || overlap>size*.18 ||
          right-left>w*.45 || bottom-top>h*.45) continue;
      for (let i=0; i<size; i++) data[queue[i]]=2;
      found=true;
    }
    return found;
  }

  function mergeWindows(whole, windows, image) {
    const scale=Math.min(1,961/Math.max(image.width,image.height));
    const width=Math.round(image.width*scale), height=Math.round(image.height*scale);
    const data=new Uint8Array(width*height);
    for (let y=0;y<height;y++) {
      const row=Math.round(y*(whole.height-1)/(height-1))*whole.width;
      for (let x=0;x<width;x++) data[y*width+x]=whole.data[row+Math.round(x*(whole.width-1)/(width-1))];
    }
    for (const {tile,rect} of windows) {
      const left=rect.x*(width-1)/(image.width-1), top=rect.y*(height-1)/(image.height-1);
      const spanX=(rect.width-1)*(width-1)/(image.width-1), spanY=(rect.height-1)*(height-1)/(image.height-1);
      for (let y=Math.ceil(top);y<=Math.min(height-1,top+spanY);y++) {
        const row=Math.round((y-top)*(tile.height-1)/spanY)*tile.width;
        for (let x=Math.ceil(left);x<=Math.min(width-1,left+spanX);x++) {
          if (tile.data[row+Math.round((x-left)*(tile.width-1)/spanX)]===2) data[y*width+x]=1;
        }
      }
    }
    return {width,height,data};
  }

  async function segment(image) {
    if (!modelPromise) modelPromise = openModel().catch(error => {modelPromise=null; throw error;});
    const model = await modelPromise;
    const whole=predict(model,image,{x:0,y:0,width:image.width,height:image.height},513);
    const sceneSize=Math.max(image.width,image.height);
    if (sceneSize<520 || Math.min(image.width,image.height)<128 ||
        whole.data.reduce((count,v)=>count+v,0)>whole.data.length*.14) return whole;
    const width=Math.round(image.width*.62), height=Math.round(image.height*.62), windows=[];
    for (const y of [0,image.height-height]) {
      for (const x of [0,image.width-width]) {
        // Allow input events between passes when the browser cannot create a worker.
        await new Promise(resolve=>setTimeout(resolve,0));
        const rect={x,y,width,height}, tile=predict(model,image,rect,481);
        if (selectDistantPeople(tile,rect,image,whole)) windows.push({tile,rect});
      }
    }
    return windows.length ? mergeWindows(whole,windows,image) : whole;
  }

  return {segment};
})();
