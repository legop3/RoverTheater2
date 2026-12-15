import {useCallback,useSyncExternalStore} from 'react';
const neutral={session:null};
const listeners=new Set(),values=new Map(),empty=Object.freeze({});
const subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
export const useSessionSelector=selector=>selector(neutral);
function read(key,fallback){
 if(!values.has(key)){try{values.set(key,JSON.parse(localStorage.getItem('rt2:'+key))||fallback);}catch{values.set(key,fallback);}}
 return values.get(key);
}
export function useSettingsNamespace(key,fallback=empty){
 const snapshot=useCallback(()=>read(key,fallback),[key,fallback]);
 const value=useSyncExternalStore(subscribe,snapshot,snapshot);
 const save=useCallback(patch=>{const next={...read(key,fallback),...patch};values.set(key,next);try{localStorage.setItem('rt2:'+key,JSON.stringify(next));}catch{}for(const fn of listeners)fn();},[key,fallback]);
 return {value,status:'ready',save};
}
