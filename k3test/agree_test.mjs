import fs from 'fs';
let src=fs.readFileSync(new URL('../k3mech/index.ts', import.meta.url),'utf8');
const fn=src.match(/function numsIn[\s\S]*?\n}\n/)[0].replace(/: string/g,'').replace(/: Set<number>/,'').replace(/: Record<string, number>/,'').replace('new Set<number>()','new Set()');
const numsrc=src.match(/const num = [^\n]*/)[0].replace(/: unknown/,'');
const body=src.match(/const seen = numsIn\(input\)[\s\S]*?const list =/)[0].replace(/: string\[\]/,'').replace(/\(it: any\)/,'(it)').replace(/\(i: any\)/g,'(i)').replace(/\(s: number, i: any\)/,'(s,i)').replace(/const list =$/,'');
const post=new Function('input','a',fn+numsrc+';'+body+';return {items,sum,checks};');
const timber=`Otieno: Bei ya 4x2 ni ngapi?\nKamau: 4x2 ya 12ft ni 380 kila moja. 2x2 ni 150.\nOtieno: 320 na nachukua 40 pieces.\nKamau: 340 for 40, siwezi chini.\nOtieno: Sawa 340. Na 2x2 nipe 20 kwa 130.\nKamau: 2x2 ni 140 mwisho.\nOtieno: ok 140.\nKamau: Poa transport 1200.`;
let ok=0,n=0;const t=(name,c)=>{n++;if(c)ok++;console.log((c?'PASS ':'FAIL ')+name)};
// 1 honest read
let r=post(timber,{items:[{item:'4x2',spec:'12ft',qty:40,unit_price:340},{item:'2x2',qty:20,unit_price:140},{item:'Transport',qty:1,unit_price:1200}],price:{amount:null}});
t('sums are done by K3: 13600+2800+1200=17600',r.sum===17600);
t('no warnings when every number is in the chat',r.checks.length===0);
// 2 AI invents a number
r=post(timber,{items:[{item:'4x2',qty:40,unit_price:335}],price:{amount:null}});
t('invented price 335 is flagged',r.checks.length===1&&r.items[0].sure===false);
// 3 AI totals wrong
r=post(timber,{items:[{item:'4x2',qty:40,unit_price:340},{item:'2x2',qty:20,unit_price:140}],price:{amount:17600,per:'order'}});
t('stated total that does not match the list is flagged',r.checks.some(c=>c.includes("don't match")));
// 4 strings & swahili numbers
r=post('Tray elfu mbili, nipe trays kumi. sawa',{items:[{item:'trays',qty:'10',unit_price:'2,000'}],price:{amount:null}});
t('"kumi" and "elfu mbili" count as written numbers; strings parsed',r.items[0].sure&&r.sum===20000);
// 5 1.2k
r=post('transport 1.2k poa',{items:[{item:'transport',qty:1,unit_price:1200}],price:{amount:null}});
t('1.2k is read as 1200',r.items[0].sure);
// 6 daily rate, no items
r=post('600 kwa siku Monday to Saturday sawa',{items:[],price:{amount:600,per:'day'}});
t('daily price with no list: no total, no false warning',r.sum===null&&r.checks.length===0);
console.log(`${ok}/${n} pass`);
