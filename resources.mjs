// Windows Job Object hard limits for the whole project (Node + browser tree).
// Admin sets them on the command line; there is intentionally no manager UI.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sea from 'node:sea';

const MODULE_FILE = typeof __filename !== 'undefined' ? __filename : fileURLToPath(import.meta.url);
const MODULE_ROOT = path.dirname(MODULE_FILE);
const EXE_ROOT = path.dirname(process.execPath);
const ROOT = sea.isSea() || existsSync(path.join(EXE_ROOT, 'tools', 'job.ps1')) ? EXE_ROOT : MODULE_ROOT;

function jobScript() {
  const external = path.join(ROOT, 'tools', 'job.ps1');
  if (existsSync(external)) return external;
  if (!sea.isSea()) return external;
  const bytes = Buffer.from(sea.getAsset('job.ps1'));
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const dir = path.join(os.tmpdir(), 'esp32-panel');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `job_${hash}.ps1`);
  if (!existsSync(file)) writeFileSync(file, bytes);
  return file;
}

export function validateLimits({ memoryMB = 0, cpuPercent = 0 }) {
  const mem = Number(memoryMB) || 0;
  const cpu = Number(cpuPercent) || 0;
  if (mem !== 0 && (mem < 64 || mem > 32768)) throw new Error('max memory must be 64..32768 MB');
  if (cpu !== 0 && (cpu < 1 || cpu > 100)) throw new Error('max cpu must be 1..100 percent');
  return { memoryMB: mem, cpuPercent: cpu };
}

export async function applyResourceLimits({ memoryMB = 0, cpuPercent = 0, timeoutMs = 15000 }) {
  const limits = validateLimits({ memoryMB, cpuPercent });
  if (!limits.memoryMB && !limits.cpuPercent) return { applied: false, ...limits };
  const script = jobScript();
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', script, '-TargetPid', String(process.pid),
    '-MemoryMB', String(limits.memoryMB), '-CpuPercent', String(limits.cpuPercent),
  ];
  return await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('resource limit helper timed out'));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.includes('JOB_OK')) {
        resolve({ applied: true, ...limits, detail: out.trim() });
      } else {
        reject(new Error(`resource limit failed (${code}): ${(err || out).trim()}`));
      }
    });
  });
}
