// Local, synthetic rules baseline. This does not import or call the AI adapter.
import { readFileSync } from "node:fs";
const corpus = JSON.parse(readFileSync(new URL("./evaluation.es-en.json", import.meta.url), "utf8"));
const labels = ["services","blueprint","request","guide"];
function route(text) {
  const t = text.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase();
  const candidates = [
    [/\b(alternativas|servicios|soluciones|services|offerings|range|compare)\b/u,"services"],
    [/\b(dibujar|mapa|flujo|planear|sketch|workflow|map|process)\b/u,"blueprint"],
    [/\b(cotizacion|propuesta|presupuesten|quote|proposal|estimate)\b/u,"request"]
  ].filter(([pattern]) => pattern.test(t));
  return candidates.length === 1 ? candidates[0][1] : "guide";
}
for (const lang of ["es","en"]) {
  const rows=corpus.filter((x)=>x.locale===lang).map((x)=>({expected:x.expected,actual:route(x.text)}));
  const confusion=Object.fromEntries(labels.map((x)=>[x,Object.fromEntries(labels.map((y)=>[y,0]))]));
  for (const row of rows) confusion[row.expected][row.actual]++;
  const f1=labels.map((x)=>{
    const tp=confusion[x][x];
    const fp=labels.filter((y)=>y!==x).reduce((n,y)=>n+confusion[y][x],0);
    const fn=labels.filter((y)=>y!==x).reduce((n,y)=>n+confusion[x][y],0);
    return (2*tp)/(2*tp+fp+fn || 1);
  });
  console.log(JSON.stringify({lang,n:rows.length,correct:rows.filter((r)=>r.expected===r.actual).length,
    macro_f1:Number((f1.reduce((a,b)=>a+b,0)/f1.length).toFixed(4)),confusion}));
}
