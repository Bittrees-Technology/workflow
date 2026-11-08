const codes=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','ABORT_ERR','ERR_INVALID_URL','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
const sqlClasses=new Set(['08','22','23','28','40','42','53','54','55','57','58','F0','HV','P0','XX']);
const names=new Set(['Error','TypeError','NeonDbError','DatabaseError','AbortError','TimeoutError']);
const routes=new Set(['workspace','me','catalogue','runs','auth/nonce','auth/wallet','auth/email','auth/verify-email']);
function code(value){return typeof value==='string'&&(codes.has(value)||(/^[A-Z0-9]{5}$/.test(value)&&sqlClasses.has(value.slice(0,2))))?value:null;}
/** Server-only diagnostic codes. Never retain errors, messages, SQL, causes,
 * credentials, request bodies, cookies, identities or arbitrary route values. */
export function serviceDiagnostic(error,route){
 return {event:'workflow_service_unavailable',version:1,route:routes.has(route)?route:'protected-route',kind:names.has(error?.name)?error.name:'unknown',code:code(error?.code),causeCode:code(error?.cause?.code)};
}
