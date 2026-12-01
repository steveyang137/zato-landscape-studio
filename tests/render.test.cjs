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

test("a bright person becomes solid ink while the environment and alpha are preserved", () => {
  const scene = photo(24, 18, (x,y) => [130+x*3, 145+y*4, 210, x===0 ? 0 : 190]);
  const personMask = {width:3, height:3, data:Uint8Array.of(0,1,0, 1,1,1, 1,0,1)};
  const settings = {strength:1, texture:.8, shadowMerge:1};
  const sceneOnly = ZatoEngine.render(scene, "frost", settings).data;
  const output = ZatoEngine.render(scene, "frost", {...settings,personMask}).data;
  assert.ok(sceneOnly.some((v,i) => i%4!==3 && v>100));
  for (let y=0; y<scene.height; y++) {
    for (let x=0; x<scene.width; x++) {
      const i = (y*scene.width+x)*4;
      const masked = personMask.data[Math.floor(y/6)*3 + Math.floor(x/8)];
      for (let c=0; c<3; c++) assert.equal(output[i+c], masked ? 0 : sceneOnly[i+c]);
      assert.equal(output[i+3], scene.data[i+3]);
    }
  }
  assert.deepEqual(ZatoEngine.render(scene, "frost", {...settings,personMask,strength:0}).data, scene.data);
});
