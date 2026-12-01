const test = require("node:test");
const assert = require("node:assert/strict");
require("../src/profiles.js");
require("../src/engine.js");

globalThis.ImageData = class {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
};

function photo(width, height, rgbaAt) {
  const image = new ImageData(width, height);
  for (let y=0; y<height; y++) {
    for (let x=0; x<width; x++) image.data.set(rgbaAt(x,y), 4*(y*width+x));
  }
  return image;
}

test("automatic matching renders the full selected preset", () => {
  const scene = photo(80, 12, x => x < 65 ? [89+x, 138+x, 72+x, 255] : [205, 18, 48, 64]);
  assert.equal(ZatoEngine.matchTone(scene), "green");
  for (const settings of [{}, {toneSteps:3, strength:1, texture:0}, {shadowMerge:.7, strength:.7, texture:1}]) {
    assert.deepEqual(ZatoEngine.render(scene,"auto",settings).data, ZatoEngine.render(scene,"green",settings).data);
  }
  assert.equal(ZatoEngine.matchTone(photo(20,12,() => [230,2,50,0])), null);
});
