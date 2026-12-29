import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const isWin = process.platform === 'win32';
const npxBin = isWin ? 'npx.cmd' : 'npx';

function runAndWait(cmd, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { cwd: rootDir, stdio: 'inherit', shell: false });
    child.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
    child.on('error', rejectPromise);
  });
}

await runAndWait(process.execPath, [resolve(rootDir, 'scripts/build-main.mjs')]);

const serverProc = spawn(process.execPath, [resolve(rootDir, 'dist-electron/server.js')], {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env, PORT: process.env.PORT ?? '43120' },
});

const viteProc = spawn(npxBin, ['vite'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: isWin,
});

function shutdown(signal) {
  serverProc.kill(signal);
  viteProc.kill(signal);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

viteProc.on('exit', (code) => {
  serverProc.kill();
  process.exit(code ?? 0);
});
