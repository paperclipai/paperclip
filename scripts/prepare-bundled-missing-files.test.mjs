import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('bundled staging tolerates absent file entries like npm pack and keeps present runtime files',()=>{
 const root=mkdtempSync(join(tmpdir(),'bundled-files-'));
 try {
  const source=join(root,'source'),target=join(root,'target'),bin=join(root,'bin');
  mkdirSync(join(source,'dist'),{recursive:true});mkdirSync(bin);
  writeFileSync(join(source,'dist/index.js'),'export const value = 42;\n');
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'fixture-root',version:'1.0.0'}));
  writeFileSync(join(source,'package.json'),JSON.stringify({name:'fixture-package',version:'1.0.0',files:['dist','missing-skills'],dependencies:{'fixture-dep':'1.0.0'},bundleDependencies:['fixture-dep']}));
  const packed=JSON.parse(execFileSync('npm',['pack','--dry-run','--ignore-scripts','--json'],{cwd:source,encoding:'utf8'}));
  assert.ok(packed[0].files.some(f=>f.path==='dist/index.js'));
  assert.ok(!packed[0].files.some(f=>f.path.startsWith('missing-skills')));
  // Isolate registry access, not the staging implementation.
  writeFileSync(join(bin,'npm'),'#!/bin/sh\nmkdir -p node_modules/fixture-dep\nprintf \'{"name":"fixture-dep","version":"1.0.0"}\\n\' > node_modules/fixture-dep/package.json\n',{mode:0o755});
  execFileSync(process.execPath,['--input-type=module','-e',`import {prepareBundledPackage} from ${JSON.stringify(new URL('./prepare-bundled-package.mjs',import.meta.url).href)};prepareBundledPackage(process.argv[1],process.argv[2],{sourceRoot:process.argv[3]});`,source,target,root],{env:{...process.env,PATH:bin+':'+process.env.PATH},stdio:'pipe'});
  assert.equal(readFileSync(join(target,'dist/index.js'),'utf8'),'export const value = 42;\n');
  assert.equal(existsSync(join(target,'missing-skills')),false);
  assert.equal(JSON.parse(readFileSync(join(target,'package.json'),'utf8')).name,'fixture-package');
 } finally {rmSync(root,{recursive:true,force:true});}
});
