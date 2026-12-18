import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import test from 'node:test';

const originals = {
  'iam-agents.webp': 'cf6385b6ee06826de17dc71fb07b389421100086d39e265c572fa696fe8e44f6',
  'iam-iris.webp': 'a0afa9f195b833cb03fba64b98113133c10df85cb5e4cdec97c3c381c297c862',
  'iam-hover-iris.svg': '049b678afab4e877b4ff326c65477b6135a16dfc7266de84fd2a492bc8765fae',
  'iam-hover-agents.svg': '53352b5e455aba41e08faa546043b3502dbab7420b59d4d65436de442ab4da87',
  'iam-icona-negre.png': '6e305a019b7a5d2665df58986f5556d80079d432b29e793620b06a3e51a6833f',
  'iam-icona-blanc.png': '4efa60ec54fecd477d9046efe6659b9c5e2cb817c5a21083c97db2580fc5aa28',
};
const root = new URL('../', import.meta.url);
const read = (name) => readFileSync(new URL(name, root));

test('all six supplied brand assets remain regular files with their original bytes', () => {
  for (const [name, expected] of Object.entries(originals)) {
    const path = new URL('assets/brand/' + name, root);
    const stat = lstatSync(path);
    assert(stat.isFile() && !stat.isSymbolicLink(), name);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), expected, name);
  }
});

test('interactive SVGs contain local vector styling and native motion/accessibility preferences only', () => {
  for (const name of ['iam-hover-agents.svg', 'iam-hover-iris.svg']) {
    const svg = read('assets/brand/' + name).toString('utf8');
    assert(!/<(?:script|foreignObject|image|iframe|object|embed|audio|video)\b/i.test(svg), name);
    assert(!/\b(?:href|src|on[a-z]+)\s*=/i.test(svg), name);
    assert(!/@import\b|url\(\s*["']?(?!#)/i.test(svg), name);
    assert(/tabindex="0"/.test(svg));
    assert(/:hover/.test(svg) && /:focus/.test(svg));
    assert(/prefers-color-scheme/.test(svg));
    assert(/prefers-reduced-motion/.test(svg));
  }
});

test('supplied animation files are animated WebP and packaged PNGs have the expected dimensions', () => {
  for (const name of ['iam-agents.webp', 'iam-iris.webp']) {
    const webp = read('assets/brand/' + name);
    assert.equal(webp.toString('ascii', 0, 4), 'RIFF');
    assert.equal(webp.toString('ascii', 8, 12), 'WEBP');
    let frames = 0;
    for (let offset = 12; offset + 8 <= webp.length;) {
      if (webp.toString('ascii', offset, offset + 4) === 'ANMF') frames += 1;
      const length = webp.readUInt32LE(offset + 4);
      offset += 8 + length + (length % 2);
    }
    assert(frames > 1);
  }
  for (const [path, width, height] of [
    ['assets/brand/iam-icona-negre.png', 512, 512], ['assets/brand/iam-icona-blanc.png', 512, 512],
    ['assets/providers/claude.png', 64, 64], ['assets/providers/openai-dark.png', 64, 64],
    ['assets/providers/openai-light.png', 64, 64], ['assets/iam-cover.png', 3840, 2400],
    ['docs/iam-demo-dark.png', 674, 1840], ['docs/iam-demo-light.png', 674, 1840],
  ]) {
    const png = read(path);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), width, path);
    assert.equal(png.readUInt32BE(20), height, path);
    if (path.endsWith('iam-cover.png')) assert(png.length <= 1024 * 1024);
  }
});

test('offline gallery and cover use local assets, accessible embeds and controlled animation playback', () => {
  for (const path of ['docs/brand.html', 'docs/cover.html']) {
    const html = read(path).toString('utf8');
    assert(!/\b(?:src|href|data)=["'](?:https?:)?\/\//i.test(html));
    assert(!/fetch\(|XMLHttpRequest|sendBeacon|localStorage|sessionStorage/.test(html));
    for (const match of html.matchAll(/\b(?:src|href|data)="([^"#]+)"/g)) {
      assert(lstatSync(new URL(match[1], new URL(path, root))).isFile(), match[1]);
    }
  }
  const gallery = read('docs/brand.html').toString('utf8');
  assert.equal((gallery.match(/<object\b/g) ?? []).length, 2);
  assert(gallery.includes("matchMedia('(prefers-reduced-motion: reduce)')"));
  assert(gallery.includes('aria-pressed'));
  const manifest = JSON.parse(read('orca-plugin.json'));
  assert.equal(manifest.icon, 'assets/brand/iam-icona-negre.png');
  assert.equal(manifest.cover.path, 'assets/iam-cover.png');
});

test('every catalog icon is a bounded packaged PNG and untrusted provider strings cannot select a file', async () => {
  const { providerAssets, providerIconPath } = await import('../src/core/providers.ts');
  for (const provider of ['__proto__', 'toString', 'constructor', 'unknown', 'file:///tmp', '../claude', 'https://example.invalid']) {
    assert.equal(providerIconPath(provider, 'dark'), null);
  }
  for (const asset of providerAssets) {
    assert.match(asset, /^assets\/providers\/[a-z0-9-]+\.png$/);
    const png = read(asset);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', asset);
    assert.ok(png.length < 64 * 1024 && png.readUInt32BE(16) <= 512 && png.readUInt32BE(20) <= 512, asset);
  }
});
