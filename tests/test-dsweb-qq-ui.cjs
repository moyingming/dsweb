'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { createChatHandler } = require('../gateway-stream.js');
const tools = [{type: 'function', function:{name:'query_by_id'}}];
const qq = {'x-dsweb-route':'qq-bot', 'x-session-id':'sample', 'x-dsweb-conversation-id':'qq-panel-check'};
async function check(headers, expected, role='user', choice='auto') {
  const req = Object.assign(new EventEmitter(),{headers});
  const res = Object.assign(new EventEmitter(),{writeHead(n){this.code=n;},end(){},write(){}});
  let args;
  const handler = createChatHandler({
    acquireSem:async()=>()=>{}, ensureDriver:async()=>({consumers:new Map()}),
    conversationStore:{acquire:async()=>()=>{},prepare:id=>({id,initialized:true})},
    rpc:async(method,params)=>{if(method==='streamAsk')args=params;},
    makeConsumer:()=>({next:async()=>({ok:true,result:'ok'})}), buildContext:()=> 'prompt',buildToolsText:()=> 'tools'
  });
  await handler(req,res,{messages:[{role,content:'查询'}],tools,tool_choice:choice});
  assert.equal(res.code,200);
  assert.equal(args.qqBotSearch,expected);
}
(async()=>{
  await check(qq,true);
  for (const dir of ['.', 'runtime', 'runtime2', 'runtime3']) {
    const source = fs.readFileSync(require('node:path').join(__dirname, '..', dir, 'stream-output.js'), 'utf8');
    const pattern = vm.runInNewContext(source.match(/const SEARCH_USED_RE = (.+);/)[1]);
    for (const label of ['Found 10 web pages', 'Found 1 web page', 'Browsed 3 pages', 'Searching…', '搜索到 10 个网页', '正在浏览']) {
      assert.equal(pattern.test(label), true, label);
    }
    assert.equal(pattern.test('Searching for a book'), false);
    assert.equal(pattern.test('Found 10 results'), false);
  }
  await check({...qq,'x-session-id':'group:123'},true);
  await check({...qq,'x-session-id':'violation-check'},false);
  await check({...qq,'x-dsweb-background':'1'},false);
  await check(qq,false,'tool');
  await check(qq,false,'user','required');
  await check({'x-dsweb-conversation-id':'chat-test'},false);
  for(const path of ['driver.js','runtime/driver.js','runtime2/driver.js','runtime3/driver.js']){
    const source=fs.readFileSync(require('node:path').join(__dirname, '..', path),'utf8');
    const policy=vm.runInNewContext(source.slice(source.indexOf('function hasClientTools('),source.indexOf('function requestedClientTool('))+'\nnativeSearchWanted');
    assert.equal(policy('on',tools,false),true);
    assert.equal(policy('on',tools,true),false);
    assert.equal(policy('off',tools),false);
    assert.equal(policy('auto',tools),false);
    const flag=source.match(/headless \? '--window-size=1280,900' : '--start-maximized'/)[0];
    assert.equal(vm.runInNewContext(flag,{headless:true}),'--window-size=1280,900');
    assert.equal(vm.runInNewContext(flag,{headless:false}),'--start-maximized');
  }
  console.log('QQ routes, moderation, background, tools, non-QQ defaults, headed and headless launches OK');
})().catch(e=>{console.error(e);process.exitCode=1;});
