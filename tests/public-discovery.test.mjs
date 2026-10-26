import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const config=JSON.parse(read('vercel.json'));

test('public sitemap contains only the static overview, with content available without JavaScript',()=>{
 const sitemap=read('public/sitemap.xml');
 assert.deepEqual([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(x=>x[1]),['https://workflow.bittrees.org/about/']);
 const about=read('public/about/index.html');
 assert.match(about,/<link rel="canonical" href="https:\/\/workflow.bittrees.org\/about\/"/);
 assert.match(about,/name="robots" content="index, follow"/);
 assert.match(about,/<h1[^>]*>Follow the work,/);
 assert.match(about,/https:\/\/schema.org\/WebPage/);
 assert.match(about,/run history and evidence stay behind sign-in/);
 assert.doesNotMatch(about,/<script|<iframe|\/api\//i);
});

test('every declared crawler group excludes private areas and session queries',()=>{
 const groups=read('public/robots.txt').split(/\n\s*\n/).filter(x=>/^User-agent:/im.test(x));
 assert.ok(groups.length);
 for(const group of groups){
  for(const path of ['/api/','/admin','/account','/auth','/login','/session','/workspace','/workflows','/runs','/devices','/settings','/.well-known/','/*?*'])assert.ok(group.includes('Disallow: '+path),path);
  assert.ok(group.includes('Allow: /about/'));
 }
 assert.match(read('public/robots.txt'),/Sitemap: https:\/\/workflow.bittrees.org\/sitemap.xml/);
 assert.doesNotMatch(read('public/llms.txt'),/\/api\/|token=|secret=|device\/call/);
 assert.match(read('public/llms.txt'),/grants no access or action authority/);
});

test('login shell stays noindex and unknown paths no longer rewrite to the application',()=>{
 assert.match(read('index.html'),/name="robots" content="noindex, nofollow"/);
 assert.match(read('index.html'),/href="\/about\/"/);
 for(const path of ['/','/index.html','/api/:path*','/.well-known/:path*','/404.html']){
  assert.ok(config.headers.find(x=>x.source===path)?.headers.some(x=>x.key==='X-Robots-Tag'&&x.value==='noindex, nofollow'),path);
 }
 assert.deepEqual(config.rewrites.map(x=>x.source),['/api/:path*','/about/']);
 assert.ok(config.redirects.some(x=>x.source==='/about'&&x.destination==='/about/'&&x.permanent));
 assert.match(read('public/404.html'),/noindex, nofollow/);
});
