const fs=require('fs'),path=require('path'),esbuild=require(path.resolve(process.cwd(),'node_modules/esbuild'));
const root=process.cwd();
const contents=fs.readFileSync(path.join(__dirname,'fixture.tsx'),'utf8')+'\n'+fs.readFileSync(path.join(__dirname,'probe.js'),'utf8');
const res=esbuild.buildSync({stdin:{contents,resolveDir:path.join(root,'src'),sourcefile:'review.tsx',loader:'tsx'},absWorkingDir:root,bundle:true,jsx:'automatic',format:'esm',define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},loader:{'.otf':'dataurl','.png':'dataurl','.svg':'dataurl','.woff2':'dataurl','.webp':'dataurl','.jpg':'dataurl','.gif':'dataurl','.woff':'dataurl','.ttf':'dataurl'},outfile:'mock.js',minify:true,write:false});
const css=res.outputFiles.find(f=>f.path.endsWith('.css')).text;const js=res.outputFiles.find(f=>f.path.endsWith('.js')).text;
const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codex · Top P 原生组件测试</title><style>${css}</style></head><body><div id="root"></div><script type="module">${js.replace(/<\/script/gi,'<\\/script')}</script></body></html>`;
fs.writeFileSync(__dirname+'/preview.html',html);
