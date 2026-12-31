import {kindeAuth} from './kinde-auth.mjs';
import {authenticatedLedgerRoute} from './ledger-routes.mjs';

const navigation=new Set(['/auth/complete','/auth/kinde/callback']);
const sessionRoutes=new Map([
  ['/api/session/exchange',['POST']], ['/api/session/logout',['POST']], ['/api/session/me',['GET']],
]);
const ledgerRoutes=new Map([
  ['/meta',['GET']], ['/trades',['GET']], ['/history',['GET']], ['/operation',['GET','POST']],
  ['/import/start',['POST']], ['/import/part',['GET','POST']], ['/import/verify',['POST']], ['/import/activate',['POST']],
]);
const safeHeaders={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
const corsHeaders=['Authorization','Content-Type'];
const permittedRequestHeaders=new Set(corsHeaders.map(header=>header.toLowerCase()));

function fixedHttpsOrigin(value){
  if(typeof value!=='string')return false;
  const url=new URL(value);
  return url.protocol==='https:'&&url.origin===value;
}

function configuredAuth(){
  let prior,auth;
  return env=>{
    const {AUTH_MODE:mode,AUTH_API_ORIGIN:apiOrigin,AUTH_FRONTEND_ORIGIN:frontendOrigin,AUTH_RETURN_URL:returnUrl,
      AUTH_ISSUER:issuer,AUTH_CLIENT_ID:clientId,AUTH_ALLOWED_EMAILS:allowlist,DB:db}=env;
    if(mode!=='kinde-production'||typeof db?.prepare!=='function'||typeof allowlist!=='string'||
      !fixedHttpsOrigin(apiOrigin)||!fixedHttpsOrigin(frontendOrigin)||apiOrigin===frontendOrigin||
      returnUrl!==frontendOrigin+'/openbook/')throw Error('Explicit production ledger configuration required');
    const values=[db,apiOrigin,frontendOrigin,returnUrl,issuer,clientId,allowlist];
    if(!prior||values.some((value,index)=>value!==prior[index])){
      const allowedEmails=JSON.parse(allowlist);
      if(!Array.isArray(allowedEmails))throw Error('Invalid email configuration');
      auth=kindeAuth({db,issuer,clientId,apiOrigin,allowedOrigin:frontendOrigin,returnUrl,allowedEmails,enforceSessionAllowlist:true});
      prior=values;
    }
    return auth;
  };
}

function apiHeaders(origin){
  return {...safeHeaders,vary:'Origin',...(origin?{'access-control-allow-origin':origin}:{})};
}

function error(status,message,headers=safeHeaders){
  return Response.json({error:message},{status,headers});
}

function preflight(request,methods,headers){
  const requested=request.headers.get('access-control-request-method');
  const headersRequested=(request.headers.get('access-control-request-headers')??'').split(',')
    .map(header=>header.trim().toLowerCase()).filter(Boolean);
  if(!methods.includes(requested)||!headersRequested.every(header=>permittedRequestHeaders.has(header)))
    return error(403,'Preflight rejected',headers);
  return new Response(null,{status:204,headers:{
    ...headers,vary:'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    'access-control-allow-methods':[...methods,'OPTIONS'].join(', '),
    'access-control-allow-headers':corsHeaders.join(', '),
  }});
}

function withHeaders(response,headers){
  const result=new Headers(response.headers);
  for(const [key,value] of Object.entries(headers))result.set(key,value);
  return new Response(response.body,{status:response.status,headers:result});
}

const configuration=configuredAuth();
export default {
  async fetch(request,env){
    const url=new URL(request.url),path=url.pathname;
    const authNavigation=navigation.has(path);
    const ledgerPath=path.startsWith('/api/ledger/')?path.slice('/api/ledger'.length):null;
    const methods=sessionRoutes.get(path)??ledgerRoutes.get(ledgerPath);
    if(!authNavigation&&!methods)return error(404,'Unknown route');
    let auth;
    try{auth=configuration(env);}catch{return error(503,'Production ledger unavailable');}
    if(url.origin!==env.AUTH_API_ORIGIN)return error(403,'API hostname rejected');
    if(authNavigation){
      if(request.method!=='GET')return error(405,'GET required');
      try{return await auth.route(request);}catch{return error(503,'Login unavailable');}
    }

    const origin=request.headers.get('origin');
    if(origin!==env.AUTH_FRONTEND_ORIGIN)return error(403,'Origin rejected',apiHeaders());
    const headers=apiHeaders(origin);
    if(request.method==='OPTIONS')return preflight(request,methods,headers);
    if(!methods.includes(request.method))return error(405,'Method not allowed',{...headers,allow:[...methods,'OPTIONS'].join(', ')});
    try{
      if(path==='/api/session/exchange'||path==='/api/session/logout')
        return withHeaders(await auth.route(request),headers);
      const user=await auth.authenticate(request);
      if(!user)return error(401,'Session required',headers);
      if(path==='/api/session/me')return Response.json({id:user.id,expiresAt:user.expiresAt},{headers});
      if(request.method==='POST'&&request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')
        return error(415,'JSON required',headers);
      url.pathname=ledgerPath;
      const result=await authenticatedLedgerRoute(new Request(url,request),env.DB,'email:'+user.id,{syntheticOnly:false});
      return withHeaders(result,headers);
    }catch{
      return error(503,'Ledger request unavailable',headers);
    }
  },
};
