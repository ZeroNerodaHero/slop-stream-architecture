import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const crate = 'inochi';
const out = join(crate, 'pkg');
const stamp = join(out, 'stamp');
const bindgen = '0.2.130';

const sources = (dir) =>
  readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? sources(path) : [path];
    });

const hash = createHash('sha256');
for (const path of [join(crate, 'Cargo.toml'), join(crate, 'Cargo.lock'), ...sources(join(crate, 'src'))]) hash.update(path).update(readFileSync(path));
const want = hash.digest('hex');

if (existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === want && existsSync(join(out, 'inochi.js')) && existsSync(join(out, 'inochi_bg.wasm'))) {
  console.log('inochi: wasm is up to date');
  process.exit(0);
}

const dev = process.argv.includes('--dev');

const stubOut = (why) => {
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, 'inochi.js'),
    `const why = ${JSON.stringify(`inochi2d puppets are not built here: ${why}`)};\nexport class Puppet {\n  constructor() {\n    throw new Error(why);\n  }\n}\nexport default async function init() {\n  throw new Error(why);\n}\n`
  );
  writeFileSync(join(out, 'inochi_bg.wasm'), '');
  writeFileSync(stamp, 'stub\n');
  console.warn(`inochi: ${why}. puppets will not draw in this dev server`);
  process.exit(0);
};

const run = (command, args, cwd) => {
  try {
    execFileSync(command, args, { cwd, stdio: 'inherit' });
  } catch (err) {
    const missing = err && err.code === 'ENOENT';
    if (dev) stubOut(missing ? `${command} is not installed` : `${command} failed`);
    console.error(
      missing
        ? `inochi: ${command} is not installed. rustup target add wasm32-unknown-unknown && cargo install wasm-bindgen-cli --version ${bindgen} --locked`
        : `inochi: ${command} failed`
    );
    process.exit(1);
  }
};

const version = (() => {
  try {
    return execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' }).trim().split(/\s+/)[1];
  } catch {
    return null;
  }
})();
if (version !== bindgen) {
  if (dev) stubOut(`wasm-bindgen ${bindgen} is not installed`);
  console.error(`inochi: wasm-bindgen ${bindgen} is needed${version ? `, not ${version}` : ''}. cargo install wasm-bindgen-cli --version ${bindgen} --locked`);
  process.exit(1);
}

run('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown'], crate);
run(
  'wasm-bindgen',
  ['--target', 'web', '--out-dir', 'pkg', '--out-name', 'inochi', '--remove-name-section', 'target/wasm32-unknown-unknown/release/inochi.wasm'],
  crate
);
writeFileSync(stamp, `${want}\n`);
console.log(`inochi: built ${Math.round(statSync(join(out, 'inochi_bg.wasm')).size / 1024)} kB of wasm`);
