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

  // Broad hue families are chosen in advance. Both blue plates share a hue
  // family; the amount of light in the photograph separates day from night.
  const hueBands = [
    {id:"amber", start:23}, {id:"green", start:68}, {id:"frost", start:165},
    {id:"lilac", start:245}, {id:"sunset", start:323}
  ];
  const matchedTones = new WeakMap();

  function matchTone(image) {
    if (matchedTones.has(image)) return matchedTones.get(image);
    const {data} = image;
    // Actual RGB means per coarse bin retain subtle color casts on grey walls.
    // Opacity-squared area discounts faint overlays and ignores transparent RGB.
    const bins = new Float64Array(4096 * 4);
    let total = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (!a) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2], weight = a * a;
      const bin = ((r >> 4) * 256 + (g >> 4) * 16 + (b >> 4)) * 4;
      bins[bin] += r * weight; bins[bin + 1] += g * weight;
      bins[bin + 2] += b * weight; bins[bin + 3] += weight;
      total += weight;
    }
    if (!total) {matchedTones.set(image, null); return null;}

    const votes = new Float64Array(hueBands.length), exposure = new Float64Array(256);
    let colorMass = 0;
    for (let i = 0; i < bins.length; i += 4) {
      const mass = bins[i + 3];
      if (!mass) continue;
      const r = bins[i] / mass, g = bins[i + 1] / mass, b = bins[i + 2] / mass;
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      exposure[Math.round(y)] += mass;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      // A near-black violet ink in a green night scene contributes little
      // to the perceived tint, even where it covers a large shadow.
      const signal = mass * limit((chroma - 4) / 24, 0, 1) * Math.min(1, y / 40);
      if (!signal) continue;
      const degrees = Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI;
      let hue = (degrees + 360) % 360;
      if (hue < hueBands[0].start) hue += 360;
      let j = 0;
      while (j + 1 < hueBands.length && hue >= hueBands[j + 1].start) j++;
      const next = (j + 1) % hueBands.length, prev = (j + hueBands.length - 1) % hueBands.length;
      const end = hueBands[next].start + (next === 0 ? 360 : 0);
      // Blend votes near the borders: lavender often contains both pure
      // blue and violet, while a sky typically contains blue and cyan.
      const left = Math.max(0, 0.5 - (hue - hueBands[j].start) / 24);
      const right = Math.max(0, 0.5 - (end - hue) / 24);
      votes[prev] += signal * left; votes[next] += signal * right;
      votes[j] += signal * (1 - left - right);
      colorMass += signal;
    }

    // Predominantly neutral scenes use one of the two blue plates. A small
    // colorful sign in a grey street should not set the tint of the whole frame.
    let id = colorMass > total * 0.065 ? hueBands[votes.indexOf(Math.max(...votes))].id : "frost";
    if (id === "frost") {
      let median, upper, mass = 0;
      for (let v = 0; v < exposure.length; v++) {
        mass += exposure[v];
        if (median === undefined && mass >= total * 0.5) median = v;
        if (mass >= total * 0.8) {upper = v; break;}
      }
      if (0.85 * median + 0.15 * upper < 104) id = "night";
    }
    matchedTones.set(image, id);
    return id;
  }

  function render(image, profileId, settings = {}) {
    const id = profileId === "auto" ? matchTone(image) : profileId;
    if (profileId === "auto" && id === null) return image;
    const profile = globalThis.ZatoProfiles[id];
    if (!profile) throw new Error("未知风格预设");
    const strength = limits(settings.strength, 1), texture = limits(settings.texture, 0.75);
    if (strength === 0) return image;
    const frame = prepareFrame(image);
    const merge = limits(settings.shadowMerge, 0);
    const mask = merge ? shadowMask(frame) : null;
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
    return composite(image, frame, grid, strength, merge, settings.personMask);
  }

  // The segmenter and the photo may use different resolutions. Map original
  // pixel centers to the mask, so silhouettes keep their edges on export.
  function mapPersonMask(image, frame, mask) {
    if (!mask) return null;
    const {width, height, data} = mask;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        !data || data.length !== width * height) throw new Error("人物蒙版尺寸无效");
    const last = frame.personMask;
    if (last && last.data === data && last.width === width && last.height === height) return last.mapping;
    const mapping = data.includes(1) ? {
      data, width, x:axisIndices(image.width, width), y:axisIndices(image.height, height)
    } : null;
    frame.personMask = {data, width, height, mapping};
    return mapping;
  }

  function composite(image, frame, grid, strength, merge, personMask) {
    const {width, height, data} = image, {w, mapX, mapY} = frame;
    const person = merge > 0 && mapPersonMask(image, frame, personMask);
    const out = new ImageData(width, height);
    for (let y = 0, i = 0; y < height; y++) {
      const row = mapY[y] * w;
      const maskRow = person ? person.y[y] * person.width : 0;
      for (let x = 0; x < width; x++, i += 4) {
        const p = (row + mapX[x]) * 3;
        const ink = person && person.data[maskRow + person.x[x]] ? 1 - merge : 1;
        for (let c = 0; c < 3; c++) out.data[i + c] = data[i + c] + strength * (grid[p + c] * ink - data[i + c]);
        out.data[i + 3] = data[i + 3];
      }
    }
    return out;
  }
  return {render, matchTone};
})();
