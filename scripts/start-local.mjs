import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
// This entry point never forwards API billing credentials to the local runtime.
delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;
const lanMode = process.argv.includes('--lan');
process.env.SEOLGYE_LAN_ENABLED = lanMode ? '1' : '0';
if (lanMode) {
  const candidates = Object.values(networkInterfaces()).flat().filter(item => item && !item.internal && item.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address));
  const selected = process.env.SEOLGYE_LAN_HOST
    ? candidates.find(item => item.address === process.env.SEOLGYE_LAN_HOST)
    : candidates.length === 1 ? candidates[0] : null;
  if (!selected) throw new Error('공유기 내부 주소를 하나 선택할 수 없습니다. SEOLGYE_LAN_HOST=이컴퓨터의내부IP npm run lan 으로 실행해 주세요.');
  process.env.SEOLGYE_LAN_HOST = selected.address;
  process.env.SEOLGYE_LAN_NETMASK = selected.netmask;
  process.env.SEOLGYE_LAN_CODE = randomBytes(12).toString('base64url');
}
if (!existsSync('node_modules/vinext')) throw new Error('먼저 npm ci로 의존성을 설치해 주세요.');
if (!existsSync(process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python')) throw new Error('먼저 npm run backend:setup으로 Python 환경을 준비해 주세요.');
console.log('\n설계면접: http://127.0.0.1:5173\n백엔드: FastAPI · API 문서: http://127.0.0.1:5173/docs\n첫 실행에는 화면에서 관리자 계정을 만든 뒤 모델을 연결해 주세요. 종료: Ctrl+C\n');
if (lanMode) console.log(`다른 컴퓨터: http://${process.env.SEOLGYE_LAN_HOST}:5174\n접속 코드: ${process.env.SEOLGYE_LAN_CODE}\n같은 공유기의 본인 기기에서 사용하세요. 재실행하면 접속 코드가 바뀝니다.\n`);
process.argv = [process.execPath, fileURLToPath(new URL('./run-framework.mjs', import.meta.url)), 'dev'];
await import('./run-framework.mjs');
