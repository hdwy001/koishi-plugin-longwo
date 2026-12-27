'use strict';
// 「升级」指令用：把插件更新到 GitHub 上的最新版。只读写插件自己的文件夹，不碰 Koishi 的配置和数据。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');

const BRANCH = 'main';
const REPO = 'hdwy001/koishi-plugin-longwo';
const RAW = `https://raw.githubusercontent.com/${REPO}`;
// 第一个是 GitHub 官方地址，其余是第三方镜像。镜像的内容必须和网站给的校验值一致才能用
const DEFAULT_SOURCES = [
  (ref, file) => `${RAW}/${ref}/${file}`,
  (ref, file) => `https://gh-proxy.com/${RAW}/${ref}/${file}`,
  (ref, file) => `https://ghproxy.net/${RAW}/${ref}/${file}`,
  (ref, file) => `https://testingcf.jsdelivr.net/gh/${REPO}@${ref}/${file}`,
  (ref, file) => `https://gcore.jsdelivr.net/gh/${REPO}@${ref}/${file}`,
  (ref, file) => `https://cdn.jsdelivr.net/gh/${REPO}@${ref}/${file}`,
];
const FILE_RE = /^[\w-][\w.-]*$/;

const fail = (message) => Object.assign(new Error(message), { expected: true });

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// 新版代码先过一遍语法检查，免得装上后插件起不来
function checkSource(name, text) {
  if (!name.endsWith('.js')) return;
  try {
    new vm.Script(Module.wrap(text), { filename: name });
  } catch (err) {
    throw fail(`新版的 ${name} 有语法错误，没有升级：${err.message}`);
  }
}

function readPackage(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {}
  if (pkg?.name !== 'koishi-plugin-longwo' || !/^\d+\.\d+\.\d+$/.test(pkg.version)) throw fail('从 GitHub 拿到的内容不对，没有升级');
  const files = [...new Set([...(pkg.files || []), pkg.main || 'index.js'])];
  if (!files.every((f) => FILE_RE.test(f))) throw fail('从 GitHub 拿到的内容不对，没有升级');
  return { version: pkg.version, files };
}

// 网站给的 { version, files: { 文件名: sha256 } }；格式不对就当没有
function readManifest(m) {
  const ok =
    m && /^\d+\.\d+\.\d+$/.test(m.version) && m.files?.['package.json'] &&
    Object.entries(m.files).every(([f, hash]) => FILE_RE.test(f) && /^[0-9a-f]{64}$/.test(hash));
  return ok ? m : null;
}

exports.createUpdater = ({ dir, getText, getManifest, gitBin = 'git', sources = DEFAULT_SOURCES }) => {
  let preferredSource = 0;
  // 目录归别的用户所有时（Docker 里常见）git 会拒绝工作，这里只对插件目录放行
  const git = (...args) =>
    new Promise((resolve, reject) => {
      execFile(
        gitBin,
        ['-c', `safe.directory=${dir.replace(/\\/g, '/')}`, ...args],
        { cwd: dir, timeout: 60000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
  const localVersion = () => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

  async function hasGit() {
    // 必须是插件自己的仓库，不能误用上层目录的
    if (!fs.existsSync(path.join(dir, '.git'))) return false;
    try {
      await git('--version');
      return true;
    } catch {
      return false;
    }
  }

  async function viaGit(checkOnly) {
    try {
      await git('fetch', '--quiet', 'origin', BRANCH);
    } catch {
      throw fail('连不上 GitHub，稍后再试');
    }
    // 之后都用固定的提交号，中途仓库再变也不受影响
    const target = (await git('rev-parse', 'FETCH_HEAD')).trim();
    const from = localVersion();
    const upToDate = await git('merge-base', '--is-ancestor', target, 'HEAD').then(
      () => true,
      () => false,
    );
    if (upToDate) return { from, to: from, changed: false };
    const pkg = readPackage(await git('show', `${target}:package.json`));
    for (const f of pkg.files) checkSource(f, await git('show', `${target}:${f}`));
    if (checkOnly) return { from, to: pkg.version, changed: true };
    if ((await git('status', '--porcelain', '--untracked-files=no')).trim())
      throw fail('插件文件夹里有手动改过的文件，为了不覆盖它们，没有升级。请到机器上处理');
    try {
      await git('merge', '--ff-only', '--quiet', target);
    } catch {
      throw fail('本地版本和 GitHub 上的对不上，没有升级。请到机器上处理');
    }
    return { from, to: pkg.version, changed: true };
  }

  async function viaDownload(checkOnly) {
    let manifest = null;
    try {
      manifest = readManifest(await getManifest?.());
    } catch {}
    // 拿不到校验值时，只信 GitHub 官方地址，不用镜像
    const usable = manifest ? sources : sources.slice(0, 1);
    const verify = (file, text) => {
      if (manifest && createHash('sha256').update(text).digest('hex') !== manifest.files[file])
        throw fail('下载到的文件和网站给的校验值对不上，没有升级');
    };
    const fetchWithFallback = async (ref, file, validate) => {
      let invalidErr = null;
      for (let i = 0; i < usable.length; i++) {
        const idx = (preferredSource + i) % usable.length;
        let text;
        try {
          text = String(await getText(usable[idx](ref, file)));
        } catch {
          continue;
        }
        try {
          verify(file, text);
          const parsed = validate(text);
          preferredSource = idx;
          return { text, parsed };
        } catch (err) {
          invalidErr = err;
        }
      }
      if (invalidErr) throw invalidErr;
      throw fail(manifest ? '连不上 GitHub，稍后再试' : '连不上 GitHub，网站也没给出校验值，为了安全没有使用镜像。稍后再试');
    };
    const from = localVersion();
    const to = manifest ? manifest.version : (await fetchWithFallback(BRANCH, 'package.json', readPackage)).parsed.version;
    if (!newer(to, from)) return { from, to: from, changed: false };
    // 文件都取自同一个版本标签，不会新旧混在一起
    const { text: pkgText, parsed: pkg } = await fetchWithFallback(`v${to}`, 'package.json', (t) => {
      const p = readPackage(t);
      if (p.version !== to) throw fail('从 GitHub 拿到的内容不对，没有升级');
      return p;
    });
    const files = [];
    for (const f of pkg.files.filter((x) => x !== 'package.json')) {
      const { text } = await fetchWithFallback(`v${to}`, f, (t) => checkSource(f, t));
      files.push([f, text]);
    }
    if (checkOnly) return { from, to, changed: true };
    files.push(['package.json', pkgText]); // 版本号最后写
    // 全部写成临时文件再替换；中途出错就把旧文件放回去
    const old = files.map(([f]) => [f, fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f)) : null]);
    try {
      for (const [f, text] of files) fs.writeFileSync(path.join(dir, `${f}.new`), text);
      for (const [f] of files) fs.renameSync(path.join(dir, `${f}.new`), path.join(dir, f));
    } catch (err) {
      for (const [f, data] of old) {
        fs.rmSync(path.join(dir, `${f}.new`), { force: true });
        if (data) fs.writeFileSync(path.join(dir, f), data);
        else fs.rmSync(path.join(dir, f), { force: true });
      }
      throw fail(`写入插件文件夹失败，已恢复旧版：${err.code || err.message}`);
    }
    return { from, to, changed: true };
  }

  return { run: async ({ checkOnly = false } = {}) => ((await hasGit()) ? viaGit(checkOnly) : viaDownload(checkOnly)) };
};
