import {mkdirSync,readFileSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const ref=readFileSync('upstream-revision.txt','utf8').trim();
if(!/^[a-f0-9]{40}$/.test(ref))throw Error('Invalid upstream commit');
const cwd='upstream/MultiRoombaRover';
mkdirSync(cwd,{recursive:true});
const git=(...args)=>execFileSync('git',args,{cwd,stdio:'inherit'});
if(!existsSync(cwd+'/.git')){
 git('init');git('remote','add','origin','https://github.com/legop3/MultiRoombaRover.git');
 git('sparse-checkout','init','--cone');git('sparse-checkout','set','webui');
}
git('fetch','--depth=1','--filter=blob:none','origin',ref);
git('checkout','--detach','FETCH_HEAD');
if(execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim()!==ref)throw Error('Unexpected upstream revision');
