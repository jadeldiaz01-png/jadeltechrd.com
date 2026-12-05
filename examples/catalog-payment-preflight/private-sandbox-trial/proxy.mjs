import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';

const require=createRequire(import.meta.url);
export const PROXY_VERSION='4.127.1';
export const LOCAL_MODE='LOCAL_FIXTURE_ONLY';
const ID='00000000-0000-4000-8000-000000000001';

// Always hard disabled for remote. Do not make this opt-in via command line,
// variables or a supplied Wrangler config. No credentials are read by this module.
export async function openPrivateFixture({mode}={}){
  if(mode!==LOCAL_MODE) return Object.freeze({result:'HOLD_REMOTE_PROXY_NOT_AUTHORIZED'});
  if(require('wrangler/package.json').version!==PROXY_VERSION) throw Error('WRANGLER_VERSION_MISMATCH');
  const {getPlatformProxy}=require('wrangler');
  const temp=await mkdtemp(join(tmpdir(),'jtd-private-fixture-'));
  let platform;
  try{
    const configPath=join(temp,'wrangler.json');
    const config={name:'jadel-private-invoice-offline-fixture',compatibility_date:'2026-08-31',
      workers_dev:false,preview_urls:false,routes:[],send_metrics:false,
      d1_databases:[{binding:'DB',database_name:'jadel-offline-d1-fixture',database_id:ID,remote:false}]};
    await writeFile(configPath,JSON.stringify(config),{mode:0o600,flag:'wx'});
    platform=await getPlatformProxy({configPath,remoteBindings:false,persist:false,envFiles:[]});
    if(Object.keys(platform.env).length!==1 || typeof platform.env.DB?.withSession!=='function')
      throw Error('LOCAL_D1_FIXTURE_NOT_PROVEN');
    return Object.freeze({result:'LOCAL_D1_FIXTURE_OPEN',DB:platform.env.DB,
      async dispose(){try{await platform.dispose();}finally{await rm(temp,{recursive:true,force:true});}}});
  }catch(error){
    try{await platform?.dispose();}finally{await rm(temp,{recursive:true,force:true});}
    throw error;
  }
}
