const shorten=(text:string)=>{const chars=Array.from(text);return chars.length>36?chars.slice(0,35).join('')+'…':text;};
/** A heading is a label, not the full delegation or proof that its task succeeded. */
export function workerCardTitle(task:string|undefined,index:number):string{
 const text=task?.trim();if(!text)return `独立研究 ${index+1}`;
 if(Array.from(text).length<=36)return text;
 const subject=/《([^》\r\n]+)》/u.exec(text)?.[1];
 return shorten(subject?`《${subject}》`:text.split(/[\r\n。！？]/u)[0].trim());
}
