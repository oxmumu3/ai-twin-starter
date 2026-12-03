import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

test('native package declares the official client entry without replacing the old tool entry', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['.'], './index.js');
  assert.equal(pkg.exports['./client'], './src/client.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  for (const dependency of ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-primitives']) assert.ok(pkg.dsh.client.inject.includes(dependency));
  assert.ok(pkg.files.includes('src/'));
  assert.ok(!pkg.files.includes('test/'));
});

test('Web panel mounting does not wait for a current conversation sandbox', async () => {
  const plugin = await import('../index.js');
  assert.deepEqual(plugin.inject, ['tools']);
});

test('compiled client.js renders quiet GitHub colophon footer with GitHub, Releases, and Issues links', async () => {
  const code = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded = null;
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
    }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: init => ({ current: init }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
  };
  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load: entry => { loaded = entry; } } },
    AbortController, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, URL, console,
  });
  const mod = loaded.factory(name => (name === 'react' ? React : {}));
  const regs = [];
  mod.apply({
    layout: { selectPanel() {} },
    effect: fn => fn(),
    slots: { inject: (_n, fn) => fn(), register: (opts, Comp) => { regs.push({ opts, Comp }); return () => {}; } },
  });
  const Main = regs.find(r => r.opts.name === 'main').Comp;
  const expand = n => {
    if (!n || typeof n !== 'object') return n;
    if (Array.isArray(n)) return n.map(expand);
    if (typeof n.type === 'function') return expand(n.type({ ...(n.props || {}), children: n.children }));
    return { ...n, children: (n.children || []).map(expand) };
  };
  const findAll = (n, p, acc = []) => {
    if (!n || typeof n !== 'object') return acc;
    if (Array.isArray(n)) { n.forEach(x => findAll(x, p, acc)); return acc; }
    if (p(n)) acc.push(n);
    (n.children || []).forEach(c => findAll(c, p, acc));
    return acc;
  };
  const tree = expand(React.createElement(Main, {}));
  const footer = findAll(tree, n => n.type === 'footer' && n.props?.['data-testid'] === 'tw-colophon')[0];
  assert.ok(footer);
  const links = findAll(footer, n => n.type === 'a');
  assert.deepEqual(links.map(a => [a.props.href, a.props.target, a.props.rel]), [
    ['https://github.com/oxmumu3/ai-twin-starter', '_blank', 'noopener noreferrer'],
    ['https://github.com/oxmumu3/ai-twin-starter/releases', '_blank', 'noopener noreferrer'],
    ['https://github.com/oxmumu3/ai-twin-starter/issues', '_blank', 'noopener noreferrer'],
  ]);
});
