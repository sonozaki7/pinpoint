// Reviewed setup evidence is not an OAuth/login screen or provider-write demo.
export type ConnectionReview={version:1;kind:'connection-setup';recordedVersion:'1.2.1';releaseCommit:string;
  production:true;readOnlyProviderChecks:true;providerWrites:false;t3LocalApiConfigured:true;deskRunning:true;
  codeEntryOmitted:true;privacyReviewed:true;statusReceiptSha256:string;
  media:{stage:'form'|'inbox';file:string;sha256:string;observedAtUnixMs:number;width:number;height:number}[]};
const fail=(ok:unknown,message:string)=>{if(!ok)throw new Error(message);};
export function parseConnectionReview(value:unknown):ConnectionReview{
  const r=value as ConnectionReview;
  fail(r?.version===1&&r.kind==='connection-setup'&&r.recordedVersion==='1.2.1'&&/^[a-f0-9]{40}$/.test(r.releaseCommit)&&
    r.production===true&&r.readOnlyProviderChecks===true&&r.providerWrites===false&&
    r.t3LocalApiConfigured===true&&r.deskRunning===true&&r.codeEntryOmitted===true&&r.privacyReviewed===true&&
    /^[a-f0-9]{64}$/.test(r.statusReceiptSha256),'Connection setup needs the exact reviewed production, privacy and read-only status evidence');
  fail(Array.isArray(r.media)&&r.media.length===2&&new Set(r.media.map(m=>m.stage)).size===2&&
    r.media.every(m=>['form','inbox'].includes(m.stage)&&/^[a-zA-Z0-9_.-]+\.png$/.test(m.file)&&
      /^[a-f0-9]{64}$/.test(m.sha256)&&Number.isSafeInteger(m.observedAtUnixMs)&&m.observedAtUnixMs>1e12&&
      Number.isInteger(m.width)&&m.width>0&&m.width<=3840&&Number.isInteger(m.height)&&m.height>0&&m.height<=2160),
    'Connection setup needs the exact safe empty form and actual connected inbox captures');
  const form=r.media.find(m=>m.stage==='form')!,inbox=r.media.find(m=>m.stage==='inbox')!;
  fail(form.observedAtUnixMs<inbox.observedAtUnixMs,'Connected inbox must be observed after the empty connection form');
  return r;
}
