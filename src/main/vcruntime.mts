// Windows: transcribe.cpp needs the Microsoft Visual C++ 2015–2022 runtime (x64) 14.40 or newer.
// Without it the engine fails to load; with an older one it can crash the app on load. Check first,
// so the user gets a clear message instead.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const VC_REDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
export const VC_MIN = [14, 40] as const;
const KEY = 'HKLM\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64';

/** Version from `reg query` output (e.g. "Version    REG_SZ    v14.40.33810.00"), or null. */
export function parseRegVersion(out: string): number[] | null {
  const m = /\bVersion\s+REG_SZ\s+v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(out);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

export function isNewEnough(v: number[]): boolean {
  return v[0] > VC_MIN[0] || (v[0] === VC_MIN[0] && v[1] >= VC_MIN[1]);
}

export type VcCheck = { ok: true } | { ok: false; reason: 'missing' | 'old'; version?: string };

/**
 * Decide from the registry version (null if the key is absent) and whether the runtime DLL exists.
 * An absent key with the DLL present is allowed: the runtime may have come from elsewhere.
 */
export function judge(version: number[] | null, dllPresent: boolean): VcCheck {
  if (version) return isNewEnough(version) ? { ok: true } : { ok: false, reason: 'old', version: version.join('.') };
  return dllPresent ? { ok: true } : { ok: false, reason: 'missing' };
}

export async function checkVcRuntime(): Promise<VcCheck> {
  if (process.platform !== 'win32') return { ok: true };
  const out = await new Promise<string>((res) => {
    execFile('reg', ['query', KEY, '/v', 'Version'], { windowsHide: true, timeout: 5000 }, (err, stdout) => res(err ? '' : String(stdout)));
  });
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'vcruntime140_1.dll');
  return judge(parseRegVersion(out), fs.existsSync(sys));
}

export function vcMessage(c: VcCheck): string {
  if (c.ok) return '';
  const what = c.reason === 'old'
    ? `Microsoft Visual C++ ランタイムが古いです（${c.version}、14.40 以上が必要）`
    : 'Microsoft Visual C++ ランタイム（x64）が入っていません';
  return `${what}。インストールしてから Koetori を再起動してください: ${VC_REDIST_URL}`;
}
