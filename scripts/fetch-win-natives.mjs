// npm never installs optionalDependencies for another OS, so cross-building the Windows
// exe from macOS/Linux needs the win32 native packages put in place by hand.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.platform === 'win32') process.exit(0); // npm already installed them
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const wanted = Object.entries(pkg.optionalDependencies ?? {}).filter(([n]) => /win32|win-/.test(n));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'win-natives-'));
for (const [name, version] of wanted) {
  const dest = path.join('node_modules', name);
  const marker = path.join(dest, 'package.json');
  if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).version === version) { console.log('ok  ', name); continue; }
  const out = execFileSync('npm', ['pack', `${name}@${version}`, '--silent', '--fetch-retries=5'], { cwd: tmp, encoding: 'utf8' }).trim().split('\n').pop();
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  execFileSync('tar', ['-xzf', path.join(tmp, out), '-C', dest, '--strip-components=1']);
  console.log('got ', name, version);
}
fs.rmSync(tmp, { recursive: true, force: true });
