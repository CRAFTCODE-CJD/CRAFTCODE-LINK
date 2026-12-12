'use strict';
// Manual, networked acceptance. No installer is launched. The operator may
// use the verified setup in the disposable maintenance test afterwards.
const fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');
const {UpdateService}=require('../src/update-service.cjs');
async function check(current,expected){
  const base=path.resolve(__dirname,'../out');
  fs.mkdirSync(base,{recursive:true});
  const directory=fs.mkdtempSync(path.join(base,'update-qa-'));
  const service=new UpdateService({directory,cache:path.join(directory,'cache'),current,
    allowed:()=>true,supported:true,scheduled:false,changed:()=>{}});
  try{
    const found=await service.command({op:'check'});
    assert.equal(found.phase,'available',found.error||found.phase);
    assert.equal(found.version,expected);
    console.log('Verified publisher manifest and release',found.version,found.bytes);
    const result=await service.command({op:'download'});
    assert.equal(result.phase,'ready',result.error||result.phase);
    const setup=service.staged;
    assert.equal(fs.statSync(setup).size,found.bytes);
    fs.writeFileSync(setup+'.sha256',service.release.sha+'  '+path.basename(setup)+'\n',{flag:'wx'});
    console.log('PASS verified download',path.relative(base,setup),service.release.sha);
  }finally{service.close();}
}
check(...process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
