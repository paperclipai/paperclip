import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {materializePublishManifest} from './prepare-bundled-package.mjs';

test('bundled staging tolerates absent file entries like npm pack and keeps present runtime files',()=>{
 const root=mkdtempSync(join(tmpdir(),'bundled-files-'));
 try {
  const source=join(root,'source'),target=join(root,'target'),bin=join(root,'bin');
  mkdirSync(join(source,'dist'),{recursive:true});mkdirSync(bin);
  writeFileSync(join(source,'dist/index.js'),'export const value = 42;\n');
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'fixture-root',version:'1.0.0'}));
  mkdirSync(join(root,'scripts'));mkdirSync(join(root,'dependency'));
  writeFileSync(join(root,'dependency/package.json'),JSON.stringify({name:'fixture-dep',version:'2.0.0'}));
  writeFileSync(join(root,'scripts/release-package-manifest.json'),JSON.stringify([{dir:'source'},{dir:'dependency'}]));
  writeFileSync(join(source,'package.json'),JSON.stringify({name:'fixture-package',version:'1.0.0',files:['dist','missing-skills'],dependencies:{'fixture-dep':'workspace:*'},bundleDependencies:['fixture-dep']}));
  const packed=JSON.parse(execFileSync('npm',['pack','--dry-run','--ignore-scripts','--json'],{cwd:source,encoding:'utf8'}));
  assert.ok(packed[0].files.some(f=>f.path==='dist/index.js'));
  assert.ok(!packed[0].files.some(f=>f.path.startsWith('missing-skills')));
  writeFileSync(join(bin,'npm'),'#!/bin/sh\nmkdir -p node_modules/fixture-dep\nprintf \'{"name":"fixture-dep","version":"1.0.0"}\\n\' > node_modules/fixture-dep/package.json\n',{mode:0o755});
  execFileSync(process.execPath,['--input-type=module','-e',`import {prepareBundledPackage} from ${JSON.stringify(new URL('./prepare-bundled-package.mjs',import.meta.url).href)};prepareBundledPackage(process.argv[1],process.argv[2],{sourceRoot:process.argv[3]});`,source,target,root],{env:{...process.env,PATH:bin+':'+process.env.PATH},stdio:'pipe'});
  assert.equal(readFileSync(join(target,'dist/index.js'),'utf8'),'export const value = 42;\n');
  assert.equal(existsSync(join(target,'missing-skills')),false);
  assert.equal(JSON.parse(readFileSync(join(target,'package.json'),'utf8')).dependencies['fixture-dep'],'2.0.0');
  assert.equal(JSON.parse(readFileSync(join(target,'package.json'),'utf8')).name,'fixture-package');
  execFileSync(process.execPath,['--input-type=module','-e',`import {prepareBundledPackage} from ${JSON.stringify(new URL('./prepare-bundled-package.mjs',import.meta.url).href)};prepareBundledPackage(process.argv[1],process.argv[2],{sourceRoot:process.argv[3],workspaceVersions:{'fixture-dep':'9.0.0'}});`,source,target,root],{env:{...process.env,PATH:bin+':'+process.env.PATH},stdio:'pipe'});
  assert.equal(JSON.parse(readFileSync(join(target,'package.json'),'utf8')).dependencies['fixture-dep'],'9.0.0');
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('workspace ranges use the dependency version, not the consuming package version',()=>{
 const consumer={name:'server',version:'0.3.1',dependencies:{sdk:'workspace:*'}};
 assert.equal(materializePublishManifest(consumer,{workspaceVersions:{sdk:'1.0.0'}}).dependencies.sdk,'1.0.0');
 const sdk={name:'sdk',version:'1.0.0',dependencies:{shared:'workspace:^'}};
 assert.equal(materializePublishManifest(sdk,{workspaceVersions:{shared:'0.3.1'}}).dependencies.shared,'^0.3.1');
});
