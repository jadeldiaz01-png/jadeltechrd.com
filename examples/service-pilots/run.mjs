import { runSyntheticContract, serviceIds } from './checks.mjs';
import { examples } from './fixtures.mjs';

const summary = serviceIds.map(service => runSyntheticContract(service, {...examples[service],scope:'SYNTHETIC_ONLY'}));
process.stdout.write(JSON.stringify({ version:1, evidence:'OFFLINE_CONTRACT_ONLY', summary }, null, 2)+'\n');
if (summary.some(result => result.status !== 'PASS_OFFLINE')) process.exitCode = 1;
