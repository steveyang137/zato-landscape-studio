/* Deterministic photograph processing in sRGB display space. */
globalThis.ZatoEngine = (() => {
  const workingLongEdge = 976;
  const grainLevels = 128;
  const inkTables = new Map();
  const cachedFrames = new WeakMap();
  const limit = (v, min, max) => Math.max(min, Math.min(max, v));
  const continuousTones = Uint8Array.from({length: 256}, (_, i) => i);

  function limits(value, fallback) {
    return Number.isFinite(value) ? limit(value, 0, 1) : fallback;
  }

  function smoothUnit(v) {
    const t = limit(v, 0, 1);
    return t * t * (3 - 2 * t);
  }

  function toneAt(quantiles, fraction) {
    const q = fraction * 32, lo = Math.min(31, Math.floor(q));
    return quantiles[lo] + (q - lo) * (quantiles[lo + 1] - quantiles[lo]);
  }

  function posterizedTones(quantiles, steps) {
    if (![3, 6, 12].includes(steps)) return continuousTones;
    const black = quantiles[0], white = toneAt(quantiles, 0.98);
    const levels = new Uint8Array(steps);
    for (let i = 0; i < steps; i++) {
      const position = i / (steps - 1);
      // Space the inks partly by measured scene exposure. The linear part
      // keeps separate shadow bands even on plates with a long black tail.
      const even = black + (white - black) * position;
      const measured = toneAt(quantiles, 0.98 * position);
      levels[i] = Math.round(0.45 * even + 0.55 * measured);
    }
    const table = new Uint8Array(256);
    let band = 0;
    for (let v = 0; v < table.length; v++) {
      while (band + 1 < steps && 2 * v > levels[band] + levels[band + 1]) band++;
      table[v] = levels[band];
    }
    return table;
  }

  // Choose whole measured RGB triplets. Independent per-channel noise would
  // lose the characteristic cyan and cobalt flecks on the winter plates.
  function prepareInk(profile) {
    if (inkTables.has(profile)) return inkTables.get(profile);
    const table = new Uint8ClampedArray(256 * grainLevels * 3);
    const base = new Uint8ClampedArray(256 * 3);
    const rows = profile.inkByTone.map(distribution => {
      const row = new Float32Array(grainLevels * 3);
      let i = 0, cumulative = distribution[0][3];
      for (let j = 0; j < grainLevels; j++) {
        const point = (j + 0.5) / grainLevels;
        while (point > cumulative && i + 1 < distribution.length) {
          cumulative += distribution[++i][3];
        }
        for (let c = 0; c < 3; c++) row[j * 3 + c] = distribution[i][c];
      }
      return row;
    });
    for (let tone = 0; tone < 256; tone++) {
      const band = limit((tone - 3.5) / 8, 0, 31);
      const lo = Math.floor(band), part = band - lo;
      const dark = rows[lo], light = rows[Math.min(31, lo + 1)];
      const mean = [0, 0, 0];
      const start = tone * grainLevels * 3;
      for (let i = 0; i < dark.length; i++) {
        const v = dark[i] + part * (light[i] - dark[i]);
        table[start + i] = v;
        mean[i % 3] += v / grainLevels;
      }
      const offset = tone - (0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2]);
      for (let c = 0; c < 3; c++) base[tone * 3 + c] = mean[c] + offset;
      // A flat black needs to stay flat in the darkest shadows, even when
      // its calibration bin contains a handful of blue specks.
      for (let i = 0; i < dark.length; i++) {
        const v = Math.max(0, table[start + i] + offset);
        table[start + i] = tone < 4 ? v * (tone / 4) : v;
      }
    }
    const ink = {table, base};
    inkTables.set(profile, ink);
    return ink;
  }

  function axisIndices(length, cells) {
    const out = new Int32Array(length);
    for (let i = 0; i < length; i++) out[i] = Math.floor((i + 0.5) * cells / length);
    return out;
  }

  function prepareFrame(image) {
    if (cachedFrames.has(image)) return cachedFrames.get(image);
    const {width, height, data} = image;
    const scale = Math.min(1, workingLongEdge / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const mapX = axisIndices(width, w), mapY = axisIndices(height, h);
    const luma = new Float32Array(w * h), weight = new Float32Array(w * h);
    for (let y = 0, i = 0; y < height; y++) {
      const row = mapY[y] * w;
      for (let x = 0; x < width; x++, i += 4) {
        const cell = row + mapX[x], a = data[i + 3] / 255;
        luma[cell] += a * (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
        weight[cell] += a;
      }
    }
    for (let i = 0; i < luma.length; i++) {
      if (weight[i]) luma[i] /= weight[i];
    }
    const histogram = new Float64Array(256), guide = new Uint8Array(w * h);
    const random = new Uint8Array(w * h);
    let total = 0, seed = 0x71c942f1;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        // Each cell always gets the same grain, including after slider edits.
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        random[i] = seed >>> 25;
        if (!weight[i]) continue;
        const left = x > 0 && weight[i - 1] ? luma[i - 1] : luma[i];
        const right = x + 1 < w && weight[i + 1] ? luma[i + 1] : luma[i];
        const up = y > 0 && weight[i - w] ? luma[i - w] : luma[i];
        const down = y + 1 < h && weight[i + w] ? luma[i + w] : luma[i];
        const surround = (left + right + up + down) * 0.25;
        // A bounded unsharp mask lifts existing edges without drawing outlines.
        guide[i] = limit(Math.round(luma[i] + 0.32 * limit(luma[i] - surround, -32, 32)), 0, 255);
        histogram[guide[i]] += weight[i];
        total += weight[i];
      }
    }
    // Spread each bin over a narrow neighborhood so a nearly uniform sky
    // does not turn into a full contrast ramp when ranked.
    const prefix = new Float64Array(257), rank = new Float32Array(256);
    for (let i = 0; i < 256; i++) prefix[i + 1] = prefix[i] + histogram[i];
    for (let tone = 0; tone < 256; tone++) {
      let sum = 0;
      for (let d = -4; d <= 4; d++) {
        const k = limit(tone + d, 0, 255);
        sum += (prefix[k] + 0.5 * histogram[k]) / (total || 1);
      }
      rank[tone] = limit(0.84 * sum / 9 + 0.16 * tone / 255, 0, 1);
    }
    const frame = {w, h, mapX, mapY, guide, random, rank, weight};
    cachedFrames.set(image, frame);
    return frame;
  }

  function shadowMask(frame) {
    if (frame.shadowMask) return frame.shadowMask;
    const {w, h, guide, rank, weight} = frame;
    const mask = new Uint8Array(w * h);
    const axes = [[1, 0], [0, 1], [1, 1], [-1, 1]];
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        if (!weight[i]) continue;
        const center = guide[i];
        let sum = center, paired = 0;
        for (const [dx, dy] of axes) {
          const x1 = x - dx, x2 = x + dx, y1 = y - dy, y2 = y + dy;
          const a = y1 * w + x1, b = y2 * w + x2;
          const left = x1 >= 0 && x1 < w && y1 >= 0 && y1 < h && weight[a] ? guide[a] : center;
          const right = x2 >= 0 && x2 < w && y2 >= 0 && y2 < h && weight[b] ? guide[b] : center;
          sum += left + right;
          paired = Math.max(paired, Math.min(left, right));
        }
        // A bright center supported on both sides can be a one-pixel window
        // mullion or a sliver of snow. An isolated fleck lacks that support.
        const localMean = sum / 9;
        const ridge = Math.min(center, paired) - localMean;
        const keepLine = smoothUnit((ridge - 3) / 12);
        const darkArea = 1 - smoothUnit((rank[Math.round(localMean)] - 0.21) / 0.35);
        mask[i] = Math.round(255 * darkArea * (1 - keepLine));
      }
    }
    frame.shadowMask = mask;
    return mask;
  }

  const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  function colorDistance(r, g, b, color) {
    const dr = r - color[0], dg = g - color[1], db = b - color[2];
    return 0.30 * dr * dr + 0.52 * dg * dg + 0.18 * db * db;
  }

  function closestColor(colors, r, g, b) {
    let best = 0, distance = Infinity;
    for (let k = 0; k < colors.length; k++) {
      const d = colorDistance(r, g, b, colors[k]);
      if (d < distance) { best = k; distance = d; }
    }
    return best;
  }

  function adaptiveSamples(image, frame) {
    if (frame.samples) return frame.samples;
    const {width, height, data} = image, {w, h, mapX, mapY, weight} = frame;
    const rgb = new Uint8ClampedArray(w * h * 3);
    if (w === width && h === height) {
      for (let p = 0, i = 0; p < rgb.length; p += 3, i += 4) {
        rgb[p] = data[i]; rgb[p + 1] = data[i + 1]; rgb[p + 2] = data[i + 2];
      }
    } else {
      const sums = new Float32Array(rgb.length);
      for (let y = 0, i = 0; y < height; y++) {
        const row = mapY[y] * w;
        for (let x = 0; x < width; x++, i += 4) {
          const p = (row + mapX[x]) * 3, a = data[i + 3] / 255;
          for (let c = 0; c < 3; c++) sums[p + c] += data[i + c] * a;
        }
      }
      for (let i = 0; i < weight.length; i++) {
        if (weight[i]) for (let c = 0; c < 3; c++) rgb[i * 3 + c] = sums[i * 3 + c] / weight[i];
      }
    }
    // Keep the actual means of occupied 4-bit RGB bins. Transparent padding
    // and nearly invisible colors should not use up the scene's ink colors.
    const countsX = new Uint32Array(w), countsY = new Uint32Array(h);
    for (const x of mapX) countsX[x]++;
    for (const y of mapY) countsY[y]++;
    const bins = new Float64Array(4096 * 4);
    let total = 0;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        if (!weight[i]) continue;
        const opacity = weight[i] / (countsX[x] * countsY[y]);
        const mass = weight[i] * opacity * opacity;
        const p = i * 3, r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
        const bin = ((r >> 4) * 256 + (g >> 4) * 16 + (b >> 4)) * 4;
        bins[bin] += r * mass; bins[bin + 1] += g * mass; bins[bin + 2] += b * mass;
        bins[bin + 3] += mass;
        total += mass;
      }
    }
    const points = [];
    for (let i = 0; i < bins.length; i += 4) {
      const m = bins[i + 3];
      if (m) points.push([bins[i] / m, bins[i + 1] / m, bins[i + 2] / m, m]);
    }
    frame.samples = {rgb, points, total, palettes: new Map()};
    return frame.samples;
  }

  function adaptiveInks(samples, toneSteps) {
    const count = toneSteps === 3 ? 3 : 6;
    if (samples.palettes.has(count)) return samples.palettes.get(count);
    const {points, total} = samples;
    let centers = [], inks = [];
    if (points.length) {
      centers.push(points.reduce((a, b) => a[3] >= b[3] ? a : b).slice(0, 3));
      while (centers.length < count) {
        let next, best = 0;
        for (const p of points) {
          const k = closestColor(centers, p[0], p[1], p[2]);
          const d = colorDistance(p[0], p[1], p[2], centers[k]);
          const score = d * Math.sqrt(p[3]);
          if (d >= 64 && score > best) { next = p; best = score; }
        }
        if (!next) break;
        centers.push(next.slice(0, 3));
      }
      // Population-weighted Lloyd refinement, with deterministic seeds and
      // tie breaks so reopening the same photograph selects the same inks.
      let sums;
      for (let pass = 0; pass < 10; pass++) {
        sums = centers.map(() => [0, 0, 0, 0]);
        for (const p of points) {
          const sum = sums[closestColor(centers, p[0], p[1], p[2])];
          for (let c = 0; c < 3; c++) sum[c] += p[c] * p[3];
          sum[3] += p[3];
        }
        let motion = 0;
        centers = sums.map((s, i) => {
          if (!s[3]) return centers[i];
          const mean = [s[0] / s[3], s[1] / s[3], s[2] / s[3]];
          motion = Math.max(motion, colorDistance(...mean, centers[i]));
          return mean;
        });
        if (motion < 0.25) break;
      }
      centers = centers.filter((_, i) => sums[i][3] >= 0.003 * total);
      centers.sort((a, b) => luminance(...a) - luminance(...b));
      inks = centers.map(color => {
        const y = luminance(...color);
        const shift = -Math.min(16, 0.45 * y) * (1 - smoothUnit(y / 116))
          + 7 * smoothUnit((y - 138) / 102);
        return color.map(v => limit(Math.round(v + shift), 0, 255));
      });
    }
    const palette = {centers, inks};
    samples.palettes.set(count, palette);
    return palette;
  }

  function analyzePalette(image, toneSteps = 0) {
    const samples = adaptiveSamples(image, prepareFrame(image));
    return adaptiveInks(samples, toneSteps).inks.map(color => color.slice());
  }

  function adaptiveGrid(image, frame, settings, texture, mask, merge) {
    const {guide, random} = frame;
    const samples = adaptiveSamples(image, frame);
    const {centers, inks} = adaptiveInks(samples, settings.toneSteps);
    const grid = new Uint8ClampedArray(samples.rgb.length);
    if (!inks.length) return grid;
    const dark = centers[0], black = luminance(...dark);
    const span = Math.max(1, luminance(...centers[centers.length - 1]) - black);
    const step = [3, 6, 12].includes(settings.toneSteps) ? span / (settings.toneSteps - 1) : 0;
    const grain = texture * Math.min(36, 0.2 * span);
    for (let i = 0, p = 0; i < guide.length; i++, p += 3) {
      const r = samples.rgb[p], g = samples.rgb[p + 1], b = samples.rgb[p + 2];
      const mix = mask ? merge * mask[i] / 255 : 0;
      const y = guide[i], band = step ? black + Math.round((y - black) / step) * step : y;
      // Dither between real inks. Two differently colored walls can share
      // a luminance band while still receiving different paint colors.
      const shift = band - luminance(r, g, b) + grain * (random[i] / (grainLevels - 1) * 2 - 1);
      const index = closestColor(centers,
        (r + shift) * (1 - mix) + dark[0] * mix,
        (g + shift) * (1 - mix) + dark[1] * mix,
        (b + shift) * (1 - mix) + dark[2] * mix);
      const ink = inks[index];
      grid[p] = ink[0]; grid[p + 1] = ink[1]; grid[p + 2] = ink[2];
    }
    return grid;
  }

  function render(image, profileId, settings = {}) {
    const profile = globalThis.ZatoProfiles[profileId];
    if (!profile && profileId !== "auto") throw new Error("未知风格预设");
    const strength = limits(settings.strength, 1), texture = limits(settings.texture, 0.75);
    if (strength === 0) return image;
    const frame = prepareFrame(image);
    const merge = limits(settings.shadowMerge, 0);
    const mask = merge ? shadowMask(frame) : null;
    if (profileId === "auto") {
      return composite(image, frame, adaptiveGrid(image, frame, settings, texture, mask, merge), strength);
    }
    const {w, h, guide, random, rank} = frame;
    const {table, base} = prepareInk(profile);
    const toneMap = posterizedTones(profile.quantiles, settings.toneSteps);
    const black = profile.quantiles[0], range = Math.max(1, toneAt(profile.quantiles, 0.98) - black);
    const curve = new Float32Array(256);
    for (let v = 0; v < 256; v++) {
      curve[v] = toneAt(profile.quantiles, rank[v]);
    }

    const grid = new Uint8ClampedArray(w * h * 3);
    const horizontal = new Float32Array(w);
    for (let x = 0; x < w; x++) horizontal[x] = Math.pow((2 * x + 1) / w - 1, 2);
    for (let y = 0, i = 0; y < h; y++) {
      const vertical = Math.pow((2 * y + 1) / h - 1, 2);
      for (let x = 0; x < w; x++, i++) {
        const edge = Math.max(0, (horizontal[x] + vertical - 0.46) / 1.54);
        const value = curve[guide[i]];
        const shade = 1 - 0.12 * edge * edge;
        const shaded = value * shade;
        // Limit the effect to the dark end of the selected plate. In
        // particular, a red dusk plate has a lower white point than snow.
        const darkInk = mask ? 1 - smoothUnit(((shaded - black) / range - 0.18) / 0.36) : 0;
        const mix = mask ? merge * (mask[i] / 255) * darkInk : 0;
        const tone = toneMap[limit(Math.round(shaded + mix * (black - shaded)), 0, 255)];
        const clean = tone * 3, speck = (tone * grainLevels + random[i]) * 3;
        const localTexture = texture * (1 - mix);
        for (let c = 0; c < 3; c++) {
          grid[i * 3 + c] = base[clean + c] + localTexture * (table[speck + c] - base[clean + c]);
        }
      }
    }
    return composite(image, frame, grid, strength);
  }

  function composite(image, frame, grid, strength) {
    const {width, height, data} = image, {w, mapX, mapY} = frame;
    const out = new ImageData(width, height);
    for (let y = 0, i = 0; y < height; y++) {
      const row = mapY[y] * w;
      for (let x = 0; x < width; x++, i += 4) {
        const p = (row + mapX[x]) * 3;
        for (let c = 0; c < 3; c++) out.data[i + c] = data[i + c] + strength * (grid[p + c] - data[i + c]);
        out.data[i + 3] = data[i + 3];
      }
    }
    return out;
  }
  return {render, analyzePalette};
})();
