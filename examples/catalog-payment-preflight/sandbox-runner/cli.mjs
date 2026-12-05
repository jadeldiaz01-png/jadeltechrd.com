import { verifyCheckoutSha } from "./runner.mjs";

// No real credentials, database, network or command JSON are read by this CLI.
const args=process.argv.slice(2);
if(args.length===2 && args[0]==="--verify-checkout"){
  const ok=verifyCheckoutSha(args[1]);
  process.stdout.write(JSON.stringify({result:ok?"CLEAN_EXACT_CHECKOUT":"HOLD_CHECKOUT_MISMATCH",provider_calls:0,paid:false})+"\n");
  process.exitCode=ok?0:2;
}else{
  process.stdout.write(JSON.stringify({result:"HOLD_RUNNER_NOT_WIRED",provider_calls:0,paid:false})+"\n");
  process.exitCode=2;
}
