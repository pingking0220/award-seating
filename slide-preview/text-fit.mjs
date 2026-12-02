// Keep native frame positions and row heights; reduce text only when it cannot fit on one line.
export function fittedFontSize(text,original,widthEmu,marginEmu=182880){
 const units=Array.from(String(text||'')).reduce((n,c)=>n+(c==='　'?1:/\s/u.test(c)?.35:/[\u2e80-\uffff]/u.test(c)?1:/[0-9A-Z]/.test(c)?.7:.6),0);
 if(!units)return original;
 const available=Math.max(1,(widthEmu-marginEmu)/12700);
 return Math.max(1,Math.min(original,Math.floor(available/(units*1.05)*100)/100));
}
