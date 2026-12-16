import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import {resolve} from 'node:path';
const upstream=resolve('upstream/MultiRoombaRover/webui/src');
export default defineConfig(({mode})=>({
 build:mode==='upload'?{outDir:'dist-upload',rollupOptions:{input:resolve('upload.html')}}:undefined,
 plugins:[{name:'mrr-context-bridge',enforce:'pre',resolveId(source,importer){
  if(importer?.startsWith(upstream+'/')&&/(?:context\/SessionContext\.jsx|settings\/index\.js)$/.test(source))return resolve('web/bridge.jsx');
 }},react(),tailwind()],
 resolve:{alias:{'@mrr':upstream},dedupe:['react','react-dom','re-resizable']},
 server:{proxy:{'/api':'http://127.0.0.1:8080'}}
}));
