import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

function functionSource(name: string) {
  const functionStart = script.indexOf(`function ${name}(`);
  const start = script.slice(Math.max(0, functionStart - 6), functionStart) === 'async '
    ? functionStart - 6
    : functionStart;
  if (start < 0) throw new Error(`Missing function ${name}`);
  const brace = script.indexOf('{', functionStart);
  let depth = 0;
  for (let i = brace; i < script.length; i += 1) {
    if (script[i] === '{') depth += 1;
    if (script[i] === '}' && --depth === 0) return script.slice(start, i + 1);
  }
  throw new Error(`Unclosed function ${name}`);
}

function memoryTypeTable() {
  const table = script.match(/const MEMORY_TYPE_LABELS = \{[\s\S]*?\};\n/)?.[0];
  if (!table) throw new Error('Missing MEMORY_TYPE_LABELS');
  return table;
}

describe('navigation UI', () => {
  it('has its places, Keep awake among them on a Mac, and Settings lists the rest', () => {
    const main = html.match(/<nav id="mainNav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect([...main.matchAll(/data-view="(\w+)"/g)].map((m) => m[1])).toEqual(['memories', 'projects', 'messages', 'curation', 'connect', 'keepwatch', 'settings']);
    const settings = html.match(/<nav id="settingsNav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect([...settings.matchAll(/data-sub="(\w+)"/g)].map((m) => m[1])).toEqual(['sync', 'key', 'import', 'tidy', 'subscription', 'advanced']);
    expect(settings).toContain('id="exportBtn"');
    expect(settings).toContain('id="lockBtn"');
    expect([...html.matchAll(/<button type="button" data-look="(\w+)"/g)].map((m) => m[1])).toEqual(['light', 'dark', 'match']);
    const advanced = html.slice(html.indexOf('<section id="view-advanced"'), html.indexOf('<section id="view-servers"'));
    expect([...advanced.matchAll(/data-sub="(\w+)"/g)].map((m) => m[1])).toEqual(['models', 'servers', 'about', 'hosted']);
    const apps = html.slice(html.indexOf('<section id="view-connect"'), html.indexOf('<section id="view-sharing"'));
    expect([...apps.matchAll(/data-sub="(\w+)"/g)].map((m) => m[1])).toEqual(['sharing', 'people', 'activity']);
  });

  it('opens on Memories, and every inner page has a way back', () => {
    const open = [...html.matchAll(/<section id="view-(\w+)"( hidden)?>/g)].filter((m) => !m[2]).map((m) => m[1]);
    expect(open).toEqual(['memories']);
    const context = vm.createContext({});
    vm.runInContext(`${script.slice(script.indexOf('const sections = ['), script.indexOf('function runLoader('))}; this.sections=sections; this.parents=Object.keys(PARENTS);`, context);
    const main = ['memories', 'projects', 'messages', 'curation', 'connect', 'keepwatch', 'settings'];
    expect(context.sections.filter((s: string) => !main.includes(s)).sort()).toEqual([...context.parents].sort());
    for (const id of context.sections) expect(html).toContain(`<section id="view-${id}"`);
  });

  it('searches every folder, and otherwise lists only the chosen one', async () => {
    const seen: string[] = [];
    const context = vm.createContext({ URLSearchParams, api: async (route: string) => { seen.push(route); return { memories: [
      { id: 'a', content: 'One', scope: 'home' }, { id: 'b', content: 'Two', scope: 'conversations' }, { id: 'c', content: 'Three', scope: 'home', living_page: { key: 'me' } },
    ] }; } });
    vm.runInContext(`
      let memoryLoadSequence=0, filterScope='home', memTab='m', memSearching=false, memRows=[], localSearchBusy=true;
      const AI_NOTES_SCOPE='conversations'; const status={unlocked:true}; const box={value:''}; const $=()=>box;
      const renderMemorySearchStatus=async()=>{}, showMemoryPanels=()=>{}, renderMemoryRows=()=>{};
      ${functionSource('loadMemories')}
      this.go=async(q,tab)=>{box.value=q;memTab=tab;await loadMemories();return memRows.map((m)=>m.id);};
    `, context);
    expect(await context.go('', 'm')).toEqual(['a']);
    expect(await context.go('', 'a')).toEqual(['a', 'b']);
    expect(await context.go('one', 'm')).toEqual(['a', 'b', 'c']);
    expect(seen).toEqual(['/api/memories?exclude_projects=1&scope=home', '/api/memories?exclude_projects=1&scope=conversations', '/api/memories?exclude_projects=1&q=one']);
  });

  it('rejects stale memory responses', () => {
    const memories = functionSource('loadMemories');
    expect(memories).toContain('const requestId = ++memoryLoadSequence');
    expect(memories).toContain('if (requestId !== memoryLoadSequence || !status.unlocked) return');
  });

  it('does not render a delayed response after a newer filter request starts', async () => {
    let resolveOld!: (value: unknown) => void;
    const oldResponse = new Promise((resolve) => { resolveOld = resolve; });
    const elements = new Map<string, Record<string, unknown>>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, { value: id === 'q' ? 'old search' : '', textContent: 'unchanged' });
      return elements.get(id)!;
    };
    const context = vm.createContext({ URLSearchParams, console });
    vm.runInContext(`
      let memoryLoadSequence=0, filterScope='first', memTab='m';
      const status={unlocked:true};
      const $=${element.toString()};
      const elements=new Map();
      const api=()=>oldResponse;
      const oldResponse=this.oldResponse;
      let localSearchBusy=false; const showLocalSearchState=()=>{};
      ${functionSource('keepTypedValue')}
      ${functionSource('loadMemories')}
      this.start=loadMemories;
      this.advance=()=>{ filterScope='second'; memoryLoadSequence+=1; };
      this.title=()=>$('memList').textContent;
    `, Object.assign(context, { oldResponse }));
    const pending = context.start();
    context.advance();
    resolveOld({ memories: [{ id: 'old', content: 'stale' }] });
    await pending;
    expect(context.title()).toBe('unchanged');
  });

  it('invalidates an older search as soon as the user types, before debounce fires', async () => {
    let resolveOld!: (value: unknown) => void;
    const oldResponse = new Promise(resolve => { resolveOld = resolve; });
    const context = vm.createContext({ oldResponse, URLSearchParams });
    const binding = script.match(/\$\('q'\)\.addEventListener\('input',[\s\S]*?\}\);/)?.[0];
    expect(binding).toBeTruthy();
    vm.runInContext(`
      let memoryLoadSequence=0, filterScope='', memTab='m', searchTimer;
      const status={unlocked:true};
      const nodes=new Map();
      const $=(id)=>{if(!nodes.has(id))nodes.set(id,{value:id==='q'?'d':'',textContent:'unchanged',innerHTML:'unchanged',addEventListener(event,fn){this[event]=fn;}});return nodes.get(id);};
      const api=()=>this.oldResponse;
      const clearTimeout=()=>{}; const stopLocalSearchView=()=>{}; const setTimeout=(fn)=>{this.scheduled=fn;return 1;};
      let localSearchBusy=false; const showLocalSearchState=()=>{};
      ${functionSource('keepTypedValue')}
      ${functionSource('loadMemories')}
      ${binding}
      this.start=loadMemories;
      this.type=()=>{$('q').value='dog';$('q').input();};
      this.result=()=>$('memList').innerHTML;
      this.title=()=>$('memList').textContent;
    `, context);
    const pending = context.start();
    context.type();
    resolveOld({memories:[],search_mode:'keyword',semantic_reason:'empty query'});
    await pending;
    expect(context.result()).toBe('unchanged');
    expect(context.title()).toBe('unchanged');
    expect(context.scheduled).toBeTypeOf('function');
  });

  it('keeps project collections out of Memories counts and navigation without losing scope choices', async () => {
    const context = vm.createContext({});
    vm.runInContext(`
      let memoryScopeEpoch=0,scopeLoadSequence=0,filterScope='',knownScopes=[],memorySharedScopes; const memGoing=new Set();
      const status={unlocked:true}; const NEW_SCOPE='+new';
      const makeNode=(text='')=>({text, textContent:'',value:'',children:[],options:[],dataset:{},replaceChildren(){this.children=[];this.options=[];},append(...nodes){this.children.push(...nodes);},appendChild(node){this.children.push(node);this.options.push(node);return node;}});
      const nodes=new Map(); const $=(id)=>{if(!nodes.has(id))nodes.set(id,makeNode());return nodes.get(id);};
      const el=(tag,klass,text)=>makeNode(text); const esc=(text)=>text; const memoryPrivacyLabel=()=>'';
      const api=async(route)=>route==='/api/scopes'?{scopes:['personal','project:garden']}:
        route==='/api/share/status'?{shared_scopes:[]}:{memories:[{scope:'personal'},{scope:'project:garden'}]};
      const AI_NOTES_SCOPE='conversations'; const projectName=(slug)=>slug; const renderMemoryRows=()=>{}, showMemoryShareNote=()=>{}, memorySharedWith=()=>'', loadSharedBrains=async()=>{}; let sharedBrainScopes=new Set(), sharingUnknown=false;
      ${functionSource('folderName')}
      ${functionSource('fillFolderSelect')}
      ${functionSource('loadScopes')}
      this.load=loadScopes;this.nodes=nodes;this.known=()=>knownScopes;
    `, context);
    await context.load();
    expect(context.nodes.get('collectionSelect').children.map((n: {value:string})=>n.value)).toEqual(['','personal']);
    expect(context.known()).toContain('project:garden');
  });

  it('reloads the collection counts every time Memories opens', () => {
    const context = vm.createContext({ loadMemories: vi.fn(), loadScopes: vi.fn() });
    vm.runInContext(`let memTab='m'; ${functionSource('runLoader')}; runLoader('memories');`, context);
    expect(context.loadMemories).toHaveBeenCalledOnce();
    expect(context.loadScopes).toHaveBeenCalledOnce();
  });

  it('sets the header pill from the freshly loaded memory list', async () => {
    const context = vm.createContext({});
    vm.runInContext(`
      let memoryScopeEpoch=0,scopeLoadSequence=0,filterScope='',knownScopes=[],memorySharedScopes; const memGoing=new Set();
      const status={unlocked:true}; const NEW_SCOPE='+new';
      const makeNode=()=>({textContent:'',value:'',children:[],options:[],dataset:{},replaceChildren(){this.children=[];this.options=[];},append(...nodes){this.children.push(...nodes);},appendChild(node){this.children.push(node);this.options.push(node);return node;}});
      const nodes=new Map(); const $=(id)=>{if(!nodes.has(id))nodes.set(id,makeNode());return nodes.get(id);};
      const el=()=>makeNode(); const esc=(text)=>text; const memoryPrivacyLabel=()=>'';
      const memories=Array.from({length:13},(_,i)=>({scope:i<10?'personal':'work'})).concat([{scope:'project:garden'}]);
      const api=async(route)=>route==='/api/scopes'?{scopes:['personal','work','project:garden']}:
        route==='/api/share/status'?{shared_scopes:[]}:{memories};
      const AI_NOTES_SCOPE='conversations'; const projectName=(slug)=>slug; const renderMemoryRows=()=>{}, showMemoryShareNote=()=>{}, memorySharedWith=()=>'', loadSharedBrains=async()=>{}; let sharedBrainScopes=new Set(), sharingUnknown=false;
      ${functionSource('folderName')}
      ${functionSource('fillFolderSelect')}
      ${functionSource('loadScopes')}
      this.load=loadScopes;this.nodes=nodes;
    `, context);
    await context.load();
    expect(context.nodes.get('countPill').textContent).toBe('13 memories');
  });

  it('labels a memory kind in plain words from one table', () => {
    expect(script).not.toMatch(/\bTYPE_LABELS\b|\bTYPE_HELP\b/);
    const context = vm.createContext({});
    vm.runInContext(`${memoryTypeTable()} this.labels=MEMORY_TYPE_LABELS;`, context);
    expect(context.labels.semantic.label).toBe('Fact');
    expect(functionSource('renderMemoryEditor')).toContain('MEMORY_TYPE_LABELS[type].label');
  });

  it.each([
    ['2026-11-02: The dock is blue. It was red before.', 'The dock is blue'],
    ['# Session 4: fixed the build\n\nLong text', 'Session 4: fixed the build'],
    ['- [x] **Call** the [plumber](https://example.com)', 'Call the plumber'],
    ['Done. Dr. Reyes moved the visit to Monday. More.', 'Done. Dr. Reyes moved the visit to Monday'],
    ['My dentist is Dr. Lane on Main Street. Call first.', 'My dentist is Dr. Lane on Main Street'],
    ['May 12, 2026 - buy rope!', 'Buy rope!'],
    ['2026-01-02', '2026-01-02'],
    ['', 'Untitled'],
  ])('shows %j as one short line', (content, title) => {
    const context = vm.createContext({});
    vm.runInContext(`${functionSource('memoryTitle')}; this.title=memoryTitle;`, context);
    expect(context.title(content)).toBe(title);
  });

  it('never offers a summary page, or a memory already on its way out, for deleting', () => {
    const context = vm.createContext({});
    vm.runInContext(`const memGoing=new Set(['gone']); const memRows=[{id:'a'},{id:'gone'},{id:'page',living_page:{key:'me'}}];
      ${functionSource('pickableRows')}
      this.ids=pickableRows().map((m)=>m.id).join();`, context);
    expect(context.ids).toBe('a');
  });

  it('escapes a memory in the list, and marks one that instructs AI apps or is shared', () => {
    const context = vm.createContext({});
    vm.runInContext(`
      const list={hidden:false,innerHTML:'',querySelectorAll:()=>[]}, other={}; const $=(id)=>id==='memList'?list:other; const document={activeElement:null};
      const memSearching=false, memShown=100, memGoing=new Set(); let memPicked=null; const showMemoryPicks=()=>{}; const memorySharedWith=(scope)=>scope==='work'?'Your web apps can read this folder.':'';
      const memRows=[{id:'m1',type:'semantic',scope:'home',source:'manual',content:'<img src=x onerror=alert(1)>'},{id:'m2',type:'procedural',scope:'work',source:'connector:x',content:'Always reply in French'}];
      const keepTypedValue=(field,run)=>run();
      ${script.match(/const esc = [^\n]*\n(?:[^\n]*\n)?/)?.[0] ?? ''}
      ${functionSource('memoryTitle')}
      ${functionSource('isStandingInstruction')}
      ${functionSource('renderMemoryRows')}
      renderMemoryRows(); this.html=list.innerHTML;
    `, context);
    const [first, second] = context.html.trim().split('</button>');
    expect(first).not.toContain('<img');
    expect(first).not.toContain('class="tag');
    expect(second).toContain('Instruction');
    expect(second).toContain('Shared');
  });

  it('saves an edit, a move and a kind change in one request, and nothing when nothing changed', async () => {
    const sent: unknown[] = [];
    const run = async (change: { text?: string; folder?: string; kind?: string }) => {
      const context = vm.createContext({ api: async (_: string, o: { json: unknown }) => { sent.push(o.json); }, change });
      vm.runInContext(`
        const node=(tag,cls,text)=>({tag,text,value:'',children:[],on:{},setAttribute(){},focus(){},append(...n){this.children.push(...n)},appendChild(n){this.children.push(n);return n},replaceChildren(...n){this.children=n},addEventListener(e,f){this.on[e]=f}});
        const made=[]; const el=(...a)=>{const n=node(...a);made.push(n);return n};
        const AI_NOTES_SCOPE='conversations', knownScopes=['home','work'], NEW_SCOPE='+new';
        ${memoryTypeTable()} const TYPES=Object.keys(MEMORY_TYPE_LABELS);
        const memorySharedWith=()=>'', memorySavedBy=()=>'', projectWorkingMemoryWarning=()=>'', sharingUnknown=false, SHARING_UNKNOWN='', closeGuardDialog=()=>{}, showLiveToast=()=>{}, refreshStatus=async()=>{};
        const projectName=(s)=>s;
        ${functionSource('folderName')} ${functionSource('fillFolderSelect')} ${functionSource('isStandingInstruction')}
        ${functionSource('renderMemoryEditor')}
        renderMemoryEditor(node('div'),{id:'m1',type:'semantic',scope:'home',source:'manual',content:'Old words',created_at:'2026-01-01'});
        const selects=made.filter((n)=>n.tag==='select');
        if(change.text!==undefined)made.find((n)=>n.tag==='textarea').value=change.text;
        if(change.folder)selects[0].value=change.folder; if(change.kind)selects[1].value=change.kind;
        this.done=made.find((n)=>n.text==='Save').on.click();
      `, context);
      await context.done;
    };
    await run({ text: 'New words', folder: 'work', kind: 'episodic' });
    await run({});
    await run({ text: '  ' });
    expect(sent).toEqual([{ id: 'm1', content: 'New words', scope: 'work', type: 'episodic' }]);
  });

  it('does not render delayed scopes or counts after a newer scope refresh starts', async () => {
    let resolveOldScopes!: (value: unknown) => void;
    let resolveOldMemories!: (value: unknown) => void;
    const oldScopes = new Promise((resolve) => { resolveOldScopes = resolve; });
    const oldMemories = new Promise((resolve) => { resolveOldMemories = resolve; });
    const never = new Promise(() => undefined);
    const context = vm.createContext({ oldScopes, oldMemories, never });
    vm.runInContext(`
      let memoryScopeEpoch=0, scopeLoadSequence=0, filterScope='', knownScopes=[];
      const status={unlocked:true};
      const nodes=new Map([['collectionSelect',{ marker:'unchanged', replaceChildren(){ this.marker='changed'; }}]]);
      const $=(id)=>nodes.get(id) || {};
      const calls=[this.oldScopes,this.oldMemories,this.never,this.never];
      const api=()=>calls.shift();
      const el=()=>({}); const NEW_SCOPE='+new';
      ${functionSource('loadScopes')}
      this.start=loadScopes;
      this.marker=()=>nodes.get('collectionSelect').marker;
    `, context);
    const oldLoad = context.start();
    void context.start();
    resolveOldScopes({ scopes: ['stale'] });
    resolveOldMemories({ memories: [{ scope: 'stale' }] });
    await oldLoad;
    expect(context.marker()).toBe('unchanged');
  });

  it('builds collection navigation from all scopes and separate unfiltered counts', () => {
    const scopes = functionSource('loadScopes');
    expect(scopes).toContain("api('/api/scopes')");
    expect(scopes).not.toContain('/api/curation/collections');
    expect(scopes).toContain("api('/api/memories?exclude_projects=1')");
  });

  it('ignores sharing status that finishes after the vault locks', async () => {
    let resolveSharing!: (value: unknown) => void;
    let reachedSharing!: () => void;
    const sharing = new Promise(resolve => { resolveSharing = resolve; });
    const reached = new Promise<void>(resolve => { reachedSharing = resolve; });
    const render = vi.fn();
    const api = (route: string) => {
      if (route === '/api/share/status') { reachedSharing(); return sharing; }
      return Promise.resolve(route === '/api/scopes' ? { scopes: ['writing'] } : { memories: [] });
    };
    const context = vm.createContext({ api, $: render });
    vm.runInContext(`let memoryScopeEpoch=0,scopeLoadSequence=0;
      const status={unlocked:true}; const loadSharedBrains=async()=>{}; ${functionSource('loadScopes')};
      this.start=loadScopes; this.lock=()=>{status.unlocked=false;memoryScopeEpoch+=1;};`, context);
    const pending = context.start();
    await reached;
    context.lock();
    resolveSharing({ shared_scopes: [] });
    await pending;
    expect(render).not.toHaveBeenCalled();
  });

  it('offers sharing with people only to someone already doing it, and starts no new sharing', async () => {
    const nav = { hidden: true };
    const context = vm.createContext({ $: () => nav, reply: [] as unknown[], fail: false });
    vm.runInContext(`let sharedBrainScopes; const api=async()=>{ if (fail) throw new Error('x'); return { brains: reply }; };
      ${functionSource('loadSharedBrains')}; this.load=loadSharedBrains;`, context);
    await context.load();
    expect(nav.hidden).toBe(true);
    context.reply = [{ local_scope: 'family' }];
    await context.load();
    expect(nav.hidden).toBe(false);
    context.fail = true;
    await context.load();
    expect(nav.hidden).toBe(false);
    expect(html).toMatch(/data-sub="people" id="peopleNav" hidden/);
    expect(html).not.toMatch(/\/api\/brains\/(create|invite|join|approve)/);
    // Apps may be the first page opened, so it must ask rather than trust the empty start.
    expect(functionSource('showAppsShared')).toMatch(/\n\s*loadSharedBrains\(\);/);
    expect(html).toContain("$('brainsOut').hidden = !brains.some((b) => b.role === 'owner' && !b.revoked)");
  });

  it('never tells someone removed from a shared folder that it is up to date', () => {
    const context = vm.createContext({});
    vm.runInContext(`${functionSource('brainUpdated')}; this.said=brainUpdated;`, context);
    expect(['synced', 'rebased', 'removed', undefined].map((s) => context.said(s))).toEqual(['Up to date.', 'Up to date.', 'You’re no longer in it.', 'That didn’t finish. Try again.']);
    expect(functionSource('loadV2AndBrainsStatus')).toContain('brainUpdated(r.status)');
  });

  it('tags a folder shared with web apps or with people, and forgets that on lock', () => {
    const context = vm.createContext({});
    vm.runInContext(`let memorySharedScopes=null, sharedBrainScopes=new Set(['family']); ${functionSource('memorySharedWith')};
      this.label=memorySharedWith; this.setShared=(scopes)=>{memorySharedScopes=new Set(scopes);};`, context);
    expect(context.label('writing')).toBe('');
    context.setShared(['writing']);
    expect(context.label('writing')).toBe('Your web apps can read this folder.');
    expect(context.label('family')).toBe('The people you share this folder with can read it.');
    expect(context.label('personal')).toBe('');
    expect(functionSource('clearMemorySensitive')).toContain('memorySharedScopes = null');
  });

  it('never lets unknown sharing look private, on Memories or Apps', async () => {
    const node = () => ({ textContent: '', hidden: true });
    const nodes: Record<string, ReturnType<typeof node>> = {};
    const context = vm.createContext({ $: (id: string) => (nodes[id] ??= node()) });
    vm.runInContext(`
      let memorySharedScopes=null, sharedBrainScopes=null, sharingUnknown=true, memTab='m', filterScope='', memSearching=false, reply;
      const status={unlocked:true}; const AI_NOTES_SCOPE='conversations'; const loadSharedBrains=()=>{}; const api=async()=>{if(reply instanceof Error)throw reply;return reply;};
      ${script.match(/const SHARING_UNKNOWN = .*/)![0]}
      ${functionSource('folderName')} ${functionSource('memorySharedWith')} ${functionSource('showMemoryShareNote')} ${functionSource('showAppsShared')}
      this.note=()=>{showMemoryShareNote();return $('memShareNote').hidden?'':$('memShareNote').textContent;};
      this.know=(scopes,folder)=>{memorySharedScopes=new Set(scopes);sharedBrainScopes=new Set();sharingUnknown=false;filterScope=folder;};
      this.tag=async(value)=>{reply=value instanceof Object&&value.fail?new Error('x'):value;await showAppsShared();return $('appsSharedTag').hidden?'':$('appsSharedTag').textContent;};
    `, context);
    expect(context.note()).toBe("Can't check what is shared right now.");
    context.know(['work'], 'work');
    expect(context.note()).toBe('Saves to Work. Your web apps can read this folder.');
    context.know(['work'], 'home');
    expect(context.note()).toBe('');
    context.know(['personal'], '');
    expect(context.note()).toBe('Saves to Personal. Your web apps can read this folder.');
    expect(await context.tag({ fail: true })).toBe("Can't check sharing");
    expect(await context.tag({ shared_scopes: null })).toBe("Can't check sharing");
    expect(await context.tag({ shared_scopes: ['a', 'b'] })).toBe('2 folders shared');
    expect(await context.tag({ shared_scopes: [] })).toBe('');
    expect(functionSource('loadScopes')).toContain('sharingUnknown = !memorySharedScopes || !sharedBrainScopes');
  });

  it('saves a new memory to the folder on screen', () => {
    const start = script.indexOf("$('addMemForm').addEventListener('submit'");
    expect(script.slice(start, start + 900)).toContain("const scope = (memTab === 'm' && filterScope) || 'personal';");
  });

  it('keeps chosen collection B when an older guided-collection load for A finishes later', async () => {
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    const responseA = new Promise((resolve) => { resolveA = resolve; });
    const responseB = new Promise((resolve) => { resolveB = resolve; });
    const context = vm.createContext({ responseA, responseB });
    vm.runInContext(`
      let curationRequestSequence=0, curationSession=null;
      const status={unlocked:true};
      const select={value:'',options:[],replaceChildren(){this.options=[];this.value='';},appendChild(option){this.options.push(option);if(!this.value)this.value=option.value;}};
      const nodes=new Map([
        ['curationScope',select],['curationStartBtn',{disabled:false}],['curationStatus',{textContent:''}],['curationErr',{textContent:''}]
      ]);
      const $=(id)=>nodes.get(id);
      const calls=[this.responseA,this.responseB];
      const api=()=>calls.shift();
      const el=(tag,klass,text)=>({tag,klass,text,value:''}); const folderName=(scope)=>scope;
      ${functionSource('loadCurationCollections')}
      this.load=loadCurationCollections;
      this.selected=()=>select.value;
    `, context);
    const oldLoad = context.load('A');
    const chosenLoad = context.load('B');
    resolveB({ collections: [{ scope: 'A', count: 1 }, { scope: 'B', count: 2 }] });
    await chosenLoad;
    expect(context.selected()).toBe('B');
    resolveA({ collections: [{ scope: 'A', count: 1 }] });
    await oldLoad;
    expect(context.selected()).toBe('B');
  });

  it('scrubs detailed review state and invalidates pending loads when locked', () => {
    const clear = functionSource('clearDetailedReviewSensitive');
    for (const state of ['reviewRequestSequence', 'reviewCollectionLoadSequence', 'reviewApiPreflight', 'reviewReport', 'reviewSelectedId', 'reviewSelectedScopes']) {
      expect(clear).toContain(state);
    }
    for (const id of ['reviewCollections', 'reviewQueue', 'reviewDetail', 'reviewDialogBody', 'reviewDialogActions', 'reviewApiDetails']) {
      expect(clear).toContain(`$('${id}').replaceChildren()`);
    }
    expect(clear).toContain('reviewPendingOperations.clear()');
    expect(clear).toContain("$('reviewApiOverlay').hidden = true");
    expect(clear).toContain("$('reviewDialogOverlay').hidden = true");
    expect(functionSource('showUnlock')).toContain('clearDetailedReviewSensitive()');
    expect(functionSource('loadReviewPanel')).toContain('if (requestId !== reviewRequestSequence || !status.unlocked) return');
    expect(functionSource('loadReviewCollections')).toContain('if (requestId !== reviewCollectionLoadSequence || !status.unlocked) return []');
  });

  it('finishes onboarding on Memories through the normal navigation function', async () => {
    const showTop = vi.fn();
    const context = vm.createContext({ hideSetup: vi.fn(), refreshStatus: vi.fn(async () => undefined), showTop });
    vm.runInContext(`${functionSource('finishSetup')}; this.finishSetup = finishSetup`, context);
    await context.finishSetup();
    expect(showTop).toHaveBeenCalledOnce();
    expect(showTop).toHaveBeenCalledWith('memories');
  });

  it('retains the provider manager as a separate Settings model surface', () => {
    expect(html).toContain('<button data-sub="models">AI models</button>');
    expect(html).toContain('<section id="view-models" hidden>');
    for (const id of ['managePanel', 'epList', 'cwOpen', 'epDiscover', 'epAdd']) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  it('does not bind direct listeners to missing element ids at startup', () => {
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
    const directlyBound = [...script.matchAll(/\$\('([^']+)'\)\.addEventListener\(/g)].map((match) => match[1]);
    expect(directlyBound.filter((id) => !ids.has(id))).toEqual([]);
  });

  it('preserves the incumbent self-hosted typography and body palette', () => {
    expect(html).toContain("font-family:'Hanken Grotesk'");
    expect(html).toContain("font-family:'Newsreader'");
    expect(html).toMatch(/--sans:\s*'Hanken Grotesk'/);
    expect(html).toMatch(/--serif:\s*'Newsreader'/);
    expect(html).toMatch(/body\s*\{[^}]*font:\s*15px\/1\.5 var\(--sans\)/);
  });
});
