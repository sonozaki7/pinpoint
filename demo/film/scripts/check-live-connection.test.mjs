import test from 'node:test';
import assert from 'node:assert/strict';
import {parseConnectionReview} from '../src/pinpoint-live/connection.ts';
function review(){return {version:1,kind:'connection-setup',recordedVersion:'1.2.1',releaseCommit:'a'.repeat(40),
  production:true,readOnlyProviderChecks:true,providerWrites:false,t3LocalApiConfigured:true,deskRunning:true,
  codeEntryOmitted:true,privacyReviewed:true,statusReceiptSha256:'b'.repeat(64),media:[
    {stage:'form',file:'empty-form.png',sha256:'c'.repeat(64),observedAtUnixMs:1700000000000,width:600,height:772},
    {stage:'inbox',file:'native-inbox.png',sha256:'d'.repeat(64),observedAtUnixMs:1700000005000,width:576,height:288}]};}
test('connection evidence permits only real before/after states and read-only configured local status',()=>{
  assert.equal(parseConnectionReview(review()).media[1].stage,'inbox');
});
test('connection evidence rejects missing review, code exposure, provider changes or nonproduction source',()=>{
  for(const patch of [r=>r.privacyReviewed=false,r=>r.codeEntryOmitted=false,r=>r.providerWrites=true,
    r=>r.production=false,r=>r.readOnlyProviderChecks=false,r=>r.t3LocalApiConfigured=false,r=>r.deskRunning=false,
    r=>r.releaseCommit='unknown',r=>r.statusReceiptSha256='missing']){
    const r=review();patch(r);assert.throws(()=>parseConnectionReview(r),/exact reviewed production/);
  }
});
test('connection evidence rejects guessed, duplicate, unsafe, unbounded or reversed captured states',()=>{
  for(const patch of [r=>r.media.pop(),r=>r.media[1].stage='form',r=>r.media[0].file='../private.png',
    r=>r.media[0].sha256='unknown',r=>r.media[1].width=0,r=>r.media[1].observedAtUnixMs=1699999990000]){
    const r=review();patch(r);assert.throws(()=>parseConnectionReview(r),/exact safe|observed after/);
  }
});
