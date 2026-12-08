import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const python = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (!existsSync(python)) run(process.env.SEOLGYE_PYTHON || 'python3', ['-m', 'venv', '.venv']);
run(python, ['-m', 'pip', 'install', '-r', 'backend/requirements.txt']);
console.log('FastAPI 실행 준비 완료. npm run local 또는 npm run lan으로 실행하세요.');
