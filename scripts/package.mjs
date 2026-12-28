/*
 * 打包 selfcare 的 .wlpkg.gz（父插件 + sub/ 下两个子插件：loop、wake）。
 *
 * 格式与宿主 tools/build-community-package.mjs 一致：
 *   gzip( headerJSON + "\n" + 按 header.files 顺序拼接的文件内容 )
 *   header = { format: 1, files: [{ path, size, sha256 }] }
 *
 * 排除运行产物与杂物：data / scripts / .git / 所有 *.bak-* / .tmp 等。
 * 注意 sub/<名字>/data 也要排掉 —— 那里是各子插件的配置和账本。
 *
 * 用法：node scripts/package.mjs <绝对路径的输出目录>
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = root;

const SENSITIVE_FILE = /^(?:credentials?|cookies?|secrets?|tokens?)(?:\.(?:json|txt|ya?ml|sqlite|db))?$|^(?:id_rsa|id_ecdsa|id_ed25519)$|\.(?:key|pfx|p12|ppk|jks|kdbx|sqlite|db|log|wlpkg\.gz)$/i;
const DROP_DIRS = new Set(['data', '.tmp', '.artifacts', '.git', 'node_modules', 'scripts', 'tests', 'work', 'runs']);

function keep(rel) {
  const parts = rel.split('/');
  if (parts.some(part => part.startsWith('.'))) return false;
  const file = parts.at(-1);
  if (SENSITIVE_FILE.test(file)) return false;
  if (/\.bak[-_]/.test(file)) return false;
  return true;
}

function walk(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (DROP_DIRS.has(entry.name)) continue;
      out.push(...walk(full, rel));
    } else if (entry.isFile()) {
      if (keep(rel)) out.push(rel);
    } else throw Error('发行目录里有链接或特殊文件：' + rel);
  }
  return out;
}

function digest(path) {
  return new Promise((ok, bad) => {
    const hash = createHash('sha256');
    createReadStream(path).on('error', bad).on('data', c => hash.update(c)).on('end', () => ok(hash.digest('hex')));
  });
}

const manifest = readFileSync(join(source, 'plugin.yaml'), 'utf8');
const idMatch = manifest.match(/^id:\s*(\S+)\s*$/m);
const versionMatch = manifest.match(/^version:\s*(\S+)\s*$/m);
if (!idMatch || !versionMatch) throw Error('plugin.yaml 缺少 id 或 version');
if (!statSync(join(source, 'index.ts'), { throwIfNoEntry: false })) throw Error('目录缺少 index.ts');

const paths = walk(source).sort();
if (!paths.includes('plugin.yaml') || !paths.includes('index.ts')) throw Error('缺少清单或入口');
if (paths.some(p => p.includes('/data/') || /\.bak[-_]/.test(p))) throw Error('排除清单漏了：' + paths.find(p => p.includes('/data/') || /\.bak[-_]/.test(p)));

const files = [];
for (const path of paths) {
  const full = join(source, path);
  if (realpathSync(full) !== resolve(full)) throw Error('目录里有链接：' + path);
  if (!lstatSync(full).isFile()) throw Error('不是普通文件：' + path);
  files.push({ path, size: lstatSync(full).size, sha256: await digest(full) });
}

const header = Buffer.from(JSON.stringify({ format: 1, files }));

const output = resolve(process.argv[2] ?? join(root, '..', 'release'));
if (!isAbsolute(output)) throw Error('输出目录必须是绝对路径');
mkdirSync(output, { recursive: true });
const filename = 'selfcare-wake-' + versionMatch[1] + '.wlpkg.gz';
const asset = join(output, filename);
const temp = asset + '.partial-' + process.pid;
if (resolve(asset).startsWith(resolve(source) + sep)) throw Error('输出目录不能放在源目录里');

async function* payload() {
  yield header;
  yield Buffer.from('\n');
  for (const file of files) {
    const hash = createHash('sha256');
    let tail = '';
    for await (const chunk of createReadStream(join(source, file.path))) {
      const text = tail + chunk.toString('latin1');
      if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(text)) throw Error('文件内含私钥标记：' + file.path);
      tail = text.slice(-96);
      hash.update(chunk);
      yield chunk;
    }
    if (hash.digest('hex') !== file.sha256) throw Error('打包期间文件已变更：' + file.path);
  }
}

try {
  await pipeline(Readable.from(payload()), createGzip({ level: 9 }), createWriteStream(temp, { flags: 'wx' }));
  const sizeBytes = lstatSync(temp).size;
  const sha256 = await digest(temp);
  try { linkSync(temp, asset); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  console.log(JSON.stringify({ id: idMatch[1], version: versionMatch[1], filename, sizeBytes, sha256, fileCount: files.length, files: files.map(f => f.path) }, null, 2));
} finally {
  try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
