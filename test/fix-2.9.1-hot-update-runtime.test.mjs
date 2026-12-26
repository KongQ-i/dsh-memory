/**
 * 2.9.1：Windows 上原生 ONNX 运行库被加载后会锁住文件，pnpm remove 无法删除依赖，插件页更新会卡住。
 * 运行时必须先原子复制到插件包 / node_modules 之外，再从外部缓存加载；缓存可用前不得触碰任何模型或记忆数据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalEmbeddingEncoder, defaultRuntimeCacheDir } from '../dist/core/embedding.js';

test('2.9.1 默认运行时缓存位于 node_modules 与插件包之外，可被环境变量覆盖', () => {
  const previous = process.env.DSH_MEMORY_RUNTIME_CACHE;
  try {
    delete process.env.DSH_MEMORY_RUNTIME_CACHE;
    const fallback = defaultRuntimeCacheDir();
    assert.match(fallback, /memory-runtime[\\/]embedding-v1$/);
    assert.equal(/node_modules|vendor/i.test(fallback), false, '外部缓存不能位于会被 pnpm 删除的目录');
    process.env.DSH_MEMORY_RUNTIME_CACHE = join(tmpdir(), 'dsh-memory-custom-runtime');
    assert.equal(defaultRuntimeCacheDir(), join(tmpdir(), 'dsh-memory-custom-runtime'));
  } finally {
    if (previous === undefined) delete process.env.DSH_MEMORY_RUNTIME_CACHE;
    else process.env.DSH_MEMORY_RUNTIME_CACHE = previous;
  }
});

test('2.9.1 随包运行时完整复制到外部缓存；完成后删除源目录也不影响缓存', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-runtime-cache-'));
  try {
    const vendor = join(root, 'vendor', 'node_modules');
    const cache = join(root, 'external-cache', 'embedding-v1');
    const fakeFiles = {
      'onnxruntime-node/package.json': '{"name":"onnxruntime-node","version":"test"}',
      'onnxruntime-node/bin/fake.dll': 'native-placeholder',
      'onnxruntime-common/package.json': '{"name":"onnxruntime-common","version":"test"}',
      '@huggingface/tokenizers/package.json': '{"name":"@huggingface/tokenizers","version":"test"}',
    };
    for (const [relative, content] of Object.entries(fakeFiles)) {
      const target = join(vendor, relative);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
    const encoder = new LocalEmbeddingEncoder({ vendorDir: vendor, runtimeCacheDir: cache, modelDir: join(root, 'missing-model') });
    assert.equal(encoder.materializeRuntimeCache(), cache);
    assert.equal(readFileSync(join(cache, '.ready-v1'), 'utf8'), 'runtime-cache-v1\n');
    for (const [relative, content] of Object.entries(fakeFiles))
      assert.equal(readFileSync(join(cache, 'node_modules', relative), 'utf8'), content, '缓存文件 ' + relative);
    // 源目录相当于 pnpm remove 已删除的 node_modules；已加载的缓存树仍在插件包之外，不受影响。
    rmSync(join(vendor, 'onnxruntime-node'), { recursive: true, force: true });
    assert.equal(encoder.materializeRuntimeCache(), cache);
    assert.equal(readFileSync(join(cache, 'node_modules', 'onnxruntime-node/bin/fake.dll'), 'utf8'), 'native-placeholder');
    assert.equal(existsSync(join(cache, '.staging')), false);
    // vendorOnly 是离线自检/固定部署的原语义，不启用外部缓存。
    const vendorOnly = new LocalEmbeddingEncoder({ vendorDir: vendor, runtimeCacheDir: join(root, 'never-created'), vendorOnly: true });
    assert.equal(vendorOnly.materializeRuntimeCache(), null);
    assert.equal(existsSync(join(root, 'never-created')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2.9.1 加载路径优先使用外部缓存，并保留依赖/vendor 回退', () => {
  const dist = readFileSync(new URL('../dist/core/embedding.js', import.meta.url), 'utf8');
  assert.match(dist, /materializeRuntimeCache\(\)/);
  assert.match(dist, /cpSync\(join\(this\.vendorDir, relative\), destination/);
  assert.match(dist, /source: 'cache'/);
  assert.match(dist, /renameSync\(staging, cacheDir\)/);
  assert.match(dist, /req\(join\(cacheDir, 'node_modules', 'onnxruntime-node'\)\)/);
  assert.match(dist, /req\(join\(cacheDir, 'node_modules', '@huggingface', 'tokenizers'\)\)/);
});
