#!/bin/bash
# TEMPORARY: removed before this branch is done
d="$RUNNER_TEMP/gpgprobe"; mkdir -p "$d/bin" "$d/repo"
dw=$(cygpath -m "$d")
printf '#!/bin/sh\necho ran > "%s/marker"\nexit 1\n' "$dw" > "$d/bin/gpg"
chmod +x "$d/bin/gpg"; cat "$d/bin/gpg"
ep=$(git --exec-path); echo "exec-path: $ep"; ls -la "$ep/../../bin/git.exe" "$ep/git.exe"
cd "$d/repo" || exit 0
for g in "/c/Program Files/Git/bin/git.exe" "$ep/../../bin/git.exe"; do
  echo "=== $g"; rm -f "$d/marker"; rm -rf .git
  "$g" init -q .
  PATH="$d/bin:$PATH" GIT_TRACE=1 "$g" -c gpg.program=gpg -c user.name=t -c user.email=t@e commit -S --allow-empty -m x 2>&1 | head -30
  if [ -f "$d/marker" ]; then echo "MARKER: fake gpg ran"; else echo "MARKER: fake gpg did NOT run"; fi
done
echo "=== from node (as the test does)"
cat > "$d/p.mjs" <<'XEOF'
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const [d, git] = process.argv.slice(2);
console.log('env keys for path:', Object.keys(process.env).filter(k => k.toUpperCase() === 'PATH'), 'git:', git, existsSync(git));
for (const how of ['PATH key added', 'existing key replaced']) {
  rmSync(join(d, 'marker'), { force: true });
  const env = { ...process.env, GIT_TRACE: '1' };
  const key = how === 'PATH key added' ? 'PATH' : Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  env[key] = `${join(d, 'bin')};${process.env.PATH}`;
  const r = spawnSync(git, ['-c', 'gpg.program=gpg', '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-S', '--allow-empty', '-m', 'x'], { cwd: join(d, 'repo'), env, encoding: 'utf8' });
  console.log(`--- ${how}\n` + (r.stdout + r.stderr).split('\n').slice(0, 30).join('\n'));
  console.log('MARKER from node:', existsSync(join(d, 'marker')));
}
XEOF
node "$d/p.mjs" "$(cygpath -w "$d")" "$(cygpath -w "$ep/../../bin/git.exe")"
exit 0
