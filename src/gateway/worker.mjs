// Wiring only (needs the Workers runtime; not loaded by unit tests).
import {DurableObject,WorkerEntrypoint} from 'cloudflare:workers';
import {createGateway} from './gateway.mjs';
import {Ledger} from './ledger.mjs';
import {logEvent} from './log.mjs';
import registryJson from '../../config/gateway-callers.json';
import schema from '../../config/gateway-callers.schema.json';
import models from '../../config/gateway-models.json';

const JWKS_URL='https://token.actions.githubusercontent.com/.well-known/jwks';
export class GatewayLedger extends DurableObject{
  constructor(ctx,env){super(ctx,env);this.ledger=new Ledger(ctx.storage);}
  reserve(a){return this.ledger.reserve(a);}
  settle(a){return this.ledger.settle(a);}
  remaining(a){return this.ledger.remaining(a);}
  exportMonth(m,n){return this.ledger.exportMonth(m,n);}
  exportWeek(n){return this.ledger.exportWeek(n);}
  noteUpstream(a){return this.ledger.noteUpstream(a);}
  upstream(a){return this.ledger.upstream(a);}
}
function gatewayFor(env){
  return createGateway({registryJson,schema,models,
    ledgerFor:name=>env.GATEWAY_LEDGER.get(env.GATEWAY_LEDGER.idFromName(name)),
    getJwks:async()=>(await fetch(JWKS_URL,{cf:{cacheTtl:300}})).json()});
}
let cached;
const gateway=env=>cached??=gatewayFor(env);
// One entrypoint per registered service binding: the entrypoint name fixes the identity.
export class QslTelegramAssistant extends WorkerEntrypoint{
  fetch(request){return gateway(this.env).fetch(request,this.env,{binding:'QSL_TELEGRAM_ASSISTANT'});}
}
export class AgentopsRouter extends WorkerEntrypoint{
  fetch(request){return gateway(this.env).fetch(request,this.env,{binding:'AGENTOPS_ROUTER'});}
}
export default {
  fetch(request,env){return gateway(env).fetch(request,env,null);},
  async scheduled(_c,env){
    const d=new Date(),prev=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-1,1)).toISOString().slice(0,7);
    const u=await gateway(env).exportUsage(prev);
    for(const {caller,scenarios} of u.callers){
      for(const [scenario,usage] of Object.entries(scenarios)){
        logEvent(null,{event:'monthly_usage',month:prev,caller,scenario,cost_usd:usage.cost_usd});
      }
    }
  }
};
