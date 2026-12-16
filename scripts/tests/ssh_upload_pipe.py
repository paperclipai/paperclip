import subprocess,tempfile,pathlib,os,json,shutil,sys
root=pathlib.Path(__file__).resolve().parents[2]
rows=[]
with tempfile.TemporaryDirectory(prefix='ssh-upload-pipe-',dir=None) as tmp:
 p=pathlib.Path(tmp);data=p/'data';data.mkdir();(data/'payload.bin').write_bytes(os.urandom(8*1024*1024));bin=p/'bin';bin.mkdir()
 task_env={'PATH':str(bin)+':/usr/local/bin:/usr/bin:/bin','HOME':str(p),'TMPDIR':str(p),'LANG':'C.UTF-8','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_TERMINAL_PROMPT':'0'}
 def git(*args):subprocess.run(['git','-C',str(data),*args],env=task_env,check=True,capture_output=True)
 git('init','--quiet');git('add','payload.bin');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','fixture')
 for mode in ['tar','bundle']:
  for progress in ['no','yes']:
   for fail in [True,False]:
    script='#!/usr/bin/python3\nimport os,sys,time\n'+('os.close(0)\ntime.sleep(0.4)\nsys.exit(23)\n' if fail else 'while os.read(0,65536): pass\n')
    (bin/'ssh').write_text(script);(bin/'ssh').chmod(0o755)
    q=subprocess.run([shutil.which('node'),'--import',str(root/'server/node_modules/tsx/dist/loader.mjs'),str(root/'scripts/tests/fixtures/ssh-upload-pipe-probe.mts'),mode,str(data),progress,'failure' if fail else 'success'],env=task_env,capture_output=True,text=True,timeout=30)
    safe=[]
    for line in q.stdout.splitlines():
     try:x=json.loads(line)
     except ValueError:continue
     if set(x)=={'result','expected','alive'}:safe.append(x)
    rows.append({'mode':mode,'progress':progress,'earlySshClose':fail,'exit':q.returncode,'unhandledEpipe':"Unhandled 'error' event" in q.stderr and 'EPIPE' in q.stderr,'result':safe})
print(json.dumps({'cases':rows,'passed':sum(x['exit']==0 for x in rows),'total':len(rows)},indent=2))
sys.exit(any(x['exit']!=0 for x in rows))
