/* Start the offline person segmenter only when an edit needs its mask. */
globalThis.ZatoPeopleLoader = (() => {
  let worker, pending, generation = 0, mainLoad, mainQueue = Promise.resolve();
  const code = () => document.getElementById("people-code").textContent;

  function cancel() {
    generation++;
    if (!pending) return;
    worker.terminate(); worker = null;
    pending.reject(new Error("画幅已更换")); pending = null;
  }

  function readPixels(canvas) {
    const scale = Math.min(1, 1440 / Math.max(canvas.width, canvas.height));
    if (scale === 1) return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const small = document.createElement("canvas");
    small.width = Math.max(1, Math.round(canvas.width * scale));
    small.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = small.getContext("2d", {willReadFrequently:true});
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, small.width, small.height);
    return ctx.getImageData(0, 0, small.width, small.height);
  }

  function inWorker(pixels) {
    if (!worker) {
      const handler = async ({data}) => {
        try {
          const mask = await self.ZatoPeople.segment(data);
          self.postMessage({mask}, [mask.data.buffer]);
        } catch (error) { self.postMessage({error:String(error.message || error)}); }
      };
      const url = URL.createObjectURL(new Blob([code(), "\nself.onmessage = ", handler.toString()], {type:"text/javascript"}));
      try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
    }
    const activeWorker=worker;
    return new Promise((resolve, reject) => {
      pending = {reject};
      activeWorker.onmessage = ({data}) => {
        if (worker!==activeWorker) return;
        pending = null;
        if (data.error) reject(new Error(data.error));
        else resolve(data.mask);
      };
      activeWorker.onerror = event => {
        event.preventDefault();
        if (worker!==activeWorker) return;
        pending = null; reject(new Error(event.message));
      };
      activeWorker.postMessage(pixels);
    });
  }

  function loadOnMainThread() {
    if (!mainLoad) mainLoad = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      const url = URL.createObjectURL(new Blob([code()], {type:"text/javascript"}));
      script.onload = () => {
        URL.revokeObjectURL(url); script.remove();
        if (globalThis.ZatoPeople) resolve(globalThis.ZatoPeople);
        else { mainLoad = null; reject(new Error("无法载入人物识别模型")); }
      };
      script.onerror = () => { URL.revokeObjectURL(url); script.remove(); mainLoad = null; reject(new Error("无法载入人物识别模型")); };
      script.src = url; document.head.appendChild(script);
    });
    return mainLoad;
  }

  async function segment(canvas) {
    const version = generation, pixels = readPixels(canvas);
    if (typeof Worker === "function") {
      try { return await inWorker(pixels); }
      catch (error) {
        if (version !== generation) throw error;
        if (worker) worker.terminate();
        worker = null; pending = null;
      }
    }
    const run = mainQueue.then(async () => {
      if (version !== generation) throw new Error("画幅已更换");
      const people = await loadOnMainThread();
      return people.segment(pixels);
    });
    mainQueue = run.catch(() => {});
    return run;
  }
  return {segment, cancel};
})();
