import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Include names, modes and symlink targets, without following bundle symlinks.
export async function bundleDigest(root) {
  const hash = createHash('sha256');
  async function visit(relative) {
    const file = path.join(root, relative);
    const stat = await lstat(file);
    hash.update(JSON.stringify([relative, stat.mode]));
    if (stat.isSymbolicLink()) hash.update(JSON.stringify(await readlink(file)));
    else if (stat.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visit(path.join(relative, name));
    } else if (stat.isFile()) hash.update(await sha256File(file));
    else throw new Error('应用缓存包含不支持的文件类型。');
  }
  if (!(await lstat(root)).isDirectory()) throw new Error('应用缓存不是目录。');
  await visit('');
  return hash.digest('hex');
}

export function runChecked(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000 });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} 失败: ${result.error?.message ?? result.stderr?.trim() ?? result.status}`,
    );
  }
  return result.stdout;
}

export async function withCacheLock(lock, action, timeoutMs = 30_000) {
  const start = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() - start >= timeoutMs) {
        throw new Error(
          `等待缓存锁超时: ${lock}。确认其他 mivark 启动器已退出后，删除此锁目录再重试。`,
        );
      }
      await delay(100);
    }
  }
  try {
    await writeFile(
      path.join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    return await action();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function prepareMacCache({
  zipPath,
  cacheBase,
  manifest,
  run = runChecked,
  renameCache = rename,
  appName = 'Mivark.app',
  validate,
}) {
  if (!/^[a-f0-9]{64}$/.test(manifest.sha256)) throw new Error('无效的 payload SHA-256。');
  if ((await sha256File(zipPath)) !== manifest.sha256)
    throw new Error('平台包完整性校验失败，请重新安装。');
  // Content identity prevents same-version builds from reusing stale applications.
  const cacheRoot = path.join(cacheBase, `${manifest.version}-${manifest.arch}-${manifest.sha256}`);
  await mkdir(cacheBase, { recursive: true });
  return withCacheLock(`${cacheRoot}.lock`, async () => {
    const app = path.join(cacheRoot, appName);
    try {
      const stamp = JSON.parse(await readFile(path.join(cacheRoot, '.unpacked-ok'), 'utf8'));
      if (stamp.sha256 === manifest.sha256 && stamp.digest === (await bundleDigest(app))) {
        run('codesign', ['--verify', '--deep', '--strict', app]);
        validate?.(app);
        return app;
      }
    } catch {
      // Rebuild damaged/old caches exclusively from the verified local payload.
    }
    const stage = await mkdtemp(path.join(cacheBase, '.mivark-stage-'));
    let backup;
    let cleanupBackup = false;
    try {
      run('ditto', ['-x', '-k', zipPath, stage]);
      const extracted = path.join(stage, appName);
      run('codesign', ['--verify', '--deep', '--strict', extracted]);
      validate?.(extracted);
      const digest = await bundleDigest(extracted);
      await writeFile(
        path.join(stage, '.unpacked-ok'),
        JSON.stringify({ sha256: manifest.sha256, digest }),
      );
      // Stage on the same filesystem. Keep the previous cache until promotion succeeds.
      try {
        await lstat(cacheRoot);
        backup = await mkdtemp(path.join(cacheBase, '.mivark-old-'));
        await renameCache(cacheRoot, path.join(backup, 'cache'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        await renameCache(stage, cacheRoot);
      } catch (error) {
        if (backup) await renameCache(path.join(backup, 'cache'), cacheRoot);
        cleanupBackup = true;
        throw error;
      }
      cleanupBackup = true;
      return app;
    } finally {
      await rm(stage, { recursive: true, force: true });
      if (backup && cleanupBackup) await rm(backup, { recursive: true, force: true });
    }
  });
}

export async function launchDetached(executable, args, spawnProcess = spawn, env) {
  await new Promise((resolve, reject) => {
    const child = spawnProcess(executable, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
