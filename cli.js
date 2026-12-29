#!/usr/bin/env node
// "npx github:Chillygence/dialfolk" copies the kit into the folder "dialfolk" and starts the setup there. Run it again to continue.
// With "uninstall" after it, it removes everything the setup created.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const source = import.meta.dirname;
const folder = resolve('dialfolk');
const uninstall = process.argv[2] === 'uninstall';

if (!existsSync(join(folder, 'setup.js'))) {
  if (uninstall) {
    console.error(`There is no ${folder}. Run this where you started the setup.`);
    process.exit(1);
  }
  if (existsSync(folder)) {
    console.error(`${folder} already exists and is something else. Run this in another folder.`);
    process.exit(1);
  }
  const { files } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  for (const name of ['package.json', 'README.md', 'LICENSE', ...files]) cpSync(join(source, name), join(folder, name), { recursive: true });
  // npm leaves .gitignore out of packages, and without it the keys in .env could end up in a repository.
  writeFileSync(join(folder, '.gitignore'), 'node_modules/\n.wrangler/\n.dev.vars\n.env\nlocal/\n');
  console.log(`Created ${folder}`);
}
for (const args of [['install', '--no-fund', '--no-audit'], ['run', uninstall ? 'uninstall' : 'setup']]) {
  const { status } = spawnSync('npm', args, { cwd: folder, stdio: 'inherit', shell: process.platform === 'win32' });
  if (status !== 0) process.exit(status ?? 1);
}
